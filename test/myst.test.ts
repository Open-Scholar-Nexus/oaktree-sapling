import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const seen: (string | undefined)[] = [];
vi.mock('myst-cli', () => ({
  Session: class {},
  loadConfig: vi.fn(),
  build: vi.fn(async () => {
    seen.push(process.env.NODE_OPTIONS);
  }),
  collectAllBuildExportOptions: vi.fn(async () => []),
  localArticleExport: vi.fn(),
  startServer: vi.fn(),
  processProject: vi.fn(),
  findCurrentProjectAndLoad: vi.fn(),
  findCurrentSiteAndLoad: vi.fn(),
  filterPages: vi.fn(),
  resolveFrontmatterParts: vi.fn(),
  selectFile: vi.fn(),
  selectors: {},
}));

const { createMystEdge } = await import('../src/myst.js');
const FLAG = '--network-family-autoselection-attempt-timeout=10000';

describe('createMystEdge build', () => {
  const before = process.env.NODE_OPTIONS;
  afterEach(() => {
    seen.length = 0;
    if (before === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = before;
  });

  it('gives the site build a longer connect wait per address, then restores NODE_OPTIONS', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oak-myst-'));
    process.env.NODE_OPTIONS = '--max-old-space-size=4096';
    await createMystEdge().build(dir, { html: true }, join(dir, 'myst.oak.yml'));
    expect(seen).toEqual([`--max-old-space-size=4096 ${FLAG}`]);
    expect(process.env.NODE_OPTIONS).toBe('--max-old-space-size=4096');

    delete process.env.NODE_OPTIONS;
    await createMystEdge().build(dir, { html: true }, join(dir, 'myst.oak.yml'));
    expect(seen[1]).toBe(FLAG);
    expect(process.env.NODE_OPTIONS).toBeUndefined();
  });
});
