# Code signing policy

Windows releases of Switchyard are to be signed with a certificate issued to SignPath Foundation.

Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by
[SignPath Foundation](https://signpath.org/).

## What is signed

Only what this project builds from this repository, on GitHub's own runners, by the release
workflow ([.github/workflows/release.yml](.github/workflows/release.yml)) for a version tag on the
`prod` branch: the desktop app (`Switchyard.exe`), the service it runs (`switchyardd.exe`) and the
installer (`Switchyard_X.Y.Z_x64-setup.exe`). Libraries from other projects are carried as they
are; nothing built elsewhere is signed with this certificate.

## Team roles

| Role | Who |
| --- | --- |
| Committers and reviewers | [AzSumToshko](https://github.com/AzSumToshko) |
| Approvers | [AzSumToshko](https://github.com/AzSumToshko) |

Only the owner can change any branch or tag of this repository; every release is approved by the
owner before it is signed. All team members use two-factor authentication on GitHub and SignPath.

## Privacy

What Switchyard sends over the network, to whom and when, and how to turn each off, is listed in
[PRIVACY.md](PRIVACY.md). Nothing is sent to the maintainers.
