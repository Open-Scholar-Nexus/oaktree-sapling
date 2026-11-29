/**
 * The flags each command takes ({@link OPTIONS}), and two readers, both on node's `parseArgs`:
 *
 * - {@link parse}: how a command reads its flags. Its result has a field for each flag the
 *   command's entry lists, so reading another fails to compile, and passing another is refused.
 * - {@link peek}: what `main` reads before any command parses, to pick the oak version that runs
 *   it and the `release` subcommand. It refuses nothing, since the pinned oak may take other
 *   flags, and the command's own {@link parse} refuses what it does not take.
 */
import { parseArgs } from 'node:util';
import * as msg from './messages.js';
import { UserError } from './messages.js';

const S = { type: 'string' } as const;
const B = { type: 'boolean' } as const;

/** Flags every command takes. */
const GLOBAL = { json: B, verbose: B, help: B } as const;

const journal = { journal: S, 'no-journal': B } as const;
const engine = { 'engine-repo': S, 'engine-version': S, owner: S } as const;
const secrets = {
  'zenodo-token': S,
  'zenodo-token-sandbox': S,
  'cf-token': S,
  'cf-account': S,
} as const;
const zenodoQuery = {
  repo: S,
  sandbox: B,
  'site-url': S,
  ...journal,
  token: S,
  paper: S,
  myst: S,
} as const;

export const OPTIONS = {
  'bootstrap journal': {
    repo: S,
    name: S,
    edition: S,
    ...engine,
    'no-require-checks': B,
    'no-site': B,
    'co-located': B,
    yes: B,
    ...secrets,
  },
  'bootstrap paper': {
    repo: S,
    journal: S,
    edition: S,
    from: S,
    'source-ref': S,
    ...engine,
    private: B,
    'no-require-checks': B,
    yes: B,
    ...secrets,
  },
  upgrade: { repo: S, paper: S, to: S, 'files-only': B, yes: B },
  validate: {
    paper: S,
    ...journal,
    'typst-template': S,
    strict: B,
    report: S,
    repo: S,
    'base-url': S,
    'no-site-template': B,
  },
  build: {
    paper: S,
    ...journal,
    'base-url': S,
    'no-site-template': B,
    'exports-only': B,
    'no-exports': B,
    'typst-template': S,
    port: S,
    'server-port': S,
    'keep-host': B,
  },
  start: {
    paper: S,
    ...journal,
    'typst-template': S,
    port: S,
    'server-port': S,
    template: S,
    headless: B,
    'keep-host': B,
    'base-url': S,
    'no-site-template': B,
  },
  release: {
    repo: S,
    sandbox: B,
    yes: B,
    'publish-without-review': B,
    ...journal,
    'site-url': S,
    token: S,
    tag: S,
    'use-local-build': B,
  },
  'release status': zenodoQuery,
  'release reserve-doi': zenodoQuery,
  'release deposit': {
    tag: S,
    paper: S,
    myst: S,
    'use-local-build': B,
    'publish-without-review': B,
    token: S,
    'site-url': S,
    'bundle-out': S,
    ...journal,
    repo: S,
  },
  clean: { cache: B, yes: B },
  'post-checks': { report: S, repo: S, sha: S, base: S, 'verified-head': S, paper: S },
  'deploy-preview': { 'verified-head': S, ...journal, repo: S, paper: S },
  'conformance reset': { repo: S },
  'conformance run': { repo: S, tag: S, 'fork-repo': S, 'run-id': S, record: S },
  assemble: { builds: S, 'base-url': S },
  'add-paper': { repo: S, id: S, edition: S, yes: B },
  papers: { for: S, tag: S, id: S, 'id-env': B },
} as const;

export type Command = keyof typeof OPTIONS;

type Options = Record<string, { readonly type: 'string' | 'boolean' }>;
type Values<O> = {
  readonly [K in keyof O]?: O[K] extends { type: 'string' } ? string : boolean;
};
/** The flags of `oak <command>`, as {@link parse} returns them. */
export type Args<C extends Command> = Values<(typeof OPTIONS)[C] & typeof GLOBAL>;

/**
 * Reads `argv` as `oak <command>` takes it, with up to `words` arguments that are not flags.
 * Refuses a flag the command does not take, a value on a flag that takes none, and extra words.
 * Refuses a flag with no value, or a value starting with a dash, as in `--repo --report`:
 * callers read `a.repo ?? process.env.X`, so a missing value must not fall through to the
 * environment. An empty value is kept: `--base-url ""` serves at the root.
 */
export function parse<C extends Command>(
  command: C,
  argv: readonly string[],
  words = 0,
): { values: Args<C>; positionals: string[] } {
  const options: Options = { ...OPTIONS[command], ...GLOBAL };
  // Lenient, so oak makes every refusal from the tokens, in its own words.
  const { values, positionals, tokens } = parseArgs({
    args: [...argv],
    options,
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const t of tokens) {
    if (t.kind !== 'option') continue;
    const type = options[t.name]?.type;
    if (type === undefined) throw new UserError(unknownFlag(command, options, t.name, t.rawName));
    if (type === 'boolean' && t.value !== undefined) {
      throw new UserError(msg.flagTakesNoValue(t.name));
    }
    if (type === 'string' && (t.value === undefined || t.value.startsWith('-'))) {
      throw new UserError(msg.flagNeedsValue(t.name));
    }
  }
  if (positionals.length > words) {
    throw new UserError(msg.unknownArg(command, positionals[words]!, null));
  }
  return { values: values as Args<C>, positionals };
}

/**
 * Reads `argv` before a command parses it: the flags with a value, as `--name value` or
 * `--name=value`, and the first word that is no flag and no flag's value, such as `release`'s
 * subcommand or version, with its index in `argv`.
 */
export function peek(argv: readonly string[]): {
  flags: Readonly<Record<string, string>>;
  firstWord: { value: string; index: number } | null;
} {
  const options: Options = {};
  for (const command of Object.values(OPTIONS) as Options[]) {
    for (const [name, o] of Object.entries(command)) if (o.type === 'string') options[name] = o;
  }
  const { values, tokens } = parseArgs({
    args: [...argv],
    options,
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const flags: Record<string, string> = {};
  for (const [name, v] of Object.entries(values)) if (typeof v === 'string') flags[name] = v;
  const first = tokens.find((t) => t.kind === 'positional');
  return { flags, firstWord: first ? { value: first.value, index: first.index } : null };
}

/** The refusal of a flag `command` does not take, with the closest one it does. */
function unknownFlag(command: Command, options: Options, name: string, raw: string): string {
  const runsNotebooks = command === 'build' || command === 'start' || command === 'validate';
  if (runsNotebooks && (name === 'execute' || name === 'execute-parallel')) {
    return msg.noExecute(command);
  }
  const near = nearest(name, Object.keys(options));
  return msg.unknownArg(command, raw, near && `--${near}`);
}

/** Levenshtein distance: only ever run over two short words. */
function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

/** The closest of `candidates` to a typo, or null when nothing is close enough to suggest. */
export function nearest(word: string, candidates: readonly string[]): string | null {
  let best: string | null = null;
  let bestD = Infinity;
  for (const v of candidates) {
    const d = editDistance(word.toLowerCase(), v);
    if (d < bestD) {
      bestD = d;
      best = v;
    }
  }
  return bestD <= 3 ? best : null;
}
