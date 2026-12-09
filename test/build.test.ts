import { describe, it, expect } from 'vitest';
import {
  mkdtempSync,
  copyFileSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'yaml';
import { runBuild, runStart, type MystEdge } from '../src/build.js';
import { UserError } from '../src/messages.js';
import { DERIVED_CONFIG_FILE } from '../src/yaml-io.js';
import type { ResolvedProject } from '../src/compose.js';
import type { ExportOutcome } from '../src/materialize.js';
import { themeZipUrl } from '../src/assets.js';
import { TYPST_OUTPUT } from '../src/compose.js';

const fixturePaper = fileURLToPath(new URL('./fixture-paper/myst.yml', import.meta.url));
const PINS = join('.github', 'actions', 'engine', 'pins.yml');

/** The fixture paper's myst.yml and pins.yml in a temporary directory, so the build does not
 *  change them. */
function pinnedPaper(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  copyFileSync(fixturePaper, join(dir, 'myst.yml'));
  mkdirSync(join(dir, dirname(PINS)), { recursive: true });
  copyFileSync(join(dirname(fixturePaper), PINS), join(dir, PINS));
  return dir;
}

/** A copy of the fixture paper in a temporary directory, so the build does not change it. */
function tmpPaper(): string {
  const dir = pinnedPaper('oak-build-');
  writeFileSync(join(dir, 'index.md'), '# Fixture\n');
  return dir;
}

/** An engine root holding oak's typst template, which a PDF build checks for. */
function tmpEngine(): string {
  const dir = mkdtempSync(join(tmpdir(), 'oak-engine-'));
  mkdirSync(join(dir, 'templates', 'typst'), { recursive: true });
  return dir;
}

/** A fake edge: loadProject returns what loadConfig would after `extends` (a typst export with
 *  articles from the edition, and a `youtube` option beside ours), and records the build call. */
function fakeEdge(): { edge: MystEdge; calls: string[] } {
  const calls: string[] = [];
  const resolved: ResolvedProject = {
    id: 'fixture-2026-sample-paper',
    title: 'A Fixture Paper',
    options: {
      youtube: 'https://youtu.be/x',
      'oaktree-sapling': { edition: 'fixture-edition' },
    },
    exports: [{ id: 'typst-pdf', format: 'typst', articles: [{ file: 'index.md', level: 0 }] }],
  };
  return {
    calls,
    edge: {
      async loadProject(_dir, configFile) {
        calls.push(`load:${configFile}`);
        return resolved;
      },
      async build(_dir, opts, configFile) {
        calls.push(`build:${opts.all}:${opts.html}:${configFile}`);
      },
      async start(dir, opts, configFile) {
        calls.push(`start:${dir}:${JSON.stringify(opts)}:${configFile}`);
      },
    },
  };
}

describe('runBuild: the two-pass orchestrator ([R52])', () => {
  it("writes extends, then oak's settings, into myst.oak.yml, then builds", async () => {
    const paperRoot = tmpPaper();
    const engineRoot = tmpEngine();
    const { edge, calls } = fakeEdge();

    const res = await runBuild({
      paperRoot,
      engineRoot,
      journalRoot: '.journal',
      baseUrl: '/fixture-sample-paper',
      edge,
    });

    // pass 1 (resolve) runs before pass 2 (build)
    // both passes read myst.oak.yml, never the author's myst.yml [R71]
    expect(calls).toEqual([
      `load:${DERIVED_CONFIG_FILE}`,
      `build:true:true:${DERIVED_CONFIG_FILE}`,
    ]);

    const doc = parseDocument(readFileSync(join(paperRoot, DERIVED_CONFIG_FILE), 'utf8'));
    // extends chain written in pass 1
    expect(doc.getIn(['extends', 0])).toBe(`${engineRoot}/paper-base.yml`);
    expect(doc.getIn(['extends', 1])).toBe('.journal/editions/fixture-edition.yml');
    expect(doc.getIn(['extends', 2])).toBe('.journal/brand/brand.yml');
    // the full typst entry in myst.oak.yml (oak's template, articles kept)
    expect(doc.getIn(['project', 'exports', 0, 'template'])).toBe(
      join(engineRoot, 'templates', 'typst'),
    );
    expect(doc.getIn(['project', 'exports', 0, 'articles', 0, 'file'])).toBe('index.md');
    // oak sets `output` too, so the PDF's path does not depend on the config's filename
    expect(doc.getIn(['project', 'exports', 0, 'output'])).toBe(TYPST_OUTPUT);
    // The theme is set and the author's `youtube` option is kept as written: pass 2 does not
    // touch options, and loadConfig's resolved value ('…/x') is never written back.
    expect(doc.getIn(['site', 'template'])).toBe(themeZipUrl());
    expect(doc.getIn(['project', 'options', 'youtube'])).toBe('https://youtu.be/dQw4w9WgXcQ');

    expect(res.resolvedProject.id).toBe('fixture-2026-sample-paper');
  });

  it('honours assetOverrides (local typst template, omitted site template)', async () => {
    const paperRoot = tmpPaper();
    const { edge } = fakeEdge();
    await runBuild({
      paperRoot,
      engineRoot: '.engine',
      journalRoot: '.journal',
      baseUrl: '',
      assetOverrides: { typstTemplate: '/local/typst', siteTemplate: null },
      edge,
    });
    const doc = parseDocument(readFileSync(join(paperRoot, DERIVED_CONFIG_FILE), 'utf8'));
    expect(doc.getIn(['project', 'exports', 0, 'template'])).toBe('/local/typst');
    expect(doc.getIn(['site', 'template'])).toBeUndefined(); // omitted → myst default theme
  });

  it("picks up the journal's typst_template and absolutizes it ([R76])", async () => {
    const paperRoot = tmpPaper();
    const journalRoot = mkdtempSync(join(tmpdir(), 'oak-journal-'));
    writeFileSync(join(journalRoot, 'journal.yml'), 'name: J\ntypst_template: ./typst-template\n');

    const { edge } = fakeEdge();
    const res = await runBuild({
      paperRoot,
      engineRoot: '.engine',
      journalRoot,
      baseUrl: '',
      // the journal's template wins over the one in oak's checkout
      edge,
    });

    const doc = parseDocument(readFileSync(join(paperRoot, DERIVED_CONFIG_FILE), 'utf8'));
    expect(doc.getIn(['project', 'exports', 0, 'template'])).toBe(
      join(journalRoot, 'typst-template'),
    );
    // nothing was overridden, so no override warning
    expect(res.warnings.join(' ')).not.toMatch(/overrides the journal/);
  });

  it("never writes the author's myst.yml: it is unchanged after a build [R71]", async () => {
    const paperRoot = tmpPaper();
    const authorPath = join(paperRoot, 'myst.yml');
    const before = readFileSync(authorPath); // raw bytes, not a yaml round-trip

    const { edge } = fakeEdge();
    await runBuild({
      paperRoot,
      engineRoot: tmpEngine(),
      journalRoot: '.journal',
      baseUrl: '/p',
      edge,
    });

    expect(readFileSync(authorPath).equals(before)).toBe(true);
    // and oak's output is written beside it
    expect(existsSync(join(paperRoot, DERIVED_CONFIG_FILE))).toBe(true);
  });

  it('derived config is regenerated from the author config, not accumulated ([R71])', async () => {
    const paperRoot = tmpPaper();
    const engineRoot = tmpEngine();
    const run = () =>
      runBuild({
        paperRoot,
        engineRoot,
        journalRoot: '.journal',
        baseUrl: '/p',
        edge: fakeEdge().edge,
      });

    await run();
    const first = readFileSync(join(paperRoot, DERIVED_CONFIG_FILE), 'utf8');
    await run();
    const second = readFileSync(join(paperRoot, DERIVED_CONFIG_FILE), 'utf8');

    // Pass 1 always reads the author's myst.yml, so a second build gives the same result.
    expect(second).toBe(first);
    expect(first).toContain('Written by `oak build`');
  });
});

describe("an install missing oak's typst template", () => {
  const build = (extra: Partial<Parameters<typeof runBuild>[0]>) => {
    const { edge, calls } = fakeEdge();
    const run = runBuild({
      paperRoot: tmpPaper(),
      engineRoot: '.engine',
      journalRoot: '.journal',
      baseUrl: '',
      edge,
      ...extra,
    });
    return { run, calls };
  };

  it('stops a PDF build with a UserError naming the directory', async () => {
    const { run, calls } = build({});
    const err = await run.catch((e) => e);
    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toContain(join('.engine', 'templates', 'typst'));
    expect(calls.some((c) => c.startsWith('build:'))).toBe(false);
  });

  it('builds when another template wins', async () => {
    const { run, calls } = build({ assetOverrides: { typstTemplate: '/local/typst' } });
    await run;
    expect(calls.some((c) => c.startsWith('build:'))).toBe(true);
  });

  it('builds the site alone (--no-exports)', async () => {
    const { run, calls } = build({ buildOpts: { all: false, html: true } });
    await run;
    expect(calls.some((c) => c.startsWith('build:'))).toBe(true);
  });
});

describe('a typst template URL myst cannot fetch', () => {
  const url = 'https://github.com/o/r.git#a1b2c3d4e5f6';
  const build = (buildOpts?: Parameters<typeof runBuild>[0]['buildOpts']) => {
    const { edge, calls } = fakeEdge();
    const run = runBuild({
      paperRoot: tmpPaper(),
      engineRoot: '.engine',
      journalRoot: '.journal',
      baseUrl: '',
      assetOverrides: { typstTemplate: url },
      buildOpts,
      edge,
    });
    return { run, calls };
  };

  it('stops a PDF build before myst runs, with the zip URL to use', async () => {
    const { run, calls } = build();
    const err = await run.catch((e) => e);
    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toContain('https://github.com/o/r/archive/a1b2c3d4e5f6.zip');
    expect(calls.some((c) => c.startsWith('build:'))).toBe(false);
  });

  it('builds the site alone (--no-exports), which fetches no template', async () => {
    const { run, calls } = build({ all: false, html: true });
    await run;
    expect(calls.some((c) => c.startsWith('build:'))).toBe(true);
  });
});

describe('a build whose export myst did not write', () => {
  const pdf = (root: string) => join(root, TYPST_OUTPUT);
  const typst = (root: string) => ({ id: 'typst-pdf', format: 'typst', output: pdf(root) });

  /** A fake edge that passes `exports(paperRoot)` to `afterExports`, then records a site build. */
  const run = (exports: (paperRoot: string) => ExportOutcome, paperRoot = tmpPaper()) => {
    const { edge, calls } = fakeEdge();
    edge.build = async (dir, _opts, _configFile, afterExports) => {
      afterExports?.(exports(dir));
      calls.push('site');
    };
    const done = runBuild({
      paperRoot,
      engineRoot: '.engine',
      journalRoot: '.journal',
      baseUrl: '',
      assetOverrides: { typstTemplate: '/local/typst' },
      edge,
    });
    return { done, calls, paperRoot };
  };

  it("stops before the site, naming the export and myst's error", async () => {
    const { done, calls } = run((root) => ({
      exports: [typst(root)],
      error: 'Unexpected token \'<\', "<!DOCTYPE "... is not valid JSON',
    }));
    const err = await done.catch((e) => e);
    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toContain(`"typst-pdf" (${join('_build', 'exports', 'paper.pdf')})`);
    expect(err.message).toContain('is not valid JSON');
    expect(calls).not.toContain('site');
  });

  it('stops when myst raised no error but wrote nothing', async () => {
    const err = await run((root) => ({ exports: [typst(root)] })).done.catch((e) => e);
    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toContain(join('_build', 'exports', 'paper.pdf'));
    expect(err.message).toContain('myst reported no error');
  });

  it("stops when the only PDF is a previous build's", async () => {
    const paperRoot = tmpPaper();
    mkdirSync(join(paperRoot, '_build', 'exports'), { recursive: true });
    writeFileSync(pdf(paperRoot), '%PDF');
    const old = new Date(Date.now() - 60_000);
    utimesSync(pdf(paperRoot), old, old);
    const err = await run((root) => ({ exports: [typst(root)] }), paperRoot).done.catch((e) => e);
    expect(err).toBeInstanceOf(UserError);
  });

  it('builds the site when every export was written', async () => {
    const { done, calls } = run((root) => {
      mkdirSync(join(root, '_build', 'exports'), { recursive: true });
      writeFileSync(pdf(root), '%PDF');
      return { exports: [typst(root)] };
    });
    await done;
    expect(calls).toContain('site');
  });

  it('builds the site when no export ran (--no-exports, or a paper declaring none)', async () => {
    const { done, calls } = run(() => ({ exports: [] }));
    await done;
    expect(calls).toContain('site');
  });
});

describe('a missing engine version is a sentence, not a stack', () => {
  it('names the file and the key to put back, as a UserError', async () => {
    // A missing engine_version is a UserError, printed as a sentence without a stack.
    const paperRoot = tmpPaper();
    const pinsPath = join(paperRoot, PINS);
    writeFileSync(pinsPath, readFileSync(pinsPath, 'utf8').replace(/\nengine_version: .*/, ''));

    const err = await runBuild({
      paperRoot,
      engineRoot: '.engine',
      journalRoot: '.journal',
      baseUrl: '',
      edge: fakeEdge().edge,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toContain('.github/actions/engine/pins.yml'); // the file to edit
    expect(err.message).toContain('engine_version'); // where in it
    expect(err.message).toContain('oak upgrade'); // and what changes it for you
  });

  it('refuses the versions the engine action refuses, such as a branch', async () => {
    for (const bad of ['main', 'v1.2.3-rc.1']) {
      const paperRoot = tmpPaper();
      const pinsPath = join(paperRoot, PINS);
      const src = readFileSync(pinsPath, 'utf8').replace(/(\nengine_version: ).*/, `$1${bad}`);
      writeFileSync(pinsPath, src);
      const err = await runBuild({
        paperRoot,
        engineRoot: '.engine',
        journalRoot: '.journal',
        baseUrl: '',
        edge: fakeEdge().edge,
      }).catch((e) => e);
      expect(err, bad).toBeInstanceOf(UserError);
      expect(err.message).toContain(JSON.stringify(bad));
    }
  });
});

describe('a paper folder oak cannot build is a sentence, not a stack', () => {
  it('names the missing myst.yml', async () => {
    const paperRoot = mkdtempSync(join(tmpdir(), 'oak-build-empty-'));
    const err = await runBuild({
      paperRoot,
      engineRoot: '.engine',
      journalRoot: '.journal',
      baseUrl: '',
      edge: fakeEdge().edge,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toContain(join(paperRoot, 'myst.yml'));
  });

  it("names an edition the journal does not have, and the journal's editions", async () => {
    const paperRoot = tmpPaper();
    const journalRoot = mkdtempSync(join(tmpdir(), 'oak-journal-'));
    mkdirSync(join(journalRoot, 'editions'));
    writeFileSync(join(journalRoot, 'editions', '2026.yml'), '');
    const { edge } = fakeEdge();
    edge.loadProject = async () => {
      throw new Error('Cannot find config file');
    };
    const err = await runBuild({
      paperRoot,
      engineRoot: '.engine',
      journalRoot,
      baseUrl: '',
      edge,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toContain('"fixture-edition"');
    expect(err.message).toContain('(it has: 2026)');
  });
});

describe('runStart: compose, then hand off to myst', () => {
  it('composes the same myst.oak.yml as a build and gives it to the server', async () => {
    const paperRoot = tmpPaper();
    const { edge, calls } = fakeEdge();

    await runStart({
      paperRoot,
      engineRoot: '.engine',
      journalRoot: '.journal',
      baseUrl: '',
      startOpts: { port: 3210 },
      edge,
    });

    // Pass 1 loaded myst.oak.yml and myst was given it too, so the preview is what CI builds.
    expect(calls).toEqual([
      `load:${DERIVED_CONFIG_FILE}`,
      `start:${paperRoot}:{"port":3210}:${DERIVED_CONFIG_FILE}`,
    ]);
    // No build ran: the server does its own.
    expect(calls.some((c) => c.startsWith('build:'))).toBe(false);

    const doc = parseDocument(readFileSync(join(paperRoot, DERIVED_CONFIG_FILE), 'utf8'));
    expect(doc.getIn(['extends', 0])).toBe('.engine/paper-base.yml');
    expect(doc.getIn(['project', 'exports', 0, 'output'])).toBe(TYPST_OUTPUT);
  });

  it("does not stop a preview on oak's findings, as a build does", async () => {
    // A new repo has the placeholder id, and that does not stop a preview. (index.md is
    // absent here, which does block `oak build`.)
    const paperRoot = pinnedPaper('oak-start-');
    const { edge, calls } = fakeEdge();

    await runStart({
      paperRoot,
      engineRoot: '.engine',
      journalRoot: '.journal',
      baseUrl: '',
      edge,
    });

    expect(calls.some((c) => c.startsWith('start:'))).toBe(true);
  });
});
