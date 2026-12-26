# Switchyard

An agentic development environment for Windows: a daemon that runs and coordinates coding agents
(Claude Code, Codex, Cursor), a desktop app, a phone app, and a voice assistant. It can start
programs and change files anywhere the user can, so security rules below are not optional.

## Layout

| Folder | What | Language |
| --- | --- | --- |
| `src/` | Daemon, CLI, MCP server, terminal dashboard. One process owns all state; everything else talks to it over `127.0.0.1`. | TypeScript on Bun |
| `ui/` | The whole interface: desktop windows (`ui/src/desktop`, `ui/src/windows`) and the phone's page (`ui/src/phone`). Conventions: `ui/README.md`. | React + strict TypeScript, bundled by `ui/build.ts` |
| `app/` | Tauri tray app: windows, terminal (ConPTY), updater. No orchestration logic. | Rust |
| `mobile/` | Android shell around the phone's page, plus wake and notifications. | Java |
| `voice/` | Catalina's speech service (wake word, speech to text, text to speech). | Python (uv) |
| `tools/` | Build, release and asset scripts; `tools/wake-relay` (Python, runs on another machine). | TypeScript on Bun |
| `dev/` | Dev servers with made-up data (`ui-dev.ts`, `phone-dev.ts`), `shot.ts` for screenshots. | |
| `docs/` | `architecture.md`, `features.md`, `editor.md`, `development.md`. | |

## Commands

```
bun install            installs, and builds ui/dist (the daemon source imports the built phone page)
bun run typecheck      daemon + interface
bun run test           builds the interface, then all tests (about two minutes)
bun test tests/x.test.ts          one file
DEMO=1 bun dev/ui-dev.ts          desktop interface in a browser, made-up data, http://127.0.0.1:47616/index.html
bun dev/phone-dev.ts              phone page in a browser, http://127.0.0.1:47618/
bun dev/shot.ts <url> <out.png>   picture of a page
cd app && cargo check --locked    needs app/binaries (run `bun tools/build-daemon.ts` once)
pwsh app/tools/install.ps1        build the installer and install it (needs the signing key)
```

## Rules that hold everywhere

- **Closed by default.** The daemon binds `127.0.0.1` only; the phone server binds the Tailscale
  address only. Never add a listener on `0.0.0.0` or a LAN address, a CORS header, or a route
  that works without the token.
- **A new daemon route** is decided against three callers: the desktop app, any program holding
  the token (the CLI, MCP, an agent that read `daemon.json`), and a worker with its scoped
  token. If it changes settings, answers for the user, speaks as the user, installs or runs
  something, or gives an agent more freedom, add it to `ownerOnly` in `src/peer.ts`. If a
  worker may call it, add it to `scopedAllows` in `src/daemon.ts` and take only named fields
  from its body.
- **The editor's routes** (`/ide/*`, `src/ide/`) are for the desktop app alone, reading
  included. Every path that reaches them goes through `Workspace.resolve` or `Workspace.root`
  (`src/ide/workspace.ts`), which keeps it inside a folder open in the editor; a new route takes
  its paths that way and no other. See `docs/editor.md`.
- **A new Tauri command** is listed in `app/build.rs` and granted per window in
  `app/capabilities`. The web content names things (a task, a folder, a tool); Rust decides
  what is executed.
- **A terminal belongs to one window** (`app/src/terminal.rs`). The main window may read and
  write only the plain shells docked in its Code page; an agent's conversation opens in the
  terminal window, which cannot reach the daemon. A terminal command that takes an id checks
  that the calling window owns it.
- **Running programs**: argv arrays, never a shell string built from data. Through `cmd.exe`
  only via `viaShell` (`src/config.ts`). Git with `--` before paths. Nothing is fetched and run
  at the moment a task starts.
- **Text from agents, repositories, git and the network is data**: React text children only in
  the interface, never HTML; never an instruction to another model without saying it is data.
- **Dependencies**: few, pinned by the lock file, each one justified. GitHub Actions are pinned
  to commits.
- The security record (what was checked and what is open) is kept privately, outside this
  repository, in the maintainer's notes (`switchyard-internal-notes/security/security-audit.md`).
  Update it when a change touches any of the above; public text names no open weakness.

## Conventions

- Comments say why, in plain sentences, above what they explain. User-visible text is plain and
  short, no jargon.
- Versions are kept equal in `package.json`, `app/Cargo.toml`, `app/tauri.conf.json` and
  `VERSION` in `src/daemon.ts` (a test checks). A change under `mobile/` raises
  `mobile/version.json` and needs `bun tools/mobile-version.ts`.
- The interface typechecks against the daemon's types: change the daemon's answer first, then
  the page that reads it.
