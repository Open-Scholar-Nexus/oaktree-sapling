(design-releases)=

# How oaktree-sapling is released

oaktree-sapling is released in two places:

- GitHub releases, which papers run. These releases are tags on commits that carry built oaktree-sapling. A paper pins a specific release in `pins.yml` ([how](#guide-pins)), and its CI runs oak from a checkout of it.
- The [npm package](#design-releases-npm), a convenience release.

[Conformance](#design-testing-conformance) publishes each GitHub release that passes, and a published GitHub release is *immutable*[^immutable].

[^immutable]: [The engine repository](https://github.com/Open-Scholar-Nexus/oaktree-sapling) has GitHub's immutable releases on. A published GitHub release can still be deleted, and its version can never be used again.

The release flow is as follows (commands in [`RELEASING.md`](src:RELEASING.md)):

1. A maintainer runs the [cut-engine-release workflow](src:.github/workflows/cut-engine-release.yml) with a version. The workflow runs the [release script](src:scripts/cut-engine-release.sh), which builds oak, fetches typst and runs the tests. The script commits `dist/cli.cjs`, its `dist/THIRD-PARTY-LICENSES.txt` and `bin/typst` on a new commit whose parent is the commit it runs on, and [tags that commit](<src:scripts/cut-engine-release.sh@"git tag -a">) ([why](#r57)). The workflow then [attests](src:.github/workflows/cut-engine-release.yml@"actions/attest") `dist/cli.cjs`, so anyone can check the file came from this workflow.
2. The script [creates the GitHub release as a draft](<src:scripts/cut-engine-release.sh@"gh release create">) and [runs the conformance workflow](<src:scripts/cut-engine-release.sh@"gh workflow run conformance.yml">) on it.
3. The [conformance workflow](src:.github/workflows/conformance.yml) moves the test paper onto the GitHub release and runs the paper's CI on GitHub ([what it checks](#design-testing-conformance)). It [attaches the result](<src:.github/workflows/conformance.yml@"Attach the result">) to the draft as `conformance.json`, and [publishes the GitHub release](<src:.github/workflows/conformance.yml@"Publish the release if it passed">) when that result says `ok`. A GitHub release that fails stays a draft ([below](#r114)).
4. To include a stable version in npm, a maintainer runs [`npm-publish`](src:.github/workflows/npm-publish.yml) on the tag[^automatic-npm]. It [checks the GitHub release](<src:.github/workflows/npm-publish.yml@"Check the release">) and publishes the build committed at the tag ([below](#design-releases-npm)).

A release that fails for a reason outside oak, such as a service timing out, can be tested again with the same tag. A GitHub release that fails because of oak never gets published: the fix goes out as a new version.

[^automatic-npm]: This manual step may become automatic in the future.

(r57)=

## Why commit the build with a tag

Committing the build at the tag means: starting oak in a paper's CI takes one git checkout and no install; local runs and CI read the same committed file; the Zenodo deposit's `engine.zip`, a `git archive` of that checkout, carries typst, so a deposit contains everything needed to reproduce it (see [below](#r66)). Papers can only run releases[^constraint], and pin the commit that a release's tag points to ([why](#design-paper-ci-engine-commit)).

[`ci/run.sh`](src:ci/run.sh) runs `node "$engine/dist/cli.cjs"`, so the build has to be in the checkout before a paper can run it. The release script commits it, with its `dist/THIRD-PARTY-LICENSES.txt` and `bin/typst`, on a commit that only the tag points at. They are gitignored, so no branch carries them.

[^constraint]: So every paper build runs code that passed the release script's tests, under a version name that always means the same build.

We also considered:

- Publishing to npm and installing it in CI. An npm version cannot be deleted after 72 hours, so every dev release made to test CI would stay published, and we can't bundle typst or git-archive `engine.zip` from a package (see [](#design-releases-npm)).
- Committing the build to `main` on every commit puts a build artifact in the history.
- Having CI commit the build back forces a `git pull` after every push.
- Release assets downloaded after checkout are a second download on every run, and they are outside the git tree, so `git archive` would leave them out of `engine.zip`.
- Git LFS adds a dependency to every consumer.
- Building in CI adds useless work to every CI run.

(r66)=

## What is committed with the build

A deposited PDF is rendered with oak from `engine.zip` ([below](#design-releases-deposit)), so everything oak needs for it has to be in git at the tag. The PDF template already is, under `templates/typst`. Typst is a binary from its own GitHub releases, so the release script commits it as `bin/typst`[^fetch]. The web theme is downloaded at build time.

`bin/typst` is built for linux x86_64 (musl) only, which is what CI uses (`ubuntu-latest`). So a deposited PDF renders again with nothing fetched only on that platform. On macOS or arm64 the PDF export uses the system typst[^exec].

[^fetch]: The [fetch script](src:scripts/fetch-typst.sh) installs the typst in `typst.version`, checked against `typst.sha256`. The release script and the test workflow both run it, so the tests render with the typst that ships.

[^exec]: A Linux binary keeps its executable bit on macOS, so `ci/run.sh` runs `bin/typst --version` before putting it on `PATH` (just checking `-x` is not enough).

(design-releases-deposit)=

## What a deposit contains

A deposit contains the PDF and what it was rendered from. To render the PDF again with nothing fetched from GitHub, unzip `engine.zip`, `journal.zip` and `source.zip` into three folders, and from the paper's folder run:

```sh
node <engine>/dist/cli.cjs build --journal <journal> --exports-only
```

When the deposit has a `template.zip`, unzip it too and add `--typst-template <template>`. [`--exports-only`](#build) builds the PDF without the website, whose theme is downloaded. For a paper that is its own journal[^own-journal], leave out `--journal`: oak finds `journal.yml` beside the paper.

| file | holds |
|---|---|
| `<id>.pdf` | the PDF, named after the paper's `project.id` |
| `source.zip` | the paper repository at the tagged commit |
| `myst.yml` | the paper's own config |
| `myst.oak.yml` | the config the build assembled, kept as a record: its paths are the build machine's |
| `engine.zip` | oak at the version the paper pins, with typst and oak's PDF template |
| `journal.zip` | the journal repository at the commit the build used |
| `template.zip` | the PDF template, when it is the journal's or the author's |
| `publication-provenance.json` | the PDF's file name (`pdf`), the paper's and the journal's repository and commit, the paper's website, the DOIs, and where, when and with which typst the PDF was built |

The PDF's name comes from the paper, so a tool reading a deposit takes it from the `pdf` field of `publication-provenance.json`. The website's PDF download saves under the same name, so a reader who downloads several papers keeps them apart. A paper id may use only letters, digits, `.`, `_` and `-`, starting with a letter or digit, whatever the journal's `id_pattern`: `oak validate` reports any other id as an error, `oak build` reports it as a warning, and `oak release` refuses it. A website built with such an id offers the PDF under MyST's default file name.

(r28)=
The files in the paper's `deposit/` folder are added beside the files in the table, and these names are reserved (checked by both `oak validate` and `oak release`). `oak release` replaces all draft content.

`journal.zip` contains the journal commit the build used, recorded in `myst.oak.yml` under `project.options.oaktree-sapling.journal`. The deposit runs in a job of its own and fetches that commit, so the archive matches the PDF even when the journal has changed since the build, as when a failed deposit job is re-run, or an editor deposits [from the terminal](#from-terminal), days later. The record's Zenodo metadata follows the journal's `zenodo:` settings as they are when the deposit runs. A build from journal files that are not a commit of their own repository, such as local changes, cannot be deposited.

When `journal.yml` sets `zenodo.community`, `oak release` asks Zenodo to have that community review a paper's first-version draft (`/api/records/<id>/draft/review`), so the editor's **Submit for review** on Zenodo sends the draft to the community[^legacy-communities]. A later version's draft gets no review: it stays in the communities the record is already in. `--publish-without-review` publishes with no review, so a first version published this way is in no community until an editor submits it on Zenodo.

A paper repository that is its own journal (`journal_repo: "."` in `pins.yml`)[^own-journal] gets no `journal.zip`; the provenance names the paper's repository and commit as the journal's. A paper built with `--no-journal` has no journal to archive.

[^own-journal]: Planned, in development.
[^legacy-communities]: oak leaves the `communities` field of the legacy Zenodo API unset.

(r114)=

## Drafts, conformance and `latest`

Conformance attaches its result while the release is still a draft, because a published release is immutable.

Conformance publishes with `make_latest` set to `legacy`, so GitHub marks a release `latest` only when it is the highest version: publishing v1.4.1 after v1.5.0 leaves v1.5.0 as `latest`.

The publish step decides from the `conformance.json` attached to the GitHub release, not from its own run. So when the tests passed but publishing failed, as on a GitHub API error, running it again publishes the GitHub release: the test paper already pins the GitHub release, so the tests end `NOT RUN` and attach nothing, and the publish step reads the `ok` attached the first time. If publishing fails again, the GitHub release stays a draft until the next re-run.

A run on a published GitHub release attaches nothing. The run's own log still shows the later result.

`npm-publish` and `oak upgrade` with no version never pick a draft published by mistake: each refuses a GitHub release whose `conformance.json` does not say `ok` ([code](src:src/gh.ts@latestEngineRelease)). The check catches mistakes only. Anyone with write access can also upload a `conformance.json` that says `ok`.

## Dev releases

Each dev release gets a new number. Old dev releases may be deleted (GitHub allows deleting an immutable GitHub release and then its tag, and never lets the name be used again). No paper should be deposited using a dev release. A paper deposited with one keeps its `engine.zip` on Zenodo after the dev release is deleted.

(design-releases-npm)=

## The npm package

The npm package is a second way to get oak, and papers do not use it: their CI runs oak from a checkout, as above.

`npm-publish.yml` adds a published stable release to npm with trusted publishing, once its `conformance.json` says `ok`, and sets the package version to the tag. It runs on the tag, so the package's provenance names the tag. It refuses a dev tag.

The package contains the `dist/cli.cjs` committed at the tag. A paper's CI, a local hand-off and an npm install then run the same file. `repository` in `package.json` has to name the repository whose Actions run publishes, because provenance checks it. The workflow sets it to the repository it runs in.

The package has no `bin/typst`, so a build run from it uses the typst installed on the system. An npm install is also not a git repository, and the `oak release` subcommands make `engine.zip` with `git archive`, so they run from a clone of the pinned tag ([how](#design-paper-ci-local-ref)).
