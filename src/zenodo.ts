/**
 * The Zenodo side of the `oak release` steps (reserve-doi, deposit, status). Each command returns
 * one JSON result with a `status` field. A draft is reused when one exists, the committed DOI
 * picks the endpoint for an upload, and an upload overwrites the metadata.
 *
 * The Zenodo transport and the git and gh side are injected; the real ones are
 * `createFetchTransport()` and gh.ts. The abstract comes from the HTML build's JSON, so this
 * module needs no myst-cli.
 */
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  rmSync,
  copyFileSync,
  mkdtempSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { join, resolve, basename, relative, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import AdmZip from 'adm-zip';
import { fillProjectFrontmatter, validateProjectFrontmatter, type Name } from 'myst-frontmatter';
import {
  parseYaml,
  readDoc,
  readJournalConfig,
  writeDoc,
  readJournalStamp,
  DERIVED_CONFIG_FILE,
} from './yaml-io.js';
import {
  ZenodoConfig,
  locationRepo,
  pagesUrl,
  parseLocation,
  parseZenodoDoi,
  readRegistry,
  repoFromGithubUrl,
  sameRepo,
  zenodoDoiPrefix,
  type PaperLink,
  EDITION_ID,
} from './schema.js';
import * as msg from './messages.js';
import { annotate, UserError } from './messages.js';
import { err, ok, type Outcome } from './result.js';
import { colocatedPaper, findSelf, isColocated, PAPERS_DIR, parsePaperTag } from './projects.js';

export const ZENODO_PROD = 'https://zenodo.org/api';
export const ZENODO_SANDBOX = 'https://sandbox.zenodo.org/api';

/** Extra document part appended to the Zenodo description (e.g. shared authorship). */
const ZENODO_EXTRA_PART = 'zenodo_extra_description';

/** oak's fixed deposit files; a `deposit/` file may not take their names [R28]. Exported so
 *  conformance can check the release carries these. */
export const RESERVED_BUNDLE_NAMES = [
  'paper.pdf',
  'source.zip',
  'myst.yml',
  DERIVED_CONFIG_FILE,
  'publication-provenance.json',
  'engine.zip',
];

/** Only when the template used is not already in `engine.zip` (a journal's or an author's)
 *  [R76]. Reserved against `deposit/` names, but kept out of RESERVED_BUNDLE_NAMES, the set
 *  conformance expects on every deposit. */
export const TEMPLATE_BUNDLE_NAME = 'template.zip';

/** Only when the journal is a repo of its own ({@link prepareJournalArchive}). Reserved against
 *  `deposit/` names, and kept out of RESERVED_BUNDLE_NAMES like {@link TEMPLATE_BUNDLE_NAME}. */
export const JOURNAL_BUNDLE_NAME = 'journal.zip';

/** Every name oak may write into the bundle, which a `deposit/` file may not take. */
export const RESERVED_DEPOSIT_NAMES = [
  ...RESERVED_BUNDLE_NAMES,
  TEMPLATE_BUNDLE_NAME,
  JOURNAL_BUNDLE_NAME,
];

/** The reserved names a `deposit/` folder uses [R28]. `oak validate` reports them on the pull
 *  request and `oak release` refuses them, both through this function. */
export function depositCollisions(names: string[]): string[] {
  return names.filter((n) => RESERVED_DEPOSIT_NAMES.includes(n));
}

export function apiBase(sandbox: boolean): string {
  return sandbox ? ZENODO_SANDBOX : ZENODO_PROD;
}
function isSandboxDoi(doi: string): boolean {
  return doi.startsWith(zenodoDoiPrefix(true));
}

/** The paper's identity on Zenodo: a URN independent of where the paper lives,
 *  stored as a related identifier so it survives the GitHub URL changing. */
export function paperUrn(id: string): string {
  return `urn:oaktree-sapling:${id}`;
}

/* --------------------------------------------------------------------------
 * HTTP transport (injected)
 * ------------------------------------------------------------------------ */

export interface TransportResponse {
  ok: boolean;
  status: number;
  text: string;
  json(): unknown;
}

export interface ZenodoTransport {
  request(
    method: string,
    url: string,
    opts: {
      params?: Record<string, string | number>;
      json?: unknown;
      body?: Uint8Array;
      headers?: Record<string, string>;
      timeoutMs?: number;
    },
  ): Promise<TransportResponse>;
}

/** The real transport, using `fetch`. `params` go in the query string, the client's token among
 *  them; a non-2xx logs the start of the body to stderr. */
export function createFetchTransport(): ZenodoTransport {
  return {
    async request(method, url, opts) {
      const u = new URL(url);
      for (const [k, v] of Object.entries(opts.params ?? {})) u.searchParams.set(k, String(v));
      const headers: Record<string, string> = { ...opts.headers };
      let body: string | Uint8Array | undefined;
      if (opts.json !== undefined) {
        body = JSON.stringify(opts.json);
        headers['Content-Type'] = 'application/json';
      } else if (opts.body !== undefined) {
        body = opts.body;
      }
      const res = await fetch(u, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
      });
      const text = await res.text();
      if (!res.ok) {
        process.stderr.write(
          `\n[zenodo ${method} ${u.pathname}] ${res.status}\n  ${text.slice(0, 2000)}\n`,
        );
      }
      return { ok: res.ok, status: res.status, text, json: () => (text ? JSON.parse(text) : null) };
    },
  };
}

/* --------------------------------------------------------------------------
 * git and gh (injected; the real ones are in gh.ts)
 * ------------------------------------------------------------------------ */

export interface GitContext {
  /** `git -C <root> rev-parse HEAD`. */
  headSha(repoRoot: string): Promise<string>;
  /** `git -C <root> archive --format=zip -o <outZip> <commit>`, HEAD by default, leaving out
   *  the folders in `exclude`. */
  gitArchive(repoRoot: string, outZip: string, commit?: string, exclude?: string[]): Promise<void>;
  /** Makes <commit> available in <root>, fetching it from origin when the clone lacks it;
   *  throws when it cannot. */
  fetchCommit(repoRoot: string, commit: string): Promise<void>;
  /** <path> as <commit> has it, or null when <commit> has no such file. */
  showFile(repoRoot: string, commit: string, path: string): Promise<string | null>;
  /** owner/repo from <root>'s origin remote, or null. */
  originRepo(repoRoot: string): Promise<string | null>;
  /** The pull request that introduced <sha>, via `gh api`; null when there is none or
   *  gh is unavailable. */
  reviewPr(repoRoot: string, sha: string): Promise<string | null>;
}

/* --------------------------------------------------------------------------
 * Zenodo API (every lookup pages through all results)
 * ------------------------------------------------------------------------ */

// Depositions are loosely typed: Zenodo owns the shape, oak reads a few fields by name.
export type Deposition = Record<string, any>;

/** The fields of an InvenioRDM draft that oak reads. */
interface RdmDraft {
  parent?: {
    communities?: { ids?: string[] };
    review?: { receiver?: { community?: string }; status?: string } | null;
  };
  versions?: { index?: number };
}

/** The InvenioRDM JSON of `/api/records`, which has the draft's communities and review. */
const RDM_JSON = 'application/vnd.inveniordm.v1+json';

export class ZenodoError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message);
  }
}

export class ZenodoApi {
  /** The API host, derived from `sandbox` so the two cannot disagree. */
  readonly api: string;

  constructor(
    private readonly t: ZenodoTransport,
    readonly sandbox: boolean,
    private readonly token: string,
  ) {
    this.api = apiBase(sandbox);
  }

  private async call(
    method: string,
    path: string,
    opts: Parameters<ZenodoTransport['request']>[2] = {},
  ): Promise<TransportResponse> {
    const params = { ...opts.params, access_token: this.token };
    const res = await this.t.request(method, `${this.api}${path}`, { ...opts, params });
    if (!res.ok)
      throw new ZenodoError(`Zenodo ${method} ${path} → ${res.status}`, res.status, res.text);
    return res;
  }

  /** Lists depositions page by page (`size=100`) until a short page. */
  async listMyDepositions(opts: { q?: string } = {}): Promise<Deposition[]> {
    const size = 100;
    const out: Deposition[] = [];
    for (let page = 1; ; page++) {
      const params: Record<string, string | number> = { size, page };
      if (opts.q) params.q = opts.q;
      const res = await this.call('GET', '/deposit/depositions', { params });
      const batch = res.json() as Deposition[];
      if (!Array.isArray(batch) || batch.length === 0) break;
      out.push(...batch);
      if (batch.length < size) break;
    }
    return out;
  }

  async getDeposition(depId: string | number): Promise<Deposition> {
    return (await this.call('GET', `/deposit/depositions/${depId}`)).json() as Deposition;
  }

  async createDeposition(metadata: Record<string, unknown>): Promise<Deposition> {
    return (
      await this.call('POST', '/deposit/depositions', { json: { metadata } })
    ).json() as Deposition;
  }

  async updateMetadata(
    depId: string | number,
    metadata: Record<string, unknown>,
  ): Promise<Deposition> {
    return (
      await this.call('PUT', `/deposit/depositions/${depId}`, { json: { metadata } })
    ).json() as Deposition;
  }

  /** Publishes the draft, which mints its version DOI; Zenodo allows no undo. */
  async publish(depId: string | number): Promise<Deposition> {
    return (
      await this.call('POST', `/deposit/depositions/${depId}/actions/publish`)
    ).json() as Deposition;
  }

  /** The draft's files, including those a new version imports from the one before. */
  async listDraftFiles(depId: string | number): Promise<Array<{ id: string; filename: string }>> {
    const path = `/deposit/depositions/${depId}/files`;
    const res = await this.call('GET', path);
    const files = res.json();
    if (!Array.isArray(files))
      throw new ZenodoError(`Zenodo GET ${path}: not a file list`, res.status, res.text);
    return files;
  }

  async deleteDraftFile(depId: string | number, fileId: string): Promise<void> {
    await this.call('DELETE', `/deposit/depositions/${depId}/files/${encodeURIComponent(fileId)}`);
  }

  async getRdmDraft(depId: string | number): Promise<RdmDraft> {
    const res = await this.call('GET', `/records/${depId}/draft`, {
      headers: { Accept: RDM_JSON },
    });
    return res.json() as RdmDraft;
  }

  /** A community's id from its slug, the last part of its address, or null when Zenodo has no
   *  such community. */
  async communityId(slug: string): Promise<string | null> {
    try {
      const res = await this.call('GET', `/communities/${encodeURIComponent(slug)}`);
      return String((res.json() as { id: string }).id);
    } catch (e) {
      if (e instanceof ZenodoError && e.status === 404) return null;
      throw e;
    }
  }

  async deleteReview(depId: string | number): Promise<void> {
    await this.call('DELETE', `/records/${depId}/draft/review`);
  }

  async setCommunityReview(depId: string | number, communityId: string): Promise<void> {
    await this.call('PUT', `/records/${depId}/draft/review`, {
      json: { receiver: { community: communityId }, type: 'community-submission' },
    });
  }

  async uploadFile(bucketUrl: string, name: string, data: Uint8Array): Promise<void> {
    // The bucket PUT takes a bare URL (outside `/api`), so it skips `call`'s path join. The name
    // comes from the author, so it is encoded: a raw `?` would end the path and append to the
    // query string that carries the token.
    const res = await this.t.request('PUT', `${bucketUrl}/${encodeURIComponent(name)}`, {
      params: { access_token: this.token },
      body: data,
      timeoutMs: 600_000,
    });
    if (!res.ok) throw new ZenodoError(`upload ${name} → ${res.status}`, res.status, res.text);
  }

  /**
   * Finds the deposition by id, then by GitHub URL: targeted `q` queries first (each paged),
   * then a full scan when neither found the identifier. The scan depends on a match, not on rows
   * coming back, since `q` matches phrases and a near miss returns rows.
   */
  async findDeposit(opts: { paperId?: string; githubUrl?: string }): Promise<Deposition | null> {
    const urn = opts.paperId ? paperUrn(opts.paperId) : null;
    const url = opts.githubUrl;

    if (urn) {
      const hit = matchRelated(
        await this.listMyDepositions({ q: `related.identifier:"${urn}"` }),
        urn,
      );
      if (hit) return hit;
    }
    if (url) {
      const byUrl = matchRelated(
        await this.listMyDepositions({ q: `related.identifier:"${url}"` }),
        url,
      );
      if (byUrl) return byUrl;
    }

    const all = await this.listMyDepositions();
    return (urn && matchRelated(all, urn)) || (url && matchRelated(all, url)) || null;
  }

  /** The depositions of a concept DOI, newest first, paged. */
  async versionsOf(conceptDoi: string): Promise<Deposition[]> {
    let items = await this.listMyDepositions({ q: `conceptdoi:"${conceptDoi}"` });
    if (items.length === 0) {
      const recordId = parseZenodoDoi(conceptDoi)?.recordId;
      if (recordId) items = await this.listMyDepositions({ q: `conceptrecid:${recordId}` });
    }
    return items.sort((a, b) => String(b.created ?? '').localeCompare(String(a.created ?? '')));
  }

  /** The newest deposition for a concept DOI ({@link ZenodoApi.versionsOf}). */
  async latestVersionDepId(conceptDoi: string): Promise<number | null> {
    return (await this.versionsOf(conceptDoi))[0]?.id ?? null;
  }
}

function matchRelated(items: Deposition[], identifier: string): Deposition | null {
  for (const it of items) {
    for (const ri of it.metadata?.related_identifiers ?? []) {
      if (ri.identifier === identifier) return it;
    }
  }
  return null;
}

/** The deposition's page on Zenodo: `/uploads/<id>` for a draft, `/records/<id>` once published.
 *  The API's `links.html` for a draft, `/deposit/<id>`, does not open in a browser. */
export function webUrl(dep: Deposition, sandbox: boolean): string {
  const host = sandbox ? 'https://sandbox.zenodo.org' : 'https://zenodo.org';
  return `${host}/${dep.submitted ? 'records' : 'uploads'}/${dep.id}`;
}

/** The deposition's concept DOI. `conceptdoi` is only set after first publish; before that,
 *  build it from `conceptrecid`. */
export function conceptDoiFor(dep: Deposition, sandbox: boolean): string {
  return dep.conceptdoi ?? `${zenodoDoiPrefix(sandbox)}${dep.conceptrecid}`;
}

/* --------------------------------------------------------------------------
 * Description parts, read from the myst HTML build's JSON (no myst-cli)
 * ------------------------------------------------------------------------ */

const TEXT_LEAVES = new Set(['text', 'inlineMath', 'inlineCode']);

function flattenText(node: any, buf: string[]): void {
  if (TEXT_LEAVES.has(node?.type)) {
    buf.push(node.value ?? '');
    return;
  }
  for (const child of node?.children ?? []) flattenText(child, buf);
}

/**
 * Plain-text paragraphs of a frontmatter part, from the HTML build
 * (`_build/site/content/<page>.json`, `frontmatter.parts.<name>.mdast`). Zenodo renders neither
 * math nor markup, so it is flattened to text. null when the part is absent or nothing was built
 * (as in reserve-doi, which does not build).
 */
export function partParagraphs(repoRoot: string, partName: string): string[] | null {
  const contentDir = join(repoRoot, '_build', 'site', 'content');
  if (!existsSync(contentDir)) return null;
  const files = readdirSync(contentDir)
    .filter((f) => f.endsWith('.json'))
    .sort();
  for (const f of files) {
    let data: any;
    try {
      data = JSON.parse(readFileSync(join(contentDir, f), 'utf8'));
    } catch {
      continue;
    }
    const part = data?.frontmatter?.parts?.[partName];
    const mdast = part && typeof part === 'object' ? (part.mdast ?? part) : part;
    if (!mdast || typeof mdast !== 'object') continue;
    const paras: string[] = [];
    const visit = (node: any): void => {
      if (node?.type === 'paragraph') {
        const buf: string[] = [];
        flattenText(node, buf);
        const text = buf.join('').trim();
        if (text) paras.push(text);
        return; // don't descend past a paragraph
      }
      for (const child of node?.children ?? []) visit(child);
    };
    visit(mdast);
    if (paras.length === 0) {
      const buf: string[] = [];
      flattenText(mdast, buf);
      const text = buf.join('').trim();
      if (text) paras.push(text);
    }
    if (paras.length > 0) return paras;
  }
  return null;
}

/** Whether the HTML build left content JSON here. Without it the parts {@link partParagraphs}
 *  reads were never produced, which differs from a paper that declares none. */
export function hasBuildContent(repoRoot: string): boolean {
  return existsSync(join(repoRoot, '_build', 'site', 'content'));
}

export const abstractParagraphs = (repoRoot: string): string[] | null =>
  partParagraphs(repoRoot, 'abstract');
export const zenodoExtraParagraphs = (repoRoot: string): string[] | null =>
  partParagraphs(repoRoot, ZENODO_EXTRA_PART);

/* --------------------------------------------------------------------------
 * Metadata (the journal's parts come from journal.yml)
 * ------------------------------------------------------------------------ */

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

/** An author's name parts as MyST parses them. Zenodo has no field for a suffix, so it goes
 *  with the family name. */
function personName(n: Name = {}): { family: string; given?: string } {
  const family = [n.non_dropping_particle, n.family, n.suffix].filter(Boolean).join(' ');
  const given = [n.given, n.dropping_particle].filter(Boolean).join(' ');
  if (family) return given ? { given, family } : { family };
  return { family: given || n.literal || '' };
}

/** A creator `name` for Zenodo's legacy API, which splits a name with exactly one comma into
 *  family and given and keeps any other as the family name. */
function legacyCreatorName(n: Name = {}): string {
  const { family, given } = personName(n);
  return given ? `${family}, ${given}` : family;
}

/** The value of `project.options.<option>`, normalized, when it is an http(s) address, else
 *  undefined. */
function httpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const url = value.trim();
  try {
    const { protocol, href } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' ? href : undefined;
  } catch {
    return undefined;
  }
}

function warn(message: string): void {
  process.stderr.write(annotate('warning', message) + '\n');
}

export interface MetadataInput {
  project: any;
  /** The `project` of the paper's edition file, which fills what `project` leaves unset. */
  editionProject?: unknown;
  paperId?: string;
  githubUrl: string;
  siteUrl?: string;
  zenodo: ZenodoConfig;
  /** The journal's `paper_links`. */
  paperLinks?: PaperLink[];
  version?: string;
  publicationDate?: string;
  abstractParas?: string[] | null;
  extraDescParas?: string[] | null;
}

/**
 * Builds the deposition metadata from a myst project and the journal's `zenodo:` settings. The
 * description is HTML paragraphs (abstract, journal paragraph, extra part, links), and the
 * identity URN sits beside the GitHub URL. {@link requestCommunity} sets the community as the
 * draft's reviewer.
 */
export function buildMetadata(input: MetadataInput): Record<string, unknown> {
  const {
    project,
    editionProject,
    paperId,
    githubUrl,
    siteUrl,
    zenodo,
    paperLinks,
    version,
    publicationDate,
    abstractParas,
    extraDescParas,
  } = input;

  // MyST reads the frontmatter as it does for its own output: names parsed, affiliations as ids.
  const messages: { errors?: Array<{ property: string; message: string }> } = {};
  const opts = { property: 'project', messages };
  const own = validateProjectFrontmatter(project, opts);
  // The edition fills what the paper leaves unset, as MyST's `extends:` does.
  const fm = editionProject
    ? fillProjectFrontmatter(own, validateProjectFrontmatter(editionProject, opts), opts)
    : own;
  // MyST drops a malformed ORCID; its other errors are mystmd's to report at build.
  for (const e of messages.errors ?? []) {
    if (e.property === 'orcid') warn(msg.workflow.orcidInvalid(e.message));
  }
  const affiliationName = new Map((fm.affiliations ?? []).map((a) => [a.id, a.name]));

  const creators: Array<Record<string, unknown>> = [];
  for (const a of fm.authors ?? []) {
    const c: Record<string, unknown> = { name: legacyCreatorName(a.nameParsed) };
    // `affiliations` is undocumented in the legacy API, and Zenodo stores every entry.
    const affs = (a.affiliations ?? []).map((id) => affiliationName.get(id)).filter(Boolean);
    if (affs.length) c.affiliations = affs.map((name) => ({ name }));
    const orcid = a.orcid ?? '';
    // The template's placeholder ORCID (0000-0000-...) is left out, with a warning.
    if (orcid && !orcid.startsWith('0000-0000-')) c.orcid = orcid;
    else if (orcid) warn(msg.workflow.orcidPlaceholder(String(a.name), orcid));
    creators.push(c);
  }

  const keywords = fm.keywords ?? [];
  const licence = fm.license?.content;
  if (!licence) throw new UserError(msg.workflow.depositLicenceMissing);
  if (!licence.id) throw new UserError(msg.workflow.depositLicenceUnknown(licence.name));
  const licenseId = licence.id.toLowerCase();

  const related: Array<Record<string, string>> = [
    { identifier: githubUrl, relation: 'isVersionOf', scheme: 'url' },
  ];
  // The identity URN, which survives a repo move.
  if (paperId)
    related.push({ identifier: paperUrn(paperId), relation: 'isVersionOf', scheme: 'urn' });
  if (siteUrl) related.push({ identifier: siteUrl, relation: 'isIdenticalTo', scheme: 'url' });

  const desc: string[] = [];
  if (abstractParas) desc.push(...abstractParas.map((p) => `<p>${escapeHtml(p)}</p>`));
  // The journal's optional paragraph.
  if (zenodo.description_blurb) desc.push(`<p>${escapeHtml(zenodo.description_blurb)}</p>`);
  if (extraDescParas) desc.push(...extraDescParas.map((p) => `<p>${escapeHtml(p)}</p>`));
  for (const link of paperLinks ?? []) {
    const value = fm.options?.[link.option];
    if (value === undefined || value === null || value === '') continue;
    const url = httpUrl(value);
    if (!url) {
      warn(msg.workflow.paperLinkSkipped(link.option, value));
      continue;
    }
    const href = escapeHtml(url);
    desc.push(`<p>${escapeHtml(link.label)}: <a href="${href}">${escapeHtml(link.text)}</a></p>`);
    if (link.relation) related.push({ identifier: url, relation: link.relation, scheme: 'url' });
  }
  const label = msg.zenodoRecord;
  if (siteUrl) {
    const href = escapeHtml(siteUrl);
    desc.push(`<p>${label.website}: <a href="${href}">${href}</a></p>`);
  }
  const repoHref = escapeHtml(githubUrl);
  desc.push(`<p>${label.repository}: <a href="${repoHref}">${repoHref}</a></p>`);
  if (fm.venue?.title) desc.push(`<p>${label.venue}: ${escapeHtml(fm.venue.title)}</p>`);
  // MyST's own fields: a statement, else per award its sources, id and name.
  for (const f of fm.funding ?? []) {
    if (f.statement) {
      desc.push(`<p>${label.funding}: ${escapeHtml(f.statement)}</p>`);
      continue;
    }
    for (const award of f.awards ?? []) {
      const sources = (award.sources ?? []).map((id) => affiliationName.get(id) ?? id);
      const parts = [...sources, award.id, award.name].filter(Boolean) as string[];
      if (parts.length) desc.push(`<p>${label.funding}: ${escapeHtml(parts.join(', '))}</p>`);
    }
  }

  const md: Record<string, unknown> = {
    upload_type: 'publication',
    publication_type: 'article',
    title: String(fm.title ?? project.title),
    creators,
    description: desc.join(''),
    license: licenseId,
    related_identifiers: related,
    access_right: 'open',
    // Zenodo's legacy API copies `custom` into the record's custom fields.
    custom: { 'code:codeRepository': githubUrl },
  };
  if (keywords.length) md.keywords = keywords;
  if (version !== undefined) md.version = version;
  const pubdate = publicationDate ?? fm.date;
  if (pubdate) md.publication_date = String(pubdate);
  return md;
}

/**
 * Makes the journal's community the reviewer of a paper's first-version draft, so the editor's
 * Submit for review on Zenodo sends the draft there. The legacy `communities` field applies only
 * to a record that API publishes. Returns a refusal message, or null.
 */
async function requestCommunity(
  api: ZenodoApi,
  depId: string | number,
  slug: string,
): Promise<string | null> {
  const id = await api.communityId(slug);
  if (!id) return msg.workflow.zenodoCommunityMissing(slug);
  const draft = await api.getRdmDraft(depId);
  if ((draft.parent?.communities?.ids ?? []).includes(id)) return null;
  if (draft.parent?.review?.receiver?.community === id) return null;
  if ((draft.versions?.index ?? 1) > 1) {
    warn(msg.workflow.zenodoCommunityLaterVersion(slug));
    return null;
  }
  await api.setCommunityReview(depId, id);
  return null;
}

/* --------------------------------------------------------------------------
 * Bundle assembly from the `deposit/` folder [R28]
 * ------------------------------------------------------------------------ */

export interface BundleProvenance {
  repo: string;
  commit_sha: string;
  tag: string;
  site_url: string | undefined;
  concept_doi: string;
  version_doi: string;
  review_pr: string | null;
  /** The journal the PDF was built from: what `journal.zip` holds, the paper's own repo and
   *  commit for a journal in the paper's folder, null without one. */
  journal_repo: string | null;
  journal_commit: string | null;
  built_at: string | null;
  // engine.zip renders the deposit again with node, on this platform [R66]; `typst_version` is
  // the typst that rendered it.
  platform: string;
  typst_version: string | null;
}

/* --------------------------------------------------------------------------
 * The typst template used, archived into the deposit [R76] [R66]
 * ------------------------------------------------------------------------ */

export class TemplateArchiveError extends Error {}

/** The file that marks a directory as a myst template. */
const TEMPLATE_YML = 'template.yml';

/**
 * The typst template the build used, read from the derived config `myst.oak.yml` that the build
 * leaves beside `myst.yml` [R71]. The deposit archives what was rendered, so it reads the value
 * the build wrote.
 *
 * Falls back to the author's `myst.yml` when there is no derived config (the tree was not built
 * here), and to null when neither names one: oak's own template, already in `engine.zip`.
 */
export function readStampedTemplate(paperRoot: string): string | null {
  for (const file of [DERIVED_CONFIG_FILE, 'myst.yml']) {
    const path = join(paperRoot, file);
    if (!existsSync(path)) continue;
    const exports = readDoc(path).getIn(['project', 'exports']) as
      { toJSON?: () => unknown } | undefined;
    const list = (exports?.toJSON?.() ?? exports) as Array<Record<string, unknown>> | undefined;
    if (!Array.isArray(list)) continue;
    const typst = list.find((e) => e['format'] === 'typst' || e['id'] === 'typst-pdf');
    const template = typst?.['template'];
    if (typeof template === 'string' && template) return template;
  }
  return null;
}

/**
 * Where myst put a template on disk, as myst-templates' `resolveInputs` does [R76]: a local path
 * in place, a URL at `_build/templates/<kind>/<sha256(url)>`, a name at
 * `_build/templates/<kind>/<namespace>/<name>`.
 */
export function resolveTemplateDir(template: string, paperRoot: string): string {
  const buildTemplates = join(paperRoot, '_build', 'templates');

  // Local: a directory with a `template.yml`, as myst requires, or a file inside one.
  // Relative to the paper root, where myst resolved it.
  const local = isAbsolute(template) ? template : join(paperRoot, template);
  if (existsSync(local)) {
    const dir = statSync(local).isDirectory() ? local : resolve(local, '..');
    if (existsSync(join(dir, TEMPLATE_YML))) return dir;
  }

  if (/^[a-zA-Z][\w+.-]*:\/\//.test(template)) {
    return join(buildTemplates, 'typst', createHash('sha256').update(template).digest('hex'));
  }

  // A name, in one of myst's three shapes: `x` → typst/myst/x, `a/b` → typst/a/b,
  // `typst/a/b` → itself. The value in myst.oak.yml is written by the build, which runs paper
  // code, so a name has to stay under `_build/templates`.
  const parts = template.split('/');
  if (parts.some((p) => p === '' || p === '..')) {
    throw new TemplateArchiveError(msg.workflow.depositTemplateBadName(template));
  }
  const normalized =
    parts.length === 1
      ? ['typst', 'myst', ...parts]
      : parts.length === 2
        ? ['typst', ...parts]
        : parts;
  return join(buildTemplates, ...normalized);
}

/**
 * Maps an absolute path that a build on another machine wrote into `myst.oak.yml` (such as the CI
 * build `oak release` downloads) onto this one. The first `extends:` entry of that file is the
 * build's `<engine>/paper-base.yml` ({@link extendsChainFor}), which gives the build's engine
 * folder. In CI that is `<workspace>/.engine`, so:
 *  - `<workspace>/.engine/x` maps to `<engineRoot>/x`;
 *  - `<workspace>/x` maps to `x` in this clone.
 * A relative path, or one that exists here, is returned as it is. Any other path throws a
 * {@link TemplateArchiveError}, since nothing here holds what it named.
 */
export function rebaseBuildPath(path: string, paperRoot: string, engineRoot: string): string {
  if (!isAbsolute(path) || existsSync(path)) return path;
  const derived = join(paperRoot, DERIVED_CONFIG_FILE);
  const first = existsSync(derived) ? readDoc(derived).getIn(['extends', 0]) : undefined;
  if (typeof first === 'string' && basename(first) === 'paper-base.yml') {
    const under = (root: string): string | null => {
      const rel = relative(root, path);
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)) ? rel : null;
    };
    const buildEngine = resolve(first, '..');
    const inEngine = under(buildEngine);
    if (inEngine !== null) return join(engineRoot, inEngine);
    const inWorkspace =
      basename(buildEngine) === '.engine' ? under(resolve(buildEngine, '..')) : null;
    if (inWorkspace !== null) return join(repoRootOf(paperRoot), inWorkspace);
  }
  throw new TemplateArchiveError(msg.workflow.depositTemplateElsewhere(path));
}

/** The nearest directory at or above `dir` holding `.git`, else `dir`. */
function repoRootOf(dir: string): string {
  for (let d = resolve(dir); ; d = resolve(d, '..')) {
    if (existsSync(join(d, '.git'))) return d;
    if (d === resolve(d, '..')) return resolve(dir);
  }
}

/**
 * The template directory this deposit must archive, or null when the template is inside oak's
 * checkout, which `engine.zip` already holds.
 *
 * Any other template's bytes are in no other file, and the PDF behind the DOI needs them to be
 * rendered again [R66], so a template that cannot be found is an error.
 */
export function templateArchiveDir(paperRoot: string, engineRoot: string): string | null {
  const stamped = readStampedTemplate(paperRoot);
  if (!stamped) return null;
  const template = rebaseBuildPath(stamped, paperRoot, engineRoot);

  const dir = resolveTemplateDir(template, paperRoot);
  const rel = relative(resolve(engineRoot), resolve(dir));
  const insideEngine = rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  if (insideEngine) return null;

  if (!existsSync(dir)) {
    throw new TemplateArchiveError(msg.workflow.depositTemplateMissing(template, dir));
  }
  return dir;
}

/* --------------------------------------------------------------------------
 * The journal the build used, archived into the deposit [R66]
 * ------------------------------------------------------------------------ */

export class JournalArchiveError extends Error {}

/** The journal the provenance names, and the checkout `journal.zip` is archived from. */
export interface JournalArchive {
  /** null for a journal in the paper's own folder, which `source.zip` holds. */
  root: string | null;
  repo: string | null;
  commit: string;
}

/**
 * The journal commit the build used, read from `myst.oak.yml` by {@link readJournalStamp} and
 * fetched into `journalRoot`, so `journal.zip` matches the PDF even when the journal has changed
 * since. `paper` for a journal in the paper's own folder; null when built with `--no-journal`.
 * Run before anything is written to Zenodo.
 *
 * Throws {@link JournalArchiveError} when the build used a journal this deposit cannot archive.
 */
export async function prepareJournalArchive(
  repoRoot: string,
  journalRoot: string | null,
  git: GitContext,
  paper: { repo: string; commit: string },
): Promise<JournalArchive | null> {
  const stamp = readJournalStamp(repoRoot);
  if (stamp === undefined) {
    if (journalRoot === null) return null;
    throw new JournalArchiveError(msg.workflow.depositJournalUnstamped);
  }
  if (stamp === null) return null;
  if (!('commit' in stamp)) return { root: null, ...paper }; // repo: "."
  if (stamp.commit === null) throw new JournalArchiveError(msg.workflow.depositJournalUncommitted);
  const at = stamp.repo ? `${stamp.repo}@${stamp.commit}` : stamp.commit;
  if (journalRoot === null) {
    throw new JournalArchiveError(msg.workflow.depositJournalNotGiven(at));
  }
  const origin = await git.originRepo(journalRoot);
  if (stamp.repo && origin && !sameRepo(stamp.repo, origin)) {
    throw new JournalArchiveError(msg.workflow.depositJournalOtherRepo(stamp.repo, origin));
  }
  try {
    await git.fetchCommit(journalRoot, stamp.commit);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new JournalArchiveError(msg.workflow.depositJournalUnfetchable(at, why));
  }
  return { root: journalRoot, repo: origin ?? stamp.repo, commit: stamp.commit };
}

/**
 * Throws when the deposit cannot be assembled: a `deposit/` name clash or a template it cannot
 * archive. Run before anything is written to Zenodo. `oak validate` reports the same clash on the
 * pull request ({@link depositCollisions}); the journal's own check is
 * {@link prepareJournalArchive}, which needs git.
 */
export function assertBundlePreconditions(repoRoot: string, engineRoot: string): void {
  const depositDir = join(repoRoot, 'deposit');
  const extras = existsSync(depositDir)
    ? readdirSync(depositDir).filter((n) => statSync(join(depositDir, n)).isFile())
    : [];
  const collisions = depositCollisions(extras);
  if (collisions.length) {
    throw new BundleCollisionError(
      msg.workflow.depositNameCollision(collisions, RESERVED_DEPOSIT_NAMES),
    );
  }
  templateArchiveDir(repoRoot, engineRoot);
}

/**
 * Assembles the deposit: oak's fixed files plus every file in the paper's `deposit/` folder, as
 * they are [R28]; a clash with a fixed name is an error. Returns the paths, sorted. What each
 * fixed file holds is in [R66]. `engineZip` is an `engine.zip` that {@link prepareEngineArchive}
 * already made; without it the engine is archived here.
 */
export async function buildBundle(
  out: string,
  pdf: string,
  repoRoot: string,
  engineRoot: string,
  provenance: BundleProvenance,
  git: GitContext,
  journal: JournalArchive | null = null,
  engineZip: string | null = null,
): Promise<string[]> {
  assertBundlePreconditions(repoRoot, engineRoot);
  const depositDir = join(repoRoot, 'deposit');
  const extras = existsSync(depositDir)
    ? readdirSync(depositDir).filter((n) => statSync(join(depositDir, n)).isFile())
    : [];

  const templateDir = templateArchiveDir(repoRoot, engineRoot);

  if (existsSync(out)) rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });

  copyFileSync(pdf, join(out, 'paper.pdf'));
  await git.gitArchive(repoRoot, resolve(join(out, 'source.zip')));
  if (engineZip) copyFileSync(engineZip, join(out, 'engine.zip'));
  else await prepareEngineArchive(engineRoot, git, resolve(join(out, 'engine.zip')));
  for (const name of ['myst.yml', DERIVED_CONFIG_FILE]) {
    const src = join(repoRoot, name);
    if (existsSync(src)) copyFileSync(src, join(out, name));
  }
  if (journal?.root) {
    // A co-located journal's papers are not its settings: this paper is in source.zip, and the
    // others are not part of this deposit.
    const exclude = isColocated(journal.root) ? [PAPERS_DIR] : [];
    const zip = resolve(join(out, JOURNAL_BUNDLE_NAME));
    await git.gitArchive(journal.root, zip, journal.commit, exclude);
  }
  if (templateDir) {
    const zip = new AdmZip();
    zip.addLocalFolder(templateDir);
    zip.writeZip(join(out, TEMPLATE_BUNDLE_NAME));
  }
  writeFileSync(
    join(out, 'publication-provenance.json'),
    JSON.stringify(provenance, null, 2) + '\n',
  );
  for (const n of extras) copyFileSync(join(depositDir, n), join(out, n));

  return readdirSync(out)
    .filter((n) => statSync(join(out, n)).isFile())
    .sort()
    .map((n) => join(out, n));
}

export class BundleCollisionError extends Error {}

/** oak's checkout could not produce an `engine.zip` that renders on its own. */
export class EngineArchiveError extends Error {}

/** What `engine.zip` must carry to render the PDF again [R66]. Both are committed only at
 *  release tags, so any other ref archives a zip without them. */
const ENGINE_ARCHIVE_REQUIRED = ['dist/cli.cjs', 'bin/typst'];

/** Archives oak's checkout at `engineRoot` to `outZip` as `engine.zip`, refusing one that
 *  cannot render the PDF it is deposited beside. */
export async function prepareEngineArchive(
  engineRoot: string,
  git: GitContext,
  outZip: string,
): Promise<void> {
  await git.gitArchive(engineRoot, outZip);
  assertEngineArchive(outZip);
}

function assertEngineArchive(zipPath: string): void {
  let names: string[] = [];
  try {
    names = new AdmZip(zipPath).getEntries().map((e) => e.entryName);
  } catch {
    // An unreadable file counts as carrying nothing, and is refused the same way.
  }
  const missing = ENGINE_ARCHIVE_REQUIRED.filter((n) => !names.includes(n));
  if (missing.length) {
    throw new EngineArchiveError(msg.workflow.depositEngineNotReleased(missing));
  }
}

/* --------------------------------------------------------------------------
 * journal.yml `zenodo:` and `paper_links:` settings
 * ------------------------------------------------------------------------ */

/** Reads the journal's `zenodo:` block and `paper_links` from `<journalRoot>/journal.yml`, and
 *  the `project` of the paper's `editions/<edition>.yml`, at `at.commit` when given. A new
 *  journal, or a build with no journal, gets empty defaults. A journal.yml oak cannot read, or a
 *  missing edition file, throws, so a deposit never goes out without the journal's settings. */
export async function loadJournalDeposit(
  journalRoot: string | null,
  project: any,
  at?: { git: GitContext; commit: string },
): Promise<{ zenodo: ZenodoConfig; paperLinks: PaperLink[]; editionProject?: unknown }> {
  const journal = journalRoot ? readJournalConfig(journalRoot) : null;
  const edition = EDITION_ID.safeParse(project?.options?.['oaktree-sapling']?.edition);
  let editionProject: unknown;
  if (journalRoot && edition.success) {
    const rel = `editions/${edition.data}.yml`;
    const file = join(journalRoot, rel);
    const where = at ? `${rel} at ${at.commit}` : file;
    const text = at
      ? await at.git.showFile(journalRoot, at.commit, rel)
      : existsSync(file)
        ? readFileSync(file, 'utf8')
        : null;
    if (text === null) throw new UserError(msg.workflow.depositEditionMissing(edition.data, where));
    editionProject = parseYaml(text, where).toJS()?.project;
  }
  return {
    zenodo: journal?.zenodo ?? ZenodoConfig.parse({}),
    paperLinks: journal?.paper_links ?? [],
    editionProject,
  };
}

/**
 * The website of the paper at `paperRoot` for the deposit's Project Website link: the `site_url`
 * of its entry in the journal's `registry/papers.yml` ({@link findSelf}), else its GitHub Pages
 * URL ({@link pagesUrl}), which is the rule `paperUrls` in `plugins/gallery.mjs` follows. A
 * co-located paper's Pages URL is the journal's with `<id>/`. Undefined without a repo.
 */
export function defaultSiteUrl(
  repo: string | null,
  journalRoot: string | null,
  paperRoot: string,
): string | undefined {
  if (!repo) return undefined;
  const path = journalRoot ? join(journalRoot, 'registry', 'papers.yml') : null;
  const entries = path && existsSync(path) ? readRegistry(readDoc(path).toJS())?.entries : null;
  const own = findSelf(entries ?? null, repo, { journalRoot, paperRoot }).find((e) => e.site_url);
  const folder = colocatedPaper(paperRoot);
  return own?.site_url ?? `${pagesUrl(repo)}${folder ? `${folder.id}/` : ''}`;
}

function projectOf(doc: ReturnType<typeof readDoc>): any {
  const p = doc.get('project');
  return (p && typeof (p as any).toJSON === 'function' ? (p as any).toJSON() : p) ?? {};
}

/* --------------------------------------------------------------------------
 * Commands
 * ------------------------------------------------------------------------ */

export interface PrepareInput {
  mystPath: string;
  repo: string; // owner/repo
  /** The Project Website link; {@link defaultSiteUrl} when absent, none when empty. */
  siteUrl?: string;
  api: ZenodoApi;
  journalRoot: string | null;
}

/**
 * `oak release reserve-doi`: reserves a draft, or reuses one, and writes `project.doi`, `github`
 * and `date` into myst.yml. The CLI opens the DOI pull request from that write.
 *
 * Reserving again in the same environment is refused. A production reserve-doi may replace a
 * committed sandbox DOI, the planned move from sandbox to production; the reverse is refused.
 */
export async function cmdPrepare(input: PrepareInput): Promise<Outcome> {
  const { mystPath, repo, api, journalRoot } = input;
  const siteUrl = input.siteUrl ?? defaultSiteUrl(repo, journalRoot, resolve(mystPath, '..'));
  const sandbox = api.sandbox;
  const doc = readDoc(mystPath);
  const project = projectOf(doc);

  const existingDoi: string | undefined = project.doi;
  if (existingDoi) {
    const existingSandbox = isSandboxDoi(existingDoi);
    if (existingSandbox === sandbox) {
      return err(2, msg.workflow.prepareDoiSet(existingDoi));
    }
    if (!existingSandbox && sandbox) {
      return err(2, msg.workflow.prepareNoDowngrade(existingDoi));
    }
    // A sandbox DOI and a production reserve-doi: replacing it is allowed.
  }

  const doc2 = readDoc(mystPath); // a fresh document keeps the file's comments
  if (!doc2.getIn(['project', 'date'])) {
    doc2.setIn(['project', 'date'], new Date().toISOString().slice(0, 10));
  }

  const deposit = await loadJournalDeposit(journalRoot, project);
  const { community } = deposit.zenodo;
  if (community && !(await api.communityId(community))) {
    return err(2, msg.workflow.zenodoCommunityMissing(community));
  }

  const githubUrl = `https://github.com/${repo}`;
  const repoRoot = resolve(mystPath, '..');
  const md = buildMetadata({
    project: projectOf(doc2),
    paperId: project.id ? String(project.id) : undefined,
    githubUrl,
    siteUrl,
    ...deposit,
    abstractParas: abstractParagraphs(repoRoot),
    extraDescParas: zenodoExtraParagraphs(repoRoot),
  });
  md.prereserve_doi = true;

  // Co-located papers share the repository's URL, so only the id tells their deposits apart.
  const existing = await api.findDeposit({
    paperId: project.id ? String(project.id) : undefined,
    ...(colocatedPaper(repoRoot) ? {} : { githubUrl }),
  });
  let dep: Deposition;
  if (existing && existing.submitted === false) {
    process.stderr.write(`[prepare] reusing draft ${existing.id}\n`);
    dep = await api.updateMetadata(existing.id, md);
  } else if (existing) {
    return err(3, msg.workflow.prepareDepositPublished(conceptDoiFor(existing, sandbox)));
  } else {
    dep = await api.createDeposition(md);
  }

  const cdoi = conceptDoiFor(dep, sandbox);
  const draftUrl = webUrl(dep, sandbox);

  doc2.setIn(['project', 'doi'], cdoi);
  doc2.setIn(['project', 'github'], githubUrl);
  writeDoc(mystPath, doc2);

  return ok({ concept_doi: cdoi, draft_url: draftUrl, deposition_id: dep.id, site_url: siteUrl });
}

export interface UploadInput {
  mystPath: string;
  pdf: string;
  tag: string;
  siteUrl?: string;
  bundleOut: string;
  api: ZenodoApi;
  git: GitContext;
  journalRoot: string | null;
  /** oak's checkout (holds paper-base.yml), archived as the deposit's engine.zip. */
  engineRoot: string;
  /** Publishes the draft once filled (`--publish-without-review`). */
  publish?: boolean;
  /** Where the PDF was built, for the provenance; `linux-x86_64`, CI's, by default. */
  platform?: string;
  /** The typst that exported the PDF, for a build that may not use the pinned one; the pinned
   *  `typst.version` by default. */
  typstVersion?: string | null;
  /** When the deposited build ran, as ISO 8601, for a build made elsewhere, or null when that
   *  is unknown; now by default. */
  builtAt?: string | null;
}

/** oak's pinned typst version, for the provenance; null without the pin file. The provenance
 *  records what it can and never blocks the deposit. */
function readTypstVersion(engineRoot: string): string | null {
  const path = join(engineRoot, 'typst.version');
  if (!existsSync(path)) return null;
  const v = readFileSync(path, 'utf8').trim();
  return v || null;
}

/**
 * The core of `oak release deposit`: fills the reserved draft with the final
 * metadata and files and leaves it unsubmitted, or publishes it with `publish`. The committed
 * DOI's prefix picks sandbox or production, and an `api` for the other one is refused.
 */
export async function cmdUpload(input: UploadInput): Promise<Outcome> {
  const work = mkdtempSync(join(tmpdir(), 'oak-engine-'));
  try {
    return await fillDraft(input, join(work, 'engine.zip'));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** {@link cmdUpload}, with `engineZip` the path its `engine.zip` is made at. */
async function fillDraft(input: UploadInput, engineZip: string): Promise<Outcome> {
  const { mystPath, pdf, tag, bundleOut, api, git, journalRoot, engineRoot } = input;
  const sandbox = api.sandbox;
  const doc = readDoc(mystPath);
  const project = projectOf(doc);

  const conceptDoi: string | undefined = project.doi;
  if (!conceptDoi) return err(2, msg.workflow.uploadNoDoi);
  const parsed = parseZenodoDoi(conceptDoi);
  if (!parsed) return err(2, msg.workflow.notZenodoDoi(conceptDoi));
  if (parsed.sandbox !== sandbox)
    return err(2, msg.workflow.uploadWrongEnvironment(parsed.sandbox));
  const paperTag = parsePaperTag(tag);
  if (!paperTag) return err(2, msg.workflow.uploadBadTag(tag));
  const version = paperTag.version.slice(1);

  if (!existsSync(pdf)) return err(2, msg.workflow.uploadNoPdf(pdf));

  const githubUrl: string | undefined = project.github;
  if (!githubUrl) return err(2, msg.workflow.uploadNoGithub);
  const repo = repoFromGithubUrl(githubUrl);
  if (!repo) return err(2, msg.workflow.depositBadGithubUrl(mystPath, githubUrl));
  const siteUrl = input.siteUrl ?? defaultSiteUrl(repo, journalRoot, resolve(mystPath, '..'));

  const repoRoot = resolve(mystPath, '..');

  const sha = await git.headSha(repoRoot);

  // Checked before anything is written to Zenodo, and reported in the result.
  let journal: JournalArchive | null;
  try {
    assertBundlePreconditions(repoRoot, engineRoot);
    journal = await prepareJournalArchive(repoRoot, journalRoot, git, { repo, commit: sha });
    await prepareEngineArchive(engineRoot, git, engineZip);
  } catch (e) {
    if (
      e instanceof BundleCollisionError ||
      e instanceof TemplateArchiveError ||
      e instanceof JournalArchiveError ||
      e instanceof EngineArchiveError
    ) {
      return err(2, e.message);
    }
    throw e;
  }

  // An upload overwrites the metadata, including the abstract the HTML build supplies.
  if (!hasBuildContent(repoRoot)) {
    return err(2, msg.workflow.uploadNoBuildContent);
  }

  const latestId = await api.latestVersionDepId(conceptDoi);
  if (latestId === null) {
    return err(2, msg.workflow.uploadNoRecord(conceptDoi));
  }
  let dep = await api.getDeposition(latestId);

  const expectedConcept = `${zenodoDoiPrefix(sandbox)}${dep.conceptrecid}`;
  if (conceptDoi !== expectedConcept) {
    return err(2, msg.workflow.uploadConceptMismatch(conceptDoi, expectedConcept));
  }

  if (dep.submitted && dep.metadata?.version === version) {
    // A rerun after `--publish-without-review` published this version.
    process.stderr.write(`[upload] ${tag} is already published as deposition ${dep.id}\n`);
    return ok({
      version_doi: dep.metadata?.doi ?? dep.doi ?? `${zenodoDoiPrefix(sandbox)}${dep.id}`,
      deposition_id: dep.id,
      site_url: siteUrl,
      published: true,
      already_published: true,
      record_url: webUrl(dep, sandbox),
    });
  }
  if (dep.submitted) {
    // An editor clicks "New version" on Zenodo to create the empty draft.
    const recordUrl = webUrl(dep, sandbox);
    if (msg.inCI()) {
      process.stderr.write(msg.workflow.depositNeedsNewVersionAnnotation(recordUrl) + '\n');
    }
    return err(5, msg.workflow.depositNeedsNewVersion(recordUrl ?? '(URL unavailable)'), {
      record_url: recordUrl,
    });
  }
  process.stderr.write(`[upload] reusing existing draft ${dep.id}\n`);

  // The journal commit the build used.
  const at = journal?.root ? { git, commit: journal.commit } : undefined;
  const { zenodo, paperLinks, editionProject } = await loadJournalDeposit(journalRoot, project, at);
  // A review set here survives the legacy metadata update below.
  if (input.publish) {
    // Zenodo refuses to publish a draft that has a review, such as one an earlier run set.
    const review = (await api.getRdmDraft(dep.id)).parent?.review;
    if (review?.status === 'submitted') return err(2, msg.workflow.depositReviewSubmitted);
    if (review) await api.deleteReview(dep.id);
    if (zenodo.community) warn(msg.workflow.zenodoCommunitySkipped(zenodo.community));
  } else if (zenodo.community) {
    const refused = await requestCommunity(api, dep.id, zenodo.community);
    if (refused) return err(2, refused);
  }
  const md = buildMetadata({
    project,
    editionProject,
    paperId: project.id ? String(project.id) : undefined,
    githubUrl,
    siteUrl,
    zenodo,
    paperLinks,
    version,
    publicationDate: String(project.date ?? new Date().toISOString().slice(0, 10)),
    abstractParas: abstractParagraphs(repoRoot),
    extraDescParas: zenodoExtraParagraphs(repoRoot),
  });
  dep = await api.updateMetadata(dep.id, md);

  const bucket = dep.links?.bucket;
  if (!bucket) return err(4, msg.workflow.uploadNoBucket);

  // Predicted from the deposition id; matches what Zenodo assigns at publish.
  const predictedVersionDoi = `${zenodoDoiPrefix(sandbox)}${dep.id}`;
  const provenance: BundleProvenance = {
    repo,
    commit_sha: sha,
    tag,
    site_url: siteUrl,
    concept_doi: conceptDoi,
    version_doi: predictedVersionDoi,
    review_pr: await git.reviewPr(repoRoot, sha),
    journal_repo: journal?.repo ?? null,
    journal_commit: journal?.commit ?? null,
    built_at: input.builtAt !== undefined ? input.builtAt : new Date().toISOString(),
    platform: input.platform ?? 'linux-x86_64',
    typst_version:
      input.typstVersion !== undefined ? input.typstVersion : readTypstVersion(engineRoot),
  };
  const files = await buildBundle(
    bundleOut,
    pdf,
    repoRoot,
    engineRoot,
    provenance,
    git,
    journal,
    engineZip,
  );

  // The bundle is the whole deposit, also on a re-run or a new version that imported files [R28].
  for (const f of await api.listDraftFiles(dep.id)) {
    process.stderr.write(`[upload] remove ${f.filename}\n`);
    await api.deleteDraftFile(dep.id, f.id);
  }
  for (const p of files) {
    process.stderr.write(`[upload] upload ${basename(p)}\n`);
    await api.uploadFile(bucket, basename(p), readFileSync(p));
  }

  if (input.publish) {
    process.stderr.write(`[upload] publish ${dep.id}\n`);
    dep = await api.publish(dep.id);
  } else dep = await api.getDeposition(dep.id);
  // A draft has no DOI until it is published.
  const versionDoi = dep.metadata?.doi ?? dep.doi ?? predictedVersionDoi;
  return ok({
    version_doi: versionDoi,
    draft_url: webUrl(dep, sandbox),
    deposition_id: dep.id,
    bundle_dir: bundleOut,
    site_url: siteUrl,
    published: Boolean(input.publish),
    ...(input.publish ? { record_url: webUrl(dep, sandbox) } : {}),
  });
}

/** The deposit state of a concept DOI's newest version: no record, an unpublished draft, or
 *  published with `version` (`metadata.version`). */
export type DepositState =
  | { kind: 'none' }
  | { kind: 'draft' }
  | { kind: 'published'; version: string | null; recordUrl: string | null };

/** The {@link DepositState} of `conceptDoi`'s newest version. */
export async function readDepositState(api: ZenodoApi, conceptDoi: string): Promise<DepositState> {
  const latestId = await api.latestVersionDepId(conceptDoi);
  if (latestId === null) return { kind: 'none' };
  const dep = await api.getDeposition(latestId);
  if (!dep.submitted) return { kind: 'draft' };
  return {
    kind: 'published',
    version: typeof dep.metadata?.version === 'string' ? dep.metadata.version : null,
    recordUrl: webUrl(dep, api.sandbox),
  };
}

export interface StatusInput {
  mystPath: string;
  siteUrl?: string;
  api: ZenodoApi;
  journalRoot: string | null;
}

/**
 * `oak release status`: the deposit's state for the committed concept DOI, and the metadata an
 * upload would send. Writes nothing.
 */
export async function cmdStatus(input: StatusInput): Promise<Outcome> {
  const { mystPath, api, journalRoot } = input;
  const sandbox = api.sandbox;
  const doc = readDoc(mystPath);
  const project = projectOf(doc);
  const conceptDoi: string | undefined = project.doi;

  const out: Record<string, unknown> = {
    myst_path: mystPath,
    concept_doi: conceptDoi,
    github: project.github,
  };

  if (!conceptDoi) {
    out.state = msg.workflow.statusNoDoi;
    return { exitCode: 0, result: out };
  }
  if (isSandboxDoi(conceptDoi) !== sandbox) {
    out.warning = sandbox
      ? msg.workflow.statusDoiIsProduction(conceptDoi)
      : msg.workflow.statusDoiIsSandbox(conceptDoi);
  }

  const versions = await api.versionsOf(conceptDoi);
  if (versions.length === 0) {
    out.state = msg.workflow.statusNoRecord;
    return { exitCode: 0, result: out };
  }
  // A draft of the next version leaves the newest published one as the record readers see.
  const published = versions.find((d) => d.submitted);
  out.published_version = published?.metadata?.version ?? null;
  out.published_url = published ? webUrl(published, sandbox) : null;
  const dep = await api.getDeposition(versions[0]!.id);
  out.latest_deposition_id = dep.id;
  out.submitted = dep.submitted ?? false;
  out.draft_url = webUrl(dep, sandbox);
  out.latest_version = dep.metadata?.version;
  out.latest_doi = dep.metadata?.doi ?? dep.doi;

  const repoRoot = resolve(mystPath, '..');
  const preview = buildMetadata({
    project,
    paperId: project.id ? String(project.id) : undefined,
    githubUrl: project.github ?? '',
    siteUrl:
      input.siteUrl ??
      defaultSiteUrl(repoFromGithubUrl(project.github ?? ''), journalRoot, repoRoot),
    ...(await loadJournalDeposit(journalRoot, project)),
    abstractParas: abstractParagraphs(repoRoot),
    extraDescParas: zenodoExtraParagraphs(repoRoot),
  });
  out.metadata_preview_keys = Object.keys(preview).sort();
  out.creator_count = (preview.creators as unknown[]).length;
  out.description_preview = preview.description;
  return { exitCode: 0, result: out };
}
