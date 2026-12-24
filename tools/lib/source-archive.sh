# Shared by tools/publish-release.sh and tools/send-source.sh (sourced, not run).
#
# source_archive <tag> <dir> writes the complete source of a released version to
# <dir>/switchyard-X.Y.Z-source.tar.gz and prints the file's path. It is `git archive` of the tag:
# exactly the files the release was built from, without history. Everything else a build needs is
# named, with exact versions, by files inside it: bun.lock (npm), app/Cargo.lock (crates),
# voice/uv.lock (Python, installed on the user's computer) and the tool versions in
# .github/workflows/release.yml; docs/development.md says how to build.
#
# SOURCE_COMMIT names the tag's commit where the checkout has no tag ref (the release workflow's).
source_archive() {
  local tag="$1" dir="$2" root version file commit
  root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  version="${tag#v}"
  file="$dir/switchyard-$version-source.tar.gz"
  commit="$(git -C "$root" rev-parse -q --verify "refs/tags/$tag^{commit}" || true)"
  if [ -z "$commit" ] && [ -n "${SOURCE_COMMIT:-}" ]; then commit="$SOURCE_COMMIT"; fi
  if [ -z "$commit" ]; then
    git -C "$root" fetch --quiet origin "refs/tags/$tag:refs/tags/$tag" 2>/dev/null || {
      echo "The tag $tag is not in $root. Fetch it first: git fetch origin tag $tag" >&2
      return 1
    }
    commit="$(git -C "$root" rev-parse "refs/tags/$tag^{commit}")"
  fi
  git -C "$root" archive --format=tar.gz --prefix="switchyard-$version/" -o "$file" "$commit"
  [ -s "$file" ] || { echo "git archive wrote nothing for $tag" >&2; return 1; }
  echo "$file"
}
