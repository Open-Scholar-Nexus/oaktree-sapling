# Releasing oaktree-sapling

This covers releasing the engine. Publishing a paper version is `oak release` ([guide](https://scholar.nexus/oaktree-sapling/guide/publish)).

## How a release goes out

1. **A release starts as a `v*` tag and a draft.** `scripts/cut-engine-release.sh` commits `dist/cli.cjs` and `bin/typst` to a new commit off HEAD, tags that commit, creates a draft GitHub release on it and starts conformance. A paper's CI runs oak from a checkout of the tag it pins ([why](https://scholar.nexus/oaktree-sapling/design/releases#r57)), so a draft can already be pinned and tested.
2. **Conformance is the only thing that publishes it.** It tests the release on the test paper, attaches `conformance.json`, and publishes the release when the result is `ok`. Anything else leaves it a draft.
3. **A dedicated workflow, `npm-publish`, adds a published stable release to npm**, shipping the build committed at the tag.
4. **If conformance fails for a reason outside oak, revert the upgrade PR on the test paper and run conformance again with the same tag** ([how](#when-conformance-fails)). A broken oak gets a new version.

Immutable releases are on for this repository, so once published, a release's tag cannot move and its files cannot change. Anyone with write access could still publish a draft by hand, so `npm-publish` and `oak upgrade` with no version check for themselves: they use a release only when its `conformance.json` says `ok`.

A release cut by the workflow has an attestation for `dist/cli.cjs`, so anyone can check that the file in a release was built by this repository's workflow:

```bash
gh attestation verify dist/cli.cjs --repo Open-Scholar-Nexus/oaktree-sapling
gh release verify v1.0.0 --repo Open-Scholar-Nexus/oaktree-sapling  # the immutable release itself
```

## Testing a change locally

Build it from your working tree with `npm run bundle` and run `dist/cli.cjs`. Outside a release the bundle reports package.json's version with `-unreleased+<commit>` added (`0.2.0-unreleased+c174a72`), which matches no pin. So `oak bootstrap` needs `--engine-version` to know what to pin, and `oak build`, `validate` and `start` run the version the paper pins. To run your bundle in their place, set `OAK_USE_RUNNING=1`.

## Testing a change in CI

Some behaviour shows only on a GitHub runner ([which, and why](https://scholar.nexus/oaktree-sapling/design/testing#design-testing-conformance)). To test it, make a pre-release named `vX.Y.Z-dev.N` and pin it in a paper repository with `oak upgrade --to vX.Y.Z-dev.N`, which writes the version and its commit into `pins.yml`. The release script, `conformance.yml` and a paper's CI accept no suffix other than `-dev.N`.

```bash
# builds oak and typst, tests them, commits both to a new tagged commit, pushes the tag,
# creates the draft release and starts conformance on it
scripts/cut-engine-release.sh v0.3.0-dev.16   # needs node, npm and an authenticated gh
# or from Actions: cut-engine-release > Run workflow, with version v0.3.0-dev.16 (ref defaults to the branch it runs from)
```

## Before releasing

Run `npm test` and `npm run build:fixture`. The release script runs both again with the typst in `typst.version`, while locally the PDF test uses the `typst` on `PATH` and skips itself when there is none, so only the release script catches a problem with the pinned typst version.

The script stops before pushing anything if the version is malformed, the tag already exists locally or on `origin`, tracked files have uncommitted changes, or the typst archive does not match `typst.sha256`.

Cut stable releases from the workflow: only a cut there gets the attestation for `dist/cli.cjs`.

## Conformance

`conformance.yml` tests a release on the test paper repository named by the `CONFORMANCE_TEST_REPO` variable, with `oak conformance` ([what it checks](https://scholar.nexus/oaktree-sapling/design/testing#design-testing-conformance)). It attaches the result to the draft release as `conformance.json`, then publishes the release if that result says `ok`, without making an older version `latest`. The publish step reads the attached result, not the run's, so re-running a run whose publish step failed publishes the release.

The release script starts it after every cut: from `main`, or from `staging` for a cut from `staging`. Start it by hand from Actions with a tag, or with no tag to only reset the test repository. A run on a release the test repository already pins ends green with a `NOT RUN` warning and attaches nothing. A run on a published release attaches nothing either: the release keeps the result it was published with.

It reads two secrets from the `conformance` environment: `CONFORMANCE_PAT`, a fine-grained token for the test repository, and `CONFORMANCE_FORK_PAT`, for the account that owns the fork named by the `CONFORMANCE_FORK_REPO` variable. The fork preview is one of the paths a release must pass, so a run without the fork fails. The environment admits only `main` and `staging`, with no required reviewer. The test repository keeps its own Cloudflare and Zenodo (sandbox only) secrets.

To test a change to conformance before merging it, push its branch to `staging` and cut a dev release from `staging`; the release script then starts conformance on `staging`.

```bash
git push -f origin my-branch:staging
gh workflow run cut-engine-release.yml --ref staging -f version=v0.3.0-dev.16
```

Runs share one concurrency group, which holds at most one waiting run, so cutting two releases quickly can cancel the first one's conformance run. Start it again by hand with that tag.

### When conformance fails

Conformance moves the test paper onto the release by merging an `oak upgrade` pull request, then tests the paper's CI. A failure in oak means a fix and a new version. A failure outside oak, such as GitHub, Cloudflare or Zenodo timing out, is recovered on the same tag:

- If the run failed before it merged the upgrade pull request, run conformance again with the same tag.
- If it failed after, the test paper already pins the release, so a second run would end `NOT RUN`. On the test repository, click **Revert** on the upgrade pull request and merge the revert. Then run conformance again with the same tag.

```bash
gh workflow run conformance.yml --ref main -f tag=v1.0.0
```

A release that never passes stays a draft. Delete it with `gh release delete vX.Y.Z --cleanup-tag --yes` when it is no longer needed.

As a last resort, a maintainer can publish a draft by hand with `gh release edit vX.Y.Z --draft=false`. Neither `npm-publish` nor `oak upgrade` with no version will use it until its `conformance.json` says `ok`.

## The npm package

The package is a second way to get oak; papers run oak from a checkout of the tag. `npm-publish.yml` publishes a published stable release whose `conformance.json` says `ok`, and refuses anything else. Run it on the release's tag, which the `npm` environment admits: `gh workflow run npm-publish.yml --ref v1.0.0`, or Actions > npm-publish > Run workflow, with "Use workflow from" set to the tag.

It publishes to the `latest` dist-tag, with npm trusted publishing and provenance. Dev releases stay on GitHub. The package version is the tag without the `v`. It packs the checkout of the tag with `--ignore-scripts`, so the package contains the `dist/cli.cjs` committed at the tag, the file the release's attestation covers.

The `files` list in `package.json` sets what ships: `dist/cli.cjs`, `templates/` (with `!templates/*/README.md` leaving out each template's README), `ci/`, `plugins/`, `paper-base.yml` and `typst.version`.

## Pruning dev releases

Use a new `-dev.N` for each test and never move a tag. Do not deposit a real paper against a dev release, because its tag will be deleted. A deleted release's name is never used again: an immutable release's tag name stays taken. To delete all but the newest five dev pre-releases with their tags, drafts included:

```bash
gh release list --limit 100 --json tagName,isPrerelease \
  --jq '.[] | select(.isPrerelease and (.tagName | test("-dev\\."))) | .tagName' \
  | tail -n +6 \
  | xargs -r -I{} gh release delete {} --cleanup-tag --yes
```

Stable releases are never pruned.

## Bumping typst

Edit `typst.version`, put the sha256 of `typst-x86_64-unknown-linux-musl.tar.xz` from that typst release in `typst.sha256`, and make a release ([why](https://scholar.nexus/oaktree-sapling/design/releases#r66)). GitHub lists the digest beside each release file:

```bash
gh api repos/typst/typst/releases/tags/v0.14.2 \
  --jq '.assets[] | select(.name == "typst-x86_64-unknown-linux-musl.tar.xz") | .digest'
```

## Repository settings

Releasing relies on these settings of this repository, which no file records:

- Immutable releases are on (Settings > General > Releases).
- A tag ruleset on `refs/tags/v*` blocks moving a tag. Deleting one stays allowed, for pruning and for the release script's cleanup after a failed cut.
- The `conformance` environment admits `main` and `staging`; the `npm` environment admits `v*` tags.
