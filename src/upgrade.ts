/**
 * `oak upgrade`: renders a paper's engine-managed files at a target version from the repo's own
 * settings (`pins.yml`, `CODEOWNERS`), compares them with the files on disk, and opens a pull
 * request that sets the target and its commit in `pins.yml` and overwrites the files that differ
 * (CODEOWNERS review applies). `--files-only` leaves the pin as it is. Engine-managed files
 * are never edited by hand, so every difference is reset to the template; a deliberate edit still
 * shows in the pull request. Nothing records a template version, so the differences come from
 * rendering the template again.
 *
 * An up-to-date repo gets no pull request. Without `--to`, the target is the newest stable
 * release, and a pin already past it stays. Each target has its own branch, and running again
 * updates its open pull request. Finding the target, getting the template and opening the pull
 * request are injected.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { join, dirname, posix } from 'node:path';
import { readdirSync, statSync } from 'node:fs';
import { readDoc, writeDoc } from './yaml-io.js';
import {
  renderPins,
  renderCodeowners,
  codeownersColumns,
  type TemplateAnswers,
} from './bootstrap.js';
import * as msg from './messages.js';
import { firstLine, UserError } from './messages.js';
import { err, type Outcome } from './result.js';
import {
  compareEngineVersions,
  ENGINE_COMMIT,
  ENGINE_MANAGED_PATHS,
  ENGINE_VERSION,
  underPaths,
} from './schema.js';
import type { cmdConformanceReset } from './conformance.js';

/** The branch prefix; the target tag follows it. Exported for {@link cmdConformanceReset},
 *  which deletes these branches. */
export const UPGRADE_BRANCH_PREFIX = 'oak/upgrade-';

const PINS_REL = posix.join('.github', 'actions', 'engine', 'pins.yml');

/** The pins.yml key naming the oldest engine the workflows beside it run with. */
export const MIN_ENGINE_KEY = 'min_engine_version';

/** `min_engine_version` from the pins.yml under `root` (a repo or a template), or null when the
 *  file or the key is absent. */
export function readMinEngine(root: string): string | null {
  const pins = join(root, PINS_REL);
  if (!existsSync(pins)) return null;
  const v = readDoc(pins).get(MIN_ENGINE_KEY);
  return typeof v === 'string' && v ? v : null;
}
const CODEOWNERS_REL = 'CODEOWNERS';

/* --------------------------------------------------------------------------
 * Settings read back from the repo (pins.yml, CODEOWNERS, myst.yml)
 * ------------------------------------------------------------------------ */

/** The owner column of the first gated line in CODEOWNERS, or a default. The whole column: a
 *  path may have more than one owner. */
export function ownerFromCodeowners(src: string): string {
  const first = Object.values(codeownersColumns(src))[0];
  return first ?? '@ghost';
}

/** The repo's owner column per gated path, so an owner added by hand survives a resync.
 *  Empty without a CODEOWNERS file. */
function codeownersOnDisk(repoRoot: string): Record<string, string> {
  const co = join(repoRoot, CODEOWNERS_REL);
  return existsSync(co) ? codeownersColumns(readFileSync(co, 'utf8')) : {};
}

/** Where a paper pinned the engine version before pins.yml held it. */
const LEGACY_VERSION_KEY = ['project', 'options', 'oaktree-sapling', 'version'];

/** The repo's settings, and `legacyPin` when `myst.yml` still names the version, which the
 *  upgrade moves into pins.yml. */
export function readAnswers(repoRoot: string): TemplateAnswers & { legacyPin: boolean } {
  // A missing pins.yml means no oak pin here; cmdUpgrade reports that in a sentence.
  const pinsPath = join(repoRoot, PINS_REL);
  const pins = existsSync(pinsPath) ? readDoc(pinsPath) : null;
  const engineRepo = String(pins?.get('engine_repo') ?? '');
  const journalRepo = String(pins?.get('journal_repo') ?? '.');
  let version = String(pins?.get('engine_version') ?? '');
  const commit = String(pins?.get('engine_commit') ?? '');
  const coPath = join(repoRoot, CODEOWNERS_REL);
  const owner = existsSync(coPath) ? ownerFromCodeowners(readFileSync(coPath, 'utf8')) : '@ghost';
  const myst = join(repoRoot, 'myst.yml');
  let edition = '';
  let legacyPin = false;
  if (existsSync(myst)) {
    const doc = readDoc(myst);
    edition = String(doc.getIn(['project', 'options', 'oaktree-sapling', 'edition']) ?? '');
    legacyPin = doc.hasIn(LEGACY_VERSION_KEY);
    if (!version && legacyPin) version = String(doc.getIn(LEGACY_VERSION_KEY) ?? '');
  }
  return { engineRepo, journalRepo, owner, version, commit, edition, legacyPin };
}

/* --------------------------------------------------------------------------
 * Differences: each engine-managed file rendered at the target, compared with the file on disk
 * ------------------------------------------------------------------------ */

/** The template's files under {@link ENGINE_MANAGED_PATHS}. `paper-environment.yml` is gated
 *  but the author's, so like `myst.yml`, `index.md` and `bib.bib` it is never reset. */
function engineManagedFiles(templateAtTarget: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const rel = prefix ? posix.join(prefix, name) : name;
      if (statSync(abs).isDirectory()) walk(abs, rel);
      else if (underPaths(ENGINE_MANAGED_PATHS, rel)) out.push(rel);
    }
  };
  walk(templateAtTarget, '');
  return out.sort();
}

/** Renders one engine-managed file at the target with the repo's settings, keeping its own
 *  CODEOWNERS columns ({@link codeownersOnDisk}). */
export function renderEngineManagedFile(
  templateAtTarget: string,
  rel: string,
  answers: TemplateAnswers,
  owners: Record<string, string> = {},
): string {
  if (rel === PINS_REL) return renderPins(templateAtTarget, answers);
  if (rel === CODEOWNERS_REL)
    return renderCodeowners(
      readFileSync(join(templateAtTarget, rel), 'utf8'),
      answers.owner,
      owners,
    );
  return readFileSync(join(templateAtTarget, rel), 'utf8');
}

/**
 * Files under `.github/` that the target template does not ship. They are reported,
 * not deleted: they may be the repo's own additions (a `dependabot.yml`), so a person decides.
 */
export function extraEngineManagedFiles(repoRoot: string, templateAtTarget: string): string[] {
  const shipped = new Set(engineManagedFiles(templateAtTarget));
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const rel = prefix ? posix.join(prefix, name) : name;
      if (statSync(abs).isDirectory()) walk(abs, rel);
      else if (!shipped.has(rel)) out.push(rel);
    }
  };
  walk(join(repoRoot, '.github'), '.github');
  return out.sort();
}

/**
 * The engine-managed files whose render at the target differs from the file on disk, or that are
 * missing. Returns their relative paths, sorted.
 */
export function computeDrift(
  repoRoot: string,
  templateAtTarget: string,
  answers: TemplateAnswers,
): string[] {
  const changed: string[] = [];
  const owners = codeownersOnDisk(repoRoot);
  for (const rel of engineManagedFiles(templateAtTarget)) {
    const rendered = renderEngineManagedFile(templateAtTarget, rel, answers, owners);
    const onDisk = join(repoRoot, rel);
    if (!existsSync(onDisk) || readFileSync(onDisk, 'utf8') !== rendered) changed.push(rel);
  }
  return changed;
}

/* --------------------------------------------------------------------------
 * Injected, so tests use fakes
 * ------------------------------------------------------------------------ */

/** What `UpgradePr.open` did: opened a pull request, updated the open one on the branch, or
 *  left it as it was because it already had these changes. */
export type PrAction = 'opened' | 'updated' | 'current';

export interface UpgradePr {
  /** Branch, commit as the bot, push, and open the pull request or update the branch's open one. */
  open(
    repoRoot: string,
    opts: { branch: string; title: string; body: string; paths: string[] },
  ): { url: string; action: PrAction };
}

export interface UpgradeDeps {
  /** The latest stable release tag of `engineRepo`, used when `--to` is absent; null when there
   *  is none. Throws when the lookup fails. */
  resolveTarget(engineRepo: string): string | null;
  /** Gets `templates/paper/` of `engineRepo` at `tag`; returns its path and the tag's commit. */
  materializeTemplate(engineRepo: string, tag: string): { root: string; commit: string };
  pr: UpgradePr;
  log(msg: string): void;
  confirm(plan: string[]): Promise<boolean>;
}

export interface UpgradeInput {
  repoRoot: string;
  to?: string; // target tag; else latest release
  filesOnly?: boolean; // leave the pin in pins.yml as it is
}

/** Writes the target version and its commit into `pins.yml`. */
function bumpVersion(repoRoot: string, target: string, commit: string): void {
  const pins = join(repoRoot, PINS_REL);
  const doc = readDoc(pins);
  doc.set('engine_version', target);
  doc.set('engine_commit', commit);
  writeDoc(pins, doc);
}

/** Deletes the version an older paper kept in `myst.yml`. */
function dropLegacyPin(repoRoot: string): void {
  const myst = join(repoRoot, 'myst.yml');
  const doc = readDoc(myst);
  doc.deleteIn(LEGACY_VERSION_KEY);
  writeDoc(myst, doc);
}

/** Overwrites the engine-managed files that differ with their render at the target. */
function resyncFiles(
  repoRoot: string,
  templateAtTarget: string,
  answers: TemplateAnswers,
  drift: string[],
): void {
  const owners = codeownersOnDisk(repoRoot);
  for (const rel of drift) {
    const dest = join(repoRoot, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, renderEngineManagedFile(templateAtTarget, rel, answers, owners));
  }
}

export async function cmdUpgrade(input: UpgradeInput, deps: UpgradeDeps): Promise<Outcome> {
  const { repoRoot, filesOnly = false } = input;
  const answers = readAnswers(repoRoot);
  if (!answers.engineRepo) {
    return err(2, msg.upgrade.notAPaperRepo(PINS_REL));
  }
  // A target oak picked is printed, as in bootstrap, since "the newest right now" cannot be
  // reproduced.
  const targetGiven = Boolean(input.to);
  let target = input.to;
  if (target === undefined) {
    let latest: string | null;
    try {
      latest = deps.resolveTarget(answers.engineRepo);
    } catch (e) {
      if (e instanceof UserError) return err(2, `oak upgrade: ${e.message}`);
      return err(2, msg.upgrade.releaseLookupFailed(answers.engineRepo, firstLine(e)));
    }
    if (latest === null) return err(2, msg.upgrade.noStableRelease(answers.engineRepo));
    target = latest;
  }
  // The target becomes a clone ref, a branch name and the pin, and the engine action refuses any
  // pin that is not an engine version.
  if (!ENGINE_VERSION.test(target)) {
    return err(2, msg.upgrade.badTarget(target, answers.engineRepo, targetGiven));
  }
  if (filesOnly && (!ENGINE_VERSION.test(answers.version) || !ENGINE_COMMIT.test(answers.commit))) {
    return err(2, msg.upgrade.badPin(answers.version, answers.commit));
  }

  // The newest release leaves a newer pin alone. A pin that is not an engine version runs
  // nowhere, so it moves, and so does one still in myst.yml, which no build accepts.
  if (
    !targetGiven &&
    !answers.legacyPin &&
    (compareEngineVersions(answers.version, target) ?? 0) > 0
  ) {
    deps.log(msg.upgrade.pinAhead(answers.version, target, answers.engineRepo));
    return {
      exitCode: 0,
      result: { status: 'ok', target, pin: answers.version, pr: null, pin_ahead: true },
    };
  }
  const { root: templateAtTarget, commit: targetCommit } = deps.materializeTemplate(
    answers.engineRepo,
    target,
  );
  // Same version, new commit: the tag moved since the pin was written, which the pull request
  // shows.
  const commitMoved =
    !filesOnly &&
    answers.version === target &&
    answers.commit !== '' &&
    answers.commit !== targetCommit;
  const versionChanged =
    !filesOnly && (answers.version !== target || answers.commit !== targetCommit);
  const legacyChanged = !filesOnly && answers.legacyPin;
  const drift = computeDrift(repoRoot, templateAtTarget, answers);
  const extra = extraEngineManagedFiles(repoRoot, templateAtTarget);
  const filesChanged = drift.length > 0;

  // The pin and the workflows this run leaves must agree: workflows newer than the pin call
  // verbs it lacks, and on GitHub that fails quietly.
  const pinAfter = filesOnly ? answers.version : target;
  const minEngine = readMinEngine(templateAtTarget);
  if (minEngine) {
    const order = compareEngineVersions(pinAfter, minEngine);
    const why =
      order === null
        ? msg.upgrade.badMinimum(minEngine, target)
        : order < 0
          ? msg.upgrade.belowMinimum(pinAfter, minEngine, filesOnly)
          : null;
    if (why) return err(2, why, { target, pin: pinAfter, min_engine_version: minEngine });
  }

  if (!versionChanged && !filesChanged && !legacyChanged) {
    deps.log(msg.upgrade.upToDate(target, answers.engineRepo, targetGiven));
    // Report files the target no longer ships even when up to date: a retired workflow may
    // still be running.
    if (extra.length) deps.log(msg.upgrade.planExtraFiles(extra));
    return {
      exitCode: 0,
      result: { status: 'ok', target, drift: [], extra, pr: null, up_to_date: true },
    };
  }

  const plan = [
    msg.upgrade.planHeader(repoRoot, target),
    msg.upgrade.planTarget(target, answers.engineRepo, targetGiven),
    ...(commitMoved
      ? [msg.upgrade.planCommitMoved(target, answers.commit, targetCommit)]
      : versionChanged
        ? [msg.upgrade.planBumpVersion(answers.version, target)]
        : []),
    ...(legacyChanged ? [msg.upgrade.planDropLegacyPin] : []),
    filesChanged
      ? msg.upgrade.planResync(drift.length, target, drift.join(', '))
      : msg.upgrade.planFilesMatch(target),
    ...(extra.length ? [msg.upgrade.planExtraFiles(extra)] : []),
    msg.upgrade.planAsPr,
  ];
  if (!(await deps.confirm(plan)))
    return {
      exitCode: 0,
      result: {
        status: 'aborted',
        target,
        reason: msg.prompt.abortedNoPr,
      },
    };

  const paths: string[] = [];
  if (filesChanged) {
    resyncFiles(repoRoot, templateAtTarget, answers, drift);
    paths.push(...drift);
  }
  if (versionChanged) {
    bumpVersion(repoRoot, target, targetCommit);
    if (!paths.includes(PINS_REL)) paths.push(PINS_REL);
  }
  if (legacyChanged) {
    dropLegacyPin(repoRoot);
    paths.push('myst.yml');
  }

  const { url, action } = deps.pr.open(repoRoot, {
    branch: `${UPGRADE_BRANCH_PREFIX}${target}`,
    title: msg.upgrade.prTitle(target),
    body: upgradeBody(target, versionChanged ? targetCommit : null, legacyChanged, drift, extra),
    paths,
  });
  const logs = {
    opened: msg.upgrade.logPrOpened,
    updated: msg.upgrade.logPrUpdated,
    current: msg.upgrade.logPrCurrent,
  };
  deps.log(logs[action](url));
  return {
    exitCode: 0,
    result: {
      status: 'ok',
      target,
      drift,
      extra,
      version_bumped: versionChanged,
      pr: url,
      pr_action: action,
      paths,
    },
  };
}

function upgradeBody(
  target: string,
  newCommit: string | null,
  legacyChanged: boolean,
  drift: string[],
  extra: string[],
): string {
  const lines = [msg.upgrade.prBodyHeader(target), ''];
  if (newCommit) lines.push(msg.upgrade.prBodyVersion(target, newCommit));
  if (legacyChanged) lines.push(msg.upgrade.prBodyLegacyPin);
  if (drift.length) {
    lines.push(msg.upgrade.prBodyFiles(target));
    for (const d of drift) lines.push(`  - \`${d}\``);
  }
  if (extra.length) {
    lines.push('', msg.upgrade.prBodyExtra(target));
    for (const e of extra) lines.push(`  - \`${e}\``);
  }
  lines.push('', msg.upgrade.prBodyFooter);
  return lines.join('\n');
}
