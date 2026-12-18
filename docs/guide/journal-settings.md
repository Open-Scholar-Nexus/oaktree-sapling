(guide-journal-settings)=
# Journal settings in a paper

A paper repository names its journal on the [`journal_repo:` line](<src:templates/paper/.github/actions/engine/pins.yml@"journal_repo:">) of `.github/actions/engine/pins.yml`, which `oak bootstrap paper --journal` writes, and the journal commit that it reads on the line after it:

```yaml
journal_repo: <owner>/<journal-repo>
journal_commit: <commit>
```

Every build of the paper reads the journal's settings from that repository, at that commit.

## What a paper takes from the journal

`editions/<edition>.yml`
: The frontmatter shared by the paper's edition, such as the venue and the licence. The edition is the one named under `project.options.oaktree-sapling.edition` in the paper's `myst.yml`. See [editions](../reference/files.md#file-editions).

`brand/brand.yml`
: The logo, colours and the mark on the PDF. See [branding](branding.md).

`journal.yml`
: The paper id rule, the editorial checks and the PDF template. See [Configure the journal](journal-yml.md) and [editorial checks](checks.md).

A field set in the paper's own `myst.yml` takes precedence over the same field from the edition.

`oak build`, `oak start` and `oak validate` assemble the paper's settings and the journal's into `myst.oak.yml`, next to `myst.yml`, and build from it. It is rewritten on every run, gitignored, and safe to delete.

## When a change to the journal applies

A change pushed to the journal repository applies to a paper once its `journal_commit` names a commit that includes the change. `oak bootstrap paper` sets it to the newest commit of the journal, and `oak upgrade` moves it to the newest commit together with the engine release, in the same pull request. `oak upgrade --all` opens that pull request on every paper ([how](pins.md#upgrade-all)). A paper whose `pins.yml` has no `journal_commit` reads the newest commit on every run.

`oak` refuses a `journal_commit` that is not on the journal's default branch, such as a commit from a fork. Run `oak upgrade` to pin the newest commit of that branch.

On your machine, `oak` keeps a cached clone of the journal in the paper's `_build/journal/<owner>/<repo>` and reuses it while it is at `journal_commit`. Without `journal_commit`, it reuses the clone for a week, then fetches it again; if the fetch fails, for example offline, it keeps using the cache and prints a warning. Each run prints which copy it used. To clear the cache and fetch the journal now, delete `_build/journal`.

(previewing-with-other-settings)=
## Previewing with other settings

`--journal <path>`
: Builds with the journal repository at `<path>`, for example a clone you are editing: `oak start --journal ../<journal-repo>`.

`--no-journal`
: Builds without the journal's settings: no logo, no edition frontmatter, and only oak's own checks.

Both work with every command that reads the journal's settings, such as `oak start` and `oak build`.
