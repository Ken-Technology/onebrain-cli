import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { configDir, ensureConfigDir } from '../config.ts';
import { sameServer } from '../sign-in.ts';
import { openSessions, sessionFiles } from './connection.ts';
import { originOf } from './origin.ts';
import { sessionIn } from './place.ts';
import { dashed, transcriptsOf } from './private.ts';
import { addSession, hasUnsent, readSession, type SessionState, updateSession } from './state.ts';
import { endOfLines, firstLineOf, readRange, readTail, scriptHashOf } from './tail.ts';
import type { Target } from './target.ts';

/**
 * Some machines were captured by a Python script, onebrain-capture, before this CLI. It notes in a
 * SQLite file how far it sent each transcript. That is taken over here: each session goes on where the
 * script stopped, by its own rules, with nothing sent twice and nothing left behind.
 *
 * | the script                                | here                                                     |
 * | ----------------------------------------- | -------------------------------------------------------- |
 * | sent it, all or in part                   | goes on after that                                       |
 * | sent it under another path (Codex         | the same: it knows a session by its id, its first line   |
 * |   archived it, another account goes on)   |   and the text before where it stopped                   |
 * | knew it and had sent nothing              | goes from its start                                      |
 * | had not seen it: changed after `live_since` | goes from its start                                    |
 * | sent another text of it                   | goes from its start, as version 2                        |
 * | left it out, as nobody drove it           | is not taken up. It goes when a person goes on with it   |
 * | left it out by its folder                 | stays out, and is marked --never (connect/takeover.ts)   |
 * | had no word of it, from before its time   | stays here, as anything from before a connection         |
 */

/** The script's tools that the CLI captures too. It also sends Grok sessions. */
const CLIENTS: Record<string, string> = {
  claude: 'claude-code',
  'claude-code': 'claude-code',
  codex: 'codex',
};
/**
 * One that was sent whole and rested for longer is not taken over: few of those go on. Of one that does,
 * what it says from now on goes, as of any session from before a connection.
 */
const RECENT_DAYS = 45;
const RECENT_MS = RECENT_DAYS * 24 * 60 * 60 * 1000;
/** Where a transcript says which directory its session ran in. */
const START_BYTES = 1024 * 1024;

/** What the script notes of a file (SCHEMA in bin/onebrain-capture). */
type Row = {
  path: string;
  tool: string;
  ref: string;
  /** The SHA-1 of its first line, once something of it was read to be sent. */
  head: string | null;
  sent: number;
  /** The SHA-1 of the last bytes before that. */
  tail: string | null;
  /** 0: nobody drove it. */
  person: number | null;
  updated: number;
  /** How many parts of its session went up, under all its paths. */
  parts: number;
};
const TAIL_BYTES = 256;

/**
 * There is something of the script, but it cannot be read now: a run holds the file, or one that was
 * killed left it half written. Not the same as nothing: who captures all the same sends all twice.
 */
export class ScriptStateUnreadable extends Error {
  code = 'script_state_unreadable';
  constructor(cause: unknown) {
    const why = cause instanceof Error ? cause.message : 'unknown';
    super(
      `What onebrain-capture sent cannot be read now (${why}). Nothing was taken over. Try again. If it stays so, run "onebrain-capture status" once: it repairs what a killed run left.`,
      { cause },
    );
    this.name = 'ScriptStateUnreadable';
  }
}

/** Where the sessions go from now on. */
export type Team = {
  env: Record<string, string | undefined>;
  target: Target;
  url: string;
  workspace: string;
};

export type Adopted = {
  /** The files that go on where the script stopped, and how many of its rows are of no such file. */
  adopted: number;
  skipped: number;
  excludedDirs: string[];
  /** How many sessions those files are, but for the excluded, and of how many something is still to be sent. */
  sessions: number;
  waiting: number;
  /** The ids of those the script had for this team: nothing in them is from before it. */
  opened: string[];
  /** The script sent to this server and workspace, which is another one: nothing goes on here. */
  elsewhere?: string;
};

/**
 * Takes over what the script sent, and answers what that was. Null: it left no state here, or that was done
 * and it did not run since. It throws ScriptStateUnreadable, and may be called again, when there is one
 * that cannot be read now.
 *
 * Before it: mark each of `scriptExcludedDirs` with `onebrain private --never`. A session from there
 * is taken over as sent up to its end, and only that mark holds back what it says later. And stop the
 * script: what it sends after this is not seen.
 */
export function adoptScriptState(home: string, team?: Team): Adopted | null {
  const marker = join(configDir(home), 'script-adopted.json');
  const doneAt = statSync(marker, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const settings = readSettings(home);
  const script = readScript(home, settings);
  const rows = script?.rows.filter(({ updated }) => !doneAt || updated * 1000 > doneAt) ?? [];
  if (!script || (doneAt && rows.length === 0)) return null;
  const found: Adopted = {
    adopted: 0,
    skipped: 0,
    excludedDirs: excludedIn(settings),
    sessions: 0,
    waiting: 0,
    opened: [],
  };
  const { url, workspace } = placeIn(home, settings);
  if (team && !(sameServer(team.url, url) && team.workspace === workspace)) {
    found.elsewhere = `${url}, workspace ${workspace ?? 'unknown'}`;
  } else takeRows(home, settings, { ...script, rows }, team, found, !doneAt);
  ensureConfigDir(home);
  // Last: a run that was cut off before does the same again.
  writeFileSync(marker, JSON.stringify({ ...found, opened: undefined }), { mode: 0o600 });
  return found;
}

/** `isFirst`: also what the script had not seen yet. */
function takeRows(
  home: string,
  settings: Map<string, string>,
  { rows, byRef, liveSince }: Script,
  team: Team | undefined,
  found: Adopted,
  isFirst: boolean,
): void {
  const isPersons = settings.get('SCOPE')?.trim().toLowerCase() === 'person';
  const isPrivate = keepsPrivate(settings);
  const folders = projectFolders(home);
  const files: ReturnType<typeof sessionFiles> = team ? sessionFiles(home, team.env) : new Map();
  const { id: target, connection } = team?.target ?? {};
  const seen = new Set<string>();
  const [sessions, waiting] = [new Set<string>(), new Set<string>()];
  const take = (path: string, one: Pick<Row, 'tool' | 'ref'>, row: Row | null): boolean => {
    const real = realOf(path);
    if (seen.has(real)) return false; // the later row of the two is further on
    seen.add(real);
    const known = files.get(real)?.state?.path;
    const at = stateOf(path, one, row, byRef.get(one.ref) ?? [], found.excludedDirs, folders);
    if (!at) return false;
    const { isHeld, ...progress } = at;
    if (!isHeld) found.opened.push(sessionIn(path));
    if (isPersons && progress.offset === 0 && isAutomated(progress, byRef.get(one.ref)))
      return false;
    const state = {
      ...progress,
      path: known ?? progress.path,
      target,
      connection: connection ?? undefined,
      private: isPrivate || isHeld,
    };
    const isTaken = goOn(home, state);
    if (isTaken) found.adopted += 1;
    if (isHeld) return isTaken;
    sessions.add(one.ref);
    if (hasUnsent(readSession(home, state.path) ?? state)) waiting.add(one.ref);
    return isTaken;
  };
  for (const row of rows) if (!take(row.path, row, row)) found.skipped += 1;
  for (const [real, { client, paths, mtimeMs }] of isFirst ? files : []) {
    const ref = `${client}:${sessionIn(real)}`;
    if (!isScripts(home, paths) || (mtimeMs < liveSince && !byRef.has(ref))) continue;
    take(paths[0] ?? real, { tool: client, ref }, null);
  }
  if (connection) openSessions(home, connection, found.opened);
  found.sessions = sessions.size;
  found.waiting = waiting.size;
}

/**
 * Notes where a session goes on, and answers whether that is news. One that a hook noted before stays its,
 * and as private as it was: only what the script had sent of it does not go again.
 */
function goOn(home: string, state: SessionState): boolean {
  if (addSession(home, state)) return true;
  const { target, connection, offset, parts, version, firstLine, sentAt } = state;
  let isNews = false;
  updateSession(home, state.path, (known) => {
    isNews = known.offset < offset;
    const isNobodys = known.target === undefined || known.connection === null;
    const sent = { offset, parts, version, firstLine, sentAt };
    return {
      ...(isNobodys ? { target, connection } : {}),
      ...(isNews ? { ...sent, lastLine: null, cut: null, refusedTo: null } : {}),
      private: known.private || state.private,
      fromScript: true,
    };
  });
  return isNews;
}

/** Whether the script left a session out as nobody drove it, under any of its paths, or would have. */
function isAutomated({ client, path }: SessionState, rows: Row[] = []): boolean {
  const said = rows.map(({ person }) => person).filter((person) => typeof person === 'number');
  return said.length > 0 ? !said.includes(1) : originOf(client, path).who === 'script';
}

/** Whether the script looked at a file: in the projects of each account of Claude Code, and in Codex. */
const isScripts = (home: string, paths: string[]) =>
  paths.some((path) =>
    /^\.(claude(-[^/]+)?\/projects|codex)\//.test(relative(home, path).replaceAll('\\', '/')),
  );

/**
 * The directories whose sessions the script never sends, as they were written and by their real
 * path. It throws ScriptStateUnreadable when the script's settings cannot be read.
 */
export function scriptExcludedDirs(home: string): string[] {
  return excludedIn(readSettings(home));
}

/** Whether the script sent its sessions for the person alone. It throws as scriptExcludedDirs does. */
export function scriptKeptPrivate(home: string): boolean {
  return keepsPrivate(readSettings(home));
}

/** Where it sent. Its installer names no workspace: then it is the one the script's own file has. */
const placeIn = (home: string, settings: Map<string, string>) => ({
  url: settings.get('URL') || 'https://api.useonebrain.com',
  workspace: settings.get('WORKSPACE') || ownWorkspace(home),
});

function ownWorkspace(home: string): string | undefined {
  try {
    const script = readFileSync(join(home, '.local/bin/onebrain-capture'), 'utf8');
    return /"ONEBRAIN_CAPTURE_WORKSPACE", "([^"]+)"/.exec(script)?.[1];
  } catch {
    return undefined; // it is gone, and nobody can tell
  }
}

/** A folder of its own choice may be open to fewer people than the one the CLI sends to. */
const keepsPrivate = (settings: Map<string, string>) =>
  /^(1|true|yes)$/i.test(settings.get('PRIVATE') ?? '') ||
  (settings.get('FOLDER') || 'sessions') !== 'sessions';

/** Whether the script's timer or service is active for this user: two captures send all twice. */
export function scriptRuns(platform: NodeJS.Platform = process.platform, waitMs = 30_000): boolean {
  const user = process.getuid?.();
  if (platform === 'darwin') {
    // launchd holds a job until it is booted out, also between two runs.
    return ['so.ken.onebrain-capture', 'so.ken.onebrain-capture-backfill'].some(
      (job) => spawnSync('launchctl', ['print', `gui/${user}/${job}`]).status === 0,
    );
  }
  if (platform !== 'linux') return false;
  const units = ['timer', 'service'].map((kind) => `onebrain-capture.${kind}`);
  const { stdout, error } = spawnSync(
    'systemctl',
    ['--user', 'is-active', ...units, 'onebrain-capture-backfill.service'],
    // cron and su leave the variable out that systemctl finds the user's systemd by.
    {
      encoding: 'utf8',
      timeout: waitMs,
      env: { XDG_RUNTIME_DIR: `/run/user/${user}`, ...process.env },
    },
  );
  if ((error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') return true;
  // One line per unit. A service that runs once and ends is "activating" while it is at work.
  return /^(active|activating|reloading|deactivating)$/m.test(stdout ?? '');
}

/** SQLite's codes for "no such table or column" and "not a database". */
const OTHER_SHAPE = [1, 26];

type Script = {
  /** What it wrote last in front. */
  rows: Row[];
  /** All of them by their session. */
  byRef: Map<string, Row[]>;
  /** From when on it took what changed: files from before that are none of its. */
  liveSince: number;
};

/**
 * All the script knows, in one short read that waits for a write of the script to end. Null: there is no
 * file, or it is not the script's.
 */
function readScript(home: string, settings: Map<string, string>): Script | null {
  try {
    const file = stateFileOf(home, settings);
    if (!file) return null;
    const db = new (loadSqlite().DatabaseSync)(file, { readOnly: true, timeout: 5_000 });
    try {
      // A session that went on under another path has its earlier parts counted there. And one file
      // may have two rows, when its folder moved and was linked back: the later one is further on.
      const sql = `select path, tool, ref, head, sent, tail, person, updated,
        sum(sources) over (partition by ref) as parts from files order by updated desc`;
      const rows = db.prepare(sql).all() as unknown as Row[];
      const since = db.prepare(`select value from meta where key = 'live_since'`).get();
      const byRef = new Map<string, Row[]>();
      for (const row of rows) byRef.set(row.ref, [...(byRef.get(row.ref) ?? []), row]);
      return { rows, byRef, liveSince: Number(since?.value ?? Number.POSITIVE_INFINITY) * 1000 };
    } finally {
      db.close();
    }
  } catch (error) {
    if (OTHER_SHAPE.includes((error as { errcode?: number }).errcode ?? 0)) return null;
    throw new ScriptStateUnreadable(error);
  }
}

/** Node 22 says on stderr that its SQLite is experimental as soon as it is loaded. */
function loadSqlite() {
  const { emitWarning } = process;
  process.emitWarning = () => {};
  try {
    return process.getBuiltinModule('node:sqlite');
  } finally {
    process.emitWarning = emitWarning;
  }
}

/**
 * What the CLI has to know to go on with a session, or null when it is not one to take over. `row`: what the
 * script noted of this file, and `all` of its session.
 */
function stateOf(
  path: string,
  { tool, ref }: Pick<Row, 'tool' | 'ref'>,
  row: Row | null,
  all: Row[],
  excludedDirs: string[],
  folders: Map<string, string>,
): (SessionState & { isHeld: boolean }) | null {
  try {
    const client = CLIENTS[tool];
    const sessionId = ref.slice(ref.indexOf(':') + 1);
    // <session>/<agent> is a subagent's transcript, which the CLI does not send.
    if (!client || sessionId.includes('/')) return null;
    const file = statSync(path, { throwIfNoEntry: false });
    if (!file) return null;
    const isSame = row?.sent === file.size && file.mtimeMs <= row.updated * 1000;
    // Something of it may go now, though the script was told to leave it here: it counts as sent.
    const isHeld = !isSame && ranIn(path, excludedDirs);
    if (isHeld && !row) return null; // it stays as all that is from before
    const last = isSame ? row : furthest(path, file.size, all);
    if (last?.sent === file.size && Date.now() - file.mtimeMs > RECENT_MS) return null;
    // Of another text by now the sender knows nothing: that goes under a name of its own.
    const isOther = !last && row !== null && row.sent > 0;
    const folder = dirname(dirname(path));
    const { parts = 0, updated = 0 } = last ?? row ?? {};
    return {
      client,
      sessionId,
      path: join(folders.get(folder) ?? folder, basename(dirname(path)), basename(path)),
      cwd: null, // the script does not note it: the session's next hook does
      private: false,
      ended: false,
      // Never inside a line: the sender would take the transcript for another text and send it all.
      offset: isHeld ? endOfLines(path) : (last?.sent ?? 0),
      parts: isHeld || last ? Math.max(1, parts) : isOther ? 0 : parts,
      version: isOther && !isHeld ? 2 : 1,
      // The script's own hash. The sender compares it when the session goes on, and sends one that
      // is another text by now from its start, as a new version.
      firstLine: isHeld ? scriptHashOf(firstLineOf(path)) : (last?.head ?? null),
      registeredAt: new Date().toISOString(),
      sentAt: isHeld || last ? new Date(updated * 1000).toISOString() : null,
      failures: 0,
      retryAt: null,
      lastCode: null,
      fromScript: true,
      isHeld,
    };
  } catch {
    return null; // it may not be read, or an odd row
  }
}

/**
 * The row of a session that says how far the text of this file went up, by the script's own rule: with the
 * same first line, and the same bytes before where it stopped. A session goes on under another path once
 * Codex archives it, or under another account: a file that such a longer one starts with went up whole.
 */
function furthest(path: string, size: number, all: Row[]): Row | null {
  const some = all.filter((row) => row.sent > 0);
  if (some.length === 0) return null;
  const head = scriptHashOf(firstLineOf(path));
  const tailOf = (file: string, at: number) =>
    createHash('sha1')
      .update(readRange(file, Math.max(0, at - TAIL_BYTES), at))
      .digest('hex');
  let best: Row | null = null;
  for (const row of some.filter((one) => one.head === head)) {
    const isLonger = row.sent > size;
    if (isLonger && !existsSync(row.path)) continue;
    const isAlike = isLonger
      ? tailOf(row.path, size) === tailOf(path, size)
      : row.tail === null || row.tail === tailOf(path, row.sent);
    const sent = isLonger ? endOfLines(path, size) : row.sent;
    if (isAlike && sent > (best?.sent ?? 0)) best = { ...row, sent };
  }
  return best;
}

/**
 * Whether a session ran in one of `dirs`, or below one, as the script tells it: by the name of the folder
 * Claude Code keeps it in, or by a directory that the start of its transcript names, or of a subagent's.
 */
function ranIn(path: string, dirs: string[]): boolean {
  if (dirs.length === 0) return false;
  const folder = `${basename(dirname(path))}-`;
  if (dirs.some((dir) => folder.startsWith(`${dashed(dir)}-`))) return true;
  return transcriptsOf(path).some((file) => {
    const start = Buffer.from(readTail(file, 0, START_BYTES, false)?.bytes ?? []);
    return dirs.some((dir) => {
      const cwd = `"cwd":${JSON.stringify(dir).slice(0, -1)}`;
      return start.includes(`${cwd}"`) || start.includes(`${cwd}/`);
    });
  });
}

/**
 * Each real folder of Claude Code transcripts, and what Claude Code calls it. The script notes
 * real paths, but a hook gets the path through the account's folder, whose `projects` may be a
 * link, and a session's state is found by that path.
 */
function projectFolders(home: string): Map<string, string> {
  const folders = new Map<string, string>();
  for (const name of readdirSync(home).sort()) {
    if (name !== '.claude' && !name.startsWith('.claude-')) continue;
    const folder = join(home, name, 'projects');
    const real = realOf(folder);
    if (!folders.has(real)) folders.set(real, folder);
  }
  return folders;
}

function realOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The script's settings, by their name without ONEBRAIN_CAPTURE_: its installer keeps them in a file. */
function readSettings(home: string): Map<string, string> {
  const file = join(home, '.config/onebrain-capture/capture.env');
  let text = '';
  try {
    if (statSync(file, { throwIfNoEntry: false })) text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new ScriptStateUnreadable(error); // it may name directories to hold back
  }
  const line = /^[ \t]*(?:export[ \t]+)?ONEBRAIN_CAPTURE_([A-Z_]+)[ \t]*=[ \t]*(.*?)[ \t]*$/gm;
  return new Map(
    [...text.matchAll(line)].map(([, name = '', value = '']) => [
      name,
      value.replace(/^(['"])(.*)\1$/, '$2'),
    ]),
  );
}

function excludedIn(settings: Map<string, string>): string[] {
  const named = (settings.get('EXCLUDE_DIRS') ?? '').split(':').map((dir) => dir.trim());
  const dirs = named.filter((dir) => dir.startsWith('/')).map((dir) => resolve(dir));
  return [...new Set(dirs.flatMap((dir) => [dir, realOf(dir)]))];
}

/** Where the script keeps its state, or null when it has none. */
function stateFileOf(home: string, settings: Map<string, string>): string | null {
  const own = settings.get('STATE');
  const usual = join(home, '.local/state');
  // A shell may set XDG_STATE_HOME and the script's timer run without it: then it is the usual one.
  const dirs = own
    ? [own]
    : [process.env.XDG_STATE_HOME || usual, usual].map((dir) => join(dir, 'onebrain-capture'));
  const files = dirs.map((dir) => join(dir, 'state.db'));
  return files.find((file) => statSync(file, { throwIfNoEntry: false })) ?? null;
}
