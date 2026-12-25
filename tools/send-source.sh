#!/usr/bin/env bash
# Attaches the complete source of a released version (tools/lib/source-archive.sh) to its release
# in the public releases repository, where anyone can download it. tools/publish-release.sh does
# this with every release; this script is for a release published before it did, or to replace
# the archive of one.
#
# Usage: tools/send-source.sh v0.17.0
# Runs with your own `gh` login (or PUBLIC_TOKEN), in a checkout that has the tag.
set -euo pipefail
tag="${1:?usage: send-source.sh <tag>}"
public_repo="${PUBLIC_REPO:-AzSumToshko/switchyard-releases}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
. "$(dirname "$0")/lib/source-archive.sh"

archive="$(source_archive "$tag" "$work")"
GH_TOKEN="${PUBLIC_TOKEN:-${GH_TOKEN:-}}" gh release upload "$tag" "$archive" --repo "$public_repo" --clobber
echo "the source of $tag is at https://github.com/$public_repo/releases/tag/$tag"
