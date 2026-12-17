/**
 * The shell steps in the paper template's workflows, run from the real YAML [R99] [R90].
 * Each test takes a step's `run:` script by id and runs it in bash, so it tests the files
 * that ship.
 *
 * Bash is not a GitHub runner: `${{ }}` expressions, `$GITHUB_OUTPUT` and the shell
 * differ there. So these tests cover the scripts, plus `secrets` in an `if:`, checked
 * below [R172]; conformance runs the workflows on GitHub, which covers the rest of what
 * a workflow can get wrong.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  readFileSync,
  mkdtempSync,
  writeFileSync,
  chmodSync,
  mkdirSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { readdirSync } from 'node:fs';
import { SECRET_MAP } from '../src/bootstrap.js';
import {
  ENGINE_VERSION,
  PAPER_VERSION_TAG,
  compareEngineVersions,
  isStableEngineVersion,
} from '../src/schema.js';

const SHIM = 'templates/paper';
const SITE = 'templates/site';

/** Every template workflow and the engine action, as paths from the repo root. */
const TEMPLATE_FILES = [
  ...readdirSync(join(SHIM, '.github/workflows')).map((f) => join(SHIM, '.github/workflows', f)),
  join(SHIM, '.github/actions/engine/action.yml'),
  ...readdirSync(join(SITE, '.github/workflows')).map((f) => join(SITE, '.github/workflows', f)),
];

/** The `run:` script of the step with this `id` (or `name`), from a template workflow or action. */
function stepScript(file: string, id: string | undefined, name?: string): string {
  const doc = parseDocument(readFileSync(join(SHIM, file), 'utf8')).toJS() as {
    runs?: { steps: Array<Record<string, string>> };
    jobs?: Record<string, { steps: Array<Record<string, string>> }>;
  };
  const steps = doc.runs
    ? doc.runs.steps
    : Object.values(doc.jobs ?? {}).flatMap((j) => j.steps ?? []);
  const step = steps.find((s) => (id ? s.id === id : s.name === name));
  if (!step?.run) throw new Error(`no step '${id ?? name}' with a run: in ${file}`);
  return step.run;
}

function run(script: string, env: Record<string, string>, cwd?: string) {
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    cwd,
    env: { ...process.env, GITHUB_OUTPUT: '/dev/null', ...env },
  });
  return { code: r.status ?? 1, out: (r.stdout ?? '') + (r.stderr ?? '') };
}

const PINNED_COMMIT = 'c'.repeat(40);

/** Runs the engine action's pin step with `yq` stubbed to print `value` for `engine_version`,
 *  `min` for `min_engine_version` (only from launchers-metadata.yml) and `commit` for
 *  `engine_commit`, and a real GITHUB_OUTPUT file. `meta: false` leaves launchers-metadata.yml
 *  out. */
function refStep(
  value: string,
  min = '',
  commit = PINNED_COMMIT,
  engine = 'o/engine',
  meta = true,
) {
  const script = stepScript('.github/actions/engine/action.yml', 'pin');
  const dir = mkdtempSync(join(tmpdir(), 'oak-ref-'));
  if (meta) {
    mkdirSync(join(dir, '.github/actions/engine'), { recursive: true });
    writeFileSync(join(dir, '.github/actions/engine/launchers-metadata.yml'), '');
  }
  const bin = mkdtempSync(join(tmpdir(), 'oak-bin-'));
  // `min_engine_version` is matched first: it contains `engine_version`.
  writeFileSync(
    join(bin, 'yq'),
    '#!/bin/sh\ncase "$1" in\n' +
      '  *min_engine_version*) case "$2" in *launchers-metadata.yml) printf "%s" "$YQ_MIN" ;; esac ;;\n' +
      '  *engine_version*) printf "%s" "$YQ_VALUE" ;;\n' +
      '  *engine_commit*) printf "%s" "$YQ_COMMIT" ;;\n' +
      '  *engine_repo*) printf "%s" "$YQ_ENGINE" ;;\n' +
      'esac\n',
  );
  chmodSync(join(bin, 'yq'), 0o755);
  const outFile = join(dir, 'gh_output');
  writeFileSync(outFile, '');
  const r = run(
    script,
    {
      PATH: `${bin}:${process.env.PATH}`,
      YQ_VALUE: value,
      YQ_MIN: min,
      YQ_COMMIT: commit,
      YQ_ENGINE: engine,
      GITHUB_OUTPUT: outFile,
    },
    dir,
  );
  return { ...r, output: readFileSync(outFile, 'utf8') };
}

describe('the engine action refuses a malformed pin before echoing it ([R155])', () => {
  // [R41]: a pull request can change its pins.yml, so the rule holds on every event.
  it('refuses an unmerged oak pull request, a raw commit or a branch, on any event', () => {
    for (const v of ['refs/pull/7/merge', 'a'.repeat(40), 'main']) {
      const r = refStep(v);
      expect(r.code).toBe(1);
      expect(r.out).toContain('not a release tag');
      expect(r.output).toBe('');
    }
  });

  it('refuses a version below min_engine_version, which skips checks the workflows need', () => {
    for (const v of ['v0.2.0', 'v0.2.10', 'v0.0.0-dev.49']) {
      const r = refStep(v, 'v0.3.0-dev.1');
      expect(r.code).toBe(1);
      expect(r.out).toContain('need v0.3.0-dev.1 or newer');
      expect(r.output).toBe('');
    }
  });

  it('refuses a missing launchers-metadata.yml, naming the file', () => {
    const r = refStep('v1.0.0', '', PINNED_COMMIT, 'o/engine', false);
    expect(r.code).toBe(1);
    expect(r.out).toContain('launchers-metadata.yml is missing; run oak upgrade');
    expect(r.output).toBe('');
  });

  it('allows min_engine_version and above, its dev releases included', () => {
    for (const v of ['v0.3.0-dev.1', 'v0.3.0-dev.12', 'v0.3.0', 'v0.3.1', 'v0.10.0', 'v1.0.0']) {
      expect(refStep(v, 'v0.3.0-dev.1').code).toBe(0);
    }
  });

  it('refuses a block-scalar version that injects a second $GITHUB_OUTPUT line', () => {
    const r = refStep('v0.0.3\ninjected=PWNED');
    expect(r.code).toBe(1);
    expect(r.output).not.toContain('injected=PWNED');
  });

  it('refuses a version carrying a shell metacharacter', () => {
    for (const v of ['v1;id', 'v1 2', 'v1$(id)', 'v1`id`']) {
      expect(refStep(v).code).toBe(1);
    }
  });

  it('refuses an engine_commit that is not a full lowercase hash, or injects a line', () => {
    for (const c of ['', 'abc123', 'C'.repeat(40), `${PINNED_COMMIT}\ninjected=PWNED`]) {
      const r = refStep('v1.2.3', '', c);
      expect(r.code, JSON.stringify(c)).toBe(1);
      expect(r.out).toContain('not a full commit hash');
      expect(r.output).toBe('');
    }
  });

  it('refuses an engine_repo that is not owner/name, so no line is forged', () => {
    for (const engine of [`o/e\ncommit=${'d'.repeat(40)}`, '../x']) {
      const r = refStep('v1.2.3', '', PINNED_COMMIT, engine);
      expect(r.code, JSON.stringify(engine)).toBe(1);
      expect(r.output).toBe('');
    }
  });

  it('writes one ref= and one commit= line for the versions a paper actually pins', () => {
    for (const v of ['v1.2.3', 'v0.0.0-dev.35']) {
      const r = refStep(v);
      expect(r.code).toBe(0);
      const lines = r.output.trim().split('\n');
      expect(lines.filter((l) => l.startsWith('ref='))).toEqual([`ref=${v}`]);
      expect(lines.filter((l) => l.startsWith('commit='))).toEqual([`commit=${PINNED_COMMIT}`]);
    }
  });
});

describe('the engine action runs only the pinned commit', () => {
  const script = stepScript('.github/actions/engine/action.yml', 'commit');
  /** A checkout at `.engine` with one commit; returns the directory above it and the commit. */
  function engineCheckout(): { dir: string; head: string } {
    const dir = mkdtempSync(join(tmpdir(), 'oak-engine-co-'));
    const engine = join(dir, '.engine');
    const git = (...args: string[]) =>
      spawnSync('git', ['-C', engine, ...args], { encoding: 'utf8' }).stdout.trim();
    mkdirSync(engine);
    spawnSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', engine]);
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    return { dir, head: git('rev-parse', 'HEAD') };
  }

  it('passes when the tag still points at the pinned commit', () => {
    const { dir, head } = engineCheckout();
    expect(run(script, { REF: 'v1.2.3', COMMIT: head }, dir).code).toBe(0);
  });

  it('stops when the tag moved', () => {
    const { dir } = engineCheckout();
    const r = run(script, { REF: 'v1.2.3', COMMIT: PINNED_COMMIT }, dir);
    expect(r.code).toBe(1);
    expect(r.out).toContain('the tag moved');
  });
});

describe('the dispatch step takes args as data, not as script ([R153])', () => {
  const script = stepScript('.github/actions/engine/action.yml', 'dispatch');

  /** The runner substitutes `${{ }}` as text before bash sees the script, so the payload is
   *  given both ways: either way the action is written, this is what would reach it. */
  function dispatch(args: string) {
    const dir = mkdtempSync(join(tmpdir(), 'oak-dispatch-'));
    mkdirSync(join(dir, '.engine/ci'), { recursive: true });
    const stub = join(dir, '.engine/ci/run.sh');
    writeFileSync(stub, '#!/usr/bin/env bash\nprintf "%s\\n" "$@" > argv\n');
    chmodSync(stub, 0o755);
    const r = run(script.replaceAll('${{ inputs.args }}', args), { ARGS: args }, dir);
    const f = join(dir, 'argv');
    return {
      ...r,
      dir,
      argv: existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : [],
    };
  }

  it('does not run a command substitution carried in a tag name', () => {
    // A v* tag reaches the token-bearing publish job; $IFS avoids the space git forbids.
    const d = dispatch('release deposit --tag v1.0.0$(touch${IFS}pwned)');
    expect(existsSync(join(d.dir, 'pwned'))).toBe(false);
    expect(d.argv).toEqual(['release', 'deposit', '--tag', 'v1.0.0$(touch${IFS}pwned)']);
  });

  it('does not run a backquoted command either', () => {
    const d = dispatch('release deposit --tag v1.0.0`touch${IFS}pwned`');
    expect(existsSync(join(d.dir, 'pwned'))).toBe(false);
  });

  it('does not let a metacharacter start a second command', () => {
    const d = dispatch('release deposit --tag v1;touch pwned');
    expect(existsSync(join(d.dir, 'pwned'))).toBe(false);
  });

  it('still splits the verb and its flags into words, as the workflows need', () => {
    expect(dispatch('post-checks --report journal-checks/report.json --repo o/r').argv).toEqual([
      'post-checks',
      '--report',
      'journal-checks/report.json',
      '--repo',
      'o/r',
    ]);
  });

  it('splits without globbing: a word is one argument even if it matches a file', () => {
    const d = dispatch('release deposit --tag v*');
    writeFileSync(join(d.dir, 'v-decoy'), '');
    expect(dispatch('release deposit --tag v*').argv).toEqual([
      'release',
      'deposit',
      '--tag',
      'v*',
    ]);
  });
});

describe('no template run: script puts an expression in the script [R153]', () => {
  /** Every `run:` in the template workflows, with its file and step. */
  function runScripts(): Array<{ where: string; script: string }> {
    const out: Array<{ where: string; script: string }> = [];
    for (const file of TEMPLATE_FILES) {
      const doc = parseDocument(readFileSync(file, 'utf8')).toJS() as {
        runs?: { steps: Array<Record<string, string>> };
        jobs?: Record<string, { steps: Array<Record<string, string>> }>;
      };
      const steps = doc.runs
        ? doc.runs.steps
        : Object.values(doc.jobs ?? {}).flatMap((j) => j.steps ?? []);
      for (const s of steps)
        if (s.run) out.push({ where: `${file}: ${s.id ?? s.name ?? '(unnamed)'}`, script: s.run });
    }
    return out;
  }

  it('every value a script reads arrives through env:, so none can be spliced', () => {
    const spliced = runScripts().filter((s) => s.script.includes('${{'));
    expect(spliced.map((s) => s.where)).toEqual([]);
  });

  it('finds the scripts it claims to check', () => {
    expect(runScripts().length).toBeGreaterThanOrEqual(3);
  });
});

describe('workflow expressions', () => {
  /** Every `if:` in the template workflows, with its step. */
  function conditions(): Array<{ where: string; expr: string }> {
    const out: Array<{ where: string; expr: string }> = [];
    for (const file of TEMPLATE_FILES) {
      const doc = parseDocument(readFileSync(file, 'utf8')).toJS() as {
        runs?: { steps: Array<Record<string, string>> };
        jobs?: Record<string, { if?: string; steps: Array<Record<string, string>> }>;
      };
      for (const [name, job] of Object.entries(doc.jobs ?? {}))
        if (job.if) out.push({ where: `${file}: job ${name}`, expr: job.if });
      const steps = doc.runs
        ? doc.runs.steps
        : Object.values(doc.jobs ?? {}).flatMap((j) => j.steps ?? []);
      for (const s of steps)
        if (s.if) out.push({ where: `${file}: ${s.id ?? s.name ?? '(unnamed)'}`, expr: s.if });
    }
    return out;
  }

  it('no `if:` reads the secrets context', () => {
    // `secrets` cannot be read in an `if:`, and the whole workflow then fails to parse [R172].
    // Read the secret in `env:` and test it in `run:`.
    const offenders = conditions().filter((c) => /\bsecrets\./.test(c.expr));
    expect(offenders.map((c) => c.where)).toEqual([]);
  });

  it('finds the conditions it claims to check', () => {
    expect(conditions().length).toBeGreaterThan(3);
  });

  it('every fromJSON of an engine result tolerates an engine that wrote none', () => {
    // fromJSON('') fails the whole workflow, and an engine older than the templates writes no
    // result.
    const files = readdirSync(join(SHIM, '.github/workflows'));
    const bare = files.flatMap((f) =>
      [...readFileSync(join(SHIM, '.github/workflows', f), 'utf8').matchAll(/fromJSON\(([^)]*)\)/g)]
        .filter((m) => !m[1]!.includes("|| '{}'"))
        .map((m) => `${f}: ${m[0]}`),
    );
    expect(bare).toEqual([]);
  });
});

describe('every secret a job reads comes from an environment', () => {
  interface Job {
    environment?: string | { name: string };
    steps?: Array<{ uses?: string; with?: Record<string, unknown> }>;
  }
  /** Every job in the template workflows, with the secrets it reads and its environment. */
  function jobs(): Array<{ where: string; secrets: string[]; env: string | null; job: Job }> {
    const out = [];
    for (const f of TEMPLATE_FILES.filter((f) => f.includes('/workflows/'))) {
      const doc = parseDocument(readFileSync(f, 'utf8')).toJS() as {
        jobs: Record<string, Job>;
      };
      for (const [name, job] of Object.entries(doc.jobs)) {
        const secrets = [...JSON.stringify(job).matchAll(/\bsecrets\.(\w+)/g)].map((m) => m[1]!);
        const env =
          typeof job.environment === 'string' ? job.environment : (job.environment?.name ?? null);
        out.push({ where: `${f}: job ${name}`, secrets, env, job });
      }
    }
    return out;
  }

  it('a job reading a secret declares an environment bootstrap stores that secret on', () => {
    // A repository secret reaches a workflow on any branch, which an author can push.
    const wrong = jobs().flatMap((j) =>
      j.secrets
        .filter((s) => !SECRET_MAP.find((m) => m.name === s)?.envs.includes(j.env ?? ''))
        .map((s) => `${j.where} reads ${s} under ${j.env ?? 'no environment'}`),
    );
    expect(wrong).toEqual([]);
  });

  it('a job holding a secret never installs the paper environment', () => {
    // Installing runs package scripts, which could read the token from the next step.
    const action = parseDocument(
      readFileSync(join(SHIM, '.github/actions/engine/action.yml'), 'utf8'),
    ).toJS() as { runs: { steps: Array<{ uses?: string; if?: string }> } };
    const setup = action.runs.steps.find((s) => s.uses?.startsWith('mamba-org/setup-micromamba'));
    expect(setup?.if).toContain("inputs.paper-env == 'true'");
    const offenders = jobs()
      .filter((j) => j.secrets.length)
      .filter((j) => (j.job.steps ?? []).some((s) => String(s.with?.['paper-env']) === 'true'))
      .map((j) => j.where);
    expect(offenders).toEqual([]);
  });

  it('finds the jobs it claims to check', () => {
    expect(jobs().filter((j) => j.secrets.length).length).toBeGreaterThanOrEqual(4);
  });
});

/** A template workflow, parsed. */
function workflow(file: string): any {
  return parseDocument(readFileSync(join(SHIM, '.github/workflows', file), 'utf8')).toJS();
}

describe('Build paper holds the Pages deploy while the id is the template placeholder', () => {
  it("the build job's output is the engine's placeholder flag", () => {
    const ci = workflow('build-paper.yml');
    expect(ci.jobs.build.outputs.placeholder).toBe(
      "${{ fromJSON(steps.build.outputs.result || '{}').placeholder }}",
    );
    expect(ci.jobs.build.steps.some((s: any) => s.id === 'build')).toBe(true);
  });

  it('the build job uploads the Pages artifact on a push with a real id, so a deploy-pages re-run finds one', () => {
    const ci = workflow('build-paper.yml');
    const upload = ci.jobs.build.steps.find((s: any) =>
      String(s.uses).startsWith('actions/upload-pages-artifact@'),
    );
    expect(upload.if).toBe(
      "${{ github.event_name != 'pull_request' && fromJSON(steps.build.outputs.result || '{}').placeholder != true }}",
    );
    expect(ci.jobs['deploy-pages'].steps.map((s: any) => String(s.uses).split('@')[0])).toEqual([
      'actions/deploy-pages',
    ]);
  });

  it('the deploy job reads that output', () => {
    expect(workflow('build-paper.yml').jobs['deploy-pages'].if).toContain(
      "needs.build.outputs.placeholder != 'true'",
    );
  });
});

describe('the engine action returns the verb result', () => {
  it('one result output, from the dispatch step', () => {
    const action = parseDocument(
      readFileSync(join(SHIM, '.github/actions/engine/action.yml'), 'utf8'),
    ).toJS() as any;
    expect(Object.keys(action.outputs)).toEqual(['result']);
    expect(action.outputs.result.value).toBe('${{ steps.dispatch.outputs.result }}');
    expect(action.inputs['paper-dir'].default).toBe('.');
  });
});

describe('the templates declare the oldest engine they run with', () => {
  it('launchers-metadata.yml names a release tag, which bootstrap carries into a repo', async () => {
    const { readMinEngine } = await import('../src/upgrade.js');
    const { renderPaperTemplate, LAUNCHERS_METADATA_PATH } = await import('../src/bootstrap.js');
    const min = readMinEngine(SHIM);
    expect(min).toMatch(ENGINE_VERSION);
    const meta = parseDocument(readFileSync(join(SHIM, LAUNCHERS_METADATA_PATH), 'utf8'));
    expect(meta.get('min_engine_version')).toBe(min);
    expect(
      parseDocument(readFileSync(join(SHIM, '.github/actions/engine/pins.yml'), 'utf8')).has(
        'min_engine_version',
      ),
    ).toBe(false);
    const repo = mkdtempSync(join(tmpdir(), 'oak-min-'));
    renderPaperTemplate(SHIM, repo, {
      engineRepo: 'me/engine',
      journalRepo: 'me/journal',
      owner: '@me',
      version: 'v9.9.9',
      edition: 'e',
    });
    expect(readMinEngine(repo)).toBe(min);
    const written = parseDocument(readFileSync(join(repo, LAUNCHERS_METADATA_PATH), 'utf8'));
    expect(written.get('launchers_version')).toBe('v9.9.9');
  });
});

// The copies run in bash on ubuntu runners only.
describe.skipIf(process.platform === 'win32')('version rule parity', () => {
  // The workflows and the release script cannot import TypeScript, so each keeps its own copy of
  // a rule in src/schema.ts.
  /** The pattern of the `[[ ... =~ <pattern> ]]` test in `file`. */
  const pattern = (file: string) => /=~ (\S+) \]\]/.exec(readFileSync(file, 'utf8'))![1]!;
  const matches = (re: string, v: string) =>
    spawnSync('bash', ['-c', `[[ $1 =~ ${re} ]]`, '_', v]).status === 0;
  const engineCopies = ['scripts/cut-engine-release.sh', '.github/workflows/conformance.yml'];
  const stableCopy = '.github/workflows/npm-publish.yml';

  // [input, engine version, stable engine version, paper version tag]
  const cases: Array<[string, boolean, boolean, boolean]> = [
    ['v1.2.3', true, true, true],
    ['v0.0.0', true, true, true],
    ['v0.3.0-dev.12', true, false, false],
    ['v1.2.3-dev.0', true, false, false],
    ['v1.0.0-rc1', false, false, false],
    ['v1.2.3-rc.1', false, false, false],
    ['v1.2.3-0', false, false, false],
    ['v1.2', false, false, false],
    ['1.2.3', false, false, false],
    ['main', false, false, false],
    ['refs/pull/7/merge', false, false, false],
    ['v1.2.3\nx=y', false, false, false],
    ['', false, false, false],
  ];
  it.each(cases)('%j reads the same everywhere', (v, engine, stable, paper) => {
    expect(ENGINE_VERSION.test(v)).toBe(engine);
    expect(isStableEngineVersion(v)).toBe(stable);
    expect(PAPER_VERSION_TAG.test(v)).toBe(paper);
    for (const file of engineCopies) expect(matches(pattern(file), v), file).toBe(engine);
    expect(matches(pattern(stableCopy), v), stableCopy).toBe(stable);
    if (v) expect(refStep(v).code === 0, 'the engine action').toBe(engine);
  });

  // [min_engine_version, pin, passes]
  const order: Array<[string, string, boolean]> = [
    ['v0.3.0-dev.1', 'v0.3.0-dev.2', true],
    ['v0.3.0-dev.10', 'v0.3.0-dev.9', false],
    ['v0.3.0-dev.9', 'v0.3.0', true],
    ['v1.0.0', 'v1.0.0-dev.3', false],
    ['v0.9.9', 'v0.10.0', true],
    ['v1.2.3', 'v1.2.3', true],
    ['v2.0.0', 'v1.99.99', false],
  ];
  it.each(order)(
    'min %s, pin %s: the engine action orders as compareEngineVersions',
    (min, pin, passes) => {
      expect(compareEngineVersions(pin, min)! >= 0).toBe(passes);
      expect(refStep(pin, min).code === 0).toBe(passes);
    },
  );

  it('orders nothing but engine versions', () => {
    expect(compareEngineVersions('main', 'v1.0.0')).toBeNull();
    expect(refStep('v1.0.0', 'v0.3.0-0').code).toBe(1);
  });
});
