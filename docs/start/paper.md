(start-paper)=
# Your paper repository

An editor has created a repository for your paper. You write the paper there in [MyST markdown](https://mystmd.org/guide), and its workflows turn it into a website and a PDF in the journal's style, using oaktree-sapling, the engine that builds, checks and publishes the journal's papers.

You can do all of this in the browser, on GitHub's website, with only a GitHub account: edit the paper in your own copy of the repository, then open a pull request, and a bot comments on it with the journal's checks and a link to a preview of the paper's website. The steps are [below](#paper-browser). If you want a preview that updates as you type, you can [work on your own machine](#paper-local) instead.

(paper-files)=
## The paper's files

`myst.yml`
: The paper's metadata. Replace the placeholders: `id`, a short name for the paper made of the first author's surname, the year and a few words of the title, such as `lovelace-2026-tidal-flats`,[^id-shape] then `title`, `authors` and `keywords`. The commented-out `authors` block shows the fields. Leave the `oaktree-sapling` block at the bottom as it is.

`index.md`
: The paper, with its abstract in the frontmatter at the top. The [MyST guide](https://mystmd.org/guide) covers the syntax: headings, figures, equations, citations. [Interactive figures](../guide/interactive-figure.md) covers a chart that is interactive on the website and an image in the PDF.

`bib.bib`
: Your references, cited as `[@key]`.

`thumbnails/thumbnail.png`
: The picture shown beside your paper on the journal's website.

The journal's [editorial checks](../guide/checks.md) decide which of these are required.

(paper-browser)=
## In the browser

### 1. Fork the repository

On the paper repository's GitHub page, click **Fork**, then **Create fork**. This makes your fork: a copy of the repository under your account, where you can make changes. GitHub's guide: [Fork a repository](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/fork-a-repo).

If an editor gave you push access to the paper repository, skip the fork and make your changes in the paper repository. The first time you commit, choose **Create a new branch for this commit and start a pull request**, and keep committing to that branch.

### 2. Edit and add files

In your fork, open a file and click the pencil icon (**Edit file**). When you are done, click **Commit changes...**, keep **Commit directly to the `main` branch** selected, and click **Commit changes**. GitHub's guide: [Editing files](https://docs.github.com/en/repositories/working-with-files/managing-files/editing-files).

To add a figure or replace the thumbnail, open the folder it goes in, such as `thumbnails`, click **Add file**, then **Upload files**, and commit as above. An uploaded file replaces the file of the same name in that folder. Each file can be at most 25 MiB. GitHub's guide: [Adding a file to a repository](https://docs.github.com/en/repositories/working-with-files/managing-files/adding-a-file-to-a-repository).

To write a new text file, click **Add file**, then **Create new file**. Typing `/` in the file name makes a folder. GitHub's guide: [Creating new files](https://docs.github.com/en/repositories/working-with-files/managing-files/creating-new-files).

### 3. Open a pull request

On your fork's GitHub page, click **Contribute**, then **Open pull request**. Check that the page compares your fork's `main` with the paper repository's `main`, give the pull request a title, and click **Create pull request**. GitHub's guide: [Creating a pull request from a fork](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/proposing-changes-to-your-work-with-pull-requests/creating-a-pull-request-from-a-fork).

Keep editing in your fork as in step 2. Each commit to your fork's `main` is added to the same pull request. The bot's comments are described [below](#paper-pr-comments).

(paper-local)=
## On your own machine

This route gives you a preview of the paper on your computer that reloads as you edit. You need a GitHub account, `git`, and Node 22 or later. Then install `oak`, oaktree-sapling's command-line tool, which you run each time you preview or build the paper:[^version]

```bash
npm install -g oaktree-sapling
```

### 1. Fork and clone

If an editor gave you push access to the paper repository, clone it directly and skip the fork. Otherwise, on the paper repository's GitHub page, click **Fork**, then clone your fork:

```bash
git clone https://github.com/<you>/<paper-repo>.git
```

(paper-preview-locally)=
### 2. Preview it

```bash
cd <paper-repo>
oak start
```

(paper-journal-link)=
Open the address `oak start` prints. The preview reloads as you edit [the paper's files](#paper-files), and shows the paper in the journal's style.[^settings]

### 3. Open a pull request

Commit, push to your fork, and open a pull request against the paper repository.

### Building the PDF (optional)

The paper's workflows build the PDF for you. To build it on your own machine:

```bash
oak build
```

This writes the PDF to `_build/exports/paper.pdf`. It needs [typst](https://github.com/typst/typst) installed.

(paper-pr-comments)=
## Checks and preview on the pull request

Until a pull request of yours has been merged, an editor has to approve the paper's workflows on each push, so the checks and the preview wait for that approval.

A bot then comments on the pull request with the result of the journal's checks, including anything to fix, and a link to a preview of the paper's website. It updates the comments on every push. If the journal has not set up [pull request previews](../guide/journal-yml.md#pr-previews) on Cloudflare Pages, the preview comment links to the workflow run instead, where the website is a zip file to download under **Artifacts**.

Once the checks pass, an editor can merge the pull request, and the paper's website at `https://<owner>.github.io/<paper-repo>/` updates. The editors then [publish it](../guide/publish.md) on Zenodo, which gives it a DOI.

[^version]: `oak` runs the version your paper names, the one its CI uses, and downloads it the first time. [Keeping versions current](#pins-local) has the details.

[^settings]: The journal's logo, colours, edition and checks live in the journal's own repository, which the editors maintain and your paper repository names. Your paper's builds read them from there. [Journal settings in a paper](../guide/journal-settings.md) has the details.

[^id-shape]: Your editors will tell you if the journal asks for another shape.
