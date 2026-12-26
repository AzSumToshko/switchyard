# Contributing

Bug reports and pull requests are welcome.

- Open pull requests against `dev`. Changes reach `uat` and then `prod` (what is released) only
  after the maintainer has tried them; a pull request against another branch is closed with a note.
- Every pull request is reviewed and merged by the maintainer, and CI must pass first. Nobody else
  can push to any branch.

- [docs/development.md](docs/development.md) explains how to set up, run and test.
- Before opening a pull request, run `bun run typecheck` and `bun run test`; CI runs the
  same, and builds the daemon, the Android app and the desktop app.
- Keep a change to one thing, and say in the description what it does and how you checked it.
- Interface work follows [ui/README.md](ui/README.md), and the layout rules at the top of
  `ui/src/styles/desktop.css`.
- Anything that touches who may do what (the daemon's routes, the phone server, the Tauri
  commands, what is run or downloaded) is checked against
  [SECURITY.md](SECURITY.md); say in the description what you checked.
- A change under `mobile/` needs the Android app's version raised; see
  [the Android app's version](docs/development.md#the-android-apps-version).
- Security problems go through [SECURITY.md](SECURITY.md), not public issues.

By contributing you agree that your work is released under the
[GNU General Public License](LICENSE), version 3 or later.
