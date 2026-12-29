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
  writeFileSync,
} from 'node:fs';
import { uptime } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { ClientName } from '../agents/index.ts';
import { startOf } from '../capture/state.ts';
import { deviceInUse, type Io } from '../client.ts';
import { configDir } from '../config.ts';
import type { AtWork } from './hooks.ts';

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
  /** Of the introduction alone: who else is at work, as its last words name them (atWorkWords). */
  atWork?: AtWork[];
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
  for (const client of namesIn(root).map((name) => join(root, name))) {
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
    try {
      writeFileSync(join(dir, HELD), `${ownName()}\n`, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; // else one was faster
    }
  }
  return heldBy(dir) === process.pid;
}

export function letHoldGo(dir: string): void {
  try {
    rmSync(join(dir, HELD), { force: true });
  } catch {} // it counts for nobody once its process is gone
}

/** The folders beside this one: those of the other sessions of the same client, of a whole week. */
export const foldersBeside = (dir: string): string[] =>
  namesIn(dirname(dir))
    .filter((name) => name !== basename(dir) && PLAIN.test(name))
    .map((name) => join(dirname(dir), name));
/** Those whose line is kept, by a process that may be gone. Each start asks: it opens no file for the others. */
export const heldBeside = (dir: string): string[] =>
  foldersBeside(dir).filter((other) => existsSync(join(other, HELD)));

/**
 * Removes the session's folder. The FIFO in it goes first, and by unlink: after a stat of a FIFO, as
 * rmSync makes one, Node takes the next path it resolves for an import as it is, links and all.
 */
export function dropMail(dir: string): void {
  try {
    unlinkSync(join(dir, 'wake')); // WAKE in wake.ts
  } catch {} // there is none
  removeFolder(dir);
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

/**
 * Removes the folders nothing was written to for `days` days, but none whose line is kept: the clock
 * can be wrong.
 */
export function sweepMail(home: string, days: number): void {
  const before = Date.now() - days * 86_400_000;
  for (const root of [mailRoot(home), asideRoot(home)]) {
    for (const client of namesIn(root)) {
      for (const session of namesIn(join(root, client))) {
        const dir = join(root, client, session);
        // The file of a client that runs: its pointer (moved.ts), or where its next prompt says that
        // it is there while messages are off (off.ts). Without it that client never comes back.
        const pid = /^\.(\d+)$/.exec(session)?.[1];
        if (pid && lives(Number(pid))) continue;
        // A new file sets the folder's time. A hook writes the state into the file that is there.
        const isOld = isOlder(dir, before) && isOlder(join(dir, 'state'), before);
        if (isOld && heldBy(dir) === null) dropMail(dir);
      }
    }
  }
}

/**
 * Removes the messages that came more than `days` days ago and still wait: a window can be open and
 * idle for weeks, and sweepMail leaves its folder. Not the introduction, which counts as from 1970 to
 * be the first (moved.ts): without it the agent would not know its address.
 */
export function dropOldMail(dir: string, days: number): void {
  const before = Date.now() - days * 86_400_000;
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
