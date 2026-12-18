(design-experimental)=

# Experimental features

A journal turns on an experimental feature in its `journal.yml`, under `experimental`:

```yaml
experimental:
  rich_diff: true
```

Each key names one feature. Its value is `true`, or a map of the feature's settings when it has some:

```yaml
experimental:
  rich_diff:
    <setting>: <value>
```

Anything under `experimental` can change or be removed in any release, including a patch release. The rest of `journal.yml`, like every other format oak reads, only gains fields between releases.

This page describes the design. oak does not read `experimental` yet, and no feature uses it.

(design-experimental-where)=
## Why journal.yml

A flag in `journal.yml` is set by the journal's editors, because authors cannot change that file. Experimental features may use tokens or post on pull requests, so turning one on is an editor's decision. A flag in a paper's `myst.yml` could be turned on by a pull request from a fork.

The journal repository is not pinned ([why](#processing-myst)), so every oak version that the journal's papers pin reads the same `experimental` map. oak ignores keys it does not know, so a paper pinned to a release from before the feature existed builds as before. A paper gets the feature once its `pins.yml` pins an engine version that has it, and the journal has turned it on.

(design-experimental-modules)=
## Where the code lives

oaktree-sapling keeps the part of a feature that has to run in a paper's CI, and as little else as possible. The rest of the feature lives in its own repository, with its own releases, and the two meet at a file format: the engine part writes a file, and the separate part reads it.

Take a rich diff of a paper's pull request. Building the paper before and after the change has to happen in the paper's CI, so that part is engine code behind the flag. Showing the difference is a web page that reads what CI produced. The page can change without an engine release, and a broken page does not fail a paper's checks. The file format is the only thing both sides have to agree on, so it is written down with the feature.

(design-experimental-graduate)=
## Leaving `experimental`

A feature that becomes stable gets its own key in `journal.yml`, or is on for every journal, and from then on it changes only by gaining fields. oak ignores a flag it does not know, as it does any other unknown key in `journal.yml`, so a flag left behind by a feature that graduated or was dropped changes nothing. A warning would show on every paper's checks, where authors cannot act on it, and on papers pinned to an engine version from before the feature.
