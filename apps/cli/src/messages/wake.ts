import { execFile } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { HookAnswer, HookCall } from './hooks.ts';
import { heldBy, lives, type Mail, namesIn, peekMail, putMail, readCard, wakes } from './mail.ts';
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

/** A small file of the folder, without the space around its text; null when it is not there or empty. */
export function wordsIn(dir: string, name: string): string | null {
  try {
    return readFileSync(join(dir, name), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** Null too while a hook is writing it. */
export function stateOf(dir: string): State | null {
  const word = wordsIn(dir, STATE) ?? '';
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
 * The Stop hook of a headless run, which ends for good when it stops: goes on with what woke it, and
 * waits for that while a question of its own is open. Another agent's question wakes it too: two
 * that ask each other would else both wait. It answers, stops again, and waits on.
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
      rmSync(join(dir, ASKED), { force: true });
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
