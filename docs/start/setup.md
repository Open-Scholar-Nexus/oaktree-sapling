(start-setup)=
# Create a journal

Besides GitHub, a journal uses Zenodo to publish papers and, optionally, Cloudflare for live previews. You need neither to create the journal; [Add a paper](../guide/add-paper.md#paper-secrets) covers their tokens.

## Install

1. Install [Node](https://nodejs.org/en/download), version 22 or later.
2. Install [git](https://git-scm.com/downloads).
3. Install the [GitHub CLI](https://cli.github.com), then log in with your GitHub account:

   ```bash
   gh auth login
   ```

4. Install `oak`:

   ```bash
   npm install -g oaktree-sapling
   ```

## Choose where the repositories live

A journal is a set of repositories under one GitHub account: one for the journal's settings and website, then one per paper. The account can be your own or an organisation. On your own account you are the only editor, and you can go straight to [Create the journal](#create-the-journal).

On an organisation, the editors are a team. Before creating the journal:

1. [Create the organisation](https://github.com/account/organizations/new). The Free plan is enough.
2. [Create a team](https://docs.github.com/en/organizations/organizing-members-into-teams/creating-a-team) for the editors, for example `editors`, and [add yourself](https://docs.github.com/en/organizations/organizing-members-into-teams/adding-organization-members-to-a-team) to it. A paper's pull requests cannot merge until the team has a member. You will name the team as `--owner @<org>/editors` when you add each paper.
3. In the organisation's **Settings** > **Actions** > **General**, under **Workflow permissions**, tick **Allow GitHub Actions to create and approve pull requests** ([GitHub's guide](https://docs.github.com/en/organizations/managing-organization-settings/disabling-or-limiting-github-actions-for-your-organization#preventing-github-actions-from-creating-or-approving-pull-requests)). Publishing a paper's first version opens a pull request from a workflow.
4. Make sure you are an owner of the organisation: `oak` creates repositories there and sets their rules.[^owner]

(create-the-journal)=
## Create the journal

```bash
oak bootstrap journal --repo <owner>/<journal-repo> \
  --name "My Journal" \
  --edition 2026
```

`<owner>` is your GitHub username or the organisation, and `<journal-repo>` the name of the new repository, for example `my-journal`; `oak` creates it. `--name` is the journal's name, which you can change later. An edition is a group of papers that share settings such as the venue printed on the PDF, for example a year or a special issue. `--edition` names the first one; without it the edition is called `seedling`.

`oak` prints what it is about to do and asks before changing anything. If the run stops partway, run the same command again: it skips what is already there.

On an organisation, give the editors team access to the journal repository so they can change its settings: on the repository's GitHub page, **Settings** > **Collaborators and teams** > **Add teams**, with the **Write** role.

Then go on to [what you just created](journal.md).

[^owner]: If you created the organisation, you are an owner. Otherwise, open the organisation's **People** page, where your role is listed next to your name, and ask an owner to change it to **Owner** if it says **Member**.
