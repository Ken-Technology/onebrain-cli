import { randomUUID } from 'node:crypto';
import {
  existsSync,
  type FSWatcher,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  type Stats,
  statfsSync,
  statSync,
  utimesSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { hostname, uptime } from 'node:os';
import { basename, join, sep } from 'node:path';
import { configDir, ensureConfigDir } from '../config.ts';
import type { Origin } from './origin.ts';
import { type Connection, type Held, heldIn, openFrom, overFile, readConnection } from './place.ts';
import { readRefusal } from './refusal.ts';
import { sessionStart } from './start.ts';
import { isOff } from './switch.ts';
import { readTail } from './tail.ts';
import { liveFile, sessionFile, type Target } from './target.ts';

export { saveStopped } from './refusal.ts';

/**
 * What this machine knows of each session it captures: one small file per transcript under
 * ~/.config/onebrain/sessions. A hook registers a session and is gone; the one sender of its
 * target (sync.ts) notes in the same file how far the server has it.
 */
export type SessionState = {
  client: string;
  sessionId: string;
  path: string;
  cwd: string | null;
  /**
   * Every folder a hook or its transcript ever named, each asked while it was there, and by its real
   * path too: a Cursor window may have more than the one it is filed by, and close one while the
   * session goes on. What was found then holds once the folder is gone, as a deleted worktree is.
   */
  folders?: string[] | undefined;
  /** Where it goes and as whom (target.ts), as its last hook ran. None: noted before there was one. */
  target?: string | undefined;
  /** The connection that one belongs to (connection.ts). Null: nobody was signed in then, so it is of none. */
  connection?: string | null | undefined;
  /**
   * How long its file was when the server last took the sign-in: up to there it was said on the team, also
   * when a refusal comes next.
   */
  good?: number | undefined;
  /**
   * How long its file was at the last hook of its target, or where what a connection had left of it ends when
   * that one took it up again (`taken`). In a home with more than one sign-in nothing after it is sent before
   * the next such hook: nobody can say under which key it was said.
   */
  upTo?: number | undefined;
  /** No hook of its target noted it since that one took it up again: `upTo` holds in any home. */
  taken?: boolean | undefined;
  /**
   * Its first hook here said that it goes on, and its file was this long: it came to this machine with what
   * it said elsewhere. That part does not go over a connection that began before the file was here.
   */
  before?: number | undefined;
  /** Claude Code made it as a fork: its file starts with another session's text. */
  isFork?: boolean | undefined;
  /** true: only its person may see what it teaches */
  private: boolean;
  /**
   * true: one of its folders is marked --never. Nothing of it is sent or waits. Only this note
   * stays, so that it is still private, and known by all its folders, once the mark is off.
   */
  never?: boolean | undefined;
  /**
   * The folder that is why, when no mark is: its `.git` file names a repository that does not know it,
   * so it may be a worktree of one that is marked. onebrain capture status names it.
   */
  unclear?: string | undefined;
  /**
   * Nothing it said before `until` is sent, when a --never mark was taken off. `any`: whether it said
   * something before. An empty `until`: how much that is has to be found again.
   */
  held?: { until: string; any: boolean } | undefined;
  ended: boolean;
  /** bytes the server has accepted */
  offset: number;
  /** parts accepted */
  parts: number;
  /** 1, more each time the transcript was rewritten */
  version: number;
  /** SHA-256 of the first line, once read. Of a session taken over from the script: its SHA-1. */
  firstLine: string | null;
  /** SHA-256 of the last line that was sent, which tells whether another file is the same text. */
  lastLine?: string | null | undefined;
  registeredAt: string;
  sentAt: string | null;
  failures: number;
  retryAt: string | null;
  lastCode: string | null;
  /**
   * Where the part ends that is on its way, until the server took it. After a lost answer or a
   * crash the same bytes go again, though the transcript grew: the server knows those.
   */
  cut?: number | null;
  /** where a part ends that the server refused: up to there it goes in smaller parts */
  refusedTo?: number | null;
  /** lines the server refused on their own, and that were left out */
  skipped?: number;
  /** its first line was one of them: then no part has it in front as the head of the session */
  headless?: boolean;
  /** since when there is something to send: a transcript that never rests is sent by it */
  unsentSince?: string | null;
  /** since when the transcript is gone */
  goneSince?: string | null;
  /** who drove it, as far as its transcript was read for that */
  origin?: Origin | undefined;
  /**
   * Why nothing more of it is sent, though it is not marked. automated: a script drove it, and the
   * team sends only what a person did. no_private: it is only for its person, and the key of its
   * target has no private place.
   */
  leftOut?: 'automated' | 'no_private' | undefined;
  /**
   * The script onebrain-capture sent it until now (from-script.ts), and noted none of its folders: they are
   * looked up once, those too that are gone by now.
   */
  fromScript?: boolean | undefined;
};

type Registration = Pick<
  SessionState,
  'client' | 'sessionId' | 'path' | 'cwd' | 'folders' | 'private' | 'never' | 'unclear'
> & {
  ended?: boolean;
  target?: string;
  connection?: string | null | undefined;
  isFork?: boolean;
  /** How long its file is now, and whether its client says that it goes on. */
  size?: number;
  goesOn?: boolean;
};

/**
 * The folders that were named for a session. Without a list its `cwd` is the one. With an empty one
 * nobody named any, and its `cwd` is only where the hook itself ran.
 */
export const namedFolders = ({ folders, cwd }: Pick<SessionState, 'folders' | 'cwd'>): string[] =>
  folders ?? (cwd === null ? [] : [cwd]);

const sessionsDir = (home: string) => join(configDir(home), 'sessions');
/** The state file of a transcript. */
const fileOf = sessionFile;

/**
 * Notes a session to send, or that it ended. Quick enough for a hook: it never opens the
 * transcript. Registered again, a session keeps how far it was sent, and stays private once it was:
 * after a disconnect too, by the note it left. `isBegun`: whether its connection has begun. Until then
 * the time of the last hook tells of an older version (keepOlder in connection.ts).
 */
export function registerSession(home: string, session: Registration, isBegun = true): void {
  const { size, goesOn } = session;
  change(home, session.path, session, (known) => ({
    ...(known ?? {
      client: session.client,
      sessionId: session.sessionId,
      path: session.path,
      offset: 0,
      parts: 0,
      version: 1,
      firstLine: null,
      registeredAt: new Date().toISOString(),
      sentAt: null,
      failures: 0,
      retryAt: null,
      lastCode: null,
      ...(goesOn && size ? { before: size } : {}),
    }),
    ...(size === undefined ? {} : { upTo: size, taken: undefined }),
    cwd: session.cwd,
    folders: [...new Set([...(known ? namedFolders(known) : []), ...namedFolders(session)])],
    never: session.never,
    unclear: session.unclear,
    target: session.target ?? known?.target,
    connection: session.target ? session.connection : known?.connection,
    isFork: session.isFork || known?.isFork,
    private: session.private || known?.private === true,
    ended: session.ended ?? false,
    // Another key may have a place for it.
    leftOut: session.target === known?.target ? known?.leftOut : undefined,
  }));
  // Nobody is signed in yet, or not known: nothing was captured for them.
  if (isBegun && session.target && session.connection !== null) noteHook(home, session.target);
}

/** Its time says when a hook of the target last ran. */
const hookFile = (home: string, target: string) => join(configDir(home), `capture-${target}.hook`);

/**
 * Tells the sender of a target that a hook ran. The state of the session does not: another target's
 * sender, and this one itself, write states all day.
 */
export function noteHook(home: string, target: string): void {
  try {
    replaceFile(hookFile(home, target), '');
  } catch {} // the hook goes on: at worst its last lines wait for the next one
}

export function hookedAt(home: string, target: string): number {
  return mtimeOf(hookFile(home, target));
}

/** When a file or what is in a folder last changed, 0 without one. */
function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Every session with a readable state file. A broken one is skipped: the others still go. Who asks again
 * and again follows them (followSessions).
 */
export function readSessions(home: string): SessionState[] {
  const dir = sessionsDir(home);
  try {
    return [...inOrder(dir, (name) => readState(`${dir}${sep}${name}`)).values()];
  } catch {
    return []; // no hook noted a session yet
  }
}

/** The session of each state file, in the order in which the folder lists them. */
function inOrder(dir: string, read: (name: string) => SessionState | null | undefined) {
  const states = new Map<string, SessionState>();
  for (const name of readdirSync(dir)) {
    const state = name.endsWith('.json') && read(name);
    if (state) states.set(name, state);
  }
  return states;
}

/** What each state file held when it was last read, by its name. */
type SeenFiles = Map<string, { size: number; mtimeMs: number; state: SessionState | null }>;

/** A file may change twice within one tick of its clock: one written just now is not kept. */
export const SETTLED_MS = 2_000;

/** Reads a state file again only when its size or its time changed. */
function readChanged(
  file: string,
  name: string,
  seen: SeenFiles,
  settledMs = SETTLED_MS,
): SessionState | null {
  let stat: Stats | undefined;
  try {
    stat = statSync(file, { throwIfNoEntry: false });
  } catch {}
  if (!stat) return null; // forgotten since, or it may not be read
  const { size, mtimeMs } = stat;
  const last = seen.get(name);
  if (last?.size === size && last.mtimeMs === mtimeMs) return last.state;
  const state = readState(file);
  // One that could not be read may be, with nothing written to it: never kept before it settled.
  const isSettled = Date.now() - mtimeMs >= (state ? settledMs : SETTLED_MS);
  if (isSettled) seen.set(name, { size, mtimeMs, state });
  else seen.delete(name);
  return state;
}

/** How often who follows the sessions asks each state file, whatever the system told. */
const ASK_ALL_MS = 60_000;
/** Linux keeps 16,384 changes for who watches a folder, and drops those that come after. */
const TOLD_AT_MOST = 10_000;
/** File systems of one machine, by the number Linux has for each: ext4, xfs, btrfs, zfs, f2fs, overlay, tmpfs. */
const LOCAL = [0xef53, 0x58465342, 0x9123683e, 0x2fc12fc1, 0xf2f52010, 0x794c7630, 0x01021994];

/**
 * Whether the system tells of every change in a folder before the change is done, as Linux does. Other
 * systems tell of it later, and in a folder that other machines write to it tells of this one's alone.
 */
const tellsAtOnce = (dir: string) =>
  process.platform === 'linux' && LOCAL.includes(statfsSync(dir).type);

/**
 * The same sessions as readSessions, for who looks every few seconds: the system tells which state files
 * changed since the last time, and only these are read. To ask 30,000 of them for their size and time was
 * half of what a look cost.
 *
 * It asks each file, as readSessions does, where it is not told, or cannot be sure: the first time, where
 * the system does not tell at once (tellsAtOnce) or the folder cannot be watched, after more changes than
 * the system may have kept, and when the folder changed and nothing was said of it. And once in ASK_ALL_MS,
 * whatever it was told.
 *
 * `read` answers the same list when it found nothing new, and the same object for a state that did not
 * change. `all`: ask each file.
 */
export function followSessions(home: string, now: () => number) {
  const dir = sessionsDir(home);
  const seen: SeenFiles = new Map();
  let states = new Map<string, SessionState>();
  let list: SessionState[] = [];
  let watcher: FSWatcher | null = null;
  /** The state files that were told since the last time, and of how many changes, as of a lock too. */
  let told = new Set<string>();
  let heard = 0;
  let changedAt = 0;
  let askedAt = Number.NEGATIVE_INFINITY;
  const close = () => {
    watcher?.close();
    watcher = null;
  };
  /** Whether it is told of what changes from now on: what changed until now it has to ask. */
  const open = () => {
    askedAt = Number.NEGATIVE_INFINITY;
    try {
      if (!tellsAtOnce(dir)) return;
      watcher = watch(dir, (_, name) => {
        heard += 1;
        if (name?.endsWith('.json')) told.add(name);
        // No name, or its own: it may be another folder by now.
        else if (name === null || name === basename(dir)) close();
      }).on('error', close);
    } catch {} // it is not there yet, or there are too many watchers
  };
  const ask = (name: string, settledMs?: number) => {
    const file = `${dir}${sep}${name}`;
    const state = readChanged(file, name, seen, settledMs);
    // It was written just now and could not be read: asked again the next time.
    if (!state && !seen.has(name) && existsSync(file)) told.add(name);
    return state;
  };
  const read = async (all = false): Promise<SessionState[]> => {
    // What there is to tell is told in the next turn of the event loop. Two: this may be in the middle of one.
    await nextTurn();
    await nextTurn();
    const at = notedAt(home);
    if (!watcher || (at !== changedAt && heard === 0)) {
      close();
      open();
    }
    const names = told;
    const isToldAll = heard <= TOLD_AT_MOST;
    changedAt = at;
    told = new Set();
    heard = 0;
    // It changed, also when its size and its time say that it did not.
    for (const name of names) seen.delete(name);
    const since = now() - askedAt;
    const asksAll = all || !isToldAll || since >= ASK_ALL_MS || since < 0;
    if (!asksAll && names.size === 0) return list;
    let isNew = false;
    for (const name of asksAll ? [] : names) {
      const state = ask(name, 0);
      isNew ||= state !== null && !states.has(name);
      if (state) states.set(name, state);
      else states.delete(name);
    }
    // Of two files of one session, the order says which counts first.
    if (asksAll || isNew) {
      try {
        states = inOrder(dir, asksAll ? ask : (name) => states.get(name));
        if (asksAll) askedAt = now();
      } catch {
        states = new Map(); // no hook noted a session yet, or it cannot be listed now
        askedAt = Number.NEGATIVE_INFINITY;
      }
    }
    list = [...states.values()];
    return list;
  };
  return { read, close };
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** When a state file was last made, replaced or removed. */
export const notedAt = (home: string): number => mtimeOf(sessionsDir(home));

/**
 * Tells the sender of `target` at rest that a state file changed after `since.noted` (notedAt), or that
 * a hook ran after `since.hooked` (hookedAt). The system says so at once. Where it cannot, as in a
 * folder on another machine, `any` finds it by the times.
 */
export function whenNoted(home: string, target: string, since: { noted: number; hooked: number }) {
  let isTold = false;
  const watchers: FSWatcher[] = [];
  const told = new Promise<void>((resolve) => {
    const tellOf = (dir: string, isIt: (name: string) => boolean) => {
      try {
        const watcher = watch(dir, (_, name) => {
          if (name !== null && !isIt(name)) return; // a lock, or a file not whole yet
          isTold = true;
          resolve();
        });
        watchers.push(watcher.on('error', () => {}));
      } catch {}
    };
    tellOf(sessionsDir(home), (name) => name.endsWith('.json'));
    const hook = basename(hookFile(home, target));
    tellOf(configDir(home), (name) => name === hook);
  });
  return {
    told,
    any: () => isTold || notedAt(home) !== since.noted || hookedAt(home, target) !== since.hooked,
    close: () => {
      for (const watcher of watchers) watcher.close();
    },
  };
}

/** One session's state as it is now, or null. */
export function readSession(home: string, path: string): SessionState | null {
  return readState(fileOf(home, path));
}

/** Writes a session's state as it is given. The sender changes one with updateSession. */
export function saveSession(home: string, state: SessionState): void {
  change(home, state.path, null, () => state);
}

/**
 * Writes the state of a session this machine does not know yet. False: it knows it, and what it
 * knows stays. A takeover does this for 30,000 sessions, so a new file is made in one step, without
 * the lock: only one process can make it, and a hook that writes at the same moment replaces it, as
 * if it had come first. What a process that died in between left is broken, and is written anew.
 */
export function addSession(home: string, state: SessionState): boolean {
  const file = stateFile(home, state.path);
  try {
    writeFileSync(file, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if (codeOf(error) !== 'EEXIST') throw error;
  }
  return change(home, state.path, state, (known) => known ?? state) === state;
}

/**
 * Changes fields of a session's state and answers the whole of it, with what a hook wrote since it
 * was last read: a session made private while a part was on its way stays private. Null: it has
 * no state (any more).
 */
export function updateSession(
  home: string,
  path: string,
  fields: Partial<SessionState> | ((known: SessionState) => Partial<SessionState>),
): SessionState | null {
  return change(
    home,
    path,
    null,
    (known) => known && { ...known, ...(typeof fields === 'function' ? fields(known) : fields) },
  );
}

/**
 * Takes a session up again for `target` from `offset` on, by its state or by the note it left. False: this
 * machine knows none.
 */
export function resumeSession(
  home: string,
  path: string,
  offset: number,
  { id, connection }: Target,
  /** Where what was left ends, of a session that another sign-in noted since: no more of it is `target`'s. */
  upTo?: number,
): boolean {
  const known = readJson(fileOf(home, path)) as Pick<SessionState, 'client' | 'sessionId'> | null;
  if (!known) return false;
  const again = { cut: null, refusedTo: null, lastLine: null, failures: 0, retryAt: null };
  const left = upTo === undefined ? {} : { upTo, taken: true };
  const to = { target: id, connection: connection ?? undefined, ended: true, offset, ...left };
  return change(home, path, known, (state) => state && { ...state, ...again, ...to }) !== null;
}

/** Forgets a session. */
export function removeSession(home: string, path: string): void {
  rmSync(fileOf(home, path), { force: true });
}

/**
 * `stopped`: the status code that ended a sender for good, until the server takes a part again, for
 * a target that has something waiting.
 * `skipped`: the lines the server refused on their own, which are not sent again.
 */
export type CaptureStatus = {
  lastSentAt: string | null;
  waiting: number;
  skipped: number;
  stopped: string | null;
  /** That was no word of One Brain's own: a wifi login page or a proxy answered in its place. */
  inTheWay?: boolean | undefined;
  /** Automated runs that are not sent, as the team chose. */
  automated: number;
  /** Those of them that another program started through the Agent SDK: a person may have sat there. */
  automatedBySdk: number;
  /** The sessions that are only for their person, and whose key has no private place. */
  leftOut: { session: string; folder: string | null }[];
  /** Those not sent for a folder alone that may be of a repository marked --never (`unclear` above). */
  unclear: { session: string; folder: string }[];
  /** onebrain capture off: nothing is noted or sent. */
  off: boolean;
};

/** `here`: what this environment is signed in with. While that is nothing, its sessions wait for nobody. */
export function captureStatus(home: string, here?: Target): CaptureStatus {
  const sessions = readSessions(home);
  const isNobodys = ({ target }: SessionState) => here?.connection === null && target === here.id;
  const sent = sessions.map((state) => state.sentAt).filter((at) => at !== null);
  const waiting = waitingOf(home, sessions).filter((state) => !isNobodys(state));
  const refusals = waiting.map(({ target }) => (target ? readRefusal(home, target) : null));
  const refusal = refusals.find((one) => one);
  // Of a person who is off the team only what they said on it goes, once they are back.
  const goesUp = ({ good = 0, offset }: SessionState, n: number) =>
    !refusals[n]?.own || good > offset;
  const automated = sessions.filter(({ leftOut }) => leftOut === 'automated');
  const nameOf = ({ client, sessionId }: SessionState) => `${client}:${sessionId}`;
  return {
    lastSentAt: sent.sort().at(-1) ?? null,
    waiting: waiting.filter(goesUp).length,
    skipped: sessions.reduce((sum, state) => sum + (state.skipped ?? 0), 0),
    stopped: refusal?.stopped ?? null,
    ...(refusal?.own === false ? { inTheWay: true } : {}),
    automated: automated.length,
    automatedBySdk: automated.filter(({ origin }) => origin?.sdk).length,
    leftOut: sessions
      .filter(({ leftOut }) => leftOut === 'no_private')
      .map((state) => ({ session: nameOf(state), folder: state.cwd })),
    unclear: sessions.flatMap((state) =>
      state.never && state.unclear && hasMore(state)
        ? [{ session: nameOf(state), folder: state.unclear }]
        : [],
    ),
    off: isOff(home),
  };
}

/** Whether a whole line, or a part cut before, waits after what the server has. */
export function hasUnsent(state: SessionState, size = statSync(state.path).size): boolean {
  if (size <= state.offset) return false;
  return Boolean(state.cut) || readTail(state.path, state.offset, 1, state.ended) !== null;
}

/** The sessions of which something is still to be sent, and may be: none of a connection that is over. */
export function waitingOf(home: string, sessions: SessionState[]): SessionState[] {
  const known = new Map<string, Connection | null | 'over'>();
  const connectionOf = (id: string) => {
    try {
      const connection = readConnection(liveFile(home, id));
      return connection ?? (existsSync(overFile(home, id)) ? 'over' : null); // it has yet to begin
    } catch {
      return null; // damaged: the sender sets it aside
    }
  };
  return sessions.filter((state) => {
    if (state.never || state.leftOut) return false;
    const { connection: id } = state;
    if (id === null) return false;
    if (id === undefined) return hasMore(state);
    if (!known.has(id)) known.set(id, connectionOf(id));
    const connection = known.get(id) ?? null;
    if (connection === 'over') return false;
    const start = connection ? null : sessionStart(home, state.path);
    const held: Held | null = start && { closed: [[0, start.size]], last: start.last };
    return hasMore(state, connection ? heldIn(connection, state.path) : held);
  });
}

function hasMore(state: SessionState, held: Held | null = null): boolean {
  if (state.taken && state.offset >= (state.upTo ?? 0)) return false; // the rest is its next hook's
  try {
    if (!held || held.closed.length === 0) return hasUnsent(state);
    const { size } = statSync(state.path);
    const open = openFrom(state.path, state.offset, size, state.ended, held);
    return open !== null && hasUnsent({ ...state, offset: open.at }, size);
  } catch {
    return false; // gone, or it may not be read
  }
}

/** Only of a regular file: a hook must not wait for a named pipe. */
function readText(file: string): string | null {
  try {
    return statSync(file).isFile() ? readFileSync(file, 'utf8') : null;
  } catch {
    return null;
  }
}

function parse(text: string | null): unknown {
  try {
    return JSON.parse(text ?? 'null');
  } catch {
    return null;
  }
}

const readJson = (file: string) => parse(readText(file));

const isWhole = (state: Partial<SessionState> | null): state is SessionState =>
  [state?.client, state?.sessionId, state?.path].every((text) => typeof text === 'string') &&
  [state?.offset, state?.parts, state?.version].every((n) => Number.isSafeInteger(n));

function readState(file: string): SessionState | null {
  const state = readJson(file) as SessionState | null;
  return isWhole(state) ? state : null;
}

/**
 * What onebrain disconnect leaves of a session in its file: how far it was sent, and whether it was
 * private or under --never, with when a mark was taken off. No path, folder or text. Registered
 * again after a new connect, the session goes on from there: nothing of it goes twice, and what was
 * its person's alone stays so.
 */
const NOTE_FIELDS = [
  'client',
  'sessionId',
  'private',
  'never',
  'held',
  'offset',
  'parts',
  'version',
  'firstLine',
  'lastLine',
  'cut',
  'refusedTo',
  'skipped',
  'headless',
  'registeredAt',
  'sentAt',
] as const satisfies (keyof SessionState)[];

type Note = Partial<Pick<SessionState, (typeof NOTE_FIELDS)[number]>> & { note: true };

const noteOf = (state: SessionState): Note => ({
  note: true,
  ...Object.fromEntries(NOTE_FIELDS.map((field) => [field, state[field]])),
});

/** The state of a session from its note, when the note is of this session. */
function fromNote(
  file: string,
  path: string,
  { client, sessionId }: Pick<SessionState, 'client' | 'sessionId'>,
): SessionState | null {
  const note = readJson(file) as Note | null;
  if (note?.note !== true || note.client !== client || note.sessionId !== sessionId) return null;
  const state = {
    firstLine: null,
    registeredAt: new Date().toISOString(),
    sentAt: null,
    ...Object.fromEntries(
      NOTE_FIELDS.filter((field) => note[field] !== undefined).map((field) => [field, note[field]]),
    ),
    path,
    cwd: null,
    folders: [],
    ended: false,
    failures: 0,
    retryAt: null,
    lastCode: null,
  };
  return isWhole(state) ? state : null;
}

/**
 * Turns every session's state into its note, and answers how many notes there are. What is no
 * session's state goes: a lock, a half-written file, one that cannot be read.
 */
export function keepNotes(home: string): number {
  const dir = sessionsDir(home);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return 0;
    throw error;
  }
  let kept = 0;
  for (const name of names) {
    const file = join(dir, name);
    const state = name.endsWith('.json') ? (readJson(file) as Partial<Note & SessionState>) : null;
    if (isWhole(state)) replaceFile(file, JSON.stringify(noteOf(state)));
    else if (state?.note !== true) {
      rmSync(file, { recursive: true, force: true });
      continue;
    }
    kept++;
  }
  if (kept === 0) rmSync(dir, { recursive: true, force: true });
  return kept;
}

/** Writes beside the file and renames, so a reader never finds half of it. */
export function replaceFile(file: string, text: string): void {
  const beside = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(beside, text, { mode: 0o600 });
    renameSync(beside, file);
  } catch (error) {
    rmSync(beside, { force: true });
    throw error;
  }
}

/** The state file of a transcript, to write it: its folder is there. */
function stateFile(home: string, path: string): string {
  ensureConfigDir(home);
  mkdirSync(sessionsDir(home), { recursive: true, mode: 0o700 });
  return fileOf(home, path);
}

/** How long a state file is waited for, and when a lock on it counts as left behind. */
const STATE_WAIT_MS = 1_000;
const STATE_STALE_MS = 5_000;

/**
 * Reads a state file, changes it and writes it, one process at a time: the sender and a hook
 * would otherwise each write back what the other just changed. It takes well under a millisecond,
 * so a hook that waited a second goes on without: a session not noted is worse.
 */
function change(
  home: string,
  path: string,
  /** Who registers it: a note of that session is its state. */
  by: Pick<SessionState, 'client' | 'sessionId'> | null,
  next: (known: SessionState | null) => SessionState | null,
): SessionState | null {
  const file = stateFile(home, path);
  const deadline = Date.now() + STATE_WAIT_MS;
  let lock = takeLock(`${file}.lock`, null, STATE_STALE_MS);
  while (!lock && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    lock = takeLock(`${file}.lock`, null, STATE_STALE_MS);
  }
  try {
    const state = next(readState(file) ?? (by && fromNote(file, path, by)));
    if (state) replaceFile(file, JSON.stringify(state));
    return state;
  } finally {
    lock?.release();
  }
}

export type Lock = {
  /**
   * Whether it is still held: a lock file deleted or taken over by hand is not. Who holds one for
   * longer than a few minutes asks this each minute: it also shows the others that it lives.
   */
  mine: () => boolean;
  release: () => void;
};

/** A lock that cannot be read this long after it was made: its holder died while it wrote it. */
const UNREADABLE_MS = 10_000;

/**
 * How long a lock from another machine or container may go without a sign of life (Lock.mine) until
 * its holder counts as dead. A living sender gives one each minute, and at the worst each three: a
 * part may take that long to mask and send. The other holders are done sooner.
 */
const ELSEWHERE_MS = 10 * 60_000;
const SIGN_EVERY_MS = 60_000;

/**
 * Where a process id says which process: this machine, and on Linux its process number space, since
 * a container has its own. Several of them may share one home folder.
 */
const HERE = { host: hostname(), space: spaceOf() };

function spaceOf(): string | null {
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return null; // not Linux
  }
}

/**
 * Makes `file` as this process's lock, or answers null while another process holds it. One whose
 * process is gone is taken over: no such process, another one under its id by now (`started`), where
 * no start is known a lock from before the machine started, or one older than `staleMs`. Of a lock
 * from another machine or container only its age tells (ELSEWHERE_MS): its process cannot be seen
 * from here.
 */
export function takeLock(
  file: string,
  started: string | null = startOf(process.pid),
  staleMs = Number.POSITIVE_INFINITY,
): Lock | null {
  const text = JSON.stringify({ pid: process.pid, started, ...HERE, id: randomUUID() });
  const isMine = () => readText(file) === text;
  const mine = () => {
    if (!isMine()) return false;
    try {
      const now = new Date();
      if (now.getTime() - statSync(file).mtimeMs >= SIGN_EVERY_MS) utimesSync(file, now, now);
    } catch {} // it is held all the same
    return true;
  };
  for (let tries = 0; tries < 2; tries++) {
    try {
      writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
      return {
        mine,
        release: () => {
          if (isMine()) rmSync(file, { force: true });
        },
      };
    } catch (error) {
      // Windows says so of a lock that is just being deleted.
      const deleting = process.platform === 'win32' && /^(EPERM|EACCES)$/.test(codeOf(error));
      if (codeOf(error) !== 'EEXIST' && !deleting) throw error;
    }
    const held = readText(file);
    if (held === null) continue; // released since
    if (!isLeft(file, held, staleMs)) return null;
    removeDead(file, held);
  }
  return null;
}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code ?? '';

/** Whether the holder of a lock is gone. */
function isLeft(file: string, held: string, staleMs: number): boolean {
  let age = 0;
  try {
    age = Date.now() - statSync(file).mtimeMs;
  } catch {}
  const holder = parse(held) as Record<'pid' | 'started' | 'host' | 'space', unknown> | null;
  // An older version named no host: its lock is judged as one of this machine.
  const isElsewhere =
    typeof holder?.host === 'string' && (holder.host !== HERE.host || holder.space !== HERE.space);
  // Neither its process nor when this machine started says anything of a holder elsewhere.
  if (isElsewhere) return age > Math.min(staleMs, ELSEWHERE_MS);
  if (age > staleMs) return true;
  if (typeof holder?.pid !== 'number') return age > UNREADABLE_MS;
  try {
    process.kill(holder.pid, 0);
  } catch (error) {
    // Else the process is another user's: the holder, or one that got its id once it was gone.
    if (codeOf(error) === 'ESRCH') return true;
  }
  const running = typeof holder.started === 'string' ? startOf(holder.pid) : null;
  if (running !== null) return running !== holder.started;
  // Its id alone is known. Not asked of one whose start is: a lock looks older than the machine once
  // the clock was set, or a virtual machine was paused, and its holder still runs.
  return age > uptime() * 1000 + 60_000;
}

/**
 * When a process started, as the system says it: tells a process from a later one with its id.
 * Null where that cannot be had cheaply (Windows): there the id alone counts.
 */
export function startOf(pid: number): string | null {
  try {
    if (process.platform === 'linux') {
      // After the name, which may hold anything: the state, and 19 fields on the start in ticks
      // since the machine started, which the boot id names.
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (fields[0] === 'Z') return 'ended'; // nobody asked for its exit code yet
      return `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}/${fields[19]}`;
    }
    if (process.platform === 'darwin') {
      // By name, not with import: a prompt in a machine with marked folders loads this file (scope.ts).
      const { execFileSync } = process.getBuiltinModule('node:child_process');
      const options = { encoding: 'utf8', env: { LC_ALL: 'C' }, timeout: 5_000 } as const;
      return execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], options).trim() || null;
    }
  } catch {}
  return null;
}

/**
 * Removes a dead lock. Many processes may find it dead at once, and one that is late would remove
 * the lock of the process that took it over. So only the one that makes the file beside it may
 * remove it, and looks at it again first.
 */
function removeDead(file: string, dead: string): void {
  const claim = `${file}.claim`;
  try {
    // Held for less than a millisecond: the process that made an old one died over it.
    if (Date.now() - statSync(claim).mtimeMs > UNREADABLE_MS) rmSync(claim, { force: true });
  } catch {}
  try {
    writeFileSync(claim, '', { flag: 'wx', mode: 0o600 });
  } catch {
    return; // another process is at it
  }
  try {
    if (readText(file) === dead) rmSync(file, { force: true });
  } finally {
    rmSync(claim, { force: true });
  }
}
