# Security

Switchyard runs coding agents on your computer and can start programs and change files wherever you
can. It is built to be closed by default: the service listens on `127.0.0.1` only, the phone page on
your Tailscale address only, and what gives agents more freedom is decided in the app alone.

## Reporting a vulnerability

Please do not open a public issue. Report it privately through
[a security advisory](https://github.com/AzSumToshko/switchyard/security/advisories/new) on this
repository (Security → Report a vulnerability). Say what you found, how to reproduce it,
and which version you tried. You will get an answer within a few days, and a fix in a release as
soon as it is ready; you are credited in the release notes if you want to be.

## Supported versions

Only the latest release receives fixes. The app offers each update itself (Settings, Updates).

## What is in scope

- The Switchyard service (`switchyardd.exe`), the desktop app, the phone page and the Android app.
- The tools Switchyard gives agents, and the permissions that govern them.
- The release pipeline and the installers published here.

The agents themselves (Claude Code, Codex, Cursor) and the models behind them are their makers'
responsibility; report problems in them to those makers.

## How Switchyard limits what it is trusted with

How the service, the phone and agents' tools are kept apart, and what the update keys protect, is
described under [Security in the architecture notes](docs/architecture.md#security).
