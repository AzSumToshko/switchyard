#!/usr/bin/env bash
# Copies a finished release from the private source repository to the public releases
# repository, where installed copies look for updates. With the installer, the Android app and
# the update files it publishes, from the same place and at the same time, the complete source
# of that version (tools/lib/source-archive.sh) and the licences of what the app carries
# (THIRD-PARTY-NOTICES.txt), as the GPL asks.
#
# Usage: tools/publish-release.sh v0.8.0
# Runs with your own `gh` login, in a checkout that has the tag. The release workflow runs it when
# the repository has a RELEASES_TOKEN secret (a token allowed to write to the releases repository);
# the workflow's own token cannot write to another repository.
set -euo pipefail
tag="${1:?usage: publish-release.sh <tag>}"
source_repo="${SOURCE_REPO:-AzSumToshko/switchyard}"
public_repo="${PUBLIC_REPO:-AzSumToshko/switchyard-releases}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
root="$(cd "$(dirname "$0")/.." && pwd)"
. "$root/tools/lib/source-archive.sh"

GH_TOKEN="${SOURCE_TOKEN:-${GH_TOKEN:-}}" gh release download "$tag" --repo "$source_repo" --dir "$work/files"
# The update manifest names where the installer is downloaded from; that has to be the public place.
sed -i "s#github.com/${source_repo}/releases#github.com/${public_repo}/releases#g" "$work/files/latest.json"
grep -q "$public_repo" "$work/files/latest.json" || { echo "latest.json does not point at $public_repo"; exit 1; }

# The source of exactly this version, and the notices as they were at its tag.
version="${tag#v}"
source_archive "$tag" "$work/files" >/dev/null
source_name="switchyard-$version-source.tar.gz"
# (git archive above made sure the tag, or SOURCE_COMMIT, is here.)
ref="$tag"; git -C "$root" rev-parse -q --verify "refs/tags/$tag" >/dev/null || ref="${SOURCE_COMMIT:-$tag}"
if git -C "$root" cat-file -e "$ref:THIRD-PARTY-NOTICES.txt" 2>/dev/null; then
  git -C "$root" show "$ref:THIRD-PARTY-NOTICES.txt" > "$work/files/THIRD-PARTY-NOTICES.txt"
fi

# This version's section of the changelog becomes the release notes.
awk -v v="## $version" '$0 == v { on = 1; next } /^## / { on = 0 } on' "$root/CHANGELOG.md" > "$work/notes.md"
[ -s "$work/notes.md" ] || echo "See the changelog." > "$work/notes.md"
# The licence asks that whoever downloads an installer can get its source from the same place.
# This goes on the release page only; the update manifest's notes are cut from the text above it.
cp "$work/notes.md" "$work/page.md"
cat >> "$work/page.md" <<NOTE

---
Switchyard is free software under the GNU General Public License, version 3 or later, and comes with no warranty.

**Source:** the complete source of this version is attached as \`$source_name\`; \`docs/development.md\` inside it says how to build it. (The "Source code" archives GitHub adds below are of this releases repository, not of Switchyard.) \`THIRD-PARTY-NOTICES.txt\` lists the other free software the app carries and their licences. \`SOURCE.md\`, in the installer, also offers the source on request for three years.
NOTE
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
  gh release edit "$tag" --repo "$public_repo" --notes-file "$work/page.md" --draft=false --latest
else
  gh release create "$tag" "$work"/files/* --repo "$public_repo" --title "Switchyard $tag" --notes-file "$work/page.md" --latest
fi
echo "published $tag, with its source, to https://github.com/$public_repo/releases/tag/$tag"
