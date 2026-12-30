import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { uptime } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import type { ClientName } from '../agents/index.ts';
import { startOf } from '../capture/state.ts';
import { deviceInUse, type Io } from '../client.ts';
import { configDir } from '../config.ts';

/**
 * The mail of one session on this machine (DEV-33599): the process that holds the open line puts a
 * message in, and a hook after a tool call takes it out to show it. They know nothing of each other,
 * so every step here is one rename or one remove, which only one process can win.
 *
 *   ~/.config/onebrain/mail/<client>/<session>/
 *     in/<sentAt as digits>-<id>.json   the messages that wait
 *     <time>-<uuid>.taken               one that a hook took and has not shown yet
 *     new                               there while any message is: what a hook looks for first
 *     new-<agent>                       there while one for this agent is; new- is the session's
 *     card.json                         what the session and its sub-agents are called
 *     held                              the `onebrain mcp` that keeps its line, as `nameOf` says it
 */
export type Mail = {
  id: string;
  to: string;
  agent: string;
  kind: 'note' | 'question' | 'answer' | 'notice';
  wake: boolean;
  show: string;
  sentAt: string;
};

/** The name of the empty file that is there while any message is. A hook tests for it in the shell and starts Node only then. */
export const FLAG = 'new';
/** The same for the messages of one agent, '' being the session: another agent's start no Node. */
export const flagOf = (agent: string): string => `${FLAG}-${agent}`;
const IN = 'in';
const CARD = 'card.json';
/** The name of the file that is in a folder while an `onebrain mcp` keeps its line. */
const HELD = 'held';
const TAKEN = '.taken';
/** An id that may be a part of a path. */
const PLAIN = /^[A-Za-z0-9_-]{1,200}$/;

const mailRoot = (home: string) => join(configDir(home), 'mail');
/**
 * Where the folders are while messages are off, with what was not shown yet: the server counts that as
 * delivered. No hook looks for a folder there, so nothing is shown and nothing more is started.
 */
export const asideRoot = (home: string): string => `${mailRoot(home)}-off`;
/** The place of a session's folder there. */
const asideOf = (dir: string): string => {
  const client = dirname(dir);
  return join(`${dirname(client)}-off`, basename(client), basename(dir));
};
/** The ids that are in the folder and the server was not told of. */
export const UNCONFIRMED = 'unconfirmed';
/** How long a folder stays after nothing was written to it, and a message in one that is open. */
export const KEEP_DAYS = 7;
const DAY_MS = 86_400_000;
const HOUR_MS = 60 * 60_000;
const flag = (dir: string, name: string) => writeFileSync(join(dir, name), '', { mode: 0o600 });
/** Whether an id may be a part of a file's name: a session's, a message's or a sub-agent's. */
export const isPlain = (id: string): boolean => PLAIN.test(id);

/** `<config folder>/mail/<client>/<session>`, or null for a session id that is no plain name (`^[A-Za-z0-9_-]{1,200}$`). */
export function mailDir(home: string, client: ClientName, session: string): string | null {
  return isPlain(session) ? join(mailRoot(home), client, session) : null;
}

/**
 * Makes the folder of all sessions of a client: messages are on here, and its hooks are in its
 * settings. While there is none, each hook ends at its first test, and no session gets a folder.
 */
export function makeMail(home: string, client: ClientName): void {
  mkdirSync(join(mailRoot(home), client), { recursive: true, mode: 0o700 });
}

/**
 * Messages are off: puts what is left of them on this machine aside, but for a session whose line is
 * kept. That one hears it too, and the last to go takes the folders of all sessions along. With a key
 * from its environment a session can be in another workspace than the machine: then only `own` goes.
 * Each session brings its own back once they are on again (bringBack).
 */
export function forgetMail(options: Pick<Io, 'env' | 'home'>, own: string | null = null): void {
  const root = mailRoot(options.home);
  if (existsSync(asideRoot(options.home))) sweepMail(options.home, KEEP_DAYS);
  if (!existsSync(root)) return;
  if (!deviceInUse(options)) {
    if (own && heldBy(own) === null) putAside(own);
    return;
  }
  drop(join(root, KEPT)); // whoever keeps a folder on notes it again
  for (const client of clientsIn(root).map((name) => join(root, name))) {
    for (const name of namesIn(client)) {
      const dir = join(client, name);
      if (heldBy(dir) !== null) continue;
      if (namesIn(dir).length > 0) putAside(dir);
      else dropMail(dir); // or it is a file beside the folders
    }
  }
  for (const dir of [...namesIn(root).map((client) => join(root, client)), root]) {
    try {
      rmdirSync(dir); // only an empty one goes
    } catch {}
  }
}

/** Puts the folder of a session aside, as messages are off. */
export function putAside(dir: string): void {
  if (existsSync(dir)) moveInto(dir, asideOf(dir));
}

/**
 * Brings the folder of a session back from there, under the name `dir`. What its hooks made at that
 * name since then stays, and what waited is added. Answers whether there was one.
 */
export function bringBack(dir: string, before = dir): boolean {
  const from = asideOf(before);
  if (!existsSync(from)) return false;
  moveInto(from, dir);
  for (const empty of [dirname(from), dirname(dirname(from))]) {
    try {
      rmdirSync(empty);
    } catch {} // others wait there
  }
  return true;
}

function moveInto(from: string, to: string): void {
  try {
    unlinkSync(join(from, 'wake')); // as in dropMail
  } catch {} // there is none
  letHoldGo(from);
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  if (!existsSync(to)) {
    renameSync(from, to);
    return;
  }
  mkdirSync(join(to, IN), { recursive: true, mode: 0o700 });
  // The messages first: a flag says that they are there.
  for (const file of waiting(from)) renameSync(file, join(to, IN, basename(file)));
  const ids = textOf(join(from, UNCONFIRMED));
  if (ids) appendFileSync(join(to, UNCONFIRMED), ids, { mode: 0o600 });
  for (const name of namesIn(from)) {
    if (!existsSync(join(to, name))) renameSync(join(from, name), join(to, name));
  }
  dropMail(from);
}

/**
 * Puts one message in, whole or not at all (a temporary file, then a rename), and then the flags. The
 * same id twice is one message. `isThere`: only while the folder is: one that went is not made again.
 */
export function putMail(dir: string, mail: Mail, isThere = false): void {
  if (!isPlain(mail.id)) throw new Error('A message id is a plain name');
  if (mail.agent !== '' && !isPlain(mail.agent)) throw new Error('An agent id is a plain name');
  if (!isThere || !existsSync(join(dir, IN)))
    mkdirSync(join(dir, IN), { recursive: !isThere, mode: 0o700 });
  // A name says one thing for good (`wakes`): what a sub-agent left to its session gets another.
  const whose = mail.agent === '' ? '' : '.sub';
  const name = join(IN, `${mail.sentAt.replace(/\D/g, '')}-${mail.id}${whose}.json`);
  writeWhole(dir, name, JSON.stringify(mail));
  // Last: a reader takes a flag away before it looks, so it sees this message or leaves the flag.
  // `new` after the agent's own: who finds the first looks for the second.
  flag(dir, flagOf(mail.agent));
  flag(dir, FLAG);
  // A hook that was looking already has it: the flags came after it and may be for nothing.
  if (!existsSync(join(dir, name))) settleBoth(dir, mail.agent);
}

/**
 * Leaves a flag exactly when something waits for it. It looks again after it set one: another call
 * can have taken that message meanwhile, and nobody else would take the flag away.
 */
function settle(dir: string, name: string, waits: () => boolean): void {
  do {
    rmSync(join(dir, name), { force: true });
    if (!waits()) return;
    flag(dir, name);
  } while (!waits());
}

/**
 * Takes the messages for `agent` ('' is the session itself) out, oldest first. Two calls at once
 * never both get one. With `held` their files stay, and are named there, for the caller to remove
 * once the messages are shown: what is killed before that loses none (mendMail).
 */
export function takeMail(
  dir: string,
  agent: string,
  only: (mail: Mail) => boolean = () => true,
  held?: string[],
): Mail[] {
  // First: a second hook of this agent finds nothing to do, and what arrives brings its own flags.
  for (const name of [FLAG, flagOf(agent)]) rmSync(join(dir, name), { force: true });
  const taken: Mail[] = [];
  for (const file of waiting(dir)) {
    const seen = readMail(file);
    // Looked at where it is, so that whoever it is for never misses it.
    if (!seen || seen.agent !== agent || !only(seen)) continue;
    const mine = join(dir, `${Date.now()}-${randomUUID()}${TAKEN}`);
    try {
      renameSync(file, mine);
    } catch {
      continue; // another call has it, or it still waits
    }
    const mail = readMail(mine);
    if (held) held.push(mine);
    else rmSync(mine, { force: true });
    if (mail) taken.push(mail);
  }
  settleBoth(dir, agent);
  return taken;
}

/** Takes away what takeMail held, once it is shown: messages can have gone off meanwhile (putAside). */
export function dropShown(files: string[] = []): void {
  for (const file of files.flatMap((one) => [one, join(asideOf(dirname(one)), basename(one))])) {
    try {
      rmSync(file, { force: true });
    } catch {} // what is printed is shown, and the hook still has to say so
  }
}

/**
 * Puts back what a hook took `ms` ago and did not show, and the flags when nothing happened here for
 * as long and messages wait without them: that hook was killed.
 */
export function mendMail(dir: string, ms: number): void {
  const before = Date.now() - ms;
  for (const name of namesIn(dir).filter((one) => one.endsWith(TAKEN))) {
    if (Number.parseInt(name, 10) > before) continue;
    const mail = readMail(join(dir, name));
    if (mail) putMail(dir, mail);
    rmSync(join(dir, name), { force: true });
  }
  // A hook at work took the flags a moment ago, which set the folder's time.
  if (statSync(dir).mtimeMs > before) return;
  for (const agent of agentsWithMail(dir)) {
    for (const name of [flagOf(agent), FLAG]) if (!existsSync(join(dir, name))) flag(dir, name);
  }
}

function settleBoth(dir: string, agent: string): void {
  settle(dir, flagOf(agent), () => peekMail(dir, agent).length > 0);
  settle(dir, FLAG, () => waiting(dir).length > 0);
}

/** The agents something waits for, '' being the session. */
export const agentsWithMail = (dir: string): Set<string> =>
  new Set(waiting(dir).flatMap((file) => readMail(file)?.agent ?? []));

/** Whether a message starts its session when that is idle, by the name of its file. */
const starts = new Map<string, boolean>();

/**
 * Whether a message is there that starts an idle agent. It reads each message once: `onebrain mcp`
 * asks with every one that comes, and 1,000 can wait.
 */
export function wakes(dir: string): boolean {
  const files = waiting(dir);
  if (starts.size > 2 * files.length + 100) starts.clear(); // of messages that are gone
  return files.some((file) => {
    const known = starts.get(basename(file));
    if (known !== undefined) return known;
    const mail = readMail(file);
    if (mail) starts.set(basename(file), mail.agent === '' && mail.wake);
    return mail?.agent === '' && mail.wake;
  });
}

/** What is there for `agent`, left where it is. */
export function peekMail(dir: string, agent: string): Mail[] {
  return waiting(dir)
    .map(readMail)
    .filter((mail) => mail !== null)
    .filter((mail) => mail.agent === agent);
}

/** What the session is called, for hooks that run in other processes. */
export type Card = {
  address: string;
  orchestrator: string | null;
  /** the client's id of a sub-agent to its address */
  agents: Record<string, string>;
};

export function writeCard(dir: string, card: Card): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeWhole(dir, CARD, JSON.stringify(card));
}

export function readCard(dir: string): Card | null {
  const card = parsed(textOf(join(dir, CARD))) as Card | null;
  return typeof card?.address === 'string' && typeof card.agents === 'object' && card.agents
    ? card
    : null;
}

/** Whether there is a process of this id. On Linux one that ended can stay in the list for a while. */
export function lives(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 only asks
    return process.platform !== 'linux' || startOf(pid) !== 'ended';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'; // another user's
  }
}

/** This process, once it was asked for: `ps` takes a moment. */
let own: string | undefined;
const ownName = () => (own ??= nameOf(process.pid));
/** What `ps` said on macOS, which takes a moment, and when. */
const said = new Map<number, { at: number; name: string }>();

/**
 * A process as a file names it: its id and when it started. The system gives an id out again, after a
 * restart of the machine most of all, so the id alone can be somebody else's. On Windows it is alone.
 */
export function nameOf(pid: number): string {
  const start = startOf(pid)?.replace(/\s+/g, '_');
  return start ? `${pid} ${start}` : `${pid}`;
}

/** The process a file names so, while it lives. */
export function named(name: string | null | undefined): number | null {
  const pid = Number((name ?? '').trim().split(' ')[0]);
  if (!(pid > 0)) return null;
  const [, start] = (name as string).trim().split(' ');
  if (start === undefined) return lives(pid) ? pid : null;
  if (pid === process.pid) return name?.trim() === ownName() ? pid : null;
  if (!lives(pid)) return null;
  let now = said.get(pid);
  if (process.platform !== 'darwin' || !now || Date.now() - now.at > 60_000) {
    now = { at: Date.now(), name: nameOf(pid) };
    said.set(pid, now);
  }
  // Without a start in it, the system did not say it this time.
  return now.name === name?.trim() || !now.name.includes(' ') ? pid : null;
}

/** The process that keeps the line of the session, while it lives. */
export function heldBy(dir: string): number | null {
  const file = join(dir, HELD);
  const name = textOf(file);
  const pid = named(name);
  if (pid === null || name?.trim().includes(' ')) return pid;
  // Windows says no start: a file from before the machine's own is of a process that is gone.
  const since = statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  return since < Date.now() - uptime() * 1000 - 60_000 ? null : pid;
}

/** Whether this process keeps the line from now on. Not while another one that lives does. */
export function takeHold(dir: string): boolean {
  if (heldBy(dir) === null) {
    letHoldGo(dir); // of one that is gone
    noteOwn(dir);
    try {
      writeFileSync(join(dir, HELD), `${ownName()}\n`, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      unnote(dir);
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; // else one was faster
    }
    noteAgain(dir); // one that looked before there was a `held` can have removed the note
  }
  return heldBy(dir) === process.pid;
}

export function letHoldGo(dir: string): void {
  const pid = pidIn(dir);
  try {
    rmSync(join(dir, HELD), { force: true });
    unnote(dir, pid);
  } catch {} // it counts for nobody once its process is gone
  unnote(dir);
}

/** When the process that keeps the line took hold of the folder. */
export const heldSince = (dir: string): number =>
  statSync(join(dir, HELD), { throwIfNoEntry: false })?.mtimeMs ?? Number.NaN;

/**
 * Which folders are kept, without a look at each one of a week (DEV-35560): with 300 sessions an hour
 * a machine has 50,000, and every start and most commands looked at them all. Beside the clients:
 *
 *   .kept/<pid>.<client>.<session>  that folder has a `held` of this process. It holds what `held`
 *                                   does, and is there from before that file until after it
 *   .kept/.<uuid>                   a mark: an empty folder that looks as old as 1970
 *   .kept/all                       the mark of the last look at every folder, and when that was
 *   .kept/old                       when a start last removed what is old everywhere, and what gets
 *                                   old in the hour after that (sweepDue)
 *
 * An `onebrain mcp` from before this writes no note. But since there is a `held`, each one that took
 * hold of a folder removes right after it what is old in here (`settle` in line.ts), and so the mark.
 * While the mark that `all` names is there, the notes name every folder with a `held`. In any doubt
 * whoever asks looks at every folder, as all did before, and that makes the notes whole again: the
 * mark is gone or two hours old, a process that runs does not keep the folder of its note (an older
 * one gave it another name), somebody who can take hold could not write here, or a file cannot be read.
 * Another user than the one `mail` belongs to (`sudo claude`) always does: it sees other folders. And
 * once an hour a start does, a second after it took hold, when nobody waits for it (sweepDue).
 *
 * A note says what a file says, and never that its process runs: whoever asks may not see that
 * process, as from a container that shares the home. So it goes with its `held`, by the same hand.
 *
 * Nothing in here stops who asks: what goes wrong leaves it with a look at every folder.
 *
 * What stays open: nobody who goes by the notes sees an older one between its hold and the removal of
 * the mark, a second at 20,000 folders. A start in that second finds it at its next look (`giveUpId`
 * in line.ts). Nor one that takes hold again without that removal, as all of `mail` was removed under
 * it: the look of the next hour notes that one, or the next one at all after two.
 */
const KEPT = '.kept';
const ALL = 'all';
const OLD = 'old';
const NOTE = /^(\d+)\.([\w-]+)\.([\w-]{1,200})$/;
const MARK = /^\.[\w-]+$/;
/** ONEBRAIN_MAIL_INDEX=0: each start and command looks at every folder, as before there were notes. */
export const byNotes = (): boolean => process.env.ONEBRAIN_MAIL_INDEX !== '0';

/** The folder `mail` that a session's folder is in. */
const rootOf = (dir: string) => dirname(dirname(dir));
const noteOf = (dir: string, pid: number | string) =>
  join(rootOf(dir), KEPT, `${pid}.${basename(dirname(dir))}.${basename(dir)}`);
/** The id of the process that a `held` or a note names, which may be gone. */
const pidOf = (text: string | null) => /^[1-9]\d*/.exec(text ?? '')?.[0];
const pidIn = (dir: string) => pidOf(textOf(join(dir, HELD)));
const drop = (path: string) => {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {} // a later look at every folder tries again
};
const isLately = (at: unknown, ms = HOUR_MS): boolean =>
  typeof at === 'number' && Math.abs(Date.now() - at) <= ms;
/** Whether what went wrong can hide a folder. What this user may not see, it never sees. */
const isDoubt = (error: unknown): boolean =>
  !['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '');

const user = () => process.getuid?.() ?? 0;
/** Not where `mail` is gone: that is over (`onebrain disconnect`), and stays gone. */
function makeKept(root: string): void {
  if (statSync(root).uid === user()) mkdirSync(join(root, KEPT), { recursive: true, mode: 0o700 });
}
/** Whether we go by notes, and all who can take hold of a folder can write one, and take the mark away. */
function isForAll(root: string): boolean {
  const [mail, kept] = [statSync(root), statSync(join(root, KEPT))];
  if (mail.uid !== user() || kept.uid !== user()) return false;
  return (mail.mode & ~kept.mode & 0o222) === 0;
}

/** Notes what the `held` of a folder says. Answers whether it could: nobody goes by notes that lack one. */
function note(dir: string, held: string): boolean {
  const file = noteOf(dir, held.split(' ')[0] as string);
  try {
    writeFileSync(file, `${held}\n`, { mode: 0o600 });
    return true;
  } catch {
    drop(join(dirname(file), ALL));
    return false;
  }
}

function noteOwn(dir: string): void {
  try {
    if (statSync(rootOf(dir)).uid !== user()) return;
    makeKept(rootOf(dir));
  } catch {} // then `note` cannot write either
  note(dir, ownName());
}

/** A process, or else this one, does not keep a folder, or not under this name any more. */
export function unnote(dir: string, pid: number | string | undefined = process.pid): void {
  drop(noteOf(dir, pid));
}

/** Notes a folder that this process keeps where nothing says so: it has another name since, say. */
export function noteAgain(dir: string): void {
  if (!existsSync(noteOf(dir, process.pid)) && pidIn(dir) === `${process.pid}`) noteOwn(dir);
}

/** The mark while the notes count, and null when they do not: `ms` after the last look, say. */
function markIn(root: string, ms = 2 * HOUR_MS): string | null {
  const last = parsed(textOf(join(root, KEPT, ALL))) as Record<string, unknown> | null;
  const { mark, at } = last ?? {};
  if (typeof mark !== 'string' || !MARK.test(mark) || !isLately(at, ms)) return null;
  return existsSync(join(root, KEPT, mark)) && isForAll(root) ? mark : null;
}

/** A new mark. It comes before the look, so an older `onebrain mcp` that takes hold meanwhile removes it. */
function newMark(root: string): string | null {
  makeKept(root);
  if (!isForAll(root)) return null;
  const mark = `.${randomUUID()}`;
  const path = join(root, KEPT, mark);
  mkdirSync(path, { mode: 0o700 });
  utimesSync(path, 1, 1);
  return mark;
}

/** Whether the system knows a process of this id here, be it one that ended. */
function isSeen(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The folders with a `held` that the notes name, or null where one may be missing. */
function noted(root: string): string[] | null {
  // First: whoever takes hold after this looks after us, and sees ours.
  if (markIn(root) === null) return null;
  const folders: string[] = [];
  for (const name of readdirSync(join(root, KEPT))) {
    const [, pid, client = '', session = ''] = NOTE.exec(name) ?? [];
    // One that we do not see keeps no line for us, as `heldBy` has it. Its note is not ours to remove.
    if (pid === undefined || !isSeen(Number(pid))) continue;
    const dir = join(root, client, session);
    if (pidIn(dir) === pid) {
      folders.push(dir);
      continue;
    }
    const text = textOf(join(root, KEPT, name));
    // Gone just now: the folder may have another name, with a note that came after we read them. And
    // one that is being written says nothing yet.
    if (text === null || named(text.trim() || pid) !== null) return null;
  }
  return folders;
}

/**
 * Looks at every folder, and makes the notes whole. Answers those with a `held`: of `client` also where
 * the list of all clients cannot be read. `ms`: an older look than this one is done again.
 */
function lookAtAll(root: string, client = 'claude-code', ms?: number): string[] {
  let mark: string | null = null;
  let isNew = false;
  let before: string[] = [];
  try {
    mark = markIn(root, ms);
    isNew = mark === null;
    mark ??= newMark(root);
    before = readdirSync(join(root, KEPT)).filter((name) => name !== mark);
  } catch {
    mark = null; // nothing can be noted here
  }
  let isWhole = true;
  const orElse = <T>(look: () => T, none: T): T => {
    try {
      return look();
    } catch (error) {
      isWhole &&= !isDoubt(error);
      return none;
    }
  };
  const isHeld = (dir: string) =>
    statSync(join(dir, HELD), { throwIfNoEntry: false }) !== undefined;
  const clients = new Set([client, ...orElse(() => readdirSync(root), [])]);
  clients.delete(KEPT);
  const folders = [...clients]
    .flatMap((one) =>
      orElse(() => readdirSync(join(root, one)), []).map((name) => join(root, one, name)),
    )
    .filter((dir) => orElse(() => isHeld(dir), false));
  if (mark === null) return folders;
  try {
    isWhole = noteAll(root, folders, before) && isWhole;
    // Of many that look at once the first one's counts: a second one would have the others look again.
    if (isNew && isWhole && markIn(root, ms) === null) {
      writeWhole(join(root, KEPT), ALL, JSON.stringify({ mark, at: Date.now() }));
      isNew = false;
    }
  } catch {} // as without a mark
  if (isNew) drop(join(root, KEPT, mark));
  return folders;
}

/** Has a note for each of these folders, which are all with a `held`. Answers whether it could. */
function noteAll(root: string, folders: string[], before: string[]): boolean {
  const kept = join(root, KEPT);
  const rest = new Set(before);
  const keepers = new Set<string>();
  let isWhole = true;
  for (const dir of folders) {
    let held = '';
    try {
      held = readFileSync(join(dir, HELD), 'utf8').trim();
    } catch (error) {
      isWhole &&= !isDoubt(error);
    }
    const pid = pidOf(held);
    if (pid === undefined) continue; // it went just now, or is being written
    keepers.add(held);
    if (!rest.delete(basename(noteOf(dir, pid)))) isWhole = note(dir, held) && isWhole;
  }
  const isOld = (name: string, ms: number) => {
    const { ctimeMs } = statSync(join(kept, name), { throwIfNoEntry: false }) ?? {};
    return ctimeMs !== undefined && Date.now() - ctimeMs > ms;
  };
  for (const name of rest) {
    const [, pid, client = '', session = ''] = NOTE.exec(name) ?? [];
    if (pid === undefined) {
      // The mark of an earlier look, or what one that was killed left.
      if (![ALL, OLD].includes(name) && isOld(name, HOUR_MS)) drop(join(kept, name));
      continue;
    }
    // Its folder has no such `held`. The note goes where its process was found with another folder.
    // Else it stays while that process runs, and has the next one look again: the folder may have got
    // another name while we looked. One of a process that we do not see stays as long as a folder does.
    const text = textOf(join(kept, name))?.trim() || pid;
    const isGone = () => named(text) === null && isOld(name, KEEP_DAYS * DAY_MS);
    if (!keepers.has(text) && !isGone()) continue;
    drop(join(kept, name));
    const dir = join(root, client, session);
    if (pidIn(dir) === pid) isWhole = note(dir, text) && isWhole; // it took hold just now
  }
  return isWhole;
}

/** Folders of all clients, among them each one whose line is kept. */
export function maybeKept(dir: string): string[] {
  const root = rootOf(dir);
  if (!byNotes()) return foldersIn(root);
  try {
    const folders = noted(root);
    if (folders !== null) return folders;
  } catch {} // a note or the list of them cannot be read
  return lookAtAll(root, basename(dirname(dir)));
}

/** The folders beside this one: those of the other sessions of the same client, of a whole week. */
export const foldersBeside = (dir: string): string[] =>
  namesIn(dirname(dir))
    .filter((name) => name !== basename(dir) && PLAIN.test(name))
    .map((name) => join(dirname(dir), name));
/** Those whose line is kept, by a process that may be gone. Each start asks. */
export const heldBeside = (dir: string): string[] =>
  byNotes()
    ? maybeKept(dir).filter((other) => other !== dir && dirname(other) === dirname(dir))
    : foldersBeside(dir).filter((other) => existsSync(join(other, HELD)));

/**
 * Removes the session's folder. The FIFO in it goes first, and by unlink: after a stat of a FIFO, as
 * rmSync makes one, Node takes the next path it resolves for an import as it is, links and all.
 */
export function dropMail(dir: string): void {
  const pid = pidIn(dir);
  try {
    unlinkSync(join(dir, 'wake')); // WAKE in wake.ts
  } catch {} // there is none
  removeFolder(dir);
  unnote(dir, pid);
}

/**
 * Removes a folder that the hooks of an open session may still write to. A file that gets another
 * name while the folder is emptied is still there at its end, "ENOTEMPTY", as when a sub-agent ends
 * then. `maxRetries` tries only the folder itself again and never looks what came into it, so this
 * starts over (DEV-32571).
 */
export function removeFolder(dir: string): void {
  for (let tries = 0; tries < 3; tries += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {}
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

/** Whether nothing was written to a file or folder since then, or it is gone. */
const isOlder = (path: string, than: number): boolean =>
  (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) < than;

/** Every folder of every client in `mail`, and the files beside them. */
const foldersIn = (root: string): string[] =>
  clientsIn(root).flatMap((client) =>
    namesIn(join(root, client)).map((name) => join(root, client, name)),
  );
const clientsIn = (root: string) => namesIn(root).filter((client) => client !== KEPT);

/** Removes a folder that nothing was written to since then. Answers whether it is gone. */
function dropOld(dir: string, before: number): boolean {
  // The file of a client that runs: its pointer (moved.ts), or where its next prompt says that
  // it is there while messages are off (off.ts). Without it that client never comes back.
  const pid = /^\.(\d+)$/.exec(basename(dir))?.[1];
  if (pid && lives(Number(pid))) return false;
  if (!isUntouched(dir, before) || heldBy(dir) !== null) return false;
  dropMail(dir);
  return true;
}
/** A new file sets the folder's time. A hook writes the state into the file that is there. */
const isUntouched = (dir: string, since: number) =>
  isOlder(dir, since) && isOlder(join(dir, 'state'), since);

/**
 * Removes the folders nothing was written to for `days` days, but none whose line is kept: the clock
 * can be wrong.
 */
export function sweepMail(home: string, days: number): void {
  sweep(mailRoot(home), days);
}

/**
 * The same, and answers what will be as old within the hour, as paths beside `mail`. The first folder
 * that cannot be removed ends it: whoever calls this hears that.
 */
function sweep(root: string, days: number): string[] {
  const before = Date.now() - days * DAY_MS;
  const due: string[] = [];
  for (const dir of [root, `${root}-off`].flatMap(foldersIn)) {
    let isNear = true;
    try {
      isNear = isUntouched(dir, before + HOUR_MS);
    } catch {} // it cannot be read: that matters once it is old
    if (isNear && !dropOld(dir, before)) due.push(relative(dirname(root), dir));
  }
  return due;
}
/** What such a path is. Any other name waits for the next look at every folder. */
const DUE = /^mail(?:-off)?[\\/][\w-]+[\\/](?!\.{1,2}$)[\w.-]+$/;

/** Looks at every folder again an hour after the last look, where the notes count at all. */
function lookEachHour(root: string): void {
  try {
    if (markIn(root) !== null && markIn(root, HOUR_MS) === null)
      lookAtAll(root, undefined, HOUR_MS);
  } catch {} // then the next one who asks does
}

/**
 * What a start removes: all that sweepMail would after KEEP_DAYS. In the hour after one took that
 * away it goes by what that one said will get old, as nothing else can have.
 */
export function sweepDue(home: string): void {
  const root = mailRoot(home);
  const now = Date.now();
  const last = parsed(textOf(join(root, KEPT, OLD))) as { at?: unknown; due?: unknown } | null;
  if (byNotes()) lookEachHour(root);
  if (!byNotes()) sweepMail(home, KEEP_DAYS);
  else if (isLately(last?.at) && Array.isArray(last?.due)) {
    for (const name of last.due) {
      if (typeof name !== 'string' || !DUE.test(name)) continue;
      dropOld(join(dirname(root), name), now - KEEP_DAYS * DAY_MS);
    }
  } else {
    const due = sweep(root, KEEP_DAYS);
    try {
      makeKept(root);
      writeWhole(join(root, KEPT), OLD, JSON.stringify({ at: now, due }));
    } catch {} // then the next start looks at every folder too
  }
}

/**
 * Removes the messages that came more than `days` days ago and still wait: a window can be open and
 * idle for weeks, and sweepMail leaves its folder. Not the introduction, which counts as from 1970 to
 * be the first (moved.ts): without it the agent would not know its address.
 */
export function dropOldMail(dir: string, days: number): void {
  const before = Date.now() - days * DAY_MS;
  const since = new Date(before).toISOString().replace(/\D/g, '');
  for (const file of waiting(dir)) {
    if (basename(file) >= since) return; // sent since then, as all after it
    if (!basename(file).startsWith('1970') && isOlder(file, before)) rmSync(file, { force: true });
  }
}

/** Writes a temporary file in `dir` and renames it to `name`, so a reader never finds half of it. */
export function writeWhole(dir: string, name: string, text: string): void {
  const beside = join(dir, `${randomUUID()}.tmp`);
  try {
    writeFileSync(beside, text, { mode: 0o600 });
    renameSync(beside, join(dir, name));
  } catch (error) {
    rmSync(beside, { force: true });
    throw error;
  }
}

/** The names in a folder, sorted. None when it is not there, or is no folder. */
export function namesIn(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** The files of the waiting messages, oldest first. */
const waiting = (dir: string) =>
  namesIn(join(dir, IN))
    .filter((name) => name.endsWith('.json'))
    .map((name) => join(dir, IN, name));

function textOf(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function parsed(text: string | null): unknown {
  try {
    return text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/** A message's file, or null: another call took it meanwhile, or it is damaged and removed. */
function readMail(file: string): Mail | null {
  const text = textOf(file);
  if (text === null) return null;
  const mail = parsed(text) as Mail | null;
  const whole =
    typeof mail?.wake === 'boolean' &&
    [mail.id, mail.to, mail.agent, mail.kind, mail.show, mail.sentAt].every(
      (value) => typeof value === 'string',
    );
  if (whole) return mail;
  rmSync(file, { force: true });
  return null;
}
