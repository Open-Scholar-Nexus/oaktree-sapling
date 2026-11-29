/**
 * A deposit renders its PDF again from its own files [R66]: the fixture paper is built from
 * three git checkouts (oak, the journal, the paper), deposited with the real git side, then
 * rebuilt from the unzipped `engine.zip`, `journal.zip` and `source.zip` with nothing fetched.
 * The journal moves on between the build and the deposit, as the default branch can in CI, so
 * this also checks that `journal.zip` holds the commit the build used.
 *
 * The rebuild is skipped unless the bundle, typst and oak's template are all present, like
 * `test/integration.test.ts`. `journalStamp`, which records that commit, is tested here against
 * real checkouts, since `test/gh.test.ts` fakes `git`; those tests need only git.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';
import { parseDocument } from 'yaml';
import { journalStamp, realGitContext } from '../src/gh.js';
import { buildBundle, prepareJournalArchive, type BundleProvenance } from '../src/zenodo.js';
import { readJournalStamp, DERIVED_CONFIG_FILE } from '../src/yaml-io.js';
import { TYPST_OUTPUT } from '../src/compose.js';
import { assertBundleNotStale, bundlePath, canRenderPdf, typstTemplate } from './bundle-state.js';

const engineDir = fileURLToPath(new URL('..', import.meta.url));
const runnable = canRenderPdf();

const GIT_ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.org'];

function commitAll(dir: string, message: string): void {
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, ...GIT_ID, 'commit', '-q', '-m', message]);
}

function repoOf(dir: string): string {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['-C', dir, 'init', '-q']);
  return dir;
}

/** A checkout of oak as a release tag holds it: the bundle, the template, `bin/typst`. */
function engineCheckout(dir: string): void {
  repoOf(dir);
  for (const f of ['paper-base.yml', 'typst.version'])
    copyFileSync(join(engineDir, f), join(dir, f));
  mkdirSync(join(dir, 'dist'));
  copyFileSync(bundlePath, join(dir, 'dist', 'cli.cjs'));
  cpSync(typstTemplate, join(dir, 'templates', 'typst'), { recursive: true });
  // The PDF export uses the system typst here; the file only has to be in engine.zip.
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'typst'), '');
  commitAll(dir, 'release');
}

/** `oak build --exports-only`: the PDF only, offline. */
function build(engine: string, paper: string, journal: string): void {
  execFileSync(
    'node',
    [
      join(engine, 'dist', 'cli.cjs'),
      'build',
      '--paper',
      paper,
      '--journal',
      journal,
      '--exports-only',
    ],
    { stdio: 'pipe' },
  );
}

/** The derived config's `extends:` chain and brand assets, with `roots` written as names, so
 *  two builds from different directories compare. */
function composed(paper: string, roots: Record<string, string>): unknown {
  let text = readFileSync(join(paper, DERIVED_CONFIG_FILE), 'utf8');
  for (const [name, root] of Object.entries(roots)) text = text.split(root).join(`<${name}>`);
  const config = parseDocument(text).toJS();
  return {
    extends: config.extends,
    site: config.site.options,
    watermark: config.project.options.logo,
    template: config.project.exports[0].template,
  };
}

describe('journalStamp', () => {
  it('names the commit of a clean journal checkout', () => {
    const journal = repoOf(mkdtempSync(join(tmpdir(), 'oak-stamp-')));
    writeFileSync(join(journal, 'journal.yml'), 'name: J\n');
    commitAll(journal, 'journal');
    const head = execFileSync('git', ['-C', journal, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
    expect(journalStamp(journal, '/paper')).toEqual({ repo: null, commit: head.trim() });
    writeFileSync(join(journal, 'logo.svg'), '<svg/>'); // untracked, so left out of an archive
    expect(journalStamp(journal, '/paper')).toEqual({ repo: null, commit: null });
  });

  it('tells no journal, the paper itself, and a folder outside git apart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oak-stamp-'));
    expect(journalStamp(null, dir)).toBeUndefined();
    expect(journalStamp(dir, dir)).toEqual({ repo: '.' });
    expect(journalStamp(dir, '/paper')).toEqual({ repo: null, commit: null });
  });

  it("names the commit of a co-located repository with CI's engine checkout in it", () => {
    const repo = repoOf(mkdtempSync(join(tmpdir(), 'oak-stamp-')));
    writeFileSync(join(repo, 'journal.yml'), 'name: J\n');
    mkdirSync(join(repo, 'papers', 'a'), { recursive: true });
    writeFileSync(join(repo, 'papers', 'a', 'myst.yml'), 'version: 1\n');
    commitAll(repo, 'journal and a paper');
    const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
    repoOf(join(repo, '.engine'));
    writeFileSync(join(repo, '.engine', 'cli.cjs'), '');
    const paper = join(repo, 'papers', 'a');
    expect(journalStamp(repo, paper)).toEqual({ repo: null, commit: head.trim() });
    writeFileSync(join(repo, 'journal.yml'), 'name: K\n');
    expect(journalStamp(repo, paper)).toEqual({ repo: null, commit: null });
  });

  it('archives a co-located journal without its papers, as journal.zip holds it', async () => {
    const repo = repoOf(mkdtempSync(join(tmpdir(), 'oak-archive-')));
    writeFileSync(join(repo, 'journal.yml'), 'name: J\n');
    mkdirSync(join(repo, 'papers', 'a'), { recursive: true });
    writeFileSync(join(repo, 'papers', 'a', 'myst.yml'), 'version: 1\n');
    commitAll(repo, 'journal and a paper');
    const zip = join(repo, '..', `${repo.split('/').pop()}.zip`);
    await realGitContext.gitArchive(repo, zip, 'HEAD', ['papers']);
    const names = new AdmZip(zip).getEntries().map((e) => e.entryName);
    expect(names).toContain('journal.yml');
    expect(names.filter((n) => n.startsWith('papers'))).toEqual([]);
  });

  it('names no commit for a journal folder inside a larger repo', () => {
    const outer = repoOf(mkdtempSync(join(tmpdir(), 'oak-stamp-')));
    mkdirSync(join(outer, 'journal'));
    writeFileSync(join(outer, 'journal', 'journal.yml'), 'name: J\n');
    commitAll(outer, 'journal in a folder');
    expect(journalStamp(join(outer, 'journal'), '/paper')).toEqual({ repo: null, commit: null });
  });
});

describe.skipIf(!runnable)('rebuilding the PDF from a deposit', () => {
  beforeAll(assertBundleNotStale);
  it('renders from the unzipped engine.zip, journal.zip and source.zip alone', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'oak-rebuild-'));
    const engine = join(tmp, 'engine');
    const journal = join(tmp, 'journal');
    const paper = join(tmp, 'paper');
    engineCheckout(engine);
    repoOf(journal);
    cpSync(join(engineDir, 'test', 'fixture-journal'), journal, { recursive: true });
    commitAll(journal, 'journal');
    repoOf(paper);
    for (const f of ['myst.yml', 'index.md', 'bib.bib']) {
      copyFileSync(join(engineDir, 'test', 'fixture-paper', f), join(paper, f));
    }
    // An author's own stamp, which the build drops.
    const myst = parseDocument(readFileSync(join(paper, 'myst.yml'), 'utf8'));
    myst.setIn(['project', 'options', 'oaktree-sapling', 'journal'], { repo: 'o/x', commit: null });
    writeFileSync(join(paper, 'myst.yml'), myst.toString());
    commitAll(paper, 'paper');
    const journalHead = execFileSync('git', ['-C', journal, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();

    build(engine, paper, journal);
    expect(readJournalStamp(paper)).toEqual({ repo: null, commit: journalHead });
    const derived = parseDocument(readFileSync(join(paper, DERIVED_CONFIG_FILE), 'utf8'));
    expect(derived.getIn(['project', 'options', 'oaktree-sapling', 'version'])).toBe('v0.3.0');
    expect(derived.getIn(['project', 'options', 'oaktree-sapling', 'edition'])).toBe(
      'fixture-edition',
    );
    const builtLogo = readFileSync(join(journal, 'brand', 'logo-watermark.svg'), 'utf8');

    // The journal's default branch moves on before the deposit job runs.
    writeFileSync(join(journal, 'brand', 'logo-watermark.svg'), '<svg>later</svg>');
    commitAll(journal, 'a later logo');

    const archive = await prepareJournalArchive(paper, journal, realGitContext, {
      repo: 'o/r',
      commit: 'unused',
    });
    const provenance = { repo: 'o/r' } as BundleProvenance;
    const out = join(tmp, 'deposit');
    await buildBundle(
      out,
      join(paper, TYPST_OUTPUT),
      paper,
      engine,
      provenance,
      realGitContext,
      archive,
    );
    expect(existsSync(join(out, DERIVED_CONFIG_FILE))).toBe(true);

    const r = join(tmp, 'rebuilt');
    for (const [zip, dir] of [
      ['engine.zip', 'engine'],
      ['journal.zip', 'journal'],
      ['source.zip', 'paper'],
    ] as const) {
      new AdmZip(join(out, zip)).extractAllTo(join(r, dir));
    }
    expect(readFileSync(join(r, 'journal', 'brand', 'logo-watermark.svg'), 'utf8')).toBe(builtLogo);

    build(join(r, 'engine'), join(r, 'paper'), join(r, 'journal'));
    expect(existsSync(join(r, 'paper', TYPST_OUTPUT))).toBe(true);
    const original = composed(paper, { engine, journal });
    expect(original).toMatchObject({
      extends: [
        '<engine>/paper-base.yml',
        '<journal>/editions/fixture-edition.yml',
        '<journal>/brand/brand.yml',
      ],
      watermark: '<journal>/brand/logo-watermark.svg',
    });
    expect(
      composed(join(r, 'paper'), { engine: join(r, 'engine'), journal: join(r, 'journal') }),
    ).toEqual(original);
  }, 120_000);
});
