import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import {
  contextMarkers,
  cutBlock,
  END,
  findTomlKey,
  hasCaptureHook,
  removeBlock,
  removeOurs,
  START,
} from '../agents/files.ts';
import { filesOf, findFolders, type HarnessFolder } from '../agents/folders.ts';
import { type ClientName, clients } from '../agents/index.ts';
import { copiesOf, dropCopies, hasLedger, type UndoResult, undoAll } from '../agents/ledger.ts';
import { endAll } from '../capture/connection.ts';
import { readRefusal } from '../capture/refusal.ts';
import {
  captureStatus,
  keepNotes,
  type Lock,
  readSession,
  readSessions,
  takeLock,
  updateSession,
  waitingOf,
} from '../capture/state.ts';
import { holderOf, runs, STOP_MS, stopSenders } from '../capture/stop.ts';
import { isOff, OFF } from '../capture/switch.ts';
import { senderLock, targetOf } from '../capture/target.ts';
import { ApiError, CliError, type Command, getClient, type Io, unwrap } from '../client.ts';
import { configDir, installDir, UPKEEP } from '../config.ts';
import { takeHooksOut } from '../connect/capture-alone.ts';
import { clearDevice, type Device, readDevice } from '../device.ts';
import { CLI } from '../fail-open.ts';
import { asideRoot } from '../messages/mail.ts';
import { letGo } from '../messages/wake.ts';
import { syncCaptures } from './capture.ts';

const USAGE = 'Usage: onebrain disconnect';

/** How long what still waits may take to send. */
const SEND_MS = 20_000;
const ANSWER_SECONDS = 10;
/** How long the stub answers the hooks of sessions that were open. */
const STUB_MS = 7 * 24 * 60 * 60 * 1000;
/** Longer than another disconnect takes at most: both of its stops, sending and the key. */
const TURN_MS = 2 * STOP_MS + SEND_MS + ANSWER_SECONDS * 1000 + 30_000;

/** The steps, in their order. A test ends the process after one to see that a run again finishes. */
export const STEPS = ['stop', 'send', 'settings', 'key', 'cli', 'stop again', 'notes'] as const;
export type Step = (typeof STEPS)[number];

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const names = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);

/** Why something failed, never with what a file holds. */
function whyOf(error: unknown): string {
  if (error instanceof CliError) return error.message.replace(/\.$/, '');
  const { code, syscall } = (error ?? {}) as NodeJS.ErrnoException;
  return typeof code === 'string' ? `${syscall ?? 'file'} failed: ${code}` : 'it failed';
}

const isIn = (dir: string, path: string) => {
  const way = relative(dir, path);
  return way !== '' && !way.startsWith('..') && !isAbsolute(way);
};

const shortOf = (home: string, path: string) =>
  isIn(home, path) ? `~${sep}${relative(home, path)}` : path;

// 1. The senders are stopped by capture/stop.ts.

// 2. What still waits.

/** The settings of this machine's own key: one in the shell's environment is somebody else's. */
const machineEnv = (env: Io['env']): Io['env'] => ({
  ...env,
  ONEBRAIN_API_KEY: undefined,
  ONEBRAIN_TOKEN: undefined,
  ONEBRAIN_URL: undefined,
});

/** Sends what waits for this machine's key, all of it at once: no hook comes after this. */
async function sendRest(io: Io, held: Map<string, Lock>, limitMs: number): Promise<void> {
  const { home } = io;
  const env = machineEnv(io.env);
  const until = Date.now() + limitMs;
  const signal = AbortSignal.timeout(limitMs);
  const bounded = ((input: string | URL | Request, init?: RequestInit) =>
    fetch(input, { ...init, signal })) as typeof fetch;
  const machine: Io = {
    ...io,
    env,
    workspace: null,
    stdout: () => {},
    stderr: () => {},
    client: (options) => getClient({ ...options, env, home, fetch: bounded }),
  };
  const target = targetOf(machine);
  const ours = readSessions(home).filter((one) => (one.target ?? target.id) === target.id);
  const waiting = waitingOf(home, ours).map(({ path }) => path);
  if (waiting.length === 0) return;
  for (const path of waiting) {
    updateSession(home, path, { ended: true, retryAt: null, failures: 0 });
  }
  const lock = senderLock(home, target);
  held.get(lock)?.release();
  held.delete(lock);
  await syncCaptures(machine, {
    // It rests when nothing is left, or after a failure that a wait may mend.
    sleep: async (ms) => {
      const again = waiting.some((path) => {
        const { retryAt, failures } = readSession(home, path) ?? {};
        return retryAt && failures && failures < 3 && Date.parse(retryAt) < until;
      });
      if (!again || Date.now() >= until) throw new Error('done');
      await pause(ms);
    },
  });
  const mine = takeLock(lock);
  if (mine) held.set(lock, mine);
}

// 3. The settings files.

/** The settings files of a client's folder, as its adapter writes them. */
const settingsOf = (home: string, folder: HarnessFolder) => [
  ...new Set(Object.values(filesOf(home, folder))),
];

const isDoc = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * What the ledger can do. `created`: the files connect made, which are as they were when they are
 * missing. One there that cannot be read now may hold the only copy of a file's original.
 */
type Kept =
  | { state: 'none' | 'damaged' }
  | { state: 'unreadable'; why: string }
  | { state: 'kept'; created: Set<string> };

function readKept(file: string): Kept {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'none' };
    return { state: 'unreadable', why: whyOf(error) };
  }
  try {
    const { files } = JSON.parse(text) as { files?: unknown };
    if (isDoc(files)) {
      const made = Object.entries(files).filter(([, entry]) => isDoc(entry) && !entry.existed);
      return { state: 'kept', created: new Set(made.map(([path]) => path)) };
    }
  } catch {}
  return { state: 'damaged' };
}

function realOf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {}
  try {
    return join(realpathSync.native(dirname(path)), basename(path));
  } catch {
    return path;
  }
}

/** Whether a hook that notes sessions is still in a settings file, whatever put it there. */
const isHooked = (home: string, folders: HarnessFolder[]) =>
  folders.some((folder) => {
    try {
      return folder.ownsHooks && hasCaptureHook(filesOf(home, folder).hooks, folder.client);
    } catch {
      return false; // it may not be read
    }
  });

/** What is said of one harness: the files that are as they were, and of the others what became of each. */
type Told = { whole: Set<string>; more: string[] };

function putBack(io: Io, folders: HarnessFolder[], left: string[]): string[] {
  const { home } = io;
  const dir = installDir(home);
  const short = (path: string) => shortOf(home, path);
  const ledger = join(configDir(home), 'connect.json');
  // The ledger names real paths. Asked now: a file that connect made is gone afterwards.
  const owners = new Map(
    folders.flatMap((folder) =>
      settingsOf(home, folder).map((path) => [realOf(path), clients[folder.client].label] as const),
    ),
  );
  // Asked now too: what the open sessions started, where no stub of ours takes its place.
  const others = new Set(
    folders
      .filter((folder) => isHooked(home, [folder]))
      .map((folder) => filesOf(home, folder).hooks)
      .filter((path) => !startsCopy(home, path)),
  );
  const told = new Map<string, Told>();
  const of = (label: string) => {
    const known = told.get(label) ?? { whole: new Set(), more: [] };
    told.set(label, known);
    return known;
  };

  for (const { client } of folders) of(clients[client].label); // in this order, whatever undo's is
  const kept = readKept(ledger);
  // Null: undo did not run through, and the ledger keeps every file for the next run.
  let results: UndoResult[] | null = null;
  if (kept.state === 'kept') {
    try {
      results = undoAll(home);
    } catch (error) {
      left.push(`your settings files: ${whyOf(error)}`);
    }
  } else if (kept.state === 'unreadable') {
    left.push(`${short(ledger)}: ${kept.why}, so your settings files were left as they are`);
  }
  for (const { path, result, reason } of results ?? []) {
    const one = of(owners.get(path) ?? short(path));
    const made = kept.state === 'kept' && kept.created.has(path);
    if (result === 'restored' || result === 'deleted' || (result === 'missing' && made)) {
      one.whole.add(path);
    } else if (result === 'missing') one.more.push(`${short(path)} is not there any more`);
    else if (result === 'failed') {
      one.more.push(`${short(path)} could not be put back`);
      left.push(`${short(path)}: ${reason}`);
    } else {
      one.more.push(
        `${short(path)} was changed by someone else since, so only our part was taken out`,
      );
      if (basename(path) === 'config.toml') cutServer(path, one);
    }
  }
  // The hooks that note sessions go as onebrain capture off takes them out, whatever put them there
  // and whatever they start: capture on without a connect, or before one, which undo gave back. Not
  // where the ledger can still put a file back.
  const stuck = new Set((results ?? []).filter((one) => !isDone(one)).map(({ path }) => path));
  let restart = false;
  if (kept.state !== 'unreadable' && (kept.state !== 'kept' || results)) {
    const hooked = folders.filter(
      (folder) => folder.ownsHooks && !stuck.has(realOf(filesOf(home, folder).hooks)),
    );
    const { changed, failed } = takeHooksOut(home, hooked);
    for (const path of changed) tookOut(path);
    restart = changed.some((path) => others.has(path));
    for (const { path, why } of failed) {
      stuck.add(realOf(path));
      left.push(`${short(path)}: ${why.replace(/\.$/, '')}`);
    }
  }
  // Our other parts go by their names only where no ledger can still put a file back, and only out of
  // the files that start the installed copy: what else onebrain init wrote elsewhere stays, also in a
  // file that two folders share. With a ledger that did its work they are what one lost before kept.
  if (kept.state === 'none' || kept.state === 'damaged' || results?.every(isDone)) {
    const before = left.length;
    const changed = takeOut();
    const damaged = kept.state === 'damaged';
    const copies = kept.state === 'none' ? copiesOf(home) : null;
    if (damaged || (kept.state === 'none' && changed)) {
      const look = copies
        ? `. Copies of what they held are in ${short(copies)}, until you run onebrain disconnect again`
        : '';
      left.push(
        `${short(ledger)} ${damaged ? 'is damaged' : 'is gone'}, so nobody knows what your settings held before. Look whether autoMemoryEnabled in Claude Code's settings.json and memories in Codex's config.toml are still false${damaged ? ', then delete that file' : look}`,
      );
    } else if (copies && left.length === before) {
      // Nothing of ours is in a settings file: a run was killed before or after its ledger.
      try {
        dropCopies(home);
      } catch (error) {
        left.push(`${short(copies)}: ${whyOf(error)}`);
      }
    }
  }
  for (const folder of folders) {
    // They start another copy of the CLI, with another sign-in than this machine's key.
    const { more } = of(clients[folder.client].label);
    const line = 'the brief and recall hooks that onebrain init wrote stay';
    const path = filesOf(home, folder).hooks;
    if (hasBrief(path, folder.client) && !startsCopy(home, path) && !more.includes(line)) {
      more.push(line);
    }
  }
  const lines = [...told]
    .filter(([, { whole, more }]) => whole.size + more.length > 0)
    .map(([label, { whole, more }]) => {
      const n = whole.size;
      const same =
        n === 1 ? '1 settings file is as it was' : `${n} settings files are as they were`;
      return `${label}: ${[...(n > 0 ? [same] : []), ...more].join('; ')}.`;
    });
  if (restart) {
    lines.push(
      'Restart the sessions that are open: until then they keep the hook they started with, and may still be sent.',
    );
  }
  return lines;

  /** Says that our part is out of a file, once, and no more that it is as it was. */
  function tookOut(path: string) {
    const real = realOf(path);
    const label = owners.get(real);
    if (label === undefined) return;
    const { whole, more } = of(label);
    const line = `our part was taken out of ${short(path)}`;
    whole.delete(real);
    if (!more.includes(line)) more.push(line);
  }

  /** Our hooks and server by their names, out of each file that starts the copy. Whether any went. */
  function takeOut(): boolean {
    let changed = false;
    const done = new Set<string>();
    for (const folder of folders) {
      const one = of(clients[folder.client].label);
      for (const path of settingsOf(home, folder)) {
        if (done.has(realOf(path)) || stuck.has(realOf(path)) || !startsCopy(home, path)) continue;
        done.add(realOf(path));
        const isToml = basename(path) === 'config.toml';
        try {
          if ((isToml ? removeBlock(path) : removeOurs(path, folder.client)).length > 0) {
            tookOut(path);
            changed = true;
          }
        } catch (error) {
          left.push(`${short(path)}: ${whyOf(error)}`); // and on with the others
        }
        if (isToml) cutServer(path, one);
      }
    }
    return changed;
  }

  /** Codex may write config.toml without our marker lines: then our server is found by its name. */
  function cutServer(path: string, { more }: Told) {
    try {
      const raw = readFileSync(path, 'utf8');
      const spot = findTomlKey(raw, 'mcp_servers.onebrain', 'command');
      if (!spot) return;
      const { lines, header, end } = spot;
      const table = lines.slice(header, end).join('\n').replaceAll('\\\\', '\\');
      if (!table.includes(dir)) {
        more.push(`its [mcp_servers.onebrain] table starts something else and stays`);
        return;
      }
      const before = lines.slice(0, header).join('\n');
      const after = cutBlock([START, ...lines.slice(header), END].join('\n'));
      const kept = after || !before.trim() ? before : before.trimEnd();
      replaceFile(path, [...(kept ? [kept] : []), after].join('\n'));
    } catch (error) {
      left.push(`the [mcp_servers.onebrain] table in ${short(path)}: ${whyOf(error)}`);
    }
  }
}

const isDone = ({ result }: UndoResult) => result !== 'failed';

/** Whether a settings file has the hooks that print: the brief, or what is known about a prompt. */
function hasBrief(path: string, client: ClientName): boolean {
  try {
    const text = readFileSync(path, 'utf8');
    return Object.values(contextMarkers(client)).some((marker) => text.includes(marker));
  } catch {
    return false;
  }
}

/**
 * Whether a settings file still starts the installed copy, by a hook or the MCP server: then what of
 * ours is in it is connect's. The path as it is written in JSON or TOML, also in PowerShell's quotes.
 */
function startsCopy(home: string, path: string): boolean {
  const dir = `${installDir(home)}${sep}`;
  const forms = [dir, dir.replaceAll("'", "''")].flatMap((one) => [
    one,
    JSON.stringify(one).slice(1, -1),
  ]);
  try {
    const text = readFileSync(path, 'utf8');
    return forms.some((form) => text.includes(form));
  } catch {
    return false;
  }
}

/** Writes beside the file and renames: Codex never reads half of it. */
function replaceFile(path: string, text: string): void {
  const real = realOf(path);
  const beside = `${real}.${process.pid}.onebrain-tmp`;
  try {
    const mode = statSync(real).mode & 0o7777;
    writeFileSync(beside, text, { mode });
    chmodSync(beside, mode);
    renameSync(beside, real);
  } finally {
    rmSync(beside, { force: true });
  }
}

// 4. The key.

/** Of a key that connect did not get for this machine: only that one is this command's to end. */
const STAYS = 'it stays valid until an admin revokes it, in Agents and keys on the admin page.';

const REFUSED = "This machine's key was no longer valid.";

/** Ends the key this machine calls with. Answers what became of it, or throws why it is still valid. */
async function endKey(io: Io): Promise<string> {
  const { api } = await getClient({
    env: machineEnv(io.env),
    home: io.home,
    needWorkspace: false,
    fetch: ((input: string | URL | Request, init?: RequestInit) =>
      fetch(input, {
        ...init,
        signal: AbortSignal.timeout(ANSWER_SECONDS * 1000),
      })) as typeof fetch,
  });
  try {
    const result = await api.DELETE('/v1/device');
    unwrap(result);
    if (result.response.status === 204) return "This machine's key is revoked.";
  } catch (error) {
    if (error instanceof ApiError && error.status === 401 && error.code === 'unauthorized') {
      return REFUSED;
    }
    if (error instanceof ApiError) {
      throw new CliError(`the server answered with an error (${error.code})`);
    }
    if ((error as Error).name === 'TimeoutError') {
      throw new CliError(`the server did not answer in ${ANSWER_SECONDS} seconds`);
    }
    if (error instanceof TypeError && error.message === 'fetch failed') {
      throw new CliError('the server cannot be reached');
    }
  }
  // A 200, or a body that is not JSON: a wifi login page, another server at this address.
  throw new CliError('the server did not answer as One Brain does');
}

// 5. The files of our own.

const STUB = '// onebrain was disconnected from this machine.';

/**
 * What stays where the hooks start the CLI. A session that is open keeps its hooks until it is
 * restarted, and Claude Code, Codex and Gemini CLI show the person an error when a hook's file is
 * gone (Cursor only logs it). So this takes the hook's input, says nothing and exits 0. It runs as
 * either kind of module: no package.json is beside it.
 */
const stubOf = (home: string, file: string, ends: number) => {
  const dirs = [];
  for (let dir = dirname(file); isIn(join(home, '.local', 'share'), dir); dir = dirname(dir)) {
    dirs.push(dir);
  }
  return `${STUB} A session that was open then
// still starts its hooks here, and this says nothing. Delete it once those sessions are restarted.
if (process.argv[2] !== 'mcp' && !process.stdin.isTTY) process.stdin.on('error', () => {}).resume();
if (Date.now() > ${ends}) {
  const { rmSync, rmdirSync } = process.getBuiltinModule('node:fs');
  try {
    rmSync(${JSON.stringify(file)}, { force: true });
    for (const dir of ${JSON.stringify(dirs)}) rmdirSync(dir);
  } catch {}
}
`;
};

/** Whether connect's copy of the CLI is there, and not only the stub. */
function isInstalled(home: string): boolean {
  const dir = installDir(home);
  if (!existsSync(dir)) return false;
  try {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .some(
        (entry) =>
          !entry.isFile() ||
          !readFileSync(join(entry.parentPath, entry.name), 'utf8').startsWith(STUB),
      );
  } catch {
    return true; // something is there that may not be read: it is not known to be gone
  }
}

/** The files that the hook onebrain wrote in this folder starts: Node and the CLI. */
function hooksOf(home: string, { client, env }: HarnessFolder): string[] {
  let command = '';
  try {
    command = clients[client].installedHook(home, env) ?? '';
  } catch {} // an entry of a shape the harness would not run either
  // In double quotes, or in PowerShell's single ones with every quote in the path doubled.
  return [...command.matchAll(/"([^"]+)"|'((?:[^']|'')+)'/g)].map(
    ([, plain, quoted = '']) => plain ?? quoted.replace(/(['\u2018\u2019\u201a\u201b])\1/g, '$1'),
  );
}

/** Where the entry of an npm package is: in a copy of the package, or under npm's --prefix. */
const ENTRIES = ['dist/index.js', 'node_modules/@useonebrain/cli/dist/index.js'];

/** What the hooks start in the installed copy. After an earlier run no settings file names it. */
function startedFiles(home: string, folders: HarnessFolder[]): string[] {
  const dir = installDir(home);
  const known = [CLI, ...ENTRIES.map((name) => join(dir, name))].filter((path) => existsSync(path));
  const all = [...folders.flatMap((folder) => hooksOf(home, folder)), ...known];
  return [...new Set(all)].filter((path) => isIn(dir, path));
}

/**
 * Puts the stub in the place of each file a hook starts, each in one step: a hook that starts just
 * now finds the one or the other. Then the rest of the copy goes. Until that is done the copy counts
 * as installed, so a run again finishes it. Answers whether a stub is there.
 */
function removeCli(home: string, files: string[], ends: number): boolean {
  const dir = installDir(home);
  // What an update that was ended left beside the copy (newFolder and putInPlace, install.ts).
  for (const name of names(dirname(dir))) {
    if (/^cli\.\d+\.(new|old)$/.test(name)) {
      rmSync(join(dirname(dir), name), { recursive: true, force: true, maxRetries: 3 });
    }
  }
  if (!existsSync(dir)) return false;
  for (const file of files) {
    const beside = `${file}.${process.pid}.onebrain-tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(beside, stubOf(home, file, ends));
      renameSync(beside, file);
    } finally {
      rmSync(beside, { force: true });
    }
  }
  if (!prune(dir, new Set(files))) rmSync(dir, { recursive: true, force: true });
  return files.length > 0;
}

/** Deletes what is in a folder but the files to keep. Answers whether any is left. */
function prune(dir: string, keep: Set<string>): boolean {
  let any = false;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const holds = entry.isDirectory() && [...keep].some((file) => isIn(path, file));
    if (keep.has(path) || (holds && prune(path, keep))) any = true;
    else rmSync(path, { recursive: true, force: true, maxRetries: 3 });
  }
  return any;
}

/**
 * What capture noted here goes, but a note of each session (keepNotes), and that capture was switched
 * off: a new connect does not switch it on. What `onebrain private` marked is in a file of its own, and
 * stays too, and so does that the sessions of the script onebrain-capture were taken over: once more, what
 * was said elsewhere since would count as the script's. Answers how many notes stay.
 */
function noteSessions(home: string): number {
  const notes = keepNotes(home);
  // The two locks only stay behind when the sender ended while it updated the CLI.
  const ours = [UPKEEP, 'upkeep.lock', 'cli.lock'];
  for (const name of names(configDir(home))) {
    if (ours.includes(name) || (/^capture[.-]/.test(name) && name !== OFF)) {
      rmSync(join(configDir(home), name), { recursive: true, force: true, maxRetries: 3 });
    }
  }
  return notes;
}

/**
 * Removes the mail folders of the sessions here (messages/mail.ts). A process that waits for an idle
 * session reads the FIFO in its folder, and is told to end before that goes. The hooks of a session
 * that is open end at their first test from then on.
 */
function removeMail(mail: string): void {
  if (!existsSync(mail)) return;
  for (const entry of readdirSync(mail, { recursive: true, withFileTypes: true })) {
    if (entry.isFIFO()) letGo(entry.parentPath);
  }
  rmSync(mail, { recursive: true, force: true, maxRetries: 3 });
}

/**
 * One disconnect at a time: a second one would end the first as if it were a sender. It waits for
 * the first, and then finds what is left. Null: there is no folder to hold the lock in, or none it
 * may write, and the steps say what is in the way. `cutOff`: an earlier one never got to its end.
 */
async function takeTurn(home: string): Promise<{ lock: Lock | null; cutOff: boolean } | 'busy'> {
  const file = join(configDir(home), 'disconnect.lock');
  for (const until = Date.now() + TURN_MS; ; await pause(100)) {
    // One that ends by itself takes its lock away first.
    const holder = holderOf(file);
    const cutOff = holder !== null && !runs(holder) && existsSync(file);
    try {
      const lock = takeLock(file);
      if (lock) return { lock, cutOff };
    } catch {
      return { lock: null, cutOff };
    }
    if (Date.now() >= until) return 'busy';
  }
}

/**
 * The whole of it. Each step is tried, whatever became of the one before. Tests shorten the limits,
 * and may end the process `after` a step.
 */
export async function disconnect(
  io: Io,
  {
    sendMs = SEND_MS,
    stopMs = STOP_MS,
    after = () => {},
  }: { sendMs?: number; stopMs?: number; after?: (step: Step) => void } = {},
): Promise<number> {
  const turn = await takeTurn(io.home);
  if (turn === 'busy') {
    io.stderr(
      'Another onebrain disconnect is still at work here. Run this again once it is done.\n',
    );
    return 1;
  }
  try {
    return await disconnectNow(io, { sendMs, stopMs, after, cutOff: turn.cutOff });
  } finally {
    turn.lock?.release();
  }
}

async function disconnectNow(
  io: Io,
  {
    sendMs,
    stopMs,
    after,
    cutOff,
  }: { sendMs: number; stopMs: number; after: (step: Step) => void; cutOff: boolean },
): Promise<number> {
  const { home } = io;
  const keyFile = join(configDir(home), 'device.json');
  const hasKey = existsSync(keyFile);
  const folders = findFolders(home, io.env);
  // Neither the key nor the hooks tell of a run that was cut off once it had taken the hooks out.
  const isLeft = () => hasLedger(home) || isInstalled(home) || isHooked(home, folders);
  if (!hasKey && !cutOff && !isLeft()) {
    io.stdout('This machine is not connected.\n');
    try {
      // What a run left that was killed, or that found its ledger lost.
      if (dropCopies(home)) io.stdout('The copies it still had of settings files are deleted.\n');
      return 0;
    } catch (error) {
      io.stderr(
        `Left:\n  - ${shortOf(home, copiesOf(home) ?? configDir(home))}: ${whyOf(error)}.\n`,
      );
      return 1;
    }
  }
  const device: Device | null = readDevice(home);
  const files = startedFiles(home, folders);
  const left: string[] = [];
  const lines: string[] = [];
  const held = new Map<string, Lock>();
  /** False: the step failed, and `left` says why. */
  const attempt = async (what: string, step: () => unknown) => {
    try {
      await step();
      return true;
    } catch (error) {
      left.push(`${what}: ${whyOf(error)}`);
      return false;
    }
  };
  const stop = async () => {
    let running: string[] = [];
    const done = await attempt('the senders of sessions', async () => {
      running = await stopSenders(home, held, stopMs);
    });
    left.push(...running);
    return done && running.length === 0;
  };

  // The key file goes last, once nothing of capture is left to do: until then a run again sees
  // that this machine is not done with, though the settings files and the copy may be.
  let finished = await stop();
  after('stop');
  if (device) await attempt('the sessions that waited', () => sendRest(io, held, sendMs));
  after('send');
  let waiting = 0;
  try {
    waiting = captureStatus(home).waiting;
  } catch {}
  const target = targetOf({ env: {}, home });
  let isRefused = readRefusal(home, target.id)?.own === true;
  await attempt('your settings files', () => lines.push(...putBack(io, folders, left)));
  after('settings');
  if (device && !device.own) {
    lines.push(
      `The key in ${shortOf(home, keyFile)} was not made for this machine, and other machines may use it: ${STAYS}`,
    );
  } else if (hasKey) {
    const whose = device ? ` (agent ${device.agentId} at ${device.url})` : '';
    try {
      if (!device) throw new CliError(`${shortOf(home, keyFile)} could not be read`);
      const ended = await endKey(io);
      isRefused ||= ended === REFUSED;
      lines.push(ended);
    } catch (error) {
      left.push(
        `this machine's key${whose}: ${whyOf(error)}. It stays valid until an admin revokes it`,
      );
    }
  }
  if (io.env.ONEBRAIN_API_KEY) lines.push(`The key in ONEBRAIN_API_KEY was not touched: ${STAYS}`);
  after('key');
  await attempt('what of your sessions may be sent later', () => {
    for (const path of endAll(home, io.env, device && target, isRefused)) {
      lines.push(`${shortOf(home, path)} was damaged and is set aside: what waited is not sent.`);
    }
  });
  await attempt(shortOf(home, installDir(home)), () => {
    const ends = hasLedger(home) || isHooked(home, folders) ? Infinity : Date.now() + STUB_MS;
    if (removeCli(home, files, ends)) {
      lines.push(
        `Restart the sessions that are open: their hooks now start a small file in ${shortOf(home, installDir(home))} that does nothing. After that it can be deleted.`,
      );
    }
  });
  after('cli');
  finished = (await stop()) && finished; // one that a hook started since
  after('stop again');
  let notes = 0;
  const noted = await attempt('what was noted of your sessions', () => {
    notes = noteSessions(home);
  });
  const mail = join(configDir(home), 'mail');
  const dropped = await attempt(shortOf(home, mail), () => {
    for (const folder of [mail, asideRoot(home)]) removeMail(folder);
  });
  finished &&= noted && dropped;
  after('notes');
  if (finished) await attempt(shortOf(home, keyFile), () => clearDevice(home));

  if (notes > 0) {
    const where = shortOf(home, join(configDir(home), 'sessions'));
    lines.push(
      `${notes === 1 ? 'A note of 1 session stays' : `Notes of ${notes} sessions stay`} in ${where}: how far each was sent and whether it was private, without its text or folders. Connected again, none of it goes twice or to more people.`,
    );
  }
  if (isOff(home)) {
    lines.push(
      'Session capture stays off here, also when this machine is connected again. To switch it on then: onebrain capture on.',
    );
  }
  if (waiting > 0) {
    lines.push(
      waiting === 1
        ? '1 session was not sent to the end. It stays where its harness keeps it.'
        : `${waiting} sessions were not sent to the end. They stay where their harness keeps them.`,
    );
  }
  lines.push('Memories stay on the server.');
  if (left.length === 0) lines.push('This machine is disconnected.');
  io.stdout(`${lines.join('\n')}\n`);
  if (left.length === 0) return 0;
  io.stderr(`Left:\n${left.map((one) => `  - ${one}.`).join('\n')}\n`);
  if (isLeft() || existsSync(keyFile)) {
    io.stderr('Once that is mended, run onebrain disconnect again for the rest.\n');
  }
  return 1;
}

export default {
  name: 'disconnect',
  describe: `Undo onebrain connect: send what still waits, for at most 20 seconds, put every settings file back as it was, revoke the key that connect got for this machine and delete what One Brain keeps here. The hooks that send your sessions go too where onebrain capture on or onebrain init wrote them. Memories stay on the server, and the folders you marked private stay marked. Exit 1 when something is left, with what it is.\n\n${USAGE}`,
  run: async (args, io) => {
    if (args.length > 0) {
      io.stderr(`${USAGE}\n`);
      return 2;
    }
    return disconnect(io);
  },
} satisfies Command;
