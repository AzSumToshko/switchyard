# Development

Switchyard is a Bun/TypeScript daemon (`src/`), a Tauri tray app (`app/`), one React and
TypeScript interface for the desktop app and the phone (`ui/`), and a small Android app
(`mobile/`). [Architecture](architecture.md)
describes how they fit together.

## Setting up

You need [Bun](https://bun.sh) 1.3, Rust (stable) with `cargo install tauri-cli`, and Git. The
Android app additionally needs the Android SDK, a JDK and Gradle 8.13 or newer; without them
everything else still builds.

```
bun install            also builds the interface into ui/dist (the daemon carries the phone's page)
bun run typecheck      the daemon and the interface
bun run test
```

| Folder | What it is |
| --- | --- |
| `src/` | The daemon, the command line, the MCP server and the terminal dashboard. |
| `ui/` | The interface: `ui/src/desktop` (main window), `ui/src/windows` (tray popup, gauge, terminal), `ui/src/phone` (the phone's page), and what they share in `ui/src/lib` and `ui/src/components`. [ui/README.md](../ui/README.md) has its conventions. |
| `app/` | The Tauri app (Rust): tray, windows, terminal, updater. It shows `ui/dist/desktop`. |
| `mobile/` | The Android app: a WebView around the phone's page, plus waking and notifications. |
| `voice/` | Catalina's speech service (Python, managed by uv). |
| `tools/` | Build and release scripts. `tools/wake-relay` is the small server that wakes the computer from away. |
| `dev/` | Development servers with made-up data, and scripts that try whole flows. |
| `tests/` | `bun test`. |

## Running from source

```
bun src/cli.ts ui --snapshot           print one dashboard frame
bun dev/acp-ping.ts codex            check an adapter answers over ACP
bun dev/manager-test.ts claude <dir> "<prompt>"   run a manager with the MCP tools attached
```

Work on the interface in a browser, without rebuilding the desktop app:

```
bun dev/ui-dev.ts             the desktop interface on http://127.0.0.1:47616/index.html, against the running daemon
DEMO=1 bun dev/ui-dev.ts      the same with made-up work (dev/demo.ts); nothing real is shown or changed
                              (VOICE=ask shows Catalina waiting for a yes; PORT=... when 47616 is taken)
bun dev/tools-test.ts [exe]   drives the tools server (browser, serve_start, …) like an agent does, against the demo
                              interface, in a throwaway home; with a path, against a built switchyardd executable
bun dev/phone-dev.ts          the phone interface on http://127.0.0.1:47618/, with made-up work
bun dev/shot.ts <url> <png>   a picture of a page, taken with a headless Edge or Chrome
bun dev/look.ts <url> <steps> clicks and types through a page and takes pictures on the way; also for pages that keep
                              a request open, such as the Docker page ([docker.md](docker.md))
```

Both servers build the interface again when a source file changed and the page is reloaded,
and show the error in the page when the build fails. `bun run build:ui` writes `ui/dist`, which
is what the desktop app and the compiled daemon carry.

The Code page needs a daemon it is allowed to ask for files, which the installed one refuses to
a browser. Run one from source in a home folder of its own, and point the dev server at it:

```
SWITCHYARD_HOME=<an empty folder> bun src/cli.ts daemon      a second daemon; it leaves the installed one alone
SWITCHYARD_HOME=<the same folder> bun dev/ui-dev.ts          then open http://127.0.0.1:47616/index.html#code
bun dev/ide-call.ts GET ide/workspace                        one call to the editor's routes, printed
bun tools/import-zed.ts <a checkout of zed>                  brings Zed's languages, themes, icons and keymap up to date (ui/zed)
```

The dev server sends its pages with the content policy the app has (`app/tauri.conf.json`), so
something the app would refuse fails in the browser too.

Catalina's speech service (`voice/`) is Python, managed by uv with a lock file. After changing
its dependencies run `uv lock` in `voice/`; installed copies set themselves up again from
Settings > Catalina. To try it without a microphone:

```
python voice/jarvis_voice.py --test-file clip.wav          (with the installed venv's python)
bun dev/voice-test.ts --speak clip.wav ...                 heard, reply, action and timings; acts on nothing
```

Both take `PORT=<n>` when their usual port is taken. The screenshots in the README are taken from the last two. The other scripts in `dev/` run
whole flows against real agents, or check the installed app; each says what it needs in its
first lines.

## Trying the compiled app without installing it

The dev server shows the interface in a browser, which has no terminals, no windows of its own
and no content policy. To try those, build the app as a debug build under another name and
start it beside the installed one:

```
bun ui/build.ts
cd app && TAURI_CONFIG='{"identifier":"dev.switchyard.app.try"}' cargo build --locked
SWITCHYARD_HOME=<a scratch folder> WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333 app/target/debug/switchyard-app.exe
```

The other identifier gives it its own single-instance lock and browser profile, so the
installed app is not disturbed; `SWITCHYARD_HOME` gives it its own daemon. Only a debug build
keeps the debugging-port variable (a release build drops it, see the security audit), and with
it the windows can be driven from a script over the Chrome DevTools Protocol. The interface is
compiled in: build both again after changing it.

## Building and installing locally

```
pwsh app/tools/install.ps1
```

builds the Android app (when the Android SDK is present), compiles the daemon into one
executable, builds the installer that carries both, runs it for the current user and starts
the app in the tray. It needs the update signing key (see Releasing).

## Tests

```
bun run test          builds the interface, then unit tests and end-to-end flows (about two minutes)
bun run typecheck     the daemon (tsc) and the interface (tsc -p ui)
```

`tests/power.test.ts` covers sleep and wake, and also runs the wake relay's own Python tests, the
relay itself on localhost, and the Android app's packet builder through `javac`; each of those parts
is skipped when Python 3 or a JDK is missing.

`tests/coord.test.ts` covers claims, conflicts, messages and the hook answers per tool;
`tests/hooks.test.ts` runs the hook command against fake daemons (fail-open, time budget) and
the installer on settings files shaped like real ones in a temporary folder;
`tests/coord-e2e.test.ts` runs two fake-agent tasks and a Claude Code hook through a real
daemon in a home folder of its own.

`tests/e2e.test.ts` drives whole flows (tasks, isolated copies, the review loop, plans with
failing and conflicting steps) through `tests/fake-agent.ts`, a stand-in agent that speaks
the real protocol and does what directives in the prompt tell it. `tests/hardening.test.ts`
covers state files, schedules, phone pairing and git output. `tests/robustness.test.ts`
covers stopping: whole process trees (the fake agent can start a child and an orphaned
grandchild), stops while an agent starts, waits that must not spin, and repeated requests.

`tests/ide.test.ts` covers the editor's side of the daemon in temporary folders: paths outside
an open folder, a save over a file that changed, the file watcher, go to file, search and
replace, git (stage, commit, discard, branches), and a language server's messages there and
back through `tests/fake-language-server.ts`.

## The Android app's version

Most releases do not touch the Android app: what it shows is a page the daemon serves. Its
version therefore lives on its own, in `mobile/version.json`, and a phone is offered a newer
app only when that version goes up. After changing anything under `mobile/`:

1. raise `version` and `code` in `mobile/version.json` (`code` is the version as one number,
   1.2.3 is 10203);
2. run `bun tools/mobile-version.ts`, which records a fingerprint of the sources.

A test fails when the sources and the recorded fingerprint differ, so this cannot be forgotten.

Gradle checks every library it downloads against the SHA-256 values in
`mobile/gradle/verification-metadata.xml`, and stops when one differs or is not listed. After
adding or updating a library, run `gradle --write-verification-metadata sha256
assembleDirectRelease assembleDirectDebug bundlePlayRelease assemblePlayDebug
-PswitchyardDebugKey=true` in `mobile/`, look at what changed in the file, and commit it with
the change. That file is not part of the fingerprint: it changes nothing in the app.

## Releasing

1. Set the same version in `package.json`, `app/Cargo.toml`, `app/tauri.conf.json` and
   `VERSION` in `src/daemon.ts` (a test fails if they differ), and add it to `CHANGELOG.md`.
2. Commit, then push a tag: `git tag v0.5.0 && git push origin v0.5.0`.
3. Approve it: the sign job waits for the owner in the run's page on GitHub, Actions, Review
   deployments, `release`. Nothing is signed or published before that.

Published releases are immutable: their files and tag cannot change. A release is made as a
draft, its files are uploaded, and then it is published. If publishing fails, run the failed
jobs again and the draft is finished; a release that is already published stays as it is, so a
mistake in one is fixed with a new version.

To try the release without one, run a dry run: Actions, Release, Run workflow, on any branch
(or `gh workflow run release.yml --ref dev`). It runs the same jobs with throwaway keys made in
the job: no secret, no environment, no approval, and nothing is published. Its sign job is
`sign-dry-run`, which runs the sign job's own steps, and its publish job is `publish-dry-run`,
which runs the publish job's own steps up to writing `latest.json`, `SHA256SUMS` and the list of
what the provenance is for, with only the right to read: it records no provenance and makes no
release. It waits in a queue of its own, so it never
holds up a release. What it built is kept a day as the run's artifacts. Run one after changing the workflow, the Tauri command line or
anything the sign job uses.

If a dependency changed, run `bun tools/notices.ts` first and commit the new
`THIRD-PARTY-NOTICES.txt`: CI and the release fail when it no longer matches `bun.lock` and
`app/Cargo.lock`. It lists what the daemon, the interface and the desktop app carry, with their
licences; the installer ships it and Settings, Updates opens it.

The release workflow (`.github/workflows/release.yml`) runs in five jobs, each given only
what it needs:

- **test** runs the typecheck, every test, the desktop app's Rust tests (`cargo test`) and the
  check of `THIRD-PARTY-NOTICES.txt`. Nothing is built or uploaded unless all pass.
- **tauri-cli** compiles the Tauri command line (`cargo install --locked tauri-cli@2.13.0`) and
  does nothing else: it checks out none of this repository and builds nothing of ours. The sign
  job runs this program with the keys, so it is kept apart from the build job, where the build
  scripts of every dependency run. Its SHA-256 goes straight to the sign job.
- **build** builds the Android app (signed with the runner's debug key), the daemon and the
  desktop app (`cargo tauri build --no-bundle`, with the tauri-cli job's program). No cache is
  restored: Bun, Gradle and every Gradle library are checked against pinned SHA-256 values, and
  the rest comes from the lock files. It has no secret. It hands on what it built with the
  SHA-256 of each file.
- **sign** is the only job that gets the keys, which are secrets of the `release` environment.
  It checks the build job's files and the tauri-cli job's program against the SHA-256 values
  those jobs gave, and then runs only the signing tools: apksigner (from the runner's own Android
  SDK) signs the Android app with the release key, and the Tauri command line makes the installer
  (`bundle`), signing the app, the daemon, the uninstaller and the installer with the certificate
  and the installer with the update key. The certificate is removed from the runner's store
  afterwards, and `tools/check-signed.ps1` checks that the installer, the app and the daemon are
  signed with the certificate the workflow names (`CODE_SIGNING_THUMBPRINT`, the same as
  `certificateThumbprint` in `app/tauri.conf.json`); the app and the daemon are checked as the
  installer carries them.
- **publish** checks the signed files against the sign job's SHA-256 values, then makes the
  release in this repository: the installer and its signature, the Android app, `latest.json`
  (the file the desktop app's updater reads), `THIRD-PARTY-NOTICES.txt`, and this version's
  changelog section as its text, with `SHA256SUMS` listing every file. GitHub records the
  provenance of the installer, the Android app and the daemon (`gh attestation verify <file>
  --repo AzSumToshko/switchyard` shows which run built one). It is marked as the latest release
  only when no published release has a higher version.

Files go from job to job as artifacts of the run, kept for a day, never through the cache.

This repository is the only place for everything: the code, the releases and their downloads.
Installed copies look for updates at `github.com/AzSumToshko/switchyard/releases/latest`; copies
from before 0.23 still ask the old `switchyard-releases` address, which GitHub sends here.
Switchyard is under the GPL, and GitHub's "Source code" archives of each tag are that version's
complete source ([SOURCE.md](../SOURCE.md)).

Branches: `dev` (default, where work lands), `uat` (being tried) and `prod` (released). A
release is a tag `vX.Y.Z` on a commit of `prod`: move `prod` forward to the tested `uat` commit,
then push the tag. Only the owner can push or change any branch or tag: the repository's
rulesets refuse everyone else, so a release tag cannot come from anybody but the owner.

The repository is public, so anyone may open a pull request, also from a fork. The CI workflow
(`.github/workflows/ci.yml`) runs for pull requests with the `pull_request` event, never
`pull_request_target`: the run gets a read-only token and none of the repository's secrets,
and its caches are kept apart from the branches'. Nothing in it signs or publishes. The release
workflow releases only for a pushed tag, and only for a tag on a commit of `prod`; it is the
only place the keys below are used. Its dry run uses none of them.

Three keys are involved. Whoever holds them can publish updates that installed copies
accept, so they are kept out of the repository, in the secrets of its `release` environment
(which only a `v*` tag may use) and on the machine that created them:

| Key | Secrets | What it is for |
| --- | --- | --- |
| Update signing key | `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | The desktop app installs an update only when it is signed with this key. Its password is kept in the Windows Credential Manager on the machine that holds it (`app/tools/update-key-password.ps1`), where `app/tools/install.ps1` finds it. |
| Code-signing certificate (self-signed, `CN=Switchyard`) | `WINDOWS_CERTIFICATE`, `WINDOWS_CERTIFICATE_PASSWORD` | Lets anyone check that an executable came from this project. Windows does not trust it, so SmartScreen still asks on a first install. |
| Android keystore | `ANDROID_KEYSTORE`, `ANDROID_KEYSTORE_PASSWORD` | Android installs a newer app over an older one only when both are signed with this key. Losing it means every phone has to remove the app and install it again. |

`bun tools/protect-update-key.ts` puts a new random password on the update signing key without
changing the key, so installed copies keep accepting updates. It saves the password in the
Credential Manager, and with `--github <owner/repo>` also sets the two secrets above;
`--print-password` shows it, to keep a copy in a password manager, and `--verify` checks that
the saved password opens the key.
