import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SECRETS_FILE } from './secrets.ts';
import { type Saved, SETTINGS_FILE } from './settings.ts';
import { SERVER_FILES } from './templates.ts';
import { type Files, writeServer } from './write.ts';

// What an update goes back to when it fails: the files of the version that ran before it. They are
// kept on disk until the update's migration passed. An update that is cut off (Ctrl-C, a power cut)
// leaves the files of a version that never ran, and the next run must not take those for good ones.

const KEPT_FILE = 'before-update.json';
/** Every file a run may change. A person's own files in the folder are not ours to touch. */
const NAMES = [...SERVER_FILES.filter((name) => name !== SECRETS_FILE), SETTINGS_FILE];

/**
 * The files as they are now, or as an update that was cut off found them. It holds secrets: 0600.
 * Only for a run that holds the lock: another one's update is not cut off.
 */
export function keepFiles(dir: string): Files {
  const path = join(dir, KEPT_FILE);
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')) as Files;
  const files = filesNow(dir);
  const temporary = `${path}.${process.pid}.tmp`;
  rmSync(temporary, { force: true });
  writeFileSync(temporary, JSON.stringify(files), { mode: 0o600, flag: 'wx' });
  renameSync(temporary, path);
  return files;
}

const filesNow = (dir: string): Files =>
  Object.fromEntries(
    NAMES.filter((name) => existsSync(join(dir, name))).map((name) => {
      const file = join(dir, name);
      const secret = (statSync(file).mode & 0o077) === 0;
      return [name, { content: readFileSync(file, 'utf8'), secret }];
    }),
  );

/** The settings that ran before an update that was cut off, or null when none was. */
export function keptSettings(dir: string): Saved | null {
  const path = join(dir, KEPT_FILE);
  if (!existsSync(path)) return null;
  const files = JSON.parse(readFileSync(path, 'utf8')) as Files;
  return JSON.parse(files[SETTINGS_FILE]?.content ?? 'null') as Saved | null;
}

/** The update's migration passed: its files are the good ones now. */
export const forgetKept = (dir: string) => rmSync(join(dir, KEPT_FILE), { force: true });

/** Puts the kept files back, and answers the settings they hold. */
export function putBack(dir: string, files: Files): Saved {
  for (const name of NAMES) {
    const file = join(dir, name);
    const kept = files[name];
    // writeServer never writes over a secret. The others it replaces in one move.
    const other = kept?.secret && existsSync(file) && readFileSync(file, 'utf8') !== kept.content;
    if (!kept || other) rmSync(file, { force: true });
  }
  writeServer(dir, files);
  forgetKept(dir);
  return JSON.parse(files[SETTINGS_FILE]?.content ?? '') as Saved;
}
