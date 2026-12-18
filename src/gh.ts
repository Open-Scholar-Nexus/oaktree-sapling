/**
 * Everything oak does through `git` and `gh`, so the other modules can be tested without either:
 * the real implementations of their injected interfaces, plus the DOI pull request, the release
 * assets, the commit comment and the failure issue.
 */
import * as msg from './messages.js';
import { UserError } from './messages.js';
import { EDITION_ID, ENGINE_MANAGED_PATHS, GITHUB_REPO, repoFromGithubUrl } from './schema.js';
import { clonePrefix } from './clean.js';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseYaml } from './yaml-io.js';
import type { GitContext } from './zenodo.js';
import {
  COMMIT_ID,
  DOI_BRANCH,
  JOURNAL_COMMIT,
  locationRepo,
  type JournalStamp,
} from './schema.js';
import { LABEL_ZENODO_FAILED, type GhPr, type PagesDeployer } from './preview.js';
import type { CheckRun } from './checks.js';
import type { EnvironmentReviewer, Provisioner } from './bootstrap.js';
import type { UpgradePr } from './upgrade.js';
import type { ConformanceGh } from './conformance.js';
import type { CiBuildSource, CiJob, CiRun, ReleaseSource } from './release.js';

/**
 * git and gh output is captured, so oak's own lines stay apart from what the tools print
 * ("Cloning into '/tmp/oak-seed-...'"). On failure it is replayed with the tool's name on every
 * line; `--verbose` (`OAK_VERBOSE`) and CI replay it on success too.
 */
function verboseChildren(): boolean {
  return Boolean(process.env.OAK_VERBOSE || process.env.CI);
}

/** Replays a child's captured output with its name on every line. */
export function labelChildOutput(tool: string, text: unknown): string {
  return String(text ?? '')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => `  [${tool}] ${l}`)
    .join('\n');
}

function echoChild(tool: string, text: unknown): void {
  const labelled = labelChildOutput(tool, text);
  if (labelled) process.stderr.write(labelled + '\n');
}

/**
 * Prints what is running, then erases the line: cloning or creating a repo takes seconds.
 * There is no spinner because `spawnSync` blocks the event loop (progress.ts draws one between
 * calls). Only on a TTY: a log would keep the half-erased line, and CI prints child output.
 */
function showWorking(tool: string, args: string[]): () => void {
  if (!process.stderr.isTTY || verboseChildren()) return () => {};
  process.stderr.write(
    msg.workflow.working(
      `${tool} ${args
        .filter((a) => !a.startsWith('-'))
        .slice(0, 2)
        .join(' ')}`,
    ),
  );
  return () => process.stderr.write('\r\u001b[K');
}

/**
 * Runs `git` or `gh` with both streams captured. `quiet` skips the replay even on failure, for
 * probes where a non-zero exit is an answer (does this ruleset exist?).
 */
function run(
  tool: 'git' | 'gh',
  args: string[],
  opts: { input?: string; cwd?: string; quiet?: boolean; env?: NodeJS.ProcessEnv } = {},
): string {
  const done = showWorking(tool, args);
  // spawnSync hands back stderr on success too, which the replay needs.
  const r = spawnSync(tool, args, {
    encoding: 'utf8',
    input: opts.input,
    cwd: opts.cwd,
    maxBuffer: 64 * 1024 * 1024,
    ...(opts.env ? { env: opts.env } : {}),
  });
  done();
  if (r.error) throw r.error;
  if (r.status !== 0) {
    if (!opts.quiet) echoChild(tool, r.stderr || r.stdout);
    const first =
      String(r.stderr || r.stdout || '')
        .split('\n')
        .find((l) => l.trim() !== '') ?? '';
    const err = new Error(
      `${tool} ${args[0] ?? ''} failed (exit ${r.status ?? `signal ${r.signal}`})${first ? `: ${first.trim()}` : ''}`,
    ) as Error & { status: number | null; stdout: string; stderr: string };
    err.status = r.status;
    err.stdout = String(r.stdout ?? '');
    err.stderr = String(r.stderr ?? '');
    throw err;
  }
  if (verboseChildren()) echoChild(tool, r.stderr);
  return String(r.stdout ?? '').trim();
}

function git(repoRoot: string, args: string[], opts: { quiet?: boolean } = {}): string {
  return run('git', ['-C', repoRoot, ...args], opts);
}

/** git without `-C`, run in `cwd`. */
function gitRaw(args: string[], cwd?: string): string {
  return run('git', args, { cwd });
}

/**
 * Takes the {@link ENGINE_MANAGED_PATHS} in the git work tree at `dir` from `ref`, staged. A
 * folder is deleted first: `git checkout <ref> -- <folder>` keeps files that `ref` lacks, so an
 * author's file there would reach a branch pushed to the base repo with our credentials.
 */
export function takeEngineManagedPaths(dir: string, ref: string): void {
  for (const path of ENGINE_MANAGED_PATHS) {
    const p = path.replace(/\/$/, '');
    if (path.endsWith('/')) gitRaw(['rm', '-rqf', '--ignore-unmatch', '--', p], dir);
    let present = true;
    try {
      run('git', ['cat-file', '-e', `${ref}:${p}`], { cwd: dir, quiet: true });
    } catch {
      present = false;
    }
    if (present) gitRaw(['checkout', ref, '--', p], dir);
  }
}

function gh(args: string[], opts: { input?: string; cwd?: string; quiet?: boolean } = {}): string {
  return run('gh', args, opts);
}

/** An absent ref: the refs API answers 422 "Reference does not exist" where most endpoints say
 *  404, so every ref delete passes this to {@link ghOk}. */
export const ABSENT_REF = /Reference does not exist/i;

/** The answer when approving a run that needs no approval. */
export const NOT_GATED = /not waiting for approval/i;

/**
 * true when `gh <args>` returns 2xx, false when the target is absent (404, or `alsoAbsent`).
 * Anything else (403, 5xx, no `gh`) throws, so a refused DELETE never passes for a cleanup.
 */
function ghOk(args: string[], env?: NodeJS.ProcessEnv, alsoAbsent?: RegExp): boolean {
  const r = spawnSync('gh', args, { encoding: 'utf8', ...(env ? { env } : {}) });
  if (r.error) throw r.error;
  if (r.status === 0) return true;
  const stderr = String(r.stderr ?? '');
  if (/HTTP 404|not found/i.test(stderr)) return false;
  if (alsoAbsent?.test(stderr)) return false;
  throw new Error(`gh ${args[0] ?? ''} failed (exit ${r.status}): ${stderr.trim().split('\n')[0]}`);
}

/** `gh()` with `GH_TOKEN` set to `token`. Conformance uses it for calls on the fork. */
function ghAs(
  token: string,
  args: string[],
  opts: { input?: string; cwd?: string; quiet?: boolean } = {},
): string {
  return run('gh', args, { ...opts, env: { ...process.env, GH_TOKEN: token } });
}

/** {@link ghOk} with `GH_TOKEN` set to `token`. */
function ghOkAs(token: string, args: string[], alsoAbsent?: RegExp): boolean {
  return ghOk(args, { ...process.env, GH_TOKEN: token }, alsoAbsent);
}

/** The non-empty lines `jq` prints over every page of the GitHub list endpoint `path`. `--jq`
 *  runs on each page alone, so `jq` prints one line per item, and a pick across items (such as
 *  the last) is made on the returned lines. */
export function apiList(path: string, jq: string): string[] {
  return gh(['api', path, '--paginate', '--jq', jq])
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

/** `repo` when it is `owner/name` ({@link GITHUB_REPO}); else throws a UserError naming `source`,
 *  the flag or file it came from. Checked because the value reaches `gh` as a positional argument,
 *  where a leading dash is read as an option, and {@link cachedJournal} as a path. */
export function assertRepoName(repo: string, source: string): string {
  if (!GITHUB_REPO.test(repo)) throw new UserError(msg.workflow.badRepoName(source, repo));
  return repo;
}

/** A CODEOWNERS owner `--owner` may name: `@user` or `@org/team`, with GitHub's characters. */
const CODE_OWNER = /^@[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\/[A-Za-z0-9][A-Za-z0-9_-]{0,99})?$/;

/** `owner` when it is {@link CODE_OWNER}; else throws a UserError. */
export function assertCodeOwner(owner: string): string {
  if (!CODE_OWNER.test(owner)) throw new UserError(msg.workflow.badOwner(owner));
  return owner;
}

/** `edition` when it is an {@link EDITION_ID}; else throws a UserError. */
export function assertEditionFlag(edition: string): string {
  if (!EDITION_ID.safeParse(edition).success) {
    throw new UserError(msg.workflow.badEditionFlag(edition));
  }
  return edition;
}

/**
 * The ingest source URL and ref reach `git fetch` as positional arguments, which git parses as
 * options: a ref of `--upload-pack=<command>` runs the command. Only an https or ssh github.com
 * URL passes, which also excludes `ext::`. Credentials in the URL are refused, since
 * `--from` is copied into a public commit message.
 */
const INGEST_REF = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;

export function assertIngestSource(sourceUrl: string, sourceRef: string): void {
  if (!repoFromGithubUrl(sourceUrl)) throw new UserError(msg.bootstrap.ingestBadUrl(sourceUrl));
  if (!INGEST_REF.test(sourceRef) || sourceRef.includes('..')) {
    throw new UserError(msg.bootstrap.ingestBadRef(sourceRef));
  }
}

/** Identity flags for committing as the bot; a CI runner has no git identity. */
const BOT_ID = [
  '-c',
  'user.name=github-actions[bot]',
  '-c',
  'user.email=41898282+github-actions[bot]@users.noreply.github.com',
];

/** The real `GitContext` for `cmdUpload`. */
export const realGitContext: GitContext = {
  async headSha(repoRoot) {
    return git(repoRoot, ['rev-parse', 'HEAD']);
  },
  async gitArchive(repoRoot, outZip, commit = 'HEAD') {
    git(repoRoot, ['archive', '--format=zip', '-o', outZip, commit]);
  },
  async fetchCommit(repoRoot, commit) {
    // Checked again here: the value comes from the build job's artifact, which the paper's code
    // could have written, and git reads a leading dash as an option.
    if (!COMMIT_ID.test(commit)) throw new Error(`not a full commit id: ${commit}`);
    try {
      git(repoRoot, ['cat-file', '-e', `${commit}^{commit}`], { quiet: true });
    } catch {
      // A shallow clone of the default branch lacks a commit the branch has since moved past.
      git(repoRoot, ['fetch', '--depth', '1', '--quiet', 'origin', commit]);
    }
  },
  async showFile(repoRoot, commit, path) {
    if (!COMMIT_ID.test(commit)) throw new Error(`not a full commit id: ${commit}`);
    try {
      git(repoRoot, ['cat-file', '-e', `${commit}:${path}`], { quiet: true });
    } catch {
      return null;
    }
    return git(repoRoot, ['show', `${commit}:${path}`]);
  },
  async originRepo(repoRoot) {
    return originRepo(repoRoot);
  },
  async reviewPr(repoRoot, sha) {
    // The tagged commit's pull request, from the API.
    const repo = originRepo(repoRoot);
    if (!repo) return null;
    try {
      // Not quiet: a commit without a pull request exits 0 with no output, so only a real
      // failure lands here, and the log should explain a review_pr missing from the provenance.
      const out = gh(['api', `repos/${repo}/commits/${sha}/pulls`, '--jq', '.[0].number // empty']);
      return out || null;
    } catch {
      return null;
    }
  },
};

/**
 * Which journal checkout `journalRoot` is ({@link JournalStamp}); undefined without one.
 * Untracked files count as uncommitted: `git archive` leaves them out.
 */
export function journalStamp(
  journalRoot: string | null,
  paperRoot: string,
): JournalStamp | undefined {
  if (journalRoot === null) return undefined;
  if (resolve(journalRoot) === resolve(paperRoot)) return { repo: '.' };
  try {
    // A folder inside a larger repo: HEAD and origin are that repo's.
    if (git(journalRoot, ['rev-parse', '--show-prefix'], { quiet: true })) {
      return { repo: null, commit: null };
    }
    const commit = git(journalRoot, ['rev-parse', 'HEAD'], { quiet: true });
    const dirty = git(journalRoot, ['status', '--porcelain'], { quiet: true });
    return { repo: locationRepo(originRepo(journalRoot)), commit: dirty ? null : commit };
  } catch {
    return { repo: null, commit: null };
  }
}

/** The repo a verb acts on: `explicit` (its `--repo`), else `GITHUB_REPOSITORY`, else the origin
 *  remote of `checkout` when one is given; null when none is set. Throws a UserError when the
 *  value is not owner/name ({@link assertRepoName}). */
export function currentRepo(explicit: string | undefined, checkout?: string): string | null {
  if (explicit !== undefined) return assertRepoName(explicit, '--repo');
  const env = process.env.GITHUB_REPOSITORY;
  if (env) return assertRepoName(env, 'GITHUB_REPOSITORY');
  return checkout === undefined ? null : originRepo(checkout);
}

/** owner/repo from the origin remote, or null. */
export function originRepo(repoRoot: string): string | null {
  try {
    return repoFromGithubUrl(git(repoRoot, ['remote', 'get-url', 'origin'], { quiet: true }));
  } catch {
    return null;
  }
}

/**
 * Opens the DOI pull request for the myst.yml write: a branch, a commit of myst.yml only,
 * a push and `gh pr create`. Returns its URL and the pushed commit. Needs `gh` with a token.
 */
export function openDoiPr(
  repoRoot: string,
  opts: { conceptDoi: string },
): { url: string; sha: string } {
  // One branch name for every version: reserve-doi reserves the concept DOI, and the version
  // comes from the tag at publish. Reserving again force-pushes the same branch.
  const branch = DOI_BRANCH;
  const repo = originRepo(repoRoot);
  const base = repo ? defaultBranch(repo) : 'main';
  // The branch starts at HEAD, so HEAD must be on the base, or the pull request would carry
  // more than the myst.yml change.
  git(repoRoot, ['fetch', 'origin', base, '--quiet']);
  try {
    git(repoRoot, ['merge-base', '--is-ancestor', 'HEAD', `origin/${base}`], { quiet: true });
  } catch {
    throw new UserError(msg.workflow.doiPrDiverged('HEAD', `origin/${base}`));
  }
  git(repoRoot, ['checkout', '-B', branch]);
  git(repoRoot, ['add', 'myst.yml']);
  git(repoRoot, [...BOT_ID, 'commit', '-m', msg.workflow.doiCommitMessage(opts.conceptDoi)]);
  git(repoRoot, ['push', '-u', 'origin', branch, '--force']);
  const sha = git(repoRoot, ['rev-parse', 'HEAD'], { quiet: true });
  // `--repo`: the git calls use `-C repoRoot`, while `gh` would read the current directory's
  // repo. `realUpgradePr` uses `cwd` for the same.
  const scope = repo ? ['--repo', repo] : [];
  const create = [
    'pr',
    'create',
    ...scope,
    '--base',
    base,
    '--title',
    msg.workflow.doiPrTitle,
    '--body',
    msg.workflow.doiPrBody(opts.conceptDoi, Boolean(process.env.GITHUB_ACTIONS)),
    '--head',
    branch,
  ];
  try {
    return { url: gh(create), sha };
  } catch (e) {
    // Reserving again before the DOI pull request merges reuses the draft, and `gh pr create`
    // refuses a second pull request for a branch, so return the open one.
    const existing = openPrUrl(repo, branch);
    if (existing) return { url: existing, sha };
    throw e;
  }
}

/** The `Journal checks` status {@link markDoiPrChecksSkipped} posts. */
export const doiPrStatus = {
  context: 'Journal checks',
  state: 'success',
  description: msg.workflow.doiPrChecksSkipped,
} as const;

/**
 * Posts a passing `Journal checks` commit status on `sha`, the commit that {@link openDoiPr}
 * pushed (it changes only myst.yml). GitHub does not run the checks on a pull request that a
 * workflow opens, and the merge rule requires this status. A later commit on the branch has no
 * status until the checks run on it.
 */
export function markDoiPrChecksSkipped(repo: string, sha: string): void {
  gh(['api', '--method', 'POST', `repos/${repo}/statuses/${sha}`, '--input', '-'], {
    input: JSON.stringify(doiPrStatus),
  });
}

/** The repo's default branch, the base every DOI or upgrade pull request targets. */
function defaultBranch(repo: string): string {
  return gh(['api', `repos/${repo}`, '--jq', '.default_branch']) || 'main';
}

/** `gh pr list` arguments for the open pull request from `branch` of this repo. A fork's pull
 *  request can come from a branch of the same name, so those are left out. */
function openPrQuery(branch: string): string[] {
  return [
    'pr',
    'list',
    '--head',
    branch,
    '--state',
    'open',
    '--json',
    'url,isCrossRepository',
    '--jq',
    '[.[] | select(.isCrossRepository | not)][0].url // empty',
  ];
}

/** The open pull request for `branch`, or null. */
function openPrUrl(repo: string | null, branch: string): string | null {
  try {
    return gh([...openPrQuery(branch), ...(repo ? ['--repo', repo] : [])]) || null;
  } catch {
    return null;
  }
}

/** Attaches the deposit files to the tag's GitHub release: they outlast the 30-day
 *  artifact retention, and the deposited bytes sit next to the tag. */
export function uploadReleaseAsset(repoRoot: string, tag: string, files: string[]): void {
  const repo = originRepo(repoRoot);
  const base = ['release', ...(repo ? ['--repo', repo] : [])];
  // Quiet: no release yet is the usual case, and the create below answers it.
  try {
    gh([...base, 'view', tag], { quiet: true });
  } catch {
    gh([...base, 'create', tag, '--title', tag, '--notes', msg.workflow.releaseNotes]);
  }
  gh([...base, 'upload', tag, ...files, '--clobber']);
}

/** A comment on the tagged commit after a deposit, published or draft. */
export function postCommitComment(repoRoot: string, sha: string, body: string): void {
  const repo = originRepo(repoRoot);
  if (!repo) return;
  gh(['api', `repos/${repo}/commits/${sha}/comments`, '-f', `body=${body}`]);
}

/** Opens a failure issue when publishing fails, labelled for the editors. */
export function openFailureIssue(repoRoot: string, title: string, body: string): void {
  const repo = originRepo(repoRoot);
  const base = ['issue', 'create', ...(repo ? ['--repo', repo] : [])];
  gh([...base, '--title', title, '--body', body, '--label', LABEL_ZENODO_FAILED]);
}

/** Whether gh can call GitHub: `GH_TOKEN` is set, else `gh auth token` has a login. */
export function ghLoggedIn(): boolean {
  if (process.env.GH_TOKEN) return true;
  try {
    return Boolean(gh(['auth', 'token'], { quiet: true }));
  } catch {
    return false;
  }
}

/** The real {@link CiBuildSource} for `oak release deposit`: git in the paper's clone, gh for the run. */
export const realCiBuildSource: CiBuildSource = {
  originRepo,
  tagCommit(paperRoot, tag) {
    try {
      return git(paperRoot, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`], {
        quiet: true,
      });
    } catch {
      return null;
    }
  },
  headSha(paperRoot) {
    return git(paperRoot, ['rev-parse', 'HEAD']);
  },
  commitTime(paperRoot, sha) {
    return Number(git(paperRoot, ['log', '-1', '--format=%ct', sha]));
  },
  trackedChanges(paperRoot) {
    return git(paperRoot, ['status', '--porcelain', '--untracked-files=no']) !== '';
  },
  pushRuns(repo, sha) {
    return apiList(
      `repos/${repo}/actions/runs?event=push&head_sha=${sha}`,
      '.workflow_runs[] | {id, path, event, headBranch: .head_branch, headSha: .head_sha, url: .html_url} | tojson',
    ).map((l) => JSON.parse(l) as CiRun);
  },
  jobs(repo, runId) {
    return apiList(
      `repos/${repo}/actions/runs/${runId}/jobs`,
      '.jobs[] | {name, status, conclusion, completedAt: .completed_at} | tojson',
    ).map((l) => JSON.parse(l) as CiJob);
  },
  download(repo, runId, name, dest) {
    gh(['run', 'download', String(runId), '--repo', repo, '--name', name, '--dir', dest]);
  },
};

/** Whether `tag` exists on `repo`; false also when GitHub cannot be read. */
function tagExists(repo: string, tag: string): boolean {
  try {
    gh(['api', `repos/${repo}/git/ref/tags/${tag}`, '--jq', '.ref'], { quiet: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * The real {@link ReleaseSource} for `oak release`: gh with the editor's login, git in the temporary
 * clone. A partial clone (`--filter=blob:none`) fetches only the files it reads.
 */
export const realReleaseSource: ReleaseSource = {
  tagCommit: realCiBuildSource.tagCommit,
  pushRuns: realCiBuildSource.pushRuns,
  jobs: realCiBuildSource.jobs,
  vTags(repo) {
    return apiList(`repos/${repo}/git/matching-refs/tags/v`, '.[].ref | ltrimstr("refs/tags/")');
  },
  clone(repo, tag) {
    const dir = mkdtempSync(join(tmpdir(), clonePrefix(repo, tag)));
    try {
      gh(['repo', 'clone', repo, dir, '--', '--filter=blob:none', '--quiet']);
    } catch (e) {
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
    return dir;
  },
  fetch(clone) {
    git(clone, ['fetch', '--quiet', '--tags', 'origin']);
  },
  head(clone) {
    const [sha = '', subject = ''] = git(clone, [
      'log',
      '-1',
      '--format=%H%x00%s',
      'origin/HEAD',
    ]).split('\0');
    return { sha, subject };
  },
  fileAt(clone, ref, path) {
    // ls-tree reads only trees, so a failed blob fetch below throws instead of reading as absent.
    if (!git(clone, ['ls-tree', '--name-only', ref, '--', path])) return null;
    return git(clone, ['show', `${ref}:${path}`]);
  },
  checkout(clone, ref) {
    git(clone, ['checkout', '--quiet', '--detach', ref]);
  },
  pushedHead(clone, branch) {
    let local: string;
    try {
      local = git(clone, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
        quiet: true,
      });
    } catch {
      return null;
    }
    const remote = git(clone, ['ls-remote', 'origin', `refs/heads/${branch}`]).split(/\s/)[0];
    return remote === local ? local : null;
  },
  openPr(repo, branch) {
    const line = gh([
      'pr',
      'list',
      '--repo',
      repo,
      '--head',
      branch,
      '--state',
      'open',
      '--json',
      'number,url,isCrossRepository',
      '--jq',
      '[.[] | select(.isCrossRepository | not)][0] // empty | "\\(.number) \\(.url)"',
    ]);
    if (!line) return null;
    const m = /^(\d+) (https:\/\/\S+)$/.exec(line);
    if (!m)
      throw new Error(
        `gh pr list printed ${JSON.stringify(line.slice(0, 80))}, not a pull request`,
      );
    return { number: Number(m[1]), url: m[2]! };
  },
  markChecksSkipped: markDoiPrChecksSkipped,
  allowsMergeCommit(repo) {
    return gh(['api', `repos/${repo}`, '--jq', '.allow_merge_commit']) === 'true';
  },
  merge(repo, pr, sha, method) {
    // With --repo, gh deletes only the remote branch.
    gh([
      'pr',
      'merge',
      String(pr),
      '--repo',
      repo,
      `--${method}`,
      '--match-head-commit',
      sha,
      '--delete-branch',
    ]);
    return gh([
      'pr',
      'view',
      String(pr),
      '--repo',
      repo,
      '--json',
      'mergeCommit',
      '--jq',
      '.mergeCommit.oid',
    ]);
  },
  createTag(repo, tag, sha) {
    try {
      gh(
        [
          'api',
          '--method',
          'POST',
          `repos/${repo}/git/refs`,
          '-f',
          `ref=refs/tags/${tag}`,
          '-f',
          `sha=${sha}`,
        ],
        { quiet: true },
      );
    } catch (e) {
      // Told apart by whether the tag exists now, not by GitHub's wording.
      if (tagExists(repo, tag)) throw new UserError(msg.workflow.releaseTagAppeared(tag, repo));
      const why = e instanceof Error ? e.message : String(e);
      throw new UserError(msg.workflow.releaseTagFailed(tag, repo, why));
    }
  },
  commitsBetween(clone, from, to) {
    return git(clone, ['log', '--oneline', `${from}..${to}`])
      .split('\n')
      .filter(Boolean);
  },
  releaseAssets(repo, tag) {
    try {
      return gh(
        ['release', 'view', tag, '--repo', repo, '--json', 'assets', '--jq', '.assets[].name'],
        {
          quiet: true,
        },
      )
        .split('\n')
        .filter(Boolean);
    } catch (e) {
      if (/release not found/i.test(e instanceof Error ? e.message : String(e))) return [];
      throw e;
    }
  },
};

/* --------------------------------------------------------------------------
 * For preview.ts: deploy-preview
 * ------------------------------------------------------------------------ */

/** The real pull request calls for `cmdDeployPreview` and `cmdPostChecks`. A sticky comment
 *  contains a hidden HTML marker, so a rerun edits it in place. */
export const realGhPr: GhPr = {
  sticky(repoRoot, prNumber, header, body) {
    // Throws on failure, so post-checks never reports a comment it did not post.
    const repo = originRepo(repoRoot);
    if (!repo) throw new Error(msg.workflow.noOriginRepo(repoRoot));
    const marker = msg.stickyMarker(header);
    let existingId = '';
    try {
      existingId =
        apiList(
          `repos/${repo}/issues/${prNumber}/comments`,
          `.[] | select(.body | startswith("${marker}")) | .id`,
        ).pop() ?? '';
    } catch {
      /* no comments or no read access: create one */
    }
    if (existingId) {
      gh(
        [
          'api',
          '--method',
          'PATCH',
          `repos/${repo}/issues/comments/${existingId}`,
          '-F',
          'body=@-',
        ],
        { input: body },
      );
    } else {
      gh(
        ['api', '--method', 'POST', `repos/${repo}/issues/${prNumber}/comments`, '-F', 'body=@-'],
        { input: body },
      );
    }
  },

  prHead(repo, pr) {
    return gh(['api', `repos/${assertRepoName(repo, '--repo')}/pulls/${pr}`, '--jq', '.head.sha']);
  },
};

/** Pinned: wrangler runs in the job that has the Cloudflare token. */
const WRANGLER_VERSION = '4.127.1';

/** The real Cloudflare Pages deployer for `cmdDeployPreview`: a wrangler direct upload, with the
 *  deployment URL read from its output. Any failure throws, and `cmdDeployPreview` falls back to
 *  an artifact link. */
export const realPagesDeployer: PagesDeployer = {
  async deploy(opts) {
    // stderr is not captured: captured text would join the error message that preview.ts posts
    // publicly, and wrangler's stderr names the account id.
    // The empty cwd keeps a `.npmrc` or `node_modules/wrangler` in the paper from choosing the
    // wrangler that runs.
    const cwd = mkdtempSync(join(tmpdir(), 'oak-wrangler-'));
    let out: string;
    try {
      out = execFileSync(
        'npx',
        [
          '--yes',
          `wrangler@${WRANGLER_VERSION}`,
          'pages',
          'deploy',
          resolve(opts.dir),
          `--project-name=${opts.projectName}`,
          `--branch=${opts.branch}`,
        ],
        {
          cwd,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'inherit'],
          env: {
            ...process.env,
            CLOUDFLARE_API_TOKEN: opts.apiToken,
            CLOUDFLARE_ACCOUNT_ID: opts.accountId,
          },
        },
      );
    } catch {
      throw new Error(msg.workflow.wranglerFailed);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
    const m = /https?:\/\/[^\s]*\.pages\.dev[^\s]*/.exec(out);
    if (!m) throw new Error(msg.workflow.wranglerNoUrl);
    return m[0];
  },
};

// For checks.ts: posts the journal check results as a Check Run and a commit status of the same
// name. Needs `checks: write` and `statuses: write`, so only the `workflow_run` job runs it.

export interface CheckRunPoster {
  create(repo: string, headSha: string, name: string, run: CheckRun): void;
}

/** The most changed files GitHub's compare API lists, all on its first page. */
export const COMPARE_FILES_MAX = 300;

/**
 * Files changed between `base` and `head`, from the compare API, or null when the list may be
 * incomplete: the lookup failed, or it reached {@link COMPARE_FILES_MAX}, and a gated file
 * could be among the files left out. `cmdPostChecks` passes `head` from
 * `github.event.workflow_run.head_sha`, which GitHub sets and the fork's artifact cannot. Never
 * throws: a failed lookup costs only the gated-files warning, never the posted results.
 */
export function changedFiles(repo: string, base: string, head: string): string[] | null {
  try {
    const out = gh(['api', `repos/${repo}/compare/${base}...${head}`, '--jq', '.files[].filename']);
    const files = out ? out.split('\n').filter(Boolean) : [];
    return files.length < COMPARE_FILES_MAX ? files : null;
  } catch {
    return null;
  }
}

/** GitHub's limit on a commit status description. */
const STATUS_DESCRIPTION_MAX = 140;

/** The commit status that repeats a Check Run's result under the same name. */
export function commitStatusFor(
  name: string,
  run: CheckRun,
): { context: string; state: CheckRun['conclusion']; description: string } {
  const description =
    run.title.length > STATUS_DESCRIPTION_MAX
      ? `${run.title.slice(0, STATUS_DESCRIPTION_MAX - 1)}…`
      : run.title;
  return { context: name, state: run.conclusion, description };
}

export const realCheckRun: CheckRunPoster = {
  create(repo, headSha, name, run) {
    const body = JSON.stringify({
      name,
      head_sha: headSha,
      status: 'completed',
      conclusion: run.conclusion,
      output: { title: run.title, summary: run.summary, annotations: run.annotations },
    });
    gh(['api', '--method', 'POST', `repos/${repo}/check-runs`, '--input', '-'], { input: body });
    // On a pull request a workflow opened, GitHub files the Check Run under the held run's check
    // suite, which the merge rule does not read; a commit status belongs to no suite.
    gh(['api', '--method', 'POST', `repos/${repo}/statuses/${headSha}`, '--input', '-'], {
      input: JSON.stringify(commitStatusFor(name, run)),
    });
  },
};

// For bootstrap.ts: creates and sets up repos through `gh api` and `git`. Each change reads the
// current state first, so a rerun is safe.

export const realProvisioner: Provisioner = {
  ownerType(owner) {
    return gh(['api', `users/${owner}`, '--jq', '.type']) === 'Organization'
      ? 'Organization'
      : 'User';
  },
  repoExists(repo) {
    return ghOk(['api', `repos/${repo}`]);
  },
  createRepo(repo, opts) {
    gh([
      'repo',
      'create',
      repo,
      opts.private ? '--private' : '--public',
      '--description',
      opts.description,
    ]);
  },
  defaultBranch(repo) {
    return gh(['api', `repos/${repo}`, '--jq', '.default_branch']);
  },
  setDefaultBranch(repo, branch) {
    gh(['api', '-X', 'PATCH', `repos/${repo}`, '-f', `default_branch=${branch}`]);
  },
  branchExists(repo, branch) {
    return ghOk(['api', `repos/${repo}/branches/${branch}`]);
  },
  seedBranch(repo, branch, sourceDir, message) {
    // Clone the empty repo through gh, so the remote and auth come from the user's gh
    // config, then copy in the rendered tree, commit and push.
    const tmp = mkdtempSync(join(tmpdir(), 'oak-seed-'));
    gh(['repo', 'clone', repo, tmp]);
    cpSync(sourceDir, tmp, { recursive: true });
    gitRaw(['checkout', '-B', branch], tmp);
    gitRaw(['add', '-A'], tmp);
    gitRaw([...BOT_ID, 'commit', '-m', message], tmp);
    gitRaw(['push', 'origin', `${branch}:${branch}`], tmp);
  },
  ingestReviewBranch(repo, opts) {
    assertIngestSource(opts.sourceUrl, opts.sourceRef);
    const tmp = mkdtempSync(join(tmpdir(), 'oak-ingest-'));
    gh(['repo', 'clone', repo, tmp]);
    gitRaw(['fetch', 'origin', 'main'], tmp);
    gitRaw(['fetch', opts.sourceUrl, opts.sourceRef], tmp);
    gitRaw(['checkout', '-B', 'review', 'origin/main'], tmp);
    gitRaw(['rm', '-rf', '.'], tmp);
    gitRaw(['checkout', 'FETCH_HEAD', '--', '.'], tmp);
    takeEngineManagedPaths(tmp, 'origin/main');
    gitRaw(['add', '-A'], tmp);
    gitRaw([...BOT_ID, 'commit', '-m', opts.message], tmp);
    gitRaw(['push', 'origin', 'review'], tmp);
  },
  prExists(repo, head) {
    try {
      return (
        Number(
          gh(['pr', 'list', '--repo', repo, '--head', head, '--json', 'number', '--jq', 'length']),
        ) > 0
      );
    } catch {
      return false;
    }
  },
  openPr(repo, opts) {
    return gh([
      'api',
      `repos/${repo}/pulls`,
      '--method',
      'POST',
      '--field',
      `title=${opts.title}`,
      '--field',
      `head=${opts.head}`,
      '--field',
      `base=${opts.base}`,
      '--field',
      `body=${opts.body}`,
      '--jq',
      '.html_url',
    ]);
  },
  grantTeamWrite(repo, team) {
    const [org, slug] = team.split('/');
    gh(['api', '-X', 'PUT', `orgs/${org}/teams/${slug}/repos/${repo}`, '-f', 'permission=push']);
  },
  teamId(team) {
    const [org, slug] = team.split('/');
    return Number(gh(['api', `orgs/${org}/teams/${slug}`, '--jq', '.id']));
  },
  rulesetExists(repo, name) {
    try {
      return (
        gh([
          'api',
          `repos/${repo}/rulesets`,
          '--paginate',
          '--jq',
          `.[] | select(.name=="${name}") | .id`,
        ]) !== ''
      );
    } catch {
      return false;
    }
  },
  createRuleset(repo, body) {
    gh(['api', '-X', 'POST', `repos/${repo}/rulesets`, '--input', '-'], {
      input: JSON.stringify(body),
    });
  },
  pagesEnabled(repo) {
    return ghOk(['api', `repos/${repo}/pages`]);
  },
  enablePages(repo) {
    gh(['api', '-X', 'POST', `repos/${repo}/pages`, '-f', 'build_type=workflow']);
  },
  homepage(repo) {
    return gh(['api', `repos/${repo}`, '--jq', '.homepage // empty']);
  },
  setHomepage(repo, url) {
    gh(['api', '-X', 'PATCH', `repos/${repo}`, '-f', `homepage=${url}`]);
  },
  actionsCanApprovePrs(repo) {
    return (
      gh([
        'api',
        `repos/${repo}/actions/permissions/workflow`,
        '--jq',
        '.can_approve_pull_request_reviews',
      ]) === 'true'
    );
  },
  allowActionsApprovePrs(repo) {
    // The PUT replaces the whole settings object, so the current default token permission is read
    // and sent back with it; leaving it out resets a journal's choice to 'read'.
    const current = gh([
      'api',
      `repos/${repo}/actions/permissions/workflow`,
      '--jq',
      '.default_workflow_permissions',
    ]);
    gh([
      'api',
      '-X',
      'PUT',
      `repos/${repo}/actions/permissions/workflow`,
      '-F',
      'can_approve_pull_request_reviews=true',
      '-f',
      `default_workflow_permissions=${current || 'read'}`,
    ]);
  },
  environmentExists(repo, name) {
    return ghOk(['api', `repos/${repo}/environments/${name}`]);
  },
  environmentReviewers(repo, name) {
    try {
      const out = gh([
        'api',
        `repos/${repo}/environments/${name}`,
        '--jq',
        '[.protection_rules[]? | select(.type == "required_reviewers") | ' +
          '.reviewers[]? | {type: .type, id: .reviewer.id}]',
      ]);
      const parsed: unknown = JSON.parse(out || '[]');
      return Array.isArray(parsed) ? (parsed as EnvironmentReviewer[]) : [];
    } catch {
      return [];
    }
  },
  upsertEnvironment(repo, name, reviewers) {
    // `--input`: an array of reviewer objects has no `--field` spelling.
    gh(['api', '-X', 'PUT', `repos/${repo}/environments/${name}`, '--input', '-'], {
      input: JSON.stringify({
        deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
        reviewers,
      }),
    });
  },
  customBranchPolicies(repo, env) {
    return (
      gh([
        'api',
        `repos/${repo}/environments/${env}`,
        '--jq',
        '.deployment_branch_policy.custom_branch_policies // false',
      ]) === 'true'
    );
  },
  branchPolicyExists(repo, env, name) {
    try {
      return (
        gh([
          'api',
          `repos/${repo}/environments/${env}/deployment-branch-policies`,
          '--jq',
          `.branch_policies[] | select(.name=="${name}") | .id`,
        ]) !== ''
      );
    } catch {
      return false;
    }
  },
  createBranchPolicy(repo, env, name, type) {
    gh([
      'api',
      '-X',
      'POST',
      `repos/${repo}/environments/${env}/deployment-branch-policies`,
      '--field',
      `name=${name}`,
      '--field',
      `type=${type}`,
    ]);
  },
  createLabel(repo, name, opts) {
    const args = ['label', 'create', name, '--repo', repo, '--force'];
    if (opts.color) args.push('--color', opts.color);
    if (opts.description) args.push('--description', opts.description);
    // `--force` updates a label that already exists, so an error here is a real failure.
    gh(args);
  },
  setSecret(repo, env, name, value) {
    // stdin: argv is world-readable in /proc.
    gh(['secret', 'set', name, '--repo', repo, '--env', env], { input: value });
  },
  secretNames(repo, env) {
    const args = ['secret', 'list', '--repo', repo, '--json', 'name', '--jq', '.[].name'];
    if (env) args.push('--env', env);
    try {
      return gh(args).split('\n').filter(Boolean);
    } catch {
      return [];
    }
  },
  deleteRepoSecret(repo, name) {
    gh(['secret', 'delete', name, '--repo', repo]);
  },
  repoVisibility(repo) {
    return gh(['api', `repos/${repo}`, '--jq', '.visibility']) === 'private' ? 'private' : 'public';
  },
  setRepoPublic(repo) {
    gh(['api', '-X', 'PATCH', `repos/${repo}`, '-F', 'private=false']);
  },
};

/* --------------------------------------------------------------------------
 * The gh login, clones, the newest release and the upgrade pull request
 * ------------------------------------------------------------------------ */

/** The authenticated gh user login (`gh api user`). */
export function authedUser(): string {
  return gh(['api', 'user', '--jq', '.login']);
}

/** `oak bootstrap`'s check that gh is installed and logged in, reported as a sentence. */
export function assertGhReady(): void {
  try {
    gh(['--version'], { quiet: true });
  } catch {
    throw new UserError(msg.bootstrap.ghMissing);
  }
  try {
    gh(['auth', 'status'], { quiet: true });
  } catch {
    throw new UserError(msg.bootstrap.ghNotAuthed);
  }
}

/** A full clone of `repo` into a temporary directory, for an upgrade. */
export function tempClone(repo: string): string {
  const tmp = mkdtempSync(join(tmpdir(), 'oak-upgrade-'));
  gh(['repo', 'clone', repo, tmp]);
  return tmp;
}

/** How long a cached journal clone at the tip of its default branch is used as it is before oak
 *  fetches the journal again. */
export const JOURNAL_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Where the journal settings for a local run came from, for the line oak prints about it. */
export type JournalCache =
  | { root: string; state: 'cloned' | 'updated' }
  | { root: string; state: 'reused'; ageMs: number }
  | { root: string; state: 'stale'; ageMs: number; why: string }
  | { root: string; state: 'pinned'; commit: string; fetched: boolean };

/** The journal commit that a paper pins is not on the journal's default branch. */
export class JournalCommitRefused extends UserError {}

/**
 * `journalRepo` cloned into `<paperRoot>/_build/journal/<owner>/<repo>`, or the copy already
 * there. With `pin`, the copy is at `pin.commit`, which must be on the journal's default branch;
 * without, at the tip of that branch, fetched again once older than
 * {@link JOURNAL_CACHE_MAX_AGE_MS} (DOCS.paperPreviewLocally).
 * Throws when `journalRepo` is not owner/name, when there is no copy and the clone fails, and
 * {@link JournalCommitRefused} when `pin.commit` is not on the default branch.
 */
export function cachedJournal(
  journalRepo: string,
  paperRoot: string,
  pin?: { commit: string; verb: msg.JournalVerb },
  now = Date.now(),
): JournalCache {
  assertRepoName(journalRepo, 'journal_repo in .github/actions/engine/pins.yml');
  const root = join(paperRoot, '_build', 'journal', ...journalRepo.split('/'));
  // Inside .git, so the journal's own files are exactly what was fetched.
  const stamp = join(root, '.git', 'oak-fetched');
  if (pin) {
    if (existsSync(stamp) && headOf(root) === pin.commit) {
      return { root, state: 'pinned', commit: pin.commit, fetched: false };
    }
    cloneJournalInto(root, journalRepo, (tmp) => {
      if (!onDefaultBranch(tmp, pin.commit)) {
        throw new JournalCommitRefused(
          msg.build.journalCommitUnreachable(pin.verb, journalRepo, pin.commit),
        );
      }
      git(tmp, ['checkout', '--quiet', '--detach', pin.commit]);
    });
    return { root, state: 'pinned', commit: pin.commit, fetched: true };
  }
  if (existsSync(stamp)) {
    const ageMs = now - statSync(stamp).mtimeMs;
    if (ageMs < JOURNAL_CACHE_MAX_AGE_MS) return { root, state: 'reused', ageMs };
    try {
      git(root, ['fetch', '--depth', '1', '--quiet', 'origin'], { quiet: true });
      git(root, ['reset', '--hard', '--quiet', 'FETCH_HEAD'], { quiet: true });
    } catch (err) {
      return { root, state: 'stale', ageMs, why: err instanceof Error ? err.message : String(err) };
    }
    writeFileSync(stamp, '');
    return { root, state: 'updated' };
  }
  cloneJournalInto(root, journalRepo);
  return { root, state: 'cloned' };
}

/** The commit checked out in `dir`, or undefined when it is not a git checkout. */
function headOf(dir: string): string | undefined {
  try {
    return git(dir, ['rev-parse', 'HEAD'], { quiet: true });
  } catch {
    return undefined;
  }
}

/**
 * Clones `journalRepo` beside `root` and renames it in, so only a complete clone sits at `root`.
 * With `checkout`, the clone has the default branch's whole history and no files, and `checkout`
 * picks the commit to check out; it may throw, and then nothing is left at `root`.
 */
function cloneJournalInto(
  root: string,
  journalRepo: string,
  checkout?: (tmp: string) => void,
): void {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(dirname(root), { recursive: true });
  const tmp = mkdtempSync(join(dirname(root), '.clone-'));
  // Plain git: journal repos are public, and an author may have no gh login.
  const url = `https://github.com/${journalRepo}.git`;
  try {
    if (checkout) {
      // Only the default branch: GitHub serves fork commits by hash, and none is in this clone.
      run('git', [
        'clone',
        '--filter=blob:none',
        '--single-branch',
        '--no-checkout',
        '--quiet',
        url,
        tmp,
      ]);
      checkout(tmp);
    } else {
      run('git', ['clone', '--depth', '1', '--quiet', url, tmp]);
    }
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
  renameSync(tmp, root);
  writeFileSync(join(root, '.git', 'oak-fetched'), '');
}

/** Whether `commit` is the tip of the branch checked out in the clone `dir`, or one of its
 *  ancestors. */
function onDefaultBranch(dir: string, commit: string): boolean {
  // Listed: a partial clone fetches from GitHub any commit looked up by hash, fork commits too.
  return git(dir, ['rev-list', 'HEAD'], { quiet: true }).split('\n').includes(commit);
}

/** The commit at the tip of `repo`'s default branch, for pins.yml's `journal_commit`. Plain git,
 *  as {@link cachedJournal}. */
export function defaultBranchCommit(repo: string): string {
  const url = `https://github.com/${assertRepoName(repo, 'journal_repo')}.git`;
  const sha = run('git', ['ls-remote', url, 'HEAD']).split(/\s/)[0] ?? '';
  if (!JOURNAL_COMMIT.test(sha)) throw new Error(`git ls-remote ${url} HEAD gave no commit`);
  return sha;
}

/** Whether GitHub reports `repo` as archived. Throws when the lookup fails. */
export function repoArchived(repo: string): boolean {
  return gh(['api', `repos/${repo}`, '--jq', '.archived'], { quiet: true }) === 'true';
}

/** `registry/papers.yml` on the default branch of `journalRepo`, or null when GitHub answers 404.
 *  Throws on any other failure. */
export function journalRegistryText(journalRepo: string): string | null {
  try {
    return gh(
      [
        'api',
        '-H',
        'Accept: application/vnd.github.raw',
        `repos/${journalRepo}/contents/registry/papers.yml`,
      ],
      { quiet: true },
    );
  } catch (e) {
    if (/HTTP 404/.test((e as { stderr?: string }).stderr ?? '')) return null;
    throw e;
  }
}

/** The newest stable release tag of `engineRepo` (`releases/latest` skips drafts and
 *  pre-releases), or null when GitHub answers 404. Throws when the release's `conformance.json`
 *  does not say `ok`: conformance publishes a release only then, and one published by hand is
 *  never a default target. Any other failure throws too. */
export function latestEngineRelease(engineRepo: string): string | null {
  let tag: string;
  try {
    tag = gh(['api', `repos/${engineRepo}/releases/latest`, '--jq', '.tag_name'], {
      quiet: true,
    });
  } catch (e) {
    if (/HTTP 404/.test((e as { stderr?: string }).stderr ?? '')) return null;
    throw e;
  }
  if (!tag) return null;
  let status = 'missing';
  try {
    const record = gh(
      ['release', 'download', tag, '-R', engineRepo, '-p', 'conformance.json', '-O', '-'],
      { quiet: true },
    );
    status = String((JSON.parse(record) as { status?: unknown }).status ?? 'missing');
  } catch {
    // No conformance.json, or not JSON: not a release that passed.
  }
  if (status !== 'ok') throw new UserError(msg.upgrade.latestNotPassed(engineRepo, tag, status));
  return tag;
}

/** Fetches only `refs/tags/<tag>` of `url` into the empty directory `dest` and checks it out.
 *  Naming the tag's full ref keeps a branch of the same name from standing in for the release. */
function fetchTag(url: string, tag: string, dest: string): void {
  run('git', ['-c', 'init.defaultBranch=main', 'init', '--quiet', dest]);
  const ref = `refs/tags/${tag}`;
  run('git', ['-C', dest, 'fetch', '--depth', '1', '--quiet', url, `${ref}:${ref}`]);
  run('git', ['-C', dest, 'checkout', '--quiet', ref]);
}

/** Fetches `engineRepo` at `tag` into the empty directory `dest`, for {@link handOff} in
 *  pinned.ts. Plain git, as {@link cachedJournal}: an author may have no gh login. */
export function cloneEngineTag(engineRepo: string, tag: string, dest: string): void {
  fetchTag(`https://github.com/${assertRepoName(engineRepo, 'engine_repo')}.git`, tag, dest);
}

/** The commit that `tag` points at in `engineRepo` (an annotated tag peeled), for pins.yml's
 *  `engine_commit`. Throws a {@link UserError} when the tag does not exist. */
export function remoteTagCommit(engineRepo: string, tag: string): string {
  const url = `https://github.com/${assertRepoName(engineRepo, 'engine_repo')}.git`;
  const ref = `refs/tags/${tag}`;
  const shas = new Map<string, string>();
  for (const line of run('git', ['ls-remote', '--tags', url, ref, `${ref}^{}`]).split('\n')) {
    const [sha, name] = line.split('\t');
    if (sha && name) shas.set(name, sha);
  }
  const commit = shas.get(`${ref}^{}`) ?? shas.get(ref);
  if (!commit) throw new UserError(msg.bootstrap.noEngineTag(engineRepo, tag));
  return commit;
}

/** The commit checked out in `dir`. */
export function headCommit(dir: string): string {
  return git(dir, ['rev-parse', 'HEAD']);
}

/** Fetches `engineRepo` at `tag` and returns its `templates/paper/` path, from which `oak
 *  upgrade` renders the paper's engine-managed files, and the commit that the tag points at, which
 *  becomes the paper's `engine_commit`. */
export function materializeTemplate(
  engineRepo: string,
  tag: string,
): { root: string; commit: string } {
  const tmp = mkdtempSync(join(tmpdir(), 'oak-tmpl-'));
  cloneEngineTag(engineRepo, tag, tmp);
  return { root: join(tmp, 'templates', 'paper'), commit: headCommit(tmp) };
}

/** The upgrade pull request: branch, commit as the bot, push, then open one or update the
 *  branch's open one, so running again for the same target keeps a single pull request. */
export const realUpgradePr: UpgradePr = {
  open(repoRoot, opts) {
    git(repoRoot, ['checkout', '-B', opts.branch]);
    git(repoRoot, ['add', ...opts.paths]);
    git(repoRoot, [...BOT_ID, 'commit', '-m', opts.title]);
    // Run `gh` inside the clone so it finds the repo from the remote: in CI the cwd is
    // already the repo, while a local `oak upgrade` works in a temporary clone.
    const cwd = repoRoot;
    const existing = gh(openPrQuery(opts.branch), { cwd }) || null;
    // The open pull request already has these changes.
    if (existing && sameTreeAsRemote(repoRoot, opts.branch))
      return { url: existing, action: 'current' };
    git(repoRoot, ['push', '-u', 'origin', opts.branch, '--force']);
    if (existing) {
      gh(['pr', 'edit', existing, '--title', opts.title, '--body', opts.body], { cwd });
      return { url: existing, action: 'updated' };
    }
    const create = ['pr', 'create', '--title', opts.title, '--body', opts.body];
    const url = gh([...create, '--head', opts.branch], { cwd });
    return { url, action: 'opened' };
  },
};

/** Whether `origin/<branch>` has the tree of HEAD. False when the branch is not on the remote. */
function sameTreeAsRemote(repoRoot: string, branch: string): boolean {
  try {
    git(repoRoot, ['fetch', '--quiet', 'origin', branch], { quiet: true });
  } catch {
    return false;
  }
  return (
    git(repoRoot, ['rev-parse', 'HEAD^{tree}']) ===
    git(repoRoot, ['rev-parse', 'FETCH_HEAD^{tree}'])
  );
}

/** A value from a YAML file in the test repo on the default branch, read through the
 *  Contents API, so no clone is needed. null when the file or the value is absent, or the
 *  token cannot read it; a YAML error throws (`parseYaml`). */
function committedYamlValue(repo: string, file: string, path: string[]): string | null {
  let content: string;
  try {
    content = gh(['api', `repos/${repo}/contents/${file}`, '--jq', '.content'], { quiet: true });
  } catch {
    return null; // no such file / no read access
  }
  if (!content) return null;
  // GitHub wraps base64 in newlines; Buffer ignores them.
  const text = Buffer.from(content, 'base64').toString('utf8');
  const value = parseYaml(text, `${repo}:${file}`).getIn(path);
  return value != null ? String(value) : null;
}

/** Branch names from a `git/matching-refs/heads/<prefix>` listing, without `refs/heads/`. */
function matchingHeadRefs(out: string): string[] {
  return out ? out.split('\n').map((r) => r.replace(/^refs\/heads\//, '')) : [];
}

/** Opens a pull request on `repo` from a new `branch` off main, whose one commit rewrites `file`
 *  with `edit`. Through the Contents API: no clone, so no git credentials needed in CI. Returns
 *  the pull request's number and head commit. */
function openOneFilePr(
  repo: string,
  branch: string,
  file: string,
  edit: (text: string) => string,
  wording: { commit: string; title: string; body: string },
): { number: number; headSha: string } {
  const mainSha = gh(['api', `repos/${repo}/git/ref/heads/main`, '--jq', '.object.sha']);
  gh([
    'api',
    '-X',
    'POST',
    `repos/${repo}/git/refs`,
    '-f',
    `ref=refs/heads/${branch}`,
    '-f',
    `sha=${mainSha}`,
  ]);
  const meta = JSON.parse(
    gh([
      'api',
      `repos/${repo}/contents/${file}?ref=${branch}`,
      '--jq',
      '{content: .content, sha: .sha}',
    ]),
  ) as { content: string; sha: string };
  // GitHub wraps base64 in \n; Buffer ignores them.
  const updated = edit(Buffer.from(meta.content, 'base64').toString('utf8'));
  gh([
    'api',
    '-X',
    'PUT',
    `repos/${repo}/contents/${file}`,
    '-f',
    `message=${wording.commit}`,
    '-f',
    `content=${Buffer.from(updated, 'utf8').toString('base64')}`,
    '-f',
    `sha=${meta.sha}`,
    '-f',
    `branch=${branch}`,
  ]);
  const url = gh([
    'pr',
    'create',
    '--repo',
    repo,
    '--base',
    'main',
    '--head',
    branch,
    '--title',
    wording.title,
    '--body',
    wording.body,
  ]);
  const number = Number(url.split('/').pop());
  const headSha = gh(['api', `repos/${repo}/git/ref/heads/${branch}`, '--jq', '.object.sha']);
  return { number, headSha };
}

/** The paper's engine pin, read and edited by {@link realConformanceGh}. */
const PAPER_PINS_FILE = '.github/actions/engine/pins.yml';

/** The real GitHub calls for `oak conformance`, run with the test repo's token (gh reads
 *  GH_TOKEN). Deleting something already gone is fine. */
export const realConformanceGh: ConformanceGh = {
  listOpenPrs(repo, label) {
    // `gh pr list --label` fails when the label does not exist yet: no pull requests.
    let out: string;
    try {
      out = gh(
        [
          'pr',
          'list',
          '--repo',
          repo,
          '--state',
          'open',
          '--label',
          label,
          '--json',
          'number,headRefName',
        ],
        { quiet: true },
      );
    } catch {
      return [];
    }
    if (!out) return [];
    return (JSON.parse(out) as { number: number; headRefName: string }[]).map((p) => ({
      number: p.number,
      headRef: p.headRefName,
    }));
  },
  closePr(repo, prNumber) {
    gh(['pr', 'close', String(prNumber), '--repo', repo]);
  },
  listBranches(repo, prefix) {
    // matching-refs returns refs whose name starts with the path ([] when none).
    const out = gh([
      'api',
      `repos/${repo}/git/matching-refs/heads/${prefix}`,
      '--paginate',
      '--jq',
      '.[].ref',
    ]);
    return matchingHeadRefs(out);
  },
  deleteBranch(repo, branch) {
    ghOk(['api', '-X', 'DELETE', `repos/${repo}/git/refs/heads/${branch}`], undefined, ABSENT_REF);
  },
  listTags(repo, marker) {
    // The API cannot filter by substring, so tags are listed and matched here.
    const out = gh(['api', `repos/${repo}/tags`, '--paginate', '--jq', '.[].name']);
    return out ? out.split('\n').filter((t) => t.includes(marker)) : [];
  },
  deleteTag(repo, tag) {
    ghOk(['api', '-X', 'DELETE', `repos/${repo}/git/refs/tags/${tag}`], undefined, ABSENT_REF);
  },
  labelPr(repo, prNumber, label) {
    gh(['pr', 'edit', String(prNumber), '--repo', repo, '--add-label', label]);
  },
  prHeadSha(repo, prNumber) {
    return gh([
      'pr',
      'view',
      String(prNumber),
      '--repo',
      repo,
      '--json',
      'headRefOid',
      '--jq',
      '.headRefOid',
    ]);
  },
  mergePr(repo, prNumber) {
    gh(['pr', 'merge', String(prNumber), '--repo', repo, '--merge', '--delete-branch']);
    return gh([
      'pr',
      'view',
      String(prNumber),
      '--repo',
      repo,
      '--json',
      'mergeCommit',
      '--jq',
      '.mergeCommit.oid',
    ]);
  },
  workflowRunsForCommit(repo, sha) {
    const out = gh([
      'api',
      `repos/${repo}/actions/runs?head_sha=${sha}`,
      '--jq',
      '[.workflow_runs[] | {id, name, status, conclusion, url: .html_url, event}]',
    ]);
    return out ? (JSON.parse(out) as import('./conformance.js').WorkflowRun[]) : [];
  },
  checkRunsForCommit(repo, sha) {
    const out = gh([
      'api',
      `repos/${repo}/commits/${sha}/check-runs`,
      '--jq',
      '[.check_runs[] | {name, conclusion, summary: .output.summary}]',
    ]);
    return out ? (JSON.parse(out) as import('./conformance.js').CheckRunRef[]) : [];
  },
  commitStatuses(repo, sha) {
    // The combined status keeps the newest status per context.
    const out = gh([
      'api',
      `repos/${repo}/commits/${sha}/status`,
      '--jq',
      '[.statuses[] | {context, state}]',
    ]);
    return out ? (JSON.parse(out) as import('./conformance.js').CommitStatusRef[]) : [];
  },
  openPreviewPr(repo, branch, marker) {
    return openOneFilePr(repo, branch, 'index.md', (text) => `${text}\n% conformance ${marker}\n`, {
      commit: msg.conformance.previewCommit(marker),
      title: msg.conformance.previewPrTitle(marker),
      body: msg.conformance.previewPrBody,
    });
  },
  listIssueComments(repo, prNumber) {
    // These pull requests stay far below a page of comments; `--paginate` would join the pages'
    // JSON arrays into invalid JSON.
    const out = gh(['api', `repos/${repo}/issues/${prNumber}/comments`, '--jq', '[.[].body]']);
    return out ? (JSON.parse(out) as string[]) : [];
  },
  openFailingChecksPr(repo, branch, marker, edition) {
    return openOneFilePr(
      repo,
      branch,
      'myst.yml',
      (text) => {
        const doc = parseYaml(text, `${repo}:myst.yml@${branch}`);
        doc.setIn(['project', 'options', 'oaktree-sapling', 'edition'], edition);
        return String(doc);
      },
      {
        commit: msg.conformance.failingChecks(marker),
        title: msg.conformance.failingChecks(marker),
        body: msg.conformance.failingChecksPrBody,
      },
    );
  },
  committedDoi(repo) {
    return committedYamlValue(repo, 'myst.yml', ['project', 'doi']);
  },
  committedPaperId(repo) {
    return committedYamlValue(repo, 'myst.yml', ['project', 'id']);
  },
  committedEngineVersion(repo) {
    return committedYamlValue(repo, PAPER_PINS_FILE, ['engine_version']);
  },
  committedJournalRepo(repo) {
    return committedYamlValue(repo, PAPER_PINS_FILE, ['journal_repo']);
  },
  commitComments(repo, sha) {
    const out = gh(['api', `repos/${repo}/commits/${sha}/comments`, '--jq', '[.[].body]']);
    return out ? (JSON.parse(out) as string[]) : [];
  },
  defaultBranchSha(repo) {
    return gh(['api', `repos/${repo}/git/ref/heads/main`, '--jq', '.object.sha']);
  },
  pushTag(repo, tag, sha) {
    gh([
      'api',
      '-X',
      'POST',
      `repos/${repo}/git/refs`,
      '-f',
      `ref=refs/tags/${tag}`,
      '-f',
      `sha=${sha}`,
    ]);
  },
  releaseAssets(repo, tag) {
    // `gh release view` fails when there is no release yet: no assets.
    try {
      const out = gh(
        ['release', 'view', tag, '-R', repo, '--json', 'assets', '--jq', '[.assets[].name]'],
        { quiet: true },
      );
      return out ? (JSON.parse(out) as string[]) : [];
    } catch {
      return [];
    }
  },
  deleteRelease(repo, tag) {
    // `--cleanup-tag` also deletes the tag. A missing release is fine.
    ghOk(['release', 'delete', tag, '-R', repo, '-y', '--cleanup-tag']);
  },

  // --- a pull request from a fork and its preview (optional) ---
  sweepForkBranches(forkRepo, forkToken, prefix) {
    // Remove branches a crashed run left on the fork, as on the test repo, with the
    // fork's token.
    const out = ghAs(forkToken, [
      'api',
      `repos/${forkRepo}/git/matching-refs/heads/${prefix}`,
      '--jq',
      '.[].ref',
    ]);
    const branches = matchingHeadRefs(out);
    for (const branch of branches) {
      ghOkAs(
        forkToken,
        ['api', '-X', 'DELETE', `repos/${forkRepo}/git/refs/heads/${branch}`],
        ABSENT_REF,
      );
    }
    return branches;
  },
  openForkPr(baseRepo, forkRepo, forkToken, branch, tag, marker) {
    // Off the test repo's main: a pull request that conflicts with it starts no workflow.
    const forkOwner = forkRepo.split('/')[0];
    const headSha = gh(['api', `repos/${baseRepo}/git/ref/heads/main`, '--jq', '.object.sha']);
    ghAs(forkToken, [
      'api',
      '-X',
      'POST',
      `repos/${forkRepo}/git/refs`,
      '-f',
      `ref=refs/heads/${branch}`,
      '-f',
      `sha=${headSha}`,
    ]);

    const meta = JSON.parse(
      ghAs(forkToken, [
        'api',
        `repos/${forkRepo}/contents/${PAPER_PINS_FILE}?ref=${branch}`,
        '--jq',
        '{content: .content, sha: .sha}',
      ]),
    ) as { content: string; sha: string };
    const doc = parseYaml(
      Buffer.from(meta.content, 'base64').toString('utf8'),
      `${forkRepo}:${PAPER_PINS_FILE}@${branch}`,
    );
    // `main` already pins `tag` and its commit, since the push-main path merged the upgrade.
    // Writing the version again adds the commit that the pull request needs.
    doc.set('engine_version', tag);
    const updated = Buffer.from(String(doc), 'utf8').toString('base64');
    ghAs(forkToken, [
      'api',
      '-X',
      'PUT',
      `repos/${forkRepo}/contents/${PAPER_PINS_FILE}`,
      '-f',
      `message=${msg.conformance.forkPreviewCommit(marker, tag)}`,
      '-f',
      `content=${updated}`,
      '-f',
      `sha=${meta.sha}`,
      '-f',
      `branch=${branch}`,
    ]);

    // Open the pull request on the test repo with the main token; `--head owner:branch`
    // names the fork's branch.
    const url = gh([
      'pr',
      'create',
      '--repo',
      baseRepo,
      '--base',
      'main',
      '--head',
      `${forkOwner}:${branch}`,
      '--title',
      msg.conformance.forkPreviewPrTitle(marker),
      '--body',
      msg.conformance.forkPreviewPrBody,
    ]);
    const number = Number(url.split('/').pop());
    // Read the fork branch's head again: the PUT moved it.
    const postSha = ghAs(forkToken, [
      'api',
      `repos/${forkRepo}/git/ref/heads/${branch}`,
      '--jq',
      '.object.sha',
    ]);
    return { number, headSha: postSha };
  },
  deleteForkBranch(forkRepo, forkToken, branch) {
    ghOkAs(
      forkToken,
      ['api', '-X', 'DELETE', `repos/${forkRepo}/git/refs/heads/${branch}`],
      ABSENT_REF,
    );
  },
  approveWorkflowRun(repo, runId) {
    // First-time-contributor approval is on the test repo, so it uses the main token. Fork runs
    // are not always held.
    ghOk(
      ['api', '-X', 'POST', `repos/${repo}/actions/runs/${runId}/approve`],
      undefined,
      NOT_GATED,
    );
  },
};
