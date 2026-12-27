import { readdirSync } from 'node:fs';
import { splitGlobalFlags } from './args.ts';
import { ApiError, CliError, type Command, getClient, type Io } from './client.ts';
import { notOurs } from './config.ts';
import { isWaitedFor } from './hook.ts';
import { retiredLine } from './retired.ts';

// .ts where Node runs the sources, .js in the npm package's build.
const EXT = import.meta.url.endsWith('.ts') ? '.ts' : '.js';

const COMMANDS = new URL('./commands/', import.meta.url);

/** The top-level files of `dir` with this file's extension. Folders are skipped. */
const commandFiles = (dir: URL): string[] =>
  readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(EXT))
    .map((entry) => entry.name)
    .sort();

async function importCommand(file: string, dir: URL): Promise<Command> {
  const module = (await import(new URL(file, dir).href)) as { default?: Partial<Command> };
  const command = module.default;
  if (!command || typeof command.name !== 'string' || typeof command.run !== 'function') {
    throw new Error(`${file} does not export a command`);
  }
  return command as Command;
}

/** Every command in `dir`, for help. */
export async function loadCommands(dir: URL = COMMANDS): Promise<Command[]> {
  const commands: Command[] = [];
  for (const file of commandFiles(dir)) commands.push(await importCommand(file, dir));
  return commands;
}

/**
 * The one command with this name, importing only its file; null when no file has that name. A hook
 * starts the CLI at every prompt, and importing the other commands was a quarter of its work. Every
 * file is named after its command (index.test.ts), and the name is looked for in the folder's list,
 * so a path is never imported.
 */
export async function loadCommand(name: string, dir: URL = COMMANDS): Promise<Command | null> {
  const file = `${name}${EXT}`;
  return commandFiles(dir).includes(file) ? importCommand(file, dir) : null;
}

function usage(all: Command[]): string {
  const commands = all.filter((command) => !command.hidden);
  const width = Math.max(0, ...commands.map((c) => c.name.length));
  const lines = commands.map((c) => `  ${c.name.padEnd(width)}  ${c.describe.split('\n')[0]}`);
  return `Usage: onebrain <command> [args]\n\nCommands:\n${lines.join('\n')}\n\nGlobal flag: --workspace <slug>\n`;
}

export async function main(argv: string[], io: Io, commands: Command[]): Promise<number> {
  const { args } = splitGlobalFlags(argv);
  const [name, ...rest] = args;
  if (!name || name === 'help' || name === '--help' || name === '-h') {
    io.stdout(usage(commands));
    return 0;
  }
  const retired = retiredLine(name);
  if (retired) {
    io.stderr(`${retired}\n`);
    return 2;
  }
  const command = commands.find((c) => c.name === name);
  if (!command) {
    io.stderr(`error: unknown command ${name}\n`);
    return 2;
  }
  if (rest.includes('--help') || rest.includes('-h')) {
    io.stdout(`${command.describe}\n`);
    return 0;
  }
  try {
    return await command.run(rest, io);
  } catch (error) {
    if (error instanceof ApiError) {
      io.stderr(`error: ${error.code}: ${error.message}\n`);
      return 1;
    }
    if (error instanceof CliError) {
      io.stderr(`error: ${error.message}\n`);
      return error.exitCode;
    }
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS')) {
      io.stderr(`error: ${(error as Error).message}\n`);
      return 2;
    }
    // Node's fetch throws TypeError "fetch failed" when it cannot reach the server; any other
    // TypeError is a fault of ours, as capture's trace line says.
    if (error instanceof TypeError && error.message === 'fetch failed') {
      const cause = (error as { cause?: { code?: string; message?: string } }).cause;
      io.stderr(
        `error: cannot reach the One Brain API (${cause?.code ?? cause?.message ?? error.message})\n`,
      );
      return 1;
    }
    // A URL that does not parse, from fetch or URL. The API's own (ONEBRAIN_URL, or the one onebrain
    // login saved) and OIDC_ISSUER are checked before any request (apiUrl, signInSettings), so this
    // is another, such as the issuer the API publishes.
    const invalid = [error, (error as { cause?: unknown } | null)?.cause].find(
      (one) => one instanceof TypeError && (one as { code?: unknown }).code === 'ERR_INVALID_URL',
    ) as { input?: unknown } | undefined;
    if (error instanceof TypeError && invalid) {
      io.stderr(`error: not a valid URL (${String(invalid.input)})\n`);
      return 1;
    }
    throw error;
  }
}

/** Whether a hook runs this, or one started it: then nobody reads what it says. */
const isOfHook = (argv: string[]): boolean =>
  isWaitedFor(argv) || ['init hook', 'capture --sync'].includes(argv.slice(0, 2).join(' '));

/** The command `argv` names, run to its exit code, with the client signed in as getClient says. */
export async function runCommand(argv: string[], io: Omit<Io, 'client'>): Promise<number> {
  const wrong = isOfHook(argv) ? null : notOurs(io.home);
  if (wrong) io.stderr(`${wrong}\n`);
  const command = argv[0] ? await loadCommand(argv[0]) : null;
  const client: Io['client'] = (options) =>
    getClient({ ...options, workspace: io.workspace ?? null });
  return main(argv, { ...io, client }, command ? [command] : await loadCommands());
}
