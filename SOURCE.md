# Getting the source

Switchyard is free software: you may use it, pass it on and change it under the terms of the
GNU General Public License, version 3 or (at your option) any later version. The licence is in
[LICENSE](LICENSE). Switchyard comes with no warranty, to the extent the law allows.

Copyright (C) 2026 AzSumToshko. The editor reuses parts of Zed, copyright Zed Industries, under
the same licence; [ui/zed/NOTICE.md](ui/zed/NOTICE.md) lists them.

## Where the source is

This repository is the source. Every released version has a tag (`vX.Y.Z`), and its release at
<https://github.com/AzSumToshko/switchyard/releases> has, next to the installer and the Android
app, GitHub's "Source code" archives of that tag: everything needed to build that version,
install it and change it, the build scripts included ([docs/development.md](docs/development.md)
says how). The libraries it is built with are named with their exact versions in `bun.lock` and
`app/Cargo.lock`, and `THIRD-PARTY-NOTICES.txt` (installed with the app and attached to each
release) lists the ones it carries, with their licences.

The app also carries the Bun runtime, whose JavaScriptCore engine is under the LGPL; where its
source is kept is named in `THIRD-PARTY-NOTICES.txt`.

## Earlier versions

Versions up to 0.16.0 were released under the MIT licence and stay under it. They contain none
of the parts taken from Zed.
