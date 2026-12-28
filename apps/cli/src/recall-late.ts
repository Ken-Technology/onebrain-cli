import { linkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configDir, ensureConfigDir, readText } from './config.ts';
import { writePrivate } from './device.ts';
import { oneLine } from './hook.ts';

// A server that hangs, or a network too slow for it, held every prompt for the whole 1.5 seconds and
// then said nothing, for as long as it lasted (DEV-35560). So a recall that ran out of time is noted,
// for its server and sign-in. After two in a row a prompt's hook no longer waits: it starts the same
// recall in a process of its own, which prints nothing and which nobody waits for, and is gone. One
// such process at a time: a prompt that comes while it is at work starts none and asks nothing.
//
// What it costs is the prompt at which the server is found to be back: its answer comes where nobody
// waits. A server that is only late now and then would cost one such prompt at every late spell, so
// each one buys the next LOST_WAITS recalls their wait, whatever is noted meanwhile: of a hundred
// prompts one is lost at most, however the server behaves. Nothing asks twice, so a server in trouble
// gets no more searches than prompts, and fewer while prompts come faster than it answers.
//
// A note of late recalls is never trusted for long: ten minutes after the last one that ran out of
// time, a prompt asks and waits as if there were none. Where nothing can be noted (a full disk, a
// home that is read-only), or the machine starts no process, a prompt asks and waits, as before.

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
const BY_RULE = ['', 'auto', '0', 'false', 'no', 'off'];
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
 * The note, or null: none, or one that is no note. A row whose last recall is more than
 * LATE_COUNTS_MS before `now` or after it, as with a clock that was set, counts as none. One from a
 * moment after `now` counts: another recall wrote it while this one was at work. What is owed is a
 * number of recalls and no time, so no clock changes it.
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

/**
 * Notes that this recall ran out of time. It makes the row longer only when the one before it was noted
 * before this one began: fifty that begin together and run out of time together, as on a machine that
 * is busy with them, count as one. Where somebody waited for it, one less is owed.
 */
export function noteLate(late: Late, now = Date.now()): void {
  const { home, target, began, mark } = late;
  const last = read(home, target, now);
  const row = last ? last.late + (last.at <= began ? 1 : 0) : 1;
  const owed = (last?.owed ?? 0) - (mark === null ? 1 : 0);
  write(late, { late: row, at: now, owed: Math.max(0, owed) });
}

/**
 * The server answered in time: no row of late ones is noted of it any more. `found`: it answered what
 * a prompt prints. Where nobody waited for that, a prompt got nothing from a server that had it, and
 * the next LOST_WAITS recalls are waited for. An answer that nobody could have printed, as a 503 in
 * the middle of an outage, cost no prompt anything and buys nothing. Where somebody waited, one less
 * is owed, and with nothing owed nothing is noted at all.
 */
export function noteInTime(late: Late, found: boolean, now = Date.now()): void {
  const { home, target, mark } = late;
  const before = read(home, target, now)?.owed ?? 0;
  const owed = mark === null ? before - 1 : found ? LOST_WAITS : before;
  if (owed > 0) write(late, { late: 0, at: now, owed });
  else remove(late);
}

/**
 * Takes the place of the one recall of a target that nobody waits for, and answers its mark. `held`:
 * another has it and is at work, or was until less than PLACE_MS ago and never gave it back. null:
 * the place cannot be noted here, so this prompt asks and waits. The mark is written beside the place
 * and the place made of that file under its own name: whole or not at all, and new or not at all, so
 * of many prompts at once one has it. A full disk leaves no place that holds the prompts after it.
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
   * Starts the hook again for `input` in a process of its own, and waits for nothing it does: by the
   * same Node with the same options, and with what the hook itself was `started` with. `mark` is the
   * place it holds (takePlace). False when the machine started none, which Node knows at once. Else
   * true once the system has all of `input` for it: what was still on its way when the hook left would
   * be lost, and what Node hands a process its input through holds 8 KB on macOS, less than a long
   * prompt.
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
   * Ends this process `ms` from now, whatever it does then: a thread of its own kills it, so neither
   * work that never lets go of this one nor a read that waits inside the system holds it. The process
   * that nobody waits for calls it first of all (index.ts). It ends sooner by itself, and the thread
   * with it. Each call of what it answers gives the process `ms` more, for one that stays (recall-keep.ts).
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
