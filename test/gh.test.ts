/**
 * gh.ts runs commands, so these check the arguments it passes: no secret in argv, no captured
 * stderr where it would be posted, and validation before `git fetch`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertCodeOwner,
  assertEditionFlag,
  assertIngestSource,
  assertRepoName,
  cachedJournal,
  cloneEngineTag,
  currentRepo,
  changedFiles,
  apiList,
  COMPARE_FILES_MAX,
  labelChildOutput,
  openDoiPr,
  doiPrStatus,
  markDoiPrChecksSkipped,
  realConformanceGh,
  realGitContext,
  realGhPr,
  realPagesDeployer,
  realProvisioner,
  tempClone,
  uploadReleaseAsset,
  commitStatusFor,
} from '../src/gh.js';
import { UserError } from '../src/messages.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = (f: string) => readFileSync(join(import.meta.dirname, '..', 'src', f), 'utf8');

/** Comments quote what a rule forbids, so the source is checked with comments removed. */
const codeOnly = (s: string) =>
  s
    .split('\n')
    .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
    .join('\n');

describe('assertIngestSource', () => {
  it('accepts the shapes an editor actually pastes', () => {
    for (const url of [
      'https://github.com/owner/repo',
      'https://github.com/owner/repo.git',
      'https://github.com/owner/repo/',
      'git@github.com:owner/repo.git',
      'https://github.com/some-org/paper_2026.v2',
    ]) {
      expect(() => assertIngestSource(url, 'main')).not.toThrow();
    }
    for (const ref of ['main', 'v1.0.0', 'feature/thing', 'a1b2c3d4', 'release_2026']) {
      expect(() => assertIngestSource('https://github.com/o/r', ref)).not.toThrow();
    }
  });

  it('refuses a ref that git would read as an option', () => {
    expect(() =>
      assertIngestSource('https://github.com/o/r', '--upload-pack=touch /tmp/pwned'),
    ).toThrow(UserError);
    expect(() => assertIngestSource('https://github.com/o/r', '-o')).toThrow(UserError);
  });

  it('refuses ext:: and other transports that spell the same thing', () => {
    for (const url of [
      'ext::sh -c "touch /tmp/pwned"',
      'file:///tmp/evil',
      'ssh://evil.example/repo',
      'https://evil.example/owner/repo',
      '--upload-pack=id',
    ]) {
      expect(() => assertIngestSource(url, 'main')).toThrow(UserError);
    }
  });

  it('refuses a URL carrying credentials', () => {
    expect(() => assertIngestSource('https://user:tok@github.com/o/r', 'main')).toThrow(UserError);
  });

  it('refuses a ref that could climb out of the ref namespace', () => {
    expect(() => assertIngestSource('https://github.com/o/r', '../../etc/passwd')).toThrow(
      UserError,
    );
  });

  it('is a UserError, so it reaches the editor as a sentence and not a stack', () => {
    try {
      assertIngestSource('ext::sh -c id', 'main');
      expect.unreachable('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(UserError);
      expect((e as Error).message).toContain('--from');
    }
  });
});

describe('assertRepoName', () => {
  it('accepts owner/name', () => {
    for (const ok of ['Open-Scholar-Nexus/oaktree-sapling', 'acme/acme.github.io', 'a/b_c.d'])
      expect(assertRepoName(ok, '--repo')).toBe(ok);
  });

  it('refuses a value that is a path or an option', () => {
    for (const bad of [
      '../..',
      'a/..',
      'a/.',
      './a',
      '-o/x',
      'a.b/c',
      'a/b/c',
      'a',
      `${'o'.repeat(40)}/x`,
    ])
      expect(() => assertRepoName(bad, '--repo'), bad).toThrow(UserError);
  });

  it('keeps cachedJournal inside _build/journal', () => {
    expect(() => cachedJournal('../..', '/nonexistent-paper')).toThrow(UserError);
  });
});

describe('assertCodeOwner and assertEditionFlag', () => {
  it('accepts @user, @org/team and a plain edition id', () => {
    for (const ok of ['@octocat', '@Open-Scholar-Nexus/editors', '@org/team_2'])
      expect(assertCodeOwner(ok)).toBe(ok);
    for (const ok of ['2026', 'seedling', 'v1.special_issue-2'])
      expect(assertEditionFlag(ok)).toBe(ok);
  });

  it('refuses an owner that is not a GitHub user or team', () => {
    for (const bad of [
      '@bad owner',
      'octocat',
      '@-octocat',
      `@${'o'.repeat(40)}`,
      '@org/',
      '@org/team/x',
      '@${X}',
      '',
    ])
      expect(() => assertCodeOwner(bad), bad).toThrow(UserError);
  });

  it('refuses an edition that is a path or carries shell syntax', () => {
    for (const bad of ['../evil', '../../escaped', 'a/b', '.hidden', '${X}', '-x', ''])
      expect(() => assertEditionFlag(bad), bad).toThrow(UserError);
  });
});

/** Source checks, as in release-resolution.test.ts: these paths need a real token to run. */
describe('gh.ts argument vectors', () => {
  it('never passes a secret value in argv', () => {
    const src = SRC('gh.ts');
    const setSecret = /setSecret\([^)]*\)\s*\{([\s\S]*?)\n  \},/.exec(src);
    expect(setSecret, 'setSecret not found; this lint needs updating').toBeTruthy();
    expect(codeOnly(setSecret![1])).not.toContain('--body');
    expect(codeOnly(setSecret![1])).toContain('input:');
  });

  it('does not put a captured child stderr into the preview comment', () => {
    const deploy = /deploy\(opts\)\s*\{([\s\S]*?)\n  \},/.exec(SRC('gh.ts'));
    expect(deploy, 'realPagesDeployer.deploy not found').toBeTruthy();
    expect(codeOnly(deploy![1])).toContain("stdio: ['ignore', 'pipe', 'inherit']");
  });

  it('validates the ingest source before git sees it', () => {
    const src = SRC('gh.ts');
    const fetchLine = src.indexOf("gitRaw(['fetch', opts.sourceUrl, opts.sourceRef]");
    const guardLine = src.indexOf('assertIngestSource(opts.sourceUrl, opts.sourceRef)');
    expect(guardLine).toBeGreaterThan(-1);
    expect(fetchLine).toBeGreaterThan(-1);
    expect(guardLine).toBeLessThan(fetchLine);
  });
});

describe('labelChildOutput', () => {
  it('names the tool on every line and drops blanks', () => {
    expect(labelChildOutput('git', 'a\n\nb')).toBe('  [git] a\n  [git] b');
  });
});

/* --------------------------------------------------------------------------
 * The arguments that the real calls build, with `git` and `gh` replaced.
 * ------------------------------------------------------------------------ */

const child = vi.hoisted(() => ({
  calls: [] as Array<{ tool: string; args: string[]; input?: string }>,
  respond: (_args: string[]) => ({ status: 0, stdout: '', stderr: '' }),
}));

vi.mock('node:child_process', () => {
  const call = (tool: string, args: string[], opts?: { input?: string }) => {
    child.calls.push({ tool, args, input: opts?.input });
    const r = child.respond(args);
    return { status: r.status ?? 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  return {
    spawnSync: (tool: string, args: string[], opts?: { input?: string }) => call(tool, args, opts),
    execFileSync: (tool: string, args: string[], opts?: { input?: string }) => {
      const r = call(tool, args, opts);
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout;
    },
  };
});

/** The recorded `gh` invocation whose first two arguments are `first`/`second`. */
const ghCall = (first: string, second?: string) =>
  child.calls.find(
    (c) => c.tool === 'gh' && c.args[0] === first && (second === undefined || c.args[1] === second),
  );

const argAfter = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe('openDoiPr', () => {
  /** Every command the passing path runs; `over` replaces one answer. */
  const answers =
    (over: (args: string[]) => { status: number; stdout?: string; stderr?: string } | null) =>
    (args: string[]) => {
      const custom = over(args);
      if (custom)
        return { status: custom.status, stdout: custom.stdout ?? '', stderr: custom.stderr ?? '' };
      if (args.includes('rev-parse')) return { status: 0, stdout: 'abc123', stderr: '' };
      if (args.includes('get-url'))
        return { status: 0, stdout: 'https://github.com/o/r.git', stderr: '' };
      if (args[0] === 'api') return { status: 0, stdout: 'main', stderr: '' };
      if (args[0] === 'pr' && args[1] === 'create')
        return { status: 0, stdout: 'https://github.com/o/r/pull/7', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };

  beforeEach(() => {
    child.calls.length = 0;
    child.respond = answers(() => null);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('names the paper repo, since its git calls are -C and gh reads the cwd', () => {
    openDoiPr('/elsewhere/paper', { conceptDoi: '10.5072/zenodo.5' });
    expect(argAfter(ghCall('pr', 'create')!.args, '--repo')).toBe('o/r');
  });

  it('targets the default branch', () => {
    openDoiPr('/elsewhere/paper', { conceptDoi: '10.5072/zenodo.5' });
    expect(argAfter(ghCall('pr', 'create')!.args, '--base')).toBe('main');
  });

  it('refuses when HEAD carries commits the base does not', () => {
    child.respond = answers((args) =>
      args.includes('merge-base') ? { status: 1, stderr: '' } : null,
    );
    expect(() => openDoiPr('/paper', { conceptDoi: '10.5072/zenodo.5' })).toThrow(UserError);
    expect(ghCall('pr', 'create'), 'no PR is opened from a diverged HEAD').toBeUndefined();
  });

  it('returns the commit it pushed', () => {
    expect(openDoiPr('/paper', { conceptDoi: '10.5072/zenodo.5' }).sha).toBe('abc123');
  });

  it('opened by a workflow, the body says why the checks wait', () => {
    vi.stubEnv('GITHUB_ACTIONS', 'true');
    openDoiPr('/paper', { conceptDoi: '10.5072/zenodo.5' });
    const body = argAfter(ghCall('pr', 'create')!.args, '--body')!;
    expect(body).toContain('10.5072/zenodo.5');
    expect(body).toContain('<details>');
  });

  it('opened from an editor, whose pull request runs its checks, the body only names the DOI', () => {
    vi.stubEnv('GITHUB_ACTIONS', '');
    openDoiPr('/paper', { conceptDoi: '10.5072/zenodo.5' });
    const body = argAfter(ghCall('pr', 'create')!.args, '--body')!;
    expect(body).toContain('10.5072/zenodo.5');
    expect(body).not.toContain('<details>');
  });

  it('a second prepare returns the pull request the first one opened', () => {
    child.respond = answers((args) => {
      if (args[0] === 'pr' && args[1] === 'create')
        return { status: 1, stderr: 'a pull request for branch "zenodo-doi" already exists' };
      if (args[0] === 'pr' && args[1] === 'list')
        return { status: 0, stdout: 'https://github.com/o/r/pull/7' };
      return null;
    });
    expect(openDoiPr('/paper', { conceptDoi: '10.5072/zenodo.5' })).toEqual({
      url: 'https://github.com/o/r/pull/7',
      sha: 'abc123',
    });
  });

  it("never takes a fork's pull request from a branch of the same name", () => {
    child.respond = answers((args) =>
      args[0] === 'pr' && args[1] === 'create' ? { status: 1, stderr: 'already exists' } : null,
    );
    try {
      openDoiPr('/paper', { conceptDoi: '10.5072/zenodo.5' });
    } catch {
      /* the fake answers the lookup with nothing */
    }
    const list = ghCall('pr', 'list')!.args;
    expect(argAfter(list, '--json')).toContain('isCrossRepository');
    expect(argAfter(list, '--jq')).toContain('select(.isCrossRepository | not)');
  });
});

describe('markDoiPrChecksSkipped', () => {
  it('posts the skipped Journal checks status on the given commit', () => {
    child.calls.length = 0;
    child.respond = () => ({ status: 0, stdout: '', stderr: '' });
    markDoiPrChecksSkipped('o/r', 'abc123');
    const status = child.calls.find((c) => c.tool === 'gh')!;
    expect(status.args).toContain('repos/o/r/statuses/abc123');
    expect(JSON.parse(status.input!)).toEqual(doiPrStatus);
  });
});

describe('uploadReleaseAsset', () => {
  it('creates a missing release without printing the probe failure', () => {
    child.calls.length = 0;
    child.respond = (args) =>
      args[0] === 'release' && args.includes('view')
        ? { status: 1, stdout: '', stderr: 'release not found' }
        : { status: 0, stdout: 'https://github.com/o/r.git', stderr: '' };
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      uploadReleaseAsset('/paper', 'v1.0.0', ['paper.pdf']);
      const printed = write.mock.calls.map((c) => String(c[0])).join('');
      expect(printed).not.toContain('release not found');
    } finally {
      write.mockRestore();
    }
    expect(child.calls.some((c) => c.args[0] === 'release' && c.args.includes('create'))).toBe(
      true,
    );
  });
});

describe('the tolerant probes tell absent from forbidden', () => {
  beforeEach(() => {
    child.calls.length = 0;
  });

  it('treats a 404 DELETE as already gone', () => {
    child.respond = () => ({ status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' });
    expect(() => realConformanceGh.deleteBranch('o/r', 'cert-1')).not.toThrow();
  });

  it('refuses to report a teardown a 403 prevented', () => {
    child.respond = () => ({ status: 1, stdout: '', stderr: 'gh: Forbidden (HTTP 403)' });
    expect(() => realConformanceGh.deleteBranch('o/r', 'cert-1')).toThrow(/403/);
  });

  it('treats an absent tag as already gone, which the refs API answers with 422', () => {
    // `DELETE /git/refs/tags/x` on a missing ref answers 422 "Reference does not exist", not
    // 404, and every conformance run deletes a deposit tag that may not exist.
    child.respond = () => ({
      status: 1,
      stdout: '',
      stderr: 'gh: Reference does not exist (HTTP 422)',
    });
    expect(() => realConformanceGh.deleteTag('o/r', 'v9.9.9')).not.toThrow();
  });

  it('still refuses a 422 that is not an absent ref', () => {
    child.respond = () => ({ status: 1, stdout: '', stderr: 'gh: Validation failed (HTTP 422)' });
    expect(() => realConformanceGh.deleteTag('o/r', 'v9.9.9')).toThrow(/422/);
  });

  it('approving a run that needs no approval does nothing, though GitHub answers 403', () => {
    // Fork runs are not always held for approval, so this is the usual case.
    child.respond = () => ({
      status: 1,
      stdout: '',
      stderr: 'gh: This workflow run is not waiting for approval (HTTP 403)',
    });
    expect(() => realConformanceGh.approveWorkflowRun('o/r', 9)).not.toThrow();
  });

  it('but a 403 about anything else still throws', () => {
    child.respond = () => ({
      status: 1,
      stdout: '',
      stderr: 'gh: Resource not accessible by integration (HTTP 403)',
    });
    expect(() => realConformanceGh.approveWorkflowRun('o/r', 9)).toThrow(/403/);
  });

  it('every ref delete accepts it', () => {
    child.respond = () => ({
      status: 1,
      stdout: '',
      stderr: 'gh: Reference does not exist (HTTP 422)',
    });
    expect(() => realConformanceGh.deleteBranch('o/r', 'cert-1')).not.toThrow();
    expect(() => realConformanceGh.deleteForkBranch('f/r', 't', 'cert-1')).not.toThrow();
  });
});

describe('list endpoints paginate', () => {
  beforeEach(() => {
    child.calls.length = 0;
    child.respond = () => ({ status: 0, stdout: '', stderr: '' });
  });

  it('the ruleset lookup', () => {
    realProvisioner.rulesetExists('o/r', 'protect-main');
    expect(ghCall('api')!.args).toContain('--paginate');
  });

  it('the cert- branch listing', () => {
    realConformanceGh.listBranches('o/r', 'cert-');
    expect(ghCall('api')!.args).toContain('--paginate');
  });
});

describe('apiList', () => {
  beforeEach(() => {
    child.calls.length = 0;
  });

  it('reads every page and returns one entry per printed line', () => {
    child.respond = () => ({ status: 0, stdout: 'a\n\n b \nc\n', stderr: '' });
    expect(apiList('repos/o/r/tags', '.[].name')).toEqual(['a', 'b', 'c']);
    expect(ghCall('api')!.args).toEqual([
      'api',
      'repos/o/r/tags',
      '--paginate',
      '--jq',
      '.[].name',
    ]);
  });
});

describe('changedFiles (the gated-files warning)', () => {
  beforeEach(() => {
    child.calls.length = 0;
  });

  it('lists the files GitHub compares', () => {
    child.respond = () => ({ status: 0, stdout: 'index.md\n.github/x.yml\n', stderr: '' });
    expect(changedFiles('o/r', 'main', 'abc')).toEqual(['index.md', '.github/x.yml']);
  });

  it('is null at the compare limit, past which a gated file could be left out', () => {
    const many = Array.from({ length: COMPARE_FILES_MAX }, (_, i) => `f${i}`).join('\n');
    child.respond = () => ({ status: 0, stdout: many, stderr: '' });
    expect(changedFiles('o/r', 'main', 'abc')).toBeNull();
  });

  it('is null when the lookup fails', () => {
    child.respond = () => ({ status: 1, stdout: '', stderr: 'HTTP 404' });
    expect(changedFiles('o/r', 'main', 'abc')).toBeNull();
  });
});

describe('realGhPr.sticky', () => {
  it('throws rather than report a comment it did not post', () => {
    child.calls.length = 0;
    child.respond = () => ({ status: 1, stdout: '', stderr: 'fatal: no such remote' });
    expect(() => realGhPr.sticky('.', '3', 'header', 'body')).toThrow();
  });

  it('edits the last marked comment when pages hold more than one', () => {
    child.calls.length = 0;
    child.respond = (args) => {
      if (args.includes('get-url'))
        return { status: 0, stdout: 'https://github.com/o/r.git', stderr: '' };
      if (args.includes('--paginate')) return { status: 0, stdout: '11\n22\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    realGhPr.sticky('.', '3', 'header', 'body');
    expect(ghCall('api', '--method')!.args).toContain('repos/o/r/issues/comments/22');
  });
});

describe('realGhPr.prHead', () => {
  it('asks for the pull request head commit', () => {
    child.calls.length = 0;
    child.respond = () => ({ status: 0, stdout: 'f'.repeat(40), stderr: '' });
    expect(realGhPr.prHead('o/r', '7')).toBe('f'.repeat(40));
    expect(ghCall('api')!.args.slice(0, 2)).toEqual(['api', 'repos/o/r/pulls/7']);
  });

  it('refuses a repo that is not owner/name before gh sees it', () => {
    child.calls.length = 0;
    expect(() => realGhPr.prHead('--jq', '7')).toThrow(UserError);
    expect(child.calls).toHaveLength(0);
  });
});

describe('realGitContext.fetchCommit', () => {
  it('refuses anything but a full commit id before git sees it', async () => {
    child.calls.length = 0;
    await expect(realGitContext.fetchCommit('/journal', '--upload-pack=x')).rejects.toThrow(
      'not a full commit id',
    );
    expect(child.calls).toHaveLength(0);
  });
});

describe('the preview deploy pins wrangler', () => {
  it('runs a pinned version, not whatever npm serves into a token-bearing process', async () => {
    child.calls.length = 0;
    child.respond = () => ({ status: 0, stdout: 'https://abc.pages.dev', stderr: '' });
    await realPagesDeployer.deploy({
      dir: '_build/site',
      projectName: 'p',
      branch: 'b',
      apiToken: 't',
      accountId: 'a',
    });
    const npx = child.calls.find((c) => c.tool === 'npx')!;
    expect(npx.args.some((a) => /^wrangler@\d+\.\d+\.\d+$/.test(a))).toBe(true);
    expect(npx.args, 'a floating wrangler is not pinned').not.toContain('wrangler');
  });
});

describe('a repo, owner or tag GitHub does not have is a UserError', () => {
  beforeEach(() => {
    child.calls.length = 0;
  });

  it('realProvisioner.ownerType names the owner', () => {
    child.respond = () => ({ status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' });
    expect(() => realProvisioner.ownerType('nobody')).toThrow(UserError);
    expect(() => realProvisioner.ownerType('nobody')).toThrow('"nobody"');
  });

  it('tempClone names the repo', () => {
    child.respond = () => ({
      status: 1,
      stdout: '',
      stderr: "GraphQL: Could not resolve to a Repository with the name 'o/nope'. (repository)",
    });
    expect(() => tempClone('o/nope')).toThrow(UserError);
  });

  it('cloneEngineTag names the tag', () => {
    child.respond = (args) =>
      args.includes('fetch')
        ? { status: 128, stdout: '', stderr: "fatal: couldn't find remote ref refs/tags/v9.9.9" }
        : { status: 0, stdout: '', stderr: '' };
    expect(() => cloneEngineTag('o/engine', 'v9.9.9', '/nonexistent')).toThrow(
      'o/engine has no tag v9.9.9',
    );
  });

  it('keeps any other failure as it is', () => {
    child.respond = () => ({ status: 1, stdout: '', stderr: 'gh: Forbidden (HTTP 403)' });
    let err: unknown;
    try {
      realProvisioner.ownerType('o');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(UserError);
  });
});

describe('realProvisioner.createLabel', () => {
  it('does not swallow a refusal, since --force already covers the label existing', () => {
    child.calls.length = 0;
    child.respond = () => ({ status: 1, stdout: '', stderr: 'gh: Forbidden (HTTP 403)' });
    expect(() =>
      realProvisioner.createLabel('o/r', 'zenodo-publish-failed', { color: 'b60205' }),
    ).toThrow();
    expect(ghCall('label', 'create')!.args, 'the create is idempotent on its own').toContain(
      '--force',
    );
  });
});

describe('commitStatusFor: the Journal checks result as a commit status', () => {
  const run = (title: string, conclusion: 'success' | 'failure' = 'success') => ({
    conclusion,
    title,
    summary: 'table',
    annotations: [],
  });

  it('carries the name, the conclusion and the title', () => {
    expect(commitStatusFor('Journal checks', run('2 of 3 checks passed', 'failure'))).toEqual({
      context: 'Journal checks',
      state: 'failure',
      description: '2 of 3 checks passed',
    });
  });

  it("cuts the title to GitHub's 140 characters", () => {
    const description = commitStatusFor('Journal checks', run('x'.repeat(200))).description;
    expect(description).toHaveLength(140);
    expect(description.endsWith('…')).toBe(true);
  });
});

describe('currentRepo', () => {
  beforeEach(() => {
    child.respond = (args) =>
      args.slice(2).join(' ') === 'remote get-url origin'
        ? { status: 0, stdout: 'git@github.com:acme/from-origin.git\n', stderr: '' }
        : { status: 1, stdout: '', stderr: '' };
  });
  afterEach(() => vi.unstubAllEnvs());

  it('takes --repo, then GITHUB_REPOSITORY, then the origin remote of the checkout', () => {
    vi.stubEnv('GITHUB_REPOSITORY', 'acme/from-env');
    expect(currentRepo('acme/flag', '/paper')).toBe('acme/flag');
    expect(currentRepo(undefined, '/paper')).toBe('acme/from-env');
    vi.stubEnv('GITHUB_REPOSITORY', '');
    expect(currentRepo(undefined, '/paper')).toBe('acme/from-origin');
  });

  it('is null without a checkout when --repo and GITHUB_REPOSITORY are unset', () => {
    vi.stubEnv('GITHUB_REPOSITORY', '');
    expect(currentRepo(undefined)).toBeNull();
  });

  it('refuses a value that is not owner/name, naming where it came from', () => {
    expect(() => currentRepo('../..')).toThrow('--repo takes');
    expect(() => currentRepo('')).toThrow('--repo takes');
    vi.stubEnv('GITHUB_REPOSITORY', '-h/x');
    expect(() => currentRepo(undefined)).toThrow('GITHUB_REPOSITORY takes');
  });
});
