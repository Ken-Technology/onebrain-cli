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
 * What wakes an agent, and the files the hooks and `onebrain mcp` tell each other with, beside
 * those of mail.ts:
 *
 *   state   working, idle or ended: the hooks write it, `onebrain mcp` tells the server
 *   task    one line on what the session does
 *   asked   the questions of this agent that wait for their answer, a line each: the name, the
 *           address that was asked, and when in milliseconds. A sub-agent's are in asked-<its id>
 *   wake    a FIFO that the StopWake hook of an idle session reads (hooks.ts)
 *   wait-<process id of a Claude Code>   the id of the shell that waits for this window of the
 *           session. Empty while nobody does: a prompt came, or the session ended there
 *   unconfirmed   the ids of messages the server was not told of yet that they are here, one a line
 *   open-<process id of a Claude Code>   the transcript of a headless run that waits there while
 *           something of its own runs in the background, and under it the last sign of `onebrain mcp`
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
 * How much longer the answers to these are waited for, by who waits since `since`: `answerMs` from
 * the last question on, so that a run which is woken again and again meanwhile does not wait for
 * ever. One without a time, or with one to come (a clock was set back), counts from `since`.
 */
export function leftFor(questions: Question[], since: number, answerMs: number): number {
  const last = Math.max(0, ...questions.map(({ at }) => Math.min(at ?? since, since)));
  return last + answerMs - Date.now();
}

/**
 * The questions an answer is to: the server's own tag at the start of its words names them, with a
 * space between. More than one only when a person answered on the message board.
 */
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
 * Takes the open questions of an agent away, for whoever then tells it that no answer came. True for
 * one caller alone: the hook at the end of its turn and `onebrain mcp` (noAnswer) can both find the
 * time over, and the agent hears it once.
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
 * Tells an agent that stays in its turn that no answer came (DEV-35730). Only the hook at the end of
 * a turn said so, so an asker that worked on heard nothing: one that asked at 06:58:52 was not told
 * by 07:10:40. `onebrain mcp` calls this at each look, for a run that ends when it stops and for
 * every sub-agent: when the time is over it puts the words in the folder as a message, which the
 * hook after the next tool call shows, or the one at the end of the turn where no call came first.
 * The message first, so that no hook finds neither a question nor its end: where a hook then was
 * faster to take the questions away (`taken`), it has told the agent, and the message goes again.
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
 * Our writing end of the FIFO of a folder. Who reads there gets the end of the file when the last
 * such end closes, also when `onebrain mcp` was killed. So it is held for as long as that runs, but
 * for the second after a word: the reader takes its word only at the end of the file.
 *
 * `folder` is the inode of the folder it was opened in, never of the FIFO: after a stat of a FIFO, as
 * rmSync makes one too, Node takes the next path it resolves for an import as it is, links and all.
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

/**
 * Makes the FIFO where an idle agent waits, and holds our end of it. Where that fails, the shell
 * there looks for itself. Not on Windows: what the `mkfifo` of Git makes is a plain file for Node.
 */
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
 * The first thing a look does: ends the wait of a window that waits no more, holds our end again
 * after a word, and lets go of one whose FIFO is gone. Never throws.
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
 * A session can be open in two windows. Each has its own Claude Code and its own shell that waits,
 * and one folder: `state` is what the last hook of either said. This lets go of a shell whose window
 * began a turn or ended, or has a newer one. Where a window was killed, it had no hook for that: its
 * file goes, and when it was the one that worked, the others are idle.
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
 * A headless run with something of its own in the background stays open after its turn, and its
 * StopWake waits there for a message as an idle window does (hooks.ts). `claude -p` takes what
 * Claude Code has for it only once that hook is over: so this ends the wait as soon as the
 * transcript says that something is there, by taking the run's file away and saying a word. It
 * looks when the transcript changes, and at every look of the line where nobody tells of that.
 * Until then it leaves a new sign under the path every few seconds: a shell that finds none for 30
 * seconds waits no more, so an `onebrain mcp` that hangs holds no run. A wait is over too when its
 * shell is gone, when a later one of the same Claude Code waits, and when the session works again.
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
    // A shell empties a file before it writes it. A look in between took a wait that just began for
    // one without a transcript, or one that takes over from an earlier one for nobody's, and by the
    // time it took the file away the shell had written it (DEV-32571). The look after that tells. A
    // prompt and the end of the session, which leave the file of the window empty, set `state` first.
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

/**
 * Says a word to whoever waits, and answers whether somebody did. It never waits. The word is asked
 * for once a reader is known to be there. Of two that wait one gets it, and both go on.
 */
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

/**
 * Lets go of whoever waits, and takes the place away first, so that a hook that is just starting
 * does not wait for a writer that will never come.
 */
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

/**
 * The folder has another name now, after a /clear say. Who waits there waits for the session of
 * before, and goes. A FIFO that is made at the old name after this is a new one.
 */
export function moveWake(from: string, to: string): void {
  const end = ends.get(from);
  if (!end) return;
  ends.delete(from);
  release(to);
  ends.set(to, end);
  knock(to, () => 'q');
}

/**
 * Takes the messages that wake out, for an agent that starts on them now, and the introduction when
 * it still waits. None when another hook was faster. `taken`: takeMail.
 */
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
 * The address of the orchestrator a message is from: the server's own tag says it. A sub-agent's is
 * the session it runs in. Null when it is from anybody else.
 */
export function fromOrchestrator(dir: string, { agent, show }: Mail): string | null {
  const card = readCard(dir);
  const above = agent === '' ? card?.orchestrator : card?.address;
  return above && show.startsWith(`<onebrain-message from="${above} (`) ? above : null;
}

/**
 * Whether the client that started this hook is gone: it was killed, and nobody hears us. One of
 * another client can have CLAUDE_PID too, of a Claude Code around it (client-hooks.ts).
 */
export function isAlone(): boolean {
  const pid = Number(process.env.ONEBRAIN_CLIENT_PID ?? process.env.CLAUDE_PID);
  return pid > 0 && !lives(pid);
}

/** How much of the end of a transcript is read at first: what a turn that just ended left. */
const TAIL = 256 * 1024;

/**
 * Tells whether something this run started in the background is over, by Claude Code's own note in
 * the transcript. `claude -p` goes on with that by itself, but only once its Stop hook is over. That
 * note is not documented: without it, the run goes on when its answer comes, or after 10 minutes.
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
 * Tells whether Claude Code has something for a run that the run did not take yet: a command of its
 * own in the background that is over, a prompt, a timer that fired. It notes each in the transcript
 * when it comes (`enqueue`) and when the run takes it, a line each and one at a time: `dequeue`
 * where a turn starts on it, `remove` where it is handed to a turn that runs (2.1.358, both seen),
 * and `popAll` where the queue is emptied (not seen here). It takes none while a hook of the run's
 * last stop still runs. So one that came in the
 * moment before that hook started counts as well.
 *
 * It is read on from one wait to the next, so that a note that came in the middle of a long turn
 * counts however much the run wrote after it. At the first wait the last 4 MB are read. What came
 * before `since` is of a Claude Code that was stopped with it and is continued now (`--resume`):
 * nobody takes that any more, and it must not keep the run from waiting.
 *
 * Not documented, as the note of `commandsOf`. So what the transcript gets while the run waits and
 * this cannot place counts too: a line that is no JSON, a word of the queue it does not know, and a
 * kind of line the transcript did not have before. A Claude Code that notes these another way then
 * ends the wait with the first of them, and the run hears a message at its next turn, as before
 * this. While a run waits Claude Code writes nothing else there, and what its hooks said, which it
 * writes behind the note, is of a kind every transcript has.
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
/**
 * A time this Claude Code had not started at yet, and 0 where nobody can tell: `ps` counts whole
 * seconds, and takes its time on a machine that is busy.
 */
function startOf(claude: number): number {
  const asked = Date.now();
  const start = processStart(claude);
  return start === null ? 0 : start - (Date.now() - asked) - 1_000;
}
/** What each transcript had for its run, from one wait to the next. */
const queues = new Map<string, ReturnType<typeof queueOf>>();

/**
 * The Stop hook of a headless run, which ends for good when it stops: goes on with what woke it, and
 * waits for that while a question of its own is open. Another agent's question wakes it too: two
 * that ask each other would else both wait. It answers, stops again, and waits on. A run that stays
 * open for a command of its own hears a question without one of its own too, in StopWake (hooks.ts).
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
 * StopWake. What it prints on stderr with code 2 starts a new turn. It looks once: a shell does the
 * waiting (hooks.ts). On Windows, where `shell` says who waits, it goes on as that shell would.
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
