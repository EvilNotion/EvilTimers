# Evil Timers

**I used AI extensively in the development of this plugin. I came up with the functionality I wanted, worked through the design decisions, and used AI to help implement, test, and debug it. I understand AI is a divisive topic, and I completely understand if that affects your decision to use it.**

OK, so the reason I made Evil Timers in the first place was because I wanted a little more control over what happens during a countdown on my stream. I wanted to start a timer and have Firebot do specific things at specific times, right down to the point where it hits zero (and even after that).

I figured if this was something I needed for my stream, there's probably someone else out there who could use it too. So why not share it? I kept the whole plugin in a single JS file to make it easy for anyone to install and set up however they want.

This is the timer I use for my Saturday night streams. There are nine milestones, some firing before the countdown reaches zero and others firing after it.

![My Saturday night timer with nine milestones, an interactive timeline, and the effects for the selected milestone.](docs/images/saturday-intro-timer.png)

## Getting started

1. [Download evilTimersPlugin.js](evilTimersPlugin.js).
2. In Firebot, go to **Settings > Plugins** and enable custom scripting if you haven't already.
3. Click **Install From File**, select the downloaded JS file, and enable the plugin.
4. Open **Evil Timers** under **Custom** in the Firebot sidebar.

I've developed and tested this using Firebot 5.67.0. When you first open it, you'll have an empty list of timers to work with.

## Creating a timer

Click **New timer**, give it a name, and tell it to count up or down. The start and end values are in seconds. Once you're happy with the setup, click **Save timer**.

I like being able to see all of my timers on the left so I can tell what's running while I'm looking at another one. When you select a timer, you can see what time it's at, what's coming up next, and all of the milestones on its timeline. Clicking a timestamp on the timeline will take you right to that milestone in the list below. You can click on the milestone itself too. Either way, you'll see whatever Firebot effects have been assigned to it. The shaded part of the timeline is anything that happens after zero.

If I've got a 20-minute timer and most of my effects happen in the last minute, **Milestone range** lets me focus on that part of the timeline. **Full timer** lets me see where everything falls during the entire run. I can also click **View all** in the milestone list to see everything I've set up, including anything I've disabled.

If I need to change anything, I stop the timer and click **Edit timer** in the upper right. From there, I can change the timer settings, add milestones, or select any of the existing milestones and edit them. The effects use Firebot's regular effect editor, which should feel pretty familiar if you've already been using Firebot. Click **Save timer** when you're done, or **Cancel** if you've changed your mind.

Let's say I want a five-minute countdown and I want Firebot to make an announcement when it hits zero. I'd create a timer called `Countdown`, give it a start value of `300` and an end value of `0`, and add a milestone at `0` with whatever effects I want Firebot to run.

I can also name that milestone something like `Play the welcome message` so I know at a glance what it's supposed to do. If you don't give it a name, it'll use the name of the first effect.

What if I wanted Firebot to do a few different things before the timer gets to zero, and then something else afterward? Here's how I'd set that up.

| Timestamp | When the effects run       |
| --------- | -------------------------- |
| 60        | One minute remaining       |
| 30        | Thirty seconds remaining   |
| 0         | The countdown reaches zero |
| -10       | Ten seconds after zero     |

The important part with that last milestone is that I need to set the timer's end to `-10` (or lower) so it's still running when that milestone comes up. You'll see that time displayed as being after zero in the editor. You can also leave the end blank if you want the timer to keep going until you tell it to stop.

### Timer conditions

Let's say I have two timers running and I only want a particular milestone to run if the other timer is below 30 seconds. I can go into that milestone, click **Add condition**, select the timer I want to check, and set my comparison and the value in seconds.

I've also included options to require that timer to be running or paused, or to let the condition pass if that timer is stopped, regardless of what time it's displaying. The check happens right before the milestone runs its effects. If the condition isn't met, the milestone gets skipped.

### Dry runs and live-only timers

When you create a timer, it starts out with **Dry run** enabled. I use this to make sure my milestones are happening at the right times before I turn the effects loose on my stream. Firebot logs the milestones as they occur, and once you're happy with the timing, you can turn dry run off. One thing to keep in mind is that the play button in Firebot's effect editor will run those effects immediately, even if your timer is in dry run.

I've also included an **Only run when live** option in case you have a timer that shouldn't be started or resumed while you're offline. If you end your stream while one of those timers is going, Firebot stops it for you.

If a saved timer is missing a safety setting or has one that isn't a true/false value, Evil Timers puts it in dry run. An invalid **Enabled** setting leaves it disabled, and an invalid **Only run when live** setting defaults to requiring a live stream. I can go in and review those settings before letting the effects run. If a saved timer has an invalid milestone or condition, the plugin won't load the timers until that data is corrected. The saved files are kept intact.

## Controlling a timer from elsewhere in Firebot

I wanted to be able to control these timers from anywhere I could add an effect in Firebot. Look for **Evil Timers — control timer** in the effect picker, enter the timer's name, and choose what you want it to do.

- **Start** starts the timer from its saved starting value. You can also supply a different starting value for that particular run.
- **Pause** and **Resume** let you stop the clock for a bit and pick up right where you left off.
- **Stop** stops the timer and leaves it at whatever value it's currently at.
- **Reset** stops the timer and puts it back to its saved starting value.

So, for example, I could use this from a command, an event, a preset effect list, a hotkey, or even a milestone on another timer. I can also use `$evilTimer[Countdown]` anywhere Firebot accepts variables to get the current formatted time of a timer called `Countdown`.

I also wanted to make sure I couldn't accidentally start a timer that keeps starting itself, or create a loop between multiple timers. Evil Timers blocks those starts when Firebot passes along the same chain of timer effects. If that chain gets lost because an integration starts a new event, Evil Timers also blocks effect-triggered starts after 10 starts within 10 seconds. The current timer can finish as usual, and you can clear the protection by starting it again from the editor. Saving an edit to the timer or restarting Firebot also clears it. This catches rapid loops even without the chain information. A slower loop through an integration that discards the original trigger data can still get past that limit.

## Putting the countdown on screen

I also wanted an easy way to get the timer on screen. Just select the timer you want to display, click **Copy overlay URL** in its header, and paste that into a browser source. Each timer has its own URL. If you want to put one together yourself, just replace `Countdown` in the example below with the name of your timer.

```text
http://127.0.0.1:7472/plugins/evil-timers/overlay?timer=Countdown
```

Want to change the text on screen or add the electrical effect around the numbers? You can do that through the URL too. Here's an example of a timer named `Break` that displays "Be right back!" with the electrical effect.

```text
http://127.0.0.1:7472/plugins/evil-timers/overlay?timer=Break&text=Be%20right%20back!%20%25Break%25&style=electric
```

I have the overlay disappear when the timer hits zero, even if you have more milestones set up to run after that. And of course, Firebot needs to be running for the overlay to work.

### Using one overlay for more than one timer

What if I have two separate timers, but I want both of them to use the same browser source? That's what display groups are for. Create the timers in Firebot and add a file called `display-groups.json` to the plugin's data folder. Let's say I have two timers called `BeforeStream` and `Intermission`.

```json
{
  "groups": [
    {
      "alias": "OnScreen",
      "timers": ["BeforeStream", "Intermission"],
      "initial": "BeforeStream"
    }
  ]
}
```

In this example I'd use `http://127.0.0.1:7472/plugins/evil-timers/overlay?timer=OnScreen` as the URL in my browser source. When I start, resume or reset either timer, the overlay switches to that timer and stops any other active timer in the same group.

If you'd rather make your own design, you can put an `overlay.html` file in the plugin's data folder. Just reload the plugin whenever you make changes to that file or `display-groups.json`.

## Where the timers are saved

In case you're wondering where all of this is being saved, you'll find your timers and their effects in your Firebot profile under `script-data/<plugin ID>`.

- `evil_timers.json` holds the saved definitions.
- `evil_timers.backup.json` holds a backup copy of those definitions.

When you open Firebot again, all of your saved timers will still be there. You'll need to start them when you want them to go.

## Working on the plugin

If you want to poke around in the code, everything is in `evilTimersPlugin.js`. I've broken it up into sections so you can find the timer engine, editor, overlay, and the Firebot integration a little easier.

If you're making changes and want to run the tests yourself, these are the commands I use with Node.js 22 or newer. The tests simulate Firebot and use their own profile data, so I can test the timers, milestone effects, conditions, dry runs, live-only checks, backup recovery, and saving or canceling edits without firing anything on my actual stream.

```sh
npm ci
npm test
npm run format:check
```

If you have an idea for the plugin or want to submit a PR, take a look at [CONTRIBUTING.md](CONTRIBUTING.md). I'd love to see what other people come up with.

## License

I'm releasing Evil Timers under the [GNU General Public License v3.0](LICENSE). Feel free to use it on your stream, look through the code and make improvements.
