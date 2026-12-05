(design-releases)=

# How oaktree-sapling is released

A release of oaktree-sapling is a tag on a commit that carries oak's build. A paper's CI runs oak from a checkout of the tag it pins, and installs nothing. Every published release:

- passed [conformance](#design-testing-conformance), a run of a real paper repository's CI on GitHub with that release;
- never changes: its tag stays on the same commit and its files stay as they are[^immutable];
- when it is a stable version, can be added to npm, with the same build.

[^immutable]: [The engine repository](https://github.com/Open-Scholar-Nexus/oaktree-sapling) has GitHub's immutable releases on. A published release can still be deleted, and its version can never be used again.

A release gets there in these steps. The commands are in [`RELEASING.md`](src:RELEASING.md).

1. A maintainer runs the [cut-engine-release workflow](src:.github/workflows/cut-engine-release.yml) with a version. It runs the [release script](src:scripts/cut-engine-release.sh), which builds oak, fetches typst and runs the tests. The script commits `dist/cli.cjs` and `bin/typst` on a new commit whose parent is the commit it runs on, so no branch carries the build, and [tags that commit](<src:scripts/cut-engine-release.sh@"git tag -a">) ([why](#r57)). The workflow then [attests](src:.github/workflows/cut-engine-release.yml@"actions/attest") `dist/cli.cjs`, so anyone can check the file came from this workflow.
2. The script [creates the GitHub release as a draft](<src:scripts/cut-engine-release.sh@"gh release create">) and [runs the conformance workflow](<src:scripts/cut-engine-release.sh@"gh workflow run conformance.yml">) on it. `oak upgrade` with no version moves papers onto published releases only, so a paper reaches a draft only by pinning its tag by hand, as when testing it.
3. The [conformance workflow](src:.github/workflows/conformance.yml) moves the test paper onto the release and runs the paper's CI on GitHub ([what it checks](#design-testing-conformance)). It [attaches the result](<src:.github/workflows/conformance.yml@"Attach the result">) to the draft as `conformance.json`, and [publishes the release](<src:.github/workflows/conformance.yml@"Publish the release if it passed">) when that result says `ok`. Anything else leaves it a draft ([below](#r114)).
4. For a stable version, a maintainer runs [`npm-publish`](src:.github/workflows/npm-publish.yml) on the tag. It [checks the release](<src:.github/workflows/npm-publish.yml@"Check the release">) and publishes the build committed at the tag ([below](#design-releases-npm)).

A release that fails for a reason outside oak, such as a service timing out, is tested again under the same tag. A release that fails because of oak never gets published: the fix goes out as a new version.

(r57)=

## Why commit the build with a tag

[`ci/run.sh`](src:ci/run.sh) runs `node "$engine/dist/cli.cjs"`, so the build has to be in the checkout before a paper can run it. The release script commits it, with `bin/typst`, on a commit that only the tag points at. Both files are gitignored, so no branch carries them. A paper that pins a branch stops at the engine action's [`pin` step](#design-paper-ci-engine-ref), with an error telling it to pin a release tag, and `ci/run.sh` refuses a checkout without `dist/cli.cjs`. A paper also pins the commit its tag points at, and the action refuses any other ([why](#design-paper-ci-engine-commit)).

Committing the build at the tag gives three things. Starting oak in a paper's CI takes one git checkout and no install. Local runs and CI read the same committed file, so they match by git object rather than by esbuild being reproducible. And the Zenodo deposit's `engine.zip`, a `git archive` of that checkout, carries typst, so a deposited PDF can be rendered again with nothing fetched.

The cost is that a branch cannot run in CI: every ref a paper can run is one a release made[^constraint].

[^constraint]: So every paper build runs code that passed the release script's tests, under a version name that always means the same build.

These were considered and rejected:

- Publishing to npm and installing it in CI. An npm version cannot be deleted after 72 hours, so every dev release made to test CI would stay published, and neither typst nor `engine.zip` works from a package (see [](#design-releases-npm)).
- Committing the build to `main` on every commit puts a build artifact in the history people read.
- Having CI commit the build back forces a `git pull` after every push.
- Force-pushed `*-built` refs are standing machinery for a rare need.
- Release assets downloaded after checkout are a second download on every run, and they are outside the git tree, so `git archive` leaves them out of `engine.zip`.
- Git LFS adds a dependency to every consumer.

(r66)=

## What is committed with the build

A deposited PDF is rendered again with oak from `engine.zip` ([below](#design-releases-deposit)), so everything oak needs for it has to be in git at the tag. The PDF template already is, under `templates/typst`. Typst is a binary from its own GitHub releases, so the release script commits it as `bin/typst`[^fetch]. A new typst reaches a paper through the same version pin as any other change to oak. The web theme is downloaded at build time, because a deposit carries the PDF and not the website.

`bin/typst` is built for linux x86_64 (musl) only, which is what CI uses: every workflow in this repository and in the paper templates runs on `ubuntu-latest`. So a deposited PDF renders again with nothing fetched on that platform only. On macOS or arm64 the PDF export uses the system typst[^exec].

[^fetch]: The [fetch script](src:scripts/fetch-typst.sh) installs the typst in `typst.version`, checked against `typst.sha256`. The release script and the test workflow both run it, so the tests render with the typst that ships.

[^exec]: A Linux binary keeps its executable bit on macOS, so `ci/run.sh` runs `bin/typst --version` before putting it on `PATH`. Checking `-x` alone would put a binary that fails with `Exec format error` ahead of a working one.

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

The PDF's name comes from the paper, so a tool reading a deposit takes it from the `pdf` field of `publication-provenance.json`. The website's PDF download saves under the same name, so a reader who downloads several papers keeps them apart. A paper id may use only letters, digits, `.`, `_` and `-`, starting with a letter or digit, whatever the journal's `id_pattern`: `oak validate` reports any other id, and `oak build` and `oak release` refuse it.

(r28)=
The files in the paper's `deposit/` folder are added beside the files in the table, and these names are reserved: `oak validate` reports a `deposit/` file that takes one, and `oak release` refuses it before writing to Zenodo. Before the upload, `oak release` removes every file the draft has, so the deposit is exactly these files.

`journal.zip` holds the journal commit the build used, which the build records in `myst.oak.yml` under `project.options.oaktree-sapling.journal`. The deposit runs in a job of its own and fetches that commit, so the archive matches the PDF even when the journal has changed since the build, as when a failed deposit job is re-run, or an editor deposits [from the terminal](#from-terminal), days later. The record's Zenodo metadata follows the journal's `zenodo:` settings as they are when the deposit runs. A build from journal files that are not a commit of their own repository, such as local changes, cannot be deposited.

When `journal.yml` sets `zenodo.community`, `oak release` asks Zenodo to have that community review a paper's first-version draft (`/api/records/<id>/draft/review`), so the editor's **Submit for review** on Zenodo sends the draft to the community.[^legacy-communities] A later version's draft gets no review, since Zenodo refuses one; it stays in the communities the record is already in. A published record joins a community when an editor submits it on Zenodo. `--publish-without-review` publishes with no review, so a first version published this way is in no community until an editor submits it on Zenodo.

A paper repository that is its own journal (`journal_repo: "."` in `pins.yml`)[^own-journal] gets no `journal.zip`, because its journal files are in `source.zip` at the same commit; the provenance names the paper's repository and commit as the journal's. A paper built with `--no-journal` has no journal to archive.

[^own-journal]: Planned, in development.
[^legacy-communities]: oak leaves the `communities` field of the legacy Zenodo API unset.

(r114)=

## Drafts, conformance and `latest`

Conformance attaches its result while the release is still a draft, because a published immutable release refuses new files.

Conformance publishes with `make_latest` set to `legacy`, so GitHub marks a release `latest` only when it is the highest version: publishing v1.4.1 after v1.5.0 leaves v1.5.0 as `latest`.

The publish step decides from the `conformance.json` attached to the release, not from its own run. So when the tests passed but publishing failed, as on a GitHub API error, re-running the run finishes the job: the test paper already pins the release, so the tests end `NOT RUN` and attach nothing, and the publish step reads the `ok` attached the first time. If publishing fails again, the release stays a draft until the next re-run.

A run on a published release attaches nothing. An immutable release refuses new files, and the result a release was published with stays its record. The run's own log still shows the later result.

Anyone with write access can also publish a draft by hand, so `npm-publish` and `oak upgrade` with no version check for themselves: each refuses a release whose `conformance.json` does not say `ok` ([code](src:src/gh.ts@latestEngineRelease)). On an immutable release, that file cannot change after publishing. `oak bootstrap` pins the running `oak`'s version, and names the npm package's `latest` in its plan when that is newer.

## Dev releases

The release script refuses a tag that already exists, pre-releases included, because a paper pinned to a moved tag would run a different build under the same name. So each dev release gets a new number, and old ones are deleted in batches, tag included. GitHub allows deleting an immutable release and then its tag, and never lets the name be used again, which the new numbers already assume. A paper deposited against one keeps its `engine.zip` on Zenodo, but the version it names no longer exists.

(design-releases-npm)=

## The npm package

The npm package is a second way to get oak, and papers do not use it: their CI runs oak from a checkout, as above.

`npm-publish.yml` adds a published stable release to npm with trusted publishing, once its `conformance.json` says `ok`, and sets the package version to the tag. It runs on the tag, so the package's provenance names the tag. It refuses a dev tag: npm versions stay published for good once the 72 hour unpublish window closes, and a dev tag is deleted when pruned.

The package contains the `dist/cli.cjs` committed at the tag: the workflow packs the tag's checkout with `--ignore-scripts`, which skips `prepack`. A paper's CI, a local hand-off and an npm install then run the same file, the one the release's attestation covers.

`repository` in `package.json` has to name the repository whose Actions run publishes, because provenance checks it. The workflow sets it to the repository it runs in.

`files` in `package.json` is an allowlist. It carries what the CLI reads at runtime, plus all of `ci/` and `plugins/`: papers run `ci/` from the checkout and the journal website loads `plugins/` from a raw URL pinned to a commit, but they are small, and shipping them keeps the tarball a subset of the checkout. Outside a release, `prepack` runs the typecheck and the bundle: `dist/` is gitignored, and `npm pack` leaves out a missing file without an error, so a local `npm pack` needs a hook that builds it, and `prepublishOnly` does not run on `npm pack`.

`oak bootstrap` and `upgrade` run from the package. `validate`, `build` and `start` run the version the paper pins, from a clone of its tag when the package is another version ([](#design-paper-ci-local-ref)), and so does `bootstrap --engine-version` naming another version. `oak release` and its subcommands, such as `oak release deposit`, always run from a clone of the pinned tag, and the workflow commands from a checkout of it, which carries two things the tarball leaves out:

- `bin/typst`, built for linux x86_64 only. A build run from the package exports the PDF with the typst on the system, and one handed to a clone uses the clone's when it runs.
- The git history the `oak release` subcommands need: they make `engine.zip` with `git archive` over the engine directory, and `node_modules/oaktree-sapling` is not a git repository.
