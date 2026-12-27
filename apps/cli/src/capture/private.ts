import {
  type BigIntStats,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { ensureConfigDir, marksFile, readText } from '../config.ts';
import { MAX_READ, namedGitDir, worktreeOf } from '../repo.ts';
import { SCOPE_FILE } from '../scope.ts';
import { CliError } from '../sign-in.ts';
import { namedFolders, replaceFile, type SessionState, takeLock, updateSession } from './state.ts';
import { readTail } from './tail.ts';

/**
 * Which folders of this machine are only for their person. `onebrain private` keeps its marks in
 * ~/.config/onebrain/private.json, by real path, and not in the folder: a file in a repository
 * would tell the others, and could be committed.
 */

/** private: what comes from there is only its person's. never: nothing from there is sent at all. */
export type Mark = 'private' | 'never';

const MARKS: readonly unknown[] = ['private', 'never'] satisfies Mark[];

/**
 * `opened`: when a folder's --never mark was last taken off. What was said there before stays on
 * this machine all the same. `ids`: what identifies each of these folders besides its path
 * (identityOf), so that one that was renamed or moved keeps its mark.
 */
type Marks = {
  folders: Map<string, Mark>;
  opened: Map<string, string>;
  ids: Map<string, string[]>;
};

/** The marks by folder. Null: the file is there and cannot be used, so any folder may be in it. */
export function readMarks(home: string): Marks | null {
  try {
    const { folders, opened = {}, ids = {} } = JSON.parse(readText(marksFile(home)));
    const marks = Object.entries(folders) as [string, Mark][];
    const times = Object.entries(opened) as [string, string][];
    const known = Object.entries(ids) as [string, string[]][];
    const good =
      known.every(([dir, all]) => isAbsolute(dir) && all.every((id) => IDENTITY.test(id))) &&
      marks.every(([dir, mark]) => isAbsolute(dir) && MARKS.includes(mark)) &&
      times.every(([dir, at]) => isAbsolute(dir) && !Number.isNaN(Date.parse(at)));
    return good ? { folders: new Map(marks), opened: new Map(times), ids: new Map(known) } : null;
  } catch (error) {
    const none = (error as NodeJS.ErrnoException).code === 'ENOENT';
    return none ? { folders: new Map(), opened: new Map(), ids: new Map() } : null;
  }
}

/** A folder's device, its number there, and when it was made, in nanoseconds. */
const IDENTITY = /^\d+:\d+:\d+$/;

/** Null: the folder is not there, or may not be looked at. */
function look(dir: string): BigIntStats | null {
  try {
    return statSync(dir, { bigint: true, throwIfNoEntry: false }) ?? null;
  } catch {
    return null;
  }
}

function identityOf(dir: string): string | null {
  const now = look(dir);
  return now && now.ino > 0n ? `${now.dev}:${now.ino}:${now.birthtimeNs}` : null;
}

/**
 * Whether what identifies a folder (identityOf) is what `now` says of the one at `dir`. A number is
 * given again once its folder is deleted, often to the next one that is made, so the time it was made
 * has to be the same. Where a file system keeps no such time, device and number decide, and in doubt
 * it is the folder. A device may be counted anew when it is mounted again: with the time it does not
 * count.
 */
function isSame(id: string, dir: string, now: BigIntStats): boolean {
  const [dev, ino, made] = id.split(':');
  if (ino !== `${now.ino}`) return false;
  if (now.birthtimeNs > 0n && made === `${now.birthtimeNs}`) return true;
  return dev === `${now.dev}` && !keepsBirths(dir, now.dev);
}

/**
 * Whether the file system of a folder keeps when each one was made. One that does not gives 0, or
 * the last change in its place, which are the same for a folder nobody touched since too: so any
 * folder above it on that device tells.
 */
function keepsBirths(path: string, dev: bigint): boolean {
  for (let dir = path; ; dir = dirname(dir)) {
    const one = look(dir);
    if (one?.dev === dev && one.birthtimeNs > 0n && one.birthtimeNs !== one.ctimeNs) return true;
    if (dirname(dir) === dir) return false;
  }
}

/** The marked folders that this one is by what identifies it: it had their path before a rename. */
function marksOf(dir: string, { ids }: Marks): string[] {
  const now = ids.size > 0 ? look(dir) : null;
  if (!now) return [];
  return [...ids]
    .filter(([name, all]) => name !== dir && all.some((id) => isSame(id, dir, now)))
    .map(([name]) => name);
}

/** Writes the marks, with what identifies a folder only as long as something is said of it. */
function save(home: string, { folders, opened, ids }: Marks): void {
  const known = [...ids].filter(([dir]) => folders.has(dir) || opened.has(dir));
  const said = {
    folders: Object.fromEntries(folders),
    ...(opened.size > 0 ? { opened: Object.fromEntries(opened) } : {}),
    ...(known.length > 0 ? { ids: Object.fromEntries(known) } : {}),
  };
  replaceFile(marksFile(home), `${JSON.stringify(said, null, 2)}\n`);
}

/** Notes what identifies the folder now, and answers whether that is new. */
function identify({ ids }: Marks, dir: string): boolean {
  const id = identityOf(dir);
  const known = ids.get(dir) ?? [];
  if (id === null || known.includes(id)) return false;
  ids.set(dir, [...known, id]);
  return true;
}

/**
 * Notes what identifies the marked folders nobody looked at yet: marks from before that was kept, and
 * folders that were marked before they were made. Called by a hook: it never waits and never throws.
 */
export function identifyMarked(home: string): void {
  const unknown = (marks: Marks) =>
    [...marks.folders.keys(), ...marks.opened.keys()].filter(
      (dir) => !marks.ids.has(dir) && existsSync(dir),
    );
  try {
    const before = readMarks(home);
    if (!before || unknown(before).length === 0) return;
    const lock = takeLock(`${marksFile(home)}.lock`, null, 5_000);
    if (!lock) return;
    try {
      const marks = readMarks(home);
      if (!marks) return;
      for (const dir of unknown(marks)) identify(marks, dir);
      save(home, marks);
    } finally {
      lock.release();
    }
  } catch {}
}

/**
 * Marks a folder, or with null takes its mark off, and answers the mark it had. --never is more
 * than private: only null takes it away, and that is noted. A mark it had under another path goes
 * too, but stays for another folder that has that path by now.
 */
export function setMark(home: string, dir: string, mark: Mark | null): Mark | undefined {
  ensureConfigDir(home);
  const file = marksFile(home);
  const lock = takeLock(`${file}.lock`, null, 5_000);
  if (!lock) throw new CliError('Another onebrain private is at work: run it again.');
  try {
    const marks = readMarks(home);
    if (!marks) throw new CliError(refusal({ mark: 'unreadable', by: file }));
    const { folders, opened, ids } = marks;
    if (mark !== null) {
      const had = folders.get(dir);
      if (had !== 'never') folders.set(dir, mark);
      const isNew = identify(marks, dir);
      if (isNew || folders.get(dir) !== had) save(home, marks);
      return had;
    }
    const now = look(dir);
    const names = [dir, ...marksOf(dir, marks)].filter((name) => folders.has(name));
    if (names.length === 0) return undefined;
    const isNever = names.some((name) => folders.get(name) === 'never');
    const at = new Date().toISOString();
    for (const name of names) {
      if (name !== dir && existsSync(name)) {
        ids.set(name, ids.get(name)?.filter((id) => !now || !isSame(id, dir, now)) ?? []);
        identify(marks, name);
        continue;
      }
      folders.delete(name);
      // By this path too: sessions from before the rename know the folder by it.
      if (isNever) opened.set(name, at);
    }
    if (isNever) {
      opened.set(dir, at);
      identify(marks, dir);
    }
    save(home, marks);
    return isNever ? 'never' : 'private';
  } finally {
    lock.release();
  }
}

/** Why a folder is private, and the marked folder or the file that says so. */
export type Why = { mark: Mark | 'unreadable'; by: string };

/**
 * A folder whose mark counts: `name` is the path it is marked by, and `dir` where it is. No name: the
 * `.git` file `dir` names a repository that does not know this worktree, so it may be any folder.
 */
type Place = { name: string | null; dir: string };

/**
 * Every folder whose mark counts for a path. It and those above it, by both names of one behind a
 * link, and by the name one was marked by before it was renamed. In a git worktree also the folder
 * in the repository that this one is a copy of, and those above that, wherever the repository is,
 * but not through a link in it: a repository somebody else made could lead to any folder of this
 * machine with one, and the answer would tell whether that is marked.
 */
function* placesOf(path: string, marks: Marks): Generator<Place> {
  const seen = new Set<string>();
  const starts = [realOf(path) ?? resolve(path), resolve(path)];
  for (const start of starts) {
    for (let dir = start; !seen.has(dir); dir = dirname(dir)) {
      seen.add(dir);
      yield { name: dir, dir };
      for (const name of marksOf(dir, marks)) yield { name, dir };
      const tree = worktreeOf(dir);
      if (tree === 'unclear') yield { name: null, dir: join(dir, '.git') };
      if (tree === 'unclear' || tree === null) continue;
      const copied = join(tree.root, relative(dir, start));
      starts.push(realOf(copied) === copied ? copied : tree.root, tree.git);
      // A checkout that keeps its git folder in another place, as a submodule does.
      for (const name of new Set([...marks.folders.keys(), ...marks.opened.keys()])) {
        if (namedGitDir(name) === tree.git) yield { name, dir: name };
      }
    }
  }
}

/**
 * Why a folder is private, or null when it is not: it or a folder above is marked, or has a
 * .onebrain.json with `"private": true`. In doubt it is private: when nobody said which folder it
 * was, when its path cannot be resolved, and for a file that is there and cannot be read. A folder
 * that is gone says nothing itself: whether it was asked while it was there, only who asked knows.
 * Of a file: why the folder it is in is, and the one it links to. `noted`: it was asked while it was
 * there, by its real path too, so a link that leads nowhere by now leaves no doubt. A worktree that
 * may be of any repository (placesOf) counts as the strictest mark on this machine, whichever it
 * names.
 */
export function whyPrivate(
  path: string | null,
  home: string,
  marks = readMarks(home),
  noted = false,
): Why | null {
  if (!marks) return { mark: 'unreadable', by: marksFile(home) };
  if (path === null) return { mark: 'private', by: 'a folder nobody named' };
  const isUnclear = !noted && realOf(path) === null;
  let why: Why | null = isUnclear ? { mark: 'private', by: resolve(path) } : null;
  let doubt: Why | null = null;
  const kinds = [...marks.folders.values()];
  const strictest = kinds.find((mark) => mark === 'never') ?? kinds[0];
  for (const { name, dir } of placesOf(path, marks)) {
    const mark = name === null ? strictest : marks.folders.get(name);
    if (mark === 'never' && name !== null) return { mark, by: dir };
    if (mark === 'never') doubt ??= { mark, by: dir }; // a mark on a folder above says more
    const file = join(dir, SCOPE_FILE);
    if (mark) why ??= { mark, by: dir };
    else if (!why && name === dir && saysPrivate(file)) why = { mark: 'private', by: file };
  }
  return doubt ?? why;
}

/** Whether no mark is why, but a worktree that may be of any repository (placesOf). */
const isDoubt = ({ by }: Why): boolean => basename(by) === '.git';

/** Why nothing of a session may be sent, by what was found of its folders: a mark before a doubt. */
function neverIn(whys: (Why | null)[]): Why | null {
  const nevers = whys.filter((why) => why !== null).filter(({ mark }) => mark === 'never');
  return nevers.find((why) => !isDoubt(why)) ?? nevers[0] ?? null;
}

/** The same as the state of the session keeps it. */
export function neverOf(whys: (Why | null)[]): Pick<SessionState, 'never' | 'unclear'> {
  const why = neverIn(whys);
  return { never: why !== null, unclear: why && isDoubt(why) ? dirname(why.by) : undefined };
}

/**
 * The folders from which nothing written at `at` (ISO 8601) may leave this machine: those marked
 * --never, and those whose mark was taken off after that.
 */
export const closedTo = ({ folders, opened }: Marks, at: string): string[] => [
  ...[...folders].filter(([, mark]) => mark === 'never').map(([dir]) => dir),
  ...[...opened].filter(([, since]) => since > at).map(([dir]) => dir),
];

/** Whether a path is one of these marked folders or in one, as placesOf tells; in doubt it is. */
export const isUnder = (path: string, dirs: string[], marks: Marks): boolean =>
  dirs.length > 0 &&
  [...placesOf(path, marks)].some(({ name }) => name === null || dirs.includes(name));

export const isPrivateFolder = (cwd: string | null, home: string): boolean =>
  whyPrivate(cwd, home) !== null;

/** Why nothing goes out from a folder, for a person or an agent. `what`: what did not happen for it. */
export const refusal = ({ mark, by }: Why, what = 'Nothing was saved'): string =>
  mark === 'unreadable'
    ? `${what}: ${by} cannot be used, so nobody can tell which folders are private. Mend it first.`
    : isDoubt({ mark, by })
      ? `${what}: the repository that ${by} names does not know this worktree, so it may be one of a folder marked --never. "git worktree repair <this folder>", run in the repository, mends that.`
      : `${what}: ${by} is marked --never, so what is learned there stays on this machine (onebrain private --off takes the mark away).`;

/** Whether a One Brain folder or path is the person's own. */
export const isOwnPath = (path: unknown): boolean =>
  typeof path === 'string' && /^me(\/|$)/.test(path.replace(/^[\s/]+|[\s/]+$/g, ''));

/**
 * Why memories do not move from a marked folder to `to`, or null when they may. A move saves
 * nothing, but a memory of this person's own is everybody's in a shared folder.
 */
export const moveRefusal = ({ by }: Why, to: unknown): string | null =>
  isOwnPath(to)
    ? null
    : `Nothing was moved: this folder is private (${by}), and others may read the one you named. From here memories move only into this person's own folder, me/.`;

type Rule = {
  /** The folder it is filed by. A session taken over from another capture has only its transcript's. */
  cwd: string | null;
  /** Every folder that was named for it. */
  folders: string[];
  /** Only what it said after this may go: when a --never mark was last taken off such a folder. */
  since: string | null;
} & (
  | { rule: 'never'; by: string; unclear?: string } // nothing of it is sent, because of this folder
  | { rule: 'unknown' | 'private' | null } // not sent for now, or only for its person
);

/**
 * What the marks say of a session, by the folders its hooks and its transcript name. Asked right
 * before each part goes: any of it may have been marked since the hook ran, and a session may have
 * been in a folder that no hook named. `transcript` is given when it is in no file. `noted`: the
 * session is one a hook registered, so its folders were asked while they were there. One that only
 * the transcript names, and that is gone, was not: it may have been private.
 */
export function ruleOf(
  home: string,
  session: Pick<SessionState, 'path' | 'cwd' | 'folders'>,
  { transcript, noted = false }: { transcript?: Buffer | undefined; noted?: boolean } = {},
): Rule {
  const { path } = session;
  const marks = readMarks(home);
  const named = new Set(namedFolders(session));
  const asked = new Set(noted ? [session.cwd, ...named] : []);
  let read = true;
  try {
    const texts = transcript ? [transcript] : transcriptsOf(path).map((file) => readFileSync(file));
    for (const dir of texts.flatMap(foldersIn)) named.add(dir);
  } catch {
    read = false;
  }
  const folders = [...named];
  // Where the hook itself ran counts too when it named no folder, but it is only a guess.
  const all = [...new Set([session.cwd, ...folders])].filter((dir) => dir !== null);
  const found = { cwd: all[0] ?? null, folders, since: null };
  if (!marks) return { ...found, rule: 'unknown' };

  const whys = all.map((dir) => whyPrivate(dir, home, marks, asked.has(dir)));
  const never = neverIn(whys);
  if (never && !isDoubt(never)) return { ...found, rule: 'never', by: never.by };
  // Claude Code keeps a session in a folder named after the one it started in, with a dash for
  // every other character than a letter or a digit. Two folders may share such a name, so it
  // counts when no folder that is named here explains it.
  const kept = basename(dirname(path));
  const explained = all.some((dir) => dashed(dir) === kept);
  const keptFrom = (dir: string) => !explained && `${kept}-`.startsWith(`${dashed(dir)}-`);
  for (const [by, mark] of marks.folders) {
    if (mark === 'never' && keptFrom(by)) return { ...found, rule: 'never', by };
  }
  if (never) return { ...found, rule: 'never', by: never.by, unclear: dirname(never.by) };
  const told =
    read && folders.length > 0 && all.every((dir) => asked.has(dir) || realOf(dir) !== null);
  if (marks.folders.size > 0 && !told) return { ...found, rule: 'unknown' };

  const above = new Set(all.flatMap((dir) => [...placesOf(dir, marks)].map(({ name }) => name)));
  const isOpen = !told || above.has(null);
  const opened = [...marks.opened].filter(([dir]) => isOpen || above.has(dir) || keptFrom(dir));
  const since = opened.map(([, at]) => at).sort();
  const isMissed = noted && folders.some((dir) => !asked.has(dir) && !existsSync(dir));
  const isPrivate = !read || isMissed || whys.some((why) => why !== null);
  return { ...found, rule: isPrivate ? 'private' : null, since: since.at(-1) ?? null };
}

/**
 * Folders by the names they were given and by their real paths, which a link may not lead to later,
 * and the repositories of those that are in a git worktree, which may be deleted later.
 */
export function bothNames(dirs: string[]): string[] {
  const real = dirs.map(realOf).filter((dir) => dir !== null);
  return [...new Set([...dirs, ...real, ...real.flatMap(repositoryOf)])];
}

/** The repository of the git worktree that a folder is in, as a list. */
function repositoryOf(path: string): string[] {
  for (let dir = path; ; dir = dirname(dir)) {
    const tree = worktreeOf(dir);
    if (tree !== null) return tree === 'unclear' ? [] : [tree.root];
    if (dirname(dir) === dir) return [];
  }
}

/**
 * Notes the folders that a session's transcripts name while they are there, with what holds for
 * them. A subagent has a worktree of its own that no hook names, and that is deleted when it is done:
 * asked only when a part goes, it could not say any more whether it was private. `read` keeps how far
 * each file was read, so that a look costs what is new.
 */
export function noteFolders(
  home: string,
  state: SessionState,
  read: Map<string, number>,
): SessionState {
  const known = new Set([state.cwd, ...namedFolders(state)]);
  const found = new Set<string>();
  for (const file of transcriptsOf(state.path)) {
    // What was sent had its folders noted when it was, but for what a script sent.
    const isNoted = file === state.path && !state.fromScript;
    let from = read.get(file) ?? (isNoted ? state.offset : 0);
    for (;;) {
      const tail = readTail(file, from, READ_MAX, false);
      if (!tail) break;
      from = tail.next;
      for (const dir of foldersIn(Buffer.from(tail.bytes))) {
        if (!known.has(dir) && (state.fromScript || existsSync(dir))) found.add(dir);
      }
    }
    read.set(file, from);
  }
  if (found.size === 0 && !state.fromScript) return state;
  const marks = readMarks(home);
  const whys = [...found].map((dir) => whyPrivate(dir, home, marks));
  const { never, unclear } = neverOf(whys);
  return (
    updateSession(home, state.path, (now) => ({
      folders: [...new Set([...namedFolders(now), ...bothNames([...found])])],
      private: now.private || whys.some((why) => why !== null),
      fromScript: undefined,
      never: now.never || never,
      // Only as long as no mark is why, before or now.
      unclear: never && !unclear ? undefined : now.never ? now.unclear : unclear,
    })) ?? state
  );
}

/** How much of a transcript is looked through at once. */
const READ_MAX = 4 * 1024 * 1024;

/** What Claude Code calls a project's folder. */
export const dashed = (dir: string) => dir.replace(/[^A-Za-z0-9]/g, '-');

/** A session's transcript, and those of its subagents, whose reports are in it. */
export function transcriptsOf(path: string): string[] {
  const dir = join(path.replace(/\.jsonl$/, ''), 'subagents');
  let names: string[] = [];
  try {
    names = readdirSync(dir, { recursive: true, encoding: 'utf8' });
  } catch {}
  return [path, ...names.filter((name) => name.endsWith('.jsonl')).map((name) => join(dir, name))];
}

/** The folders a transcript names: `cwd` in Claude Code's records, `payload.cwd` in Codex's. */
function foldersIn(transcript: Buffer): string[] {
  const found = new Set<unknown>();
  for (let at = transcript.indexOf('"cwd"'); at !== -1; ) {
    const next = transcript.indexOf('\n', at);
    const end = next === -1 ? transcript.length : next;
    try {
      const line = transcript.toString('utf8', transcript.lastIndexOf('\n', at) + 1, end);
      const record = JSON.parse(line);
      found.add(record?.cwd).add(record?.payload?.cwd);
    } catch {}
    at = transcript.indexOf('"cwd"', end);
  }
  return [...found].filter((dir) => typeof dir === 'string').filter((dir) => isAbsolute(dir));
}

/**
 * A folder's real path. One that is gone goes by the nearest folder above that is there. Null: it
 * cannot be told, as for a link that leads nowhere.
 */
export function realOf(path: string): string | null {
  const full = resolve(path);
  try {
    return realpathSync.native(full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
  }
  try {
    if (lstatSync(full, { throwIfNoEntry: false }) || dirname(full) === full) return null;
  } catch {
    return null;
  }
  const above = realOf(dirname(full));
  return above === null ? null : join(above, basename(full));
}

function saysPrivate(file: string): boolean {
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat) return false;
    // Only a small regular file is opened: a hook must not hang on a pipe or fill memory.
    if (!stat.isFile() || stat.size > MAX_READ) return true;
    const said: unknown = JSON.parse(readText(file));
    if (typeof said !== 'object' || said === null || Array.isArray(said)) return true;
    return 'private' in said && said.private !== false;
  } catch {
    return true;
  }
}
