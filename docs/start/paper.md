(start-paper)=
# Your paper repository

An editor has created a repository for your paper. You write the paper there in [MyST markdown](https://mystmd.org/guide), and its workflows turn it into a website and a PDF in the journal's style, using oaktree-sapling, the engine that builds, checks and publishes the journal's papers.

You can do everything from the browser, or set up a complete environment on your own machine. From the browser, [open a pull request](https://docs.github.com/en/repositories/working-with-files/managing-files/editing-files#editing-files-in-another-users-repository) that adds your changes to the paper repository, and a bot comments on it with a preview of the paper's website. The steps below set up your machine, for a preview that reloads as you edit.

## Before you start

You need a GitHub account, `git`, and Node 22 or later. Then install `oak`, oaktree-sapling's command-line tool, which you run each time you preview or build the paper:[^version]

```bash
npm install -g oaktree-sapling
```

## 1. Fork and clone

If an editor gave you push access to the paper repository, clone it directly and skip the fork. Otherwise, on the paper repository's GitHub page, click **Fork**, then clone your fork:

```bash
git clone https://github.com/<you>/<paper-repo>.git
```

(paper-preview-locally)=
## 2. Preview it

```bash
cd <paper-repo>
oak start
```

(paper-journal-link)=
Open the address `oak start` prints. The preview reloads as you edit, and shows the paper in the journal's style.[^settings]

## 3. Write the paper

`myst.yml`
: The paper's metadata. Replace the placeholders: `id`, a short name for the paper made of the first author's surname, the year and a few words of the title, such as `lovelace-2026-tidal-flats`,[^id-shape] then `title`, `authors` and `keywords`. The commented-out `authors` block shows the fields. Leave the `oaktree-sapling` block at the bottom as it is.

`index.md`
: The paper, with its abstract in the frontmatter at the top. The [MyST guide](https://mystmd.org/guide) covers the syntax: headings, figures, equations, citations. [Interactive figures](../guide/interactive-figure.md) covers a chart that is interactive on the website and an image in the PDF.

`bib.bib`
: Your references, cited as `[@key]`.

`thumbnails/thumbnail.png`
: The picture shown beside your paper on the journal's website.

The journal's [editorial checks](../guide/checks.md) decide which of these are required.

## 4. Open a pull request

Commit, push to your fork, and open a pull request against the paper repository. Until a pull request of yours has been merged, its workflows wait on each push until an editor approves them.

A bot then comments on the pull request with the result of the journal's checks, including anything to fix, and a preview of the paper's website. It updates the comments on every push.

Once the checks pass, an editor can merge the pull request, and the paper's website at `https://<owner>.github.io/<paper-repo>/` updates. The editors then [publish it](../guide/publish.md) on Zenodo, which gives it a DOI.

## Building the PDF (optional)

The paper's workflows build the PDF for you. To build it on your own machine:

```bash
oak build
```

This writes the PDF to `_build/exports/paper.pdf`. It needs [typst](https://github.com/typst/typst) installed.

[^version]: `oak` runs the version your paper names, the one its CI uses, and downloads it the first time. [Keeping versions current](#pins-local) has the details.

[^settings]: The journal's logo, colours, edition and checks live in the journal's own repository, which the editors maintain and your paper repository names. Your paper's builds read them from there. [Journal settings in a paper](../guide/journal-settings.md) has the details.

[^id-shape]: Your editors will tell you if the journal asks for another shape.
