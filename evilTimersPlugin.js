"use strict";

// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 EvilNotion

// Timer engine
const timerEngine = (() => {
  const { randomUUID } = require("node:crypto");
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const safetyFlags = ["enabled", "dryRun", "onlyLive"];
  const startLimit = 10;
  const startWindow = 10000;
  const chainLimit = 100;

  function validGuard(guard) {
    return (
      guard == null ||
      (typeof guard === "object" &&
        !Array.isArray(guard) &&
        typeof guard.timer === "string" &&
        guard.timer.trim().length > 0 &&
        ["lt", "lte"].includes(guard.operator) &&
        Number.isFinite(guard.seconds) &&
        ["requireActive", "allowStopped"].every(
          (key) => guard[key] === undefined || typeof guard[key] === "boolean",
        ))
    );
  }

  function hasSafetyFlags(definition) {
    return safetyFlags.every((key) => typeof definition?.[key] === "boolean");
  }

  // Times are whole seconds. Negative values allow countdowns past zero.
  // A null end makes the timer unlimited.
  function validate(d) {
    if (
      !d ||
      typeof d.name !== "string" ||
      !/^[A-Za-z][A-Za-z0-9 _-]{0,59}$/.test(d.name)
    )
      throw Error(
        "Use a unique name starting with a letter (60 characters maximum).",
      );
    if (d.id != null && typeof d.id !== "string")
      throw Error("Invalid timer ID.");
    if (!Number.isSafeInteger(d.start) || Math.abs(d.start) > 604800)
      throw Error("Start must be whole seconds, within one week.");
    if (!["up", "down"].includes(d.direction))
      throw Error("Choose up or down.");
    if (
      d.end !== null &&
      (!Number.isSafeInteger(d.end) ||
        Math.abs(d.end) > 604800 ||
        (d.direction === "down" ? d.end > d.start : d.end < d.start))
    )
      throw Error(
        "End must follow start in the timer direction. Leave blank for unlimited.",
      );
    if (!Array.isArray(d.milestones) || d.milestones.length > 200)
      throw Error("Maximum 200 milestones.");
    const ids = new Set();
    for (const m of d.milestones) {
      if (
        !m ||
        typeof m.id !== "string" ||
        !m.id.trim() ||
        ids.has(m.id) ||
        !Number.isSafeInteger(m.at) ||
        Math.abs(m.at) > 604800
      )
        throw Error("Invalid or duplicate milestone.");
      if (!m.effects || !Array.isArray(m.effects.list))
        throw Error("Each milestone needs an effect list.");
      if (
        m.effects.list.some(
          (effect) =>
            !effect ||
            typeof effect.type !== "string" ||
            !effect.type.trim() ||
            (effect.active != null && typeof effect.active !== "boolean"),
        )
      )
        throw Error(`Invalid effect at ${m.at} seconds.`);
      if (
        m.name != null &&
        (typeof m.name !== "string" || m.name.trim().length > 80)
      )
        throw Error(
          `Invalid milestone name at ${m.at} seconds (maximum 80 characters).`,
        );
      if (!validGuard(m.guard))
        throw Error(
          `Invalid timer condition at ${m.at} seconds. Choose a timer, comparison and numeric value.`,
        );
      ids.add(m.id);
    }
    // Sort a copy by firing order so the editor's list stays intact.
    const result = clone(d);
    // Only explicit, valid safety settings can enable live effect execution.
    result.enabled = d.enabled === true;
    result.onlyLive = d.onlyLive !== false;
    result.dryRun = !hasSafetyFlags(d) || d.dryRun !== false;
    for (const milestone of result.milestones) {
      if (typeof milestone.name === "string") {
        milestone.name = milestone.name.trim();
        if (!milestone.name) delete milestone.name;
      }
    }
    result.milestones.sort((a, b) =>
      d.direction === "down" ? b.at - a.at : a.at - b.at,
    );
    return result;
  }
  // Keep signed time for the timer API and variable.
  function format(seconds) {
    const n = Math.abs(seconds),
      h = Math.floor(n / 3600);
    return (
      (seconds < 0 ? "-" : "") +
      (h ? h + ":" : "") +
      String(Math.floor(n / 60) % 60).padStart(2, "0") +
      ":" +
      String(n % 60).padStart(2, "0")
    );
  }
  // Inject the clock and effect runner to test without real waits or effects.
  function createEngine({
    now = () => performance.now(),
    run = async () => {},
    log = () => {},
  } = {}) {
    // Persist definitions only. Run state stays in memory.
    const timers = new Map();
    // The revision lets the overlay detect restarts.
    function snapshot(t) {
      return {
        ...clone(t.def),
        value: t.value,
        runStart: t.runStart,
        formatted: format(t.value),
        status: t.status,
        revision: t.generation,
        fired: [...t.fired],
        error: t.error || null,
      };
    }
    // Timer names are case-insensitive for uniqueness. Editing a stopped timer
    // resets it to its configured start value.
    function save(def) {
      const safetyDefaults = !hasSafetyFlags(def);
      def = validate(def);
      for (const [id, t] of timers)
        if (
          id !== def.id &&
          t.def.name.toLowerCase() === def.name.toLowerCase()
        )
          throw Error("That timer name already exists.");
      const old = timers.get(def.id);
      if (old && ["running", "paused"].includes(old.status))
        throw Error("Stop the timer before editing it.");
      def.id ||= randomUUID();
      const warning = safetyDefaults
        ? `${def.name}: incomplete or invalid safety settings. Dry run enabled. Review this timer before running effects.`
        : null;
      if (warning) log(warning);
      // Invalidate old callbacks and carry the revision forward.
      if (old) old.generation++;
      timers.set(def.id, {
        def,
        value: def.start,
        runStart: def.start,
        base: def.start,
        since: now(),
        status: "stopped",
        fired: new Set(),
        generation: old ? old.generation : 0,
        pending: Promise.resolve(),
        startChain: [],
        effectStarts: [],
        startBlocked: false,
        error: warning,
      });
      return snapshot(timers.get(def.id));
    }
    // Mark milestones when queued to prevent duplicates on subsequent ticks.
    // Stop or restart skips queued work. Firebot may finish effects already sent.
    function fire(t, milestones) {
      const generation = t.generation;
      const startChain = t.startChain;
      for (const m of milestones) {
        if (t.fired.has(m.id)) continue;
        t.fired.add(m.id);
        t.pending = t.pending
          .then(async () => {
            if (t.generation !== generation) return;
            log(`${t.def.name} @ ${m.at}${t.def.dryRun ? " [dry run]" : ""}`);
            if (t.def.dryRun === false)
              await run(clone(t.def), clone(m), startChain.slice());
          })
          .catch((e) => {
            t.error = String(e.message || e);
            log(t.error);
          });
      }
    }
    // Calculate from elapsed time to avoid drift. Late ticks can cross multiple
    // milestones, including zero, so check the entire interval.
    function tick() {
      for (const t of timers.values()) {
        if (t.status !== "running") continue;
        const previous = t.value,
          down = t.def.direction === "down";
        let next =
          t.base +
          Math.floor(Math.max(0, now() - t.since) / 1000) * (down ? -1 : 1);
        if (t.def.end !== null)
          next = down ? Math.max(next, t.def.end) : Math.min(next, t.def.end);
        t.value = next;
        fire(
          t,
          t.def.milestones
            .filter((m) =>
              down
                ? m.at < previous && m.at >= next
                : m.at > previous && m.at <= next,
            )
            .sort((a, b) => (down ? b.at - a.at : a.at - b.at)),
        );
        if (t.def.end !== null && next === t.def.end) t.status = "finished";
      }
    }
    function prepareStart(t, { fromEffect = false, chain = [] } = {}) {
      if (
        !Array.isArray(chain) ||
        chain.length > chainLimit ||
        chain.some((id) => typeof id !== "string" || !id)
      )
        throw Error("Invalid timer start chain.");
      if (chain.includes(t.def.id) || chain.length >= chainLimit) {
        t.error = `${t.def.name}: timer start loop blocked.`;
        throw Error(t.error);
      }
      if (fromEffect) {
        // The chain covers nested timer effects. The rate limit also catches
        // rapid loops through integrations that discard trigger metadata.
        const current = now();
        t.effectStarts = t.effectStarts.filter(
          (at) => current - at < startWindow,
        );
        if (t.startBlocked || t.effectStarts.length >= startLimit) {
          t.startBlocked = true;
          // Refuse further restarts without interrupting a healthy countdown.
          t.error = `${t.def.name}: too many effect-triggered starts. Start from the timer editor to clear the protection.`;
          throw Error(t.error);
        }
        t.effectStarts.push(current);
      } else {
        t.effectStarts = [];
        t.startBlocked = false;
      }
      return [...chain, t.def.id];
    }

    function action(id, command, startSeconds, startContext) {
      const t =
        timers.get(id) || [...timers.values()].find((t) => t.def.name === id);
      if (!t) throw Error("Timer not found.");
      if (!["start", "pause", "resume", "reset", "stop"].includes(command))
        throw Error("Unknown timer action.");
      // An override applies to this run only. Reset and normal Start use the saved value.
      const start = startSeconds ?? t.def.start;
      if (command === "start" && startSeconds != null)
        validate({ ...t.def, start });
      if (command === "start" && !t.def.enabled)
        throw Error("Timer is disabled.");
      const startChain =
        command === "start" ? prepareStart(t, startContext) : null;
      // Update the clocks before applying the command.
      tick();
      // Start fires milestones at the starting value. Preserve fractional seconds
      // on pause so repeated pauses don't introduce drift. Reset restores the start.
      if (command === "start") {
        t.generation++;
        t.pending = Promise.resolve();
        t.startChain = startChain;
        t.fired.clear();
        t.error = null;
        t.value = t.base = start;
        t.runStart = start;
        t.since = now();
        t.partial = 0;
        t.status = "running";
        fire(
          t,
          t.def.milestones.filter((m) => m.at === t.value),
        );
      } else if (command === "pause" && t.status === "running") {
        t.base = t.value;
        t.partial = Math.max(0, now() - t.since) % 1000;
        t.status = "paused";
      } else if (command === "resume" && t.status === "paused") {
        t.since = now() - (t.partial || 0);
        t.status = "running";
      } else if (command === "stop" || command === "reset") {
        t.generation++;
        t.status = "stopped";
        if (command === "reset") {
          t.value = t.base = t.def.start;
          t.runStart = t.def.start;
          t.fired.clear();
        }
      }
      return snapshot(t);
    }
    return {
      save,
      tick,
      action,
      list: () => [...timers.values()].map(snapshot),
      definitions: () => [...timers.values()].map((t) => clone(t.def)),
      remove(id) {
        const t = timers.get(id);
        if (t) {
          t.generation++;
          timers.delete(id);
        }
      },
      async settled() {
        await Promise.all([...timers.values()].map((t) => t.pending));
      },
      close() {
        for (const t of timers.values()) {
          t.generation++;
          t.status = "stopped";
        }
      },
    };
  }
  return { createEngine, validate, format, validGuard };
})();

// Firebot timer editor
const timerPageController = (() => {
  return (
    $scope,
    backendCommunicator,
    $interval,
    $timeout,
    effectHelperService,
  ) => {
    const copy = (value) =>
      JSON.parse(
        JSON.stringify(value, (key, item) =>
          key === "$$hashKey" ? undefined : item,
        ),
      );
    const id = () => require("crypto").randomUUID();
    const effectNames = new Map();
    let refreshing = false;
    let destroyed = false;
    let requests = Promise.resolve();
    let originalDraft = null;

    $scope.timers = [];
    $scope.timerSummary = "";
    $scope.currentTimer = null;
    $scope.draft = null;
    $scope.selectedMilestoneId = null;
    $scope.timelineMode = "milestones";
    $scope.showAllMilestones = false;
    $scope.pending = false;
    $scope.loading = true;

    const isActive = (timer) => ["running", "paused"].includes(timer?.status);
    $scope.isActive = isActive;

    // Serialize requests so polling can't overwrite a newer edit.
    function request(action, data = {}) {
      const next = requests
        .catch(() => {})
        .then(async () => {
          const result = await backendCommunicator.fireEventAsync(
            "evil-timers:request",
            { action, ...data },
          );
          if (!result.ok) throw Error(result.error);
          return result;
        });
      requests = next;
      return next;
    }

    function focus(elementId) {
      $timeout(() => document.getElementById(elementId)?.focus(), 0, false);
    }

    function report(error) {
      if (!destroyed)
        $scope.$evalAsync(() => {
          $scope.error = error.message;
        });
    }

    function formatTime(seconds) {
      if (!Number.isFinite(seconds)) return "—";
      const n = Math.abs(seconds);
      const hours = Math.floor(n / 3600);
      return `${seconds < 0 ? "−" : ""}${hours ? `${hours}:` : ""}${String(Math.floor(n / 60) % 60).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;
    }

    $scope.formatTime = formatTime;
    $scope.timestamp = (at, timer) =>
      timer.direction === "down" && at < 0
        ? `+${formatTime(-at)}`
        : formatTime(at);
    $scope.timeLabel = (at, timer) =>
      timer.direction === "down" && at < 0
        ? `${formatTime(-at)} after zero`
        : formatTime(at);
    $scope.timerState = (timer) =>
      timer.status.charAt(0).toUpperCase() + timer.status.slice(1);
    $scope.effectName = (effect) =>
      effect.effectLabel?.trim() ||
      effectNames.get(effect.type) ||
      effect.type ||
      "Effect";

    function effectsFor(milestone) {
      return milestone.effects?.list ?? [];
    }

    // Normalize Firebot's editor defaults when checking for unsaved changes.
    function draftFingerprint(value) {
      const definition = copy(value);
      for (const milestone of definition.milestones) {
        milestone.effects.runMode ??= "all";
        for (const effect of effectsFor(milestone)) {
          effect.active ??= true;
          effect.percentWeight = milestone.effects.weighted
            ? (effect.percentWeight ?? 0.5)
            : null;
        }
      }
      return JSON.stringify(definition, (_key, item) =>
        item && typeof item === "object" && !Array.isArray(item)
          ? Object.fromEntries(
              Object.keys(item)
                .sort()
                .map((key) => [key, item[key]]),
            )
          : item,
      );
    }

    $scope.effectCount = (milestone) => effectsFor(milestone).length;
    $scope.guardText = (guard) => {
      if (!guard) return "";
      const comparison = guard.operator === "lte" ? "at or below" : "below";
      const target = $scope.timers.find((timer) => timer.name === guard.timer);
      if (!target)
        return `${guard.timer || "Unspecified timer"} (missing timer)`;
      const threshold = $scope.timeLabel(guard.seconds, target);
      const status = guard.requireActive
        ? " · must be running or paused"
        : guard.allowStopped
          ? " · or stopped"
          : "";
      return `${guard.timer} ${comparison} ${threshold}${status}`;
    };

    function sorted(timer) {
      const direction = timer.direction === "down" ? -1 : 1;
      return (timer.milestones ?? [])
        .slice()
        .sort((a, b) => direction * (a.at - b.at));
    }

    function makeRows(timer) {
      const preview = !!$scope.draft;
      const direction = timer.direction === "down" ? -1 : 1;
      const hasRun =
        !preview && (isActive(timer) || timer.status === "finished");
      const from = hasRun ? timer.value : timer.start;
      const reached =
        preview || timer.status === "stopped" ? [] : (timer.fired ?? []);

      const rows = sorted(timer).map((milestone) => {
        const effects = effectsFor(milestone);
        const enabled = effects.filter((effect) => effect.active !== false);
        const beyondEnd =
          timer.end != null && direction * (milestone.at - timer.end) > 0;
        let status;
        if (!effects.length) status = "No effects";
        else if (!enabled.length) status = "Disabled";
        else if (beyondEnd) status = "Beyond end";
        else if (reached.includes(milestone.id)) status = "Reached";
        else if (hasRun && direction * (milestone.at - from) < 0)
          status = "Past";
        else status = preview ? "Planned" : "Pending";

        return {
          id: milestone.id,
          milestone,
          at: milestone.at,
          time: $scope.timestamp(milestone.at, timer),
          afterZero: timer.direction === "down" && milestone.at < 0,
          title:
            (typeof milestone.name === "string" && milestone.name.trim()) ||
            (effects.length ? $scope.effectName(effects[0]) : "No effects yet"),
          effectCount: effects.length,
          enabledCount: enabled.length,
          status,
          conditional: !!milestone.guard,
        };
      });

      // Reached means the clock crossed the timestamp. Conditions, disabled effects
      // and Firebot's queue still determine what runs.
      const next =
        timer.status === "finished"
          ? null
          : rows.find(
              (row) =>
                row.status === "Pending" && direction * (row.at - from) >= 0,
            );
      if (next) next.status = "Next";
      return { rows, next, from };
    }

    function makeTimeline(timer, rows) {
      const direction = timer.direction === "down" ? -1 : 1;
      const coordinate = (time) => direction * time;
      const values = rows
        .map((row) => row.at)
        .filter(Number.isFinite)
        .map(coordinate);
      const configuredStart = Number.isFinite(timer.start) ? timer.start : 0;
      const runStart =
        !$scope.draft && Number.isFinite(timer.runStart)
          ? timer.runStart
          : configuredStart;
      const current =
        Number.isFinite(timer.value) && !$scope.draft
          ? timer.value
          : configuredStart;
      const currentCoordinate = coordinate(current);
      const timing = [coordinate(runStart), currentCoordinate, ...values];
      if (Number.isFinite(timer.end)) timing.push(coordinate(timer.end));

      // Focus on scheduled milestones to make crowded countdowns easier to read.
      const focused = $scope.timelineMode === "milestones" && values.length > 0;
      const rangeStart = Math.min(...(focused ? values : timing));
      let rangeEnd = Math.max(
        ...(focused
          ? [
              ...values,
              ...(Number.isFinite(timer.end) ? [coordinate(timer.end)] : []),
            ]
          : timing),
      );
      if (rangeStart === rangeEnd) rangeEnd = rangeStart + 60;
      const range = rangeEnd - rangeStart;
      const position = (value) =>
        100 *
        Math.min(1, Math.max(0, (coordinate(value) - rangeStart) / range));
      const groups = new Map();

      // Group milestones at the same timestamp under a shared timeline marker.
      for (const row of rows) {
        if (!Number.isFinite(row.at)) continue;
        if (!groups.has(row.at)) groups.set(row.at, []);
        groups.get(row.at).push(row);
      }
      let lastLabelPosition = -100;
      let labelLevel = 0;
      const markers = [...groups.entries()].map(([at, members]) => {
        const pos = position(at);
        const selected = members.some(
          (row) => row.id === $scope.selectedMilestoneId,
        );
        const visible = selected || pos - lastLabelPosition >= 7;
        if (visible) {
          labelLevel = pos - lastLabelPosition < 14 ? 1 - labelLevel : 0;
          lastLabelPosition = pos;
        }
        return {
          key: members[0].id,
          members,
          position: pos,
          label: `${$scope.timestamp(at, timer)}${members.length > 1 ? ` · ${members.length}` : ""}`,
          title: members.map((row) => row.title).join(" / "),
          selected,
          disabled: members.every((row) =>
            ["Disabled", "No effects", "Beyond end"].includes(row.status),
          ),
          reached: members.every((row) => row.status === "Reached"),
          showLabel: visible,
          labelLevel,
        };
      });
      const zeroInRange = rangeStart < 0 && rangeEnd > 0;

      return {
        markers,
        from: $scope.timestamp(direction * rangeStart, timer),
        to: $scope.timestamp(direction * rangeEnd, timer),
        current: $scope.timestamp(current, timer),
        currentPosition: position(current),
        currentOutside:
          currentCoordinate < rangeStart
            ? "Before shown range"
            : currentCoordinate > rangeEnd
              ? "After shown range"
              : "",
        afterZeroStart:
          timer.direction === "down" && rangeEnd > 0 ? position(0) : null,
        showZero: zeroInRange,
        zeroPosition: position(0),
      };
    }

    // Keep the draft separate from live snapshots so polling won't alter edits.
    function updateView() {
      const timer = $scope.draft ?? $scope.currentTimer;
      $scope.displayTimer = timer;
      if (!timer) {
        $scope.rows = [];
        $scope.visibleRows = [];
        $scope.selectedMilestone = null;
        $scope.timeline = null;
        $scope.nextMilestone = null;
        return;
      }
      const { rows, next, from } = makeRows(timer);
      $scope.rows = rows;
      $scope.nextMilestone = next;
      $scope.nextIn = next ? formatTime(Math.abs(next.at - from)) : null;
      if (!rows.some((row) => row.id === $scope.selectedMilestoneId)) {
        $scope.selectedMilestoneId = next?.id ?? rows[0]?.id ?? null;
      }
      const row = rows.find((item) => item.id === $scope.selectedMilestoneId);
      $scope.selectedRow = row ?? null;
      $scope.selectedMilestone = row?.milestone ?? null;
      // Retain missing condition targets so they can be repaired in the editor.
      const guardTarget = $scope.selectedMilestone?.guard?.timer;
      const timerNames = new Set($scope.timers.map((item) => item.name));
      $scope.guardTargets = [...timerNames].map((name) => ({
        name,
        label: name,
      }));
      if (guardTarget && !timerNames.has(guardTarget))
        $scope.guardTargets.push({
          name: guardTarget,
          label: `${guardTarget} (missing timer)`,
        });
      if ($scope.draft || $scope.showAllMilestones) $scope.visibleRows = rows;
      else {
        const direction = timer.direction === "down" ? -1 : 1;
        const upcoming = rows.filter(
          (item) =>
            direction * (item.at - from) >= 0 &&
            ["Next", "Pending", "Disabled", "No effects"].includes(item.status),
        );
        $scope.visibleRows =
          timer.status === "finished" ? [] : upcoming.slice(0, 4);
      }
      $scope.timeline = makeTimeline(timer, rows);
      const runStart =
        !$scope.draft && Number.isFinite(timer.runStart)
          ? timer.runStart
          : timer.start;
      const duration = timer.end == null ? 0 : timer.end - runStart;
      const current = $scope.draft ? timer.start : timer.value;
      $scope.progress =
        duration && Number.isFinite(current) && Number.isFinite(runStart)
          ? Math.round(
              Math.max(0, Math.min(1, (current - runStart) / duration)) * 100,
            )
          : null;
      $scope.draftMissing = !!(
        $scope.draft &&
        !$scope.newDraft &&
        !$scope.currentTimer
      );
    }

    $scope.updateView = updateView;

    function applyTimers(timers) {
      $scope.timers = timers;
      $scope.timerSummary = ["running", "paused", "stopped", "finished"]
        .map((status) => ({
          status,
          count: timers.filter((timer) => timer.status === status).length,
        }))
        .filter(({ count }) => count > 0)
        .map(({ status, count }) =>
          count > 1 && count === timers.length
            ? `All ${status}`
            : `${count} ${status}`,
        )
        .join(" · ");
      $scope.currentTimer =
        timers.find((timer) => timer.id === $scope.selectedTimerId) ?? null;
      if (!$scope.currentTimer && !$scope.draft) {
        $scope.currentTimer = timers.find(isActive) ?? timers[0] ?? null;
        $scope.selectedTimerId = $scope.currentTimer?.id;
        $scope.selectedMilestoneId = null;
        $scope.showOverlayUrl = false;
      }
      updateView();
    }

    async function refresh() {
      if (refreshing || destroyed) return;
      refreshing = true;
      try {
        const result = await request("list");
        if (!destroyed)
          $scope.$evalAsync(() => {
            applyTimers(result.timers);
            $scope.loading = false;
          });
      } catch (error) {
        report(error);
        if (!destroyed)
          $scope.$evalAsync(() => {
            $scope.loading = false;
          });
      } finally {
        refreshing = false;
      }
    }

    function leaveDraft() {
      if ($scope.pending) return false;
      if (
        $scope.draft &&
        draftFingerprint($scope.draft) !== originalDraft &&
        !window.confirm("Discard your unsaved timer changes?")
      )
        return false;
      $scope.draft = null;
      $scope.newDraft = false;
      originalDraft = null;
      return true;
    }

    function beginDraft(definition, isNew) {
      $scope.draft = copy(definition);
      $scope.newDraft = isNew;
      originalDraft = draftFingerprint($scope.draft);
      $scope.error = null;
      $scope.message = null;
      $scope.showOverlayUrl = false;
      updateView();
      focus("et-timer-name");
    }

    $scope.chooseTimer = (timer) => {
      if ($scope.selectedTimerId === timer.id && !$scope.newDraft) return;
      if (!leaveDraft()) return;
      $scope.selectedTimerId = timer.id;
      $scope.selectedMilestoneId = null;
      $scope.showAllMilestones = false;
      $scope.error = null;
      $scope.message = null;
      $scope.showOverlayUrl = false;
      applyTimers($scope.timers);
    };

    $scope.newTimer = () => {
      if (!leaveDraft()) return;
      let name = "NewTimer";
      let suffix = 2;
      while (
        $scope.timers.some(
          (timer) => timer.name.toLowerCase() === name.toLowerCase(),
        )
      )
        name = `NewTimer ${suffix++}`;
      $scope.selectedMilestoneId = null;
      beginDraft(
        {
          id: id(),
          name,
          start: 900,
          end: 0,
          direction: "down",
          enabled: true,
          dryRun: true,
          onlyLive: false,
          milestones: [],
        },
        true,
      );
    };

    $scope.edit = () => {
      if (
        $scope.pending ||
        !$scope.currentTimer ||
        isActive($scope.currentTimer)
      )
        return;
      beginDraft($scope.currentTimer, false);
    };

    $scope.cancelEdit = () => {
      if (!leaveDraft()) return;
      $scope.error = null;
      applyTimers($scope.timers);
      focus("et-edit-timer");
    };

    $scope.selectMilestone = (milestoneId) => {
      $scope.selectedMilestoneId = milestoneId;
      updateView();
    };

    $scope.selectMarker = (marker) => {
      const index = marker.members.findIndex(
        (row) => row.id === $scope.selectedMilestoneId,
      );
      const milestoneId =
        marker.members[(index + 1) % marker.members.length].id;
      $scope.selectMilestone(milestoneId);
      if (!$scope.visibleRows.some((row) => row.id === milestoneId)) {
        $scope.showAllMilestones = true;
        updateView();
      }

      // Wait for Angular to render the row before scrolling. Keep focus on the marker.
      $timeout(
        () => {
          if ($scope.selectedMilestoneId !== milestoneId) return;
          document
            .getElementById(`et-milestone-row-${milestoneId}`)
            ?.scrollIntoView({
              behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)")
                ?.matches
                ? "auto"
                : "smooth",
              block: "nearest",
              inline: "nearest",
            });
        },
        0,
        false,
      );
    };

    $scope.changeTimelineMode = (mode) => {
      $scope.timelineMode = mode;
      updateView();
    };
    $scope.toggleMilestones = () => {
      $scope.showAllMilestones = !$scope.showAllMilestones;
      updateView();
    };

    $scope.addTrigger = () => {
      const draft = $scope.draft;
      if (!draft || $scope.pending || draft.milestones.length >= 200) return;
      const start = Number.isFinite(draft.start) ? draft.start : 60;
      const end = Number.isFinite(draft.end)
        ? draft.end
        : draft.direction === "down"
          ? -604800
          : 604800;
      const low = Math.min(start, end);
      const high = Math.max(start, end);
      const milestone = {
        id: id(),
        at: Math.max(low, Math.min(high, 60)),
        effects: { id: id(), runMode: "all", list: [] },
      };
      draft.milestones.push(milestone);
      $scope.selectMilestone(milestone.id);
      focus("et-milestone-at");
    };

    $scope.removeTrigger = () => {
      const milestone = $scope.selectedMilestone;
      if (!$scope.draft || !milestone || $scope.pending) return;
      if (
        effectsFor(milestone).length &&
        !window.confirm("Remove this milestone and its effects from the draft?")
      )
        return;
      $scope.draft.milestones = $scope.draft.milestones.filter(
        (item) => item.id !== milestone.id,
      );
      $scope.selectedMilestoneId = null;
      updateView();
    };

    $scope.addGuard = (milestone) => {
      if (!$scope.draft || $scope.pending || milestone.guard) return;
      milestone.guard = { timer: "", operator: "lte", seconds: 0 };
      updateView();
    };

    $scope.removeGuard = (milestone) => {
      if (!$scope.draft || $scope.pending) return;
      delete milestone.guard;
      updateView();
    };

    $scope.updateGuardMode = (guard, option) => {
      if (guard[option]) {
        // The active-only and allow-stopped options are mutually exclusive.
        delete guard[
          option === "requireActive" ? "allowStopped" : "requireActive"
        ];
      }
      updateView();
    };

    // Apply Firebot editor updates by milestone ID, even if selection has changed.
    $scope.updateEffects = (milestoneId, effects) => {
      const milestone = $scope.draft?.milestones.find(
        (item) => item.id === milestoneId,
      );
      if (milestone) {
        milestone.effects = effects;
        updateView();
      }
    };

    $scope.overlayUrl = () =>
      `http://127.0.0.1:7472/plugins/evil-timers/overlay?timer=${encodeURIComponent($scope.currentTimer?.name ?? "Countdown")}`;
    $scope.copyOverlayUrl = () => {
      if (!$scope.currentTimer) return;
      try {
        require("electron").clipboard.writeText($scope.overlayUrl());
        $scope.showOverlayUrl = false;
        $scope.message = "Overlay URL copied.";
      } catch {
        $scope.showOverlayUrl = true;
        focus("et-overlay-url");
      }
    };

    async function perform(action, data, onSuccess) {
      if ($scope.pending) return;
      $scope.pending = true;
      $scope.error = null;
      $scope.message = null;
      try {
        const result = await request(action, data);
        if (!destroyed)
          $scope.$evalAsync(() => {
            $scope.pending = false;
            onSuccess?.(result);
            applyTimers(result.timers);
          });
      } catch (error) {
        if (!destroyed)
          $scope.$evalAsync(() => {
            $scope.pending = false;
            $scope.error = error.message;
          });
      }
    }

    $scope.save = () => {
      if (
        !$scope.draft ||
        $scope.pending ||
        $scope.draftMissing ||
        (!$scope.newDraft && isActive($scope.currentTimer))
      )
        return;
      const definition = copy($scope.draft);
      definition.end ??= null;
      return perform("save", { definition }, () => {
        $scope.selectedTimerId = definition.id;
        $scope.draft = null;
        $scope.newDraft = false;
        originalDraft = null;
        $scope.message = "Timer saved.";
        focus("et-edit-timer");
      });
    };

    $scope.control = (timer, command) => {
      if (!timer || ($scope.draft && command !== "stop")) return;
      return perform("control", { id: timer.id, command });
    };

    $scope.remove = () => {
      if (
        !$scope.draft ||
        $scope.newDraft ||
        $scope.draftMissing ||
        isActive($scope.currentTimer) ||
        $scope.pending
      )
        return;
      if (!window.confirm(`Delete ${$scope.draft.name}?`)) return;
      return perform("remove", { id: $scope.draft.id }, () => {
        $scope.draft = null;
        originalDraft = null;
        $scope.selectedTimerId = null;
        $scope.selectedMilestoneId = null;
        $scope.message = "Timer deleted.";
      });
    };

    // Prefer custom effect labels and fall back to Firebot's registered names.
    effectHelperService
      .getAllEffectDefinitions()
      .then((definitions) => {
        if (destroyed) return;
        $scope.$evalAsync(() => {
          definitions.forEach((definition) =>
            effectNames.set(definition.id, definition.name),
          );
          updateView();
        });
      })
      .catch(() => {});

    const interval = $interval(refresh, 1000);
    $scope.$on("$destroy", () => {
      destroyed = true;
      $interval.cancel(interval);
    });
    refresh();
  };
})();

// Milestone conditions
const timerGuard = (() => {
  // Evaluate conditions at dispatch. Active includes running and paused timers.
  // A missing target fails the condition.
  function allows(guard, timers) {
    if (guard == null) return true;
    if (!timerEngine.validGuard(guard)) return false;
    const timer = timers.find((t) => t.name === guard.timer);
    if (!timer) return false;
    if (guard.requireActive && !["running", "paused"].includes(timer.status))
      return false;
    // A stopped target can pass regardless of its displayed value.
    if (guard.allowStopped && timer.status === "stopped") return true;
    if (!Number.isFinite(guard.seconds) || !Number.isFinite(timer.value))
      return false;
    // Below 2:00 excludes 2:00 itself. At or below includes it.
    return guard.operator === "lt"
      ? timer.value < guard.seconds
      : guard.operator === "lte"
        ? timer.value <= guard.seconds
        : false;
  }
  return { allows };
})();

// Timer editor HTML
const timerPageTemplate = /* html */ `
<div class="evil-timers">
  <style>

    .evil-timers {
      --et-bg: #15191e;
      --et-panel: #20262d;
      --et-sub: #272e36;
      --et-hover: #303b45;
      --et-ink: #f1f4f7;
      --et-muted: #afbcc7;
      --et-line: #3c4854;
      --et-accent: #74dce4;
      --et-accent-bg: #293c44;
      --et-green: #91e1b2;
      --et-orange: #ffd099;
      --et-red: #ff9da6;
      --et-radius: 11px;
      --et-gap: 15px;
      color-scheme: dark;
      color: var(--et-ink);
      background: var(--et-bg);
      border: 1px solid var(--et-line);
      border-radius: 13px;
      margin: 18px auto;
      max-width: 1500px;
      width: calc(100% - 36px);
      font-size: 13px;
      line-height: 1.5;
      container-type: inline-size;
    }

    .evil-timers * {
      box-sizing: border-box;
    }
    .evil-timers h1,
    .evil-timers h2,
    .evil-timers h3,
    .evil-timers p {
      margin: 0;
    }
    .evil-timers h1 {
      font-size: 22px;
      font-weight: 650;
      line-height: 1.2;
    }
    .evil-timers h2 {
      font-size: 17px;
      font-weight: 650;
      line-height: 1.35;
    }
    .evil-timers h3 {
      font-size: 14px;
      font-weight: 650;
      line-height: 1.4;
    }
    .evil-timers .et-muted {
      color: var(--et-muted);
    }
    .evil-timers .et-caption {
      color: var(--et-muted);
      font-size: 12px;
    }
    .evil-timers .et-mono {
      font-family: "Cascadia Mono", Consolas, ui-monospace, monospace;
      font-variant-numeric: tabular-nums;
      font-weight: 600;
      letter-spacing: -0.035em;
    }
    .evil-timers .et-row,
    .evil-timers .et-spread {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .evil-timers .et-spread {
      justify-content: space-between;
      gap: 12px;
    }
    .evil-timers .et-stack {
      display: flex;
      flex-direction: column;
      gap: var(--et-gap);
      min-width: 0;
    }
    .evil-timers .et-heading {
      display: flex;
      flex-direction: column;
      gap: 3px;
      min-width: 0;
    }
    .evil-timers .et-panel {
      min-width: 0;
      background: var(--et-panel);
      border: 1px solid var(--et-line);
      border-radius: var(--et-radius);
    }
    .evil-timers .et-pad {
      padding: var(--et-gap);
    }
    .evil-timers .et-rule {
      height: 1px;
      background: var(--et-line);
      border: 0;
      margin: 0;
    }

    .evil-timers .et-header {
      padding: 17px 20px;
      background: var(--et-panel);
      border-bottom: 1px solid var(--et-line);
      border-radius: 12px 12px 0 0;
    }
    .evil-timers .et-brand {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .evil-timers .et-brand-icon {
      display: grid;
      place-items: center;
      width: 40px;
      height: 40px;
      border-radius: 10px;
      background: var(--et-accent-bg);
      color: var(--et-accent);
      font-size: 22px;
    }
    .evil-timers .et-content {
      padding: var(--et-gap);
    }
    .evil-timers .et-layout {
      display: grid;
      grid-template-columns: 212px minmax(0, 1fr);
      align-items: start;
      gap: var(--et-gap);
    }
    .evil-timers .et-workspace {
      min-width: 0;
    }
    .evil-timers .et-nav {
      padding: 9px;
      display: grid;
      gap: 5px;
      min-width: 0;
    }
    .evil-timers .et-nav-label {
      color: var(--et-muted);
      font-size: 12px;
      font-weight: 600;
      padding: 6px 8px 3px;
    }
    .evil-timers .et-nav-item {
      text-align: left;
      width: 100%;
      min-width: 0;
      display: grid;
      gap: 5px;
      padding: 11px 10px;
      color: var(--et-ink);
      background: transparent;
      border: 1px solid transparent;
      border-radius: 8px;
    }
    .evil-timers .et-nav-item:hover {
      background: var(--et-sub);
    }
    .evil-timers .et-nav-item[aria-pressed="true"] {
      border-color: var(--et-accent);
      background: var(--et-accent-bg);
    }
    .evil-timers .et-nav-name {
      font-weight: 650;
      overflow-wrap: anywhere;
    }
    .evil-timers .et-nav-time {
      font-size: 24px;
      line-height: 1.1;
    }
    .evil-timers .et-nav-draft {
      border: 1px dashed var(--et-accent);
      color: var(--et-accent);
      padding: 10px;
      border-radius: 8px;
    }

    .evil-timers .et-button,
    .evil-timers .et-nav-item,
    .evil-timers .et-pin,
    .evil-timers .et-list-row {
      font: inherit;
      cursor: pointer;
    }
    .evil-timers .et-button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 7px;
      font-weight: 600;
      white-space: nowrap;
      min-height: 35px;
      padding: 6px 11px;
      border: 1px solid var(--et-line);
      border-radius: 7px;
      background: var(--et-panel);
      color: var(--et-ink);
    }
    .evil-timers .et-button:hover:not(:disabled) {
      background: var(--et-hover);
    }
    .evil-timers .et-primary {
      background: var(--et-accent);
      border-color: var(--et-accent);
      color: #10252b;
    }
    .evil-timers .et-primary:hover:not(:disabled) {
      background: #9de8ed;
    }
    .evil-timers .et-ghost {
      background: transparent;
      border-color: transparent;
      color: var(--et-muted);
    }
    .evil-timers .et-danger {
      background: transparent;
      color: var(--et-red);
      border-color: #79464d;
    }
    .evil-timers .et-button:disabled,
    .evil-timers .et-nav-item:disabled {
      opacity: 0.55;
      cursor: default;
    }
    .evil-timers .et-button:focus-visible,
    .evil-timers .et-nav-item:focus-visible,
    .evil-timers .et-list-row:focus-visible,
    .evil-timers .et-pin:focus-visible,
    .evil-timers .et-input:focus-visible,
    .evil-timers input[type="checkbox"]:focus-visible {
      outline: 2px solid var(--et-accent);
      outline-offset: 3px;
    }

    .evil-timers .et-chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      min-height: 24px;
      font-size: 11px;
      font-weight: 550;
      padding: 3px 8px;
      border-radius: 5px;
      background: var(--et-sub);
      color: var(--et-muted);
      white-space: nowrap;
    }
    .evil-timers .et-chip .et-dot {
      width: 7px;
      height: 7px;
      flex: none;
      border-radius: 50%;
      background: currentColor;
    }
    .evil-timers .et-chip.running,
    .evil-timers .et-chip.reached {
      color: var(--et-green);
      background: #31423c;
    }
    .evil-timers .et-chip.paused,
    .evil-timers .et-chip.dry,
    .evil-timers .et-chip.beyond {
      color: var(--et-orange);
      background: #403831;
    }
    .evil-timers .et-chip.next {
      color: var(--et-accent);
      background: var(--et-accent-bg);
    }
    .evil-timers .et-clock {
      font-size: clamp(43px, 5.3cqw, 64px);
      line-height: 1.12;
      white-space: nowrap;
    }
    .evil-timers .et-clock.running {
      color: var(--et-accent);
    }
    .evil-timers .et-clock.paused {
      color: var(--et-orange);
    }
    .evil-timers .et-hero {
      display: grid;
      grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.85fr);
      gap: 11px 18px;
      padding: 18px;
      align-items: center;
    }
    .evil-timers .et-hero-heading,
    .evil-timers .et-overlay-url {
      grid-column: 1 / -1;
    }
    .evil-timers .et-hero-heading h2 {
      overflow-wrap: anywhere;
    }
    .evil-timers .et-overlay-url {
      display: grid;
      gap: 5px;
    }
    .evil-timers .et-time-box {
      display: flex;
      flex-direction: column;
      gap: 11px;
      align-items: flex-start;
      min-width: 0;
    }
    .evil-timers .et-next-card {
      display: grid;
      gap: 7px;
      padding: 13px;
      border-left: 2px solid var(--et-accent);
      background: var(--et-sub);
      border-radius: 0 8px 8px 0;
      min-width: 0;
    }
    .evil-timers .et-next-time {
      font-size: 22px;
    }
    .evil-timers .et-transport {
      display: flex;
      gap: 7px;
      flex-wrap: wrap;
    }
    .evil-timers .et-progress {
      height: 7px;
      background: var(--et-sub);
      border-radius: 6px;
      overflow: hidden;
      margin: 5px 0 0;
    }
    .evil-timers .et-progress span {
      display: block;
      height: 100%;
      background: var(--et-accent);
      border-radius: 6px;
    }
    .evil-timers .et-unlimited {
      color: var(--et-muted);
      font-size: 12px;
    }

    .evil-timers .et-timeline-panel {
      padding: 13px 16px 15px;
    }
    .evil-timers .et-range-picker {
      display: inline-flex;
      border: 1px solid var(--et-line);
      border-radius: 7px;
      padding: 2px;
      gap: 2px;
    }
    .evil-timers .et-range-picker .et-button {
      border: 0;
      min-height: 30px;
      padding: 4px 9px;
      background: transparent;
      color: var(--et-muted);
    }
    .evil-timers .et-range-picker .et-button[aria-pressed="true"] {
      background: var(--et-accent-bg);
      color: var(--et-accent);
    }
    .evil-timers .et-timeline {
      position: relative;
      height: 122px;
      margin: 15px 16px 0;
    }
    .evil-timers .et-track {
      position: absolute;
      top: 39px;
      left: 0;
      right: 0;
      height: 4px;
      background: var(--et-line);
      border-radius: 4px;
    }
    .evil-timers .et-track-past {
      position: absolute;
      top: 39px;
      left: 0;
      height: 4px;
      background: var(--et-accent);
      border-radius: 4px;
    }
    .evil-timers .et-after-zone {
      position: absolute;
      top: 23px;
      bottom: 18px;
      right: 0;
      border-radius: 5px;
      background: #2a3942;
    }
    .evil-timers .et-zero-line {
      position: absolute;
      top: 17px;
      bottom: 16px;
      border-left: 1px dashed var(--et-muted);
      opacity: 0.62;
    }
    .evil-timers .et-playhead {
      position: absolute;
      top: 16px;
      height: 49px;
      width: 2px;
      background: var(--et-accent);
      transform: translateX(-50%);
    }
    .evil-timers .et-playhead-label {
      position: absolute;
      left: 50%;
      top: -14px;
      transform: translateX(-50%);
      padding: 2px 6px;
      border-radius: 4px;
      background: var(--et-accent);
      color: #10252b;
      font-size: 11px;
      font-weight: 650;
      white-space: nowrap;
    }
    .evil-timers .et-playhead-label.edge-start {
      left: 0;
      transform: none;
    }
    .evil-timers .et-playhead-label.edge-end {
      left: auto;
      right: 0;
      transform: none;
    }
    .evil-timers .et-pin {
      position: absolute;
      top: 41px;
      transform: translate(-50%, -50%);
      display: grid;
      place-items: center;
      width: 26px;
      height: 26px;
      padding: 0;
      border: 0;
      border-radius: 50%;
      overflow: visible;
      background: transparent;
      color: var(--et-muted);
      z-index: 2;
    }
    .evil-timers .et-pin::before {
      content: "";
      height: 12px;
      width: 12px;
      border-radius: 50%;
      background: var(--et-panel);
      border: 2px solid currentColor;
    }
    .evil-timers .et-pin.reached {
      color: var(--et-accent);
    }
    .evil-timers .et-pin.reached::before {
      background: var(--et-accent);
    }
    .evil-timers .et-pin.inactive::before {
      border-style: dashed;
    }
    .evil-timers .et-pin[aria-pressed="true"] {
      color: var(--et-accent);
      z-index: 3;
    }
    .evil-timers .et-pin[aria-pressed="true"]::before {
      background: var(--et-accent);
      outline: 3px solid var(--et-panel);
      box-shadow: 0 0 0 4px var(--et-accent);
    }
    .evil-timers .et-pin-label {
      position: absolute;
      top: 29px;
      left: 50%;
      transform: translateX(-50%);
      font-size: 11.5px;
      white-space: nowrap;
      color: var(--et-muted);
    }
    .evil-timers .et-pin-label.second {
      top: 49px;
    }
    .evil-timers .et-pin:hover .et-pin-label {
      color: var(--et-accent);
    }
    .evil-timers .et-pin-label.selected {
      color: var(--et-accent);
      font-weight: 700;
    }
    .evil-timers .et-pin-label.inactive {
      text-decoration: line-through;
    }
    .evil-timers .et-pin-label.edge-start {
      transform: none;
    }
    .evil-timers .et-pin-label.edge-end {
      transform: translateX(-100%);
    }

    .evil-timers .et-milestone-layout {
      display: grid;
      grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.85fr);
      align-items: start;
      gap: var(--et-gap);
    }
    .evil-timers .et-milestone-layout.editing {
      grid-template-columns: minmax(0, 0.8fr) minmax(0, 1.2fr);
    }
    .evil-timers .et-list-header,
    .evil-timers .et-list-row {
      width: 100%;
      display: grid;
      grid-template-columns: 78px minmax(0, 1fr) auto;
      gap: 10px;
      padding: 10px 12px;
      align-items: center;
    }
    .evil-timers .et-list-header {
      color: var(--et-muted);
      font-size: 11px;
      font-weight: 600;
      border-bottom: 1px solid var(--et-line);
    }
    .evil-timers .et-list-row {
      min-height: 56px;
      scroll-margin-block: 12px;
      text-align: left;
      color: var(--et-ink);
      background: transparent;
      border: 0;
      border-bottom: 1px solid var(--et-line);
    }
    .evil-timers .et-list-row:last-child {
      border-bottom: 0;
    }
    .evil-timers .et-list-row:hover {
      background: var(--et-sub);
    }
    .evil-timers .et-list-row[aria-pressed="true"] {
      box-shadow: inset 3px 0 0 var(--et-accent);
      background: var(--et-accent-bg);
    }
    .evil-timers .et-list-title {
      font-weight: 600;
      overflow-wrap: anywhere;
      display: block;
    }
    .evil-timers .et-list-detail {
      display: block;
      color: var(--et-muted);
      font-size: 11.5px;
      overflow-wrap: anywhere;
    }
    .evil-timers .et-list-state {
      text-align: right;
    }
    .evil-timers .et-inspector {
      display: grid;
      gap: 10px;
      align-content: start;
    }
    .evil-timers .et-effect-list {
      display: grid;
      gap: 7px;
    }
    .evil-timers .et-effect {
      display: flex;
      align-items: center;
      gap: 9px;
      min-width: 0;
      padding: 9px;
      background: var(--et-sub);
      border: 1px solid var(--et-line);
      border-radius: 7px;
    }
    .evil-timers .et-effect-icon {
      width: 34px;
      height: 34px;
      display: grid;
      place-items: center;
      border-radius: 7px;
      color: var(--et-accent);
      background: var(--et-accent-bg);
      flex: none;
    }
    .evil-timers .et-effect-text {
      flex: 1;
      min-width: 0;
      overflow-wrap: anywhere;
    }
    .evil-timers .et-effect-text strong {
      display: block;
      font-size: 12.5px;
    }
    .evil-timers .et-condition {
      display: flex;
      gap: 8px;
      align-items: flex-start;
      background: var(--et-sub);
      padding: 8px 10px;
      border-radius: 7px;
      overflow-wrap: anywhere;
    }
    .evil-timers .et-condition i {
      color: var(--et-accent);
      margin-top: 2px;
    }
    .evil-timers .et-guard-editor {
      border: 1px solid var(--et-line);
      border-radius: 7px;
      padding: 10px;
      gap: 8px;
    }
    .evil-timers .et-guard-fields {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
      gap: 9px;
    }
    .evil-timers .et-note {
      font-size: 12px;
      background: var(--et-sub);
      border-radius: 6px;
      padding: 8px 10px;
      color: var(--et-muted);
    }

    .evil-timers .et-fields {
      display: grid;
      grid-template-columns: minmax(0, 1.2fr) repeat(3, minmax(0, 1fr));
      gap: 12px;
    }
    .evil-timers .et-field {
      display: grid;
      gap: 5px;
      color: var(--et-ink);
      font-weight: 550;
      min-width: 0;
      margin: 0;
    }
    .evil-timers .et-input {
      background: var(--et-bg);
      color: var(--et-ink);
      border: 1px solid var(--et-line);
      border-radius: 7px;
      min-height: 37px;
      min-width: 0;
      width: 100%;
      padding: 7px 10px;
      font: inherit;
    }
    .evil-timers .et-checks {
      display: flex;
      gap: 18px;
      flex-wrap: wrap;
    }
    .evil-timers .et-check {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      min-width: 0;
      margin: 0;
      font-weight: 550;
    }
    .evil-timers .et-check input {
      accent-color: var(--et-accent);
      width: 16px;
      height: 16px;
      flex: none;
      margin: 3px 0 0;
    }
    .evil-timers .et-check small {
      display: block;
      color: var(--et-muted);
      font-size: 11.5px;
      font-weight: 400;
    }
    .evil-timers .et-native-editor {
      min-width: 0;
    }
    .evil-timers .et-native-editor :is(.effect-list, .effect-list-container) {
      min-width: 0;
    }
    .evil-timers .et-notice {
      padding: 9px 12px;
      border-radius: 7px;
      background: #31423c;
      color: var(--et-green);
      font-weight: 550;
      overflow-wrap: anywhere;
    }
    .evil-timers .et-notice.error {
      background: #422c32;
      color: var(--et-red);
    }
    .evil-timers .et-empty {
      padding: 35px 20px;
      text-align: center;
      max-width: 460px;
      margin: 0 auto;
      display: grid;
      justify-items: center;
      gap: 14px;
    }
    .evil-timers .et-empty > i {
      color: var(--et-accent);
      font-size: 36px;
    }
    .evil-timers .et-footer {
      min-height: 36px;
      border-top: 1px solid var(--et-line);
      border-radius: 0 0 12px 12px;
      color: var(--et-muted);
      background: var(--et-panel);
      padding: 9px 18px;
      font-size: 11px;
    }

    @container (max-width: 1060px) {
      .evil-timers .et-layout {
        grid-template-columns: 190px minmax(0, 1fr);
      }
      .evil-timers .et-milestone-layout.editing {
        grid-template-columns: 1fr;
      }
    }
    @container (max-width: 800px) {
      .evil-timers .et-layout {
        grid-template-columns: 164px minmax(0, 1fr);
      }
      .evil-timers .et-hero,
      .evil-timers .et-milestone-layout {
        grid-template-columns: 1fr;
      }
      .evil-timers .et-fields {
        grid-template-columns: 1fr 1fr;
      }
      .evil-timers .et-pin-label:not(.selected):not(.edge-start):not(.edge-end) {
        display: none;
      }
    }
    @container (max-width: 570px) {
      .evil-timers .et-layout {
        grid-template-columns: 1fr;
      }
      .evil-timers .et-nav {
        grid-template-columns: repeat(auto-fit, minmax(118px, 1fr));
      }
      .evil-timers .et-nav-label {
        grid-column: 1 / -1;
      }
      .evil-timers .et-nav-time {
        font-size: 20px;
      }
      .evil-timers .et-content {
        padding: 11px;
      }
      .evil-timers .et-header {
        padding: 14px;
      }
      .evil-timers .et-list-header,
      .evil-timers .et-list-row {
        grid-template-columns: 62px minmax(0, 1fr) auto;
        gap: 7px;
        padding-inline: 8px;
      }
    }
    @media (pointer: coarse) {
      .evil-timers .et-button,
      .evil-timers .et-input {
        min-height: 44px;
      }
      .evil-timers .et-input {
        font-size: 16px;
      }
    }

  </style>

  <header class="et-header et-spread">
    <div class="et-brand">
      <span class="et-brand-icon"
        ><i class="fal fa-stopwatch" aria-hidden="true"></i
      ></span>
      <div class="et-heading">
        <h1>{{timers.length}} {{timers.length === 1 ? 'timer' : 'timers'}}</h1>
        <span class="et-caption" ng-if="timerSummary">{{timerSummary}}</span>
      </div>
    </div>
    <div class="et-row">
      <button
        type="button"
        class="et-button et-primary"
        ng-click="newTimer()"
        ng-disabled="pending"
      >
        <i class="far fa-plus" aria-hidden="true"></i> New timer
      </button>
    </div>
  </header>

  <div class="et-content et-stack">
    <div class="et-notice error" role="alert" ng-if="error">{{error}}</div>
    <div class="et-notice" role="status" ng-if="message">{{message}}</div>

    <p class="et-muted" role="status" ng-if="loading">Loading timers...</p>
    <div class="et-panel et-empty" ng-if="!loading && !displayTimer">
      <i class="fal fa-stopwatch" aria-hidden="true"></i>
      <h2>Create your first timer</h2>
      <p class="et-muted">
        Set a countdown or count-up timer and add Firebot effects at the times
        you choose.
      </p>
      <button type="button" class="et-button et-primary" ng-click="newTimer()">
        New timer
      </button>
    </div>

    <div class="et-layout" ng-if="displayTimer">
      <nav class="et-panel et-nav" aria-label="Your timers">
        <div class="et-nav-label">Your timers</div>
        <button
          type="button"
          class="et-nav-item"
          ng-repeat="t in timers track by t.id"
          ng-click="chooseTimer(t)"
          ng-disabled="pending"
          ng-attr-aria-pressed="{{!newDraft && currentTimer.id === t.id}}"
          ng-attr-aria-label="{{t.name + ', ' + timeLabel(t.value, t) + ', ' + timerState(t)}}"
        >
          <span class="et-nav-name">{{t.name}}</span>
          <span class="et-nav-time et-mono">{{timestamp(t.value, t)}}</span>
          <span class="et-caption" ng-if="t.direction === 'down' && t.value < 0"
            >after zero</span
          >
          <span class="et-row">
            <span class="et-chip" ng-class="t.status"
              ><span class="et-dot" aria-hidden="true"></span
              >{{timerState(t)}}</span
            >
            <span class="et-chip dry" ng-if="t.dryRun">Dry run</span>
            <span class="et-chip" ng-if="!t.enabled">Disabled</span>
          </span>
          <span class="et-caption" ng-if="t.error" style="color: var(--et-red)"
            >{{t.error}}</span
          >
        </button>
        <div class="et-nav-draft" ng-if="newDraft" aria-current="true">
          <strong>{{draft.name || 'New timer'}}</strong>
          <div class="et-caption">Unsaved timer</div>
        </div>
      </nav>

      <div class="et-workspace et-stack">
        <section
          class="et-panel et-hero"
          ng-if="!draft"
          aria-label="Selected timer"
        >
          <div class="et-spread et-hero-heading">
            <div class="et-heading">
              <span class="et-caption">Selected timer</span>
              <h2>{{currentTimer.name}}</h2>
            </div>
            <div class="et-row">
              <span class="et-chip" ng-class="currentTimer.status"
                ><span class="et-dot" aria-hidden="true"></span
                >{{timerState(currentTimer)}}</span
              >
              <button
                type="button"
                class="et-button et-ghost"
                ng-click="copyOverlayUrl()"
                ng-disabled="pending"
              >
                <i class="far fa-link" aria-hidden="true"></i> Copy overlay URL
              </button>
              <button
                type="button"
                id="et-edit-timer"
                class="et-button"
                ng-click="edit()"
                ng-disabled="pending || isActive(currentTimer)"
              >
                <i class="far fa-pencil" aria-hidden="true"></i> Edit timer
              </button>
            </div>
          </div>
          <div class="et-time-box">
            <div
              class="et-clock et-mono"
              ng-class="currentTimer.status"
              aria-label="Current timer value"
            >
              {{timestamp(currentTimer.value, currentTimer)}}
            </div>
            <div class="et-row">
              <span class="et-chip" ng-class="{dry: currentTimer.dryRun}"
                >{{currentTimer.dryRun ? 'Dry run' : 'Effects enabled'}}</span
              >
              <span class="et-chip" ng-if="!currentTimer.enabled"
                >Disabled</span
              >
              <span class="et-chip" ng-if="currentTimer.onlyLive"
                >Live only</span
              >
              <span class="et-caption"
                >{{currentTimer.direction === 'down' ? 'Countdown' : 'Count
                up'}} · {{currentTimer.end == null ? 'Unlimited' : 'Ends ' +
                timeLabel(currentTimer.end, currentTimer)}}</span
              >
              <span
                class="et-caption"
                ng-if="currentTimer.direction === 'down' && currentTimer.value < 0"
                >Current time is after zero</span
              >
            </div>
            <div class="et-transport" aria-label="Timer controls">
              <button
                type="button"
                class="et-button et-primary"
                ng-if="!isActive(currentTimer)"
                ng-click="control(currentTimer, 'start')"
                ng-disabled="pending || !currentTimer.enabled"
              >
                <i class="far fa-play" aria-hidden="true"></i> Start
              </button>
              <button
                type="button"
                class="et-button et-primary"
                ng-if="currentTimer.status === 'running'"
                ng-click="control(currentTimer, 'pause')"
                ng-disabled="pending"
              >
                <i class="far fa-pause" aria-hidden="true"></i> Pause
              </button>
              <button
                type="button"
                class="et-button et-primary"
                ng-if="currentTimer.status === 'paused'"
                ng-click="control(currentTimer, 'resume')"
                ng-disabled="pending"
              >
                <i class="far fa-play" aria-hidden="true"></i> Resume
              </button>
              <button
                type="button"
                class="et-button"
                ng-click="control(currentTimer, 'stop')"
                ng-disabled="pending || !isActive(currentTimer)"
              >
                <i class="far fa-stop" aria-hidden="true"></i> Stop
              </button>
              <button
                type="button"
                class="et-button"
                ng-click="control(currentTimer, 'reset')"
                ng-disabled="pending"
              >
                <i class="far fa-undo" aria-hidden="true"></i> Reset
              </button>
            </div>
            <p class="et-caption" ng-if="isActive(currentTimer)">
              Stop the timer to edit its settings or effects.
            </p>
          </div>
          <div class="et-stack">
            <div class="et-next-card" ng-if="nextMilestone">
              <div class="et-spread">
                <span class="et-caption"
                  >{{isActive(currentTimer) ? 'Next milestone' : 'Next after
                  start'}}</span
                ><span class="et-next-time et-mono"
                  >{{nextMilestone.time}}</span
                >
              </div>
              <h3>{{nextMilestone.title}}</h3>
              <span class="et-caption"
                >{{nextMilestone.effectCount}} {{nextMilestone.effectCount === 1
                ? 'effect' : 'effects'}}<span
                  ng-if="nextMilestone.effectCount !== nextMilestone.enabledCount"
                >
                  · {{nextMilestone.enabledCount}} enabled</span
                >
                · {{nextIn}} away</span
              >
            </div>
            <div class="et-next-card" ng-if="!nextMilestone">
              <span class="et-caption">Milestones</span>
              <h3>No upcoming enabled effects</h3>
            </div>
            <div ng-if="progress !== null">
              <div class="et-spread et-caption">
                <span
                  >Start {{timeLabel(currentTimer.runStart != null ?
                  currentTimer.runStart : currentTimer.start,
                  currentTimer)}}</span
                ><span>End {{timeLabel(currentTimer.end, currentTimer)}}</span>
              </div>
              <div
                class="et-progress"
                role="progressbar"
                aria-label="Timer progress"
                aria-valuemin="0"
                aria-valuemax="100"
                ng-attr-aria-valuenow="{{progress}}"
              >
                <span ng-style="{'width': progress + '%'}"></span>
              </div>
            </div>
            <span class="et-unlimited" ng-if="progress === null"
              >Unlimited timer</span
            >
          </div>
          <div class="et-overlay-url" ng-if="showOverlayUrl">
            <label class="et-field" for="et-overlay-url">Overlay URL</label>
            <input
              id="et-overlay-url"
              class="et-input"
              readonly
              ng-value="overlayUrl()"
              ng-click="$event.target.select()"
            />
            <p class="et-caption">
              Select and copy this URL into a browser source.
            </p>
          </div>
        </section>

        <section
          class="et-panel et-pad et-stack"
          ng-if="draft"
          aria-label="Timer settings"
        >
          <div class="et-spread">
            <div class="et-heading">
              <h2>{{newDraft ? 'New timer' : 'Edit timer'}}</h2>
              <span class="et-caption">{{draft.name || 'Unnamed timer'}}</span>
            </div>
            <div class="et-row">
              <button
                type="button"
                class="et-button et-ghost"
                ng-click="cancelEdit()"
                ng-disabled="pending"
              >
                Cancel
              </button>
              <button
                type="button"
                class="et-button et-primary"
                ng-click="save()"
                ng-disabled="pending || draftMissing || (!newDraft && isActive(currentTimer))"
              >
                <i class="far fa-check" aria-hidden="true"></i> {{pending ?
                'Saving...' : 'Save timer'}}
              </button>
            </div>
          </div>
          <div
            class="et-notice error et-spread"
            role="alert"
            ng-if="!newDraft && isActive(currentTimer)"
          >
            <span
              >The timer started while you were editing. Stop it before saving
              your changes.</span
            >
            <button
              type="button"
              class="et-button"
              ng-click="control(currentTimer, 'stop')"
              ng-disabled="pending"
            >
              Stop timer
            </button>
          </div>
          <p class="et-notice error" role="alert" ng-if="draftMissing">
            This timer was removed while you were editing. Cancel to return to
            the timer list.
          </p>
          <div class="et-fields">
            <label class="et-field"
              >Timer name<input
                id="et-timer-name"
                class="et-input"
                maxlength="60"
                ng-model="draft.name"
                ng-disabled="pending"
            /></label>
            <label class="et-field"
              >Direction<select
                class="et-input"
                ng-model="draft.direction"
                ng-change="updateView()"
                ng-disabled="pending"
              >
                <option value="down">Count down</option>
                <option value="up">Count up</option>
              </select></label
            >
            <label class="et-field"
              >Start (seconds)<input
                class="et-input"
                type="number"
                step="1"
                ng-model="draft.start"
                ng-change="updateView()"
                ng-disabled="pending"
            /></label>
            <label class="et-field"
              >End (seconds)<input
                class="et-input"
                type="number"
                step="1"
                placeholder="Unlimited"
                ng-model="draft.end"
                ng-change="updateView()"
                ng-disabled="pending"
            /></label>
          </div>
          <p class="et-caption">
            Leave the end blank for unlimited. Use negative timestamps on a
            countdown for effects after zero.
          </p>
          <hr class="et-rule" />
          <div class="et-checks">
            <label class="et-check"
              ><input
                type="checkbox"
                ng-model="draft.enabled"
                ng-disabled="pending"
              /><span>Enabled</span></label
            >
            <label class="et-check"
              ><input
                type="checkbox"
                ng-model="draft.onlyLive"
                ng-disabled="pending"
              /><span
                >Only run when live<small
                  >Stops when the stream goes offline.</small
                ></span
              ></label
            >
            <label class="et-check"
              ><input
                type="checkbox"
                ng-model="draft.dryRun"
                ng-disabled="pending"
              /><span
                >Dry run<small
                  >Log milestones without running their effects.</small
                ></span
              ></label
            >
          </div>
        </section>

        <section
          class="et-panel et-timeline-panel"
          aria-label="Milestone timeline"
          ng-if="timeline"
        >
          <div class="et-spread">
            <div class="et-heading">
              <h2>Milestone timeline</h2>
              <span class="et-caption"
                >{{timeline.from}} to {{timeline.to}}<span
                  ng-if="timeline.afterZeroStart !== null"
                >
                  · includes time after zero</span
                ></span
              >
            </div>
            <div
              class="et-range-picker"
              role="group"
              aria-label="Timeline range"
            >
              <button
                type="button"
                class="et-button"
                ng-click="changeTimelineMode('milestones')"
                ng-attr-aria-pressed="{{timelineMode === 'milestones'}}"
              >
                Milestone range
              </button>
              <button
                type="button"
                class="et-button"
                ng-click="changeTimelineMode('full')"
                ng-attr-aria-pressed="{{timelineMode === 'full'}}"
              >
                Full timer
              </button>
            </div>
          </div>
          <div
            class="et-timeline"
            ng-if="timeline.markers.length"
            aria-label="Markers in firing order"
          >
            <div
              class="et-after-zone"
              ng-if="timeline.afterZeroStart !== null"
              ng-style="{'left': timeline.afterZeroStart + '%'}"
              aria-hidden="true"
            ></div>
            <div class="et-track" aria-hidden="true"></div>
            <div
              class="et-track-past"
              ng-if="!draft"
              ng-style="{'width': timeline.currentPosition + '%'}"
              aria-hidden="true"
            ></div>
            <div
              class="et-zero-line"
              ng-if="timeline.showZero"
              ng-style="{'left': timeline.zeroPosition + '%'}"
              aria-hidden="true"
            ></div>
            <div
              class="et-playhead"
              ng-if="!draft"
              ng-style="{'left': timeline.currentPosition + '%'}"
              aria-hidden="true"
            >
              <span
                class="et-playhead-label"
                ng-class="{'edge-start': timeline.currentPosition < 5, 'edge-end': timeline.currentPosition > 95}"
                >{{timeline.current}}</span
              >
            </div>
            <span ng-repeat="mark in timeline.markers track by mark.key">
              <button
                type="button"
                class="et-pin"
                ng-class="{inactive: mark.disabled, reached: mark.reached}"
                ng-style="{'left': mark.position + '%'}"
                ng-click="selectMarker(mark)"
                ng-attr-aria-pressed="{{mark.selected}}"
                ng-attr-aria-label="{{mark.label + ' ' + mark.title}}"
                ng-attr-title="{{mark.label + ' · ' + mark.title}}"
              >
                <span
                  class="et-pin-label et-mono"
                  ng-if="mark.showLabel"
                  ng-class="{second: mark.labelLevel, selected: mark.selected, inactive: mark.disabled, 'edge-start': mark.position < 3, 'edge-end': mark.position > 97}"
                  aria-hidden="true"
                  >{{mark.label}}</span
                >
              </button>
            </span>
          </div>
          <p class="et-note" ng-if="!timeline.markers.length">
            Add a milestone to place it on the timeline.
          </p>
          <div class="et-spread et-caption" ng-if="timeline.markers.length">
            <span
              >{{!draft && timeline.currentOutside ? timeline.currentOutside :
              'Earlier'}}</span
            ><span
              >Later<span ng-if="timeline.afterZeroStart !== null">
                · Shaded area is after zero</span
              ></span
            >
          </div>
        </section>

        <div class="et-milestone-layout" ng-class="{editing: !!draft}">
          <section class="et-panel" aria-label="Milestone list">
            <div class="et-pad et-spread">
              <div class="et-heading">
                <h2>
                  {{draft || showAllMilestones ? 'Milestones' : 'Upcoming
                  milestones'}}
                </h2>
                <span class="et-caption"
                  >{{rows.length}} scheduled · in firing order</span
                >
              </div>
              <button
                type="button"
                class="et-button"
                ng-if="draft"
                ng-click="addTrigger()"
                ng-disabled="pending || rows.length >= 200"
              >
                <i class="far fa-plus" aria-hidden="true"></i> Add milestone
              </button>
              <button
                type="button"
                class="et-button et-ghost"
                ng-if="!draft && (showAllMilestones || rows.length > visibleRows.length)"
                ng-click="toggleMilestones()"
              >
                {{showAllMilestones ? 'Upcoming' : 'View all'}}
              </button>
            </div>
            <p class="et-pad et-muted" ng-if="!visibleRows.length">
              <span ng-if="rows.length">No upcoming milestones.</span>
              <span ng-if="!rows.length"
                >No milestones yet.<span ng-if="!draft">
                  Edit the timer to add effects.</span
                ></span
              >
            </p>
            <div
              class="et-list-header"
              ng-if="visibleRows.length"
              aria-hidden="true"
            >
              <span>At</span><span>Milestone</span
              ><span class="et-list-state">Status</span>
            </div>
            <button
              type="button"
              class="et-list-row"
              ng-repeat="row in visibleRows track by row.id"
              ng-attr-id="et-milestone-row-{{row.id}}"
              ng-click="selectMilestone(row.id)"
              ng-attr-aria-pressed="{{selectedMilestoneId === row.id}}"
            >
              <span class="et-mono"
                >{{row.time}}<small class="et-list-detail" ng-if="row.afterZero"
                  >after zero</small
                ></span
              >
              <span
                ><span class="et-list-title">{{row.title}}</span
                ><span class="et-list-detail"
                  >{{row.effectCount}} {{row.effectCount === 1 ? 'effect' :
                  'effects'}}<span ng-if="row.conditional"> · Condition</span
                  ><span ng-if="row.enabledCount !== row.effectCount">
                    · {{row.enabledCount}} enabled</span
                  ></span
                ></span
              >
              <span class="et-list-state"
                ><span
                  class="et-chip"
                  ng-class="{next: row.status === 'Next', reached: row.status === 'Reached', beyond: row.status === 'Beyond end'}"
                  >{{row.status}}</span
                ></span
              >
            </button>
          </section>

          <section
            class="et-panel et-pad et-inspector"
            aria-label="Milestone details"
          >
            <div class="et-spread">
              <div class="et-heading">
                <span class="et-caption"
                  >{{draft ? 'Edit milestone' : 'Milestone details'}}</span
                >
                <h2 class="et-mono" ng-if="selectedRow">
                  {{selectedRow.time}}<span
                    class="et-caption"
                    ng-if="selectedRow.afterZero"
                  >
                    after zero</span
                  >
                </h2>
                <h3 ng-if="selectedMilestone.name && !draft">
                  {{selectedMilestone.name}}
                </h3>
                <h2 ng-if="!selectedRow">Select a milestone</h2>
              </div>
              <span
                class="et-chip"
                ng-if="selectedRow"
                ng-class="{next: selectedRow.status === 'Next', reached: selectedRow.status === 'Reached', beyond: selectedRow.status === 'Beyond end'}"
                >{{selectedRow.status}}</span
              >
            </div>
            <p class="et-muted" ng-if="!selectedMilestone">
              {{draft ? 'Add a milestone to choose a time and Firebot effects.'
              : 'Choose a marker or timestamp to inspect its effects.'}}
            </p>
            <div ng-if="selectedMilestone.guard && !draft" class="et-condition">
              <i class="far fa-code-branch" aria-hidden="true"></i>
              <div>
                <strong>Timer condition</strong>
                <div class="et-caption">
                  {{guardText(selectedMilestone.guard)}}
                </div>
              </div>
            </div>
            <div ng-if="selectedMilestone && !draft" class="et-effect-list">
              <div ng-if="!selectedRow.effectCount" class="et-note">
                There are no effects assigned to this milestone.
              </div>
              <div
                class="et-effect"
                ng-repeat="e in selectedMilestone.effects.list track by $index"
              >
                <div class="et-effect-icon">
                  <i class="far fa-bolt" aria-hidden="true"></i>
                </div>
                <div class="et-effect-text">
                  <strong>{{effectName(e)}}</strong
                  ><span class="et-caption">{{e.type}}</span>
                </div>
                <span class="et-chip" ng-if="e.active === false">Off</span>
              </div>
              <p class="et-caption" ng-if="selectedRow.status === 'Reached'">
                The clock reached this timestamp. Effect queues and conditions
                can still affect the outcome.
              </p>
            </div>
            <div ng-if="selectedMilestone && draft">
              <div
                class="et-stack"
                ng-repeat="editMilestone in [selectedMilestone] track by editMilestone.id"
              >
                <label class="et-field"
                  >Milestone name (optional)
                  <input
                    class="et-input"
                    type="text"
                    maxlength="80"
                    ng-model="editMilestone.name"
                    ng-change="updateView()"
                    ng-disabled="pending"
                    placeholder="Uses the first effect name if blank"
                  />
                </label>
                <div class="et-spread">
                  <label class="et-field"
                    >At (seconds)<input
                      id="et-milestone-at"
                      class="et-input"
                      type="number"
                      step="1"
                      ng-model="editMilestone.at"
                      ng-change="updateView()"
                      ng-disabled="pending" /></label
                  ><button
                    type="button"
                    class="et-button et-ghost"
                    ng-click="removeTrigger()"
                    ng-disabled="pending"
                  >
                    Remove milestone
                  </button>
                </div>
                <div class="et-guard-editor et-stack">
                  <div class="et-spread">
                    <h3>Timer condition</h3>
                    <button
                      type="button"
                      class="et-button et-ghost"
                      ng-if="!editMilestone.guard"
                      ng-click="addGuard(editMilestone)"
                      ng-disabled="pending"
                    >
                      <i class="far fa-plus" aria-hidden="true"></i> Add
                      condition
                    </button>
                    <button
                      type="button"
                      class="et-button et-ghost"
                      ng-if="editMilestone.guard"
                      ng-click="removeGuard(editMilestone)"
                      ng-disabled="pending"
                    >
                      Remove condition
                    </button>
                  </div>
                  <p class="et-caption" ng-if="!editMilestone.guard">
                    Run this milestone only when another timer meets a
                    condition.
                  </p>
                  <div class="et-stack" ng-if="editMilestone.guard">
                    <div class="et-guard-fields">
                      <label class="et-field"
                        >Timer to check
                        <select
                          class="et-input"
                          ng-model="editMilestone.guard.timer"
                          ng-options="target.name as target.label for target in guardTargets"
                          ng-change="updateView()"
                          ng-disabled="pending"
                        >
                          <option value="">Choose a timer</option>
                        </select>
                      </label>
                      <label class="et-field"
                        >Comparison
                        <select
                          class="et-input"
                          ng-model="editMilestone.guard.operator"
                          ng-change="updateView()"
                          ng-disabled="pending"
                        >
                          <option value="lt">Below (&lt;)</option>
                          <option value="lte">At or below (&le;)</option>
                        </select>
                      </label>
                      <label class="et-field"
                        >Value (seconds)
                        <input
                          class="et-input"
                          type="number"
                          step="any"
                          ng-model="editMilestone.guard.seconds"
                          ng-change="updateView()"
                          ng-disabled="pending"
                        />
                      </label>
                    </div>
                    <label class="et-check"
                      ><input
                        type="checkbox"
                        ng-model="editMilestone.guard.requireActive"
                        ng-change="updateGuardMode(editMilestone.guard, 'requireActive')"
                        ng-disabled="pending"
                      />
                      <span
                        >Require the timer to be running or paused</span
                      ></label
                    >
                    <label class="et-check"
                      ><input
                        type="checkbox"
                        ng-model="editMilestone.guard.allowStopped"
                        ng-change="updateGuardMode(editMilestone.guard, 'allowStopped')"
                        ng-disabled="pending"
                      />
                      <span
                        >Allow a stopped timer regardless of its value</span
                      ></label
                    >
                    <p class="et-caption">
                      The condition is checked when this milestone is about to
                      run. For countdowns, use a negative number for time after
                      zero.
                    </p>
                  </div>
                </div>
                <div
                  class="et-native-editor"
                  ng-attr-inert="{{pending ? 'inert' : undefined}}"
                >
                  <effect-list
                    effects="editMilestone.effects"
                    trigger="manual"
                    trigger-meta="{}"
                    update="updateEffects(editMilestone.id, effects)"
                    modal-id="evil-timers-editor"
                    header="Effects at this timestamp"
                  ></effect-list>
                </div>
                <p class="et-note">
                  The effect editor's play button runs effects immediately, even
                  while the timer is in dry run.
                </p>
              </div>
            </div>
          </section>
        </div>

        <div class="et-panel et-pad et-spread" ng-if="draft && !newDraft">
          <div class="et-heading">
            <h3>Delete timer</h3>
            <span class="et-caption"
              >Removes this timer and its saved milestones.</span
            >
          </div>
          <button
            type="button"
            class="et-button et-danger"
            ng-click="remove()"
            ng-disabled="pending || draftMissing || isActive(currentTimer)"
          >
            Delete timer
          </button>
        </div>
      </div>
    </div>
  </div>
</div>
`;

// Browser overlay HTML
const overlayTemplate = [
  "<!doctype html>",
  "<html>",
  "  <head>",
  '    <meta charset="utf-8" />',
  "    <style>",
  "      html,",
  "      body {",
  "        margin: 0;",
  "        background: transparent;",
  "        overflow: hidden;",
  "      }",
  "      body.timer-hidden #timer,",
  "      body.timer-hidden #orbit,",
  "      body.timer-hidden #softHalo {",
  "        visibility: hidden;",
  "      }",
  "      #timer {",
  "        position: absolute;",
  "        left: 4vw;",
  "        top: 4vh;",
  "        white-space: pre;",
  "        color: white;",
  "        font:",
  "          clamp(1.5rem, 7.5vw, 9rem) Georgia,",
  "          serif;",
  "        -webkit-text-stroke: 2px black;",
  "        paint-order: stroke fill;",
  "        font-variant-numeric: tabular-nums;",
  "      }",
  "      #digits {",
  "        position: relative;",
  "        display: inline-block;",
  "      }",
  "      #orbit {",
  "        position: absolute;",
  "        pointer-events: none;",
  "      }",
  "      body.electric #timer {",
  "        filter: drop-shadow(0 0 2px #ff4b48) drop-shadow(0 0 9px #8b0c15);",
  "      }",
  "      body.focus-countdown #timer {",
  "        left: 0;",
  "        top: 25vh;",
  "        width: 100%;",
  "        text-align: center;",
  "        font-size: clamp(3rem, 14vw, 20rem);",
  "        line-height: 1.05;",
  "      }",
  "      body.focus-countdown #before {",
  "        display: block;",
  "        font-size: 0.36em;",
  "        margin-bottom: 0.25em;",
  "      }",
  "",
  "      #softHalo {",
  "        position: absolute;",
  "        pointer-events: none;",
  "        z-index: 0;",
  "      }",
  "      #timer {",
  "        z-index: 1;",
  "      }",
  "      #orbit {",
  "        z-index: 2;",
  "      }",
  "    </style>",
  "  </head>",
  "  <body>",
  '    <div id="timer"><span id="before"></span><span id="digits"></span',
  "      ><span",
  '        id="baseline"',
  '        style="',
  "          display: inline-block;",
  "          width: 0;",
  "          height: 0;",
  "          vertical-align: baseline;",
  '        "',
  "      ></span",
  '      ><span id="after"></span></div>',
  '    <canvas id="orbit"></canvas>',
  "    <script>",
  "      'use strict';",
  "      // The URL sets the timer, label and style. %timerName% is the digit",
  "      // placeholder. Text on either side stays in separate spans.",
  "      const q = new URLSearchParams(location.search),",
  "        name = q.get('timer') || 'Countdown',",
  "        template = q.get('text') || 'Starting Soon! %' + name + '%';",
  "      const digits = document.getElementById('digits'),",
  "        before = document.getElementById('before'),",
  "        after = document.getElementById('after'),",
  "        canvas = document.getElementById('orbit'),",
  "        ctx = canvas.getContext('2d');",
  "      // Draw the soft glow separately to preserve the sharper arcs.",
  "      const haloCanvas = document.createElement('canvas');",
  "      haloCanvas.id = 'softHalo';",
  "      document.body.insertBefore(haloCanvas, document.getElementById('timer'));",
  "      const haloCtx = haloCanvas.getContext('2d');",
  "      let haloPoint = null,",
  "        haloTime = 0;",
  "      // A zero-size marker aligns the canvas with the browser text.",
  "      const glyphBaseline = document.createElement('span');",
  "      glyphBaseline.style.cssText =",
  "        'display:inline-block;width:0;height:0;vertical-align:baseline';",
  "      const electric = q.get('style') === 'electric',",
  "        token = '%' + name + '%',",
  "        split = template.indexOf(token);",
  "      document.body.classList.toggle(",
  "        'focus-countdown',",
  "        q.get('presentation') === 'focus'",
  "      );",
  "      document.body.classList.toggle('electric', electric);",
  "      let active = true,",
  "        running = false,",
  "        lastValue = null,",
  "        phaseStart = 0,",
  "        lastFrame = 0,",
  "        flashUntil = 0,",
  "        contours = [],",
  '        shapeKey = "",',
  "        shapeCache = new Map(),",
  "        groups = [],",
  "        labelContact = [0, 0];",
  "      // Extract directed pixel boundaries once per digit change.",
  "      function traceMask(data, w, h) {",
  "        const solid = (x, y) =>",
  "          x >= 0 &&",
  "          y >= 0 &&",
  "          x < w &&",
  "          y < h &&",
  "          data[(y * w + x) * 4 + 3] >= 100;",
  "        const edges = new Map();",
  "        function edge(x, y, ex, ey) {",
  "          const key = y * (w + 1) + x,",
  "            list = edges.get(key) || [];",
  "          list.push([ex, ey]);",
  "          edges.set(key, list);",
  "        }",
  "        for (let y = 0; y < h; y++)",
  "          for (let x = 0; x < w; x++)",
  "            if (solid(x, y)) {",
  "              if (!solid(x, y - 1)) edge(x, y, x + 1, y);",
  "              if (!solid(x + 1, y)) edge(x + 1, y, x + 1, y + 1);",
  "              if (!solid(x, y + 1)) edge(x + 1, y + 1, x, y + 1);",
  "              if (!solid(x - 1, y)) edge(x, y + 1, x, y);",
  "            }",
  "        const result = [];",
  "        while (edges.size) {",
  "          const start = edges.keys().next().value,",
  "            points = [];",
  "          let key = start,",
  "            steps = 0;",
  "          do {",
  "            const x = key % (w + 1),",
  "              y = Math.floor(key / (w + 1)),",
  "              list = edges.get(key);",
  "            if (!list?.length) break;",
  "            points.push([x, y]);",
  "            const next = list.pop();",
  "            if (!list.length) edges.delete(key);",
  "            key = next[1] * (w + 1) + next[0];",
  "            steps++;",
  "          } while (key !== start && steps < w * h * 4);",
  "          const area = points.reduce((sum, p, i) => {",
  "            const q = points[(i + 1) % points.length];",
  "            return sum + p[0] * q[1] - q[0] * p[1];",
  "          }, 0);",
  "          // Trace with solid pixels on the right. Positive winding marks an",
  "          // exterior boundary, negative winding marks a hole.",
  "          if (key === start && points.length > 12 && area > 0) {",
  "            // Unit-length segments allow smooth interpolation between pixels.",
  "            result.push(points);",
  "          }",
  "        }",
  "        return result;",
  "      }",
  "      function layout() {",
  "        // Measure the browser's actual digit positions and pad the canvas for glow.",
  "        const focus = document.body.classList.contains('focus-countdown');",
  "        const rect = digits.getBoundingClientRect(),",
  "          pad = 95;",
  "        if (rect.width === 0) return;",
  "        const width = Math.ceil(rect.width + pad * 2),",
  "          height = Math.ceil(rect.height + pad * 2),",
  "          style = getComputedStyle(digits);",
  "        if (canvas.width !== width || canvas.height !== height) {",
  "          canvas.width = width;",
  "          canvas.height = height;",
  "        }",
  "        canvas.style.left =(rect.left - pad)+ 'px';",
  "        canvas.style.top =(rect.top - pad)+ 'px';",
  "        if (",
  "          haloCanvas.width !== width + 320 ||",
  "          haloCanvas.height !== height + 320",
  "        ) {",
  "          haloCanvas.width = width + 320;",
  "          haloCanvas.height = height + 320;",
  "        }",
  "        haloCanvas.style.left =(rect.left - pad - 160)+ 'px';",
  "        haloCanvas.style.top =(rect.top - pad - 160)+ 'px';",
  "        const labelRect = before.getBoundingClientRect();",
  "        labelContact = focus",
  "          ? [",
  "              labelRect.left + labelRect.width / 2 - rect.left + pad,",
  "              labelRect.bottom - rect.top + pad",
  "            ]",
  "          : [",
  "              labelRect.right - rect.left + pad - 10,",
  "              labelRect.top - rect.top + pad + labelRect.height * .64",
  "            ];",
  "        const baseline =",
  "          glyphBaseline.getBoundingClientRect().top - rect.top + pad;",
  "        const key =",
  "          digits.textContent +",
  "          '|' +",
  "          width +",
  "          '|' +",
  "          height +",
  "          '|' +",
  "          style.fontFamily +",
  "          '|' +",
  "          style.fontSize +",
  "          '|' +",
  "          Math.round(baseline * 100) / 100;",
  "        if (key === shapeKey) return;",
  "        shapeKey = key;",
  "        if (shapeCache.has(key)) {",
  "          ({ contours, groups } = shapeCache.get(key));",
  "          return;",
  "        }",
  "        const mask = document.createElement('canvas');",
  "        mask.width = width;",
  "        mask.height = height;",
  "        const m = mask.getContext('2d', { willReadFrequently: true });",
  "        m.font =",
  "          style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;",
  "        m.fillStyle = 'white';",
  "        m.textBaseline = 'alphabetic';",
  "        m.textAlign = 'center';",
  "        // Align the canvas to the text baseline and measure the exact digit",
  "        // positions using DOM ranges.",
  "        const text = digits.firstChild,",
  "          centers = [];",
  "        if (text)",
  "          for (let i = 0; i < text.length; i++) {",
  "            const range = document.createRange();",
  "            range.setStart(text, i);",
  "            range.setEnd(text, i + 1);",
  "            const r = range.getBoundingClientRect();",
  "            const center = r.left - rect.left + pad + r.width / 2;",
  "            centers.push(center);",
  "            m.fillText(text.textContent[i], center, baseline);",
  "          }",
  "        contours = traceMask(",
  "          m.getImageData(0, 0, width, height).data,",
  "          width,",
  "          height",
  "        );",
  "        groups = centers.map(() => []);",
  "        for (const points of contours) {",
  "          const center =",
  "            points.reduce((sum, p) => sum + p[0], 0) / points.length;",
  "          let index = 0;",
  "          for (let i = 1; i < centers.length; i++)",
  "            if (",
  "              Math.abs(centers[i] - center) < Math.abs(centers[index] - center)",
  "            )",
  "              index = i;",
  "          groups[index].push(points);",
  "        }",
  "        groups = groups.filter(g => g.length);",
  "        for (const g of groups) {",
  "          g.sort((a, b) => b.length - a.length);",
  "          g.total = g.reduce((sum, p) => sum + p.length, 0);",
  "        }",
  "        if (shapeCache.size >= 16)",
  "          shapeCache.delete(shapeCache.keys().next().value);",
  "        shapeCache.set(key, { contours, groups });",
  "      }",
  "      // Sample by contour distance to keep the charge moving at a steady speed.",
  "      function contourPoint(points, distance) {",
  "        const n = points.length,",
  "          d = ((distance % n) + n) % n,",
  "          i = Math.floor(d),",
  "          a = points[i],",
  "          b = points[(i + 1) % n],",
  "          f = d - i;",
  "        return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];",
  "      }",
  "      function strokePath(points, alpha = 1, width = 1) {",
  "        for (let layer = 0; layer < 3; layer++) {",
  "          ctx.beginPath();",
  "          points.forEach((p, i) =>",
  "            i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])",
  "          );",
  "          ctx.globalAlpha = alpha;",
  "          ctx.lineWidth = [6, 2.1, .85][layer] * width;",
  "          ctx.strokeStyle = [",
  "            'rgba(240,35,45,.22)',",
  "            'rgba(255,70,66,.88)',",
  "            '#ffe7d9'",
  "          ][layer];",
  "          ctx.shadowColor = '#f02c38';",
  "          ctx.shadowBlur = layer === 0 ? 12 : 4;",
  "          ctx.stroke();",
  "        }",
  "        ctx.globalAlpha = 1;",
  "      }",
  "      function closest(group, origin) {",
  "        let best = group[0][0],",
  "          distance = Infinity;",
  "        for (const loop of group)",
  "          for (let i = 0; i < loop.length; i += 3) {",
  "            const p = loop[i],",
  "              d = (p[0] - origin[0]) ** 2 + (p[1] - origin[1]) ** 2;",
  "            if (d < distance) {",
  "              distance = d;",
  "              best = p;",
  "            }",
  "          }",
  "        return best;",
  "      }",
  "      function arcPoints(a, b, seed, time, spread = 12) {",
  "        const dx = b[0] - a[0],",
  "          dy = b[1] - a[1],",
  "          length = Math.hypot(dx, dy) || 1,",
  "          points = [];",
  "        for (let i = 0; i <= 18; i++) {",
  "          const t = i / 18,",
  "            envelope = Math.sin(t * Math.PI);",
  "          const bend =",
  "            (Math.sin(t * 17 + seed + time * .009) * .55 +",
  "              Math.sin(t * 43 - seed * 2 + time * .023) * .3 +",
  "              Math.sin(t * 83 + seed * 5) * .15) *",
  "            spread *",
  "            envelope;",
  "          points.push([",
  "            a[0] + dx * t - dy / length * bend,",
  "            a[1] + dy * t + dx / length * bend",
  "          ]);",
  "        }",
  "        return points;",
  "      }",
  "      // Optional soft glow enabled by the softHalo URL parameter.",
  "      function softHalo(head, time) {",
  "        if (q.get('softHalo') !== '1') return;",
  "        const dt = Math.min(.1, Math.max(0, (time - haloTime) / 1000));",
  "        haloTime = time;",
  "        if (!haloPoint) haloPoint = [...head];",
  "        const blend = 1 - Math.exp(-dt / .22);",
  "        haloPoint[0] += (head[0] - haloPoint[0]) * blend;",
  "        haloPoint[1] += (head[1] - haloPoint[1]) * blend;",
  "        haloCtx.clearRect(0, 0, haloCanvas.width, haloCanvas.height);",
  "        const x = haloPoint[0] + 160,",
  "          y = haloPoint[1] + 160;",
  "        const glow = haloCtx.createRadialGradient(x, y, 0, x, y, 190);",
  "        glow.addColorStop(0, 'rgba(255,24,16,.18)');",
  "        glow.addColorStop(.3, 'rgba(245,18,12,.12)');",
  "        glow.addColorStop(.65, 'rgba(210,8,8,.045)');",
  "        glow.addColorStop(1, 'rgba(180,0,0,0)');",
  "        haloCtx.fillStyle = glow;",
  "        haloCtx.fillRect(0, 0, haloCanvas.width, haloCanvas.height);",
  "      }",
  "      // Animation follows the browser frame rate. Countdown time comes from polling.",
  "      function draw(time) {",
  "        if (!active) return;",
  "        requestAnimationFrame(draw);",
  "        if (time - lastFrame < 1000 / 60 - 1) return;",
  "        lastFrame = time;",
  "        ctx.clearRect(0, 0, canvas.width, canvas.height);",
  "        if (!electric || !groups.length || (!running && time >= flashUntil)) {",
  "          haloCtx.clearRect(0, 0, haloCanvas.width, haloCanvas.height);",
  "          haloPoint = null;",
  "          return;",
  "        }",
  "        const phase = Math.max(0, (time - phaseStart) / 1000),",
  "          step = Math.floor(phase),",
  "          fraction = phase - step,",
  "          index = step % groups.length;",
  "        const urgent = lastValue > 0 && lastValue <= 10,",
  "          flash = time < flashUntil,",
  "          group = groups[index];",
  "        // Spend one second per character, including both colon dots. Exterior",
  "        // contours share that second. Holes are excluded from arc targets.",
  "        const travel =",
  "          (fraction + Math.sin(fraction * Math.PI * 2) * .025) * group.total;",
  "        let remaining = travel,",
  "          loop = group[0],",
  "          loopIndex = 0;",
  "        for (let i = 0; i < group.length; i++) {",
  "          loop = group[i];",
  "          loopIndex = i;",
  "          if (remaining < loop.length) break;",
  "          remaining -= loop.length;",
  "        }",
  "        const head = contourPoint(loop, remaining);",
  "        softHalo(head, time);",
  "        const trail = Math.min(70, loop.length * .3, remaining + 1),",
  "          points = [];",
  "        for (let i = 0; i <= 40; i++) {",
  "          const p = contourPoint(loop, remaining - trail + i / 40 * trail),",
  "            j = Math.sin(i * 1.7 + time * .027) * .45;",
  "          points.push([p[0] + j, p[1] - j]);",
  "        }",
  "        ctx.globalCompositeOperation = 'lighter';",
  "        ctx.lineJoin = 'round';",
  "        ctx.lineCap = 'round';",
  "        strokePath(points, .72, urgent ? 1.3 : 1);",
  "        // Fade a short arc between characters. Five characters form a five-second cycle.",
  "        if (fraction < .16 && step > 0) {",
  "          const previous = groups[(index + groups.length - 1) % groups.length];",
  "          const a = closest(previous, head);",
  "          strokePath(",
  "            arcPoints(a, head, step, time, 10),",
  "            Math.sin(fraction / .16 * Math.PI),",
  "            1.1",
  "          );",
  "        }",
  "        if (loopIndex > 0 && remaining < 35) {",
  "          const a = closest([group[loopIndex - 1]], head);",
  "          strokePath(",
  "            arcPoints(a, head, step + 4, time, 8),",
  "            1 - remaining / 35,",
  "            .8",
  "          );",
  "        }",
  "        // Seed branch targets on neighboring character edges and fade them smoothly.",
  "        for (let branch = 0; branch < (urgent ? 3 : 2); branch++) {",
  "          const clock = phase * 2.8 + branch * .47,",
  "            event = Math.floor(clock),",
  "            age = clock - event;",
  "          const alpha = Math.sin(age * Math.PI) ** 2 * .75;",
  "          if (alpha < .08) continue;",
  "          const neighbor =",
  "            groups[",
  "              (index + (branch % 2 ? groups.length - 1 : 1)) % groups.length",
  "            ];",
  "          let target = closest(neighbor, [",
  "            head[0] + Math.sin(event * 2.31) * 45,",
  "            head[1] + Math.cos(event * 1.79) * 60",
  "          ]);",
  "          if (branch === 1 && index === 0) target = labelContact;",
  "          const arc = arcPoints(head, target, event * 1.73 + branch, time, 18);",
  "          strokePath(arc, alpha, .75);",
  "          const fork = arc[9],",
  "            angle = event * 2.399 + branch,",
  "            length = 18 + 12 * (1 + Math.sin(event));",
  "          strokePath(",
  "            arcPoints(",
  "              fork,",
  "              [",
  "                fork[0] + Math.cos(angle) * length,",
  "                fork[1] + Math.sin(angle) * length",
  "              ],",
  "              event + 3,",
  "              time,",
  "              8",
  "            ),",
  "            alpha * .55,",
  "            .5",
  "          );",
  "        }",
  "        // Draw the pulsing plasma cloud, bright core and moving surface filaments.",
  "        const pulse =",
  "            1 + .12 * Math.sin(time * .019) + .07 * Math.sin(time * .043),",
  "          core = (urgent ? 5.8 : 4.5) * pulse,",
  "          halo = core * 5.5;",
  "        ctx.shadowBlur = 0;",
  "        const cloud = ctx.createRadialGradient(",
  "          head[0],",
  "          head[1],",
  "          0,",
  "          head[0],",
  "          head[1],",
  "          halo",
  "        );",
  "        cloud.addColorStop(0, 'rgba(255,183,137,.95)');",
  "        cloud.addColorStop(.14, 'rgba(255,75,57,.85)');",
  "        cloud.addColorStop(.4, 'rgba(239,23,43,.32)');",
  "        cloud.addColorStop(1, 'rgba(170,0,24,0)');",
  "        ctx.fillStyle = cloud;",
  "        ctx.beginPath();",
  "        ctx.arc(head[0], head[1], halo, 0, Math.PI * 2);",
  "        ctx.fill();",
  "        for (let filament = 0; filament < 3; filament++) {",
  "          const ring = [];",
  "          for (let j = 0; j <= 20; j++) {",
  "            const a = filament * 2.1 + j / 20 * 3.6 + time * .002,",
  "              r =",
  "                core * (1.2 + .25 * Math.sin(a * 5 - time * .02 + filament));",
  "            ring.push([head[0] + Math.cos(a) * r, head[1] + Math.sin(a) * r]);",
  "          }",
  "          strokePath(ring, .75, .6);",
  "        }",
  "        ctx.shadowColor = '#ff403b';",
  "        ctx.shadowBlur = 12;",
  "        ctx.fillStyle = '#fff0d9';",
  "        ctx.beginPath();",
  "        ctx.arc(head[0], head[1], core * .45, 0, Math.PI * 2);",
  "        ctx.fill();",
  "        ctx.shadowBlur = 0;",
  "        ctx.globalAlpha = 1;",
  "        ctx.globalCompositeOperation = 'source-over';",
  "      }",
  "      // previewSeconds runs a local overlay preview without triggering Firebot effects.",
  "      const previewStarted = performance.now(),",
  "        previewSeconds = Math.min(",
  "          300,",
  "          Math.max(0, Number(q.get('previewSeconds')) || 0)",
  "        );",
  "      // Bind the centered layout to the timer run that requested it.",
  "      let lastRevision = null;",
  "      // A stale focus URL, restart or stop returns the layout to the header.",
  "      // Hide the overlay at zero while the timer can continue through later milestones.",
  "      function applyTimerState(t, time) {",
  "        const visible = Number.isFinite(t.value) && t.value > 0;",
  "        const revisionChanged =",
  "          lastRevision !== null &&",
  "          t.revision !== undefined &&",
  "          t.revision !== lastRevision;",
  "        const revision = q.get('presentationRevision');",
  "        const staleFocus =",
  "          revision !== null &&",
  "          t.revision !== undefined &&",
  "          String(t.revision) !== revision;",
  "        const restarted = lastValue !== null && t.value > lastValue;",
  "        document.body.classList.toggle('timer-hidden', !visible);",
  "        if (",
  "          (!visible ||",
  "            t.status === 'stopped' ||",
  "            revisionChanged ||",
  "            staleFocus ||",
  "            restarted) &&",
  "          document.body.classList.contains('focus-countdown')",
  "        ) {",
  "          document.body.classList.remove('focus-countdown');",
  "          shapeKey = '';",
  "        }",
  "        if (visible && !running && t.status === 'running') phaseStart = time;",
  "        running = t.status === 'running' && visible;",
  "        lastValue = t.value;",
  "        if (t.revision !== undefined) lastRevision = t.revision;",
  "        before.textContent = !visible",
  "          ? ''",
  "          : split < 0",
  "            ? template",
  "            :(document.body.classList.contains('focus-countdown')",
  "              ? template.slice(0, split).trimEnd()",
  "              : template.slice(0, split).replace(/\\s+$/, ' '));",
  "        digits.textContent = split < 0 || !visible ? '' : t.formatted;",
  "        if (digits.textContent) digits.appendChild(glyphBaseline);",
  "        after.textContent =",
  "          !visible || split < 0 ? '' : template.slice(split + token.length);",
  "        if (visible) layout();",
  "        else {",
  "          running = false;",
  "          flashUntil = 0;",
  "          groups = [];",
  "          contours = [];",
  "          haloPoint = null;",
  "          ctx.clearRect(0, 0, canvas.width, canvas.height);",
  "          haloCtx.clearRect(0, 0, haloCanvas.width, haloCanvas.height);",
  "        }",
  "      }",
  "      // Poll sequentially to prevent out-of-order responses. Hide stale digits on error.",
  "      async function update() {",
  "        try {",
  "          let t;",
  "          if (previewSeconds) {",
  "            const value = Math.max(",
  "              0,",
  "              previewSeconds -",
  "                Math.floor((performance.now() - previewStarted) / 1000)",
  "            );",
  "            t = {",
  "              value,",
  "              formatted:",
  "                String(Math.floor(value / 60)).padStart(2, '0') +",
  "                ':' +",
  "                String(value % 60).padStart(2, '0'),",
  "              status: 'running'",
  "            };",
  "          } else {",
  "            const r = await fetch('state?timer=' + encodeURIComponent(name), {",
  "              cache: 'no-store'",
  "            });",
  "            if (!r.ok) throw Error();",
  "            t = await r.json();",
  "          }",
  "          applyTimerState(t, performance.now());",
  "        } catch {",
  "          before.textContent = '';",
  "          digits.textContent = '';",
  "          after.textContent = '';",
  "          running = false;",
  "          flashUntil = 0;",
  "        }",
  "        if (active) setTimeout(update, 100);",
  "      }",
  "      window.addEventListener('resize', layout);",
  "      window.addEventListener('pagehide', () => {",
  "        active = false;",
  "      });",
  "      document.fonts?.ready.then(() => {",
  '        shapeKey = "";',
  "        shapeCache.clear();",
  "        layout();",
  "      });",
  "      requestAnimationFrame(draw);",
  "      update();",
  "    </script>",
  "  </body>",
  "</html>",
  "",
].join("\n");

// Firebot plugin
const fs = require("node:fs");
const path = require("node:path");
const { createEngine, format } = timerEngine;
const controller = timerPageController;
// Profile-scoped storage for saved timer definitions and effects.
const storageKey = "evil_timers";
const displayRevisionStride = 1_000_000_000;
// The plugin connects the timer engine to Firebot, Twitch and the overlay.
function createPlugin(api) {
  let interval,
    liveInterval,
    unsubscribe,
    checking = false,
    ready = false,
    persistence = Promise.resolve();
  let overlayOverride;
  const displays = new Map();
  const engine = createEngine({
    log: (message) => api.logger.info(message),
    // Recheck the condition at dispatch in case the milestone waited in the queue.
    run: async (timer, milestone, startChain) => {
      if (!timerGuard.allows(milestone.guard, engine.list())) {
        api.logger.info(
          `${timer.name} @ ${milestone.at}: timer condition not met; skipped.`,
        );
        return;
      }
      return api.effects.processEffects({
        trigger: {
          type: "manual",
          metadata: {
            username: api.accounts?.streamer?.username ?? "",
            timerName: timer.name,
            timerSeconds: milestone.at,
            evilTimersStartChain: startChain,
          },
        },
        effects: milestone.effects,
      });
    },
  });
  const backupFile = path.join(api.storage.path, "evil_timers.backup.json");
  const defs = () => engine.definitions();

  async function readSavedTimers(key) {
    const saved = await api.storage.getJson(key);
    // Firebot returns null for a missing file or a JSON file containing null.
    // Don't replace an existing malformed file with an empty set of timers.
    if (
      saved == null &&
      fs.existsSync(path.join(api.storage.path, key + ".json"))
    )
      throw Error(`Saved ${key} data is invalid.`);
    return saved;
  }

  // Display groups share one browser source and select a single active timer.
  function configureDisplays(groups, definitions) {
    if (!Array.isArray(groups))
      throw Error("display-groups.json must contain a groups array.");
    const aliases = new Set(
      definitions.map((timer) => timer.name.toLowerCase()),
    );
    const members = new Set();
    for (const { alias, timers, initial } of groups) {
      if (
        typeof alias !== "string" ||
        !/^[A-Za-z][A-Za-z0-9 _-]{0,59}$/.test(alias) ||
        aliases.has(alias.toLowerCase())
      )
        throw Error("Display aliases must have unique timer-style names.");
      if (
        !Array.isArray(timers) ||
        !timers.length ||
        !timers.includes(initial) ||
        timers.some(
          (name) => typeof name !== "string" || !name || members.has(name),
        ) ||
        new Set(timers).size !== timers.length
      ) {
        throw Error(
          `Display ${alias} needs a unique set of timer names and an initial member.`,
        );
      }
      aliases.add(alias.toLowerCase());
      for (const name of timers) members.add(name);
      displays.set(alias, { timers, selected: initial });
    }
  }

  function selectDisplayTimer(name) {
    for (const display of displays.values()) {
      if (!display.timers.includes(name)) continue;
      for (const other of engine.list()) {
        if (
          other.name !== name &&
          display.timers.includes(other.name) &&
          ["running", "paused"].includes(other.status)
        )
          engine.action(other.id, "stop");
      }
      display.selected = name;
    }
  }
  // Serialize saves. Write to Firebot first, then atomically replace the backup.
  function persist() {
    const data = defs();
    const next = persistence
      .catch(() => {})
      .then(async () => {
        await api.storage.setJson(storageKey, { schema: 1, timers: data });
        await fs.promises.writeFile(
          backupFile + ".tmp",
          JSON.stringify({ schema: 1, timers: data }, null, 2),
          "utf8",
        );
        await fs.promises.rename(backupFile + ".tmp", backupFile);
      });
    persistence = next;
    return next;
  }
  // Shared request handler for editor controls and Firebot effects.
  async function request(data, startContext) {
    try {
      if (!ready) throw Error("Evil Timers is still loading.");
      if (data.action === "save") {
        const d = data.definition;
        if (
          typeof d.name === "string" &&
          [...displays.keys()].some(
            (alias) => alias.toLowerCase() === d.name.toLowerCase(),
          )
        )
          throw Error("That name is already used by a timer display.");
        engine.save({
          id: d.id,
          name: d.name,
          start: d.start,
          end: d.end ?? null,
          direction: d.direction,
          enabled: d.enabled,
          onlyLive: d.onlyLive,
          dryRun: d.dryRun,
          milestones: d.milestones,
        });
        await persist();
      } else if (data.action === "remove") {
        engine.action(data.id, "stop");
        engine.remove(data.id);
        await persist();
      } else if (data.action === "control") {
        const timer = engine
          .list()
          .find((t) => t.id === data.id || t.name === data.id);
        if (!timer) throw Error("Timer not found.");
        // Live-only timers require a confirmed broadcast to start or resume.
        if (
          timer.onlyLive &&
          ["start", "resume"].includes(data.command) &&
          !(await api.twitch.api.streams.getStreamersCurrentStream())
        )
          throw Error("Live-only timer: no confirmed live broadcast.");
        if (!ready) throw Error("Plugin is unloading.");
        let startSeconds;
        if (
          data.command === "start" &&
          data.startSeconds != null &&
          data.startSeconds !== ""
        ) {
          // Firebot variables may supply the duration as text.
          if (
            !["number", "string"].includes(typeof data.startSeconds) ||
            !/^[+-]?\d+$/.test(String(data.startSeconds).trim())
          )
            throw Error("Start duration must be whole seconds.");
          startSeconds = Number(data.startSeconds);
        }
        engine.action(timer.id, data.command, startSeconds, startContext);
        if (["start", "resume", "reset"].includes(data.command))
          selectDisplayTimer(timer.name);
      } else if (data.action !== "list") throw Error("Unknown request.");
      return { ok: true, timers: engine.list() };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }
  // A stream-offline event also stops paused live-only timers.
  function stopLiveTimers() {
    for (const t of engine.list())
      if (t.onlyLive && ["running", "paused"].includes(t.status)) {
        engine.action(t.id, "stop");
        api.logger.info(t.name + " stopped: stream offline or unavailable.");
      }
  }
  // Check Twitch while live-only timers run in case the offline event was missed.
  // Stop those timers if the stream is offline or the check fails.
  async function checkLive() {
    if (
      checking ||
      !ready ||
      !engine.list().some((t) => t.onlyLive && t.status === "running")
    )
      return;
    checking = true;
    try {
      if (!(await api.twitch.api.streams.getStreamersCurrentStream()) && ready)
        stopLiveTimers();
    } catch {
      if (ready) stopLiveTimers();
    } finally {
      checking = false;
    }
  }
  // Restrict overlay routes to loopback clients and disable caching.
  function local(handler) {
    return (req, res) => {
      if (
        !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
          req.socket?.remoteAddress,
        )
      )
        return res.status(403).send("Local access only");
      res.setHeader("Cache-Control", "no-store");
      return handler(req, res);
    };
  }
  // Firebot effect for controlling timers from commands, events or milestones.
  const effect = {
    definition: {
      id: "evil-timers:control",
      name: "Evil Timers — control timer",
      description: "Start, pause, resume, reset or stop a named timer.",
      icon: "fas fa-stopwatch",
      categories: ["common", "scripting"],
    },
    optionsTemplate: `<eos-container header="Timer name"
  ><input
    class="form-control"
    ng-model="effect.timer"
    placeholder="Timer name"
    replace-variables /></eos-container
><eos-container header="Action"
  ><select class="form-control" ng-model="effect.action">
    <option>start</option>
    <option>pause</option>
    <option>resume</option>
    <option>reset</option>
    <option>stop</option>
  </select></eos-container
><eos-container
  ng-if="effect.action === 'start'"
  header="Start duration in seconds (optional)"
  ><input
    class="form-control"
    ng-model="effect.startSeconds"
    placeholder="Use the saved start"
    replace-variables
/></eos-container>`,
    optionsController: ($scope) => {
      $scope.effect.action ||= "start";
    },
    optionsValidator: (e) =>
      !e.timer ||
      !["start", "pause", "resume", "reset", "stop"].includes(e.action)
        ? ["Enter a timer name and choose an action."]
        : [],
    onTriggerEvent: async (e) => {
      const r = await request(
        {
          action: "control",
          id: e.effect.timer,
          command: e.effect.action,
          startSeconds: e.effect.startSeconds,
        },
        {
          fromEffect: true,
          chain: e.trigger?.metadata?.evilTimersStartChain ?? [],
        },
      );
      if (!r.ok) api.logger.error(r.error);
      return r.ok;
    },
  };
  return {
    manifest: {
      name: "Evil Timers",
      version: "0.1.0",
      author: "EvilNotion",
      description:
        "Named second clocks, timestamp effect lists, and transparent live countdowns.",
      icon: { type: "font-awesome", name: "fa-stopwatch", color: "#1facc5" },
    },
    registers: {
      effects: [effect],
      frontendListeners: [
        {
          eventName: "evil-timers:request",
          useAsync: true,
          handler: (data) => request(data),
        },
      ],
      uiExtensions: [
        {
          id: "evil-timers",
          pages: [
            {
              id: "timers",
              name: "Evil Timers",
              icon: "fa-stopwatch",
              type: "angularjs",
              template: timerPageTemplate,
              controller,
            },
          ],
        },
      ],
      variables: [
        {
          definition: {
            handle: "evilTimer",
            description: "Formatted current value of an Evil Timer (snapshot).",
            possibleDataOutput: ["text"],
            examples: [
              {
                usage: "evilTimer[Countdown]",
                description: "Current value of the timer named Countdown.",
              },
            ],
          },
          evaluator: (_trigger, name) =>
            engine.list().find((t) => t.name === name)?.formatted || format(0),
        },
      ],
      // Give each display group member a distinct revision range so switching
      // timers clears stale overlay focus.
      httpRoutes: {
        prefix: "evil-timers",
        routes: [
          {
            path: "/overlay",
            method: "GET",
            handler: local((_req, res) =>
              res.type("html").send(overlayOverride ?? overlayTemplate),
            ),
          },
          {
            path: "/state",
            method: "GET",
            handler: local((req, res) => {
              const display = displays.get(req.query.timer);
              const timers = engine.list();
              const timer =
                timers.find(
                  (t) => t.name === (display?.selected ?? req.query.timer),
                ) ??
                (display &&
                  timers.find((t) => display.timers.includes(t.name)));
              const offset =
                display && timer
                  ? display.timers.indexOf(timer.name) * displayRevisionStride
                  : 0;
              return timer
                ? res.json({
                    name: timer.name,
                    value: timer.value,
                    formatted: timer.formatted,
                    status: timer.status,
                    revision: timer.revision + offset,
                  })
                : res.status(404).json({ error: "Timer not found" });
            }),
          },
        ],
      },
    },
    // Restore saved definitions from current storage, legacy storage or the backup.
    async onLoad() {
      ready = false;
      let saved =
        (await readSavedTimers(storageKey)) ??
        (await readSavedTimers("timers"));
      if (saved == null)
        saved = fs.existsSync(backupFile)
          ? JSON.parse(fs.readFileSync(backupFile, "utf8"))
          : { timers: [] };
      const definitions = saved?.timers;
      if (!Array.isArray(definitions))
        throw Error("Saved timer data is missing a valid timers array.");
      // Validate before enabling requests or overwriting stored definitions.
      const ids = new Set();
      for (const definition of definitions) {
        try {
          if (definition?.id && ids.has(definition.id))
            throw Error("Duplicate saved timer ID.");
          engine.save(definition);
          if (definition?.id) ids.add(definition.id);
        } catch (error) {
          const name =
            typeof definition?.name === "string"
              ? definition.name
              : "unnamed timer";
          throw Error(`Cannot load ${name}: ${error.message}`);
        }
      }
      const displayConfig = await api.storage.getJson("display-groups");
      if (displayConfig != null)
        configureDisplays(displayConfig.groups, definitions);
      // Allow a profile-specific overlay.html to override the embedded default.
      try {
        overlayOverride = await fs.promises.readFile(
          path.join(api.storage.path, "overlay.html"),
          "utf8",
        );
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await persist();
      ready = true;
      interval = setInterval(() => engine.tick(), 100);
      liveInterval = setInterval(checkLive, 30000);
      unsubscribe = api.events.onTriggered((e) => {
        if (
          !e.isManual &&
          e.source.id === "twitch" &&
          e.event.id === "stream-offline"
        )
          stopLiveTimers();
      });
      api.logger.info("Ready. Saved timers are stopped.");
    },
    // Invalidate pending work and stop polling, then let queued saves finish.
    async onUnload() {
      ready = false;
      clearInterval(interval);
      clearInterval(liveInterval);
      unsubscribe?.();
      engine.close();
      await persistence;
    },
  };
}
const api = require("@crowbartools/firebot-types");
module.exports = createPlugin(api.default || api);
