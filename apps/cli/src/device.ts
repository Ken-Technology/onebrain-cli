import { chmodSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configDir, ensureConfigDir, readOurs } from './config.ts';
import { type KeepOptions, keepToUser } from './private.ts';

/** What a machine that was connected once keeps: its own key, and the one workspace it opens. */
export type Device = {
  url: string;
  workspace: string;
  key: string;
  agentId: string;
  /** The id of the person the key acts for: the next connect tells by it whose sessions wait here. */
  person?: string | undefined;
  /**
   * onebrain connect got the key for this machine. Without it somebody put the key here, and other
   * machines may call with the same one: this one never ends it.
   */
  own?: boolean | undefined;
};

const FILE = 'device.json';

/**
 * Writes `value` to `<home>/.config/onebrain/<name>` as JSON for the user alone: file mode 600,
 * folder mode 700, and on Windows by access list (private.ts). It goes through a temporary file
 * and a rename, as hooks read the file at every prompt and must never see half of it.
 */
export function writePrivate(
  home: string,
  name: string,
  value: unknown,
  keep: KeepOptions = {},
): void {
  const dir = ensureConfigDir(home, keep);
  chmodSync(dir, 0o700); // a folder made before, by hand or by another tool, may be open
  const file = join(dir, name);
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    // A leftover of a process that died keeps its own mode, so it is never written over.
    rmSync(temporary, { force: true });
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    keepToUser(temporary, 'file', keep);
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * The connected machine's key, or null. A file that cannot be read, is not whole, or is not ours to
 * trust (readOurs) is null.
 */
export function readDevice(home: string): Device | null {
  try {
    const { url, workspace, key, agentId, person, own } = JSON.parse(
      readOurs(home, FILE),
    ) as Record<keyof Device, unknown>;
    const filled = (value: unknown): value is string => typeof value === 'string' && value !== '';
    return filled(url) && filled(workspace) && filled(key) && filled(agentId)
      ? {
          url,
          workspace,
          key,
          agentId,
          ...(filled(person) ? { person } : {}),
          ...(own === true ? { own } : {}),
        }
      : null;
  } catch {
    return null;
  }
}

export function saveDevice(home: string, device: Device): void {
  const { url, workspace, key, agentId, person, own } = device;
  writePrivate(home, FILE, { url, workspace, key, agentId, person, own });
}

/** Deletes `<home>/.config/onebrain/<name>`. True when there was one. */
export function removePrivate(home: string, name: string): boolean {
  try {
    unlinkSync(join(configDir(home), name));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error; // the key is still there: never say it is gone
  }
}

/** Deletes the file. True when there was one. */
export const clearDevice = (home: string): boolean => removePrivate(home, FILE);
