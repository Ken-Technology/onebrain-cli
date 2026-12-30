import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { filesOf, findFolders } from '../agents/folders.ts';
import { type ClientName, clients } from '../agents/index.ts';
import { type Io, within } from '../client.ts';
import { configDir, ensureConfigDir } from '../config.ts';
import { withLockSync } from '../credentials.ts';
import {
  type Connection,
  endOfText,
  type Held,
  heldIn,
  holdUpTo,
  isFork,
  joined,
  lastOf,
  overFile,
  placeOf,
  readConnection,
  sessionIn,
} from './place.ts';
import { readRefusal, refusedBy } from './refusal.ts';
import { dropStarts, isOf, type Start, startsOf } from './start.ts';
import {
  hookedAt,
  readSession,
  readSessions,
  replaceFile,
  resumeSession,
  type SessionState,
  updateSession,
} from './state.ts';
import { readTail, saidSince } from './tail.ts';
import { isAlone, liveFile, sessionFile, type Target, targetOf } from './target.ts';

/**
 * A connection: this server, this workspace and this person. What stands in a session's file before it
 * begins was not said to that team, and never goes to it. So at the beginning the length of each session
 * file is noted, and sending starts there. When the connection is over, their length is noted again: what
 * was said up to there may still go once the same person is back, and what stands between that and the new
 * beginning never does.
 *
 * How a machine gets one:
 *
 * | by                          | it begins                     | it is of                    |
 * | --------------------------- | ----------------------------- | --------------------------- |
 * | onebrain connect            | before the hooks go in        | the key's person            |
 * | onebrain login              | at once                       | the person, and the         |
 * | onebrain workspace use      | at once                       |   workspace that this saves |
 * | onebrain init, capture on   | before the hooks go in        | who is signed in then       |
 * | a key in the environment    | with its first hook           | that key alone              |
 * | a key file a script put     | with its first hook           | the key's person            |
 *
 * The first hook is the one at the start of a session where a client has one, also when that prints the brief,
 * else that of a prompt (early.ts), else the one that sends. It has no time to look at every file: it notes how
 * long that of its own session is, and the sender does the rest before it sends anything (start.ts). So of the
 * other sessions what was said until then stays here too. A command that needs the connection before that does
 * the same (begin, finish), but for onebrain capture on: of the session a hook noted, too, all that was said
 * before it stays here, as it says.
 *
 * And what waited before it:
 *
 * - The sign-in before was of the same person and workspace: it is one connection, and all goes on, also
 *   with another key (goOver). It was of others, or the server had refused it: that one ends, and this one
 *   begins anew. Nobody can say whose it was: the same, and connect says so first (whose.ts).
 * - An older version of this command captured for this sign-in: no beginning, all goes on (keepOlder).
 * - The script onebrain-capture did, for the same workspace: each session goes on where the script stopped
 *   (from-script.ts), and the rest begins anew.
 * - It was another key of an environment, and init or capture on sets the hooks up for this one: that one
 *   ends (otherKeys), and goes on where it was when it is set up again.
 * - Two sign-ins are good at once, as in two shells: what a session says is of the one whose hook noted it
 *   last (holdBack), from that hook on, also one that only prints (early.ts).
 */

/** The folders above the session files of each client, and what is a session file there. */
const PLACES: Record<ClientName, string[]> = {
  'claude-code': ['projects/*'],
  codex: ['sessions/*/*/*', 'archived_sessions'],
  cursor: ['projects/*/agent-transcripts', 'projects/*/agent-transcripts/*'],
  gemini: ['tmp/*/chats'],
};
const SESSION = /\.jsonl?$/;

type SessionFile = {
  client: string;
  /** Every name it goes by here: many config folders may share one folder of sessions. */
  paths: string[];
  /** Up to where it holds text now. */
  size: number;
  mtimeMs: number;
  state?: SessionState;
};

const names = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return []; // this client has none there, or it may not be read
  }
};
const realOf = (path: string): string | null => {
  try {
    return realpathSync(path);
  } catch {
    return null; // it is gone
  }
};

/** Every session file of this machine by its real path: those of its clients, and those a hook named. */
export function sessionFiles(home: string, env: Io['env']): Map<string, SessionFile> {
  const files = new Map<string, SessionFile>();
  const add = (real: string, paths: string[], client: string) => {
    const file = statSync(real, { throwIfNoEntry: false });
    if (!file?.isFile()) return;
    const size = client === 'cursor' ? endOfText(real, file.size) : file.size;
    files.set(real, { client, paths, size, mtimeMs: file.mtimeMs });
  };
  /** By the real one, each folder of sessions under all its names. */
  const folders = new Map<string, { dirs: string[]; client: ClientName }>();
  for (const { client, dir } of findFolders(home, env)) {
    for (const place of PLACES[client]) {
      const [top = '', ...below] = place.split('/');
      let dirs = [join(dir, top)];
      for (const name of below) {
        dirs = dirs.flatMap((one) => (name === '*' ? names(one) : [name]).map((n) => join(one, n)));
      }
      for (const one of dirs) {
        const real = realOf(one);
        if (real === null) continue;
        const known = folders.get(real);
        if (known) known.dirs.push(one);
        else folders.set(real, { dirs: [one], client });
      }
    }
  }
  for (const [real, { dirs, client }] of folders) {
    for (const name of names(real).filter((one) => SESSION.test(one))) {
      const paths = dirs.map((dir) => join(dir, name));
      add(join(real, name), paths, client);
    }
  }
  for (const state of readSessions(home)) {
    const real = realOf(state.path);
    if (real === null) continue;
    if (!files.has(real)) add(real, [state.path], state.client);
    const file = files.get(real);
    if (file && !(file.state && file.state.offset > state.offset)) file.state = state;
  }
  return files;
}

const save = (home: string, file: string, connection: Connection) => {
  ensureConfigDir(home);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  replaceFile(file, JSON.stringify(connection));
};

const hold = (files: Connection['files'], path: string, held: Held) => {
  files[sessionIn(path)] = { ...files[sessionIn(path)], [placeOf(path)]: held };
};

/**
 * Reads what is kept of a connection. A file that is damaged is set aside: nobody can tell any more what
 * it held back, so nothing counts as said over it.
 */
function read(file: string, damaged: string[]): Connection | null {
  try {
    return readConnection(file);
  } catch {
    renameSync(file, `${file}.damaged`);
    damaged.push(`${file}.damaged`);
    return null;
  }
}

/** Changes what is held back over a connection that goes on. */
function change(home: string, connection: string, next: (is: Connection) => void): void {
  const file = liveFile(home, connection);
  if (!existsSync(file)) return;
  withLockSync(
    `${file}.lock`,
    () => new Error('busy'),
    () => {
      const is = readConnection(file);
      if (!is) return;
      next(is);
      save(home, file, is);
    },
  );
}

/** Its client wrote a session file anew: its old places hold no more. */
export const writtenAnew = (home: string, connection: string, path: string, size: number) =>
  change(home, connection, (is) => holdUpTo(is, path, size));

/**
 * These sessions go on where another capture for the same team stopped. Each stays known to the connection,
 * with nothing held: one it does not know came to this machine later (pastHeld in sync.ts).
 */
export const openSessions = (home: string, connection: string, sessions: Iterable<string>) =>
  change(home, connection, ({ files }) => {
    for (const session of sessions) files[session] = {};
  });

/**
 * A hook notes a session under this sign-in that it noted under another one before, which is good too: what
 * the session says by now was said to that one. `start`: the session's file, where the hook is at a start
 * of it and all in it is from before. Then the other one may be over too, while this one went on. And it may
 * be a session that no hook noted, where another sign-in may have said it (hasOthers).
 */
export function holdBack(
  home: string,
  known: SessionState | null,
  target: Target,
  start?: string,
): void {
  const { connection } = target;
  const other = known?.connection;
  const path = start ?? known?.path;
  if (!path || !connection || other === connection) return;
  const isThere = (file: typeof liveFile) => Boolean(other) && existsSync(file(home, other ?? ''));
  // A build before 0.3.0 noted the key and no connection: by the key it is another sign-in's too.
  const isOlderOnes = known && other === undefined && !isOlder(known, target);
  if (known && !isOlderOnes && !isThere(liveFile) && !(start && isThere(overFile))) return;
  const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  if (size > 0) writtenAnew(home, connection, path, endOfText(path, size));
}

/**
 * The name a session file is noted under. Two config folders may share a folder of sessions by a link, and
 * the hooks of each name the file by their own: noted twice, the sender of the key before would go on with
 * what is said under the next one.
 */
export function notedAs(
  { home, env }: Pick<Io, 'home' | 'env'>,
  target: Pick<Target, 'id' | 'connection'>,
  client: ClientName,
  path: string,
): string {
  // Nearly always: it is noted by this name, or no other sign-in ever had a connection here.
  if (existsSync(sessionFile(home, path)) || isAlone(home, target)) return path;
  const real = realOf(path);
  if (real === null) return path; // a new session: its file is not there yet
  const dirs = findFolders(home, env).flatMap((one) => (one.client === client ? [one.dir] : []));
  const own = dirs.find((dir) => path.startsWith(`${dir}${sep}`));
  const others = own ? dirs.map((dir) => join(dir, path.slice(own.length + 1))) : [];
  const isIt = (one: string) =>
    one !== path && existsSync(sessionFile(home, one)) && realOf(one) === real;
  return [real, ...others].find(isIt) ?? path;
}

/**
 * What a session file gained since `from` is held too: at a hook of a sign-in whose last hook, or what it
 * took up again of the session, ended there, in a home where another sign-in may have said it meanwhile.
 */
export const holdSince = (home: string, connection: string, path: string, from: number) =>
  change(home, connection, ({ files }) => {
    const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
    const closed = joined([...heldIn({ files }, path).closed, [from, size]]);
    hold(files, path, { closed, last: lastOf(path, closed.at(-1)?.[1] ?? 0) });
  });

/**
 * Up to where a session is from before the hook that noted it. All of it, when that fits its file no more: as
 * the file is now, and not as a list has it, which may be older than the note.
 */
function endOfOlder({ client, path, size, last }: Start): number {
  const now = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  const isThere = size <= now && lastOf(path, size) === last && !isFork({ client, path });
  return isThere ? size : Number.MAX_SAFE_INTEGER;
}

/** Holds what hooks noted, beside what is held already. */
function holdStarts(files: Connection['files'], starts: Iterable<Start>): void {
  for (const start of starts) {
    const { path } = start;
    const closed = joined([...heldIn({ files }, path).closed, [0, endOfOlder(start)]]);
    hold(files, path, { closed, last: lastOf(path, closed.at(-1)?.[1] ?? 0) });
  }
}

/** The same for a connection that has begun by now: a hook may have looked just before. */
export function takeStarts(home: string, target: Pick<Target, 'id' | 'connection'>): void {
  const { connection } = target;
  if (!connection || !existsSync(liveFile(home, connection))) return;
  const starts = startsOf(home, target);
  if (starts.length === 0) return;
  // One under the name that its key had until the server said whose it is: that person's had begun before, so
  // only what was said to others is held.
  const held = starts.filter(
    (one) => one.connection === connection || (one.other && one.other !== connection),
  );
  change(home, connection, ({ files }) => holdStarts(files, held));
  dropStarts(home, starts);
}

const folderOf = (home: string) => join(configDir(home), 'connections');
const liveOnes = (home: string): string[] =>
  names(folderOf(home)).flatMap((name) => /^([0-9a-f]+)\.json$/.exec(name)?.[1] ?? []);
/** With those that have only begun with a hook. */
const begunOnes = (home: string): string[] => [
  ...new Set([...liveOnes(home), ...startsOf(home).map(({ connection }) => connection)]),
];

/** Whether another sign-in has a connection here, begun or over, or a hook of one waits for its sender. */
export const hasOthers = (home: string, target: Pick<Target, 'id' | 'connection'>): boolean =>
  !isAlone(home, target) || startsOf(home).some((one) => !isOf(one, target));

/** Whether another sign-in is good here now: its connection goes on, or begins with the hook that waits. */
const othersLive = (home: string, target: Pick<Target, 'id' | 'connection'>): boolean =>
  liveOnes(home).some((id) => id !== target.connection && id !== target.id) ||
  startsOf(home).some((one) => !isOf(one, target));

/** A session file's folder of its client, by its first name under the home: it stays the same. */
const roots = new Map<string, string>();
function rootOf(home: string, path: string): string {
  let root = roots.get(path);
  if (root === undefined) {
    const real = realOf(path);
    const under = relative(realOf(home) ?? home, real ?? path);
    root = under.startsWith('..') ? '' : (under.split(sep)[0] ?? '');
    if (real !== null) roots.set(path, root); // one that is not there yet may be behind a link
  }
  return root;
}

/**
 * Whether a shell of another sign-in that is good here now may go on with a session file: that one noted a
 * session in the same folder of a client (`~/.claude`, or the one its projects are linked to). Accounts that
 * each have a config folder of their own never meet in a file, and send as a home with one sign-in does.
 */
export function sharedWith(
  home: string,
  target: Pick<Target, 'id' | 'connection'>,
  sessions: SessionState[],
): (path: string) => boolean {
  if (!othersLive(home, target)) return () => false;
  const live = new Set(liveOnes(home));
  const theirs = [
    ...sessions.filter(
      (one) =>
        one.target !== target.id &&
        one.connection !== target.connection &&
        live.has(one.connection ?? ''),
    ),
    ...startsOf(home).filter((one) => !isOf(one, target)),
  ];
  const held = new Set(theirs.map(({ path }) => rootOf(home, path)));
  return (path) => held.has(rootOf(home, path));
}

/** Whether a session was noted for a sign-in by an older version of this command, which knew no connection. */
export const isOlder = (state: SessionState, { id, device }: Target) =>
  state.connection === undefined && (state.target === id || (state.target === undefined && device));

/** Whether nobody was signed in when a session was noted: no server ever answered for its target. */
const isOfNobody = (home: string, { target, connection }: SessionState) =>
  target !== undefined &&
  connection === undefined &&
  !existsSync(join(configDir(home), `capture-${target}.config.json`));

/**
 * Until when an older version of this command captured for a sign-in, or null when none did.
 *
 * npm's 0.2.1 kept no note of a session: each went up whole when it ended. So all that was said since it was
 * set up counts, and that is told by the oldest file it left. This version makes its own folder first.
 */
function olderUntil(home: string, env: Io['env'], target: Target, all: SessionState[]) {
  const own = all.filter((state) => isOlder(state, target));
  const times = own.map(({ sentAt, registeredAt }) => Date.parse(sentAt ?? registeredAt) || 0);
  const at = [...times, hookedAt(home, target.id)].reduce((a, b) => Math.max(a, b), 0);
  if (at > 0) return at;
  if (existsSync(folderOf(home))) return null;
  const hooked = hookedFolders(home, env);
  if (hooked.length === 0) return null;
  const left = [
    ...['config.json', 'credentials.json', 'skills.json', 'key-workspace.json', 'capture.log'].map(
      (name) => join(configDir(home), name),
    ),
    ...hooked.map((folder) => `${filesOf(home, folder).hooks}.onebrain-backup`),
  ].flatMap((path) => statSync(path, { throwIfNoEntry: false })?.birthtimeMs || []);
  return left.length > 0 ? Math.min(...left) : null;
}

const hookedFolders = (home: string, env: Io['env']) =>
  findFolders(home, env).filter(({ client, env }) => {
    try {
      return clients[client].installedHook(home, env) !== null;
    } catch {
      return false; // its settings cannot be read
    }
  });

/** The start of a session file, whose first time tells that all of it was said later. */
const HEAD = 64 * 1024;

/** From where on a session file was said after a time. */
function saidAfter(path: string, time: number): number {
  const until = new Date(time).toISOString();
  const head = readTail(path, 0, HEAD, false)?.bytes ?? new Uint8Array(0);
  if (saidSince(Buffer.from(head), until, null).isNew) return 0;
  const file = statSync(path);
  const made = file.birthtimeMs < file.ctimeMs ? file.birthtimeMs : null;
  const { from, isNew } = saidSince(readFileSync(path), until, made);
  return isNew ? 0 : from;
}

/**
 * An older version of this command captured for a sign-in and noted no beginning: it goes on, each session
 * where its own state says it was. Of one it noted nothing of, what was said since it last ran goes. Does
 * nothing where a beginning is noted. `was`: what that version called the sign-in.
 */
export function keepOlder(home: string, env: Io['env'], target: Target, was = target): void {
  const { connection } = target;
  if (!connection) return;
  const live = liveFile(home, connection);
  if ([live, overFile(home, connection)].some((file) => existsSync(file))) return;
  const until = olderUntil(home, env, was, readSessions(home));
  if (until === null) return;
  const files: Connection['files'] = {};
  const starts = startsOf(home, target);
  const own: string[] = [];
  for (const [path, { size, mtimeMs, state }] of sessionFiles(home, env)) {
    const isOwn = state !== undefined && isOlder(state, was);
    if (isOwn) own.push(state.path);
    // One that another sign-in sends says nothing to this one. One of this one was noted by its first hook.
    const isTheirs =
      state && !isOwn && state.connection !== null && state.connection !== connection;
    const from = isOwn ? 0 : isTheirs || mtimeMs < until ? size : saidAfter(path, until);
    hold(files, path, { closed: joined([[0, from]]), last: lastOf(path, from) });
  }
  // A session a hook noted meanwhile goes on too, but for what it said to another sign-in. The other notes go
  // first: beside a connection that has begun they would hold it back.
  const theirs = starts.filter(({ other }) => other);
  dropStarts(
    home,
    starts.filter(({ other }) => !other),
  );
  holdStarts(files, theirs);
  save(home, live, { files });
  dropStarts(home, theirs);
  // Last, as what an older version left is told by it: this may be cut off before, and is done again.
  for (const path of own) updateSession(home, path, { connection });
}

export type Begun = {
  /** The sessions that said something before that never goes. */
  held: Set<string>;
  /** Files of ours that nobody could read, and that were set aside. */
  damaged: string[];
  /** Of how many sessions what was left to send when the connection was last over goes up. */
  rest: number;
  /** Takes that up. */
  resume: () => void;
};

/**
 * Begins the connection of `target`, unless it has begun: then null. `fromNow`: also what a session said since
 * a hook noted it stays here, as onebrain capture on says that nothing said before now is sent.
 */
export function begin(home: string, env: Io['env'], target: Target, fromNow = false): Begun | null {
  const { connection } = target;
  if (!connection) return null; // nobody is signed in
  const damaged: string[] = [];
  const live = liveFile(home, connection);
  const over = overFile(home, connection);
  if (existsSync(live) && read(live, damaged)) return null;
  const before = read(over, damaged);
  // Of a file that is not here now, all that it says from the end on: it may come back.
  const files: Connection['files'] = {};
  for (const [session, places] of Object.entries(before?.files ?? {})) {
    files[session] = Object.fromEntries(
      Object.entries(places).map(([place, { closed, end = 0 }]) => [
        place,
        { closed: joined([...closed, [end, Number.MAX_SAFE_INTEGER]]) },
      ]),
    );
  }
  const held = new Set<string>();
  const all = sessionFiles(home, env);
  // After that, as hooks go on meanwhile. Beside a file that was damaged nobody can tell what they mean.
  const starts = damaged.length > 0 ? [] : startsOf(home, target);
  const noted = new Map(starts.map((one) => [realOf(one.path) ?? one.path, one]));
  const rest: { paths: string[]; at: number; end: number }[] = [];
  for (const [path, { paths, size, state }] of all) {
    const known = before?.files[sessionIn(path)]?.[placeOf(path)];
    // Written anew since: what was left to send is somewhere else in it now.
    const isAnew = known?.last !== undefined && known.last !== lastOf(path, known.end ?? 0);
    const end = isAnew ? 0 : Math.min(known?.end ?? 0, size);
    const start = noted.get(path);
    noted.delete(path);
    const until = start ? Math.max(fromNow ? size : 0, endOfOlder(start)) : size;
    const closed = joined([...(isAnew ? [] : (known?.closed ?? [])), [end, until]]);
    if (until > end) held.add(sessionIn(path));
    hold(files, path, { closed, last: lastOf(path, closed.at(-1)?.[1] ?? 0) });
    if (state && !start && isOfNobody(home, state)) {
      updateSession(home, state.path, { connection: null });
    }
    // What is open before the new beginning was said before the last end, and not sent.
    const [first] = closed;
    const at = first && first[0] === 0 ? first[1] : 0;
    if (known && at < size) rest.push({ paths, at, end });
  }
  holdStarts(files, noted.values()); // of files that came since, or are in no folder known here
  save(home, live, { files });
  dropStarts(home, starts);
  rmSync(over, { force: true });
  /**
   * Takes a session up again for what was left of it. Not one that another sign-in, which is good too, sends
   * now. And of one that another sign-in noted since, which is over, only that rest: what the session says
   * next is of whose hook notes it next, as a shell may still hold the other key.
   */
  const takeUp = (path: string, at: number, end: number) => {
    const id = readSession(home, path)?.connection ?? connection;
    if (id !== connection && existsSync(liveFile(home, id))) return false;
    return resumeSession(home, path, at, target, id === connection ? undefined : end);
  };
  const begun: Begun = {
    held,
    damaged,
    rest: 0,
    resume: () => {
      begun.rest = rest.filter(({ paths, at, end }) =>
        paths.some((path) => takeUp(path, at, end)),
      ).length;
    },
  };
  return begun;
}

type Here = Pick<Io, 'env' | 'home' | 'workspace'>;

/** The same for what this environment is signed in with, by its sender or by a setup of the hooks. */
export function beginHere(io: Here, fromNow = false): Begun | null {
  const target = targetOf(io);
  keepOlder(io.home, io.env, target);
  const begun = begin(io.home, io.env, target, fromNow);
  begun?.resume();
  return begun;
}

/**
 * The connections of other keys that an environment had, which end when a person sets the hooks up for the one
 * it has now (beginInstead in stop.ts). What this machine itself is signed in with stays beside it.
 */
export function otherKeys(io: Here): string[] {
  const own = [targetOf(io), targetOf({ env: {}, home: io.home })].map(
    ({ connection }) => connection,
  );
  return begunOnes(io.home).filter((connection) => !own.includes(connection));
}

/**
 * Before the hooks of this version go in: from then on they do not tell an older setup any more, though
 * nobody may be signed in yet.
 */
export function noteSetUp({ home, env }: Here): void {
  if (hookedFolders(home, env).length > 0) return;
  ensureConfigDir(home);
  mkdirSync(folderOf(home), { recursive: true, mode: 0o700 });
}

/** What a hook left to the sender of a connection is done now: another one comes, or none. */
function finish(home: string, env: Io['env'], of: Target | { connection: string }): void {
  const target: Target = { id: '', device: false, ...of };
  if (!target.connection || startsOf(home, target).length === 0) return;
  if (!existsSync(liveFile(home, target.connection))) {
    const begun = begin(home, env, target);
    if (target.id) begun?.resume();
  }
  takeStarts(home, target);
}

/**
 * The connection is over. `refused`: the server does not take its sign-in any more. Then a session file
 * counts as long as it was when the server last took it (SessionState.good), as what was said between that
 * and the refusal may be from after the end. Where nobody here saw the refusal, nothing more goes. Answers
 * of the files that were damaged and set aside: then nothing more goes either.
 */
export function end(
  home: string,
  env: Io['env'],
  target: Target | { connection: string },
  refused: boolean,
): string[] {
  const { connection } = target;
  if (!connection) return [];
  if ('id' in target) keepOlder(home, env, target);
  finish(home, env, target);
  const live = liveFile(home, connection);
  const damaged: string[] = [];
  const is = read(live, damaged);
  if (!is && damaged.length === 0) return []; // it never began
  const isOurs = (state: SessionState) =>
    state.connection ? state.connection === connection : 'id' in target && isOlder(state, target);
  const files: Connection['files'] = {};
  const all = sessionFiles(home, env);
  /** Whether the sender met the refusal. */
  const isSeen = [...all.values()].some(
    ({ state }) => state?.target && isOurs(state) && readRefusal(home, state.target)?.own,
  );
  const isOff = refused || isSeen || damaged.length > 0;
  // What a session said after its last hook waits where a shell may hold another sign-in (pastHeld in
  // sync.ts), and still does when one of the two ends: which key it was said under is no better known then.
  const states = [...all.values()].flatMap(({ state }) => (state ? [state] : []));
  const waits = sharedWith(home, { id: 'id' in target ? target.id : '', connection }, states);
  const here = new Set(states.filter(isOurs).map((one) => rootOf(home, one.path)));
  /** One of a sign-in that goes on, in a folder of ours: only such a one waited for us. */
  const waited = ({ path, connection: its }: SessionState) =>
    existsSync(liveFile(home, its ?? '')) && here.has(rootOf(home, path));
  for (const [path, { size, state }] of all) {
    const { closed = [] } = is?.files[sessionIn(path)]?.[placeOf(path)] ?? {};
    // One that another sign-in sends, or that no hook noted: how far it went over this one is not known.
    if (state ? !isOurs(state) : isOff) {
      const [, until = 0] = closed.at(-1) ?? [];
      if (until > 0) hold(files, path, { closed: [[0, until]], end: until });
      const isLonger = (state?.upTo ?? size) < size;
      if (state && isLonger && waited(state)) updateSession(home, path, { taken: true });
      continue;
    }
    const sent = Math.min(state?.offset ?? 0, size);
    const good = isSeen && damaged.length === 0 ? Math.min(state?.good ?? 0, size) : 0;
    const upTo = state?.taken || waits(path) ? (state?.upTo ?? size) : size;
    const most = Math.max(sent, Math.min(size, upTo));
    const until = isOff ? Math.min(most, Math.max(sent, good)) : most;
    const last = until > sent ? lastOf(path, until) : undefined;
    hold(files, path, { closed: joined([...closed, [0, sent]]), end: until, last });
  }
  save(home, overFile(home, connection), { files });
  rmSync(live, { force: true });
  return damaged;
}

/**
 * What a sign-in goes by here, and what its sessions are noted under: a setup script may write the file of a
 * key once more, and whose it is was known until then.
 */
export const namesOf = (home: string, { id, connection }: Target): string[] => [
  ...new Set(
    [
      connection,
      ...readSessions(home).map((one) => (one.target === id ? one.connection : null)),
    ].filter((one) => typeof one === 'string'),
  ),
];

/**
 * From one sign-in to the next. Of the same person and workspace it is one connection, and all goes on: then
 * true. Else, and where the server had refused the one before, that one ends.
 */
export function goOver(
  { home, env }: Here,
  before: Target,
  next: Pick<Target, 'connection'>,
  refused: boolean,
): { goesOn: boolean; damaged: string[] } {
  const own = namesOf(home, before);
  if (refused || !next.connection || !own.includes(next.connection)) {
    const damaged = own.flatMap((connection) =>
      end(home, env, connection === before.connection ? before : { connection }, refused),
    );
    return { goesOn: false, damaged };
  }
  keepOlder(home, env, before);
  finish(home, env, before);
  return { goesOn: true, damaged: [] };
}

/** This environment had the sign-in `before` until now, and has the next one. */
export function moveOn(io: Here, before: Target, refused = false): void {
  const next = targetOf(io);
  if (goOver(io, before, next, refused).goesOn) goOnAs(io.home, before, next);
  begin(io.home, io.env, next)?.resume();
}

/** How long the server may take to say whether it takes the sign-in again. */
const ASK_MS = 10_000;

/**
 * What the server refused this sign-in with, while it does. With no answer that is still so. `target`: the
 * id of the sign-in's target, from a caller that read it just now.
 */
export const isRefused = (io: Io, now?: number, target?: string): Promise<string | null> =>
  within(ASK_MS, (fetch, signal) => {
    const client = () => io.client({ needWorkspace: false, fetch, signal, retryBusy: false });
    return refusedBy(io, client, now, target);
  }).catch(() => readRefusal(io.home, targetOf(io).id)?.stopped ?? null);

/**
 * Every connection of this machine is over: no hook notes what comes. `device`: that of its own key, which
 * an older version of this command may have made without noting it.
 */
export function endAll(
  home: string,
  env: Io['env'],
  device: Target | null,
  refused: boolean,
): string[] {
  const own = device?.connection;
  if (device) keepOlder(home, env, device);
  return begunOnes(home).flatMap((connection) =>
    connection === own && device
      ? end(home, env, device, refused)
      : end(home, env, { connection }, false),
  );
}

/** What is kept of every connection now. Answers what puts it back so. */
export function keptNow(home: string): () => void {
  const dir = folderOf(home);
  const was = names(dir).map((name) => [name, readFileSync(join(dir, name), 'utf8')] as const);
  return () => {
    for (const name of names(dir)) rmSync(join(dir, name), { force: true });
    for (const [name, text] of was) replaceFile(join(dir, name), text);
  };
}

/** The sessions of a sign-in go on with the next one of the same person. */
export function goOnAs(home: string, before: Target, next: Target): void {
  if (before.id === next.id && before.connection === next.connection) return;
  for (const { path, target } of readSessions(home)) {
    if (target !== before.id) continue;
    updateSession(home, path, { target: next.id, connection: next.connection ?? undefined });
  }
}

/**
 * The person of a key is known now, which `save` notes: what was kept under the name it had until then goes
 * on under theirs. First there, so that no hook finds neither.
 */
export function rename(home: string, from: string, to: string, save: () => void): void {
  const [old, own] = [liveFile(home, from), liveFile(home, to)];
  // Where theirs is there, another key of theirs had connected this machine already.
  if (existsSync(old) && !existsSync(own)) copyFileSync(old, own);
  save();
  if (from !== to) rmSync(old, { force: true });
}
