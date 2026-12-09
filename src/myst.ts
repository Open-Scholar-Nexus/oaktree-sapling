/**
 * The only module that imports myst-cli, so the rest of oak is testable without it. oak calls
 * myst as a library, not a subprocess [design §7a].
 *
 * `loadConfig` does not set the current project and site. `build`, `start` and
 * `withProjectSession` first run `findCurrentProjectAndLoad`, and `findCurrentSiteAndLoad` when
 * they build or serve HTML, as the myst CLI does.
 */
import {
  Session,
  loadConfig,
  build,
  collectAllBuildExportOptions,
  localArticleExport,
  startServer,
  processProject,
  findCurrentProjectAndLoad,
  findCurrentSiteAndLoad,
  filterPages,
  resolveFrontmatterParts,
  selectFile,
  selectors,
} from 'myst-cli';
import type { ISession } from 'myst-cli';
import type { PageFrontmatter } from 'myst-frontmatter';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { MystEdge, StartOpts } from './materialize.js';
import type { ResolvedProject } from './compose.js';
import { readFileFrontmatter, type PaperFromMyst, type Parts } from './journal-checks.js';

/** Each frontmatter part's tree, from {@link resolveFrontmatterParts}, as Curvenote's checks read it. */
function partTrees(
  session: ISession,
  frontmatter: Parameters<typeof resolveFrontmatterParts>[1],
): Parts {
  const resolved = resolveFrontmatterParts(session, frontmatter) ?? {};
  return Object.fromEntries(Object.entries(resolved).map(([name, { mdast }]) => [name, mdast]));
}

/**
 * NODE_OPTIONS for the theme's renderer, which myst runs as a child process in the site build.
 * The renderer connects to myst's content server at `localhost`, which listens on only one of
 * `::1` and `127.0.0.1`. Waiting 10 s on each address lets a busy renderer still reach the one
 * that listens; the other refuses at once, so the wait adds no time.
 * https://nodejs.org/api/cli.html#--network-family-autoselection-attempt-timeout
 */
function withRendererNodeOptions(nodeOptions: string | undefined): string {
  const flag = '--network-family-autoselection-attempt-timeout=10000';
  return nodeOptions ? `${nodeOptions} ${flag}` : flag;
}

export function createMystEdge(): MystEdge {
  /**
   * One Session per config file [R71]. `configFiles` makes myst read the derived config and
   * ignore the author's `myst.yml`. `build` and a composed `validate` read the derived config; a
   * `validate` with nothing to compose reads the author's [R82].
   */
  const sessions = new Map<string, Session>();
  const sessionFor = (configFile?: string): Session => {
    const key = configFile ?? '';
    let s = sessions.get(key);
    if (!s) {
      s = configFile ? new Session({ configFiles: [configFile] }) : new Session();
      sessions.set(key, s);
    }
    return s;
  };

  return {
    async loadProject(dir: string, configFile?: string): Promise<ResolvedProject> {
      const res = await loadConfig(sessionFor(configFile), dir);
      return (res?.project ?? {}) as ResolvedProject;
    },
    async build(dir, opts, configFile, afterExports): Promise<void> {
      const session = sessionFor(configFile);
      const prev = process.cwd();
      process.chdir(dir);
      try {
        // Sets the current project, as the myst CLI does.
        await findCurrentProjectAndLoad(session, dir);
        const site = !opts.exportsOnly;
        if (site) await findCurrentSiteAndLoad(session, dir);

        // myst's `build` logs a failed export and continues, and its HTML build ends the
        // process, so oak runs the exports itself and reports them before the site.
        const exports =
          opts.exportsOnly || opts.all
            ? await collectAllBuildExportOptions(session, [], { all: true })
            : [];
        let error: string | undefined;
        if (exports.length) {
          try {
            await localArticleExport(session, exports, { throwOnFailure: true });
          } catch (e) {
            error = String((e as Error)?.message ?? e)
              .replace(/\s+/g, ' ')
              .trim();
          }
        }
        afterExports?.({
          exports: exports.map((e) => ({ id: e.id, format: e.format, output: e.output })),
          error,
        });

        // Given no format, myst's `build` runs no exports, only the site. It disposes the session
        // when it ends, closing any Jupyter kernel. The site build runs myst's app and content
        // servers, with these options when given.
        if (site) {
          const nodeOptions = process.env.NODE_OPTIONS;
          process.env.NODE_OPTIONS = withRendererNodeOptions(nodeOptions);
          try {
            await build(session, [], {
              html: opts.html,
              port: opts.port,
              serverPort: opts.serverPort,
              keepHost: opts.keepHost,
            });
          } finally {
            if (nodeOptions === undefined) delete process.env.NODE_OPTIONS;
            else process.env.NODE_OPTIONS = nodeOptions;
          }
        } else session.dispose();
      } finally {
        process.chdir(prev);
      }
    },
    async start(dir: string, opts: StartOpts, configFile?: string): Promise<void> {
      const session = sessionFor(configFile);
      // The directory stays changed: the server keeps running and resolves paths from cwd.
      process.chdir(dir);
      // Sets the current site and project, which the server serves.
      await findCurrentProjectAndLoad(session, dir);
      await findCurrentSiteAndLoad(session, dir);
      await startServer(session, opts);
    },
    async withProjectSession<T>(
      dir: string,
      fn: (session: ISession) => Promise<T>,
      configFile?: string,
    ): Promise<T> {
      // `oak validate` passes the derived config, so the checks read what gets published [R82].
      // It passes none when there is nothing to compose.
      const session = sessionFor(configFile);
      const prev = process.cwd();
      process.chdir(dir);
      try {
        // The curvenote checks read the project from cwd, so cwd must be the paper root.
        // Processing to mdast without writing files is enough for the frontmatter and abstract
        // checks.
        await findCurrentProjectAndLoad(session, '.');
        await processProject(session, { path: '.' }, { writeFiles: false, writeTOC: false });
        return await fn(session);
      } finally {
        process.chdir(prev);
      }
    },
    paperForChecks(session: ISession, root: string): PaperFromMyst {
      const state = session.store.getState();
      // myst keys the project by the cwd it loaded from, which has symlinks resolved (on macOS,
      // the temporary folder is under one).
      const key = realpathSync(root);
      const project = selectors.selectLocalProject(state, key);
      if (!project) throw new Error(`myst has no processed project at ${root}`);
      // `filterPages` puts the index page first.
      const pages = filterPages(project).map(({ file }) => {
        const data = selectFile(session, file);
        if (!data) throw new Error(`myst has not processed ${file}`);
        // `file` is relative to the paper root, the cwd `withProjectSession` loaded it from.
        const abs = resolve(root, file);
        return {
          file: abs,
          frontmatter: data.frontmatter,
          fileFrontmatter: readFileFrontmatter(abs),
          mdast: data.mdast,
          parts: partTrees(session, data.frontmatter),
        };
      });
      const projectConfig = selectors.selectLocalProjectConfig(state, key) ?? {};
      return {
        root,
        project: projectConfig,
        // Store state is frozen since myst-cli 1.13; resolveFrontmatterParts only reads it.
        projectParts: partTrees(session, projectConfig as PageFrontmatter),
        pages,
      };
    },
  };
}
