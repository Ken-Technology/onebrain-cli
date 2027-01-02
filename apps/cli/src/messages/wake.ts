import { execFile } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  type FSWatcher,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { processStart } from '../capture/desktop.ts';
import { type HookAnswer, type HookCall, OPEN } from './hooks.ts';
import {
  heldBy,
  lives,
  type Mail,
  namesIn,
  peekMail,
  putMail,
  readCard,
  takeMail,
  wakes,
} from './mail.ts';
import { fitting, INTRO, shown, takeFitting } from './show.ts';

/**
 * Files by which hooks and `onebrain mcp` talk, beside mail.ts's:
 *
 * - state: working, idle or ended
 * - task: one line on the session
 * - asked, asked-<agent>: open questions, each name, address and ms
 * - wake: FIFO the idle StopWake hook reads (hooks.ts)
 * - wait-<claude pid>: the waiting shell's pid; empty when nobody waits
 * - unconfirmed: ids of messages not yet confirmed to the server
 * - open-<claude pid>: a waiting headless run's transcript, and `onebrain mcp`'s last sign
 */
export const STATE = 'state';
export const TASK = 'task';
export const ASKED = 'asked';
export const WAKE = 'wake';
/** The file of the window that runs in this Claude Code. */
export const waitOf = (claude: number | string): string => `wait-${claude}`;

export type State = 'working' | 'idle' | 'ended';
const STATES: readonly string[] = ['working', 'idle', 'ended'] satisfies State[];

/** How long a headless run or a sub-agent stays open for an answer, from the question on. */
export const ANSWER_MS = 10 * 60_000;
export const NO_ANSWER = 'No answer came in 10 minutes. Go on with your best guess and say so.';
/** How long after a word nobody holds the FIFO: by then its reader has come to the end of the file. */
const REST_MS = 1_000;
/** How often a wait in Node looks: a headless run for its answer, and an idle session on Windows. */
const LOOK_MS = 250;
/** How soon we look again whether a second window of the session was killed: nobody tells us. */
const WINDOWS_MS = 3_000;
/** How often `onebrain mcp` leaves a new sign for a headless run that waits: its shell asks for one every 30 seconds. */
const SIGN_MS = 5_000;
/** How much of the end of a transcript is read for what Claude Code has for its run, the first time. */
const QUEUE_TAIL = 4 * 1024 * 1024;

/** A small file of the folder, without the space around its text; null when it is not there or empty. */
export function wordsIn(dir: string, name: string): string | null {
  try {
    return readFileSync(join(dir, name), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** Null too while a hook is writing it. The first line: a shell that found none adds its `idle` (hooks.ts). */
export function stateOf(dir: string): State | null {
  const [word = ''] = wordsIn(dir, STATE)?.split('\n') ?? [];
  return STATES.includes(word) ? (word as State) : null;
}

/** The file with the open questions of a sub-agent, or of the session (''). */
export const askedBy = (agent: string): string => (agent === '' ? ASKED : `${ASKED}-${agent}`);

/** Notes a question, by the name its answer comes with, and whom it asked. */
export const noteAsked = (dir: string, ref: string, to: string, agent = ''): void =>
  appendFileSync(join(dir, askedBy(agent)), `${ref} ${to} ${Date.now()}\n`, { mode: 0o600 });

type Question = { ref: string; to: string; at: number | null };
/** The open questions of an agent. An older version wrote their names alone. */
export const questionsOf = (dir: string, agent: string): Question[] =>
  (wordsIn(dir, askedBy(agent))?.split('\n') ?? []).map((line) => {
    const [ref = '', to = '', at] = line.split(' ');
    return { ref, to, at: Number(at) || null };
  });

/**
 * How much longer since `since`: `answerMs` from the last question, so a re-woken run does not wait
 * forever. A missing or future time counts from `since`.
 */
export function leftFor(questions: Question[], since: number, answerMs: number): number {
  const last = Math.max(0, ...questions.map(({ at }) => Math.min(at ?? since, since)));
  return last + answerMs - Date.now();
}

/** The questions an answer is to, by the server's tag at its start. */
export const answerTo = ({ kind, show }: Mail): string[] =>
  (kind === 'answer' &&
    /^<onebrain-message from="[^"]*" answer="([^"]+)">/.exec(show)?.[1]?.split(' ')) ||
  [];

/** Takes a question that has its answer out again. */
export function noteAnswered(dir: string, ref: string, agent = ''): void {
  const lines = wordsIn(dir, askedBy(agent))?.split('\n') ?? [];
  const open = lines.filter((line) => line.split(' ', 1)[0] !== ref);
  if (open.length === 0) rmSync(join(dir, askedBy(agent)), { force: true });
  else writeFileSync(join(dir, askedBy(agent)), `${open.join('\n')}\n`, { mode: 0o600 });
}

/**
 * Drops the open questions, true for one caller only (hook and `onebrain mcp` may both time out).
 */
export function giveUp(dir: string, agent = ''): boolean {
  try {
    unlinkSync(join(dir, askedBy(agent)));
    return true;
  } catch {
    return false;
  }
}

/**
 * Puts "no answer came" in the folder for an agent that stays in its turn (DEV-35730): runs that
 * end when they stop, and sub-agents. The message goes in first, so no hook finds neither; if a hook
 * already took the questions (`taken`), the message is removed again.
 */
export function noAnswer(dir: string, agent: string, answerMs: number, taken = giveUp): void {
  const asked = questionsOf(dir, agent);
  const now = Date.now();
  // One without a time counts from now, so the hook at the end of the turn waits for it, not this.
  if (asked.length === 0 || leftFor(asked, now, answerMs) > 0) return;
  const card = readCard(dir);
  const mail: Mail = {
    id: `no-answer-${now}`,
    to: (agent === '' ? card?.address : card?.agents[agent]) ?? '',
    agent,
    // What a sub-agent did not read of it before it ended is nothing for its session (leftBy).
    kind: 'answer',
    wake: true,
    show: NO_ANSWER,
    sentAt: new Date(now).toISOString(),
  };
  putMail(dir, mail);
  if (!taken(dir, agent)) takeMail(dir, agent, ({ id }) => id === mail.id);
}

/**
 * Our write end of each FIFO, held while we run, so the reader sees EOF if we are killed, and
 * closed for a second after a word, as the reader takes it only at EOF. `folder`: the folder's inode, never the FIFO's (a stat of a FIFO upsets Node's
 * next import path).
 */
const ends = new Map<string, { fd: number; folder: number | undefined }>();
const resting = new Map<string, NodeJS.Timeout>();
/** What the file of each window said at the last look, by the process id of its Claude Code. */
const windows = new Map<string, Map<string, string>>();
const looking = new Map<string, NodeJS.Timeout>();

const folderOf = (dir: string) => statSync(dir, { throwIfNoEntry: false })?.ino;

function hold(dir: string): void {
  if (ends.has(dir) || resting.has(dir)) return;
  const folder = folderOf(dir);
  const fifo = join(dir, WAKE);
  // It never waits and needs no reader. Then it reads itself, so the end that only writes opens too.
  const both = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
  try {
    ends.set(dir, { fd: openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK), folder });
  } finally {
    closeSync(both);
  }
}

/** Closes the end we hold in a folder. Who waits there goes on. */
function release(dir: string): void {
  const end = ends.get(dir);
  ends.delete(dir);
  if (end) closeSync(end.fd);
}

/** Before anything else that has to do with files: a folder's own stat comes after it, in `hold`. */
const hasFifo = (dir: string) =>
  readdirSync(dir, { withFileTypes: true }).some((one) => one.name === WAKE && one.isFIFO());

/** Makes the FIFO and holds our end. Not on Windows, where Git's `mkfifo` makes a plain file. */
export async function openWake(
  dir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (platform === 'win32') return;
  if (ends.has(dir) && existsSync(join(dir, WAKE))) return;
  release(dir); // of a folder that was here before
  try {
    if (!hasFifo(dir)) {
      // A shell that opens it in the moment it goes makes a plain file.
      if (existsSync(join(dir, WAKE))) unlinkSync(join(dir, WAKE));
      await promisify(execFile)('mkfifo', ['-m', '600', join(dir, WAKE)]);
    }
    hold(dir);
  } catch {}
}

/**
 * First thing a look does: ends stale waits, holds our end again, drops gone FIFOs. Never throws.
 */
export function keepWake(dir: string): void {
  try {
    const names = namesIn(dir);
    const isOurs = heldBy(dir) === process.pid;
    if (isOurs) lookAtWindows(dir, names);
    lookAtRuns(dir, isOurs ? names : []);
    const there = names.includes(WAKE);
    const end = ends.get(dir);
    if (end && (!there || end.folder !== folderOf(dir))) release(dir);
    if (there && isOurs) hold(dir);
  } catch {} // the next look tries again
}

/**
 * A session may be open in two windows, each with its own shell; lets go of one whose window began
 * a turn, ended or was replaced. A killed window leaves a file, which goes, and if it was the one
 * working, the others are idle.
 */
function lookAtWindows(dir: string, names: string[]): void {
  const now = new Map<string, string>();
  let gone = false;
  for (const name of names) {
    const claude = /^wait-(\d+)$/.exec(name)?.[1];
    if (claude === undefined) continue;
    if (lives(Number(claude))) now.set(claude, wordsIn(dir, name) ?? '');
    else {
      gone = true;
      rmSync(join(dir, name), { force: true });
    }
  }
  const before = windows.get(dir) ?? new Map<string, string>();
  windows.set(dir, now);
  const isOver = [...before].some(([claude, shell]) => shell && now.get(claude) !== shell);
  if (gone && now.size > 0 && !hasEmpty(now) && stateOf(dir) !== 'idle') {
    writeFileSync(join(dir, STATE), 'idle\n');
  }
  if (isOver || gone) knock(dir, () => 'q');
  clearTimeout(looking.get(dir));
  const isShared = [...now.keys()].some((claude) => Number(claude) !== process.ppid);
  if (isShared) looking.set(dir, setTimeout(() => keepWake(dir), WINDOWS_MS).unref());
}
const hasEmpty = (now: Map<string, string>) => [...now.values()].includes('');

/** A headless run that waits in a folder, by the path of its file there. */
type Run = {
  transcript: string;
  hasWord: () => boolean;
  watcher: FSWatcher | undefined;
  signedAt: number;
};
const runs = new Map<string, Run>();

function endRun(file: string): void {
  runs.get(file)?.watcher?.close();
  runs.delete(file);
}

/**
 * Ends a headless run's StopWake wait once the transcript says something is there (`claude -p`
 * takes it only after the hook ends), at each transcript change or look; meanwhile writes a fresh
 * sign every few seconds so a shell stops waiting when we hang. Also ends on a gone shell, a later
 * wait or a working session.
 */
function lookAtRuns(dir: string, names: string[]): void {
  const here = new Set<string>();
  const isIdle = !['working', 'ended'].includes(stateOf(dir) ?? '');
  for (const name of names) {
    if (!name.startsWith(OPEN)) continue;
    const claude = name.slice(OPEN.length);
    const file = join(dir, name);
    const [transcript = '', sign] = wordsIn(dir, name)?.split('\n') ?? [];
    const shell = Number(wordsIn(dir, waitOf(claude)));
    // A shell empties a file before writing it, so an empty one is looked at again next time
    // (DEV-32571). A prompt and a session's end, which leave it empty, set `state` first.
    if (isIdle && (transcript === '' || shell === 0) && lives(Number(claude))) continue;
    // Without a sign the shell wrote it just now: a wait that begins.
    if (runs.get(file)?.transcript !== transcript || sign === undefined) endRun(file);
    if (isIdle && transcript !== '' && shell > 0 && lives(shell) && lives(Number(claude))) {
      const run = runs.get(file) ?? startRun(dir, file, transcript, Number(claude));
      if (!run.hasWord()) {
        here.add(file);
        if (Date.now() - run.signedAt < SIGN_MS) continue;
        run.signedAt = Date.now();
        writeFileSync(file, `${transcript}\n${run.signedAt}\n`, { mode: 0o600 });
        continue;
      }
    }
    endRun(file);
    rmSync(file, { force: true });
    knock(dir, () => 'q');
  }
  for (const file of runs.keys()) {
    if (file.startsWith(join(dir, OPEN)) && !here.has(file)) endRun(file);
  }
}

function startRun(dir: string, file: string, transcript: string, claude: number): Run {
  const look = () => {
    try {
      if (runs.has(file) && heldBy(dir) === process.pid) lookAtRuns(dir, namesIn(dir));
    } catch {} // the next look of the line tries again
  };
  let watcher: FSWatcher | undefined;
  try {
    watcher = watch(transcript, { persistent: false }, look).on('error', () => {});
  } catch {} // no file, or no watch is left on this machine: the line looks every 10 seconds
  const queue = queues.get(transcript) ?? queueOf(transcript, startOf(claude));
  queues.set(transcript, queue);
  queue.begin();
  const run = { transcript, hasWord: queue.hasWord, watcher, signedAt: 0 };
  runs.set(file, run);
  return run;
}

/** Says a word once a reader is there, never blocking; true if someone took it. */
export function knock(dir: string, word: () => 'm' | 'q'): boolean {
  let fd: number;
  try {
    fd = openSync(join(dir, WAKE), constants.O_WRONLY | constants.O_NONBLOCK);
  } catch {
    return false; // ENXIO: no reader. ENOENT: no FIFO
  }
  try {
    writeSync(fd, word()); // one byte, and no line end: hooks.ts
  } catch {
    return false; // the reader left
  } finally {
    closeSync(fd);
  }
  clearTimeout(resting.get(dir));
  const rested = () => {
    resting.delete(dir);
    keepWake(dir);
  };
  resting.set(dir, setTimeout(rested, REST_MS).unref());
  release(dir);
  return true;
}

/** Removes the place first, so a starting hook does not wait for a writer that will never come. */
export function letGo(dir: string): void {
  release(dir);
  clearTimeout(resting.get(dir));
  resting.delete(dir);
  let fd: number | undefined;
  try {
    fd = openSync(join(dir, WAKE), constants.O_RDWR | constants.O_NONBLOCK);
  } catch {} // there is none, or too many files are open
  try {
    unlinkSync(join(dir, WAKE)); // never rmSync: dropMail in mail.ts says why
    if (fd !== undefined) writeSync(fd, 'q');
  } catch {
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The folder is renamed: whoever waits there was for the previous session, and goes. */
export function moveWake(from: string, to: string): void {
  const end = ends.get(from);
  if (!end) return;
  ends.delete(from);
  release(to);
  ends.set(to, end);
  knock(to, () => 'q');
}

/** Takes the waking messages for an agent that starts on them, plus a waiting introduction. */
function takeWaking(dir: string, taken: string[]): string | null {
  if (!wakes(dir)) return null;
  const both = (mail: Mail) => mail.wake || mail.id === INTRO;
  // The introduction goes first. Where it leaves no room for a very long message, it waits.
  const room = fitting(peekMail(dir, '').filter(both)).some((mail) => mail.wake);
  const mails = takeFitting(dir, '', room ? both : (mail) => mail.wake, taken);
  if (mails.some((mail) => mail.wake)) {
    // No other hook does: Claude Code calls UserPromptSubmit for a wake only in some sessions.
    writeFileSync(join(dir, STATE), 'working\n');
    return shown(mails);
  }
  for (const mail of mails) putMail(dir, mail);
  for (const file of taken.splice(0)) rmSync(file, { force: true });
  return null;
}

/**
 * The orchestrator's address when a message is from it (server's tag), else null; a sub-agent's is
 * its session.
 */
export function fromOrchestrator(dir: string, { agent, show }: Mail): string | null {
  const card = readCard(dir);
  const above = agent === '' ? card?.orchestrator : card?.address;
  return above && show.startsWith(`<onebrain-message from="${above} (`) ? above : null;
}

/**
 * Whether the client that started this hook was killed (CLAUDE_PID may be an outer Claude Code's).
 */
export function isAlone(): boolean {
  const pid = Number(process.env.ONEBRAIN_CLIENT_PID ?? process.env.CLAUDE_PID);
  return pid > 0 && !lives(pid);
}

/** How much of the end of a transcript is read at first: what a turn that just ended left. */
const TAIL = 256 * 1024;

/**
 * Whether something started in the background is over, by Claude Code's undocumented transcript
 * note; without it the run goes on at its answer or after 10 minutes.
 */
function commandsOf({ background_tasks: tasks, transcript_path: file }: HookCall['input']) {
  const ids = (Array.isArray(tasks) ? tasks : []).flatMap((task) => task?.id ?? []);
  const since = Date.now() - 2_000; // it can end while this hook starts
  let from: number | undefined;
  let rest = '';
  const isEnd = (line: string): boolean => {
    if (!line.includes('<task-notification>')) return false;
    const { type, operation, content, timestamp } = JSON.parse(line);
    if (type !== 'queue-operation' || operation !== 'enqueue') return false;
    return Date.parse(timestamp) > since && ids.some((id) => content.includes(`<task-id>${id}<`));
  };
  return (): boolean => {
    if (ids.length === 0 || typeof file !== 'string') return false;
    try {
      const { size } = statSync(file);
      from ??= Math.max(0, size - TAIL);
      if (size <= from) return false;
      const fd = openSync(file, 'r');
      const bytes = Buffer.alloc(size - from);
      try {
        from += readSync(fd, bytes, 0, bytes.length, from);
      } finally {
        closeSync(fd);
      }
      const lines = (rest + bytes.toString('latin1')).split('\n');
      rest = lines.pop() ?? '';
      return lines.some(isEnd);
    } catch {
      return false;
    }
  };
}

/**
 * Whether Claude Code has something queued for a run: it notes `enqueue`, and `dequeue`, `remove`
 * or `popAll` when taken (2.1.358), and takes none while a last stop's hook runs. Read on from one
 * wait to the next (first time the last 4 MB), ignoring notes before `since` (of a stopped, resumed
 * run). Undocumented, so any line it cannot place (not JSON, unknown word or new kind) also ends
 * the wait, and the run hears the message at its next turn.
 */
function queueOf(file: string, since: number) {
  let from: number | undefined;
  let rest = '';
  /** What Claude Code has for the run and the run did not take. */
  let waiting = 0;
  /** What this wait got that cannot be placed. */
  let strange = 0;
  /** The kinds of line the transcript had so far. */
  const kinds = new Set<unknown>();
  /** Whether what is read next was there before the wait. */
  let before = true;
  const take = (line: string) => {
    let note: { type?: unknown; operation?: unknown; timestamp?: unknown };
    try {
      note = JSON.parse(line);
    } catch {
      if (!before) strange += 1; // of before: the first one read can start in the middle of a line
      return;
    }
    if (note?.type !== 'queue-operation') {
      if (!before && !kinds.has(note?.type)) strange += 1;
      kinds.add(note?.type);
    } else if (note.operation === 'enqueue') {
      // Of a Claude Code before this one, which was stopped with it and is continued: nobody takes it.
      if (!(Date.parse(String(note.timestamp)) < since)) waiting += 1;
    } else if (note.operation === 'dequeue' || note.operation === 'remove') {
      waiting = Math.max(0, waiting - 1);
    } else if (note.operation === 'popAll') waiting = 0;
    else if (!before) strange += 1;
  };
  return {
    /** A wait begins: what the run wrote since the last one is of before. */
    begin: () => {
      before = true;
      strange = 0;
    },
    hasWord: (): boolean => {
      try {
        const { size } = statSync(file);
        from ??= Math.max(0, size - QUEUE_TAIL);
        if (size < from) return true; // another file by now
        const fd = openSync(file, 'r');
        try {
          while (from < size) {
            const bytes = Buffer.alloc(Math.min(size - from, TAIL));
            const read = readSync(fd, bytes, 0, bytes.length, from);
            if (read === 0) break;
            from += read;
            const lines = (rest + bytes.toString('latin1', 0, read)).split('\n');
            rest = lines.pop() ?? '';
            for (const line of lines) take(line);
          }
        } finally {
          closeSync(fd);
        }
        before = false;
        return waiting + strange > 0;
      } catch {
        return true; // no transcript to tell from: nothing holds the run
      }
    },
  };
}
/** A time just before this Claude Code started (`ps` counts whole seconds and can be slow), 0 if unknown. */
function startOf(claude: number): number {
  const asked = Date.now();
  const start = processStart(claude);
  return start === null ? 0 : start - (Date.now() - asked) - 1_000;
}
/** What each transcript had for its run, from one wait to the next. */
const queues = new Map<string, ReturnType<typeof queueOf>>();

/**
 * Stop hook of a headless run: goes on with what woke it and waits while its own question is open;
 * another's question wakes it too, else two that ask each other both wait.
 */
async function stop({ dir, input }: HookCall, answerMs: number): Promise<HookAnswer> {
  const taken: string[] = [];
  const goOn = (reason: string) => ({
    stdout: `${JSON.stringify({ decision: 'block', reason })}\n`,
    taken,
  });
  const until = Date.now() + leftFor(questionsOf(dir, ''), Date.now(), answerMs);
  const isCommandOver = commandsOf(input);
  for (;;) {
    const asked = wordsIn(dir, ASKED) !== null;
    const words = takeWaking(dir, taken);
    if (words !== null) return goOn(words);
    if (!asked) return {};
    if (Date.now() >= until) {
      // `onebrain mcp` took them away in this moment: its word is in the folder (noAnswer).
      if (!giveUp(dir) && wordsIn(dir, ASKED) === null) continue;
      writeFileSync(join(dir, STATE), 'working\n');
      return goOn(NO_ANSWER);
    }
    // Nobody brings an answer any more, or the run is over or went on.
    if (heldBy(dir) === null || isAlone() || ['working', 'ended'].includes(stateOf(dir) ?? '')) {
      return {};
    }
    if (isCommandOver()) return {}; // and waits on when the turn that starts now has ended
    await sleep(LOOK_MS);
  }
}

/**
 * StopWake: stderr with code 2 starts a turn. It looks once; the shell waits, except on Windows.
 */
async function stopWake({ dir, shell }: HookCall): Promise<HookAnswer> {
  const taken: string[] = [];
  const file = waitOf(process.env.CLAUDE_PID ?? '');
  let missing = 0;
  for (;;) {
    if (isAlone()) return {}; // nobody would see it
    // While another window works, that one gets it.
    const words = stateOf(dir) === 'working' ? null : takeWaking(dir, taken);
    if (words !== null) return { stderr: `${words}\n`, code: 2, taken };
    if (shell === undefined) return {};
    await sleep(LOOK_MS);
    missing = existsSync(dir) ? 0 : missing + 1;
    if (missing > 0) {
      if (missing * LOOK_MS > 4_000) return {};
    } else if (!existsSync(join(dir, file))) {
      writeFileSync(join(dir, file), `${shell}\n`, { mode: 0o600 }); // the folder was made again
    } else if (wordsIn(dir, file) !== shell) return {};
    else if (stateOf(dir) === 'ended') writeFileSync(join(dir, STATE), 'idle\n'); // another window did
  }
}

/** The two hooks at the end of a turn. */
export const wake = (call: HookCall, answerMs = ANSWER_MS): Promise<HookAnswer> =>
  call.event === 'Stop' ? stop(call, answerMs) : stopWake(call);
