/**
 * The deposit logic, with a fake transport (no network) and a fake git context (no git or gh):
 * pagination past 100, finding a deposit by the paper's id first, the journal's metadata from
 * journal.yml, the `deposit/` folder and its reserved names [R28], and prepare and upload,
 * including moving from sandbox to production.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { existsSync, mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import AdmZip from 'adm-zip';
import { parseDocument } from 'yaml';
import {
  ZenodoApi,
  buildMetadata,
  buildBundle,
  paperUrn,
  cmdPrepare,
  cmdUpload,
  readDepositState,
  defaultSiteUrl,
  BundleCollisionError,
  assertBundlePreconditions,
  TemplateArchiveError,
  RESERVED_BUNDLE_NAMES,
  EngineArchiveError,
  ZENODO_PROD,
  ZENODO_SANDBOX,
  readStampedTemplate,
  resolveTemplateDir,
  rebaseBuildPath,
  templateArchiveDir,
  type ZenodoTransport,
  type TransportResponse,
  type GitContext,
  type Deposition,
} from '../src/zenodo.js';

/* --------------------------------------------------------------------------
 * Fakes
 * ------------------------------------------------------------------------ */

interface Recorded {
  method: string;
  url: string;
  opts: Parameters<ZenodoTransport['request']>[2];
}

/** A fake transport driven by a handler; records every call. */
function fakeTransport(handler: (r: Recorded) => { status?: number; json: unknown }): {
  transport: ZenodoTransport;
  calls: Recorded[];
} {
  const calls: Recorded[] = [];
  const transport: ZenodoTransport = {
    async request(method, url, opts): Promise<TransportResponse> {
      const rec = { method, url, opts };
      calls.push(rec);
      let { status = 200, json } = handler(rec);
      // A draft has no files unless the handler lists some.
      if (method === 'GET' && /\/depositions\/\d+\/files$/.test(url) && !Array.isArray(json))
        json = [];
      const text = JSON.stringify(json);
      return { ok: status >= 200 && status < 300, status, text, json: () => json };
    },
  };
  return { transport, calls };
}

const fakeGit: GitContext = {
  async headSha() {
    return 'deadbeef';
  },
  async gitArchive(_root, outZip) {
    // A real zip with what a release of oak commits, so `engine.zip` reads as one.
    const zip = new AdmZip();
    zip.addFile('dist/cli.cjs', Buffer.from('// bundle'));
    zip.addFile('bin/typst', Buffer.from('typst'));
    zip.writeZip(outZip);
  },
  async reviewPr() {
    return '42';
  },
  async fetchCommit() {},
  async showFile(root, _commit, path) {
    // The working tree stands in for the commit.
    const file = join(root, path);
    return existsSync(file) ? readFileSync(file, 'utf8') : null;
  },
  async originRepo() {
    return null;
  },
};

/** Collects what is written to stderr until the test ends, one entry per write. */
function captureStderr(): () => string[] {
  const lines: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((c) => {
    lines.push(String(c));
    return true;
  });
  return () => lines;
}
afterEach(() => {
  vi.restoreAllMocks();
});

const dep = (over: Partial<Deposition> = {}): Deposition => ({
  id: 1,
  conceptrecid: 1,
  submitted: false,
  links: {
    html: 'https://sandbox.zenodo.org/deposit/1',
    bucket: 'https://sandbox.zenodo.org/bucket/1',
  },
  metadata: {},
  ...over,
});

/* --------------------------------------------------------------------------
 * Pagination
 * ------------------------------------------------------------------------ */

describe('listMyDepositions pagination', () => {
  it('walks pages until a short page (past the 100 cap)', async () => {
    // 250 records: full pages of 100, 100, then a short 50, so three requests.
    const all = Array.from({ length: 250 }, (_, i) => dep({ id: i + 1 }));
    const { transport, calls } = fakeTransport(({ opts }) => {
      const page = Number(opts.params?.page);
      const size = Number(opts.params?.size);
      return { json: all.slice((page - 1) * size, page * size) };
    });
    const api = new ZenodoApi(transport, true, 't');
    const got = await api.listMyDepositions();
    expect(got.length).toBe(250);
    expect(calls.length).toBe(3);
    expect(calls[0]!.opts.params).toMatchObject({ size: 100, page: 1 });
  });
});

/* --------------------------------------------------------------------------
 * Finding a deposit: by id first, then by the GitHub repo
 * ------------------------------------------------------------------------ */

describe('findDeposit', () => {
  const id = 'fixture-2026-sample-paper';
  const gh = 'https://github.com/o/r';
  const match = dep({
    id: 7,
    metadata: {
      related_identifiers: [{ identifier: paperUrn(id), relation: 'isVersionOf', scheme: 'urn' }],
    },
  });

  it('matches by id URN first (query keyed on the urn)', async () => {
    const { transport, calls } = fakeTransport(({ opts }) => {
      const q = String(opts.params?.q ?? '');
      return { json: q.includes(paperUrn(id)) ? [match] : [] };
    });
    const api = new ZenodoApi(transport, true, 't');
    const found = await api.findDeposit({ paperId: id, githubUrl: gh });
    expect(found?.id).toBe(7);
    // The first query is the id URN, before the GitHub one.
    expect(String(calls[0]!.opts.params?.q)).toContain(paperUrn(id));
  });

  it('falls back to the GitHub URL when the id finds nothing', async () => {
    const byUrl = dep({ id: 9, metadata: { related_identifiers: [{ identifier: gh }] } });
    const { transport } = fakeTransport(({ opts }) => {
      const q = String(opts.params?.q ?? '');
      return { json: q.includes(gh) ? [byUrl] : [] };
    });
    const api = new ZenodoApi(transport, true, 't');
    const found = await api.findDeposit({ paperId: id, githubUrl: gh });
    expect(found?.id).toBe(9);
  });

  it('does a full scan only when both targeted queries are empty', async () => {
    const buried = dep({ id: 11, metadata: { related_identifiers: [{ identifier: gh }] } });
    let unfilteredCalls = 0;
    const { transport } = fakeTransport(({ opts }) => {
      if (opts.params?.q === undefined) {
        unfilteredCalls++;
        return { json: [buried] };
      }
      return { json: [] }; // targeted queries find nothing (e.g. the search index lags)
    });
    const api = new ZenodoApi(transport, true, 't');
    const found = await api.findDeposit({ paperId: id, githubUrl: gh });
    expect(found?.id).toBe(11);
    expect(unfilteredCalls).toBe(1);
  });
});

/* --------------------------------------------------------------------------
 * Metadata: the journal's text from journal.yml, and the id
 * ------------------------------------------------------------------------ */

describe('buildMetadata', () => {
  const project = {
    id: 'fixture-2026-sample-paper',
    title: 'A Paper',
    license: 'CC-BY-4.0',
    keywords: ['a', 'b'],
    authors: [
      { name: 'Ada', affiliations: ['Inst'], orcid: '0000-0002-1825-0097' },
      { name: 'Placeholder', orcid: '0000-0000-0000-0000' },
    ],
  };

  it('leaves out the blurb for a new journal, and keeps the GitHub and id related identifiers', () => {
    const md = buildMetadata({
      project,
      paperId: project.id,
      githubUrl: 'https://github.com/o/r',
      zenodo: {},
    });
    // Without a journal blurb the description is only the repo and site lines.
    expect(md.description).not.toContain('Program');
    const related = md.related_identifiers as Array<Record<string, string>>;
    expect(related.map((r) => r.identifier)).toContain(paperUrn(project.id));
    expect(related.map((r) => r.identifier)).toContain('https://github.com/o/r');
  });

  it("adds the journal's blurb and the code repository, and no communities field", () => {
    const md = buildMetadata({
      project,
      paperId: project.id,
      githubUrl: 'https://github.com/o/r',
      zenodo: { community: 'fixture-community', description_blurb: 'Made by the Fixture Journal.' },
    });
    expect(md.communities).toBeUndefined();
    expect(JSON.stringify(md)).not.toContain('fixture-community');
    expect(md.description).toContain('Made by the Fixture Journal.');
    expect(md.custom).toEqual({ 'code:codeRepository': 'https://github.com/o/r' });
  });

  it('drops placeholder or malformed ORCIDs with a warning, and keeps valid ones', () => {
    const warnings = captureStderr();
    const authors = [...project.authors, { name: 'Bad Orcid', orcid: '1234' }];
    const md = buildMetadata({
      project: { ...project, authors },
      githubUrl: 'https://github.com/o/r',
      zenodo: {},
    });
    const creators = md.creators as Array<Record<string, unknown>>;
    expect(creators[0]!.orcid).toBe('0000-0002-1825-0097');
    expect(creators[1]!.orcid).toBeUndefined();
    expect(creators[2]!.orcid).toBeUndefined();
    expect(warnings()).toEqual([
      expect.stringMatching(/ORCID "1234" is not valid.*authors\.2.*leaves this ORCID out/),
      expect.stringMatching(/Placeholder \(0000-0000-0000-0000\) is the template's placeholder/),
    ]);
  });

  it('sends every affiliation as a list, from a string, an object or a project affiliation id', () => {
    const md = buildMetadata({
      project: {
        title: 'T',
        license: 'CC-BY-4.0',
        affiliations: [{ id: 'brown', name: 'Brown University' }],
        authors: [
          { name: 'Ada', affiliations: ['Inst A', { name: 'Inst B' }, 'brown'] },
          { name: 'Bo', affiliation: 'Solo Inst' },
          { name: 'Cy' },
        ],
      },
      githubUrl: 'https://github.com/o/r',
      zenodo: {},
    });
    const creators = md.creators as Array<Record<string, unknown>>;
    expect(creators[0]!.affiliations).toEqual([
      { name: 'Inst A' },
      { name: 'Inst B' },
      { name: 'Brown University' },
    ]);
    expect(creators[1]!.affiliations).toEqual([{ name: 'Solo Inst' }]);
    expect(creators[2]!.affiliations).toBeUndefined();
    expect(creators.some((c) => 'affiliation' in c)).toBe(false);
  });

  it('writes each name as "Family, Given", split as MyST parses it', () => {
    const md = buildMetadata({
      project: {
        title: 'T',
        license: 'CC-BY-4.0',
        authors: [
          'Ada Lovelace',
          { name: { given: 'Ada', family: 'Lovelace' } },
          { name: { first: 'Vincent', particle: 'van', surname: 'Gogh' } },
          { name: { forename: 'Ludwig', 'dropping-particle': 'van', last: 'Beethoven' } },
          { name: { given: 'Martin Luther', family: 'King', suffix: 'Jr.' } },
          { name: 'Josiah Carberry' },
          { name: 'Plato' },
          { name: { given: 'Ada', family: 'Lovelace, Countess' } },
        ],
      },
      githubUrl: 'https://github.com/o/r',
      zenodo: {},
    });
    expect((md.creators as Array<{ name: string }>).map((c) => c.name)).toEqual([
      'Lovelace, Ada',
      'Lovelace, Ada',
      'van Gogh, Vincent',
      'Beethoven, Ludwig van',
      'King Jr., Martin Luther',
      'Carberry, Josiah',
      'Plato',
      // Two commas: Zenodo keeps the whole name as the family name.
      'Lovelace, Countess, Ada',
    ]);
  });

  describe("the paper's edition", () => {
    const edition = {
      venue: 'Edition Venue 2025',
      license: 'CC-BY-SA-4.0',
      funding: 'Edition Funder',
      keywords: ['edition'],
    };
    const meta = (project: Record<string, unknown>) =>
      buildMetadata({
        project: { title: 'T', ...project },
        editionProject: edition,
        githubUrl: 'https://github.com/o/r',
        zenodo: {},
      });

    it("fills the venue, licence, funding and keywords the paper's myst.yml leaves unset", () => {
      const md = meta({});
      expect(md.license).toBe('cc-by-sa-4.0');
      expect(md.keywords).toEqual(['edition']);
      expect(md.description).toContain('Edition Venue 2025');
      expect(md.description).toContain('Edition Funder');
    });

    it('refuses a licence Zenodo does not know, naming it, and a paper with no licence', () => {
      expect(() => meta({ license: 'My custom licence' })).toThrow('"My custom licence"');
      expect(() =>
        buildMetadata({ project: { title: 'T' }, githubUrl: 'https://github.com/o/r', zenodo: {} }),
      ).toThrow('has no license');
    });

    it("keeps what the paper's myst.yml sets, and adds its keywords to the edition's", () => {
      const md = meta({ license: 'CC-BY-4.0', venue: 'Paper Venue', keywords: ['paper'] });
      expect(md.license).toBe('cc-by-4.0');
      expect(md.keywords).toEqual(['edition', 'paper']);
      expect(md.description).toContain('Paper Venue');
      expect(md.description).not.toContain('Edition Venue');
    });
  });

  describe("the journal's paper links", () => {
    const yt = {
      option: 'youtube',
      label: 'Seminar recording',
      text: 'Watch on YouTube',
      relation: 'isSupplementedBy' as const,
    };
    const withOptions = (options: Record<string, unknown>, links = [yt]) =>
      buildMetadata({
        project: { title: 'T', license: 'CC-BY-4.0', options },
        githubUrl: 'https://github.com/o/r',
        zenodo: {},
        paperLinks: links,
      });

    it('adds a line and a related identifier from the paper option', () => {
      const md = withOptions({ youtube: 'https://youtu.be/x?a=1&b=2' });
      expect(md.description).toContain(
        '<p>Seminar recording: <a href="https://youtu.be/x?a=1&amp;b=2">Watch on YouTube</a></p>',
      );
      expect(md.related_identifiers).toContainEqual({
        identifier: 'https://youtu.be/x?a=1&b=2',
        relation: 'isSupplementedBy',
        scheme: 'url',
      });
    });

    it('sends the address as the URL parser normalizes it', () => {
      const md = withOptions({ youtube: ' https://YouTu.be/x\ty ' });
      expect(md.description).toContain('<a href="https://youtu.be/xy">');
      const related = md.related_identifiers as Array<Record<string, string>>;
      expect(related.map((r) => r.identifier)).toContain('https://youtu.be/xy');
    });

    it('adds only the line when the link has no relation', () => {
      const { relation: _, ...plain } = yt;
      const md = withOptions({ youtube: 'https://youtu.be/x' }, [plain]);
      expect(md.description).toContain('Watch on YouTube');
      const related = md.related_identifiers as Array<Record<string, string>>;
      expect(related.map((r) => r.identifier)).not.toContain('https://youtu.be/x');
    });

    it('skips a missing option quietly, and a value that is not an http(s) address with a warning', () => {
      for (const [options, warned] of [
        [{}, false],
        [{ youtube: 'javascript:alert(1)' }, true],
        [{ youtube: 'not a url' }, true],
      ] as const) {
        const warnings = captureStderr();
        const md = withOptions(options);
        expect(md.description).not.toContain('Seminar recording');
        expect(JSON.stringify(md.related_identifiers)).not.toContain('isSupplementedBy');
        expect(warnings()).toEqual(
          warned ? [expect.stringContaining('project.options.youtube')] : [],
        );
      }
    });
  });

  it('reads the venue as a string or an object, skips one with no title, and escapes it', () => {
    const description = (venue: unknown, githubUrl = 'g') =>
      String(buildMetadata({ project: { ...project, venue }, githubUrl, zenodo: {} }).description);
    expect(description('My <b>Venue</b>')).toContain('<p>Venue: My &lt;b&gt;Venue&lt;/b&gt;</p>');
    expect(description({ title: 'Other', short_title: 'O' })).toContain('<p>Venue: Other</p>');
    expect(description({ short_title: 'O' })).not.toContain('Venue:');
    expect(description(undefined, 'https://github.com/o/r"x')).toContain(
      'href="https://github.com/o/r&quot;x"',
    );
  });

  it('writes funding as its statement, else each award as its sources, id and name', () => {
    const md = buildMetadata({
      project: {
        ...project,
        affiliations: [{ id: 'nsf', name: 'National Science Foundation' }],
        funding: [
          { statement: 'Funded by the <Fixture> Trust.', awards: [{ id: 'ignored' }] },
          {
            awards: [
              { id: 'G-1', name: 'Big grant', sources: ['nsf'], recipients: ['Ada'] },
              { name: 'Travel award' },
            ],
          },
        ],
      },
      githubUrl: 'https://github.com/o/r',
      zenodo: {},
    });
    const funding = String(md.description).match(/<p>Funding: [^<]*<\/p>/g);
    expect(funding).toEqual([
      '<p>Funding: Funded by the &lt;Fixture&gt; Trust.</p>',
      '<p>Funding: National Science Foundation, G-1, Big grant</p>',
      '<p>Funding: Travel award</p>',
    ]);
  });
});

/* --------------------------------------------------------------------------
 * Bundle: the deposit/ folder and its reserved names [R28]
 * ------------------------------------------------------------------------ */

describe('buildBundle', () => {
  function paperWithDeposit(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'oak-bundle-'));
    writeFileSync(join(root, 'myst.yml'), 'project: {}');
    writeFileSync(join(root, 'paper.pdf'), '%PDF-fake');
    const dd = join(root, 'deposit');
    mkdirSync(dd);
    for (const [n, c] of Object.entries(files)) writeFileSync(join(dd, n), c);
    return root;
  }
  const prov = {
    pdf: 'sample-paper.pdf',
    repo: 'o/r',
    commit_sha: 'x',
    tag: 'v1.0.0',
    site_url: undefined,
    concept_doi: 'd',
    version_doi: 'v',
    review_pr: '42',
    journal_repo: null,
    journal_commit: null,
    built_at: 'now',
    platform: 'linux-x86_64',
    typst_version: '0.14.2',
  };

  it('adds the fixed files (incl. engine.zip) plus deposit/ files verbatim', async () => {
    const root = paperWithDeposit({ 'data.csv': '1,2,3', 'extra.txt': 'hi' });
    const out = join(root, '_bundle');
    const files = (await buildBundle(out, join(root, 'paper.pdf'), root, root, prov, fakeGit)).map(
      (p) => p.split('/').pop(),
    );
    expect(files).toEqual(
      [
        'data.csv',
        'engine.zip',
        'extra.txt',
        'myst.yml',
        'publication-provenance.json',
        'sample-paper.pdf',
        'source.zip',
      ].sort(),
    );
    const written = JSON.parse(readFileSync(join(out, 'publication-provenance.json'), 'utf8'));
    expect(written.review_pr).toBe('42');
  });

  it("rejects a deposit/ file that takes the PDF's name", async () => {
    const root = paperWithDeposit({ 'sample-paper.pdf': 'oops' });
    await expect(
      buildBundle(join(root, '_bundle'), join(root, 'paper.pdf'), root, root, prov, fakeGit),
    ).rejects.toBeInstanceOf(BundleCollisionError);
  });

  it('reserves template.zip against deposit/ collisions too', async () => {
    const root = paperWithDeposit({ 'template.zip': 'oops' });
    await expect(
      buildBundle(join(root, '_bundle'), join(root, 'paper.pdf'), root, root, prov, fakeGit),
    ).rejects.toBeInstanceOf(BundleCollisionError);
  });

  /* ---- the template the PDF was rendered with [R76] [R66] --------------- */

  /** A paper root beside a separate oak checkout, so whether a template is already inside
   *  engine.zip depends on the template, not on the test layout. */
  function paperAndEngine(): { paper: string; engine: string; tmp: string } {
    const tmp = mkdtempSync(join(tmpdir(), 'oak-tmpl-'));
    const paper = join(tmp, 'paper');
    const engine = join(tmp, 'engine');
    mkdirSync(paper);
    mkdirSync(join(engine, 'templates', 'typst'), { recursive: true });
    writeFileSync(join(engine, 'templates', 'typst', 'template.yml'), 'kind: typst');
    writeFileSync(join(paper, 'paper.pdf'), '%PDF-fake');
    writeFileSync(join(paper, 'myst.yml'), 'project: {}');
    return { paper, engine, tmp };
  }
  /** What `oak build` leaves behind: `myst.oak.yml`, with the template compose resolved. */
  function stamp(paper: string, template: string): void {
    writeFileSync(
      join(paper, 'myst.oak.yml'),
      `project:\n  exports:\n  - id: typst-pdf\n    format: typst\n    template: ${template}\n`,
    );
  }
  const namesIn = (files: string[]) => files.map((p) => p.split('/').pop());

  it("adds no template.zip when the template is in oak's checkout", async () => {
    const { paper, engine } = paperAndEngine();
    stamp(paper, join(engine, 'templates', 'typst'));

    const files = await buildBundle(
      join(paper, '_bundle'),
      join(paper, 'paper.pdf'),
      paper,
      engine,
      prov,
      fakeGit,
    );
    expect(namesIn(files)).not.toContain('template.zip');
    expect(namesIn(files)).toEqual([prov.pdf, ...RESERVED_BUNDLE_NAMES].sort());
  });

  it("archives a journal's or author's local template as template.zip", async () => {
    const { paper, engine, tmp } = paperAndEngine();
    const journalTemplate = join(tmp, 'journal', 'typst-template');
    mkdirSync(journalTemplate, { recursive: true });
    writeFileSync(join(journalTemplate, 'template.yml'), 'kind: typst');
    writeFileSync(join(journalTemplate, 'template.typ'), '#let x = 1');
    stamp(paper, journalTemplate);

    const out = join(paper, '_bundle');
    const files = await buildBundle(out, join(paper, 'paper.pdf'), paper, engine, prov, fakeGit);
    expect(namesIn(files)).toContain('template.zip');
    const entries = new AdmZip(join(out, 'template.zip')).getEntries().map((e) => e.entryName);
    expect(entries).toEqual(expect.arrayContaining(['template.yml', 'template.typ']));
  });

  it("archives an author's relative template, resolved against the paper root", async () => {
    // myst resolves an author's `./my-template` against the paper root, while the deposit runs
    // from wherever `oak` was started, so the path is resolved against the paper root.
    const { paper, engine } = paperAndEngine();
    mkdirSync(join(paper, 'my-template'));
    writeFileSync(join(paper, 'my-template', 'template.yml'), 'kind: typst');
    stamp(paper, './my-template');

    const out = join(paper, '_bundle');
    const files = await buildBundle(out, join(paper, 'paper.pdf'), paper, engine, prov, fakeGit);
    expect(namesIn(files)).toContain('template.zip');
    expect(new AdmZip(join(out, 'template.zip')).getEntries().map((e) => e.entryName)).toContain(
      'template.yml',
    );
  });

  it('archives a remote template from where myst downloaded it', async () => {
    const { paper, engine } = paperAndEngine();
    const url = 'https://github.com/o/r/releases/download/v1.2.3/typst-template.zip';
    const materialized = join(
      paper,
      '_build',
      'templates',
      'typst',
      createHash('sha256').update(url).digest('hex'),
    );
    mkdirSync(materialized, { recursive: true });
    writeFileSync(join(materialized, 'template.yml'), 'kind: typst');
    stamp(paper, url);

    const out = join(paper, '_bundle');
    const files = await buildBundle(out, join(paper, 'paper.pdf'), paper, engine, prov, fakeGit);
    expect(namesIn(files)).toContain('template.zip');
    expect(new AdmZip(join(out, 'template.zip')).getEntries().map((e) => e.entryName)).toContain(
      'template.yml',
    );
  });

  it("refuses to deposit when a template that is not oak's cannot be found", async () => {
    const { paper, engine } = paperAndEngine();
    stamp(paper, 'https://example.org/t.zip'); // never downloaded; nothing was built here

    // A published PDF that cannot be rendered again is worse than a failed deposit.
    await expect(
      buildBundle(join(paper, '_bundle'), join(paper, 'paper.pdf'), paper, engine, prov, fakeGit),
    ).rejects.toBeInstanceOf(TemplateArchiveError);
  });
});

describe('readStampedTemplate / resolveTemplateDir ([R76])', () => {
  it("reads the template the build used, from myst.oak.yml, not from the author's myst.yml", () => {
    const root = mkdtempSync(join(tmpdir(), 'oak-stamp-'));
    writeFileSync(
      join(root, 'myst.yml'),
      'project:\n  exports:\n  - id: typst-pdf\n    format: typst\n    template: ./author\n',
    );
    writeFileSync(
      join(root, 'myst.oak.yml'),
      'project:\n  exports:\n  - id: typst-pdf\n    format: typst\n    template: /resolved/by/compose\n',
    );
    expect(readStampedTemplate(root)).toBe('/resolved/by/compose');
  });

  it('falls back to the author config when nothing was built here', () => {
    const root = mkdtempSync(join(tmpdir(), 'oak-stamp-'));
    writeFileSync(
      join(root, 'myst.yml'),
      'project:\n  exports:\n  - id: typst-pdf\n    format: typst\n    template: ./author\n',
    );
    expect(readStampedTemplate(root)).toBe('./author');
  });

  it('is null when no typst export declares a template', () => {
    const root = mkdtempSync(join(tmpdir(), 'oak-stamp-'));
    writeFileSync(
      join(root, 'myst.yml'),
      'project:\n  exports:\n  - id: typst-pdf\n    format: typst\n',
    );
    expect(readStampedTemplate(root)).toBeNull();
  });

  describe('resolveTemplateDir mirrors myst-templates resolveInputs', () => {
    const paper = '/paper';
    it('uses a local directory in place', () => {
      const dir = mkdtempSync(join(tmpdir(), 'oak-dir-'));
      writeFileSync(join(dir, 'template.yml'), 'kind: typst');
      expect(resolveTemplateDir(dir, paper)).toBe(dir);
    });

    it('is not shadowed by a same-named directory carrying no template.yml', () => {
      // myst fetches `lapreprint-typst` from its registry when the local path is not a
      // template, so the local files are not what rendered the PDF.
      const root = mkdtempSync(join(tmpdir(), 'oak-shadow-'));
      mkdirSync(join(root, 'lapreprint-typst'));
      expect(resolveTemplateDir('lapreprint-typst', root)).toBe(
        join(root, '_build/templates/typst/myst/lapreprint-typst'),
      );
    });
    it('climbs to the directory when pointed at the template.yml', () => {
      const dir = mkdtempSync(join(tmpdir(), 'oak-dir-'));
      writeFileSync(join(dir, 'template.yml'), 'kind: typst');
      expect(resolveTemplateDir(join(dir, 'template.yml'), paper)).toBe(dir);
    });
    it('hashes a URL into _build/templates/typst/<sha256>', () => {
      const url = 'https://example.org/t.zip';
      expect(resolveTemplateDir(url, paper)).toBe(
        join(paper, '_build', 'templates', 'typst', createHash('sha256').update(url).digest('hex')),
      );
    });
    it('expands the three name shapes', () => {
      const t = (n: string) => resolveTemplateDir(n, paper);
      expect(t('lapreprint-typst')).toBe(
        join(paper, '_build/templates/typst/myst/lapreprint-typst'),
      );
      expect(t('acme/mine')).toBe(join(paper, '_build/templates/typst/acme/mine'));
      expect(t('typst/acme/mine')).toBe(join(paper, '_build/templates/typst/acme/mine'));
    });
    it('refuses a name that would leave _build/templates', () => {
      // myst.oak.yml is written by the build, which runs paper code.
      for (const n of ['../../../../.ssh', 'typst/../../x', 'a//b', 'a/', '/etc/ssh', '..']) {
        expect(() => resolveTemplateDir(n, paper), n).toThrow(TemplateArchiveError);
      }
    });
  });

  describe('a build made in CI, deposited from a clone', () => {
    const ws = '/home/runner/work/p/p';
    const derived = (template: string) =>
      `project:\n  exports:\n  - id: typst-pdf\n    format: typst\n    template: ${template}\n` +
      `extends:\n- ${ws}/.engine/paper-base.yml\n- ${ws}/_build/journal/o/j/brand/brand.yml\n`;
    const clone = () => {
      const root = mkdtempSync(join(tmpdir(), 'oak-rebase-'));
      mkdirSync(join(root, '.git'));
      return root;
    };

    it("maps the build's engine template onto this engine, so engine.zip covers it", () => {
      const root = clone();
      writeFileSync(join(root, 'myst.oak.yml'), derived(`${ws}/.engine/templates/typst`));
      const engine = mkdtempSync(join(tmpdir(), 'oak-engine-'));
      mkdirSync(join(engine, 'templates/typst'), { recursive: true });
      writeFileSync(join(engine, 'templates/typst/template.yml'), 'jtex: v1\n');
      expect(rebaseBuildPath(`${ws}/.engine/templates/typst`, root, engine)).toBe(
        join(engine, 'templates/typst'),
      );
      expect(templateArchiveDir(root, engine)).toBeNull();
    });

    it("maps a path in the build's workspace onto this clone", () => {
      const root = clone();
      writeFileSync(join(root, 'myst.oak.yml'), derived('x'));
      const journal = `${ws}/_build/journal/o/j/typst`;
      expect(rebaseBuildPath(journal, root, '/engine')).toBe(
        join(root, '_build/journal/o/j/typst'),
      );
    });

    it('keeps a path that exists here, and refuses one outside the build', () => {
      const root = clone();
      writeFileSync(join(root, 'myst.oak.yml'), derived('x'));
      expect(rebaseBuildPath(root, root, '/engine')).toBe(root);
      expect(() => rebaseBuildPath('/elsewhere/typst', root, '/engine')).toThrow(
        'not on this computer',
      );
    });
  });
});

/* --------------------------------------------------------------------------
 * prepare and publish: the result, the myst.yml write, and sandbox to production
 * ------------------------------------------------------------------------ */

function paperRepo(mystBody: string): string {
  const root = mkdtempSync(join(tmpdir(), 'oak-prep-'));
  writeFileSync(join(root, 'myst.yml'), mystBody);
  return join(root, 'myst.yml');
}

/** The myst HTML build's output, which is where the deposit description's abstract comes from. */
function withBuild(mystPath: string, abstract = 'The abstract.'): void {
  const dir = join(mystPath.replace('myst.yml', ''), '_build', 'site', 'content');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'index.json'),
    JSON.stringify({
      frontmatter: {
        parts: { abstract: { mdast: { children: [{ type: 'text', value: abstract }] } } },
      },
    }),
  );
}

const BARE_MYST = `project:
  id: fixture-2026-sample-paper
  title: A Paper
  license: CC-BY-4.0
  authors:
  - name: Ada
`;

describe('cmdPrepare', () => {
  it("sends what the paper's edition file sets, and refuses an edition the journal lacks", async () => {
    const journal = mkdtempSync(join(tmpdir(), 'oak-journal-'));
    writeFileSync(join(journal, 'journal.yml'), 'name: J\n');
    mkdirSync(join(journal, 'editions'));
    writeFileSync(
      join(journal, 'editions', 'e.yml'),
      'version: 1\nproject:\n  venue: Edition Venue\n  license: CC-BY-SA-4.0\n',
    );
    const paper = (edition: string) =>
      paperRepo(
        BARE_MYST +
          `  options:\n    oaktree-sapling:\n      version: v1.0.0\n      edition: ${edition}\n`,
      );
    const { transport, calls } = fakeTransport(({ method }) =>
      method === 'POST' ? { json: dep({ id: 5, conceptrecid: 5 }) } : { json: [] },
    );
    const api = new ZenodoApi(transport, true, 't');
    const out = await cmdPrepare({ mystPath: paper('e'), repo: 'o/r', api, journalRoot: journal });
    expect(out.exitCode).toBe(0);
    const post = calls.find((c) => c.method === 'POST')!;
    const md = (post.opts as { json: { metadata: Record<string, unknown> } }).json.metadata;
    expect(md.description).toContain('Edition Venue');

    await expect(
      cmdPrepare({ mystPath: paper('gone'), repo: 'o/r', api, journalRoot: journal }),
    ).rejects.toThrow(join(journal, 'editions', 'gone.yml'));
  });

  it('refuses a journal community Zenodo does not have, before creating a draft', async () => {
    const mystPath = paperRepo(BARE_MYST);
    const { api, calls } = legacyZenodo();
    const out = await cmdPrepare({
      mystPath,
      repo: 'o/r',
      api,
      journalRoot: journalWithCommunity('no-such-community'),
    });
    expect(out.exitCode).toBe(2);
    expect(String(out.result.message)).toContain('Zenodo has no community "no-such-community"');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    expect(parseDocument(readFileSync(mystPath, 'utf8')).getIn(['project', 'doi'])).toBeUndefined();
  });

  it('creates a draft and stamps doi/github/date into the working-tree myst.yml', async () => {
    const mystPath = paperRepo(BARE_MYST);
    const { transport, calls } = fakeTransport(({ method }) => {
      if (method === 'POST') return { json: dep({ id: 5, conceptrecid: 5 }) };
      return { json: [] }; // no existing deposit
    });
    const api = new ZenodoApi(transport, true, 't');
    const out = await cmdPrepare({ mystPath, repo: 'o/r', api, journalRoot: null });
    expect(out.exitCode).toBe(0);
    expect(out.result.status).toBe('ok');
    expect(out.result.concept_doi).toBe('10.5072/zenodo.5');

    const doc = parseDocument(readFileSync(mystPath, 'utf8'));
    expect(doc.getIn(['project', 'doi'])).toBe('10.5072/zenodo.5');
    expect(doc.getIn(['project', 'github'])).toBe('https://github.com/o/r');
    expect(doc.getIn(['project', 'date'])).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // The POST reserves a DOI and carries the id URN.
    const post = calls.find((c) => c.method === 'POST')!;
    const md = (post.opts.json as any).metadata;
    expect(md.prereserve_doi).toBe(true);
    expect(md.related_identifiers.map((r: any) => r.identifier)).toContain(
      paperUrn('fixture-2026-sample-paper'),
    );
  });

  it('refuses a same-env re-prepare but allows replacing sandbox with production', async () => {
    const withSandboxDoi = paperRepo(BARE_MYST + '  doi: 10.5072/zenodo.5\n');
    const noop = new ZenodoApi(fakeTransport(() => ({ json: [] })).transport, true, 't');

    // A sandbox prepare over a committed sandbox DOI is refused (same environment).
    const same = await cmdPrepare({
      mystPath: withSandboxDoi,
      repo: 'o/r',
      api: noop,
      journalRoot: null,
    });
    expect(same.exitCode).toBe(2);

    // A production prepare over a committed sandbox DOI is allowed (a new production concept DOI).
    const prodPath = paperRepo(BARE_MYST + '  doi: 10.5072/zenodo.5\n');
    const { transport } = fakeTransport(({ method }) =>
      method === 'POST' ? { json: dep({ id: 8, conceptrecid: 8 }) } : { json: [] },
    );
    const prodApi = new ZenodoApi(transport, false, 't');
    const up = await cmdPrepare({
      mystPath: prodPath,
      repo: 'o/r',
      api: prodApi,
      journalRoot: null,
    });
    expect(up.exitCode).toBe(0);
    expect(up.result.concept_doi).toBe('10.5281/zenodo.8');
  });

  it('refuses a paper Zenodo already published, naming its concept DOI', async () => {
    const urn = { identifier: paperUrn('fixture-2026-sample-paper') };
    const published = dep({
      id: 6,
      conceptrecid: 4,
      submitted: true,
      metadata: { related_identifiers: [urn] },
    });
    const { transport, calls } = fakeTransport(() => ({ json: [published] }));
    const out = await cmdPrepare({
      mystPath: paperRepo(BARE_MYST),
      repo: 'o/r',
      api: new ZenodoApi(transport, true, 't'),
      journalRoot: null,
    });
    expect(out.exitCode).toBe(3);
    expect(String(out.result.message)).toContain('concept DOI 10.5072/zenodo.4');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('forbids replacing production with sandbox', async () => {
    const prodDoi = paperRepo(BARE_MYST + '  doi: 10.5281/zenodo.5\n');
    const noop = new ZenodoApi(fakeTransport(() => ({ json: [] })).transport, true, 't');
    const out = await cmdPrepare({
      mystPath: prodDoi,
      repo: 'o/r',
      api: noop,
      journalRoot: null,
    });
    expect(out.exitCode).toBe(2);
    expect(String(out.result.message)).toContain('refusing to replace it with a sandbox one');
  });
});

describe('the Project Website link', () => {
  /** A journal checkout holding only `registry/papers.yml`. */
  function journalWith(registry: string): string {
    const root = mkdtempSync(join(tmpdir(), 'oak-journal-'));
    mkdirSync(join(root, 'registry'));
    writeFileSync(join(root, 'registry', 'papers.yml'), registry);
    return root;
  }

  it("defaults to the paper's GitHub Pages URL, also without a journal or a registry", () => {
    expect(defaultSiteUrl('Acme/paper', null)).toBe('https://acme.github.io/paper/');
    expect(defaultSiteUrl('acme/acme.github.io', journalWith('[]'))).toBe(
      'https://acme.github.io/',
    );
  });

  it("takes the site_url of the paper's own registry entry, matching the repo in any case", () => {
    const journal = journalWith(
      '- id: other\n  location: acme/other\n  site_url: https://other.example.org/\n' +
        '- id: mine\n  location: Acme/Paper\n  site_url: https://journal.example.org/mine\n',
    );
    expect(defaultSiteUrl('acme/paper', journal)).toBe('https://journal.example.org/mine');
    expect(defaultSiteUrl('acme/third', journal)).toBe('https://acme.github.io/third/');
  });

  it('is left out without a repo', () => {
    expect(defaultSiteUrl(null, null)).toBeUndefined();
  });

  /** The metadata `cmdPrepare` sends, for a run given `siteUrl`. */
  async function preparedMetadata(siteUrl?: string): Promise<any> {
    const { transport, calls } = fakeTransport(({ method }) =>
      method === 'POST' ? { json: dep({ id: 5, conceptrecid: 5 }) } : { json: [] },
    );
    const api = new ZenodoApi(transport, true, 't');
    const out = await cmdPrepare({
      mystPath: paperRepo(BARE_MYST),
      repo: 'o/r',
      siteUrl,
      api,
      journalRoot: null,
    });
    expect(out.exitCode).toBe(0);
    return (calls.find((c) => c.method === 'POST')!.opts.json as any).metadata;
  }

  it('links the default from the description and the related identifiers', async () => {
    const md = await preparedMetadata();
    expect(md.description).toContain(
      'Project Website: <a href="https://o.github.io/r/">https://o.github.io/r/</a>',
    );
    expect(md.related_identifiers).toContainEqual({
      identifier: 'https://o.github.io/r/',
      relation: 'isIdenticalTo',
      scheme: 'url',
    });
  });

  it('uses --site-url when given, and an empty one leaves the link out', async () => {
    expect((await preparedMetadata('https://x.example.org/')).description).toContain(
      'href="https://x.example.org/"',
    );
    expect((await preparedMetadata('')).description).not.toContain('Project Website');
  });
});

/**
 * A legacy-API Zenodo holding draft 5 of concept 5, whose files are `files` and whose
 * InvenioRDM view is `rdm`. Records every call and the names deleted and uploaded.
 */
function legacyZenodo(files: string[] = [], rdm: Record<string, unknown> = {}) {
  const uploaded: string[] = [];
  const deleted: string[] = [];
  const { transport, calls } = fakeTransport((r) => {
    const path = new URL(r.url).pathname;
    if (path === '/api/deposit/depositions/5/files' && r.method === 'GET') {
      return { json: files.map((filename, i) => ({ id: `f${i}`, filename })) };
    }
    if (path.startsWith('/api/deposit/depositions/5/files/') && r.method === 'DELETE') {
      deleted.push(files[Number(path.split('/f').pop())]!);
      return { status: 201, json: null };
    }
    if (path === '/api/records/5/draft')
      return { json: { id: '5', versions: { index: 1 }, ...rdm } };
    if (path === '/api/communities/fixture-community') return { json: { id: 'c0ffee' } };
    if (path.startsWith('/api/communities/')) return { status: 404, json: {} };
    if (path.endsWith('/actions/publish')) return { json: dep({ id: 5, submitted: true }) };
    if (r.method === 'PUT' && path.startsWith('/bucket/')) {
      uploaded.push(decodeURIComponent(path.split('/').pop()!));
      return { json: {} };
    }
    if (r.method === 'GET' && path === '/api/deposit/depositions') {
      return { json: [dep({ id: 5, conceptrecid: 5 })] };
    }
    if (path === '/api/deposit/depositions/5') return { json: dep({ id: 5, conceptrecid: 5 }) };
    return { json: {} };
  });
  return { api: new ZenodoApi(transport, true, 't'), calls, uploaded, deleted };
}

/** A journal checkout whose journal.yml names `community`. */
function journalWithCommunity(community: string): string {
  const root = mkdtempSync(join(tmpdir(), 'oak-journal-'));
  writeFileSync(join(root, 'journal.yml'), `name: J\nzenodo:\n  community: ${community}\n`);
  return root;
}

describe('cmdUpload', () => {
  it('populates the reserved draft: metadata overwrite + all bundle files uploaded', async () => {
    const mystPath = paperRepo(
      BARE_MYST + '  doi: 10.5072/zenodo.5\n  github: https://github.com/o/r\n',
    );
    writeFileSync(mystPath.replace('myst.yml', 'paper.pdf'), '%PDF');
    withBuild(mystPath);
    const uploaded: string[] = [];
    const { transport } = fakeTransport((r) => {
      if (r.method === 'GET' && r.url.includes('/deposit/depositions/')) {
        return { json: dep({ id: 5, conceptrecid: 5, submitted: false }) };
      }
      if (r.method === 'GET')
        return { json: [dep({ id: 5, conceptrecid: 5, created: '2026-01-01' })] }; // list
      if (r.method === 'PUT' && r.url.includes('/bucket/')) {
        uploaded.push(r.url.split('/').pop()!);
        return { json: {} };
      }
      if (r.method === 'PUT') return { json: dep({ id: 5, conceptrecid: 5 }) }; // update metadata
      return { json: {} };
    });
    const api = new ZenodoApi(transport, true, 't');
    const out = await cmdUpload({
      mystPath,
      pdf: mystPath.replace('myst.yml', 'paper.pdf'),
      tag: 'v1.0.0',
      bundleOut: mystPath.replace('myst.yml', '_bundle'),
      api,
      git: fakeGit,
      journalRoot: null,
      engineRoot: mystPath.replace('myst.yml', ''),
    });
    expect(out.exitCode).toBe(0);
    expect(out.result.version_doi).toBe('10.5072/zenodo.5');
    expect(uploaded.sort()).toEqual([
      'engine.zip',
      'fixture-2026-sample-paper.pdf',
      'myst.yml',
      'publication-provenance.json',
      'source.zip',
    ]);
  });

  it('records the typst that exported the PDF, else the pinned one, and when it was built', async () => {
    const mystPath = paperRepo(
      BARE_MYST + '  doi: 10.5072/zenodo.5\n  github: https://github.com/o/r\n',
    );
    const root = mystPath.replace('myst.yml', '');
    writeFileSync(join(root, 'paper.pdf'), '%PDF');
    writeFileSync(join(root, 'typst.version'), '0.14.2\n');
    withBuild(mystPath);
    const recorded = async (over: {
      platform?: string;
      typstVersion?: string | null;
      builtAt?: string | null;
    }) => {
      const provenance: Array<Record<string, unknown>> = [];
      const { transport } = fakeTransport((r) => {
        if (r.method === 'GET' && r.url.includes('/deposit/depositions/')) {
          return { json: dep({ id: 5, conceptrecid: 5, submitted: false }) };
        }
        if (r.method === 'GET') return { json: [dep({ id: 5, conceptrecid: 5 })] };
        if (r.method === 'PUT' && r.url.endsWith('/publication-provenance.json')) {
          provenance.push(JSON.parse(Buffer.from(r.opts.body!).toString('utf8')));
        }
        if (r.method === 'PUT' && !r.url.includes('/bucket/')) {
          return { json: dep({ id: 5, conceptrecid: 5 }) };
        }
        return { json: {} };
      });
      const out = await cmdUpload({
        mystPath,
        pdf: join(root, 'paper.pdf'),
        tag: 'v1.0.0',
        bundleOut: join(root, '_bundle'),
        api: new ZenodoApi(transport, true, 't'),
        git: fakeGit,
        journalRoot: null,
        engineRoot: root,
        ...over,
      });
      expect(out.exitCode).toBe(0);
      return provenance[0];
    };
    expect(await recorded({})).toMatchObject({
      platform: 'linux-x86_64',
      typst_version: '0.14.2',
    });
    expect(await recorded({ platform: 'darwin-arm64', typstVersion: '0.13.1' })).toMatchObject({
      platform: 'darwin-arm64',
      typst_version: '0.13.1',
    });
    expect(await recorded({ platform: 'darwin-arm64', typstVersion: null })).toMatchObject({
      typst_version: null,
    });
    expect(await recorded({ builtAt: '2026-10-20T09:00:00Z' })).toMatchObject({
      built_at: '2026-10-20T09:00:00Z',
    });
    // A build made elsewhere with no known time records none, not the deposit's.
    expect(await recorded({ builtAt: null })).toMatchObject({ built_at: null });
    const before = Date.now();
    const now = Date.parse(String((await recorded({}))!.built_at));
    expect(now).toBeGreaterThanOrEqual(before - 1000);
  });

  describe('with no unsubmitted draft', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });
    const needsNewVersion = async () => {
      const mystPath = paperRepo(
        BARE_MYST + '  doi: 10.5072/zenodo.5\n  github: https://github.com/o/r\n',
      );
      writeFileSync(mystPath.replace('myst.yml', 'paper.pdf'), '%PDF');
      withBuild(mystPath);
      const record = { record_html: 'https://sandbox.zenodo.org/records/5' };
      const { transport } = fakeTransport((r) =>
        r.url.includes('/deposit/depositions/')
          ? { json: dep({ id: 5, conceptrecid: 5, submitted: true, links: record }) }
          : { json: [dep({ id: 5, conceptrecid: 5 })] },
      );
      const stderr: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((c) => {
        stderr.push(String(c));
        return true;
      });
      const out = await cmdUpload({
        mystPath,
        pdf: mystPath.replace('myst.yml', 'paper.pdf'),
        tag: 'v1.0.0',
        bundleOut: mystPath.replace('myst.yml', '_bundle'),
        api: new ZenodoApi(transport, true, 't'),
        git: fakeGit,
        journalRoot: null,
        engineRoot: mystPath.replace('myst.yml', ''),
      });
      expect(out.exitCode).toBe(5);
      return stderr.join('');
    };

    it('annotates the run in GitHub Actions', async () => {
      vi.stubEnv('GITHUB_ACTIONS', 'true');
      expect(await needsNewVersion()).toContain(
        "::error title=Zenodo: editor must click 'New version'::No unsubmitted draft for this " +
          'concept. Record: https://sandbox.zenodo.org/records/5',
      );
    });

    it('prints no annotation in a terminal', async () => {
      vi.stubEnv('GITHUB_ACTIONS', undefined);
      vi.stubEnv('CI', undefined);
      expect(await needsNewVersion()).not.toContain('::error');
    });

    it("succeeds without uploading when the newest version is published as the tag's", async () => {
      const mystPath = paperRepo(
        BARE_MYST + '  doi: 10.5072/zenodo.5\n  github: https://github.com/o/r\n',
      );
      writeFileSync(mystPath.replace('myst.yml', 'paper.pdf'), '%PDF');
      withBuild(mystPath);
      const record = { record_html: 'https://sandbox.zenodo.org/records/6' };
      const { transport, calls } = fakeTransport((r) =>
        r.url.includes('/deposit/depositions/')
          ? {
              json: dep({
                id: 6,
                conceptrecid: 5,
                submitted: true,
                links: record,
                metadata: { version: '1.0.0', doi: '10.5072/zenodo.6' },
              }),
            }
          : { json: [dep({ id: 6, conceptrecid: 5 })] },
      );
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const out = await cmdUpload({
        mystPath,
        pdf: mystPath.replace('myst.yml', 'paper.pdf'),
        tag: 'v1.0.0',
        bundleOut: mystPath.replace('myst.yml', '_bundle'),
        api: new ZenodoApi(transport, true, 't'),
        git: fakeGit,
        journalRoot: null,
        engineRoot: mystPath.replace('myst.yml', ''),
      });
      expect(out.exitCode).toBe(0);
      expect(out.result).toMatchObject({
        already_published: true,
        version_doi: '10.5072/zenodo.6',
        record_url: 'https://sandbox.zenodo.org/records/6',
      });
      expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
    });
  });

  it('publishes the filled draft only when asked, after every file is up', async () => {
    const mystPath = paperRepo(
      BARE_MYST + '  doi: 10.5072/zenodo.5\n  github: https://github.com/o/r\n',
    );
    writeFileSync(mystPath.replace('myst.yml', 'paper.pdf'), '%PDF');
    withBuild(mystPath);
    const run = async (publish: boolean) => {
      const { transport, calls } = fakeTransport((r) => {
        if (r.method === 'POST' && r.url.endsWith('/actions/publish')) {
          return {
            json: dep({
              id: 5,
              conceptrecid: 5,
              submitted: true,
              doi: '10.5072/zenodo.5',
              links: { record_html: 'https://sandbox.zenodo.org/records/5' },
            }),
          };
        }
        if (r.method === 'GET' && r.url.includes('/deposit/depositions/')) {
          return { json: dep({ id: 5, conceptrecid: 5, submitted: false }) };
        }
        if (r.method === 'GET') return { json: [dep({ id: 5, conceptrecid: 5 })] };
        if (r.method === 'PUT' && !r.url.includes('/bucket/'))
          return { json: dep({ id: 5, conceptrecid: 5 }) };
        return { json: {} };
      });
      const out = await cmdUpload({
        mystPath,
        pdf: mystPath.replace('myst.yml', 'paper.pdf'),
        tag: 'v1.0.0',
        bundleOut: mystPath.replace('myst.yml', '_bundle'),
        api: new ZenodoApi(transport, true, 't'),
        git: fakeGit,
        journalRoot: null,
        engineRoot: mystPath.replace('myst.yml', ''),
        publish,
      });
      return { out, calls };
    };

    const draft = await run(false);
    expect(draft.calls.some((c) => c.url.endsWith('/actions/publish'))).toBe(false);
    expect(draft.out.result.published).toBe(false);

    const published = await run(true);
    const publishAt = published.calls.findIndex((c) => c.url.endsWith('/actions/publish'));
    expect(published.calls[publishAt]!.method).toBe('POST');
    expect(published.calls[publishAt]!.url).toBe(
      'https://sandbox.zenodo.org/api/deposit/depositions/5/actions/publish',
    );
    const lastUpload = published.calls.map((c) => c.url.includes('/bucket/')).lastIndexOf(true);
    expect(publishAt).toBeGreaterThan(lastUpload);
    expect(published.out.result).toMatchObject({
      published: true,
      record_url: 'https://sandbox.zenodo.org/records/5',
    });
  });

  /** A built paper ready to upload against concept DOI 10.5072/zenodo.5, built against the
   *  journal `o/journal` when `journal` is set. */
  function readyPaper(journal = false): string {
    const mystPath = paperRepo(
      BARE_MYST + '  doi: 10.5072/zenodo.5\n  github: https://github.com/o/r\n',
    );
    writeFileSync(mystPath.replace('myst.yml', 'paper.pdf'), '%PDF');
    withBuild(mystPath);
    if (journal) {
      const doc = parseDocument('version: 1\n');
      doc.setIn(['project', 'options', 'oaktree-sapling'], {
        version: 'v1.0.0',
        edition: 'e',
        journal: { repo: 'o/journal', commit: 'a'.repeat(40) },
      });
      writeFileSync(mystPath.replace('myst.yml', 'myst.oak.yml'), doc.toString());
    }
    return mystPath;
  }
  function upload(
    mystPath: string,
    api: ZenodoApi,
    over: { journalRoot?: string | null; publish?: boolean } = {},
  ) {
    return cmdUpload({
      mystPath,
      pdf: mystPath.replace('myst.yml', 'paper.pdf'),
      tag: 'v1.0.0',
      bundleOut: mystPath.replace('myst.yml', '_bundle'),
      api,
      git: { ...fakeGit, originRepo: async () => 'o/journal' },
      journalRoot: over.journalRoot ?? null,
      engineRoot: mystPath.replace('myst.yml', ''),
      publish: over.publish,
    });
  }

  it('removes every file the draft holds before uploading the bundle ([R28])', async () => {
    captureStderr();
    const z = legacyZenodo(['paper.pdf', 'template.zip']);
    const out = await upload(readyPaper(), z.api);
    expect(out.exitCode).toBe(0);
    expect(z.deleted.sort()).toEqual(['paper.pdf', 'template.zip']);
    expect(z.uploaded).toContain('fixture-2026-sample-paper.pdf');
    expect(z.uploaded).not.toContain('template.zip');
    const methods = z.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`);
    const lastDelete = methods.map((m) => m.startsWith('DELETE')).lastIndexOf(true);
    const firstUpload = methods.findIndex((m) => m.startsWith('PUT /bucket/'));
    expect(lastDelete).toBeLessThan(firstUpload);
    expect(methods[lastDelete]).toBe('DELETE /api/deposit/depositions/5/files/f1');
  });

  it("requests the journal's community for a first version only", async () => {
    captureStderr();
    const journal = journalWithCommunity('fixture-community');
    const reviewOf = (z: ReturnType<typeof legacyZenodo>) =>
      z.calls.filter((c) => c.url.includes('/draft/review'));

    const first = legacyZenodo();
    expect((await upload(readyPaper(true), first.api, { journalRoot: journal })).exitCode).toBe(0);
    expect(reviewOf(first).map((c) => [c.method, new URL(c.url).pathname, c.opts.json])).toEqual([
      [
        'PUT',
        '/api/records/5/draft/review',
        { receiver: { community: 'c0ffee' }, type: 'community-submission' },
      ],
    ]);
    const read = first.calls.find((c) => c.url.includes('/api/records/5/draft'))!;
    expect(read.method).toBe('GET');
    expect(read.opts.headers?.Accept).toBe('application/vnd.inveniordm.v1+json');

    // A draft already up for the community, or already in it, is left as it is.
    for (const rdm of [
      { parent: { review: { receiver: { community: 'c0ffee' } } } },
      { parent: { communities: { ids: ['c0ffee'] } } },
    ]) {
      const z = legacyZenodo([], rdm);
      expect((await upload(readyPaper(true), z.api, { journalRoot: journal })).exitCode).toBe(0);
      expect(reviewOf(z)).toHaveLength(0);
    }

    // Zenodo takes no review for a later version, which stays in its first version's communities.
    const warnings = captureStderr();
    const next = legacyZenodo([], { versions: { index: 2 } });
    expect((await upload(readyPaper(true), next.api, { journalRoot: journal })).exitCode).toBe(0);
    expect(reviewOf(next)).toHaveLength(0);
    expect(warnings().join('')).toContain('Zenodo reviews a first version only');
  });

  it('refuses a community Zenodo does not have, naming journal.yml', async () => {
    captureStderr();
    const z = legacyZenodo();
    const out = await upload(readyPaper(true), z.api, {
      journalRoot: journalWithCommunity('no-such-community'),
    });
    expect(out.exitCode).toBe(2);
    expect(String(out.result.message)).toContain('Zenodo has no community "no-such-community"');
    expect(z.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('skips the community with a warning under --publish-without-review', async () => {
    const warnings = captureStderr();
    const z = legacyZenodo();
    const out = await upload(readyPaper(true), z.api, {
      journalRoot: journalWithCommunity('fixture-community'),
      publish: true,
    });
    expect(out.exitCode).toBe(0);
    expect(z.calls.some((c) => c.url.includes('/draft/review'))).toBe(false);
    expect(z.calls.some((c) => c.url.includes('/api/communities/'))).toBe(false);
    expect(z.calls.some((c) => c.url.endsWith('/actions/publish'))).toBe(true);
    expect(warnings().join('')).toContain(
      'the Zenodo community "fixture-community" does not review this version',
    );
  });

  it('removes a review an earlier run set before --publish-without-review publishes', async () => {
    captureStderr();
    const z = legacyZenodo([], { parent: { review: { receiver: { community: 'c0ffee' } } } });
    const out = await upload(readyPaper(true), z.api, {
      journalRoot: journalWithCommunity('fixture-community'),
      publish: true,
    });
    expect(out.exitCode).toBe(0);
    const urls = z.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`);
    const removed = urls.indexOf('DELETE /api/records/5/draft/review');
    expect(removed).toBeGreaterThan(-1);
    expect(removed).toBeLessThan(urls.indexOf('POST /api/deposit/depositions/5/actions/publish'));
  });

  it('refuses --publish-without-review while the draft is submitted for review', async () => {
    captureStderr();
    const z = legacyZenodo([], {
      parent: { review: { receiver: { community: 'c0ffee' }, status: 'submitted' } },
    });
    const out = await upload(readyPaper(true), z.api, {
      journalRoot: journalWithCommunity('fixture-community'),
      publish: true,
    });
    expect(out.exitCode).toBe(2);
    expect(String(out.result.message)).toContain('Cancel that request on Zenodo');
    expect(z.calls.some((c) => c.method === 'DELETE' || c.url.endsWith('/actions/publish'))).toBe(
      false,
    );
  });

  it('errors when the API environment disagrees with the committed DOI prefix', async () => {
    const mystPath = paperRepo(
      BARE_MYST + '  doi: 10.5072/zenodo.5\n  github: https://github.com/o/r\n',
    );
    writeFileSync(mystPath.replace('myst.yml', 'paper.pdf'), '%PDF');
    const noop = new ZenodoApi(fakeTransport(() => ({ json: {} })).transport, false, 't');
    const out = await cmdUpload({
      mystPath,
      pdf: mystPath.replace('myst.yml', 'paper.pdf'),
      tag: 'v1.0.0',
      bundleOut: '/tmp/x',
      api: noop,
      git: fakeGit,
      journalRoot: null,
      engineRoot: mystPath.replace('myst.yml', ''),
    });
    expect(out.exitCode).toBe(2);
  });

  it('refuses a DOI that is not a Zenodo one, before calling Zenodo', async () => {
    const mystPath = paperRepo(
      BARE_MYST + '  doi: https://doi.org/10.5072/zenodo.5\n  github: https://github.com/o/r\n',
    );
    writeFileSync(mystPath.replace('myst.yml', 'paper.pdf'), '%PDF');
    const { transport, calls } = fakeTransport(() => ({ json: {} }));
    const out = await cmdUpload({
      mystPath,
      pdf: mystPath.replace('myst.yml', 'paper.pdf'),
      tag: 'v1.0.0',
      bundleOut: '/tmp/x',
      api: new ZenodoApi(transport, false, 't'),
      git: fakeGit,
      journalRoot: null,
      engineRoot: mystPath.replace('myst.yml', ''),
    });
    expect(out.exitCode).toBe(2);
    expect(String(out.result.message)).toContain('is not a Zenodo DOI');
    expect(calls).toHaveLength(0);
  });

  it('refuses a project.github that is not a github.com repo URL, before calling Zenodo', async () => {
    const mystPath = paperRepo(
      BARE_MYST + '  doi: 10.5072/zenodo.5\n  github: https://gitlab.com/o/r\n',
    );
    writeFileSync(mystPath.replace('myst.yml', 'paper.pdf'), '%PDF');
    const { transport, calls } = fakeTransport(() => ({ json: {} }));
    const out = await cmdUpload({
      mystPath,
      pdf: mystPath.replace('myst.yml', 'paper.pdf'),
      tag: 'v1.0.0',
      bundleOut: '/tmp/x',
      api: new ZenodoApi(transport, true, 't'),
      git: fakeGit,
      journalRoot: null,
      engineRoot: mystPath.replace('myst.yml', ''),
    });
    expect(out.exitCode).toBe(2);
    expect(String(out.result.message)).toContain(`project.github in ${mystPath}`);
    expect(calls).toEqual([]);
  });
});

const PROVENANCE = {
  pdf: 'p.pdf',
  repo: 'o/r',
  commit_sha: 'x',
  tag: 'v1.0.0',
  site_url: undefined,
  concept_doi: 'd',
  version_doi: 'v',
  review_pr: null,
  journal_repo: null,
  journal_commit: null,
  built_at: 'now',
  platform: 'linux-x86_64',
  typst_version: '0.14.2',
};

describe('deposit integrity', () => {
  it('sends the whole metadata object to the draft at publish', async () => {
    const mystPath = paperRepo(
      BARE_MYST + '  doi: 10.5072/zenodo.5\n  github: https://github.com/o/r\n',
    );
    writeFileSync(mystPath.replace('myst.yml', 'paper.pdf'), '%PDF');
    withBuild(mystPath, 'The abstract.');
    const metaPuts: Array<Record<string, unknown>> = [];
    const { transport } = fakeTransport((r) => {
      if (r.method === 'GET' && r.url.includes('/deposit/depositions/')) {
        return { json: dep({ id: 5, conceptrecid: 5, submitted: false }) };
      }
      if (r.method === 'GET') return { json: [dep({ id: 5, conceptrecid: 5 })] };
      if (r.method === 'PUT' && r.url.includes('/bucket/')) return { json: {} };
      if (r.method === 'PUT') {
        metaPuts.push((r.opts.json as { metadata: Record<string, unknown> }).metadata);
        return { json: dep({ id: 5, conceptrecid: 5 }) };
      }
      return { json: {} };
    });
    const out = await cmdUpload({
      mystPath,
      pdf: mystPath.replace('myst.yml', 'paper.pdf'),
      tag: 'v1.2.3',
      bundleOut: mystPath.replace('myst.yml', '_bundle'),
      api: new ZenodoApi(transport, true, 't'),
      git: fakeGit,
      journalRoot: null,
      engineRoot: mystPath.replace('myst.yml', ''),
    });
    expect(out.exitCode).toBe(0);
    expect(metaPuts).toHaveLength(1);
    expect(metaPuts[0]!.title).toBe('A Paper');
    expect(metaPuts[0]!.version).toBe('1.2.3');
    expect(metaPuts[0]!.publication_date).toBeTruthy();
    expect(String(metaPuts[0]!.description)).toContain('The abstract.');
  });

  it('refuses to publish from a tree the build never ran in', async () => {
    const mystPath = paperRepo(
      BARE_MYST + '  doi: 10.5072/zenodo.5\n  github: https://github.com/o/r\n',
    );
    writeFileSync(mystPath.replace('myst.yml', 'paper.pdf'), '%PDF');
    const { transport, calls } = fakeTransport(() => ({ json: [] }));
    const out = await cmdUpload({
      mystPath,
      pdf: mystPath.replace('myst.yml', 'paper.pdf'),
      tag: 'v1.0.0',
      bundleOut: mystPath.replace('myst.yml', '_bundle'),
      api: new ZenodoApi(transport, true, 't'),
      git: fakeGit,
      journalRoot: null,
      engineRoot: mystPath.replace('myst.yml', ''),
    });
    expect(out.exitCode).toBe(2);
    expect(String(out.result.message)).toContain('_build/site/content');
    expect(calls.length, 'the description downgrade is caught before any Zenodo write').toBe(0);
  });

  it('refuses an engine.zip that carries no engine', async () => {
    const root = mkdtempSync(join(tmpdir(), 'oak-hollow-'));
    writeFileSync(join(root, 'paper.pdf'), '%PDF');
    const hollow: GitContext = {
      ...fakeGit,
      async gitArchive(_r, outZip) {
        new AdmZip().writeZip(outZip); // what `git archive` produces off a non-release ref
      },
    };
    await expect(
      buildBundle(join(root, '_bundle'), join(root, 'paper.pdf'), root, root, PROVENANCE, hollow),
    ).rejects.toThrow(EngineArchiveError);
  });

  it('refuses an engine.zip that carries no engine before any Zenodo write', async () => {
    const mystPath = paperRepo(
      BARE_MYST + '  doi: 10.5072/zenodo.5\n  github: https://github.com/o/r\n',
    );
    writeFileSync(mystPath.replace('myst.yml', 'paper.pdf'), '%PDF');
    withBuild(mystPath);
    const hollow: GitContext = {
      ...fakeGit,
      async gitArchive(_r, outZip) {
        new AdmZip().writeZip(outZip);
      },
    };
    const { transport, calls } = fakeTransport(() => ({ json: [] }));
    const out = await cmdUpload({
      mystPath,
      pdf: mystPath.replace('myst.yml', 'paper.pdf'),
      tag: 'v1.0.0',
      bundleOut: mystPath.replace('myst.yml', '_bundle'),
      api: new ZenodoApi(transport, true, 't'),
      git: hollow,
      journalRoot: null,
      engineRoot: mystPath.replace('myst.yml', ''),
    });
    expect(out.exitCode).toBe(2);
    expect(String(out.result.message)).toContain('dist/cli.cjs, bin/typst');
    expect(calls).toEqual([]);
  });

  it('encodes an author-controlled filename into the upload path', async () => {
    const seen: string[] = [];
    const { transport } = fakeTransport((r) => {
      seen.push(r.url);
      return { json: {} };
    });
    const api = new ZenodoApi(transport, true, 't');
    await api.uploadFile('https://sandbox.zenodo.org/bucket/1', 'data?v2.csv', new Uint8Array());
    const url = new URL(seen[0]!);
    expect(url.pathname).toBe('/bucket/1/data%3Fv2.csv');
    expect(url.searchParams.size, 'nothing may ride into the token-bearing query string').toBe(0);
  });

  it('derives the API host from sandbox, so the two cannot disagree', () => {
    const t = fakeTransport(() => ({ json: {} })).transport;
    expect(new ZenodoApi(t, true, 'x').api).toBe(ZENODO_SANDBOX);
    expect(new ZenodoApi(t, false, 'x').api).toBe(ZENODO_PROD);
  });
});

describe('finding the deposit, and the checks before it', () => {
  const id = 'foo-bar';
  const gh = 'https://github.com/o/r';

  it('scans when a targeted query returns rows that do not match', async () => {
    // A phrase match returns a longer urn for a query about a shorter one.
    const nearMiss = dep({
      id: 1,
      metadata: { related_identifiers: [{ identifier: paperUrn('foo-bar-baz') }] },
    });
    const real = dep({ id: 2, metadata: { related_identifiers: [{ identifier: paperUrn(id) }] } });
    let unfiltered = 0;
    const { transport } = fakeTransport(({ opts }) => {
      const q = opts.params?.q;
      if (q === undefined) {
        unfiltered++;
        return { json: [nearMiss, real] };
      }
      // The URN query phrase-matches the near miss; the GitHub query misses (a renamed repo).
      return { json: String(q).includes(id) ? [nearMiss] : [] };
    });
    const api = new ZenodoApi(transport, true, 't');
    const found = await api.findDeposit({ paperId: id, githubUrl: gh });
    expect(found?.id, 'a near miss must not suppress the scan').toBe(2);
    expect(unfiltered).toBe(1);
  });

  it('judges the working tree before any Zenodo write', () => {
    const root = mkdtempSync(join(tmpdir(), 'oak-precond-'));
    mkdirSync(join(root, 'deposit'), { recursive: true });
    writeFileSync(join(root, 'deposit', 'p.pdf'), 'x');
    expect(() => assertBundlePreconditions(root, root, 'p.pdf')).toThrow(BundleCollisionError);
  });

  it.each([
    ['no id', '', 'project.id missing'],
    ['an id that cannot name a file', '  id: ../escape\n', "names the paper's PDF"],
  ])('refuses a paper with %s, having sent nothing to Zenodo', async (_what, idLine, expected) => {
    const root = mkdtempSync(join(tmpdir(), 'oak-pdf-name-'));
    writeFileSync(join(root, 'paper.pdf'), 'x');
    writeFileSync(
      join(root, 'myst.yml'),
      `version: 1\nproject:\n${idLine}  doi: 10.5072/zenodo.5\n  github: https://github.com/o/r\n`,
    );
    const { transport, calls } = fakeTransport(() => ({ json: [] }));
    const out = await cmdUpload({
      mystPath: join(root, 'myst.yml'),
      pdf: join(root, 'paper.pdf'),
      tag: 'v1.0.0',
      siteUrl: 'https://s',
      bundleOut: join(root, '_bundle'),
      api: new ZenodoApi(transport, true, 't'),
      git: fakeGit,
      journalRoot: null,
      engineRoot: root,
    });
    expect(out.exitCode).toBe(2);
    expect(String(out.result.message)).toContain(expected);
    expect(calls).toEqual([]);
  });

  it('reports a reserved name in the result, having sent nothing to Zenodo', async () => {
    const root = mkdtempSync(join(tmpdir(), 'oak-envelope-'));
    mkdirSync(join(root, 'deposit'), { recursive: true });
    writeFileSync(join(root, 'deposit', 'source.zip'), 'x');
    writeFileSync(join(root, 'paper.pdf'), 'x');
    writeFileSync(
      join(root, 'myst.yml'),
      'version: 1\nproject:\n  id: p\n  doi: 10.5072/zenodo.5\n  github: https://github.com/o/r\n',
    );
    const { transport, calls } = fakeTransport(() => ({ json: [] }));
    const out = await cmdUpload({
      mystPath: join(root, 'myst.yml'),
      pdf: join(root, 'paper.pdf'),
      tag: 'v1.0.0',
      siteUrl: 'https://s',
      bundleOut: join(root, '_bundle'),
      api: new ZenodoApi(transport, true, 't'),
      git: fakeGit,
      journalRoot: null,
      engineRoot: root,
    });
    expect(out.result.status).toBe('error');
    expect(out.exitCode).toBe(2);
    expect(JSON.stringify(out.result)).toContain('source.zip');
    expect(calls.length, 'nothing may reach Zenodo before the tree is judged').toBe(0);
  });
});

/* --------------------------------------------------------------------------
 * The journal the build used, archived as journal.zip [R66]
 * ------------------------------------------------------------------------ */

describe('journal.zip', () => {
  const COMMIT = 'a'.repeat(40);

  const STAMPED = { repo: 'o/journal', commit: COMMIT };

  /** A paper tree as `oak build` leaves it, with `journal` as the derived config's stamp. */
  function builtPaper(journal?: unknown): string {
    const mystPath = paperRepo(
      BARE_MYST + '  doi: 10.5072/zenodo.5\n  github: https://github.com/o/r\n',
    );
    const root = mystPath.replace('myst.yml', '');
    writeFileSync(join(root, 'paper.pdf'), '%PDF');
    withBuild(mystPath);
    const doc = parseDocument('version: 1\n');
    doc.setIn(['project', 'options', 'oaktree-sapling'], { version: 'v1.0.0', edition: 'e' });
    if (journal !== undefined) {
      doc.setIn(['project', 'options', 'oaktree-sapling', 'journal'], journal);
    }
    writeFileSync(join(root, 'myst.oak.yml'), doc.toString());
    return root;
  }

  /** A git context recording what was fetched and archived, with `origin` as the journal's. */
  function recordingGit(origin: string | null, fetchFails = false) {
    const fetched: string[] = [];
    const archived: Array<{ root: string; zip: string; commit: string }> = [];
    const git: GitContext = {
      ...fakeGit,
      async gitArchive(root, outZip, commit = 'HEAD') {
        archived.push({ root, zip: outZip.split('/').pop()!, commit });
        await fakeGit.gitArchive(root, outZip);
      },
      async fetchCommit(_root, commit) {
        if (fetchFails) throw new Error('not our ref');
        fetched.push(commit);
      },
      async originRepo() {
        return origin;
      },
    };
    return { git, fetched, archived };
  }

  /** A Zenodo fake that accepts the publish and records the uploads and every call. */
  function zenodo() {
    const uploaded: string[] = [];
    const provenance: Array<Record<string, unknown>> = [];
    const { transport, calls } = fakeTransport((r) => {
      if (r.method === 'GET' && r.url.includes('/deposit/depositions/')) {
        return { json: dep({ id: 5, conceptrecid: 5, submitted: false }) };
      }
      if (r.method === 'GET') return { json: [dep({ id: 5, conceptrecid: 5 })] };
      if (r.method === 'PUT' && r.url.includes('/bucket/')) {
        const name = decodeURIComponent(r.url.split('/').pop()!);
        uploaded.push(name);
        if (name === 'publication-provenance.json') {
          provenance.push(JSON.parse(Buffer.from(r.opts.body!).toString('utf8')));
        }
        return { json: {} };
      }
      if (r.method === 'PUT') return { json: dep({ id: 5, conceptrecid: 5 }) };
      return { json: {} };
    });
    return { api: new ZenodoApi(transport, true, 't'), uploaded, provenance, calls };
  }

  function publish(root: string, git: GitContext, api: ZenodoApi, journalRoot: string | null) {
    return cmdUpload({
      mystPath: join(root, 'myst.yml'),
      pdf: join(root, 'paper.pdf'),
      tag: 'v1.0.0',
      bundleOut: join(root, '_bundle'),
      api,
      git,
      journalRoot,
      engineRoot: root,
    });
  }

  it('archives the commit the build recorded, fetched into the --journal clone', async () => {
    const root = builtPaper(STAMPED);
    const journalRoot = mkdtempSync(join(tmpdir(), 'oak-journal-'));
    const { git, fetched, archived } = recordingGit('o/journal');
    const z = zenodo();
    const out = await publish(root, git, z.api, journalRoot);
    expect(out.exitCode).toBe(0);
    expect(fetched).toEqual([COMMIT]);
    expect(archived).toContainEqual({ root: journalRoot, zip: 'journal.zip', commit: COMMIT });
    expect(z.uploaded).toContain('journal.zip');
    expect(z.uploaded).toContain('myst.oak.yml');
    expect(z.provenance[0]).toMatchObject({ journal_repo: 'o/journal', journal_commit: COMMIT });
  });

  it('reads the edition at the journal commit the build used', async () => {
    const root = builtPaper(STAMPED);
    const mystPath = join(root, 'myst.yml');
    writeFileSync(
      mystPath,
      readFileSync(mystPath, 'utf8') +
        '  options:\n    oaktree-sapling:\n      version: v1.0.0\n      edition: e\n',
    );
    const journalRoot = mkdtempSync(join(tmpdir(), 'oak-journal-'));
    mkdirSync(join(journalRoot, 'editions'));
    writeFileSync(join(journalRoot, 'editions', 'e.yml'), 'project:\n  venue: Venue Now\n');
    const { git } = recordingGit('o/journal');
    const shown: string[] = [];
    git.showFile = async (_root, commit, path) => {
      shown.push(`${commit}:${path}`);
      return 'project:\n  venue: Venue Then\n';
    };
    const z = zenodo();
    const out = await publish(root, git, z.api, journalRoot);
    expect(out.exitCode).toBe(0);
    expect(shown).toEqual([`${COMMIT}:editions/e.yml`]);
    const put = z.calls.find((c) => c.method === 'PUT' && !c.url.includes('/bucket/'))!;
    const md = (put.opts as { json: { metadata: { description: string } } }).json.metadata;
    expect(md.description).toContain('Venue Then');
    expect(md.description).not.toContain('Venue Now');
  });

  it("matches the clone's repo case-insensitively, as GitHub does", async () => {
    const root = builtPaper(STAMPED);
    const journalRoot = mkdtempSync(join(tmpdir(), 'oak-journal-'));
    const out = await publish(root, recordingGit('O/Journal').git, zenodo().api, journalRoot);
    expect(out.exitCode).toBe(0);
  });

  it("records the paper's own repo and commit when the paper is its own journal", async () => {
    const root = builtPaper({ repo: '.' });
    const { git, archived } = recordingGit(null);
    const z = zenodo();
    const out = await publish(root, git, z.api, null);
    expect(out.exitCode).toBe(0);
    expect(z.uploaded).not.toContain('journal.zip');
    expect(archived.map((a) => a.zip)).not.toContain('journal.zip');
    expect(z.provenance[0]).toMatchObject({ journal_repo: 'o/r', journal_commit: 'deadbeef' });
  });

  it('adds no journal.zip for a build without a journal', async () => {
    const root = builtPaper();
    const z = zenodo();
    const out = await publish(root, recordingGit(null).git, z.api, null);
    expect(out.exitCode).toBe(0);
    expect(z.uploaded).not.toContain('journal.zip');
    expect(z.provenance[0]).toMatchObject({ journal_repo: null, journal_commit: null });
  });

  it.each<{
    why: string;
    journal?: unknown;
    origin?: string;
    fetchFails?: boolean;
    withJournal?: boolean;
    says: string;
  }>([
    { why: 'the clone is of another journal', origin: 'o/other', says: 'o/other' },
    { why: 'the commit cannot be fetched', fetchFails: true, says: COMMIT },
    {
      why: 'the build used uncommitted journal files',
      journal: { repo: 'o/journal', commit: null },
      says: 'not a commit of their own repo',
    },
    {
      why: 'the stamp is not valid',
      journal: { repo: 'o/journal', commit: '--x' },
      says: 'myst.oak.yml',
    },
    { why: 'no --journal was given', withJournal: false, says: `o/journal@${COMMIT}` },
  ])(
    'refuses before any Zenodo write when $why',
    async ({
      journal = STAMPED,
      origin = 'o/journal',
      fetchFails = false,
      withJournal = true,
      says,
    }) => {
      const root = builtPaper(journal);
      const z = zenodo();
      const journalRoot = withJournal ? mkdtempSync(join(tmpdir(), 'oak-journal-')) : null;
      const out = await publish(root, recordingGit(origin, fetchFails).git, z.api, journalRoot);
      expect(out.exitCode).toBe(2);
      expect(String(out.result.message)).toContain(says);
      expect(z.calls).toHaveLength(0);
    },
  );
});

describe('readDepositState', () => {
  const stateOf = async (latest: Deposition | null) => {
    const { transport, calls } = fakeTransport((r) =>
      r.url.includes('/deposit/depositions/')
        ? { json: latest }
        : { json: latest ? [dep({ id: latest.id })] : [] },
    );
    const state = await readDepositState(new ZenodoApi(transport, true, 't'), '10.5072/zenodo.5');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    return state;
  };

  it('reads no record, a draft, or the published version', async () => {
    expect(await stateOf(null)).toEqual({ kind: 'none' });
    expect(await stateOf(dep({ id: 6, submitted: false }))).toEqual({ kind: 'draft' });
    expect(
      await stateOf(
        dep({
          id: 6,
          submitted: true,
          metadata: { version: '1.0.0' },
          links: { record_html: 'https://sandbox.zenodo.org/records/6' },
        }),
      ),
    ).toEqual({
      kind: 'published',
      version: '1.0.0',
      recordUrl: 'https://sandbox.zenodo.org/records/6',
    });
  });
});
