(guide-pins)=
# Keeping versions current

Each paper builds with the oaktree-sapling version it pins, and the journal website with the versions written into it when the journal was bootstrapped.

## A paper's engine version

A paper pins its oaktree-sapling version in `.github/actions/engine/pins.yml`, as `engine_version`, beside `engine_commit`, the commit that version's tag points at. The paper's CI checks out the tag and stops unless it is that commit, so the engine a paper runs cannot change without a change to `pins.yml`, which needs an editor's review. Beside it, `oak` writes `launchers-metadata.yml`, naming the release the workflows come from and the oldest engine they run with; leave it as `oak` wrote it. To move a paper to the newest release, run:

```bash
oak upgrade --repo <owner>/<paper-repo>
```

`oak` prints a plan, then opens a pull request that sets the version and its commit and replaces the workflows under `.github/` and `CODEOWNERS` with the release's own, keeping any code owner added to `CODEOWNERS`. A hand edit to them shows in that pull request's diff. It goes through the Journal checks and review like any other pull request, and merging it is all there is to do. Running `oak upgrade` again for the same release updates that pull request.

`--to <tag>` picks a release other than the newest, named `vX.Y.Z` or `vX.Y.Z-dev.N`. Without it, `oak` takes the newest release that passed oaktree-sapling's own tests on GitHub, a version newer than that is left as it is, and a version that is not a release tag, such as a branch, moves to the newest release. `--files-only` replaces the files and leaves the version and its commit. When the release's workflows need a newer engine than the version that pull request would set, `oak` stops before changing anything and names the oldest version they run with.

(pins-local)=
`oak start`, `oak build`, `oak validate` and the `oak release` subcommands run the version `pins.yml` pins, as the paper's CI does. They refuse any version that is not a release tag, and a download that is not the pinned commit.

When the `oak` you installed is another version, it downloads the named version and runs that[^cached]. The `oak release` subcommands also download it when the installed `oak` is the same version but not a git checkout, such as an npm install, because the deposit archives the engine with `git archive`, which needs a checkout.

[^cached]: The download is cached, so it happens once per version, and `oak` says in its output which version runs.

If `.github/actions/engine/pins.yml` names an engine repository other than oaktree-sapling's own, `oak` asks before downloading from it[^other-repo].

[^other-repo]: It asks even with `--yes`, and refuses without a terminal, so someone has to type yes: the download runs that repository's code on your computer.

(site-pins)=
## The journal website's versions

These versions in the journal repository are written at bootstrap and change only by hand:

`project.plugins` in `myst.yml`
: The `paper-cards` plugin, as a URL holding the commit an oaktree-sapling release tag points at: `https://raw.githubusercontent.com/<engine-repo>/<commit>/plugins/gallery.mjs`. To update it, put in the commit of a newer release, which `git ls-remote https://github.com/<engine-repo> 'refs/tags/<tag>^{}'` prints.

`site.template` in `myst.yml`
: The website theme, as the URL of a release zip. A release of oaktree-sapling builds papers with the theme named by `THEME_VERSION` in [`src/assets.ts`](src:src/assets.ts); use the same, so the journal website matches its papers.

`mystmd` in `package.json`
: The range of MyST versions the website builds with. Each build installs the newest version in the range. When a `package-lock.json` is committed, each build installs the version it names.

Push the change, and the **Journal site** workflow builds with the new versions. If that build fails, the website keeps serving the last version deployed; revert the change to build again.
