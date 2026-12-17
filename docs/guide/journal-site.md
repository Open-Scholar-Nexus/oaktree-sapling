(guide-journal-site)=
# The journal website

`oak bootstrap journal` puts the journal website in the journal repository, beside the settings: `myst.yml`, the pages under `pages/`, and `package.json` with the website's build dependencies.

The **Journal site** workflow builds it and deploys it to GitHub Pages on every push to `main`. A pull request gets a [preview](#site-previews) of the website instead.

## Pages

`pages/index.md` is the landing page. To add a page, create a file under `pages/` and list it under `project.toc` in `myst.yml`. The [MyST guide](https://mystmd.org/guide) covers the syntax, and [branding](branding.md) the logo and colours.

(paper-cards)=
## The list of papers

```markdown
:::{paper-cards}
:::
```

`paper-cards` shows one card per paper in `registry/papers.yml`, in the order of the file: the title, keywords and DOI, read from the paper's `myst.yml` at build time, and the thumbnail. A paper with a Zenodo sandbox DOI is left out, with a warning in the build log. The card links to the paper's website. [Publish a paper](publish.md#list-on-site) covers the registry entry.

With `:edition:`, it shows only the papers whose `myst.yml` sets that edition, for a page per edition:

```markdown
:::{paper-cards}
:edition: 2026
:::
```

With `:papers:`, it shows only the papers with those ids in `registry/papers.yml`, in the order given, for example a few featured papers on the landing page:

```markdown
:::{paper-cards}
:papers: lovelace-2026-tidal-flats, hopper-2026-reef-survey
:::
```

An id that is not in `registry/papers.yml` fails the build. A block takes `:edition:` or `:papers:`, not both.

The website reads each paper when it builds. To show a change to a paper's `myst.yml` or thumbnail, run **Journal site** again from the **Actions** tab (**Run workflow**).

A paper whose `myst.yml` cannot be fetched fails the build, for example a private repository or a wrong `location`; the error names the entry. A paper with no `thumbnails/thumbnail.png` gets a card without a picture.

## Previewing it

```bash
npm install
oak start
```

`npm install` fetches `js-yaml`, which the `paper-cards` plugin needs to read the registry, once per clone. `oak start` reads each paper once, when it starts; restart it to show a change to a paper.

(site-previews)=
## Pull request previews

Each pull request to the journal repository, such as one that adds a paper to `registry/papers.yml`, gets a comment with a preview of the website, as for a paper. By default the preview is a downloadable copy of the built site. With Cloudflare [turned on](journal-yml.md#pr-previews), it is a link, and the website's previews share the Pages project with the papers' previews.

`oak bootstrap journal` creates the `preview` environment that holds the Cloudflare secrets, and sets them when given `--cf-token` and `--cf-account` ([Secrets](../reference/secrets.md)).

## A journal without a website

`oak bootstrap journal --no-site` leaves out the website and its workflow. The repository then holds only the settings papers read.

## Versions

The website's MyST version, theme and `paper-cards` plugin are fixed when the journal is bootstrapped, and nothing updates them: see [Keeping versions current](pins.md#site-pins).
