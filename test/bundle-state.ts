/**
 * For the tests that run the bundle (`dist/cli.cjs`), which is what the paper workflows run;
 * myst-cli crashes unbundled on Node 24.
 *
 *   - **absent**: skip. `dist/cli.cjs` is gitignored, so a fresh clone has none, and `npm test`
 *     should run anywhere.
 *   - **stale**: fail. A bundle older than the newest file in `src/` runs old code [R71].
 *
 * `npm test` bundles first; this covers runs that do not (`npm run test:watch`, `vitest`, an
 * editor).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTypstVersion } from '../src/release.js';

const engineDir = fileURLToPath(new URL('..', import.meta.url));
export const bundlePath = join(engineDir, 'dist', 'cli.cjs');
export const typstTemplate = join(engineDir, 'templates', 'typst');

/** The newest modification time under src/. */
function newestSourceMtime(): number {
  const srcDir = join(engineDir, 'src');
  if (!existsSync(srcDir)) return 0;
  return readdirSync(srcDir, { recursive: true })
    .map(String)
    .map((f) => join(srcDir, f))
    .filter((f) => f.endsWith('.ts') && existsSync(f))
    .reduce((max, f) => Math.max(max, statSync(f).mtimeMs), 0);
}

export type BundleState = 'absent' | 'stale' | 'fresh';

export function bundleState(): BundleState {
  if (!existsSync(bundlePath)) return 'absent';
  return statSync(bundlePath).mtimeMs < newestSourceMtime() ? 'stale' : 'fresh';
}

/** Throws when the bundle is stale. Call it from `beforeAll` in tests that run the bundle. */
export function assertBundleNotStale(): void {
  if (bundleState() === 'stale') {
    throw new Error(
      `dist/cli.cjs is OLDER than src/; this suite would exercise stale code and pass.\n` +
        `Run \`npm run bundle\` (\`npm test\` does it for you; \`test:watch\` does not).`,
    );
  }
}

/** Throws unless the `typst` on PATH is the version in `typst.version`, so the PDF tests render
 *  with the typst that a release ships. vitest.config.ts puts `bin/` first on PATH. Call it from
 *  `beforeAll` in tests that render a PDF. */
export function assertPinnedTypst(): void {
  const pinned = readFileSync(join(engineDir, 'typst.version'), 'utf8').trim();
  let found: string | null = null;
  try {
    found = parseTypstVersion(execFileSync('typst', ['--version'], { encoding: 'utf8' }));
  } catch {
    // no typst on PATH
  }
  if (found !== pinned) {
    throw new Error(
      `The PDF tests render with typst ${pinned} (typst.version); PATH has ` +
        `${found ? `typst ${found}` : 'no typst'}.\n` +
        `Run \`npm run fetch:typst\` to install typst ${pinned} in bin/.`,
    );
  }
}
