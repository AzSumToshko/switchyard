# Code signing policy

Windows releases of Switchyard are currently signed with the project's own self-signed
certificate (`CN=Switchyard, O=Switchyard (self-signed)`, thumbprint
`8FBD897C426950A02F65232DB0A6BB9124A67CEE`). Windows does not recognise it, so SmartScreen asks
for confirmation on a first install; it lets anyone check that a file came from this project.

A free code-signing certificate from [SignPath Foundation](https://signpath.org/), through
[SignPath.io](https://about.signpath.io/), has been applied for. Once it is granted, releases
are signed with it instead, under the policy below, and this page will say so.

## What is signed

Only what this project builds from this repository, on GitHub's own runners, by the release
workflow ([.github/workflows/release.yml](.github/workflows/release.yml)) for a version tag on the
`prod` branch: the desktop app (`Switchyard.exe`), the service it runs (`switchyardd.exe`) and the
installer (`Switchyard_X.Y.Z_x64-setup.exe`). Libraries from other projects are carried as they
are; nothing built elsewhere is signed with the project's certificate.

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
