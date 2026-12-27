import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual, parseEnv } from 'node:util';
import { CliError } from '../client.ts';
import { keepToUser } from '../private.ts';
import { readSecrets, SECRETS_FILE } from './secrets.ts';

/** What to write, by file name, and which of them hold a secret. */
export type Files = Record<string, { content: string; secret: boolean }>;

/**
 * Writes a server's files into `dir`, in their order. A file that holds a secret and is there
 * already is kept: new keys would lock the data away. When it holds another secret than `files`
 * gives, this throws a CliError instead, as the rest would not fit it. The other files are written
 * again. Each file goes through a temporary one, so none is ever half written.
 */
export function writeServer(dir: string, files: Files): { written: string[]; kept: string[] } {
  for (const name of Object.keys(files)) {
    if (!name || name === '..' || basename(name) !== name) {
      throw new Error(`Not a file name: ${JSON.stringify(name)}`);
    }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700); // one that was there before may be open to others
  keepToUser(dir, 'folder');
  removeLeftovers(dir, files);
  // All of them first, so that a run that stops here has changed no file.
  for (const [name, { content, secret }] of Object.entries(files)) {
    if (secret && existsSync(join(dir, name))) mustHold(join(dir, name), content);
  }
  const written: string[] = [];
  const kept: string[] = [];
  for (const [name, { content, secret }] of Object.entries(files)) {
    const target = join(dir, name);
    if (put(target, content, secret)) {
      written.push(name);
      continue;
    }
    mustHold(target, content); // another run may have made it since the look above
    chmodSync(target, 0o600);
    kept.push(name);
  }
  return { written, kept };
}

/** False when the file holds a secret and is there already, made by whoever: it stays as it is. */
function put(target: string, content: string, secret: boolean): boolean {
  if (secret && existsSync(target)) return false;
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    rmSync(temporary, { force: true });
    const file = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(file, content);
      fsyncSync(file); // a power cut must not leave a key's name on an empty file
    } finally {
      closeSync(file);
    }
    if (secret) {
      // A rename would replace the file of a run that came in between. A link fails instead.
      linkSync(temporary, target);
    } else {
      // Docker mounts these into containers that run as another user, which has to read them. On
      // this machine the folder's own mode keeps everyone else out.
      chmodSync(temporary, 0o644);
      renameSync(temporary, target);
    }
    return true;
  } catch (error) {
    if (secret && (error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * Throws when a file that is kept holds another secret than the one given. Without this a server
 * would get the new bucket with the old bucket's key, and its backups would stop. A key that was
 * not given is no difference: a person may have filled it in by hand. No message repeats a value.
 */
function mustHold(file: string, content: string): void {
  if (basename(file) === SECRETS_FILE) {
    if (isDeepStrictEqual(readSecrets(dirname(file)), JSON.parse(content))) return;
    throw new CliError(
      `${file} holds other secrets than this run made: another run was first. Nothing was written. Run it again, and throw away the recovery key this run showed, if it did: it opens nothing.`,
    );
  }
  const held = parseEnv(readFileSync(file, 'utf8'));
  for (const [name, value] of Object.entries(parseEnv(content))) {
    if (!value || held[name] === value) continue;
    throw new CliError(
      `${file} does not hold the ${name} this run was given, and a file with a secret is never written over. Change it in that file, or remove the file to have it made again.`,
    );
  }
}

/** A run that was killed leaves a temporary file, with secrets in it. One still at work keeps its own. */
function removeLeftovers(dir: string, files: Files): void {
  for (const entry of readdirSync(dir)) {
    const [, name = '', pid] = /^(.+)\.(\d+)\.tmp$/.exec(entry) ?? [];
    if (Object.hasOwn(files, name) && !runs(Number(pid))) rmSync(join(dir, entry), { force: true });
  }
}

/** Whether a process of this number runs. */
export function runs(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 only asks
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
