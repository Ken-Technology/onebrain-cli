import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Io } from '../client.ts';
import { configDir } from '../config.ts';
import { type Begun, beginHere, end, otherKeys } from './connection.ts';
import { processStart } from './desktop.ts';
import {
  type Lock,
  readSession,
  readSessions,
  type SessionState,
  startOf,
  takeLock,
} from './state.ts';
import { senderLock, type Target } from './target.ts';

/** How long a running sender may take to finish its part. */
export const STOP_MS = 20_000;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Holder = { pid: number; started: string | null; at: number };

/** Which process holds a sender's lock, as takeLock wrote it, or null. */
export function holderOf(file: string): Holder | null {
  try {
    const { pid, started } = JSON.parse(readFileSync(file, 'utf8')) as Partial<Holder>;
    if (typeof pid !== 'number') return null;
    return { pid, started: started ?? null, at: statSync(file).mtimeMs };
  } catch {
    return null;
  }
}

export function runs({ pid, started }: Holder): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  return started === null || startOf(pid) === started;
}

/** A part's end is noted before it goes, and a failure with when to try again. */
const isOnItsWay = (state: SessionState | null) =>
  Boolean(state?.cut) && !(Date.parse(state?.retryAt ?? '') > Date.now());

/**
 * Takes the lock of every sender, of any sign-in, and keeps it in `held`: a hook then starts none. So it
 * does with that of `next`, which may have no sender yet.
 * The sender ends after the part it is sending. One that only waits for more never looks at its
 * lock, and is ended. Answers which still run.
 */
export async function stopSenders(
  home: string,
  held: Map<string, Lock>,
  limitMs: number,
  next?: Target,
): Promise<string[]> {
  const until = Date.now() + limitMs;
  const dir = configDir(home);
  const files = existsSync(dir) ? readdirSync(dir) : [];
  if (next) files.push(basename(senderLock(home, next)));
  const running: { holder: Holder; target: string }[] = [];
  for (const name of new Set(files)) {
    const target = /^capture-([0-9a-f]+)\.lock$/.exec(name)?.[1];
    const file = join(dir, name);
    if (!target || held.has(file)) continue;
    let lock = takeLock(file);
    let holder: Holder | null = null;
    for (let tries = 0; !lock && tries < 20; tries++) {
      holder = holderOf(file) ?? holder;
      // One that cannot be read is just being written.
      if (holder || tries > 10) rmSync(file, { force: true });
      else await pause(20);
      lock = takeLock(file);
    }
    if (lock) held.set(file, lock);
    if (holder) running.push({ holder, target });
  }
  const left: string[] = [];
  for (const { holder, target } of running) {
    if (!(await hasEnded(home, holder, target, until))) {
      left.push(`a sender of sessions still runs, as process ${holder.pid}`);
    }
  }
  return left;
}

async function hasEnded(home: string, holder: Holder, target: string, until: number) {
  // A hook holds the lock for a moment too, and a sender may be about to note its part.
  for (const grace = Date.now() + 500; runs(holder) && Date.now() < grace; ) await pause(25);
  const sending = readSessions(home).filter((one) => one.target === target && isOnItsWay(one));
  const isBusy = () => sending.some(({ path }) => isOnItsWay(readSession(home, path)));
  while (runs(holder) && isBusy() && Date.now() < until) await pause(100);
  if (!runs(holder)) return true;
  // Where the id alone names it (Windows), a process that got the id later started after the lock.
  const isIt =
    holder.started !== null || (processStart(holder.pid) ?? Infinity) <= holder.at + 5_000;
  if (!isIt) return false;
  // Safe at any moment: its files say how far the server is, and the same part is known there.
  try {
    process.kill(holder.pid, 'SIGTERM');
  } catch {} // it ended just now, or it is another user's
  for (let i = 0; i < 40 && runs(holder); i++) await pause(50);
  return !runs(holder);
}

/**
 * A person sets the hooks up for the sign-in of this environment: the key it had before it is not its any
 * more, nor may a sender that still runs with that one take what is said from now on.
 */
export async function beginInstead(
  io: Pick<Io, 'env' | 'home' | 'workspace'>,
  fromNow = false,
): Promise<Begun | null> {
  const others = otherKeys(io);
  const held = new Map<string, Lock>();
  try {
    if (others.length > 0) await stopSenders(io.home, held, STOP_MS);
    for (const connection of others) end(io.home, io.env, { connection }, false);
    return beginHere(io, fromNow);
  } finally {
    for (const lock of held.values()) lock.release();
  }
}
