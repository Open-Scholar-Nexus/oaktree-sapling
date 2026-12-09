/**
 * What `oak build` and `oak validate` share: the myst interface and the two-pass write of
 * `myst.oak.yml`. It is separate from build.ts because build also runs validate's `runOakChecks`
 * between the passes, and validate imports this module [R82].
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as msg from './messages.js';
import type { ISession } from 'myst-cli';
import { compose, extendsChainFor, type ResolvedProject, type ComposeInput } from './compose.js';
import {
  readDoc,
  writeDerivedDoc,
  setExtends,
  applyOwnOverride,
  readEditionRaw,
  readBrandAssetOptions,
  readJournalTypstTemplate,
  DERIVED_CONFIG_FILE,
  dropJournalStamp,
} from './yaml-io.js';
import type { JournalStamp } from './schema.js';
import { readEngineVersion } from './pinned.js';
import type { PaperFromMyst } from './journal-checks.js';

export interface BuildOpts {
  all?: boolean;
  html?: boolean;
  exportsOnly?: boolean;
  /** The website build's server options, as in {@link StartOpts}. */
  port?: number;
  serverPort?: number;
  keepHost?: boolean;
}

/** The exports that myst ran and its first error, passed to {@link MystEdge.build}'s
 *  `afterExports`. */
export interface ExportOutcome {
  /** Every export that myst ran, as it resolved them; `output` is absolute. */
  exports: Array<{ id?: string; format: string; output: string }>;
  /** myst's first export error, on one line; undefined when it raised none. */
  error?: string;
}

/** The `myst start` options `oak start` passes through, under myst's names. */
export interface StartOpts {
  port?: number;
  serverPort?: number;
  headless?: boolean;
  keepHost?: boolean;
  template?: string;
  baseurl?: string;
}

/**
 * The interface to myst, implemented in myst.ts. `configFile` picks the config myst reads
 * [R71]; without it myst reads the author's `myst.yml`, which only a `validate` with nothing to
 * compose wants [R82].
 */
export interface MystEdge {
  /** The project as myst resolves it. */
  loadProject(dir: string, configFile?: string): Promise<ResolvedProject>;
  /**
   * Builds from within `dir`: the exports `opts` asks for, then the site. Between the two,
   * `afterExports` gets the exports that myst ran and its first error, and may throw to stop the
   * build.
   */
  build(
    dir: string,
    opts: BuildOpts,
    configFile?: string,
    afterExports?: (outcome: ExportOutcome) => void,
  ): Promise<void>;
  /** Starts the dev server from within `dir` and resolves once it is up. The caller must keep
   *  the process alive. */
  start(dir: string, opts: StartOpts, configFile?: string): Promise<void>;
  /**
   * Loads and processes the project, then runs `fn` with the session, for the editorial checks.
   * They need processed mdast, not a build.
   */
  withProjectSession<T>(
    dir: string,
    fn: (session: ISession) => Promise<T>,
    configFile?: string,
  ): Promise<T>;
  /** The part of a check file's `paper` that MyST provides: the paper at `root`, read from a
   *  `withProjectSession` session [R208]. */
  paperForChecks(session: ISession, root: string): PaperFromMyst;
}

export interface MaterializeInput {
  paperRoot: string;
  engineRoot: string;
  journalRoot: string | null;
  /** Which journal checkout `journalRoot` is, for the derived config ({@link JournalStamp}). */
  journalStamp?: JournalStamp;
  baseUrl: string;
  assetOverrides?: ComposeInput['assetOverrides'];
  pdfDownload?: ComposeInput['pdfDownload'];
  edge: MystEdge;
}

export interface MaterializeResult {
  /** The author's config merged with its `extends:` chain. It holds every field the layers
   *  declare, but not compose's additions, which are only in the derived file. */
  resolvedProject: ResolvedProject;
  /** `<paperRoot>/myst.oak.yml`, the file myst reads. */
  derivedPath: string;
  extendsChain: string[];
  /** The edition, read from the author's config before the merge, as the engine action does. */
  edition: string;
  /** compose's warnings, including the one for building without a journal. */
  warnings: string[];
  /** The typst template compose chose; undefined without a typst export. */
  typstTemplate?: string;
}

/**
 * Writes `<paperRoot>/myst.oak.yml` in two passes [R71], for both `oak build` and `oak validate`
 * [R82]. The file stays: myst exits the process on success, and the paper template gitignores
 * it.
 *
 * `preflight` runs between the passes and may throw; `oak build` uses it to stop a broken paper
 * before compose.
 */
export async function materializeDerived(
  input: MaterializeInput,
  preflight?: (project: ResolvedProject, ctx: { edition: string }) => void,
): Promise<MaterializeResult> {
  const {
    paperRoot,
    engineRoot,
    journalRoot,
    journalStamp,
    baseUrl,
    assetOverrides,
    pdfDownload,
    edge,
  } = input;

  // The author's config is read, never written [R71].
  const authorPath = join(paperRoot, 'myst.yml');
  const derivedPath = join(paperRoot, DERIVED_CONFIG_FILE);
  if (!existsSync(authorPath)) throw new msg.UserError(msg.build.noMystYml(authorPath));
  const doc = readDoc(authorPath);

  // The edition, read before the merge.
  const edition = readEditionRaw(doc, authorPath);
  // Refuses a pinned version that is not a release tag, also when OAK_USE_RUNNING skips `handOff`.
  readEngineVersion(paperRoot);

  // Pass 1. The author's config fills the derived file's base, where myst's merge is predictable,
  // and the engine layers stay `extends:`. Extending the author's myst.yml instead would make its
  // precedence over the edition unpredictable [R72].
  const { extendsChain } = extendsChainFor({ engineRoot, journalRoot, edition });
  setExtends(doc, extendsChain);
  // The {@link JournalStamp} is oak's to write; `oak validate` warns about an author's.
  dropJournalStamp(doc);
  writeDerivedDoc(derivedPath, doc);

  const resolvedProject = await edge.loadProject(paperRoot, DERIVED_CONFIG_FILE).catch((e) => {
    // myst names only the missing file, so an edition the journal does not have is named here.
    if (journalRoot && !existsSync(join(journalRoot, 'editions', `${edition}.yml`))) {
      const have = journalEditions(journalRoot);
      throw new msg.UserError(
        msg.build.editionNotInJournal(edition, authorPath, journalRoot, have),
      );
    }
    throw e;
  });

  preflight?.(resolvedProject, { edition });

  // Read from brand.yml itself, so compose resolves only the brand's own assets against the
  // journal root [R62].
  const brandAssets = journalRoot ? readBrandAssetOptions(journalRoot) : undefined;

  // The journal's typst template, read the same way from journal.yml [R76].
  const journalTypstTemplate = journalRoot ? readJournalTypstTemplate(journalRoot) : undefined;

  // compose, including the version cross-check.
  const result = compose({
    paperRoot,
    engineRoot,
    journalRoot,
    resolvedProject,
    edition,
    baseUrl,
    assetOverrides,
    pdfDownload,
    brandAssets,
    journalTypstTemplate,
    journal: journalStamp,
  });

  // Pass 2 sets the export's `template` and `output`. `output` fixes the PDF path;
  // the default derives it from the file declaring the export, a path that the build never writes.
  applyOwnOverride(doc, result.ownOverride);
  writeDerivedDoc(derivedPath, doc);

  const typstTemplate = result.ownOverride.project?.exports?.[0]?.['template'] as
    string | undefined;
  return {
    resolvedProject,
    derivedPath,
    extendsChain,
    edition,
    warnings: result.warnings,
    typstTemplate,
  };
}

/** The edition ids under `<journalRoot>/editions/`, sorted. */
function journalEditions(journalRoot: string): string[] {
  const dir = join(journalRoot, 'editions');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.yml'))
    .map((f) => f.slice(0, -'.yml'.length))
    .sort();
}
