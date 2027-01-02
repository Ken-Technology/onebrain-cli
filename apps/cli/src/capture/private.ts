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
 * Which folders are only for their person. `onebrain private` keeps marks by real path in
 * ~/.config/onebrain/private.json, not in the folder, where a file could be committed.
 */

/** private: what comes from there is only its person's. never: nothing from there is sent at all. */
export type Mark = 'private' | 'never';

const MARKS: readonly unknown[] = ['private', 'never'] satisfies Mark[];

/**
 * `opened`: when a --never mark was last taken off (what was said before stays here). `ids`:
 * identifies a folder besides its path, so a renamed one keeps its mark.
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
 * A folder number is reused after deletion, so the birth time must match too; where the file system
 * keeps none, device and number decide. A remounted device may be renumbered: with a time it does
 * not count.
 */
function isSame(id: string, dir: string, now: BigIntStats): boolean {
  const [dev, ino, made] = id.split(':');
  if (ino !== `${now.ino}`) return false;
  if (now.birthtimeNs > 0n && made === `${now.birthtimeNs}`) return true;
  return dev === `${now.dev}` && !keepsBirths(dir, now.dev);
}

/**
 * A file system without birth times gives 0 or the change time, which match for an untouched
 * folder: so any folder above on the device tells.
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
 * Notes identities of marked folders not looked at yet. Called by a hook: never waits or throws.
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
 * Sets or (null) takes off a mark and answers the one before. Only null removes --never, and that
 * is noted. A mark under another path goes too, but stays for another folder now at that path.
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
 * `name`: the path it is marked by, `dir`: where it is. No name: the `.git` file `dir` names a
 * repository that does not know this worktree, so it may be any folder.
 */
type Place = { name: string | null; dir: string };

/**
 * Every folder whose mark counts: the path, those above, by both names behind a link and by
 * pre-rename names; in a git worktree also the repository's copy of the folder. Never through a
 * link in the repository: a foreign one could lead anywhere and tell whether that is marked.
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
 * Why a folder is private, or null. In doubt it is: no folder named, unresolvable path, unreadable
 * file. A gone folder says nothing itself. `noted`: it was asked while it was there, so a path that
 * no longer resolves leaves no doubt. Of a file: why its folder is, and the one it links to. An
 * unclear worktree (placesOf) counts as the strictest mark on the machine.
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
 * Folders from which nothing written at `at` may leave: --never, or a mark taken off after that.
 */
export const closedTo = ({ folders, opened }: Marks, at: string): string[] => [
  ...[...folders].filter(([, mark]) => mark === 'never').map(([dir]) => dir),
  ...[...opened].filter(([, since]) => since > at).map(([dir]) => dir),
];

/** Whether a path is one of these marked folders or in one, as placesOf tells; in doubt it is. */
export const isUnder = (path: string, dirs: string[], marks: Marks): boolean =>
  dirs.length > 0 &&
  [...placesOf(path, marks)].some(({ name }) => name === null || dirs.includes(name));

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
 * Why memories do not move from a marked folder to `to`: a person's own memory would be
 * everybody's.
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
 * What the marks say of a session, asked right before each part goes, by the folders its hooks and
 * transcript name. `noted`: a hook registered it, so its folders were asked while there; one only
 * the transcript names and that is gone was not.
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

/** Also by real paths and worktree repositories: links and worktrees may be gone later. */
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
 * Notes the folders the transcripts name while they are there: a subagent's worktree is deleted
 * when it is done. `read`: how far each file was read.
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

/** Real path; a gone one goes by the nearest folder above. Null: cannot be told (dangling link). */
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
