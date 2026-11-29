(ref-cli)=
# CLI reference

`oak --help` lists every command and its flags. This page says what each command does, with the flags that need more explanation than `--help` gives. A command stops on a flag it does not take, such as a mistyped one.

## Commands you run

(build)=
### build

`oak build` builds the paper's website and PDF into `_build/`. It first writes `myst.oak.yml`, the paper's settings combined with the journal's, and builds from it. It runs the `oak` version the paper names ([which version runs](#pins-local)). In a journal repository it refuses: the [**Journal site**](#file-site-workflow) workflow builds the journal website, and [`oak start`](#start) or MyST's own `myst start` previews it.

`--journal <dir>`, `--no-journal`
: Build with the journal repository at `<dir>`, or without the journal's settings. See [previewing with other settings](../guide/journal-settings.md#previewing-with-other-settings).

`--exports-only`
: Builds the exports, such as the PDF, and not the website, so it does not download the website's theme.

`--no-exports`
: Builds the website and not the exports.

`--typst-template <dir>`
: Renders the PDF with the typst template in `<dir>`, ahead of the author's, the journal's and oak's own. [`oak start`](#start) and [`oak validate`](#validate) take it too, so all three write the same `myst.oak.yml`.

`--port <n>`, `--server-port <n>`
: The ports of MyST's application server and content server, which it runs while it builds the website ([MyST's descriptions](https://github.com/jupyter-book/mystmd/blob/mystmd@1.12.0/packages/myst-cli/src/cli/options.ts#L116-L143)). Without them, MyST picks free ports. Builds started together can pick the same port and one fails, so give each build its own pair, such as `--port 3001 --server-port 4001` for the first and `3002`, `4002` for the second. A port that is taken makes MyST fall back to a free one, so two builds given the same port can still collide.

`--keep-host`
: Keeps the `HOST` environment variable for those servers, as `myst build --keep-host` does. Without it, MyST serves on `localhost`.

oak does not run notebooks, so `oak build`, `oak start` and `oak validate` refuse MyST's `--execute`. Run the notebooks first and save their outputs, and oak builds from those. [Why oak passes on only some of MyST's flags](#design-myst-flags).

(start)=
### start

`oak start` is a small wrapper around MyST's `myst start`, the live preview of the paper. It writes `myst.oak.yml` as [`oak build`](#build) does, writes it again when `myst.yml` changes, and runs the preview on that file, so the preview has the journal's settings. The preview offers the PDF for download once `oak build` has made one. Ctrl-C stops it.

In a journal repository, it serves the journal website as it is. Run `npm install` there first.

It takes the flags of [`oak build`](#build) that apply, and passes `--port`, `--server-port`, `--template`, `--headless` and `--keep-host` to MyST's own `myst start`.

(validate)=
### validate

`oak validate` runs oak's own checks and the journal's [editorial checks](../guide/checks.md) on the `myst.oak.yml` that [`oak build`](#build) would write, and prints what fails. Without the journal repository, with `--no-journal` or when it cannot be found, it checks the paper's own `myst.yml`, and the Check Run says so in a note. It runs the paper's plugin code ([read this first](../guide/checks.md#validate-runs-paper-code)).

It exits 0 when nothing blocks the merge, 1 when a check fails, and 2 when it cannot run.

`--report <path>`
: Writes the full result as JSON to `<path>`, for [`oak post-checks`](#post-checks). It then exits 0 once the file is written, whether the checks passed or not. The **Check paper** workflow uses it.

`--repo <owner/name>`
: The paper's repository on GitHub, used to find its entry in the journal's [`registry/papers.yml`](files.md#file-registry). Without it, `GITHUB_REPOSITORY` or the clone's `origin` names it.

(release)=
### release

`oak release [--repo <owner/name>] <vX.Y.Z>` publishes a version from the terminal ([guide](#from-terminal)). It has three subcommands, [`reserve-doi`](#release-reserve-doi), [`deposit`](#release-deposit) and [`status`](#release-status); the paper's workflows run the first two.

It works in a clone of the repository in a temporary folder, and acts on GitHub as the editor's gh login. Without `--repo`, the repository is the `origin` of the git clone in the current folder. The temporary clone is removed when the release is done. After a failure or Ctrl-C it is kept, and oak prints its path.

Each run does what is not done yet, so running it again after a stop continues:

- `main` has no DOI: runs `oak release reserve-doi`, merges the DOI pull request, and tags the merge commit.
- `main` has a DOI and the tag does not exist: tags the head of `main`.
- The tag exists: uses it, and asks nothing.

Then it waits for the tag's **Deposit version** run and runs `oak release deposit` with the clone at the tag. When the tag's GitHub release already holds the deposit files, it deposits nothing and ends.

Before merging the DOI pull request, it marks the pull request's Journal checks as skipped. It merges only the commit `reserve-doi` pushed (`gh pr merge --match-head-commit`), with a merge commit, or a squash when the repository allows no merge commits. A pull request left open by an earlier run gets a new commit, which is the one merged.

It prints a line, starting with the time, for each step it completes, and ends with what is left to do. While it waits, a terminal shows a spinner with what it waits for; elsewhere it prints the run's state when it changes. The subcommands' own output is shown when one fails; `--verbose` shows it as they run. It waits up to 10 minutes for the run to start and 45 for it to finish. It also waits for the run's publish job, when there is one, so that it never deposits at the same time as CI.

The subcommands run with the `oak` version the paper pins ([which version runs](#pins-local)), read at the commit each works on: `main` for `reserve-doi`, the tag for `deposit`.

In a [co-located journal](../guide/co-located.md#co-located-publish), the version names its paper, `oak release <paper id>/vX.Y.Z`, and every step is that paper's: its `papers/<paper id>/myst.yml`, its own DOI pull request, the tag `<paper id>/vX.Y.Z`, and the deposit of that folder.

Before changing anything, it lists what it will do and asks to confirm; `--yes` skips the question, except when the paper uses a different engine repository ([which version runs](#pins-local)). `--sandbox` reserves the DOI on the Zenodo sandbox. Without a version, it lists the repository's version tags.

It refuses, before changing anything:

- a word after `release` that is neither a version nor a subcommand;
- `--tag` and `--use-local-build`, which belong to `oak release deposit`;
- `vX.Y.Z` on a co-located journal, and `<paper id>/vX.Y.Z` on a paper repository;
- a repository whose `myst.yml`, or the named paper's, names no oak version;
- a pinned version older than `DEPOSIT_MIN_VERSION`, the first whose subcommands never build beside the Zenodo token ([why](#design-paper-ci-deposit-min)), or than the `min_engine_version` in `.github/actions/engine/pins.yml`, which the workflows need;
- `--sandbox` once a production DOI is committed;
- an existing tag whose `myst.yml` holds no DOI;
- a new tag when the newest version on Zenodo is published with another version, since **New version** was not clicked;
- running in GitHub Actions, where the workflows run the subcommands.

It exits 0 when done or when a rerun finds nothing left, 2 when it refuses or a subcommand fails, and 3 when a wait reached its limit. After a 3, running the same command again continues.

The token for the subcommands comes from `--token`, else `ZENODO_TOKEN`, or `ZENODO_TOKEN_SANDBOX` for the sandbox; a sandbox run never uses the production one.

What `--repo <owner/name>` does depends on the command. `oak release vX` and `oak release status` clone that repository into a temporary folder and work there. `oak release reserve-doi` and `oak release deposit` work in the clone they run in, and take `--repo` as its name on GitHub.

(release-status)=
`oak release status`
: For the committed DOI, the newest version published on Zenodo and the draft of the next one, if any. `--json` adds the metadata a deposit would send. `--sandbox` reads the sandbox. `--repo <owner/name>` reads the repository's default branch from a clone in a temporary folder, removed after, with the editor's gh login; for a co-located journal, add `--paper papers/<id>`.

(release-reserve-doi)=
#### oak release reserve-doi

`oak release reserve-doi` reserves a draft on Zenodo, writes its DOI into `myst.yml`, and opens the pull request for it with gh. The **Reserve DOI** workflow runs it, and `oak release` runs it when publishing the first version. With gh logged out it says to commit the change and open the pull request yourself. Production by default; `--sandbox` uses the Zenodo sandbox. `--repo <owner/name>` names the repository; without it, `GITHUB_REPOSITORY` or the clone's origin does. In GitHub Actions with no token it fails, pointing at `oak release` from the terminal.

`--site-url <url>`
: The paper's website, which the deposit links as its Project Website. Without it, oak links the `site_url` of the paper's entry in the journal's [`registry/papers.yml`](#file-registry), else the paper's GitHub Pages address. An empty value leaves the link out. `oak release`, `oak release deposit` and `oak release status` take it too.

(release-deposit)=
#### oak release deposit

`oak release deposit --tag <vX.Y.Z>` deposits the tag's build on Zenodo, in the clone at `--paper` (default `.`), attaches the deposit's files to the tag's GitHub release, and comments the draft's address on the tagged commit. The **Deposit version** workflow runs it, `oak release` runs it, and an editor can run it by hand. The committed DOI picks the sandbox or production. The deposit's files are written to `_build/bundle` (`--bundle-out <dir>`). It never tags or merges.

In GitHub Actions, it deposits the build under `_build/`, which the **Deposit version** workflow's first job made. When Zenodo refuses, it opens an issue labelled `zenodo-publish-failed`. With no token for the DOI's environment, it deposits nothing and ends successfully with a notice to run `oak release` from the terminal.

Outside GitHub Actions the clone has to be at the tag, with no changes to tracked files. By default the build is the `release-build` artifact of the tag's **Deposit version** run, downloaded with gh once its build job has passed, whatever the deposit job did. The run has to be a run of `.github/workflows/deposit-version.yml` that the push of that tag started, at the tag's commit, and the artifact has to hold `myst.oak.yml`, `_build/exports` and `_build/site/content`. The provenance records when its build job finished as the build time. It refuses while the build job runs, when it failed, and when the run has no build job or its artifact lacks one of those paths.

`--tag <tag>`
: The version tag the deposit is for: `vX.Y.Z`, or `<paper id>/vX.Y.Z` for the paper in `papers/<paper id>/` of a [co-located journal](../guide/co-located.md). A tag naming a folder that holds no paper is refused.

(use-local-build)=
`--use-local-build`
: Not recommended: use it only when the **Deposit version** run cannot give you a build. Outside GitHub Actions, it deposits the build under `_build/` in place of that run's, after a warning. oak cannot check that this build was made from the tag: it only refuses one whose PDF or pages are older than the tag's commit, as a build left from an earlier tag is. The build is the editor's own, made at the tag with `oak build` in a shell without the Zenodo token, since it runs the paper's code with the editor's permissions: the plugins `myst.yml` lists ([read them first](../guide/checks.md#validate-runs-paper-code)), and any environment `paper-environment.yml` describes, which the editor sets up. The provenance records this computer's platform and the typst on `PATH`; the engine's typst is built for Linux on x86_64, so elsewhere the PDF comes from the system typst and can differ from the CI build.

`--publish-without-review`
: Publishes the draft once it is filled, with no check on Zenodo first. `oak release` takes it too.

`--token <token>`
: The Zenodo token, ahead of `ZENODO_TOKEN` and `ZENODO_TOKEN_SANDBOX`. Every `oak release` command takes it.

(clean)=
### clean

`oak clean` lists the folders [`oak release`](#release) left in the temporary folder, such as the clones it keeps after a failure or Ctrl-C, with their size, and removes them after you confirm. It looks in the temporary folder of the shell it runs in (`TMPDIR`), and prints its path. It lists only folders whose name starts with `oak-release-` and that belong to you, and never a symlink. It cannot tell whether an `oak release` is still using a clone, so run it when none is running. A successful `oak release` removes the clones kept for the same repository and version, since a clone's folder name holds both.

It also shows the size of `~/.cache/oak` (`$XDG_CACHE_HOME/oak` when set), which holds the `oak` versions papers pin ([which version runs](#pins-local)). `--cache` removes it too; the next command that needs a version fetches it again.

`--yes` skips the confirmation prompt, and is needed without a terminal; declining removes nothing, so answering no only lists them. `--json` prints what it found and removed.

(bootstrap)=
### bootstrap

`oak bootstrap journal` creates a journal repository, and `oak bootstrap paper` a paper repository, on GitHub, from the templates in `oak`. `oak bootstrap journal --co-located` creates a [co-located journal](../guide/co-located.md): the journal's settings, its website, an empty `papers/` folder and the paper workflows, in one repository. Both print a plan, with every default they took, and ask before changing anything. Running the same command again finishes a run that stopped partway. Files already on `main` are left as they are. How to use them: [Create a journal](../start/setup.md) and [Add a paper](../guide/add-paper.md).

Each template file is copied, except for these values, which bootstrap fills in:

- In a paper repository: the engine version and the edition, under `project.options.oaktree-sapling` in `myst.yml`; the repository's address, as `project.github`; the engine repository and the journal repository, in `.github/actions/engine/pins.yml`; the owner, in `CODEOWNERS`.
- In a journal repository: the journal's name, in `journal.yml`, the brand's `logo_text`, the edition's `venue`, the website's title and the heading of `pages/index.md`; the website's address, as the brand's `logo_url`; the edition, as the name of the edition file.
- In a co-located journal: the values of a journal repository, and in `pins.yml` the engine repository, `journal_repo: .` and the engine version as `engine_version`.
- In the journal website: the address of the `paper-cards` plugin at the engine version, the theme, and the range of MyST versions in `package.json`. See [the journal website's versions](../guide/pins.md#site-pins).

Bootstrap also sets up the repository on GitHub: [what it sets up](../guide/add-paper.md#what-it-sets-up).

`--engine-version <tag>`
: The `oak` release the repository uses. Defaults to the installed `oak`, which has to be a stable release. Another version is downloaded into `~/.cache/oak` once, and that version runs the bootstrap.

`oak bootstrap journal --name` and `--edition` default to placeholders, `Acorn Annals` and `seedling`.

`--from <url>`, `--source-ref <ref>`
: Imports the author's repository at `<url>`, at the branch or tag `<ref>` (default `main`), as a pull request.

`--owner <@user|@org/team>`
: Who owns the repository's workflows and settings in `CODEOWNERS`. Defaults to you.

`--no-require-checks`
: Leaves the Journal checks out of the branch rule on `main`.

`--zenodo-token <token>`, `--zenodo-token-sandbox <token>`
: Set as the secrets `ZENODO_TOKEN` and `ZENODO_TOKEN_SANDBOX` on the `zenodo-prepare` and `zenodo-publish` environments.

`--cf-token <token>`, `--cf-account <id>`
: Set as the secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` on the `preview` environment.

Without a token flag, bootstrap uses the environment variable with the secret's name, if set. `oak bootstrap paper` and `oak bootstrap journal --co-located` take the token flags. `oak bootstrap journal` without `--co-located` refuses them, since that repository publishes nothing. Once an environment holds a secret, bootstrap deletes a repository-level copy of it, which every branch could read. At the end, it lists the secrets still missing. What each token allows: [Secrets](secrets.md).

(upgrade)=
### upgrade

`oak upgrade` moves a paper repository to a newer `oak` release, through a pull request. In a co-located journal it moves every paper's `myst.yml` and the `engine_version` in `pins.yml` together. A paper keeps the version its `myst.yml` names until an editor runs `oak upgrade`. A change to the journal repository needs no upgrade: each paper reads it on its next run ([when](../guide/journal-settings.md)).

It fills in the release's `.github/` folder and `CODEOWNERS` with the repository's own values from `pins.yml` and `CODEOWNERS`, and compares them with the repository's files. It then opens a pull request that sets the version in `myst.yml` and replaces each file that differs. Code owners added to `CODEOWNERS` are kept. A file under `.github/` that the release no longer has is listed, and left in place.

The pull request goes through the Journal checks and an editor's review like any other. When nothing differs, it opens none. Running it again for the same release updates the open pull request. How to use it: [Keeping versions current](../guide/pins.md).

`--to <tag>`
: The release to move to. Defaults to the newest stable release.

`--files-only`
: Replaces the files and leaves the version in `myst.yml`.

(add-paper-cli)=
### add-paper

`oak add-paper --repo <owner/journal> --id <paper id> [--edition <id>] [--yes]` submits a paper to a [co-located journal](../guide/co-located.md#co-located-submit): it forks the repository with your `gh` login, commits the starter manuscript as `papers/<paper id>/` on a branch of the fork, and opens the pull request. `--edition` defaults to the year in the id.

## Commands the workflows run

(post-checks)=
### post-checks

`oak post-checks` posts the result `oak validate --report` wrote. The **Post checks** workflow runs it, after each **Check paper** run. It never runs the checks again.

It posts the result on the checked commit as the **Journal checks** Check Run and commit status, and as a comment on the pull request. The comment is updated on every push. Before posting, it checks that the pull request's head is still the commit that was checked.

When the pull request changes a file listed in `CODEOWNERS`, the Check Run and the comment say so. That change can alter how the checks run, so an editor should read it. The result itself stays the same.

It exits 1 when the Check Run could not be posted. A comment that could not be posted only gives a warning.

Its flags are all required, except `--repo` when `GITHUB_REPOSITORY` is set. Posting needs `GH_TOKEN`.

(deploy-preview)=
### deploy-preview

`oak deploy-preview [<site>]` posts a preview of a pull request's website. The **Deploy preview** workflow runs it, after each **Build paper** run, with the built site in the folder `<site>` (default `site`).

It reads the pull request's number from a file the build left in the site, and removes that file. A site with no number gets no preview. Before posting, it checks that the pull request's head is still the commit that was built. It also removes the files Cloudflare Pages would run as code or use to rewrite pages, such as `_worker.js` and `_headers`, with a warning.

With `preview.provider: cloudflare` and `preview.cf_project_name` in [`journal.yml`](files.md#file-journal-yml), and both Cloudflare secrets set, it deploys the site to Cloudflare Pages and comments the preview's address on the pull request. Otherwise the comment links the build's artifact and says why. A failed Cloudflare deploy or an unreadable `journal.yml` also gives the artifact link. The comment is updated on every push.

It fails when the pull request's head is another commit (or when gh cannot post the comment).

(papers-cli)=
### papers

`oak papers` prints the papers a workflow run works on, as JSON with `colocated`, `papers` (each paper's folder and the id its artifacts are named by) and `count`. The build, check and publishing workflows run it in their first job. In a paper repository it is always the paper at `.`. In a co-located journal:

`--for build`
: On a pull request, the papers it changes. On a push, the papers `registry/papers.yml` lists.

`--for check`
: On a pull request, the papers it changes, or every paper when it changes anything outside `papers/`. On a push, every paper.

`--tag <tag>`
: The paper a version tag `<paper id>/vX.Y.Z` names, also as `paper_dir`. A tag naming no paper is refused.

`--id <paper id>`, `--id-env`
: The paper in `papers/<paper id>`, also as `paper_dir`; `--id-env` reads the id from the environment variable `PAPER_ID`. An unknown id is refused.

(assemble)=
### assemble

`oak assemble` builds a co-located journal's website in the current directory and puts each paper `registry/papers.yml` lists at `/<paper id>/`. The **Build paper** workflow runs it on every push to `main`, where it downloads the run's paper builds. A listed paper whose build failed keeps its copy from the website deployed last, so the other papers still update; with no copy there either, nothing is deployed. Outside GitHub Actions, `--builds <dir>` names a folder holding each build in `<dir>/paper-build-<paper id>/`.

(conformance)=
### conformance

`oak conformance` tests a release of `oak` on GitHub, with a paper repository kept for testing. The engine's **Conformance** workflow runs it after each release. [RELEASING.md](src:RELEASING.md) covers the workflow, and [How oaktree-sapling is tested](#design-testing-conformance) what a run checks.

`oak conformance run --repo <owner/name> --tag <vX.Y.Z>`
: Moves the test repository to the release with `oak upgrade`, then checks each path its CI takes: the build and GitHub Pages, the Journal checks passing and failing, a preview from a branch, the Zenodo deposit and, with a fork, a preview from the fork. It exits 0 when all pass, 1 when one fails, 3 when GitHub, Cloudflare or Zenodo did not finish in time, and 4 when the test repository already uses the release, so nothing was tested.

`--fork-repo <owner/name>`
: The fork to open the fork pull request from, else `CONFORMANCE_FORK_REPO`. The fork preview runs only when `CONFORMANCE_FORK_PAT` holds a token for the fork's owner.

`--record <path>`
: Writes the result as JSON to `<path>`. The workflow uploads it to the release as `conformance.json`.

`oak conformance reset --repo <owner/name>`
: Removes the branches, pull requests and tags earlier runs left in the test repository. Running it twice does no harm.
