(guide-pins)=
# Keeping versions current

Each paper runs one fixed release of oaktree-sapling, and the journal website builds with fixed versions of its theme, its plugin and MyST. They change only when an editor updates them. This guide shows how, for when a new oaktree-sapling release comes out or a paper needs a fix from one.

## Upgrade a paper

A paper names its release in `.github/actions/engine/pins.yml`, in two fields: `engine_version`, such as `v1.0.0`, and `engine_commit`, the commit that the tag points at[^both]. Changes to `pins.yml` need an editor's review, so a paper moves to another release only when an editor approves it. To move a paper to the newest release, run:

```bash
oak upgrade --repo <owner>/<paper-repo>
```

`oak` prints a plan, then opens a pull request that sets the version and its commit and replaces the workflows under `.github/` and `CODEOWNERS` with the ones from the new release, keeping any code owners you added to `CODEOWNERS`. Any edit made to those files by hand shows in the diff. It goes through the Journal checks and review like any other pull request, and merging it is all there is to do. Running `oak upgrade` again for the same release updates that pull request.

[^both]: A tag can be moved to another commit, so the version alone does not fix which code runs. The commit does, and the version is the name that people and `oak` read. CI checks out the tag and stops when it does not point at `engine_commit` ([why both](#design-paper-ci-engine-commit)).

By default `oak` picks the newest stable release that passed oaktree-sapling's own tests on GitHub. To pick another, such as a dev release to test it, add `--to vX.Y.Z`. The other options are in [`oak upgrade`](#upgrade).

(pins-local)=
`oak start`, `oak build`, `oak validate` and the `oak release` subcommands run the version named in `pins.yml`, as CI does. They refuse a version that is not a release tag, and stop when the downloaded copy is not at `engine_commit`.

When the `oak` installed on your computer is a different version, it downloads the version named in `pins.yml` and runs that[^cached]. The `oak release` subcommands also download it when the installed `oak` is the same version but not a git checkout, such as an npm install, because the deposit archives the engine with `git archive`, which needs a checkout.

[^cached]: The download is cached, so it happens once per version, and `oak` says in its output which version runs.

If `engine_repo` in `pins.yml` names a repository other than oaktree-sapling's, `oak` asks before downloading from it[^other-repo].

[^other-repo]: It asks even with `--yes`, and refuses without a terminal, so someone has to type yes: the download runs that repository's code on your computer.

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
