#!/usr/bin/env bash
# Copies a finished release from the private source repository to the public releases
# repository, which holds installers and update files only: no source and no history.
# Installed copies look for updates there.
#
# Usage: tools/publish-release.sh v0.8.0
# Runs with your own `gh` login. In the release workflow it runs when the repository has a
# RELEASES_TOKEN secret (a token allowed to write to the releases repository); the workflow's
# own token cannot write to another repository.
set -euo pipefail
tag="${1:?usage: publish-release.sh <tag>}"
source_repo="${SOURCE_REPO:-AzSumToshko/switchyard}"
public_repo="${PUBLIC_REPO:-AzSumToshko/switchyard-releases}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

GH_TOKEN="${SOURCE_TOKEN:-${GH_TOKEN:-}}" gh release download "$tag" --repo "$source_repo" --dir "$work/files"
# The update manifest names where the installer is downloaded from; that has to be the public place.
sed -i "s#github.com/${source_repo}/releases#github.com/${public_repo}/releases#g" "$work/files/latest.json"
grep -q "$public_repo" "$work/files/latest.json" || { echo "latest.json does not point at $public_repo"; exit 1; }

# This version's section of the changelog becomes the release notes.
version="${tag#v}"
root="$(cd "$(dirname "$0")/.." && pwd)"
awk -v v="## $version" '$0 == v { on = 1; next } /^## / { on = 0 } on' "$root/CHANGELOG.md" > "$work/notes.md"
[ -s "$work/notes.md" ] || echo "See the changelog." > "$work/notes.md"
# The licence asks that whoever downloads an installer is told how to get its source (SOURCE.md).
# It goes on the release page only; the update manifest's notes are cut from the text above it.
cp "$work/notes.md" "$work/page.md"
printf '\n---\nSwitchyard is free software under the GNU General Public License, version 3 or later, and comes with no warranty. The source of this version is given to whoever has a copy: open an issue in this repository naming the version, and it is attached here.\n' >> "$work/page.md"
# The app shows the manifest's notes when it offers the update, so they should say what changed.
python - "$work/files/latest.json" "$work/notes.md" <<'PY'
import json, sys
path, notes = sys.argv[1], open(sys.argv[2], encoding="utf-8").read().strip()
data = json.load(open(path, encoding="utf-8"))
data["notes"] = " ".join(line.strip().lstrip("- ").strip() for line in notes.splitlines() if line.strip())[:600]
json.dump(data, open(path, "w", encoding="utf-8"), indent=2)
PY

export GH_TOKEN="${PUBLIC_TOKEN:-${GH_TOKEN:-}}"
if gh release view "$tag" --repo "$public_repo" >/dev/null 2>&1; then
  gh release upload "$tag" "$work"/files/* --repo "$public_repo" --clobber
else
  gh release create "$tag" "$work"/files/* --repo "$public_repo" --title "Switchyard $tag" --notes-file "$work/page.md" --latest
fi
echo "published $tag to https://github.com/$public_repo/releases/tag/$tag"
