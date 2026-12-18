/**
 * `oak upgrade`, with fakes for gh and git: computeDrift lists the engine-managed files that
 * differ from the template (a changed template, a file edited in the repo, code owners that
 * the journal added) and the files that the target template does not ship; a run sets the
 * version and overwrites the files that differ; --files-only leaves the version; an up-to-date
 * repo gets no pull request; picking the newest release; the minimum engine version that the
 * workflows declare; the journal commit pinned with the engine; and --all over a journal's
 * registry.
 */
import { describe, it, expect } from 'vitest';
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  cpSync,
  existsSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import {
  renderCodeowners,
  codeownersColumns,
  renderPaperTemplate,
  renderLaunchersMetadata,
  type TemplateAnswers,
} from '../src/bootstrap.js';
import {
  computeDrift,
  extraEngineManagedFiles,
  readAnswers,
  cmdUpgrade,
  cmdUpgradeAll,
  type UpgradeAllDeps,
  type UpgradePr,
  type UpgradeDeps,
  ownerFromCodeowners,
  MIN_ENGINE_KEY,
} from '../src/upgrade.js';

const TEMPLATE_ROOT = 'templates/paper';
const PINS = '.github/actions/engine/pins.yml';
const META = '.github/actions/engine/launchers-metadata.yml';

/** Sets `key` in the repo's pins.yml. */
function setPin(repo: string, key: string, value: string): void {
  const path = join(repo, PINS);
  const doc = parseDocument(readFileSync(path, 'utf8'));
  doc.set(key, value);
  writeFileSync(path, doc.toString());
}

/** The repo's pins.yml, parsed. */
const pinsOf = (repo: string) => parseDocument(readFileSync(join(repo, PINS), 'utf8'));
const tmp = (p = 'oak-up-') => mkdtempSync(join(tmpdir(), p));

/** The tip of the journal's default branch that the fake lookup reports. */
const JOURNAL_TIP = 'a'.repeat(40);

const answers: TemplateAnswers = {
  engineRepo: 'me/engine',
  journalRepo: 'me/journal-repo',
  journalCommit: JOURNAL_TIP,
  owner: '@alice',
  version: 'v1.0.0',
  commit: 'c'.repeat(40),
  edition: 'ed-2026',
};

/** The commit that the fake template fetch reports for a tag: v1.0.0's is the one that
 *  {@link answers} pins, and every other tag gets its own. */
const commitOf = (tag: string): string =>
  tag === answers.version
    ? answers.commit
    : (tag.replace(/[^0-9]/g, '') + 'd'.repeat(40)).slice(0, 40);

/** A paper repo on disk (the template's workflows and starter content) at version v1.0.0. */
function makeRepo(): string {
  const dir = tmp('oak-repo-');
  renderPaperTemplate(TEMPLATE_ROOT, dir, answers);
  return dir;
}

/* --------------------------------------------------------------------------
 * computeDrift
 * ------------------------------------------------------------------------ */

describe('computeDrift', () => {
  it('no difference when the repo matches the target', () => {
    const repo = makeRepo();
    expect(computeDrift(repo, TEMPLATE_ROOT, readAnswers(repo), answers.version)).toEqual([]);
  });

  it('reports an engine-managed file that changed in the template', () => {
    const repo = makeRepo();
    const target = tmp('oak-tmpl-');
    cpSync(TEMPLATE_ROOT, target, { recursive: true });
    appendFileSync(join(target, '.github/workflows/build-paper.yml'), '\n# new template line\n');
    expect(computeDrift(repo, target, readAnswers(repo), answers.version)).toEqual([
      '.github/workflows/build-paper.yml',
    ]);
  });

  it('keeps a second code owner the journal added', () => {
    const repo = makeRepo();
    const co = join(repo, 'CODEOWNERS');
    writeFileSync(co, readFileSync(co, 'utf8').replace(/@alice/g, '@org/editors @alice'));
    expect(computeDrift(repo, TEMPLATE_ROOT, readAnswers(repo), answers.version)).toEqual([]);
  });

  it('keeps different owners on different paths', () => {
    // With one owner everywhere, keying owners by path would not show. An owner added to one
    // gated path stays on that path, and is not copied onto the others or onto CODEOWNERS.
    const repo = makeRepo();
    const co = join(repo, 'CODEOWNERS');
    writeFileSync(
      co,
      readFileSync(co, 'utf8').replace(
        '/.github/                @alice',
        '/.github/                @org/editors @alice',
      ),
    );
    expect(computeDrift(repo, TEMPLATE_ROOT, readAnswers(repo), answers.version)).toEqual([]);
    const after = readFileSync(co, 'utf8');
    expect(after).toContain('/.github/                @org/editors @alice');
    expect(after).toMatch(/\/CODEOWNERS\s+@alice$/m);
  });

  it('uses the whole owner column for a path the repo lacks', () => {
    // Repos seeded before /paper-environment.yml was gated have no line for it, so the
    // template's line gets the owner read from the repo.
    const repo = makeRepo();
    const co = join(repo, 'CODEOWNERS');
    const older = readFileSync(co, 'utf8')
      .split('\n')
      .filter((l) => !l.includes('paper-environment.yml'))
      .join('\n')
      .replace(/@alice/g, '@org/editors @alice');
    writeFileSync(co, older);
    const rendered = renderCodeowners(
      readFileSync(join(TEMPLATE_ROOT, 'CODEOWNERS'), 'utf8'),
      ownerFromCodeowners(older),
      codeownersColumns(older),
    );
    expect(rendered).toMatch(/paper-environment\.yml\s+@org\/editors @alice$/m);
  });

  it('a reset of another file keeps a second code owner', async () => {
    const repo = makeRepo();
    const co = join(repo, 'CODEOWNERS');
    writeFileSync(co, readFileSync(co, 'utf8').replace(/@alice/g, '@org/editors @alice'));
    appendFileSync(join(repo, '.github/workflows/build-paper.yml'), '\n# hand edit\n');
    const { pr } = fakePr();
    await cmdUpgrade(
      { repoRoot: repo, filesOnly: true },
      deps(pr, 'v2.0.0', () => TEMPLATE_ROOT),
    );
    expect(readFileSync(co, 'utf8')).toContain('@org/editors @alice');
  });

  it('reports a file edited in the repo, to reset to the template', () => {
    const repo = makeRepo();
    appendFileSync(join(repo, '.github/workflows/deposit-version.yml'), '\n# hand edit\n');
    expect(computeDrift(repo, TEMPLATE_ROOT, readAnswers(repo), answers.version)).toEqual([
      '.github/workflows/deposit-version.yml',
    ]);
  });
});

/* --------------------------------------------------------------------------
 * A fake pull request opener, and the deps
 * ------------------------------------------------------------------------ */

function fakePr() {
  const opened: Array<{ branch: string; paths: string[] }> = [];
  const pr: UpgradePr = {
    open(_root, o) {
      opened.push({ branch: o.branch, paths: o.paths });
      return { url: 'https://github.com/me/paper/pull/9', action: 'opened' };
    },
  };
  return { pr, opened };
}

function deps(
  pr: UpgradePr,
  target: string,
  materialize: (engineRepo: string, tag: string) => string,
): UpgradeDeps {
  return {
    resolveTarget: () => target,
    materializeTemplate: (engineRepo, tag) => ({
      root: materialize(engineRepo, tag),
      commit: commitOf(tag),
    }),
    journalTip: () => JOURNAL_TIP,
    pr,
    log: () => {},
    confirm: async () => true,
  };
}

/* --------------------------------------------------------------------------
 * cmdUpgrade
 * ------------------------------------------------------------------------ */

describe('an engine-managed file the target no longer ships', () => {
  const withRetired = () => {
    const repo = makeRepo();
    writeFileSync(join(repo, '.github/workflows/retired.yml'), 'on: push\njobs: {}\n');
    return repo;
  };

  it('is not a difference, but is reported', () => {
    const repo = withRetired();
    expect(computeDrift(repo, TEMPLATE_ROOT, readAnswers(repo), answers.version)).toEqual([]);
    expect(extraEngineManagedFiles(repo, TEMPLATE_ROOT)).toEqual(['.github/workflows/retired.yml']);
  });

  it('is reported even when everything else is up to date', async () => {
    const repo = withRetired();
    const lines: string[] = [];
    const { pr } = fakePr();
    const out = await cmdUpgrade(
      { repoRoot: repo },
      {
        ...deps(pr, 'v1.0.0', () => TEMPLATE_ROOT),
        log: (m) => lines.push(m),
      },
    );
    expect(out.result.up_to_date).toBe(true);
    expect(out.result.extra).toEqual(['.github/workflows/retired.yml']);
    expect(lines.join('\n')).toContain('retired.yml');
  });

  it("leaves it on disk: it may be the repo's own", () => {
    const repo = withRetired();
    const { pr } = fakePr();
    return cmdUpgrade(
      { repoRoot: repo, filesOnly: true },
      deps(pr, 'v2.0.0', () => TEMPLATE_ROOT),
    ).then(() => {
      expect(existsSync(join(repo, '.github/workflows/retired.yml'))).toBe(true);
    });
  });
});

describe('cmdUpgrade', () => {
  it('replaces launchers-metadata.yml with the copy from the target and keeps the settings in pins.yml', async () => {
    const repo = makeRepo();
    const meta = join(repo, META);
    writeFileSync(
      meta,
      readFileSync(meta, 'utf8').replace(/^min_engine_version:.*$/m, 'min_engine_version: v0.0.1'),
    );
    const { pr, opened } = fakePr();
    const out = await cmdUpgrade(
      { repoRoot: repo },
      deps(pr, 'v2.0.0', () => TEMPLATE_ROOT),
    );
    expect(out.exitCode).toBe(0);
    expect(readFileSync(meta, 'utf8')).toBe(renderLaunchersMetadata(TEMPLATE_ROOT, 'v2.0.0'));
    expect(parseDocument(readFileSync(meta, 'utf8')).get('launchers_version')).toBe('v2.0.0');
    expect(opened[0]!.paths).toContain(META);
    expect(pinsOf(repo).get('journal_repo')).toBe(answers.journalRepo);
    expect(pinsOf(repo).get('engine_version')).toBe('v2.0.0');
  });

  it('--files-only records the target as launchers_version and leaves the pin', async () => {
    const repo = makeRepo();
    const out = await cmdUpgrade(
      { repoRoot: repo, filesOnly: true },
      deps(fakePr().pr, 'v2.0.0', () => TEMPLATE_ROOT),
    );
    expect(out.result.drift).toEqual([META]);
    expect(parseDocument(readFileSync(join(repo, META), 'utf8')).get('launchers_version')).toBe(
      'v2.0.0',
    );
    expect(pinsOf(repo).get('engine_version')).toBe(answers.version);
  });

  it('--files-only overwrites only the engine-managed files that differ, not myst.yml', async () => {
    const repo = makeRepo();
    const mystBefore = readFileSync(join(repo, 'myst.yml'), 'utf8');
    const target = tmp('oak-tmpl-');
    cpSync(TEMPLATE_ROOT, target, { recursive: true });
    appendFileSync(join(target, '.github/workflows/build-paper.yml'), '\n# upgraded\n');

    const { pr, opened } = fakePr();
    const out = await cmdUpgrade(
      { repoRoot: repo, filesOnly: true },
      deps(pr, 'v2.0.0', () => target),
    );
    expect(out.result.version_bumped).toBe(false);
    expect(out.result.drift).toEqual([META, '.github/workflows/build-paper.yml']);
    expect(readFileSync(join(repo, 'myst.yml'), 'utf8')).toBe(mystBefore); // version not changed
    expect(readFileSync(join(repo, '.github/workflows/build-paper.yml'), 'utf8')).toContain(
      '# upgraded',
    ); // resynced
    expect(opened[0]!.paths).toEqual([META, '.github/workflows/build-paper.yml']);
    expect(opened[0]!.paths.every((p) => p.startsWith('.github/') || p === 'CODEOWNERS')).toBe(
      true,
    );
  });

  it('sets the version and resets the files that differ, on a branch named after the tag', async () => {
    const repo = makeRepo();
    const target = tmp('oak-tmpl-');
    cpSync(TEMPLATE_ROOT, target, { recursive: true });
    appendFileSync(join(target, '.github/workflows/build-paper.yml'), '\n# upgraded\n');

    const { pr, opened } = fakePr();
    const out = await cmdUpgrade(
      { repoRoot: repo },
      deps(pr, 'v3.0.0', () => target),
    );
    expect(out.result.version_bumped).toBe(true);
    expect(out.result.drift).toEqual([META, '.github/workflows/build-paper.yml']);
    expect(pinsOf(repo).get('engine_version')).toBe('v3.0.0');
    expect(pinsOf(repo).get('engine_commit')).toBe(commitOf('v3.0.0'));
    expect(opened[0]!.paths).toContain(PINS);
    expect(opened[0]!.paths).not.toContain('myst.yml');
    expect(opened[0]!.paths).toContain('.github/workflows/build-paper.yml');
    expect(opened[0]!.branch).toBe('oak/upgrade-v3.0.0');
  });

  it('pins the new commit when the tag moved, and says so', async () => {
    const repo = makeRepo();
    setPin(repo, 'engine_commit', 'e'.repeat(40));
    const lines: string[] = [];
    const { pr, opened } = fakePr();
    await cmdUpgrade(
      { repoRoot: repo, to: 'v1.0.0' },
      {
        ...deps(pr, 'v1.0.0', () => TEMPLATE_ROOT),
        confirm: async (plan) => (lines.push(...plan), true),
      },
    );
    expect(lines.join('\n')).toMatch(/tag moved/);
    expect(pinsOf(repo).get('engine_commit')).toBe(answers.commit);
    expect(opened[0]!.paths).toEqual([PINS]);
  });

  it('a repo already at the target gets no pull request', async () => {
    const repo = makeRepo(); // version v1.0.0, workflows match the template
    const { pr, opened } = fakePr();
    const out = await cmdUpgrade(
      { repoRoot: repo },
      deps(pr, 'v1.0.0', () => TEMPLATE_ROOT),
    );
    expect(out.result.up_to_date).toBe(true);
    expect(out.result.pr).toBeNull();
    expect(opened).toHaveLength(0);
  });
});

describe('the newest release', () => {
  /** A paper repo pinned at `pin`. */
  function pinned(pin: string): string {
    const repo = makeRepo();
    setPin(repo, 'engine_version', pin);
    return repo;
  }

  it('never moves a pin back from a newer pre-release', async () => {
    const repo = pinned('v1.0.1-dev.2');
    const { pr, opened } = fakePr();
    const out = await cmdUpgrade(
      { repoRoot: repo },
      deps(pr, 'v1.0.0', () => TEMPLATE_ROOT),
    );
    expect(out.result.pin_ahead).toBe(true);
    expect(opened).toHaveLength(0);
  });

  it('moves a pin that is not a release tag, which no engine runs', async () => {
    const { pr, opened } = fakePr();
    await cmdUpgrade(
      { repoRoot: pinned('main') },
      deps(pr, 'v2.0.0', () => TEMPLATE_ROOT),
    );
    expect(opened[0]!.branch).toBe('oak/upgrade-v2.0.0');
  });

  it('refuses a target that is not a release tag before fetching it', async () => {
    for (const to of ['main', 'v1.2.3-rc.1', '--upload-pack=x']) {
      const { pr, opened } = fakePr();
      const out = await cmdUpgrade(
        { repoRoot: makeRepo(), to },
        deps(pr, 'v2.0.0', () => {
          throw new Error('fetched');
        }),
      );
      expect(out.exitCode, to).toBe(2);
      expect(opened).toHaveLength(0);
    }
  });

  it('refuses with exit 2 when the engine has no stable release', async () => {
    const { pr, opened } = fakePr();
    const out = await cmdUpgrade(
      { repoRoot: makeRepo() },
      { ...deps(pr, 'v2.0.0', () => TEMPLATE_ROOT), resolveTarget: () => null },
    );
    expect(out.exitCode).toBe(2);
    expect(String(out.result.message)).toMatch(/^oak upgrade: GitHub found no stable release/);
    expect(opened).toHaveLength(0);
  });

  it('refuses with exit 2 when the release lookup fails, naming why', async () => {
    const { pr, opened } = fakePr();
    const out = await cmdUpgrade(
      { repoRoot: makeRepo() },
      {
        ...deps(pr, 'v2.0.0', () => TEMPLATE_ROOT),
        resolveTarget: () => {
          throw new Error('gh api failed (exit 1): HTTP 401: Bad credentials');
        },
      },
    );
    expect(out.exitCode).toBe(2);
    const m = String(out.result.message);
    expect(m).toMatch(/^oak upgrade: could not look up/);
    expect(m).toContain('Bad credentials');
    expect(m).not.toMatch(/no stable release/);
    expect(opened).toHaveLength(0);
  });

  it('moves a pre-release pin up to its release', async () => {
    const { pr, opened } = fakePr();
    await cmdUpgrade(
      { repoRoot: pinned('v2.0.0-dev.9') },
      deps(pr, 'v2.0.0', () => TEMPLATE_ROOT),
    );
    expect(opened[0]!.branch).toBe('oak/upgrade-v2.0.0');
  });

  it('--to moves a pin back', async () => {
    const { pr, opened } = fakePr();
    await cmdUpgrade(
      { repoRoot: pinned('v1.0.1-dev.2'), to: 'v1.0.0' },
      deps(pr, 'v9.0.0', () => TEMPLATE_ROOT),
    );
    expect(opened[0]!.branch).toBe('oak/upgrade-v1.0.0');
  });

  it('reports an update of the open pull request', async () => {
    const lines: string[] = [];
    const pr: UpgradePr = {
      open: () => ({ url: 'https://github.com/me/paper/pull/9', action: 'updated' }),
    };
    const out = await cmdUpgrade(
      { repoRoot: makeRepo() },
      { ...deps(pr, 'v2.0.0', () => TEMPLATE_ROOT), log: (m) => lines.push(m) },
    );
    expect(out.result.pr_action).toBe('updated');
    expect(lines.join('\n')).toContain('updated upgrade PR');
  });

  it('reports an open pull request that already has these changes', async () => {
    const lines: string[] = [];
    const pr: UpgradePr = {
      open: () => ({ url: 'https://github.com/me/paper/pull/9', action: 'current' }),
    };
    const out = await cmdUpgrade(
      { repoRoot: makeRepo() },
      { ...deps(pr, 'v2.0.0', () => TEMPLATE_ROOT), log: (m) => lines.push(m) },
    );
    expect(out.result.pr_action).toBe('current');
    expect(lines.join('\n')).toContain('already has these changes');
  });
});

describe('the minimum engine version the workflows declare', () => {
  /** A template whose launchers-metadata.yml asks for `min`. */
  function templateNeeding(min: string): string {
    const target = tmp('oak-tmpl-');
    cpSync(TEMPLATE_ROOT, target, { recursive: true });
    const meta = join(target, META);
    const doc = parseDocument(readFileSync(meta, 'utf8'));
    doc.set(MIN_ENGINE_KEY, min);
    writeFileSync(meta, doc.toString());
    return target;
  }

  it('a target without launchers-metadata.yml has no minimum', async () => {
    const target = tmp('oak-tmpl-');
    cpSync(TEMPLATE_ROOT, target, { recursive: true });
    rmSync(join(target, META));
    const out = await cmdUpgrade(
      { repoRoot: makeRepo(), to: 'v0.0.1' },
      deps(fakePr().pr, 'v9.0.0', () => target),
    );
    expect(out.exitCode).toBe(0);
  });

  it('--files-only refuses to leave the pin below it, and changes nothing', async () => {
    const repo = makeRepo(); // pinned at v1.0.0
    const before = readFileSync(join(repo, '.github/actions/engine/pins.yml'), 'utf8');
    const { pr, opened } = fakePr();
    const out = await cmdUpgrade(
      { repoRoot: repo, filesOnly: true },
      deps(pr, 'v2.0.0', () => templateNeeding('v2.0.0')),
    );
    expect(out.exitCode).toBe(2);
    expect(String(out.result.message)).toContain('v2.0.0 or newer');
    expect(String(out.result.message)).toContain('without --files-only');
    expect(opened).toHaveLength(0);
    expect(readFileSync(join(repo, '.github/actions/engine/pins.yml'), 'utf8')).toBe(before);
  });

  it('a run moves the pin with the files, so it passes', async () => {
    const { pr, opened } = fakePr();
    const out = await cmdUpgrade(
      { repoRoot: makeRepo() },
      deps(pr, 'v2.0.0', () => templateNeeding('v2.0.0')),
    );
    expect(out.exitCode).toBe(0);
    expect(opened[0]!.paths).toContain(PINS);
  });

  it('refuses a --to below it, and changes nothing', async () => {
    const repo = makeRepo();
    const before = readFileSync(join(repo, 'myst.yml'), 'utf8');
    const { pr, opened } = fakePr();
    const out = await cmdUpgrade(
      { repoRoot: repo, to: 'v1.2.0' },
      deps(pr, 'v9.0.0', () => templateNeeding('v1.5.0')),
    );
    expect(out.exitCode).toBe(2);
    expect(String(out.result.message)).toContain('--to');
    expect(opened).toHaveLength(0);
    expect(readFileSync(join(repo, 'myst.yml'), 'utf8')).toBe(before);
  });

  it('a dev release passes a minimum naming an earlier one, and fails a minimum naming its release', async () => {
    const run = async (min: string) =>
      (
        await cmdUpgrade(
          { repoRoot: makeRepo(), to: 'v2.0.0-dev.3' },
          deps(fakePr().pr, 'v9.0.0', () => templateNeeding(min)),
        )
      ).exitCode;
    expect(await run('v2.0.0-dev.1')).toBe(0);
    expect(await run('v2.0.0')).toBe(2);
  });

  it('refuses a minimum that is not a release tag', async () => {
    const out = await cmdUpgrade(
      { repoRoot: makeRepo(), to: 'v2.0.0' },
      deps(fakePr().pr, 'v2.0.0', () => templateNeeding('v2.0.0-0')),
    );
    expect(out.exitCode).toBe(2);
    expect(String(out.result.message)).toContain('min_engine_version');
  });

  it('--files-only refuses to leave a pin that is not a release tag', async () => {
    const repo = makeRepo();
    setPin(repo, 'engine_version', 'main');
    const { pr, opened } = fakePr();
    const out = await cmdUpgrade(
      { repoRoot: repo, to: 'v2.0.0', filesOnly: true },
      deps(pr, 'v2.0.0', () => templateNeeding('v2.0.0')),
    );
    expect(out.exitCode).toBe(2);
    expect(String(out.result.message)).toContain('without --files-only');
    expect(opened).toHaveLength(0);
  });
});

describe('the journal commit', () => {
  const OLD = 'b'.repeat(40);

  it('moves to the tip of the journal, as its own pull request when nothing else changes', async () => {
    const repo = makeRepo();
    setPin(repo, 'journal_commit', OLD);
    const plan: string[] = [];
    const titles: string[] = [];
    const bodies: string[] = [];
    const pr: UpgradePr = {
      open: (_root, o) => {
        titles.push(o.title);
        bodies.push(o.body);
        expect(o.paths).toEqual([PINS]);
        return { url: 'https://github.com/me/paper/pull/9', action: 'opened' };
      },
    };
    const out = await cmdUpgrade(
      { repoRoot: repo },
      { ...deps(pr, 'v1.0.0', () => TEMPLATE_ROOT), confirm: async (p) => (plan.push(...p), true) },
    );
    expect(out.result.journal_commit).toBe(JOURNAL_TIP);
    expect(pinsOf(repo).get('journal_commit')).toBe(JOURNAL_TIP);
    expect(plan.join('\n')).toContain(
      `pin the journal me/journal-repo at its newest commit, ${JOURNAL_TIP.slice(0, 12)}`,
    );
    expect(plan.join('\n')).toContain(`now ${OLD.slice(0, 12)}`);
    expect(titles[0]).toBe(`Pin journal me/journal-repo at ${JOURNAL_TIP.slice(0, 12)}`);
    expect(bodies[0]).toContain(`\`journal_commit\` → \`${JOURNAL_TIP}\``);
  });

  it('is written with the engine pin, right after journal_repo, for a paper that has none', async () => {
    const repo = makeRepo();
    const path = join(repo, PINS);
    const doc = parseDocument(readFileSync(path, 'utf8'));
    doc.delete('journal_commit');
    writeFileSync(path, doc.toString());
    const { pr, opened } = fakePr();
    await cmdUpgrade(
      { repoRoot: repo },
      deps(pr, 'v2.0.0', () => TEMPLATE_ROOT),
    );
    expect(pinsOf(repo).get('engine_version')).toBe('v2.0.0');
    expect(pinsOf(repo).get('journal_commit')).toBe(JOURNAL_TIP);
    expect(readFileSync(path, 'utf8')).toMatch(
      /journal_repo: me\/journal-repo\njournal_commit: a{40}\n$/,
    );
    expect(opened[0]!.paths).toContain(PINS);
  });

  it('a paper at the target and the journal tip gets no pull request', async () => {
    const { pr, opened } = fakePr();
    const out = await cmdUpgrade(
      { repoRoot: makeRepo() },
      deps(pr, 'v1.0.0', () => TEMPLATE_ROOT),
    );
    expect(out.result.up_to_date).toBe(true);
    expect(opened).toHaveLength(0);
  });

  it('--files-only leaves it, and does not look the journal up', async () => {
    const repo = makeRepo();
    setPin(repo, 'journal_commit', OLD);
    const out = await cmdUpgrade(
      { repoRoot: repo, filesOnly: true },
      {
        ...deps(fakePr().pr, 'v2.0.0', () => TEMPLATE_ROOT),
        journalTip: () => {
          throw new Error('looked up');
        },
      },
    );
    expect(out.exitCode).toBe(0);
    expect(pinsOf(repo).get('journal_commit')).toBe(OLD);
  });

  it('is removed for a target whose template has no journal_commit, which reads the tip', async () => {
    const repo = makeRepo();
    const target = tmp('oak-tmpl-');
    cpSync(TEMPLATE_ROOT, target, { recursive: true });
    const tpins = join(target, PINS);
    const doc = parseDocument(readFileSync(tpins, 'utf8'));
    doc.delete('journal_commit');
    writeFileSync(tpins, doc.toString());
    const plan: string[] = [];
    await cmdUpgrade(
      { repoRoot: repo, to: 'v0.9.0' },
      {
        ...deps(fakePr().pr, 'v0.9.0', () => target),
        confirm: async (p) => (plan.push(...p), true),
      },
    );
    expect(pinsOf(repo).has('journal_commit')).toBe(false);
    expect(plan.join('\n')).toContain('remove journal_commit');
  });

  it('is never written for a paper that is its own journal', async () => {
    const dir = tmp('oak-repo-');
    renderPaperTemplate(TEMPLATE_ROOT, dir, { ...answers, journalRepo: '.' });
    expect(pinsOf(dir).has('journal_commit')).toBe(false);
    const out = await cmdUpgrade(
      { repoRoot: dir },
      {
        ...deps(fakePr().pr, 'v2.0.0', () => TEMPLATE_ROOT),
        journalTip: () => {
          throw new Error('looked up');
        },
      },
    );
    expect(out.exitCode).toBe(0);
    expect(pinsOf(dir).has('journal_commit')).toBe(false);
  });

  it('refuses with exit 2 when the journal lookup fails, and changes nothing', async () => {
    const repo = makeRepo();
    const before = readFileSync(join(repo, PINS), 'utf8');
    const { pr, opened } = fakePr();
    const out = await cmdUpgrade(
      { repoRoot: repo },
      {
        ...deps(pr, 'v2.0.0', () => TEMPLATE_ROOT),
        journalTip: () => {
          throw new Error('git ls-remote failed (exit 128): repository not found');
        },
      },
    );
    expect(out.exitCode).toBe(2);
    expect(String(out.result.message)).toMatch(
      /^oak upgrade: could not read the newest commit of me\/journal-repo/,
    );
    expect(opened).toHaveLength(0);
    expect(readFileSync(join(repo, PINS), 'utf8')).toBe(before);
  });
});

describe('oak upgrade --all', () => {
  const REGISTRY = [
    '- id: one',
    '  location: me/paper-one',
    '- id: folder',
    '  location: ./papers/folder',
    '- id: old',
    '  location: me/paper-old',
    '- id: again',
    '  location: Me/Paper-One',
    '- location: me/no-id',
    '- id: gone',
    '  location: me/paper-gone',
    '- id: two',
    '  location: me/paper-two',
    '',
  ].join('\n');

  function allDeps(over: Partial<UpgradeAllDeps> = {}) {
    const lines: string[] = [];
    const cloned: string[] = [];
    let tips = 0;
    const { pr, opened } = fakePr();
    const d: UpgradeAllDeps = {
      ...deps(pr, 'v2.0.0', () => TEMPLATE_ROOT),
      journalTip: () => (tips++, JOURNAL_TIP),
      log: (m) => lines.push(m),
      registryText: () => REGISTRY,
      archived: (repo) => {
        if (repo === 'me/paper-gone') throw new Error('HTTP 404: Not Found');
        return repo === 'me/paper-old';
      },
      clone: (repo) => (cloned.push(repo), makeRepo()),
      ...over,
    };
    return { d, lines, cloned, opened, tips: () => tips };
  }

  it('upgrades each paper repo once and lists every skipped entry with its reason', async () => {
    const { d, lines, cloned, opened, tips } = allDeps();
    const out = await cmdUpgradeAll({ journalRepo: 'me/journal-repo' }, d);
    expect(out.exitCode).toBe(0);
    expect(cloned).toEqual(['me/paper-one', 'me/paper-two']);
    expect(opened).toHaveLength(2);
    expect(tips()).toBe(1);
    const skipped = out.result.skipped as Array<{ paper: string; reason: string }>;
    expect(skipped.map((s) => s.paper)).toEqual([
      '#5',
      'folder',
      'me/paper-old',
      'again',
      'me/paper-gone',
    ]);
    const log = lines.join('\n');
    expect(log).toContain('skipped folder: a folder in me/journal-repo (./papers/folder)');
    expect(log).toContain('skipped me/paper-old: archived on GitHub');
    expect(log).toContain('skipped again: listed again; me/paper-one is upgraded once');
    expect(log).toContain('skipped #5: not a valid registry entry');
    expect(log).toContain('skipped me/paper-gone: could not look it up on GitHub');
  });

  it('asks before each pull request, and goes on after a no', async () => {
    let asked = 0;
    const { d, opened } = allDeps({ confirm: async () => ++asked === 2 });
    const out = await cmdUpgradeAll({ journalRepo: 'me/journal-repo' }, d);
    expect(asked).toBe(2);
    expect(opened).toHaveLength(1);
    expect((out.result.papers as Array<{ status: string }>).map((p) => p.status)).toEqual([
      'aborted',
      'ok',
    ]);
  });

  it('reports a paper that failed and still upgrades the rest, exiting 1', async () => {
    const { d, opened } = allDeps({
      clone: (repo) => {
        if (repo === 'me/paper-one') throw new Error('gh repo clone failed');
        return makeRepo();
      },
    });
    const out = await cmdUpgradeAll({ journalRepo: 'me/journal-repo' }, d);
    expect(out.exitCode).toBe(1);
    expect(String(out.result.message)).toContain('me/paper-one');
    expect(opened).toHaveLength(1);
  });

  it('refuses a journal with no registry, or one that is not a list', async () => {
    const none = await cmdUpgradeAll(
      { journalRepo: 'me/journal-repo' },
      allDeps({ registryText: () => null }).d,
    );
    expect(none.exitCode).toBe(2);
    expect(String(none.result.message)).toContain('has no registry/papers.yml');
    const bad = await cmdUpgradeAll(
      { journalRepo: 'me/journal-repo' },
      allDeps({ registryText: () => 'id: x\n' }).d,
    );
    expect(bad.exitCode).toBe(2);
    expect(String(bad.result.message)).toContain('is not a list of papers');
  });
});
