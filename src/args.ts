/**
 * The flags each command takes, read with commander. A command reads its flags from
 * {@link parse}, whose result has a field for each flag its {@link COMMANDS} entry declares, so
 * reading a flag the entry does not declare fails to compile, and passing one is refused.
 */
import {
  Command,
  CommanderError,
  InvalidArgumentError,
  type OptionValues,
} from '@commander-js/extra-typings';
import * as msg from './messages.js';
import { UserError } from './messages.js';

/** A flag's value, refused when it starts with a dash: `--repo --yes` has no value. */
function value(v: string): string {
  if (v.startsWith('-')) throw new InvalidArgumentError('');
  return v;
}

/** A command that reports its errors by throwing, and prints nothing. */
function base(name: string) {
  return new Command(name)
    .helpOption(false)
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {}, outputError: () => {} })
    .option('--json')
    .option('--verbose');
}

const withInstance = <A extends unknown[], O extends OptionValues>(c: Command<A, O>) =>
  c.option('--instance <path>').option('--no-instance');
const withEngine = <A extends unknown[], O extends OptionValues>(c: Command<A, O>) =>
  c.option('--engine-repo <repo>').option('--engine-version <version>').option('--owner <owner>');
const withSecrets = <A extends unknown[], O extends OptionValues>(c: Command<A, O>) =>
  c
    .option('--zenodo-token <token>')
    .option('--zenodo-token-sandbox <token>')
    .option('--cf-token <token>')
    .option('--cf-account <id>');
const zenodoQuery = (name: string) =>
  withInstance(base(name))
    .option('--repo <repo>')
    .option('--sandbox')
    .option('--site-url <url>')
    .option('--token <token>')
    .option('--paper <path>')
    .option('--myst <path>');

export const COMMANDS = {
  'bootstrap journal': () =>
    withSecrets(withEngine(base('bootstrap journal')))
      .option('--repo <repo>')
      .option('--name <name>')
      .option('--edition <edition>')
      .option('--no-require-checks')
      .option('--no-site')
      .option('--co-located')
      .option('--yes'),
  'bootstrap paper': () =>
    withSecrets(withEngine(base('bootstrap paper')))
      .option('--repo <repo>')
      .option('--instance <repo>')
      .option('--edition <edition>')
      .option('--from <path>')
      .option('--source-ref <ref>')
      .option('--private')
      .option('--no-require-checks')
      .option('--yes'),
  upgrade: () =>
    base('upgrade')
      .option('--repo <repo>')
      .option('--paper <path>')
      .option('--to <version>')
      .option('--files-only')
      .option('--yes'),
  validate: () =>
    withInstance(base('validate'))
      .option('--paper <path>')
      .option('--typst-template <path>')
      .option('--strict')
      .option('--report <path>')
      .option('--repo <repo>')
      .option('--base-url <url>')
      .option('--no-site-template'),
  build: () =>
    withInstance(base('build'))
      .option('--paper <path>')
      .option('--base-url <url>')
      .option('--no-site-template')
      .option('--exports-only')
      .option('--no-exports')
      .option('--typst-template <path>')
      .option('--port <port>')
      .option('--server-port <port>')
      .option('--keep-host'),
  start: () =>
    withInstance(base('start'))
      .option('--paper <path>')
      .option('--typst-template <path>')
      .option('--port <port>')
      .option('--server-port <port>')
      .option('--template <name>')
      .option('--headless')
      .option('--keep-host')
      .option('--base-url <url>')
      .option('--no-site-template'),
  release: () =>
    withInstance(base('release'))
      .argument('[tag]')
      .option('--repo <repo>')
      .option('--sandbox')
      .option('--yes')
      .option('--publish-without-review')
      .option('--site-url <url>')
      .option('--token <token>')
      .option('--tag <tag>')
      .option('--use-local-build'),
  'release status': () => zenodoQuery('release status'),
  'release reserve-doi': () => zenodoQuery('release reserve-doi'),
  'release deposit': () =>
    withInstance(base('release deposit'))
      .option('--tag <tag>')
      .option('--paper <path>')
      .option('--myst <path>')
      .option('--use-local-build')
      .option('--publish-without-review')
      .option('--token <token>')
      .option('--site-url <url>')
      .option('--bundle-out <path>')
      .option('--repo <repo>'),
  clean: () => base('clean').option('--cache').option('--yes'),
  'post-checks': () =>
    base('post-checks')
      .option('--report <path>')
      .option('--repo <repo>')
      .option('--sha <sha>')
      .option('--base <sha>')
      .option('--verified-head <sha>')
      .option('--paper <path>'),
  'deploy-preview': () =>
    withInstance(base('deploy-preview'))
      .argument('[site]')
      .option('--verified-head <sha>')
      .option('--repo <repo>')
      .option('--paper <path>'),
  'conformance reset': () => base('conformance reset').option('--repo <repo>'),
  'conformance run': () =>
    base('conformance run')
      .option('--repo <repo>')
      .option('--tag <tag>')
      .option('--fork-repo <repo>')
      .option('--run-id <id>')
      .option('--record <path>'),
};

export type CommandName = keyof typeof COMMANDS;
type Parsed<C extends CommandName> = ReturnType<(typeof COMMANDS)[C]>;
/** The flags of `oak <command>`, as {@link parse} returns them. */
export type Args<C extends CommandName> = ReturnType<Parsed<C>['opts']>;

/**
 * Reads `argv` as `oak <command>` takes it. Refuses a flag the command does not take, a flag
 * with no value (last, or followed by anything starting with a dash: callers read
 * `a.repo ?? process.env.X`, so a missing value must not fall through to the environment), and
 * extra words. An empty value is kept: `--base-url ""` serves at the root.
 */
export function parse<C extends CommandName>(
  command: C,
  argv: readonly string[],
): { values: Args<C>; positionals: Parsed<C>['processedArgs'] } {
  const cmd = COMMANDS[command]() as Parsed<C>;
  for (const o of cmd.options) if (o.required) o.argParser(value);
  try {
    cmd.parse([...argv], { from: 'user' });
  } catch (e) {
    if (e instanceof CommanderError) throw refusal(command, cmd, e);
    throw e;
  }
  return { values: cmd.opts() as Args<C>, positionals: cmd.processedArgs };
}

/** Commander's error as oak words it, or commander's own message when oak has no wording. */
function refusal(
  command: CommandName,
  cmd: Command<unknown[], OptionValues>,
  e: CommanderError,
): UserError {
  if (e.code === 'commander.excessArguments') {
    return new UserError(msg.unknownArg(command, cmd.args[cmd.registeredArguments.length]!, null));
  }
  const own = new UserError(e.message.replace(/^error: /, ''));
  // The flag is the first quoted word of commander's message: `unknown option '--sanbox'`.
  const arg = /'(-[^' ]*)/.exec(e.message)?.[1];
  if (!arg) return own;
  const name = arg.replace(/^-+/, '').replace(/=.*/, '');
  if (e.code === 'commander.optionMissingArgument' || e.code === 'commander.invalidArgument') {
    return new UserError(msg.flagNeedsValue(name));
  }
  if (e.code !== 'commander.unknownOption') return own;
  if (cmd.options.some((o) => o.long === `--${name}`)) {
    return new UserError(msg.flagTakesNoValue(name));
  }
  const runsNotebooks = command === 'build' || command === 'start' || command === 'validate';
  if (runsNotebooks && (name === 'execute' || name === 'execute-parallel')) {
    return new UserError(msg.noExecute(command));
  }
  const near = /Did you mean (?:one of )?(--[\w-]+)/.exec(e.message)?.[1] ?? null;
  return new UserError(msg.unknownArg(command, arg, near));
}

/** Flags that take a value, in any command, so {@link peek} can step over their values. */
const VALUE_FLAGS: ReadonlySet<string> = new Set(
  Object.values(COMMANDS).flatMap((make) =>
    make()
      .options.filter((o) => o.required)
      .map((o) => o.long!),
  ),
);

/**
 * Reads `argv` before a command parses it ({@link parse}), to pick the oak version or the
 * subcommand that runs it: the flags with a value, as `--name value` or `--name=value`, and the
 * first word that is no flag and no flag's value, with its index. Refuses nothing: the command's
 * own {@link parse} does.
 */
export function peek(argv: readonly string[]): {
  flags: Readonly<Record<string, string>>;
  word: { word: string; at: number } | null;
} {
  const flags: Record<string, string> = {};
  let word: { word: string; at: number } | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0) flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    else if (VALUE_FLAGS.has(arg) && i + 1 < argv.length) flags[arg.slice(2)] = argv[++i]!;
    else if (!arg.startsWith('-')) word ??= { word: arg, at: i };
  }
  return { flags, word };
}
