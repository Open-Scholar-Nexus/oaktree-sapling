/**
 * Which release of oak a repo gets by default: `oak upgrade` without `--to`. It writes it into the
 * repo, and a dev release will be deleted when pruned (RELEASING.md), so it must be a stable one.
 * `oak bootstrap` pins the running oak's own version, and looks the newest release up only to say
 * when a newer one exists (engine-version.test.ts).
 *
 * `latestEngineRelease` must use `repos/<repo>/releases/latest`, the newest release that is
 * neither a draft nor a pre-release; `gh release list --limit 1` sorts by date and includes
 * pre-releases. Those tests read the source, like `messages.test.ts`. The conformance check runs
 * with a stub `gh` on PATH.
 *
 * A repo with only pre-releases has no stable release, so the message says that, not "no
 * releases", and names the flag that picks a pre-release.
 */
import { describe, it, expect, vi } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as msg from '../src/messages.js';
import { UserError } from '../src/messages.js';
import { latestEngineRelease } from '../src/gh.js';

const srcDir = join(fileURLToPath(new URL('..', import.meta.url)), 'src');

/** The body of `latestEngineRelease`, from its signature to its closing brace. */
function resolverBody(): string {
  const src = readFileSync(join(srcDir, 'gh.ts'), 'utf8');
  const start = src.indexOf('export function latestEngineRelease');
  expect(start, 'latestEngineRelease has been renamed or removed').toBeGreaterThan(-1);
  const end = src.indexOf('\n}', start);
  return src.slice(start, end);
}

describe('the release a repo gets by default', () => {
  it('resolves through releases/latest, which excludes pre-releases', () => {
    const body = resolverBody();
    expect(body).toContain('releases/latest');
  });

  it('never resolves by taking the first of a date-sorted release list', () => {
    // `gh release list --limit 1` returns a dev release.
    const body = resolverBody();
    expect(body).not.toMatch(/'release',\s*'list'/);
    expect(body).not.toContain('--limit');
  });

  it('reads only a 404 as "no stable release"; other failures throw', () => {
    const body = resolverBody();
    expect(body).toMatch(/HTTP 404/);
    expect(body).toMatch(/throw e;/);
  });

  it('tells a repo with only pre-releases how to name one', () => {
    // "no releases" would contradict the releases page.
    const m = msg.upgrade.noStableRelease('me/engine');
    expect(m).not.toMatch(/no releases found/);
    expect(m).toMatch(/pre-release/);
    expect(m).toMatch(/--to <tag>/);
  });
});

// The gh stub is a shell script, which Windows cannot run.
describe.skipIf(process.platform === 'win32')(
  'latestEngineRelease picks only a release that passed conformance',
  () => {
    /** Runs it with a stub `gh` first on PATH: `releases/latest` answers `latest` (or 404 when
     *  null), and `release download` prints `record` (or fails when null). */
    function latest(latestTag: string | null, record: string | null) {
      const bin = mkdtempSync(join(tmpdir(), 'oak-gh-'));
      writeFileSync(
        join(bin, 'gh'),
        '#!/bin/sh\ncase "$1" in\n' +
          '  api) [ -n "$GH_LATEST" ] || { echo "HTTP 404: Not Found" >&2; exit 1; }; echo "$GH_LATEST" ;;\n' +
          '  release) [ -n "$GH_RECORD" ] || { echo "release asset not found" >&2; exit 1; }; printf "%s" "$GH_RECORD" ;;\n' +
          'esac\n',
      );
      chmodSync(join(bin, 'gh'), 0o755);
      // Stubbed in place: a replaced process.env does not reach the processes oak spawns.
      vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
      vi.stubEnv('GH_LATEST', latestTag ?? '');
      vi.stubEnv('GH_RECORD', record ?? '');
      try {
        return latestEngineRelease('o/engine');
      } finally {
        vi.unstubAllEnvs();
      }
    }

    it('returns the tag when its conformance.json says ok', () => {
      expect(latest('v1.2.0', '{"status":"ok"}')).toBe('v1.2.0');
    });

    it('refuses one whose conformance.json is not ok, or missing, or not JSON', () => {
      for (const record of ['{"status":"failed"}', null, 'not json']) {
        expect(() => latest('v1.2.0', record), String(record)).toThrow(UserError);
      }
    });

    it('returns null when the repo has no stable release', () => {
      expect(latest(null, null)).toBeNull();
    });
  },
);
