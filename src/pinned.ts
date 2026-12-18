/**
 * pinned.ts: hands `oak build`, `validate`, `start` and the `release` subcommands to the oak
 * version that the paper pins, and `oak bootstrap` to the one that `--engine-version` names.
 * `oak release` with a version hands over only its subcommands (`cmdReleaseVersion` in cli.ts).
 *
 * The repo's `pins.yml` names the repository, the version and its commit, as in CI, so a local
 * run builds with the same oak. Side effects are injected so the tests stay offline.
 */
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { readDoc } from './yaml-io.js';
import * as msg from './messages.js';
import { UserError } from './messages.js';
import {
  compareEngineVersions,
  ENGINE_COMMIT,
  ENGINE_VERSION,
  GITHUB_REPO,
  JOURNAL_COMMIT,
} from './schema.js';

export type PaperVerb = 'build' | 'validate' | 'start' | 'release';
export type HandoffVerb = PaperVerb | 'bootstrap';

/** Where the version came from: the repo's `pins.yml`, or `--engine-version` and `--engine-repo`. */
export type PinSource = { kind: 'paper'; pinsPath: string } | { kind: 'flag' };

/** Set on the handed-off oak so it never hands off again, and by CI, the tests and engine
 *  development to run this oak. */
export const USE_RUNNING_ENV = 'OAK_USE_RUNNING';

const PINS_FILE = join('.github', 'actions', 'engine', 'pins.yml');

export interface PinnedEngine {
  engineRepo: string;
  version: string;
  /** Absent for `--engine-version`. */
  commit?: string;
}

/** The nearest `pins.yml` from `paperRoot` up to the repo root, so a paper below the root
 *  (co-located) reads the repo's. Outside a git repo, only `paperRoot`'s own. */
export function findPins(paperRoot: string): string | undefined {
  const start = resolve(paperRoot);
  const top = repoRoot(start) ?? start;
  for (let dir = start; ; dir = dirname(dir)) {
    const pins = join(dir, PINS_FILE);
    if (existsSync(pins)) return pins;
    if (dir === top) return undefined;
  }
}

/** The nearest directory from `dir` up that holds `.git`. */
function repoRoot(dir: string): string | undefined {
  for (; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/** The engine pinned in the repo's `pins.yml`: `engine_version`, `engine_commit` and `engine_repo`
 *  (else `defaultRepo`). Undefined when there is no `pins.yml` or no version in it: the verb then
 *  reports it. */
export function readPin(
  paperRoot: string,
  defaultRepo: string,
): (PinnedEngine & { pinsPath: string }) | undefined {
  const pinsPath = findPins(paperRoot);
  if (!pinsPath) return undefined;
  let doc;
  try {
    doc = readDoc(pinsPath);
  } catch {
    return undefined;
  }
  const str = (key: string): string | undefined => {
    const v = doc.get(key);
    return typeof v === 'string' && v ? v : undefined;
  };
  const version = str('engine_version');
  if (!version) return undefined;
  const commit = str('engine_commit') ?? '';
  return { engineRepo: str('engine_repo') ?? defaultRepo, version, commit, pinsPath };
}

/** `engine_version` from the repo's `pins.yml`, as the engine action reads it. Throws a
 *  {@link UserError} when it is missing or is not an {@link ENGINE_VERSION}. */
export function readEngineVersion(paperRoot: string): string {
  const { value, pinsPath } = readPinsValue(paperRoot, 'engine_version');
  if (!value || !pinsPath) throw new UserError(msg.build.missingEngineVersion(paperRoot));
  if (!ENGINE_VERSION.test(value)) throw new UserError(msg.build.badEngineVersion(value, pinsPath));
  return value;
}

/** A string from the repo's `pins.yml` ({@link findPins}) and the file's path. `value` is
 *  undefined when the file or the key is absent. */
export function readPinsValue(
  paperRoot: string,
  key: 'engine_repo' | 'journal_repo' | 'engine_version' | 'engine_commit',
): { value?: string; pinsPath?: string } {
  const pinsPath = findPins(paperRoot);
  const v = pinsPath ? readDoc(pinsPath).get(key) : undefined;
  return { value: typeof v === 'string' && v ? v : undefined, pinsPath };
}

/** The journal that the repo's `pins.yml` names: `journal_repo`, and `journal_commit` when the
 *  paper pins one. Throws a {@link UserError} when `journal_commit` is not a full commit hash
 *  ({@link JOURNAL_COMMIT}), or is set while the paper is its own journal. */
export function readJournalPin(
  paperRoot: string,
  verb: msg.JournalVerb,
): { repo?: string; commit?: string } {
  const pinsPath = findPins(paperRoot);
  if (!pinsPath) return {};
  const doc = readDoc(pinsPath);
  const repo = doc.get('journal_repo');
  const repoValue = typeof repo === 'string' && repo ? repo : undefined;
  if (!doc.has('journal_commit')) return { repo: repoValue };
  const commit = doc.get('journal_commit');
  if (typeof commit !== 'string' || !JOURNAL_COMMIT.test(commit)) {
    throw new UserError(msg.build.badJournalCommit(verb, String(commit), pinsPath));
  }
  // The paper's own commit is its journal's, so a second commit here would be ignored.
  if (!repoValue || repoValue === '.') {
    throw new UserError(msg.build.journalCommitOwnJournal(verb, pinsPath));
  }
  return { repo: repoValue, commit };
}

/** `$XDG_CACHE_HOME`, or `~/.cache` when it is unset or relative (XDG requires absolute). */
export function cacheHome(env: NodeJS.ProcessEnv, home: string): string {
  const xdg = env.XDG_CACHE_HOME;
  return xdg && isAbsolute(xdg) ? xdg : join(home, '.cache');
}

export interface HandoffDeps {
  /** Shallow-clones `engineRepo` at `tag` into the empty directory `dest`; throws on failure. */
  clone(engineRepo: string, tag: string, dest: string): void;
  /** The commit checked out in `dir`. */
  headCommit(dir: string): string;
  /** Whether `<binDir>/typst --version` runs on this machine. */
  typstRuns(binDir: string): boolean;
  /** Runs `node <cli> ...argv` and returns its exit code. */
  spawn(cli: string, argv: string[], env: NodeJS.ProcessEnv): number | Promise<number>;
  /** Asks before fetching oak from an engine repository other than oak's own. It asks even with
   *  `--yes`, so someone at a terminal has to type yes. */
  confirm(plan: string[]): Promise<boolean>;
  log(line: string): void;
  /** Prints which version runs; {@link HandoffDeps.log} when unset. */
  logRunning?(line: string): void;
}

export interface HandoffContext {
  verb: HandoffVerb;
  /** The verb's arguments, passed on unchanged. */
  argv: string[];
  /** This oak's version as a tag, `v` + OAK_VERSION. */
  running: string;
  defaultRepo: string;
  env: NodeJS.ProcessEnv;
  /** `<cacheRoot>/oak/<owner>/<name>/<tag>` holds each fetched version. */
  cacheRoot: string;
  /** Whether this oak runs from a git checkout, which `engine.zip` is archived from. */
  runningIsCheckout: boolean;
}

/** The verbs that hold the Zenodo token: the `release` steps. They archive oak's checkout into
 *  the deposit, so they never run from the npm package, which has no git history. */
const RELEASE_VERBS: HandoffVerb[] = ['release'];

/** The oldest oak version the `oak release` steps are compatible with, and the
 *  `min_engine_version` in templates/paper/.github/actions/engine/launchers-metadata.yml. A pin
 *  on a branch can name any version, so {@link RELEASE_VERBS} refuse a pin below this one. */
export const RELEASE_MIN_VERSION = 'v0.4.0-dev.6';

/** Throws a {@link UserError} when `version` is below {@link RELEASE_MIN_VERSION}, or is no
 *  version at all. */
export function assertReleasePin(verb: HandoffVerb, version: string): void {
  if ((compareEngineVersions(version, RELEASE_MIN_VERSION) ?? -1) < 0) {
    throw new UserError(msg.pinned.belowReleaseMin(verb, version, RELEASE_MIN_VERSION));
  }
}

/**
 * Runs the verb with the oak the paper pins and returns its exit code, or null when this oak
 * runs it: same version, no readable pin, or {@link USE_RUNNING_ENV} set.
 * Throws a {@link UserError} for a malformed pin, a failed fetch, or a ref with no build.
 */
export async function handOff(
  ctx: HandoffContext & { paperRoot: string },
  deps: HandoffDeps,
): Promise<number | null> {
  if (usesRunning(ctx)) return null;
  const pin = readPin(ctx.paperRoot, ctx.defaultRepo);
  if (!pin) return null;
  return runVersion(pin, { kind: 'paper', pinsPath: pin.pinsPath }, ctx, deps);
}

/**
 * Runs the verb with oak `pin.version` from `pin.engineRepo`, fetched once into the cache, and
 * returns its exit code, or null when this oak is that version or {@link handOff}'s opt-outs
 * apply. Throws as {@link handOff} does.
 */
export async function runVersion(
  pin: PinnedEngine,
  source: PinSource,
  ctx: HandoffContext,
  deps: HandoffDeps,
): Promise<number | null> {
  const { verb } = ctx;
  if (usesRunning(ctx)) return null;
  // CI refuses a malformed commit, so a local run does too, even with no download.
  if (source.kind === 'paper' && !ENGINE_COMMIT.test(pin.commit ?? '')) {
    throw new UserError(msg.pinned.badCommit(verb, pin.commit ?? '', source.pinsPath));
  }
  if (pin.version === ctx.running && (ctx.runningIsCheckout || !RELEASE_VERBS.includes(verb))) {
    return null;
  }

  // Both reach `git clone` and the cache path, so they are checked before either.
  if (!ENGINE_VERSION.test(pin.version)) {
    const where = source.kind === 'paper' ? source.pinsPath : '--engine-version';
    throw new UserError(msg.pinned.badVersion(verb, pin.version, where));
  }
  if (RELEASE_VERBS.includes(verb)) assertReleasePin(verb, pin.version);
  if (!GITHUB_REPO.test(pin.engineRepo)) {
    throw new UserError(msg.pinned.badRepo(verb, pin.engineRepo, source));
  }

  const dir = join(ctx.cacheRoot, 'oak', ...pin.engineRepo.split('/'), pin.version);
  if (!existsSync(dir)) {
    // Another repository's code runs only once the user confirms it.
    if (
      pin.engineRepo !== ctx.defaultRepo &&
      !(await deps.confirm([msg.pinned.otherRepo(verb, pin, source, ctx.defaultRepo)]))
    ) {
      return 2;
    }
    deps.log(msg.pinned.downloading(verb, pin, dir));
    fetchInto(dir, pin, source, verb, deps);
  }
  // A tag moved after the pin was written, or a cache filled before it moved.
  if (pin.commit) {
    const head = deps.headCommit(dir);
    if (head !== pin.commit) throw new UserError(msg.pinned.commitMismatch(verb, pin, head, dir));
  }
  const cli = join(dir, 'dist', 'cli.cjs');
  if (!existsSync(cli)) throw new UserError(msg.pinned.noBuild(verb, pin, source, dir));

  const running = msg.pinned.running(verb, pin, source, dir, ctx.running);
  if (deps.logRunning) deps.logRunning(running);
  else deps.log(`${running}\n`);
  const env: NodeJS.ProcessEnv = { ...ctx.env, [USE_RUNNING_ENV]: '1' };
  // The release's typst is built for linux x86_64 only; `ci/run.sh` makes the same check.
  const bin = join(dir, 'bin');
  if (deps.typstRuns(bin)) env.PATH = env.PATH ? bin + delimiter + env.PATH : bin;
  return deps.spawn(cli, [verb, ...ctx.argv], env);
}

function usesRunning(ctx: HandoffContext): boolean {
  return !!ctx.env[USE_RUNNING_ENV];
}

/** Clones beside `dir` and renames it in, so only a complete clone sits at `dir`. */
function fetchInto(
  dir: string,
  pin: PinnedEngine,
  source: PinSource,
  verb: HandoffVerb,
  deps: HandoffDeps,
): void {
  mkdirSync(dirname(dir), { recursive: true });
  const tmp = mkdtempSync(join(dirname(dir), `.${pin.version}-`));
  try {
    deps.clone(pin.engineRepo, pin.version, tmp);
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    const why = err instanceof Error ? err.message : String(err);
    throw new UserError(msg.pinned.fetchFailed(verb, pin, source, why));
  }
  try {
    renameSync(tmp, dir);
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    // Another oak finished the same clone first.
    if (!existsSync(dir)) throw err;
  }
}
