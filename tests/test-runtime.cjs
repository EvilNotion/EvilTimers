"use strict";

// SPDX-License-Identifier: GPL-3.0-only

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const staged = path.resolve(process.argv[2]);
const runDir = fs.mkdtempSync(path.join(__dirname, "portable-test-"));
const isolated = path.join(runDir, "plugin");
const dataDir = path.join(runDir, "profile-data");
fs.mkdirSync(isolated);
const bundledFile = path.join(isolated, "evilTimersPlugin.js");
fs.copyFileSync(staged, bundledFile);
const code = fs.readFileSync(bundledFile, "utf8");

let time = 1000;
let tick;
let online = false;
let offlineListener;
const events = [];

function createPlugin({ storagePath = dataDir, runEffects } = {}) {
  const api = {
    logger: { info() {}, error() {} },
    storage: {
      path: storagePath,
      async getJson(key) {
        try {
          return JSON.parse(
            await fs.promises.readFile(
              path.join(storagePath, key + ".json"),
              "utf8",
            ),
          );
        } catch (error) {
          if (error.code === "ENOENT") return null;
          throw error;
        }
      },
      async setJson(key, data) {
        await fs.promises.mkdir(storagePath, { recursive: true });
        await fs.promises.writeFile(
          path.join(storagePath, key + ".json"),
          JSON.stringify(data),
        );
      },
    },
    effects: {
      async processEffects(event) {
        events.push(event);
        await runEffects?.(event);
      },
    },
    twitch: {
      api: {
        streams: {
          async getStreamersCurrentStream() {
            return online ? { id: "stream" } : null;
          },
        },
      },
    },
    events: {
      onTriggered(listener) {
        offlineListener = listener;
        return () => {
          offlineListener = null;
        };
      },
    },
  };
  const context = {
    module: { exports: {} },
    __dirname: isolated,
    require(id) {
      if (id === "@crowbartools/firebot-types") return { default: api };
      assert.ok(
        ["node:crypto", "crypto", "node:fs", "node:path"].includes(id),
        `Unexpected dependency ${id}`,
      );
      return require(id);
    },
    performance: { now: () => time },
    setInterval(callback, period) {
      if (period === 100) tick = callback;
    },
    clearInterval() {},
  };
  vm.runInNewContext(code, context, { filename: bundledFile });
  return context.module.exports;
}

function routes(plugin, query, address = "127.0.0.1") {
  const register = plugin.registers.httpRoutes.routes.find(
    (route) => route.path === "/state",
  );
  const response = {
    code: 200,
    setHeader() {},
    status(code) {
      this.code = code;
      return this;
    },
    json(data) {
      this.data = data;
    },
    send() {},
  };
  register.handler(
    { socket: { remoteAddress: address }, query: { timer: query } },
    response,
  );
  return response;
}

async function advance(milliseconds) {
  time = milliseconds;
  tick();
  await new Promise((resolve) => setImmediate(resolve));
}

const timer = (
  name,
  direction,
  start,
  end,
  triggers,
  onlyLive = false,
  dryRun = false,
) => ({
  id: name.toLowerCase(),
  name,
  direction,
  start,
  end,
  enabled: true,
  dryRun,
  onlyLive,
  milestones: triggers.map((at) => ({
    id: `${name}-${at}`,
    at,
    effects: { id: `${name}-effects-${at}`, runMode: "all", list: [] },
  })),
});

async function checkEditor(plugin) {
  const request = plugin.registers.frontendListeners[0].handler;
  const definition = timer("Editor", "down", 120, -5, [60, 30, 15, 0, -5]);
  const guard = { timer: "Tea", operator: "lte", seconds: 5 };
  definition.milestones[0].guard = guard;
  definition.milestones[0].effects.list = [
    { id: "a", type: "test:effect", active: false },
  ];
  definition.milestones[1].effects.list = [
    { id: "b", type: "test:effect", active: true },
  ];
  assert.ok((await request({ action: "save", definition })).ok);

  let refresh;
  let confirm = false;
  let destroy;
  let scrolledRow;
  const scope = {
    $evalAsync(callback) {
      callback();
    },
    $on(event, callback) {
      assert.equal(event, "$destroy");
      destroy = callback;
    },
  };
  const interval = (callback) => (refresh = callback);
  interval.cancel = () => {};
  const page = plugin.registers.uiExtensions[0].pages[0];
  const controller = vm.runInNewContext(`(${page.controller.toString()})`, {
    require,
    window: { confirm: () => confirm },
    document: {
      getElementById(elementId) {
        return {
          focus() {},
          scrollIntoView() {
            scrolledRow = elementId;
          },
        };
      },
    },
  });
  controller(
    scope,
    { fireEventAsync: (_, data) => request(data) },
    interval,
    (callback) => callback(),
    {
      getAllEffectDefinitions: async () => [
        { id: "test:effect", name: "Test effect" },
      ],
    },
  );
  await new Promise((resolve) => setImmediate(resolve));
  const editor = () => scope.timers.find((item) => item.id === "editor");
  scope.chooseTimer(editor());
  assert.equal(scope.timerSummary, "All stopped");
  assert.match(scope.overlayUrl(), /\?timer=Editor$/);
  assert.equal(scope.nextMilestone.id, "Editor-30");
  assert.equal(scope.rows[0].status, "Disabled");
  assert.equal(scope.rows[1].title, "Test effect");
  assert.equal(scope.rows[4].time, "+00:05");
  assert.ok(!scope.visibleRows.some((row) => row.id === "Editor--5"));
  scope.selectMarker(
    scope.timeline.markers.find((mark) => mark.key === "Editor--5"),
  );
  assert.equal(scope.selectedMilestoneId, "Editor--5");
  assert.equal(scope.showAllMilestones, true);
  assert.equal(scope.visibleRows[4].id, "Editor--5");
  assert.equal(scrolledRow, "et-milestone-row-Editor--5");
  scope.toggleMilestones();
  scope.selectMilestone("Editor-60");
  scope.edit();
  // Firebot defaults and Angular tracking keys must not mark a draft as dirty.
  scope.draft.milestones[0].effects.list[0].percentWeight = null;
  scope.draft.milestones[0].effects.list[0].$$hashKey = "object:123";
  scope.cancelEdit();
  assert.equal(scope.draft, null);
  scope.edit();
  scope.draft.name = "Edited";
  scope.draft.milestones[0].at = 45;
  scope.draft.milestones[0].name = "  Open the scene  ";
  scope.draft.milestones[0].guard.requireActive = true;
  scope.updateGuardMode(scope.draft.milestones[0].guard, "requireActive");
  scope.updateView();
  scope.selectMilestone("Editor-30");
  scope.addGuard(scope.selectedMilestone);
  assert.equal(scope.selectedMilestone.guard.timer, "");
  await scope.save();
  assert.match(scope.error, /Choose a timer/);
  assert.ok(scope.draft);
  scope.selectedMilestone.guard.timer = "Tea";
  scope.selectedMilestone.guard.requireActive = true;
  scope.updateGuardMode(scope.selectedMilestone.guard, "requireActive");
  scope.selectedMilestone.guard.allowStopped = true;
  scope.updateGuardMode(scope.selectedMilestone.guard, "allowStopped");
  assert.equal(scope.selectedMilestone.guard.requireActive, undefined);
  scope.removeGuard(scope.selectedMilestone);
  assert.equal(scope.selectedMilestone.guard, undefined);
  scope.updateEffects("Editor-60", {
    id: "Editor-effects-60",
    runMode: "all",
    list: [{ id: "c", type: "test:effect", active: true }],
  });
  await refresh();
  assert.equal(scope.draft.name, "Edited");
  assert.equal(editor().name, "Editor");
  scope.cancelEdit();
  assert.ok(scope.draft);
  await scope.save();
  assert.equal(scope.draft, null);
  assert.equal(editor().name, "Edited");
  assert.equal(editor().milestones[0].at, 45);
  assert.equal(editor().milestones[0].name, "Open the scene");
  assert.equal(scope.nextMilestone.title, "Open the scene");
  assert.equal(editor().milestones[0].guard.timer, guard.timer);
  assert.equal(editor().milestones[0].guard.requireActive, true);
  assert.equal(editor().milestones[0].effects.list[0].id, "c");
  assert.equal(editor().milestones[1].effects.list[0].id, "b");

  scope.edit();
  scope.draft.name = "Discard me";
  confirm = true;
  scope.cancelEdit();
  assert.equal(scope.draft, null);
  assert.equal(editor().name, "Edited");
  scope.newTimer();
  const newId = scope.draft.id;
  scope.addTrigger();
  assert.equal(scope.selectedMilestone.at, 60);
  await scope.save();
  assert.equal(scope.currentTimer.id, newId);
  scope.chooseTimer(editor());
  scope.edit();
  assert.ok(
    (
      await request({
        action: "control",
        id: "editor",
        command: "start",
        startSeconds: 55,
      })
    ).ok,
  );
  await refresh();
  assert.equal(editor().runStart, 55);
  assert.equal(scope.timerSummary, "1 running · 5 stopped");
  assert.equal(editor().start, 120);
  assert.equal(await scope.save(), undefined);
  assert.ok(scope.draft);
  await scope.control(editor(), "stop");
  scope.cancelEdit();

  const startEditor = () =>
    request({
      action: "control",
      id: "editor",
      command: "start",
      startSeconds: 46,
    });
  const runs = () =>
    events.filter((event) => event.trigger.metadata.timerName === "Edited")
      .length;
  const previousRuns = runs();
  assert.ok((await startEditor()).ok);
  await advance(time + 1000);
  assert.equal(runs(), previousRuns); // Tea is stopped, so the condition fails.
  assert.ok(
    (await request({ action: "control", id: "tea", command: "start" })).ok,
  );
  assert.ok((await startEditor()).ok);
  await advance(time + 1000);
  assert.equal(runs(), previousRuns + 1); // Tea is running at five seconds.
  assert.ok(
    (await request({ action: "control", id: "tea", command: "stop" })).ok,
  );
  assert.ok(
    (
      await request({
        action: "control",
        id: "editor",
        command: "start",
        startSeconds: -4,
      })
    ).ok,
  );
  await advance(time + 1000);
  await refresh();
  assert.equal(editor().status, "finished");
  assert.equal(scope.visibleRows.length, 0);
  assert.equal(scope.nextMilestone, null);
  scope.toggleMilestones();
  assert.equal(scope.visibleRows.length, 5);
  destroy();
  console.log(
    "Timer navigation, timeline, unsaved edits, effect selection, save, cancel, new timers and active-run protection passed.",
  );
}

async function checkSafetyDefaults() {
  const storagePath = path.join(runDir, "safety-profile");
  await fs.promises.mkdir(storagePath);
  const legacy = timer("Legacy", "down", 2, 0, [2]);
  delete legacy.dryRun;
  const missingEnabled = timer("MissingEnabled", "down", 2, 0, [2]);
  delete missingEnabled.enabled;
  const invalidLive = timer("InvalidLive", "down", 2, 0, [2]);
  invalidLive.onlyLive = "false";
  const invalidDryRun = timer("InvalidDryRun", "down", 2, 0, [2]);
  invalidDryRun.dryRun = "false";
  const invalidEnabled = timer("InvalidEnabled", "down", 2, 0, [2]);
  invalidEnabled.enabled = "true";
  const savedPath = path.join(storagePath, "evil_timers.json");
  await fs.promises.writeFile(
    savedPath,
    JSON.stringify({
      timers: [
        legacy,
        missingEnabled,
        invalidLive,
        invalidDryRun,
        invalidEnabled,
      ],
    }),
  );
  const plugin = createPlugin({ storagePath });
  try {
    await plugin.onLoad();
    const request = plugin.registers.frontendListeners[0].handler;
    const listed = (await request({ action: "list" })).timers;
    assert.ok(listed.every((item) => item.dryRun === true));
    const normalized = JSON.parse(
      await fs.promises.readFile(savedPath, "utf8"),
    );
    assert.ok(normalized.timers.every((item) => item.dryRun === true));
    assert.equal(
      listed.find((item) => item.id === "missingenabled").enabled,
      false,
    );
    assert.equal(
      listed.find((item) => item.id === "invalidlive").onlyLive,
      true,
    );
    assert.equal(
      listed.find((item) => item.id === "invalidenabled").enabled,
      false,
    );
    const previousRuns = events.length;
    assert.ok(
      (await request({ action: "control", id: "legacy", command: "start" })).ok,
    );
    assert.ok(
      (
        await request({
          action: "control",
          id: "invaliddryrun",
          command: "start",
        })
      ).ok,
    );
    assert.equal(
      (
        await request({
          action: "control",
          id: "missingenabled",
          command: "start",
        })
      ).ok,
      false,
    );
    await advance(time + 1000);
    assert.equal(events.length, previousRuns);

    const invalidGuard = timer("InvalidGuard", "down", 2, 0, [2]);
    for (const guard of [
      0,
      false,
      { timer: "Legacy", allowStopped: true },
      { timer: "Legacy", operator: "lt", seconds: 3, allowStopped: "true" },
    ]) {
      invalidGuard.milestones[0].guard = guard;
      const result = await request({
        action: "save",
        definition: invalidGuard,
      });
      assert.equal(result.ok, false);
      assert.match(result.error, /Invalid timer condition/);
    }
    assert.ok(
      !(await request({ action: "list" })).timers.some(
        (item) => item.id === invalidGuard.id,
      ),
    );
    const invalidEffect = timer("InvalidEffect", "down", 2, 0, [2]);
    for (const entry of [
      null,
      { id: "bad", active: true },
      { id: "bad", type: "test:effect", active: "false" },
    ]) {
      invalidEffect.milestones[0].effects.list = [entry];
      const result = await request({
        action: "save",
        definition: invalidEffect,
      });
      assert.equal(result.ok, false);
      assert.match(result.error, /Invalid effect/);
    }
    const invalidName = timer("InvalidName", "down", 2, 0, [2]);
    invalidName.milestones[0].name = 123;
    const invalidNameResult = await request({
      action: "save",
      definition: invalidName,
    });
    assert.equal(invalidNameResult.ok, false);
    assert.match(invalidNameResult.error, /Invalid milestone name/);
    const incomplete = timer("Incomplete", "down", 2, 0, [2]);
    delete incomplete.dryRun;
    const result = await request({ action: "save", definition: incomplete });
    assert.ok(result.ok);
    assert.equal(
      result.timers.find((item) => item.id === incomplete.id).dryRun,
      true,
    );
  } finally {
    await plugin.onUnload();
  }

  // Invalid stored definitions must fail loading without rewriting the file.
  const invalidGuard = timer("InvalidGuard", "down", 2, 0, [2]);
  invalidGuard.milestones[0].guard = { timer: "Legacy", allowStopped: true };
  const invalidName = timer("InvalidName", "down", 2, 0, [2]);
  invalidName.milestones[0].name = 123;
  const invalidEffect = timer("InvalidEffect", "down", 2, 0, [2]);
  invalidEffect.milestones[0].effects.list = [null];
  const backupPath = path.join(storagePath, "evil_timers.backup.json");
  const savedBackup = await fs.promises.readFile(backupPath, "utf8");
  for (const saved of [
    { timers: [invalidGuard] },
    { timers: [invalidName] },
    { timers: [invalidEffect] },
    { timers: null },
    null,
    { timers: [legacy, { ...legacy, name: "Duplicate" }] },
  ]) {
    const original = JSON.stringify(saved);
    await fs.promises.writeFile(savedPath, original);
    const broken = createPlugin({ storagePath });
    try {
      await assert.rejects(
        broken.onLoad(),
        /Invalid timer condition|Invalid milestone name|Invalid effect|valid timers array|data is invalid|Duplicate saved timer ID/,
      );
      assert.equal(await fs.promises.readFile(savedPath, "utf8"), original);
      assert.equal(await fs.promises.readFile(backupPath, "utf8"), savedBackup);
      const blocked = await broken.registers.frontendListeners[0].handler({
        action: "control",
        id: "invalidguard",
        command: "start",
      });
      assert.equal(blocked.ok, false);
    } finally {
      await broken.onUnload();
    }
  }
  console.log("Safety defaults and malformed storage protection passed.");
}

async function checkStartProtection() {
  const storagePath = path.join(runDir, "loop-profile");
  const dispatched = [];
  const results = [];
  const plugin = createPlugin({
    storagePath,
    async runEffects(event) {
      dispatched.push(event);
      for (const effect of event.effects.list) {
        if (effect.type !== "evil-timers:control") continue;
        const ok = await plugin.registers.effects[0].onTriggerEvent({
          effect,
          trigger: effect.dropTrigger
            ? undefined
            : structuredClone(event.trigger),
        });
        results.push({
          source: event.trigger.metadata.timerName,
          target: effect.timer,
          ok,
        });
      }
    },
  });
  try {
    await plugin.onLoad();
    const request = plugin.registers.frontendListeners[0].handler;
    const effect = plugin.registers.effects[0];
    const state = async (name) =>
      (await request({ action: "list" })).timers.find(
        (item) => item.name === name,
      );
    const start = (name) =>
      request({ action: "control", id: name, command: "start" });
    const effectStart = (name) =>
      effect.onTriggerEvent({ effect: { timer: name, action: "start" } });
    const save = async (definition) =>
      assert.ok((await request({ action: "save", definition })).ok);
    const dispatches = (name) =>
      dispatched.filter((item) => item.trigger.metadata.timerName === name);
    const withStart = (definition, target, dropTrigger = false) => {
      definition.milestones[0].effects.list = [
        {
          id: `${definition.id}-start-effect`,
          type: "evil-timers:control",
          active: true,
          timer: target,
          action: "start",
          dropTrigger,
        },
      ];
      return definition;
    };

    await save(withStart(timer("SelfLoop", "down", 5, 0, [5]), "SelfLoop"));
    assert.ok((await start("SelfLoop")).ok);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(dispatches("SelfLoop").length, 1);
    assert.equal(results.find((item) => item.source === "SelfLoop").ok, false);
    assert.match((await state("SelfLoop")).error, /loop blocked/);

    // The chain must still be available when the next timer fires much later.
    await save(withStart(timer("LoopA", "down", 30, 0, [30]), "LoopB"));
    await save(withStart(timer("LoopB", "down", 30, 0, [10]), "LoopA"));
    assert.ok((await start("LoopA")).ok);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await state("LoopB")).status, "running");
    await advance(time + 20000);
    assert.equal(dispatches("LoopA").length, 1);
    assert.equal(dispatches("LoopB").length, 1);
    assert.equal(results.find((item) => item.source === "LoopB").ok, false);
    assert.match((await state("LoopA")).error, /loop blocked/);

    await save(withStart(timer("TripleA", "down", 3, 0, [3]), "TripleB"));
    await save(withStart(timer("TripleB", "down", 3, 0, [3]), "TripleC"));
    await save(withStart(timer("TripleC", "down", 3, 0, [3]), "TripleA"));
    assert.ok((await start("TripleA")).ok);
    await new Promise((resolve) => setImmediate(resolve));
    for (const name of ["TripleA", "TripleB", "TripleC"])
      assert.equal(dispatches(name).length, 1);
    assert.equal(results.find((item) => item.source === "TripleC").ok, false);

    // Regular timer-to-timer control still works when it doesn't form a cycle.
    await save(withStart(timer("First", "down", 3, 0, [3]), "Second"));
    await save(timer("Second", "down", 2, 0, [2]));
    assert.ok((await start("First")).ok);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(results.find((item) => item.source === "First").ok, true);
    assert.deepEqual(
      Array.from(dispatches("Second")[0].trigger.metadata.evilTimersStartChain),
      ["first", "second"],
    );

    // Some integrations can discard trigger metadata. The rate limit still
    // terminates a fast cycle and stays latched until the editor starts a run.
    await save(
      withStart(
        timer("UntrackedLoop", "down", 5, 0, [5]),
        "UntrackedLoop",
        true,
      ),
    );
    assert.ok((await start("UntrackedLoop")).ok);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(dispatches("UntrackedLoop").length, 11);
    assert.equal((await state("UntrackedLoop")).status, "running");
    assert.match(
      (await state("UntrackedLoop")).error,
      /too many effect-triggered starts/,
    );
    await advance(time + 11000);
    assert.equal((await state("UntrackedLoop")).status, "finished");
    assert.equal(await effectStart("UntrackedLoop"), false);

    await save(timer("Rapid", "down", 5, 0, []));
    for (let i = 0; i < 10; i++) assert.equal(await effectStart("Rapid"), true);
    await advance(time + 1000);
    assert.equal((await state("Rapid")).value, 4);
    assert.equal(await effectStart("Rapid"), false);
    assert.equal((await state("Rapid")).status, "running");
    await advance(time + 1000);
    assert.equal((await state("Rapid")).value, 3);
    await advance(time + 11000);
    assert.equal(await effectStart("Rapid"), false);
    assert.ok((await start("Rapid")).ok);
    assert.equal(await effectStart("Rapid"), true);
    assert.equal(
      await effect.onTriggerEvent({
        effect: { timer: "Rapid", action: "start" },
        trigger: { metadata: { evilTimersStartChain: "invalid" } },
      }),
      false,
    );
    assert.equal(
      await effect.onTriggerEvent({
        effect: { timer: "Rapid", action: "start" },
        trigger: {
          metadata: {
            evilTimersStartChain: Array.from(
              { length: 100 },
              (_, i) => `timer-${i}`,
            ),
          },
        },
      }),
      false,
    );

    // Legitimate starts spaced a second apart remain within the rolling limit.
    await save(timer("Spaced", "down", 5, 0, []));
    for (let i = 0; i < 12; i++) {
      assert.equal(await effectStart("Spaced"), true);
      await advance(time + 1000);
    }
  } finally {
    await plugin.onUnload();
  }
  console.log(
    "Direct and delayed timer cycles, untracked start loops, and manual recovery passed.",
  );
}

async function main() {
  const plugin = createPlugin();
  assert.equal(typeof plugin.manifest.author, "string");
  assert.ok(plugin.manifest.author.trim());
  const request = plugin.registers.frontendListeners[0].handler;
  const control = (id, command) => request({ action: "control", id, command });
  const effect = plugin.registers.effects[0];
  assert.equal(effect.definition.id, "evil-timers:control");
  assert.equal(plugin.registers.uiExtensions[0].pages[0].name, "Evil Timers");
  const variable = plugin.registers.variables[0];
  assert.equal(variable.definition.handle, "evilTimer");
  try {
    await plugin.onLoad();
    assert.equal((await request({ action: "list" })).timers.length, 0);
    assert.equal(routes(plugin, "UnknownClock").code, 404);
    assert.equal(routes(plugin, "UnknownClock", "192.0.2.47").code, 403);
    assert.equal((await control("NotACreatedTimer", "start")).ok, false);
    for (const def of [
      timer("Tea", "down", 6, -1, [5, 0, -1]),
      timer("Stretch", "up", 0, 2, [1]),
      timer("LiveOnly", "down", 60, 0, [], true),
      timer("Dry", "down", 3, 0, [3], false, true),
    ]) {
      assert.ok((await request({ action: "save", definition: def })).ok);
    }
    assert.equal((await control("LiveOnly", "start")).ok, false);
    assert.equal(
      await effect.onTriggerEvent({
        effect: { timer: "Tea", action: "start" },
      }),
      true,
    );
    assert.ok((await control("Stretch", "start")).ok);
    await advance(2000);
    assert.deepEqual(
      events.map((event) => [
        event.trigger.metadata.timerName,
        event.trigger.metadata.timerSeconds,
      ]),
      [
        ["Tea", 5],
        ["Stretch", 1],
      ],
    );
    assert.equal(events[0].trigger.metadata.username, "");
    await advance(2250);
    assert.ok((await control("Tea", "pause")).ok);
    await advance(15000);
    assert.equal(variable.evaluator(null, "Tea"), "00:05");
    assert.equal(routes(plugin, "Stretch").data.status, "finished");
    assert.ok((await control("Tea", "resume")).ok);
    await advance(15749);
    assert.equal(routes(plugin, "Tea").data.value, 5);
    await advance(15750);
    assert.equal(routes(plugin, "Tea").data.value, 4);
    await advance(20750);
    assert.equal(routes(plugin, "Tea").data.value, -1);
    assert.equal(routes(plugin, "Tea").data.status, "finished");
    assert.deepEqual(
      events.slice(2).map((event) => event.trigger.metadata.timerSeconds),
      [0, -1],
    );
    assert.ok((await control("Dry", "start")).ok);
    await advance(21750);
    assert.equal(events.length, 4);
    online = true;
    assert.ok((await control("LiveOnly", "start")).ok);
    offlineListener({
      isManual: false,
      source: { id: "twitch" },
      event: { id: "stream-offline" },
    });
    assert.equal(routes(plugin, "LiveOnly").data.status, "stopped");
    assert.deepEqual(fs.readdirSync(isolated), ["evilTimersPlugin.js"]);
    assert.deepEqual(fs.readdirSync(dataDir).sort(), [
      "evil_timers.backup.json",
      "evil_timers.json",
    ]);
  } finally {
    await plugin.onUnload();
  }
  // Simulate losing the primary file in this isolated test profile.
  await fs.promises.unlink(path.join(dataDir, "evil_timers.json"));
  const restored = createPlugin();
  try {
    await restored.onLoad();
    const request = restored.registers.frontendListeners[0].handler;
    const result = await request({ action: "list" });
    assert.deepEqual(
      Array.from(result.timers, (timer) => timer.name),
      ["Tea", "Stretch", "LiveOnly", "Dry"],
    );
    assert.ok(result.timers.every((timer) => timer.status === "stopped"));
    await checkEditor(restored);
  } finally {
    await restored.onUnload();
  }
  await checkSafetyDefaults();
  await checkStartProtection();
  console.log(
    "Clean single-file install, empty defaults, independent clocks, pause/resume, signed milestones, dry run, live-only checks, and scoped backup recovery passed.",
  );
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
