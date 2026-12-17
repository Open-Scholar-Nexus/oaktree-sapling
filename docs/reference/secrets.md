(ref-secrets)=
# Secrets

Draft deposits on Zenodo and pull request previews on Cloudflare need tokens that identify the journal to each service.[^danger-tokens] A paper repository keeps its tokens as secrets on GitHub environments, and the journal repository keeps the Cloudflare ones for previews of the journal website. Each environment is open only to the branch or tag whose workflow reads its secrets. GitHub needs no secret of its own: workflows use the token GitHub gives each run, and `oak` run locally acts as the account logged in to `gh` (see [Create a journal](../start/setup.md)).

:::{warning} Zenodo's current security state
:label: zenodo-token-scopes
Creating a Zenodo token asks which scopes it gets, such as `deposit:write`, but currently Zenodo *does not actually check them*. This means that a leaked token can publish, create versions and edit every record of the journal's Zenodo account; while Oaktree Sapling sets up the repo safely, changing configurations could cause a workflow to be merged that exposes a token. Until Zenodo checks token scopes, we suggest leaving the Zenodo tokens unset and having an editor publish [from the terminal](../guide/publish.md#from-terminal), with the token on their own computer.
:::

`ZENODO_TOKEN`, `ZENODO_TOKEN_SANDBOX`
: Used by the workflows to reserve a DOI and to fill each version's draft. `ZENODO_TOKEN` works on Zenodo, `ZENODO_TOKEN_SANDBOX` on the Zenodo sandbox, for tests. Both are optional, and we recommend leaving them unset ([why](#zenodo-token-scopes)). Create each under **Applications** in the account settings on [Zenodo](https://zenodo.org/account/settings/applications/) or the [sandbox](https://sandbox.zenodo.org/account/settings/applications/). Held by the `zenodo-prepare` (for `main`) and `zenodo-publish` (for `v*` tags) environments. Set with `--zenodo-token` and `--zenodo-token-sandbox`.

`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`
: Used to give each pull request a preview link, once the journal also [turns previews on](../guide/journal-yml.md#pr-previews). Until then, a pull request gets a downloadable copy of the built site. The token needs permission to edit Cloudflare Pages. Held by the `preview` environment (for `main`). Set with `--cf-token` and `--cf-account`.

`oak bootstrap paper` sets each secret it is given on the environments that hold it, and `oak bootstrap journal` the Cloudflare ones. Pass each as its flag, or set an environment variable with the secret's name before running it. When it finishes, `oak` lists the secrets still missing and links to the repository's environment settings, where you can set them.

[^danger-tokens]: Oaktree Sapling sets up the paper repository so that authors cannot read its tokens, even with push access ([how](../design/paper-ci.md)). It cannot stop an editor from merging a workflow change that exposes them, so whenever a pull request changes a file listed in `CODEOWNERS`, you must carefully review it.

