# Releasing oaktree-sapling

The commands for releasing the engine. How a release is published, and why, is in [How oaktree-sapling is released](https://scholar.nexus/oaktree-sapling/design/releases). Publishing a paper version is `oak release` ([guide](https://scholar.nexus/oaktree-sapling/guide/publish)).

## Cut a release

The cut-engine-release workflow creates the GitHub release as a draft and runs the conformance workflow, which publishes it if it passes. Cut stable releases from the workflow: only a run on GitHub can attest `dist/cli.cjs`, since an attestation is signed with the workflow's GitHub identity.

```bash
gh workflow run cut-engine-release.yml -f version=v1.0.0
```

A version is `vX.Y.Z` or `vX.Y.Z-dev.N`, and is never cut twice. To check a release's `dist/cli.cjs` and its GitHub release:

```bash
gh attestation verify dist/cli.cjs --repo Open-Scholar-Nexus/oaktree-sapling
gh release verify v1.0.0 --repo Open-Scholar-Nexus/oaktree-sapling
```

## Test a change on GitHub

Some behaviour shows only on a GitHub runner ([which](https://scholar.nexus/oaktree-sapling/design/testing#design-testing-conformance)). Cut a dev release from your branch and use it in a paper repository ([how](https://scholar.nexus/oaktree-sapling/guide/pins))[^pin].

```bash
gh workflow run cut-engine-release.yml --ref my-branch -f version=v0.3.0-dev.16
scripts/cut-engine-release.sh v0.3.0-dev.16   # or locally, with node, npm and an authenticated gh
```

[^pin]: `oak upgrade --to v0.3.0-dev.16` sets both `engine_version` and `engine_commit` in `pins.yml`. A hand edit has to set both too: the paper's CI refuses a checkout that is not `engine_commit`.

## Test a change to conformance

Conformance runs from `main`, or from `staging` for a release cut from `staging`. So push the change to `staging` and cut a dev release from there:

```bash
git push -f origin my-branch:staging
gh workflow run cut-engine-release.yml --ref staging -f version=v0.3.0-dev.16
```

## When conformance fails

A GitHub release that fails conformance stays a draft. Read the run's log to see why.

- If oak caused it, fix it on `main` and cut a new version.
- If something outside oak caused it, such as GitHub, Cloudflare or Zenodo timing out, test the same tag again. When the run had already merged the upgrade pull request on the test repository, revert that pull request first (**Revert** on the pull request, then merge the revert): a run on a release the test paper already pins ends `NOT RUN`.
- If the tests passed and only publishing failed, re-run the run. It publishes from the `conformance.json` already attached to the draft.

```bash
gh workflow run conformance.yml --ref main -f tag=v1.0.0
```

Also start conformance by hand when the release script could not start it (it prints this command), or when a second cut cancelled the first one's waiting run. With no tag, a run only resets the test repository, after a run that crashed midway.

To delete a GitHub release that will not be fixed, with its tag:

```bash
gh release delete v1.0.0 --cleanup-tag --yes
```

As a last resort, publish a draft by hand with `gh release edit v1.0.0 --draft=false`. `npm-publish` and `oak upgrade` with no version still use it only when its `conformance.json` says `ok`.

## Add a release to npm

Once conformance has published a stable release, run `npm-publish` on its tag:

```bash
gh workflow run npm-publish.yml --ref v1.0.0
```

It refuses a draft, a dev release and a GitHub release whose `conformance.json` is not `ok`. `files` in [`package.json`](package.json) sets what the package contains ([why](https://scholar.nexus/oaktree-sapling/design/releases#design-releases-npm)).

## Prune dev releases

Dev releases pile up, one per test. Delete all but the newest five, with their tags, drafts included. A deleted release's version is never cut again, and a paper deposited against one names a version that no longer exists, so deposit real papers against stable releases only. Stable releases are never pruned.

```bash
gh release list --limit 100 --json tagName,isPrerelease \
  --jq '.[] | select(.isPrerelease and (.tagName | test("-dev\\."))) | .tagName' \
  | tail -n +6 \
  | xargs -r -I{} gh release delete {} --cleanup-tag --yes
```

## Bump typst

Set the version in `typst.version` and the sha256 of `typst-x86_64-unknown-linux-musl.tar.xz` from that typst release in `typst.sha256`, then cut a release ([why](https://scholar.nexus/oaktree-sapling/design/releases#r66)). GitHub lists the digest beside each release file:

```bash
gh api repos/typst/typst/releases/tags/v0.14.2 \
  --jq '.assets[] | select(.name == "typst-x86_64-unknown-linux-musl.tar.xz") | .digest'
```

`npm run fetch:typst` installs the new version in `bin/` for `npm test`.

## Repository settings

Releasing relies on these settings, set on GitHub in the repository's Settings:

- Immutable releases are on (Settings > General > Releases)[^immutable].
- A tag ruleset on `refs/tags/v*` blocks moving a tag. Deleting one stays allowed, for pruning and for the release script's cleanup after a failed cut.
- The `conformance` environment admits `main` and `staging`. It holds `CONFORMANCE_PAT`, a fine-grained token for the test repository, and `CONFORMANCE_FORK_PAT`, a token of the account that owns the fork. The variables `CONFORMANCE_TEST_REPO` and `CONFORMANCE_FORK_REPO` name the two repositories. The test repository keeps its own Cloudflare and Zenodo sandbox secrets.
- The `npm` environment admits `v*` tags.

[^immutable]: Once a GitHub release is published, GitHub keeps its tag on the same commit and its files as they are. The GitHub release can still be deleted, and its version can never be used again.
