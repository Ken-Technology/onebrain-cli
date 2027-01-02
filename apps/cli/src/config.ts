import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  type Stats,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { type KeepOptions, keepToUser } from './private.ts';

export type Config = {
  url?: string;
  workspace?: string;
  /** The id of who signed in with onebrain login: tells one person's captures from another's. */
  person?: string | undefined;
};

export function configDir(home: string): string {
  return join(home, '.config', 'onebrain');
}

/** The folders of this machine that are only for their person (capture/private.ts). */
export const marksFile = (home: string): string => join(configDir(home), 'private.json');

/** What a connected machine still does by itself (connect/update.ts), in configDir. */
export const UPKEEP = 'upkeep.json';

/** Where onebrain connect installs its copy of the CLI, which every hook it writes starts. */
export function installDir(home: string): string {
  return join(home, '.local', 'share', 'onebrain', 'cli');
}

/**
 * os.homedir()'s own rule, as the One Brain app (paths::home()): a HOME that Git Bash or SSH sets on
 * Windows is not it.
 */
export function homeOf(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): string {
  return (platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir();
}

/**
 * Makes `<home>/.config/onebrain` when it is missing: mode 700, and on Windows kept to the user
 * (private.ts), so what is made in it later is too. Answers the folder.
 */
export function ensureConfigDir(home: string, keep: KeepOptions = {}): string {
  const dir = configDir(home);
  const made = mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined;
  if (made) keepToUser(dir, 'folder', keep);
  return dir;
}

/**
 * The most bytes a file read here may have: a megabyte, where the real ones (a sign-in, a scope, a list
 * of folders) have a few hundred bytes to a few thousand.
 */
export const MAX_TEXT = 1024 * 1024;

/** A file over the limit: refused by its size, before a byte of it is read. */
export class TooLarge extends Error {
  constructor(most: number) {
    super(`larger than ${most} bytes`);
  }
}

/**
 * A regular file's text, never waiting on a pipe or device; over `most` bytes it throws unread
 * (TooLarge), as a hook reads repository files with no timer. Checks the opened file.
 */
export function readText(
  path: string,
  check: (file: Stats) => void = () => {},
  most = MAX_TEXT,
): string {
  // Windows has no O_NONBLOCK, and no named pipe among its files.
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const file = fstatSync(fd);
    if (!file.isFile()) {
      // Node 22 asks what the last stat said when it looks up the next import, and leaves the links in
      // its path unread after a pipe: what masks a prompt's secrets did not load then.
      statSync('/');
      throw new Error('not a regular file');
    }
    check(file);
    if (file.size > most) throw new TooLarge(most);
    // One byte more than the limit, so more than it is seen. Its pages are taken only as far as filled.
    const buffer = Buffer.allocUnsafe(most + 1);
    let held = 0;
    while (held < buffer.length) {
      const read = readSync(fd, buffer, held, buffer.length - held, null);
      if (read === 0) break;
      held += read;
    }
    if (held > most) throw new TooLarge(most);
    return buffer.toString('utf8', 0, held);
  } finally {
    closeSync(fd);
  }
}

/**
 * Why a file or folder of ours is not trusted: another user could name their own server there and
 * get every prompt. Whoever may change the home folder may change ours too (network drives). Not
 * checked for root (containers) or on Windows, which has no owner or mode.
 * A group may write only when it is the user's own primary group on Linux (umask 002), not macOS
 * `staff`. `of`: `path` is the folder `of` is in; its owner could swap our folder (DEV-33138).
 * Links are judged by what they lead to.
 */
function whyNotOurs(
  path: string,
  { uid, gid, mode }: Stats,
  home: string,
  of: string | null = null,
): string | null {
  const me = process.getuid?.();
  if (!me) return null;
  const own = statSync(home);
  if (![me, 0, own.uid].includes(uid)) {
    return of
      ? `One Brain does not use ${of}, because the folder it is in, ${path}, belongs to another user of this computer: make ${path} yours again.`
      : `One Brain does not use ${path}, because it belongs to another user of this computer: make it yours again, or delete it and run onebrain connect.`;
  }
  const ownGroup = process.platform === 'linux' && gid === process.getgid?.();
  if ((mode & ~own.mode & (ownGroup ? 0o002 : 0o022)) === 0) return null;
  return of
    ? `One Brain does not use ${of}, because other users of this computer may change the folder it is in, ${path}: run chmod go-w '${path}'.`
    : `One Brain does not use ${path}, because other users of this computer may change it: run chmod go-w '${path}'.`;
}

/**
 * What is wrong with the folder ours is in, `<home>/.config`, by the same rule, or null. One that is
 * not there is nobody's: ours is then not there either.
 */
function whyNotIn(dir: string, home: string): string | null {
  const parent = dirname(dir);
  const folder = statSync(parent, { throwIfNoEntry: false });
  return folder ? whyNotOurs(parent, folder, home, dir) : null;
}

/** The files here that say which server is asked, and as whom. */
const SIGN_IN = ['device.json', 'config.json', 'credentials.json', 'agents.json'] as const;

/**
 * The text of one of them. Throws when it, the folder, or the folder that one is in, is not ours
 * (whyNotOurs).
 */
export function readOurs(home: string, name: (typeof SIGN_IN)[number]): string {
  const dir = configDir(home);
  const check = (path: string, file: Stats) => {
    const why = whyNotOurs(path, file, home);
    if (why) throw new Error(why);
  };
  const outside = whyNotIn(dir, home);
  if (outside) throw new Error(outside);
  check(dir, statSync(dir));
  const path = join(dir, name);
  return readText(path, (file) => check(path, file));
}

/** What is wrong with whose they are, in one sentence for a person, or null. */
export function notOurs(home: string): string | null {
  const dir = configDir(home);
  try {
    // Only where ours is there: a `.config` with no One Brain in it is not this command's to judge.
    const outside = statSync(dir, { throwIfNoEntry: false }) ? whyNotIn(dir, home) : null;
    if (outside) return outside;
  } catch {} // it cannot be asked
  for (const path of [dir, ...SIGN_IN.map((name) => join(dir, name))]) {
    try {
      const why = whyNotOurs(path, statSync(path), home);
      if (why) return why;
    } catch {} // it is not there
  }
  return null;
}

const configOf = (read: () => string): Config => {
  try {
    return JSON.parse(read()) as Config;
  } catch {
    return {};
  }
};

export const readConfig = (home: string): Config => configOf(() => readOurs(home, 'config.json'));

/** Merges `patch` into `<home>/.config/onebrain/config.json` (mode 600, folder mode 700). */
export function writeConfig(home: string, patch: Partial<Config>): void {
  const file = join(ensureConfigDir(home), 'config.json');
  const next = { ...configOf(() => readText(file)), ...patch }; // whoever may change it: none is lost
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}
