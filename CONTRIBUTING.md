# Contributing

Bug reports and pull requests are welcome.

- [docs/development.md](docs/development.md) explains how to set up, run and test.
- Before opening a pull request, run `bunx tsc --noEmit` and `bun run test`; CI runs the
  same, and builds the daemon, the Android app and the desktop app.
- Keep a change to one thing, and say in the description what it does and how you checked it.
- New interface work follows the layout rules at the top of `app/ui/style.css`.
- A change under `mobile/` needs the Android app's version raised; see
  [the Android app's version](docs/development.md#the-android-apps-version).
- Security problems go through [SECURITY.md](SECURITY.md), not public issues.

By contributing you agree that your work is released under the [MIT License](LICENSE).
