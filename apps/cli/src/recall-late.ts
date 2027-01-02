import { linkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configDir, ensureConfigDir, readText } from './config.ts';
import { writePrivate } from './device.ts';
import { BY_RULE, oneLine } from './hook.ts';

// A hanging server cost every prompt 1.5 s (DEV-35560). After two late recalls in a row, per server
// and sign-in, a prompt asks in a detached process nobody waits for (one at a time). An answer
// that then had something to print cost a prompt: it buys the next LOST_WAITS recalls their wait,
// so at most one prompt in a hundred is lost. Notes
// expire after ten minutes; where nothing can be noted or started, a prompt waits as before.

/** After this many recalls in a row that ran out of time, a prompt does not wait for the next one. */
export const LATE_ROW = 2;
/** How long a recall that ran out of time counts, in ms. One further away says nothing about now. */
export const LATE_COUNTS_MS = 10 * 60_000;
/** After a prompt that got nothing from a server that answered, this many recalls are waited for. */
export const LOST_WAITS = 100;
/**
 * How long after its start the recall that nobody waits for is ended from outside what it does, in
 * ms: twice its own 1.5 seconds. No client's limit for a hook reaches it, as it is no client's child.
 */
export const UNWAITED_ENDS_MS = 3_000;
/** How long the place of that recall counts as taken when nothing took it back: its life, and its start. */
const PLACE_MS = UNWAITED_ENDS_MS + 1_000;
/** In the hook's environment: `always` and every prompt asks and waits, and nothing is noted. */
const WAIT = 'ONEBRAIN_RECALL_WAIT';
const ALWAYS = ['always', '1', 'true', 'yes', 'on'];
/**
 * In the environment of the recall that nobody waits for: it asks, whatever is noted, and starts no
 * other. Its value is the mark of the place it holds.
 */
export const UNWAITED = 'ONEBRAIN_RECALL_UNWAITED';

type Note = {
  /** How many in a row ran out of time. 0 when the last of them is too far away to count. */
  late: number;
  /** When the last of them gave up, in ms. */
  at: number;
  /** How many recalls are still waited for, whatever `late` says. */
  owed: number;
};
/**
 * What one recall knows of the note: whose it is, when this recall began, whether to wait, and the
 * mark of the recall that nobody waits for when this is the one.
 */
export type Late = {
  home: string;
  target: string;
  began: number;
  waits: boolean;
  mark: string | null;
};

// disconnect deletes capture-*
const nameOf = (target: string) => `capture-${target}.late.json`;
const placeOf = (target: string) => `capture-${target}.late.asking`;
const SAID = 'capture-recall-wait.said.json';

/**
 * The note, or null. A row whose last is more than LATE_COUNTS_MS old or ahead does not count; a
 * slightly ahead one does (written while this one worked).
 */
function read(home: string, target: string, now: number): Note | null {
  try {
    const { late, at, owed } = JSON.parse(
      readText(join(configDir(home), nameOf(target)), undefined, 1_000),
    ) as Partial<Note>;
    if (!Number.isInteger(late) || typeof at !== 'number') return null;
    const still = Number.isInteger(owed) ? Math.min(Math.max(owed as number, 0), LOST_WAITS) : 0;
    if (Math.abs(now - at) < LATE_COUNTS_MS) return { late: late as number, at, owed: still };
    return still > 0 ? { late: 0, at: 0, owed: still } : null;
  } catch {
    return null;
  }
}

/** Takes the note away. Where it cannot be, a prompt still waits: the place cannot be taken there either. */
function remove({ home, target }: Late): void {
  try {
    rmSync(join(configDir(home), nameOf(target)), { force: true });
  } catch {}
}

/** Writes the note; when it cannot, takes it away, so that none stays that says what is no longer so. */
function write(late: Late, note: Note): void {
  try {
    writePrivate(late.home, nameOf(late.target), note);
  } catch {
    remove(late);
  }
}

type LateIo = {
  env: Record<string, string | undefined>;
  home: string;
  stderr?: (text: string) => void;
};

/**
 * Whether the setting says that every prompt waits. A value it does not know says so too, as that is
 * what the setting is for, and one line on stderr names it, once for each such value.
 */
function waitsAlways({ env, home, stderr }: LateIo): boolean {
  const value = (env[WAIT] ?? '').trim().toLowerCase();
  if (ALWAYS.includes(value)) return true;
  if (BY_RULE.includes(value)) return false;
  try {
    const said = JSON.parse(readText(join(configDir(home), SAID), undefined, 1_000)) as unknown;
    if (said === value) return true;
  } catch {}
  stderr?.(
    `One Brain: ${WAIT}=${JSON.stringify(oneLine(value, 40))} is not a value recall knows. It takes always (or 1, true, yes, on) and auto (or 0, false, no, off). Until it is one of them every prompt waits for its memories, as with always. This is said once.\n`,
  );
  try {
    writePrivate(home, SAID, value);
  } catch {} // said again at the next prompt
  return true;
}

/** What is noted of the recalls of a target (capture/target.ts), or null where nothing is to be noted. */
export function lateOf(io: LateIo, target: string | null, now = Date.now()): Late | null {
  if (target === null || waitsAlways(io)) return null;
  const note = read(io.home, target, now);
  const mark = io.env[UNWAITED] || null;
  const waits = !note || note.late < LATE_ROW || note.owed > 0 || mark !== null;
  return { home: io.home, target, began: now, waits, mark };
}

/** Recalls begun together and timed out together count once. A waited one reduces what is owed. */
export function noteLate(late: Late, now = Date.now()): void {
  const { home, target, began, mark } = late;
  const last = read(home, target, now);
  const row = last ? last.late + (last.at <= began ? 1 : 0) : 1;
  const owed = (last?.owed ?? 0) - (mark === null ? 1 : 0);
  write(late, { late: row, at: now, owed: Math.max(0, owed) });
}

/**
 * An answer in time ends the late row. `found` without a waiter: the next LOST_WAITS recalls wait.
 */
export function noteInTime(late: Late, found: boolean, now = Date.now()): void {
  const { home, target, mark } = late;
  const before = read(home, target, now)?.owed ?? 0;
  const owed = mark === null ? before - 1 : found ? LOST_WAITS : before;
  if (owed > 0) write(late, { late: 0, at: now, owed });
  else remove(late);
}

/**
 * Takes the one place for an unwaited recall and returns its mark; `held` by another at work or
 * dead for under PLACE_MS; null where nothing can be noted. Written beside and linked, so it is
 * whole and new or not at all.
 */
export function takePlace({ home, target }: Late, now = Date.now()): string | 'held' | null {
  try {
    return takeMark(join(ensureConfigDir(home), placeOf(target)), PLACE_MS, now);
  } catch {
    return null;
  }
}

/** The same for a place that is `file` and counts as taken for `ms`. */
export function takeMark(file: string, ms: number, now = Date.now()): string | 'held' | null {
  let beside = '';
  try {
    const held = () => Math.abs(now - takenAt(file)) < ms;
    if (held()) return 'held'; // the usual answer while a server is down: nothing is written for it
    const mark = `${now}.${process.pid}`;
    beside = `${file}.${process.pid}.tmp`;
    rmSync(beside, { force: true });
    writeFileSync(beside, mark, { flag: 'wx', mode: 0o600 });
    for (const first of [true, false]) {
      try {
        linkSync(beside, file);
        return mark;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null;
      }
      if (!first || held()) return 'held';
      rmSync(file); // nobody's, or left by one that was ended; it throws where nothing can be taken away
    }
  } catch {
  } finally {
    try {
      if (beside) rmSync(beside, { force: true });
    } catch {}
  }
  return null;
}

/** What is written in the place, '' for nothing that can be read. */
export function markIn(file: string): string {
  try {
    return readText(file, undefined, 100);
  } catch {
    return '';
  }
}

/**
 * When the place was taken, by its mark. NaN where there is none: no place, or one that is empty,
 * cannot be read or is no file. No recall made that one, so it is nobody's.
 */
const takenAt = (file: string): number => Number.parseFloat(markIn(file));

/** Gives the place back, when it is still this mark's. */
export const givePlace = ({ home, target }: Late, mark: string): void =>
  giveMark(join(configDir(home), placeOf(target)), mark);

export function giveMark(file: string, mark: string): void {
  try {
    if (markIn(file) === mark) rmSync(file, { force: true });
  } catch {}
}

/** The recall that nobody waits for. Tests replace `start` and `ends`. */
export const unwaited = {
  /**
   * Starts the hook again for `input`, detached, and returns once all of it is handed over (macOS
   * holds 8 KB). False when no process started. `mark`: its place.
   */
  start: (
    started: string[],
    input: string,
    env: Record<string, string | undefined>,
    mark: string,
  ): boolean | Promise<boolean> => {
    try {
      // By name, not with import (recall-line.ts).
      const { spawn } = process.getBuiltinModule('node:child_process');
      const child = spawn(process.execPath, [...process.execArgv, ...started], {
        env: { ...env, [UNWAITED]: mark },
        detached: true,
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
      });
      child.on('error', () => {});
      child.unref();
      const { pid, stdin } = child;
      if (pid === undefined || !stdin) return false;
      // An input that cannot be handed over is one the process went without: it asks nothing then.
      return new Promise((resolve) => {
        stdin.on('error', () => resolve(true)).end(input, () => resolve(true));
      });
    } catch {
      return false;
    }
  },
  /**
   * Kills this process from its own thread after `ms`, so nothing can hold it. Each call of the
   * result extends it (recall-keep.ts).
   */
  ends: (ms = UNWAITED_ENDS_MS): (() => void) => {
    try {
      const { Worker } = process.getBuiltinModule('node:worker_threads');
      // In three steps: on a Mac the time that the machine slept is over at once when it wakes.
      const kill = `let left = 3;
        const step = () => --left > 0 || process.kill(${process.pid}, 'SIGKILL');
        setInterval(step, ${ms / 3});
        process.getBuiltinModule('node:worker_threads').parentPort.on('message', () => { left = 3; });`;
      const thread = new Worker(kill, { eval: true });
      thread.unref();
      return () => thread.postMessage(null);
    } catch {
      return () => {}; // its own time is what ends it then
    }
  },
};
