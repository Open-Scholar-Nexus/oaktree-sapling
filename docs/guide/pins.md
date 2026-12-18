(guide-pins)=
# Keeping versions current

Each paper runs one fixed release of oaktree-sapling with one fixed version of the journal's settings, and the journal website builds with fixed versions of its theme, its plugin and MyST. They change only when an editor updates them. This guide shows how, for when a new oaktree-sapling release comes out or a paper needs a fix from one.

## Upgrade a paper

A paper names its release in `.github/actions/engine/pins.yml`, with `engine_version`, such as `v1.0.0`, and `engine_commit`, the commit that the tag points at[^both]. Beside them, `journal_commit` names the version of the journal repository that the paper reads: its editions, branding, `journal.yml` and check files as they were at that commit. Changes to `pins.yml` need an editor's review, so a paper moves to another release or to newer journal settings only when an editor approves it[^metadata]. To move a paper to the newest release and the newest journal settings, run:

```bash
oak upgrade --repo <owner>/<paper-repo>
```

`oak` prints a plan, then opens a pull request that sets the version and its commit, sets `journal_commit` to the newest commit of the journal repository[^unpinned], and replaces the workflows under `.github/` and `CODEOWNERS` with the ones from the new release, keeping any code owners you added to `CODEOWNERS`. Any edit made to those files by hand shows in the diff. It goes through the Journal checks and review like any other pull request, and merging it is all there is to do. Running `oak upgrade` again for the same release updates that pull request.

[^both]: CI refuses a checkout that is not `engine_commit` ([why](#design-paper-ci-engine-commit)).
[^metadata]: Beside it, `oak` writes `launchers-metadata.yml`, which you leave as it is ([what it holds](#design-paper-ci-min-engine)).
[^unpinned]: A paper whose `pins.yml` has no `journal_commit` reads the newest commit of the journal repository on every run, until `oak upgrade` adds it.

By default `oak` picks the newest stable release that passed oaktree-sapling's own tests on GitHub. To pick another, such as a dev release to test it, add `--to vX.Y.Z`. The other options are in [`oak upgrade`](#upgrade).

(pins-local)=
`oak start`, `oak build`, `oak validate` and the `oak release` subcommands run the version named in `pins.yml`, and read the journal at `journal_commit`, as CI does. They refuse a version that is not a release tag, and stop when the downloaded copy is not at `engine_commit`.

When the `oak` installed on your computer is a different version, it downloads the version named in `pins.yml` and runs that[^cached]. The `oak release` subcommands also download it when the installed `oak` is the same version but not a git checkout, such as an npm install, because the deposit archives the engine with `git archive`, which needs a checkout.

[^cached]: The download is cached, so it happens once per version, and `oak` says in its output which version runs.

If `engine_repo` in `pins.yml` names a repository other than oaktree-sapling's, `oak` asks before downloading from it[^other-repo].

[^other-repo]: It asks even with `--yes`, and refuses without a terminal, so someone has to type yes: the download runs that repository's code on your computer.

(upgrade-all)=
## Upgrade every paper

A change pushed to the journal repository reaches a paper when its upgrade pull request is merged. To open that pull request on every paper listed in the journal's [`registry/papers.yml`](#file-registry), run:

```bash
oak upgrade --all --journal <owner>/<journal-repo>
```

`oak` prints the plan for each paper and asks before opening its pull request; `--yes` answers yes for every paper. It lists each paper it skips, with the reason: a repository archived on GitHub, or a paper in a folder of the journal repository, which you upgrade with `oak upgrade --repo <owner>/<journal-repo>`. Every pull request pins the same journal commit.

(version-numbers)=
## Versions

A release, as `major.minor.patch`:

Patch, such as `v1.0.1`
: Fixes only. Merge the `oak upgrade` pull request.

Minor, such as `v1.1.0`
: New features and fixes. Journal and paper files keep working as they are, so merging the `oak upgrade` pull request is all there is to do, and new features are off until a journal turns them on. Papers may look different, and the release notes say how.

Major, such as `v2.0.0`
: Something has to change by hand in a journal or paper repository, such as a renamed setting, a removed `oak` option, or a pull request to follow the upgrade. The release notes say what.

Dev releases, such as `v1.1.0-dev.3`, are for testing and give no guarantees.

(site-pins)=
## The journal website's versions

These versions in the journal repository are written at bootstrap and change only by hand:

`project.plugins` in `myst.yml`
: The `paper-cards` plugin, as a URL that contains the commit of an oaktree-sapling release: `https://raw.githubusercontent.com/<engine-repo>/<commit>/plugins/gallery.mjs`. To update it, put in the commit of a newer release[^tag-commit].

[^tag-commit]: `git ls-remote https://github.com/<engine-repo> 'refs/tags/<tag>^{}'` prints the commit that the tag points at.

`site.template` in `myst.yml`
: The website theme, as the URL of a release zip. A release of oaktree-sapling builds papers with the theme named by `THEME_VERSION` in [`src/assets.ts`](src:src/assets.ts); use the same, so the journal website matches its papers.

`mystmd` in `package.json`
: The range of MyST versions the website builds with. Each build installs the newest version in the range. When a `package-lock.json` is committed, each build installs the version it names.

Push the change, and the **Journal site** workflow builds with the new versions. If that build fails, the website keeps serving the last version deployed; revert the change to build again.
