/**
 * The journal that a paper reads, with real git against a local mirror that stands in for
 * github.com: `journal_commit` in pins.yml ({@link readJournalPin}), the pinned clone, and the
 * refusal of a commit that is not on the journal's default branch ({@link cachedJournal}).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cachedJournal,
  defaultBranchCommit,
  JournalCommitRefused,
  journalStamp,
} from '../src/gh.js';
import { readJournalPin } from '../src/pinned.js';
import { UserError } from '../src/messages.js';
import { Pins } from '../src/schema.js';

const REPO = 'acme/journal';
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

function git(dir: string, ...args: string[]): string {
  const r = spawnSync(
    'git',
    [
      '-C',
      dir,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      '-c',
      'init.defaultBranch=main',
      ...args,
    ],
    { encoding: 'utf8' },
  );
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

/** A journal at `<mirrors>/acme/journal.git` with two commits on `main` and one on a side branch,
 *  and github.com pointed at the mirrors. */
function journalMirror() {
  const mirrors = tmp('oak-mirrors-');
  const dir = join(mirrors, `${REPO}.git`);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  const commit = (text: string) => {
    writeFileSync(join(dir, 'journal.yml'), `name: ${text}\n`);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', text);
    return git(dir, 'rev-parse', 'HEAD');
  };
  const first = commit('first');
  const tip = commit('tip');
  git(dir, 'checkout', '-qb', 'side');
  const side = commit('side');
  git(dir, 'checkout', '-q', 'main');
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = `url.file://${mirrors}/.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = 'https://github.com/';
  return { first, tip, side };
}

const saved = { ...process.env };
beforeEach(() => {
  delete process.env.GIT_CONFIG_COUNT;
});
afterEach(() => {
  for (const k of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const journalYml = (root: string) => readFileSync(join(root, 'journal.yml'), 'utf8');

describe('cachedJournal with journal_commit', () => {
  it('checks out the pinned commit, and reuses that copy with no fetch', () => {
    const { first } = journalMirror();
    const paper = tmp('oak-paper-');
    const pin = { commit: first, verb: 'build' as const };
    const cache = cachedJournal(REPO, paper, pin);
    expect(cache).toMatchObject({ state: 'pinned', commit: first, fetched: true });
    expect(journalYml(cache.root)).toBe('name: first\n');
    // A week later, the pinned copy is still the one to read.
    const later = cachedJournal(REPO, paper, pin, Date.now() + 30 * 24 * 3600 * 1000);
    expect(later).toMatchObject({ state: 'pinned', fetched: false });
    expect(journalStamp(cache.root, paper)).toMatchObject({ commit: first });
  });

  it('moves a cached copy to a newly pinned commit', () => {
    const { first, tip } = journalMirror();
    const paper = tmp('oak-paper-');
    cachedJournal(REPO, paper, { commit: first, verb: 'build' });
    const cache = cachedJournal(REPO, paper, { commit: tip, verb: 'build' });
    expect(cache).toMatchObject({ state: 'pinned', fetched: true });
    expect(journalYml(cache.root)).toBe('name: tip\n');
  });

  it('refuses a commit that is not on the default branch, and leaves no copy', () => {
    const { side } = journalMirror();
    for (const commit of [side, 'f'.repeat(40)]) {
      const paper = tmp('oak-paper-');
      let thrown: unknown;
      try {
        cachedJournal(REPO, paper, { commit, verb: 'validate' });
      } catch (e) {
        thrown = e;
      }
      expect(thrown, commit).toBeInstanceOf(JournalCommitRefused);
      expect(String((thrown as Error).message)).toBe(
        `oak validate: journal_commit ${commit.slice(0, 12)} in .github/actions/engine/pins.yml ` +
          `is not on the default branch of ${REPO}. Run oak upgrade, which pins the newest ` +
          `commit of that branch.`,
      );
      expect(existsSync(join(paper, '_build', 'journal', 'acme', 'journal'))).toBe(false);
    }
  });

  it('without a pin, clones the tip of the default branch', () => {
    const { tip } = journalMirror();
    const paper = tmp('oak-paper-');
    const cache = cachedJournal(REPO, paper);
    expect(cache.state).toBe('cloned');
    expect(journalStamp(cache.root, paper)).toMatchObject({ commit: tip });
  });

  it('defaultBranchCommit reads the tip that oak upgrade pins', () => {
    const { tip } = journalMirror();
    expect(defaultBranchCommit(REPO)).toBe(tip);
  });
});

describe('journal_commit in pins.yml', () => {
  function paperWith(pins: string): string {
    const dir = tmp('oak-paper-');
    mkdirSync(join(dir, '.github', 'actions', 'engine'), { recursive: true });
    writeFileSync(join(dir, '.github', 'actions', 'engine', 'pins.yml'), pins);
    return dir;
  }
  const SHA = '0123456789abcdef0123456789abcdef01234567';

  it('reads a full commit hash with the journal repo', () => {
    const dir = paperWith(`journal_repo: ${REPO}\njournal_commit: ${SHA}\n`);
    expect(readJournalPin(dir, 'build')).toEqual({ repo: REPO, commit: SHA });
    expect(readJournalPin(paperWith(`journal_repo: ${REPO}\n`), 'build')).toEqual({ repo: REPO });
  });

  it('refuses anything but a full lowercase commit hash', () => {
    for (const bad of [
      'main',
      'v1.0.0',
      SHA.slice(0, 12),
      SHA.toUpperCase(),
      `${REPO}@${SHA}`,
      '${{ github.sha }}',
      `${SHA}0`,
      '',
      '12345',
    ]) {
      const dir = paperWith(`journal_repo: ${REPO}\njournal_commit: ${JSON.stringify(bad)}\n`);
      expect(() => readJournalPin(dir, 'build'), bad).toThrow(
        /journal_commit in .* is .*, not a full commit hash/,
      );
      expect(Pins.safeParse({ engine_repo: 'a/b', journal_commit: bad }).success, bad).toBe(false);
    }
    const empty = paperWith(`journal_repo: ${REPO}\njournal_commit:\n`);
    expect(() => readJournalPin(empty, 'build')).toThrow(UserError);
    expect(Pins.safeParse({ engine_repo: 'a/b', journal_commit: SHA }).success).toBe(true);
  });

  it('refuses a journal_commit when the paper is its own journal', () => {
    for (const repoLine of ['journal_repo: .\n', '']) {
      const dir = paperWith(`${repoLine}journal_commit: ${SHA}\n`);
      expect(() => readJournalPin(dir, 'start')).toThrow(
        /^oak start: .* sets journal_commit, and journal_repo is "\." .* Delete the journal_commit line\.$/,
      );
    }
  });
});
