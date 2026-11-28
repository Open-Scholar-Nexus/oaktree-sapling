(design-testing)=

# How oaktree-sapling is tested

oak is tested in two layers. The fake layer is `npm test`, which runs on every pull request: it runs oak against fakes of GitHub, Zenodo and Cloudflare, offline. The real layer is a conformance run, started by `gh workflow run conformance.yml -f tag=<release>` and after each release cut from `main`: it moves a test paper repository onto a release and runs that paper's own CI on GitHub, which deploys to Cloudflare and deposits to the Zenodo sandbox. A conformance run catches what the fakes get wrong and what happens only on a GitHub runner. [`RELEASING.md`](src:RELEASING.md) has the steps for cutting a dev release and starting a conformance run, and the secrets a run reads.

(design-testing-offline)=

## The fake layer: `npm test`

Most of what oak does is calls to GitHub, Zenodo and Cloudflare: it opens pull requests, deposits versions and deploys previews. Making those calls for real is slow, needs tokens, and leaves repositories, deposits and deployments to clean up. So oak makes each call through an interface, and the tests pass in fakes that answer each call and record it. `npm test` then runs offline, and a test can check what oak sent. For example, [`ConformanceGh`](src:src/conformance.ts@ConformanceGh) is the GitHub that `oak conformance` calls, and the deposit tests answer Zenodo's API with a [fake transport](src:test/zenodo.test.ts@fakeTransport).

The fakes are written with an LLM's help. A fake answers the way its author expected the service to answer, so a test can pass against it while the real service answers differently. A conformance run calls the services themselves.

A paper's workflows run the bundled CLI, `dist/cli.cjs`, from the release they pin, so a test of `src/` alone would pass with a broken bundle. Some suites run `dist/cli.cjs`, and they fail when it is older than `src/`. The PDF tests in `npm test` skip themselves unless the bundle, typst and oak's typst template are all present. `npm run build:fixture` builds the test paper in `test/fixture-paper` to a PDF with the bundle and the typst template, and the release script runs it with the typst version oak pins.

The workflow files' `run:` scripts guard what a paper's CI does with its tokens, and a test that only reads the YAML would pass with every guard deleted. So the tests take each script out of its workflow file and run it in bash, as [How the launchers are tested](#design-paper-ci-testing) describes.

(design-testing-conformance)=

## The real layer: conformance

Some behaviour exists only on a GitHub runner: a composite action's `if:` and `hashFiles` conditions, secrets passed through a step's `env:`, and previews on pull requests from forks. `oak conformance run` ([reference](#conformance)) tests a release there, the way a journal uses it. It moves the test paper repository onto the release with `oak upgrade`, opens pull requests and pushes a tag there, and waits for the paper's own CI. Each phase checks what that CI produced, such as a page that serves, a comment or a file on the release, because a workflow can pass without producing it.

A run needs a release to move the paper onto. To test a change before a stable release, cut a dev release, a pre-release named `vX.Y.Z-dev.N`. A version with a `-` becomes a GitHub pre-release, which `releases/latest` skips, so `oak upgrade` with no version never picks it.

### What a run uses

- **The test paper repository**, named by the `CONFORMANCE_TEST_REPO` variable, and the journal repository it pins. Both exist only for these runs.
- **A fork of the test repository**, owned by a second account and named by the `CONFORMANCE_FORK_REPO` variable. With the variable unset, the fork phase is skipped.
- **Cloudflare and the Zenodo sandbox**, through the test repository's own secrets. The test repository's DOI is a sandbox DOI, which oak deposits only to the sandbox, so a run mints no real DOI.

The run itself has GitHub tokens only: `CONFORMANCE_PAT` for the test repository and `CONFORMANCE_FORK_PAT` for the fork. Both are in the engine's `conformance` environment, which admits only `main` and `staging`. A change to conformance itself is tested from `staging`.

Each run works on its own branches, pull requests and tag, and `oak conformance reset` removes them before and after the run, so a run that crashed does not affect the next.

### What a run checks

| Phase | Passes when |
|---|---|
| `push-main` | The upgrade pull request passes its Journal checks and merges. On `main`, the paper pins the release, Build paper passes, GitHub Pages serves the site, and post-checks posts the Journal checks result. |
| `preview-same-repo` | A pull request from a branch gets a preview comment, and its Cloudflare URL serves the page. |
| `deposit` | A `v*` tag runs `deposit-version.yml`. Its GitHub release has the deposit files, and `oak release deposit` comments the Zenodo draft's link on the tagged commit. |
| `failing-checks` | A pull request with an invalid `project.id` and an edition the journal lacks fails its Journal checks. The checks comment reports `id-shape`, and the summary reports the compose failure. |
| `preview-fork` | A pull request from the fork gets a preview that serves, and post-checks posts its Journal checks result and comment. |

Wherever post-checks posts the Journal checks result, the run waits for both the Check Run and the commit status ([why both](#design-paper-ci-journal-checks)). check-paper composes the paper only when it has both the journal and oak's checkout, so the compose failure also shows that it had them. The run has no Zenodo token, so it checks the deposit files by name. GitHub waits for approval before it runs the workflows on a first-time contributor's pull request, so on the fork's pull request the run approves them.

### When it runs

A run starts after each successful `cut-engine-release` run from `main`, and by hand from Actions with a tag.

(r111)=
A conformance run goes through several real CI runs on the test paper repository, so it tests releases rather than pull requests and is not a required check. It uses a personal access token because `GITHUB_TOKEN` does not reach another repository, and events caused with `GITHUB_TOKEN` start no workflows. A run where a third party timed out exits 3 and stays green, so a red run points at oak rather than at GitHub, Cloudflare or Zenodo being slow. A run on a release the test repository already pins has no upgrade to test: it exits 4, stays green and uploads nothing, so the release keeps the `conformance.json` that `npm-publish` checks before publishing a stable tag.
