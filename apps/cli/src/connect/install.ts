// The copy of the CLI that the hooks and the MCP server run: npx's own may vanish from npm's cache.
// It is one folder with no version in its path, laid out as `npm install` lays out a project, so an
// update puts another version in its place and no command line changes.
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError } from '../client.ts';
import { ensureConfigDir, installDir } from '../config.ts';
import { withLockSync } from '../credentials.ts';
import { CLI } from '../fail-open.ts';

export const PACKAGE = '@useonebrain/cli';
/** A checkout runs its sources where they are: it holds no built package, and does not vanish. */
const FROM_SOURCE = import.meta.url.endsWith('.ts');
const STARTS_WITHIN_MS = 30_000;

const packageIn = (folder: string) => join(folder, 'node_modules', PACKAGE);
const entryIn = (folder: string) => join(packageIn(folder), 'dist/index.js');

type Manifest = { version?: string; dependencies?: Record<string, string> };
const manifestOf = (dir: string) =>
  JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Manifest;

/** The version in `folder`, or null when it holds none. */
export function versionIn(folder: string): string | null {
  try {
    return manifestOf(packageIn(folder)).version ?? null;
  } catch {
    return null;
  }
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;

/**
 * Whether version `a` comes after `b`. A pre-release comes before its release, and two of one release
 * go by their text. Anything that is no version, as a server may say, comes after nothing.
 */
export function isNewer(a: string, b: string): boolean {
  const [x, y] = [VERSION.exec(a), VERSION.exec(b)];
  if (!x || !y) return false;
  for (const i of [1, 2, 3]) {
    if (x[i] !== y[i]) return Number(x[i]) > Number(y[i]);
  }
  if (x[4] === y[4]) return false;
  return x[4] === undefined || (y[4] !== undefined && x[4] > y[4]);
}

/**
 * The Node the hooks run with, by a path that stays. The real one, as a version manager may give a
 * shell a folder of its own; under Homebrew the link it keeps, as the real one goes at each upgrade.
 */
export function lastingNode(node: string = process.execPath): string {
  const real = realpathSync(node);
  const brew = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(real);
  const link = brew && `${brew[1]}/opt/${brew[2]}/bin/node`;
  return link && existsSync(link) ? link : real;
}

/** Whether a path is in a folder that the system empties. */
export function isTemporary(path: string): boolean {
  const folders = [tmpdir(), '/tmp', '/var/tmp', '/var/folders'];
  // A Mac's real paths have /private in front.
  return folders.some((dir) => [dir, `/private${dir}`].some((one) => path.startsWith(one + sep)));
}

function starts(node: string, folder: string): boolean {
  const args = [entryIn(folder), '--help']; // loads every command
  const { status } = spawnSync(node, args, {
    stdio: 'ignore',
    timeout: STARTS_WITHIN_MS,
    windowsHide: true,
  });
  return status === 0;
}

/** Copies a package and all it needs to run from where Node finds them: npx has fetched them. */
function copyPackages(root: string, folder: string): void {
  const seen = new Set<string>();
  const copy = (name: string, from: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    // Real files: pnpm keeps links to a store of its own there.
    cpSync(from, join(folder, 'node_modules', name), { recursive: true, dereference: true });
    for (const needed of Object.keys(manifestOf(from).dependencies ?? {})) {
      const found = findPackage(needed, from);
      // One in the package's own node_modules came with it.
      if (!found.startsWith(from + sep)) copy(needed, found);
    }
  };
  copy(PACKAGE, root);
}

/** Where a package is, as Node finds it from `from`: in node_modules there, or in a folder above. */
function findPackage(name: string, from: string): string {
  for (let dir = from; ; dir = dirname(dir)) {
    const found = join(dir, 'node_modules', name);
    if (existsSync(join(found, 'package.json'))) return realpathSync(found);
    if (dirname(dir) === dir) throw new CliError(`${name} is missing beside the onebrain command.`);
  }
}

/** Where a new copy is made: beside the one in use, so that a rename puts it in its place. */
export function newFolder(home: string): string {
  const folder = `${installDir(home)}.${process.pid}.new`;
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  return folder;
}

/**
 * Puts a new copy in the place of the one in use, once it starts. A hook that starts in the instant
 * between the two renames finds none, and fails that once.
 */
export function putInPlace(home: string, node: string, fresh: string): void {
  if (!starts(node, fresh)) throw new CliError('The new copy of the onebrain command fails.');
  const folder = installDir(home);
  const old = `${folder}.${process.pid}.old`;
  const busy = () => new CliError('Another onebrain is being installed. Try again in a moment.');
  withLockSync(join(ensureConfigDir(home), 'cli.lock'), busy, () => {
    if (existsSync(folder)) renameSync(folder, old);
    try {
      renameSync(fresh, folder);
    } catch (error) {
      if (existsSync(old)) renameSync(old, folder);
      throw error;
    }
  });
  rmSync(old, { recursive: true, force: true });
}

/**
 * Copies this CLI to its lasting place and answers what a hook runs. A copy that is there, starts and
 * is not older stays: it may have updated itself since.
 */
export function installCli(home: string): { node: string; cli: string } {
  const node = lastingNode();
  if (FROM_SOURCE) return { node, cli: CLI };
  const folder = installDir(home);
  const root = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
  const have = versionIn(folder);
  if (have === null || isNewer(manifestOf(root).version ?? '', have) || !starts(node, folder)) {
    const fresh = newFolder(home);
    try {
      copyPackages(root, fresh);
      putInPlace(home, node, fresh);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  }
  return { node, cli: entryIn(folder) };
}
