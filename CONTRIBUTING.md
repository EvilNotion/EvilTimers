# Contributing to Evil Timers

Thanks for taking an interest in Evil Timers! If you've found a bug, have an idea for something that would make the plugin more useful, or want to make a change yourself, I'd love to hear about it.

If you're thinking about making a fairly big change, please open an issue first so we can talk through the idea before you spend a bunch of time working on it. I have a few ideas of my own for where I want Evil Timers to go, and I'm always happy to hear how other people are using it.

## Getting set up

I've kept the plugin in a single JavaScript file, `evilTimersPlugin.js`, because I want it to be easy for people to install and update in Firebot. That's also the file you'll be working on.

You'll need Node.js 22 or newer for development. Fork the repo, clone your fork, and run the following from the project folder.

```sh
npm ci
```

Prettier is the only development dependency at the moment. Firebot provides the plugin API when you actually load the JS file in Firebot.

## Making changes

- Keep the code readable. I appreciate a good comment where it helps explain why something is done a particular way.
- Keep the plugin general enough for anyone to use on their own stream.
- Try to keep each PR focused on the bug or feature you're working on.
- If you change the way something works in the plugin, please update the README where it applies.

I use Prettier for code formatting. Before opening a PR, run `npm run format` to format the files and `npm run format:check` to make sure everything is consistent.

## Testing

Run the automated tests with the following command.

```sh
npm test
```

The tests simulate Firebot and use their own test data. You don't need to have Firebot running or configured to run them. For anything that involves the Firebot UI, the overlay, or the actual effect editor, I also appreciate it if you test your changes using Firebot 5.67.0 or newer and mention which version you used. I normally use a test timer with dry run enabled when testing timing on my own setup.

## Opening a pull request

Open a PR against `main` and give me a brief explanation of what you changed, why you changed it, and how you tested it. If you're changing the interface, screenshots would be great.

GitHub runs the formatting check and automated tests on pull requests. Please keep your personal Firebot data, tokens, and stream-specific settings out of the files you submit.

Evil Timers is released under the [GNU General Public License v3.0](LICENSE). Contributions to the project are under that same license.

Thanks for helping make Evil Timers better for everyone who uses it!
