#!/usr/bin/env bash
# Creates a release: builds oak and typst, tests them, commits both on a new commit off HEAD and
# tags it, then creates the GitHub release as a draft and starts conformance, which publishes the
# release if it passes. Branches never move. Runs locally or from the cut-engine-release workflow
# [R57].
#
#   scripts/cut-engine-release.sh v0.3.0-dev.4   # pre-release
#   scripts/cut-engine-release.sh v1.2.0
#
# Needs node, npm and an authenticated gh.
set -euo pipefail

version="${1:-}"
cd "$(cd "$(dirname "$0")/.." && pwd)"

# The same pattern as ENGINE_VERSION in src/schema.ts.
if [[ ! "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-dev\.[0-9]+)?$ ]]; then
  echo "::error::version must look like v1.2.0 or v1.2.0-dev.4 (got '${version:-<empty>}')" >&2
  exit 1
fi

# An existing tag is never moved, pre-releases included: a version names one build.
if git rev-parse -q --verify "refs/tags/$version" >/dev/null 2>&1 \
   || git ls-remote --exit-code --tags origin "refs/tags/$version" >/dev/null 2>&1; then
  echo "::error::tag $version already exists. Pick a new version." >&2
  exit 1
fi

# The build writes only ignored paths, so the release is HEAD plus dist/cli.cjs and bin/typst.
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "::error::tracked files have uncommitted changes. Commit or stash them first." >&2
  exit 1
fi
src_sha="$(git rev-parse HEAD)"

# The tests render with the typst binary that ships in the release [R34] [R66]. The archive must
# match typst.sha256, the digest typst's release lists for it.
typst_version="$(tr -d '[:space:]' < typst.version)"
typst_sha256="$(tr -d '[:space:]' < typst.sha256)"
typst_asset="typst-x86_64-unknown-linux-musl"
echo "fetching typst ${typst_version} (${typst_asset})"
mkdir -p bin
tmp_typst="$(mktemp -d)"
curl -fsSL -o "$tmp_typst/typst.tar.xz" \
  "https://github.com/typst/typst/releases/download/v${typst_version}/${typst_asset}.tar.xz"
if ! echo "${typst_sha256}  $tmp_typst/typst.tar.xz" | sha256sum -c --quiet; then
  echo "::error::the typst ${typst_version} archive does not match typst.sha256. Update typst.version and typst.sha256 together." >&2
  exit 1
fi
tar -xJf "$tmp_typst/typst.tar.xz" -C "$tmp_typst"
install -m 0755 "$tmp_typst/${typst_asset}/typst" bin/typst
rm -rf "$tmp_typst"
export PATH="$PWD/bin:$PATH"
bin/typst --version

# The bundle reports the release's version with `oak --version`.
export OAK_VERSION="${version#v}"
# A bad release breaks every paper that pins it [R181].
npm ci
npm run typecheck # vitest does not check types
npm run bundle
npm test
npm run build:fixture

# Set through env vars, so a local clone's git config is left unchanged.
export GIT_AUTHOR_NAME="${GIT_AUTHOR_NAME:-oak-release-bot}"
export GIT_AUTHOR_EMAIL="${GIT_AUTHOR_EMAIL:-oak-release-bot@users.noreply.github.com}"
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME"
export GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
# The trap unstages dist/cli.cjs and bin/typst on any exit, so they never go into the next local
# commit [R112].
trap 'git reset -q -- dist/cli.cjs bin/typst 2>/dev/null || true' EXIT
git add -f dist/cli.cjs bin/typst
tree="$(git write-tree)"
leaf="$(git commit-tree "$tree" -p "$src_sha" -m "release: $version (engine bundle + typst)")"
git reset -q

git tag -a "$version" -m "$version" "$leaf"
git push origin "refs/tags/$version"

# Created as a draft: conformance attaches its result, then publishes the release. A published
# immutable release accepts no new files.
prerelease=()
[[ "$version" == *-* ]] && prerelease=(--prerelease)
if ! gh release create "$version" "${prerelease[@]}" --draft --verify-tag \
  --title "$version" \
  --notes "The build (\`dist/cli.cjs\`, \`bin/typst\`) is committed at this tag."; then
  echo "release creation failed; removing the tag so $version can be created again" >&2
  git push origin --delete "refs/tags/$version" || true
  git tag -d "$version" || true
  exit 1
fi

echo "created $version at ${leaf} (source ${src_sha}), as a draft"

# Conformance runs from main, or from staging for a release created from staging (RELEASING.md).
source_branch="${GITHUB_REF_NAME:-$(git rev-parse --abbrev-ref HEAD)}"
conformance_ref=main
[ "$source_branch" = staging ] && conformance_ref=staging
if gh workflow run conformance.yml --ref "$conformance_ref" -f tag="$version"; then
  echo "started conformance on $version from $conformance_ref; it publishes the release if it passes"
else
  echo "::warning::could not start conformance. Start it with: gh workflow run conformance.yml --ref $conformance_ref -f tag=$version" >&2
fi
