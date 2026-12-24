# Getting the source

Switchyard is free software: you may use it, pass it on and change it under the terms of the
GNU General Public License, version 3 or (at your option) any later version. The licence is in
[LICENSE](LICENSE). Switchyard comes with no warranty, to the extent the law allows.

Copyright (C) 2026 AzSumToshko. The editor reuses parts of Zed, copyright Zed Industries, under
the same licence; [ui/zed/NOTICE.md](ui/zed/NOTICE.md) lists them.

## Where the source is

Every version from 0.17.0 on is published at
<https://github.com/AzSumToshko/switchyard-releases/releases> with its complete source attached,
next to the installer and the Android app: `switchyard-X.Y.Z-source.tar.gz`, everything needed
to build that version, install it and change it, the build scripts included
(`docs/development.md` inside it says how). The archives GitHub labels "Source code" on that
page are of the releases repository, not of Switchyard. The libraries Switchyard is built with
are named with their exact versions in `bun.lock` and `app/Cargo.lock` inside the archive, and
`THIRD-PARTY-NOTICES.txt` (installed with the app and attached to each release) lists the ones
it carries, with their licences.

## The offer

Whoever has a copy of Switchyard (an installer, the installed app or the Android app) may also
ask for the complete source of exactly that version, for example of a version whose archive is
missing from that page. It costs nothing. To ask, open an issue at
<https://github.com/AzSumToshko/switchyard-releases/issues> and say which version you have
(Settings, Updates shows it). The source archive of that version is then attached to its
release on that page, where anyone can download it. On request this includes the source of the
Bun runtime version inside the app, and of its parts under the LGPL.

The offer holds for every version from 0.17.0 on, for as long as that version can be
downloaded and for three years after.

## Earlier versions

Versions up to 0.16.0 were released under the MIT licence and stay under it. They contain none
of the parts taken from Zed.
