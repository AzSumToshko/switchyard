#!/usr/bin/env bash
# Answers a request for the source of a released version (SOURCE.md): takes the source archive
# of that tag from the private repository and attaches it to the same release in the public
# releases repository, where whoever asked, and anyone else, can download it.
#
# Usage: tools/send-source.sh v0.17.0
# Runs with your own `gh` login, like tools/publish-release.sh. Running it right after a
# release puts the source next to the installer from the start.
set -euo pipefail
tag="${1:?usage: send-source.sh <tag>}"
source_repo="${SOURCE_REPO:-AzSumToshko/switchyard}"
public_repo="${PUBLIC_REPO:-AzSumToshko/switchyard-releases}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# The archive git itself makes of the tag: exactly the files the release was built from, and no history.
GH_TOKEN="${SOURCE_TOKEN:-${GH_TOKEN:-}}" gh api "repos/$source_repo/zipball/$tag" > "$work/Switchyard-${tag#v}-source.zip"
[ -s "$work/Switchyard-${tag#v}-source.zip" ] || { echo "no source archive for $tag in $source_repo"; exit 1; }

GH_TOKEN="${PUBLIC_TOKEN:-${GH_TOKEN:-}}" gh release upload "$tag" "$work/Switchyard-${tag#v}-source.zip" --repo "$public_repo" --clobber
echo "the source of $tag is at https://github.com/$public_repo/releases/tag/$tag"
