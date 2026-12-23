# Contributing

Bug reports and pull requests are welcome.

- [docs/development.md](docs/development.md) explains how to set up, run and test.
- Before opening a pull request, run `bun run typecheck` and `bun run test`; CI runs the
  same, and builds the daemon, the Android app and the desktop app.
- Keep a change to one thing, and say in the description what it does and how you checked it.
- Interface work follows [ui/README.md](ui/README.md), and the layout rules at the top of
  `ui/src/styles/desktop.css`.
- Anything that touches who may do what (the daemon's routes, the phone server, the Tauri
  commands, what is run or downloaded) is checked against
  [docs/security-audit.md](docs/security-audit.md); say in the description what you checked.
- A change under `mobile/` needs the Android app's version raised; see
  [the Android app's version](docs/development.md#the-android-apps-version).
- Security problems go through [SECURITY.md](SECURITY.md), not public issues.

By contributing you agree that your work is released under the
[GNU General Public License](LICENSE), version 3 or later.
