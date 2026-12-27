// What a connected machine does by itself, beside the sender (capture --sync): it brings in the
// memories connect had no time for, and once a day it asks the server which version of this CLI it
// wants. It says codes and counts only, as its words go to capture.log.
import { spawn } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { readJson } from '../agents/files.ts';
import { findFolders } from '../agents/folders.ts';
import type { ClientName } from '../agents/index.ts';
import { isRefused } from '../capture/connection.ts';
import { takeLock } from '../capture/state.ts';
import { connect as apiClient, deviceInUse, type Io, unwrap } from '../client.ts';
import { configDir, ensureConfigDir, installDir, UPKEEP } from '../config.ts';
import { type Device, writePrivate } from '../device.ts';
import { isNewer, lastingNode, newFolder, PACKAGE, putInPlace, versionIn } from './install.ts';
import { bringIn, MEMORIES_LIMIT_MS } from './memories.ts';

const MINUTE = 60_000;
const MEMORIES_EVERY_MS = 10 * MINUTE;
const UPDATE_EVERY_MS = 24 * 60 * MINUTE;
const NPM_LIMIT_MS = 5 * MINUTE;

export type Upkeep = {
  /** false: connect --no-update */
  update: boolean;
  /** The harnesses whose memories are not all in yet. */
  pending: ClientName[];
  /** The folders One Brain could not be set up in: their own memory stays on (bringIn). */
  keepOn?: string[] | undefined;
  /** When it last did each, ISO 8601. */
  memoriesAt?: string | undefined;
  askedAt?: string | undefined;
};

/** Null: connect has not finished on this machine, so nothing is to be done by itself. */
export function readUpkeep(home: string): Upkeep | null {
  const { update, pending, keepOn, memoriesAt, askedAt } =
    readJson(join(configDir(home), UPKEEP)) ?? {};
  if (typeof update !== 'boolean' || !Array.isArray(pending)) return null;
  return { update, pending, keepOn, memoriesAt, askedAt } as Upkeep;
}

export const saveUpkeep = (home: string, upkeep: Upkeep): void =>
  writePrivate(home, UPKEEP, upkeep);

/** One that is dated ahead counts as long ago: the clock was set back. */
const isDue = (at: string | undefined, every: number, now: number) =>
  !(Math.abs(now - Date.parse(at ?? '')) < every);

/** Installs a version from npm into a folder of its own. */
function fromNpm(folder: string, version: string, node: string): Promise<void> {
  // Of its own, or npm goes up to the first folder that has one.
  writeFileSync(join(folder, 'package.json'), '{"private":true}\n');
  const args = ['install', '--ignore-scripts', '--no-audit', '--no-fund', `${PACKAGE}@${version}`];
  return new Promise((resolve, reject) => {
    const child = spawn('npm', args, {
      cwd: folder,
      // npm is beside its Node too, which a hook's PATH may not name.
      env: { ...process.env, PATH: `${process.env.PATH ?? ''}${delimiter}${dirname(node)}` },
      shell: process.platform === 'win32', // npm.cmd there
      stdio: 'ignore',
      timeout: NPM_LIMIT_MS,
      windowsHide: true,
    });
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(Object.assign(new Error(), { code: `npm_${code}` })),
    );
  });
}

/** Installs the version the server wants when it is newer. Answers it, or null. */
async function update(home: string, { url, key }: Device): Promise<string | null> {
  const have = versionIn(installDir(home));
  if (have === null) return null; // a checkout
  const { cliVersion } = unwrap(await apiClient(url, key).GET('/v1/device'));
  // isNewer lets only a version through: what the server says goes into a command.
  if (!isNewer(cliVersion, have)) return null;
  const node = lastingNode();
  const fresh = newFolder(home);
  try {
    await fromNpm(fresh, cliVersion, node);
    if (versionIn(fresh) !== cliVersion) throw Object.assign(new Error(), { code: 'npm_other' });
    putInPlace(home, node, fresh);
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
  return cliVersion;
}

/** Does what is due, unless another process is at it. True: another version is in place now. */
export async function upkeep(io: Io, now = Date.now()): Promise<boolean> {
  const { home } = io;
  const device = deviceInUse(io);
  if (!device || !readUpkeep(home)) return false;
  const lock = takeLock(join(ensureConfigDir(home), 'upkeep.lock'));
  if (!lock) return false;
  /** Noted before the work: what fails or dies is not tried again at once. */
  const note = (news: Partial<Upkeep>) => {
    const known = readUpkeep(home);
    if (known) saveUpkeep(home, { ...known, ...news });
  };
  const failed = (what: string, error: unknown) => {
    const { code, name } = error as NodeJS.ErrnoException;
    io.stderr(`${what}: failed (${code ?? name})\n`);
  };
  try {
    const known = readUpkeep(home);
    if (known && isDue(known.memoriesAt, MEMORIES_EVERY_MS, now) && !(await isRefused(io))) {
      note({ memoriesAt: new Date(now).toISOString() });
      const api = apiClient(device.url, device.key, undefined, { retryBusy: false });
      const to = { api, workspace: device.workspace, server: device.url };
      const until = Date.now() + MEMORIES_LIMIT_MS;
      const folders = findFolders(home, io.env);
      const keepOn = new Set(known.keepOn);
      // Gemini CLI's own memory cannot be switched off: bringIn reads it once a day.
      for (const client of new Set<ClientName>([...known.pending, 'gemini'])) {
        try {
          const limitMs = Math.max(0, until - Date.now());
          const { imported, failed, waiting } = await bringIn(to, client, folders, home, {
            limitMs,
            keepOn,
          });
          const pending = new Set(readUpkeep(home)?.pending);
          if (failed + waiting === 0) pending.delete(client);
          else pending.add(client);
          note({ pending: [...pending] });
          if (imported > 0) io.stderr(`memories: ${imported} from ${client}, ${waiting} to come\n`);
        } catch (error) {
          failed(`memories of ${client}`, error);
        }
      }
    }
    if (!known?.update || !isDue(known.askedAt, UPDATE_EVERY_MS, now)) return false;
    note({ askedAt: new Date(now).toISOString() });
    try {
      const version = await update(home, device);
      if (version) io.stderr(`update: ${version} is in place\n`);
      return version !== null;
    } catch (error) {
      failed('update', error);
      return false;
    }
  } finally {
    lock.release();
  }
}

/** Ends the sender between two parts, so that one of the new version takes its place. */
class Updated extends Error {
  code = 'updated';
}

/**
 * Runs upkeep beside a sender, which may be at work for days: at its start and every minute, but not
 * while the sender is at rest.
 */
export function besideSender(io: Io, turn: () => Promise<boolean> = () => upkeep(io)) {
  let updated = false;
  let wake = () => {};
  let running: Promise<void> | null = null;
  const next = () => {
    running ??= turn()
      .then((done) => {
        updated ||= done;
        if (updated) wake();
      })
      .catch(() => {}) // its files cannot be written: the sender says so itself
      .finally(() => {
        running = null;
      });
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  const work = () => {
    next();
    timer = setInterval(next, MINUTE);
  };
  work();
  return {
    /** The sender's own wait. */
    sleep: async (ms: number, atRest = false) => {
      if (atRest) {
        clearInterval(timer);
        timer = undefined;
      } else if (!timer) work();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        wake = resolve;
        timeout = setTimeout(resolve, updated ? 0 : ms);
      });
      clearTimeout(timeout);
      if (updated) throw new Updated();
    },
    /** Waits for what is under way. True: a sender of the new version has to go on. */
    end: async (): Promise<boolean> => {
      clearInterval(timer);
      await running;
      return updated;
    },
  };
}
