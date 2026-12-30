import { existsSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { hasMessageHooks } from './files.ts';
import type { ClientName, Env } from './index.ts';

export type HarnessFolder = {
  client: ClientName;
  dir: string;
  /** What to pass the client's adapter as its environment, so it writes into this folder. */
  env: Env;
  /** False when another folder in the list shares this one's hooks file. */
  ownsHooks: boolean;
};

type Harness = {
  client: ClientName;
  /** The default folder, in the home folder. */
  folder: string;
  /** The file in a config folder where the client's adapter puts the hooks. */
  hooks: string;
  /** And the one where it puts the MCP server. */
  server: string;
  /** Where a person keeps more than one config folder. Cursor and Gemini CLI have only the default. */
  more?: {
    /** The variable that names the folder in use. */
    variable: string;
    prefixes: string[];
    /** A folder with one of these is a config folder. A name ending in `/` must be a folder. */
    markers: string[];
  };
};

const HARNESSES: Harness[] = [
  {
    client: 'claude-code',
    folder: '.claude',
    hooks: 'settings.json',
    server: '.claude.json',
    more: {
      variable: 'CLAUDE_CONFIG_DIR',
      prefixes: ['.claude-', '.claude.'],
      markers: ['settings.json', '.claude.json', 'projects/'],
    },
  },
  {
    client: 'codex',
    folder: '.codex',
    hooks: 'hooks.json',
    server: 'config.toml',
    more: {
      variable: 'CODEX_HOME',
      prefixes: ['.codex-'],
      markers: ['config.toml', 'auth.json', 'sessions/'],
    },
  },
  { client: 'cursor', folder: '.cursor', hooks: 'hooks.json', server: 'mcp.json' },
  { client: 'gemini', folder: '.gemini', hooks: 'settings.json', server: 'settings.json' },
];

const BACKUP = /(\.bak|-backup|\.old)$/;

/** What a folder holds, or null when it is not there, not a folder, or closed to us. */
function entries(dir: string): string[] | null {
  try {
    return readdirSync(dir);
  } catch {
    return null;
  }
}

/**
 * The file or folder a path leads to. For one that is not there yet, the place a write would make
 * it: two folders whose settings.json link to the same missing file still share it. `hops` ends a
 * circle of links.
 */
function target(path: string, hops = 10): string {
  try {
    return realpathSync(path);
  } catch {}
  const parent = dirname(path);
  if (parent === path || hops === 0) return path;
  const place = join(target(parent, hops - 1), basename(path));
  try {
    return target(resolve(dirname(place), readlinkSync(place)), hops - 1);
  } catch {
    return place;
  }
}

/** By code unit, not by the machine's language, so the order is the same everywhere. */
const byName = (a: string, b: string) => {
  const [x, y] = basename(a) === basename(b) ? [a, b] : [basename(a), basename(b)];
  return x < y ? -1 : x > y ? 1 : 0;
};

/** The client's folders, the default one first, each with the environment its adapter needs. */
function foldersOf(
  home: string,
  names: string[],
  env: Env,
  { folder, more }: Harness,
): { dir: string; env: Env }[] {
  const main = join(home, folder);
  // No variable for the default folder: without one, Claude Code reads ~/.claude.json.
  if (!more) return [{ dir: main, env: {} }];
  const { variable, prefixes, markers } = more;
  const withVariable = (dir: string) => ({ dir, env: { [variable]: dir } });
  const found = names
    .filter((name) => prefixes.some((prefix) => name.startsWith(prefix)) && !BACKUP.test(name))
    .map((name) => join(home, name))
    .filter((dir) => markers.some((marker) => existsSync(join(dir, marker))));
  // The folder the variable names is in use, so it needs no marker: a new one is still empty.
  const named = env[variable];
  const real = named ? target(resolve(named)) : null;
  const unlisted = named && !found.some((dir) => target(dir) === real);
  // With CLAUDE_CONFIG_DIR set, even to ~/.claude, Claude Code reads ~/.claude/.claude.json instead.
  const mainNamed = unlisted && target(main) === real;
  if (unlisted && !mainNamed) found.push(resolve(named));
  return [
    mainNamed ? withVariable(main) : { dir: main, env: {} },
    ...found.sort(byName).map(withVariable),
  ];
}

/**
 * Every config folder of every client on this machine: the default one first, then by name. Only
 * reads. The MCP server goes into each folder, the hooks only where `ownsHooks` is true.
 */
export function findFolders(home: string, env: Env): HarnessFolder[] {
  const names = entries(home) ?? [];
  // One set for all clients: with two clients' hooks in one file, each session is captured twice.
  const hooksFiles = new Set<string>();
  return HARNESSES.flatMap((harness) =>
    foldersOf(home, names, env, harness)
      .filter(({ dir }) => entries(dir) !== null)
      .map((folder) => {
        const hooks = target(join(folder.dir, harness.hooks));
        const ownsHooks = !hooksFiles.has(hooks);
        hooksFiles.add(hooks);
        return { client: harness.client, ...folder, ownsHooks };
      }),
  );
}

/** The settings files a client's adapter writes for a folder: Gemini CLI has one for both. */
export function filesOf(
  home: string,
  { client, dir, env }: HarnessFolder,
): { hooks: string; server: string } {
  const { hooks, server } = HARNESSES.find((one) => one.client === client) as Harness;
  // Without the variable Claude Code keeps this one beside its default folder, not in it.
  const at = client === 'claude-code' ? env.CLAUDE_CONFIG_DIR || home : dir;
  return { hooks: join(dir, hooks), server: join(at, server) };
}

/**
 * Whether the client that started us has the hooks that show messages. Only Claude Code says which of
 * its folders it uses. Of another client any will do: without hooks it names no session of its own.
 */
export function showsMessages(client: ClientName, home: string, env: Env): boolean {
  const own =
    client === 'claude-code' ? target(env.CLAUDE_CONFIG_DIR || join(home, '.claude')) : null;
  return findFolders(home, env).some(
    (folder) =>
      folder.client === client &&
      (own === null || target(folder.dir) === own) &&
      hasMessageHooks(filesOf(home, folder).hooks, client),
  );
}
