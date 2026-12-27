// What the CLI changed in each settings file, so `onebrain disconnect` can put every one back as
// it was. One entry per real path: on our own machines about 150 ~/.claude-*/settings.json links
// point at 2 files. The original bytes are kept beside it, each in a file of its own: the ledger is
// written anew at every change, and 150 accounts' .claude.json are 90 MB. Settings can hold secrets
// (an `env` block), so all of it is 0600, never printed, and no reason it gives quotes a file.
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { CliError } from '../client.ts';
import { configDir, ensureConfigDir } from '../config.ts';
import { withLockSync } from '../credentials.ts';
import {
  cutBlock,
  cutServer,
  END,
  type Format,
  findTomlKey,
  insideValues,
  type JsonKeyEdit,
  type KeyEdit,
  markersOf,
  routeWrites,
  type TomlKeyEdit,
} from './files.ts';
import { type ClientName, clients } from './index.ts';

export type UndoResult = {
  path: string;
  result: 'restored' | 'deleted' | 'edited' | 'missing' | 'failed';
  reason?: string;
};

type Entry = {
  format: Format;
  existed: boolean;
  /** SHA-256 of the bytes before onebrain first wrote it, the name they are kept under. Null when it did not exist. */
  original: string | null;
  mode: number | null;
  /** SHA-256 of what onebrain wrote last. */
  written: string;
  /** SHA-256 of what that write replaced: what the file still holds when the write never landed. */
  replaced: string | null;
  /** Someone else changed it between two of onebrain's writes: never put back whole, only cleaned. */
  mixed?: boolean;
  /** The highest folder made for it, removed with it when empty. */
  madeDir?: string;
  keys?: KeyEdit[];
};
type Ledger = { version: 1; files: Record<string, Entry> };
type Doc = Record<string, unknown>;

const ledgerPath = (home: string) => join(configDir(home), 'connect.json');
const originalsDir = (home: string) => join(configDir(home), 'connect-originals');

/** True when this home was connected and not undone. */
export function hasLedger(home: string): boolean {
  return existsSync(ledgerPath(home));
}

/**
 * From here on, this process records every settings file it changes under `home`. `wrote` is told
 * the real path of each one.
 */
export function useLedger(home: string, wrote: (path: string) => void = () => {}): void {
  routeWrites((path, content, format, edits) =>
    locked(home, () => wrote(record(home, path, content, format, edits))),
  );
}

/** Puts everything back and deletes the ledger. A file that fails keeps its entry for next time. */
export function undoAll(home: string): UndoResult[] {
  if (!existsSync(configDir(home))) return [];
  return locked(home, () => undoEntries(home));
}

/**
 * One process at a time for each home: two at once would each save a ledger without the other's
 * entries, and the originals in them would be lost.
 */
function locked<T>(home: string, inside: () => T): T {
  const busy = () =>
    new CliError('Another onebrain is changing your settings files. Try again in a moment.');
  return withLockSync(join(ensureConfigDir(home), 'connect.lock'), busy, inside);
}

function undoEntries(home: string): UndoResult[] {
  const ledger = readLedger(home);
  const results: UndoResult[] = [];
  // Last written first: a folder made for one file may hold files written after it.
  for (const [path, entry] of Object.entries(ledger.files).reverse()) {
    try {
      results.push({ path, result: undo(path, entry, originalOf(home, entry)) });
      delete ledger.files[path];
    } catch (error) {
      results.push({ path, result: 'failed', reason: reasonOf(error) });
    }
  }
  saveLedger(home, ledger);
  dropOriginals(home, ledger);
  return results;
}

/** Records the write and makes it. Answers the file's real path. */
function record(
  home: string,
  path: string,
  content: string,
  format: Format,
  edits: KeyEdit[],
): string {
  const real = realOf(path);
  const ledger = readLedger(home);
  const now = readOrNull(real);
  const old = ledger.files[real];
  let entry: Entry;
  if (old && now) {
    // Connecting again keeps the first original. A change since our last write is mixed in with it.
    entry = old;
    if (!asWeLeftIt(old, now) && old.original !== sha(now)) entry.mixed = true;
  } else {
    // New, or deleted since: what it holds now is what undo gives back.
    entry = {
      format,
      existed: now !== null,
      original: now && keepOriginal(home, now),
      mode: now ? modeOf(real) : null,
      written: '',
      replaced: null,
    };
    const madeDir = old?.madeDir ?? highestMissing(dirname(real));
    if (madeDir) entry.madeDir = madeDir;
  }
  const keys = mergeKeys(entry.keys ?? [], edits);
  if (keys.length > 0) entry.keys = keys;
  entry.written = sha(Buffer.from(content));
  entry.replaced = now && sha(now);
  ledger.files[real] = entry;
  // The ledger first: a crash between the two writes must not lose the original.
  saveLedger(home, ledger);
  mkdirSync(dirname(real), { recursive: true });
  writeAtomic(real, content, now ? modeOf(real) : undefined);
  return real;
}

/** Keeps a file's bytes for undo, and answers the name they are kept under. */
function keepOriginal(home: string, bytes: Buffer): string {
  const name = sha(bytes);
  const path = join(originalsDir(home), name);
  if (!existsSync(path)) {
    mkdirSync(originalsDir(home), { recursive: true, mode: 0o700 });
    writeAtomic(path, bytes, 0o600);
  }
  return name;
}

function originalOf(home: string, { original }: Entry): Buffer | null {
  if (original === null) return null;
  const bytes = readOrNull(join(originalsDir(home), original));
  // Half of it, or another text, must never take the place of a settings file.
  if (!bytes || sha(bytes) !== original) {
    throw new UndoFailure('the copy of what it held before is gone or damaged');
  }
  return bytes;
}

/** Deletes the originals that no entry needs any more: they may hold secrets. */
function dropOriginals(home: string, ledger: Ledger): void {
  const needed = new Set(Object.values(ledger.files).map(({ original }) => original));
  if (needed.size === 0) rmSync(originalsDir(home), { recursive: true, force: true });
  else if (existsSync(originalsDir(home))) {
    for (const name of readdirSync(originalsDir(home))) {
      if (!needed.has(name)) rmSync(join(originalsDir(home), name), { force: true });
    }
  }
}

/** The folder of the copies, when there is one. */
export function copiesOf(home: string): string | null {
  return existsSync(originalsDir(home)) ? originalsDir(home) : null;
}

/**
 * Deletes the copies of settings files that no ledger names: a run that was killed between the two
 * leaves them, and they may hold secrets. With a ledger, also a damaged one, it deletes none, and
 * never a file that is no copy of ours. Answers whether any went.
 */
export function dropCopies(home: string): boolean {
  if (copiesOf(home) === null) return false;
  return locked(home, () => {
    if (hasLedger(home)) return false; // under the lock: a connect may have begun since
    sweep(ledgerPath(home));
    const ours = readdirSync(originalsDir(home)).filter(
      (name) => /^[0-9a-f]{64}$/.test(name) || (name.startsWith('.') && name.endsWith(TEMP)),
    );
    for (const name of ours) rmSync(join(originalsDir(home), name), { force: true });
    if (readdirSync(originalsDir(home)).length === 0) rmdirSync(originalsDir(home));
    return ours.length > 0;
  });
}

/**
 * True when nobody else changed the file: it holds our last write, or what that write was to replace
 * when it never landed (it failed, or the process stopped between the ledger and the file).
 */
const asWeLeftIt = (entry: Entry, now: Buffer) =>
  [entry.written, entry.replaced].includes(sha(now));

/** Keeps the first earlier value of a key, unless the person changed it since we set it. */
function mergeKeys(kept: KeyEdit[], edits: KeyEdit[]): KeyEdit[] {
  const out = [...kept];
  for (const edit of edits) {
    const i = out.findIndex((k) => keyId(k) === keyId(edit));
    const prior = out[i];
    if (prior && same(beforeOf(edit), prior.value)) out[i] = keepFirst(prior, edit);
    else if (prior) out[i] = edit;
    else out.push(edit);
  }
  return out;
}

const keepFirst = (prior: KeyEdit, edit: KeyEdit): KeyEdit =>
  'path' in prior ? { ...prior, value: edit.value } : { ...prior, value: String(edit.value) };
const keyId = (edit: KeyEdit) =>
  JSON.stringify('path' in edit ? edit.path : [`[${edit.table}]`, edit.key]);
const beforeOf = (edit: KeyEdit) =>
  'path' in edit ? (edit.had ? edit.before : undefined) : edit.before;

function undo(path: string, entry: Entry, original: Buffer | null): UndoResult['result'] {
  sweep(path);
  const now = readOrNull(path);
  if (now === null) {
    if (!entry.existed) removeMadeDirs(path, entry.madeDir);
    return 'missing';
  }
  if (!entry.mixed && asWeLeftIt(entry, now)) {
    if (original === null) return remove(path, entry.madeDir);
    writeAtomic(path, original, entry.mode ?? undefined);
    return 'restored';
  }
  if (original?.equals(now)) return 'restored';
  const text = now.toString('utf8');
  const before = original?.toString('utf8') ?? null;
  // Last set first: the table made for one key may hold keys set after it.
  const keys = [...(entry.keys ?? [])].reverse();
  const cleaned =
    entry.format === 'json'
      ? cleanJson(
          text,
          before,
          keys.filter((k): k is JsonKeyEdit => 'path' in k),
        )
      : cleanToml(
          text,
          before,
          keys.filter((k): k is TomlKeyEdit => 'table' in k),
        );
  if (original === null && cleaned.empty) return remove(path, entry.madeDir);
  if (cleaned.text !== text) writeAtomic(path, cleaned.text, modeOf(path));
  return original?.equals(Buffer.from(cleaned.text)) ? 'restored' : 'edited';
}

/** What is in the command of every hook of ours, for every client. */
const MARKERS = (Object.keys(clients) as ClientName[]).flatMap(markersOf);
const ours = (command: unknown) =>
  typeof command === 'string' && MARKERS.some((marker) => command.includes(marker));

/**
 * Takes out our hooks (with a group or event list they leave empty), our MCP server and our keys
 * whose value is still ours, and keeps everything else. `original` says what was there before us.
 */
function cleanJson(text: string, original: string | null, keys: JsonKeyEdit[]) {
  const doc = parseDoc(text);
  if (!doc) throw new UndoFailure('it is no longer a JSON object');
  const was: Doc = (original === null ? null : parseDoc(original)) ?? {};
  const hooks = doc.hooks;
  if (isDoc(hooks)) {
    const wasHooks = isDoc(was.hooks) ? was.hooks : {};
    for (const [event, list] of Object.entries(hooks)) {
      if (!Array.isArray(list)) continue;
      const kept = withoutOurHooks(list);
      // An earlier onebrain init may have made the list we empty, so it being there before is no
      // reason to keep it. One that was empty before us stays.
      if (kept.length === 0 && list.length > 0 && !same(wasHooks[event], [])) delete hooks[event];
      else hooks[event] = kept;
    }
    if (Object.keys(hooks).length === 0 && !same(was.hooks, {})) {
      delete doc.hooks;
      // Cursor's hooks.json needs a version beside its hooks: init added it with them.
      if (doc.version === 1 && !('version' in was)) delete doc.version;
    }
  }
  const servers = doc.mcpServers;
  if (isDoc(servers) && 'onebrain' in servers) {
    const before = isDoc(was.mcpServers) ? was.mcpServers.onebrain : undefined;
    if (before === undefined) delete servers.onebrain;
    else servers.onebrain = before;
    if (Object.keys(servers).length === 0 && !('mcpServers' in was)) delete doc.mcpServers;
  }
  for (const key of keys) unsetJsonKey(doc, was, key);
  return { text: `${JSON.stringify(doc, null, 2)}\n`, empty: Object.keys(doc).length === 0 };
}

/**
 * An event's entries without ours: Cursor's flat `{ command }` ones, and our handlers in the
 * `{ hooks: [...] }` groups of the other clients.
 */
function withoutOurHooks(list: unknown[]): unknown[] {
  const kept: unknown[] = [];
  for (const entry of list) {
    if (isDoc(entry) && ours(entry.command)) continue;
    if (isDoc(entry) && Array.isArray(entry.hooks)) {
      const handlers = entry.hooks.filter((handler) => !(isDoc(handler) && ours(handler.command)));
      if (handlers.length === 0 && entry.hooks.length > 0) continue;
      entry.hooks = handlers;
    }
    kept.push(entry);
  }
  return kept;
}

/** Puts back the earlier value of a key that still has ours; a value the person set since stays. */
function unsetJsonKey(doc: Doc, was: Doc, key: JsonKeyEdit): void {
  const parents = [doc];
  for (const step of key.path.slice(0, -1)) {
    const next = parents.at(-1)?.[step];
    if (!isDoc(next)) return;
    parents.push(next);
  }
  const at = parents.at(-1);
  const last = key.path.at(-1);
  if (!at || last === undefined || !Object.hasOwn(at, last) || !same(at[last], key.value)) return;
  if (key.had) {
    at[last] = key.before;
    return;
  }
  delete at[last];
  // The objects made to hold it go too, when empty and not there before.
  for (let i = parents.length - 1; i > 0; i--) {
    const parent = parents[i - 1];
    const step = key.path[i - 1];
    if (!parent || step === undefined) return;
    if (Object.keys(parents[i] ?? {}).length > 0 || has(was, key.path.slice(0, i))) return;
    delete parent[step];
  }
}

/** Puts back each key of ours, cuts our block, then gives the file its original ending. */
function cleanToml(text: string, original: string | null, keys: TomlKeyEdit[]) {
  let out = text;
  for (const key of keys) out = unsetTomlKey(out, key);
  out = cutBlock(out)
    .split('\n')
    // `codex mcp remove onebrain` takes our table and START, and leaves END.
    .filter((line) => line.trim() !== END)
    .join('\n');
  // A direct connection to the server, whose place ours took, comes back.
  const { server } = cutServer(cutBlock(original ?? ''));
  if (server && !cutServer(out).server) {
    return { text: `${out.trimEnd()}\n\n${server.trim()}\n`.trimStart(), empty: false };
  }
  const body = out.trimEnd();
  // What we append comes after a blank line. When that is what is left at the end, the file gets
  // back the ending it had, spaces and all. Otherwise the last lines are the person's own.
  if (body !== '' && !/\n\s*\n$/.test(out)) return { text: out, empty: false };
  const ending = original === null ? (body ? '\n' : '') : original.slice(original.trimEnd().length);
  return { text: body + ending, empty: body === '' };
}

function unsetTomlKey(text: string, key: TomlKeyEdit): string {
  if (!insideValues(text)) throw new UndoFailure('it is no longer valid TOML');
  const spot = findTomlKey(text, key.table, key.key);
  if (!spot) return text;
  const { lines } = spot;
  let end = spot.end;
  if (spot.line >= 0) {
    if (spot.value !== key.value) return text;
    if (key.before !== null) lines[spot.line] = `${spot.lead}${key.before}${spot.rest}`;
    else {
      lines.splice(spot.line, 1);
      end--;
    }
  }
  // A table we added goes when nothing is left in it.
  const left = lines.slice(spot.header + 1, end);
  if (key.tableAdded && left.every((line) => line.trim() === '')) lines.splice(spot.header, 1);
  return lines.join('\n');
}

function remove(path: string, madeDir: string | undefined): UndoResult['result'] {
  unlinkSync(path);
  removeMadeDirs(path, madeDir);
  return 'deleted';
}

/** Removes the folders made for `path`, deepest first, while they are empty. */
function removeMadeDirs(path: string, madeDir: string | undefined): void {
  if (!madeDir || relative(madeDir, path).startsWith('..')) return;
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    try {
      rmdirSync(dir);
    } catch {
      return;
    }
    if (dir === madeDir || dirname(dir) === dir) return;
  }
}

function readLedger(home: string): Ledger {
  const path = ledgerPath(home);
  if (!existsSync(path)) return { version: 1, files: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Ledger;
    if (isDoc(parsed) && isDoc(parsed.files)) return parsed;
  } catch {}
  throw new CliError(`${path} is damaged; onebrain left it and your settings files alone.`);
}

function saveLedger(home: string, ledger: Ledger): void {
  if (Object.keys(ledger.files).length === 0) {
    sweep(ledgerPath(home));
    rmSync(ledgerPath(home), { force: true });
    return;
  }
  const path = join(ensureConfigDir(home), 'connect.json');
  writeAtomic(path, `${JSON.stringify(ledger, null, 2)}\n`, 0o600);
}

/**
 * Writes through a temporary file beside `path` and a rename: a crash leaves the old file or the
 * new one, never half of it, and a link to `path` stays a link.
 */
function writeAtomic(path: string, data: string | Buffer, mode?: number): void {
  sweep(path);
  const temp = join(
    dirname(path),
    `.${basename(path)}.${process.pid}-${randomBytes(4).toString('hex')}${TEMP}`,
  );
  try {
    const fd = openSync(temp, 'wx', mode ?? 0o666);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // The umask narrowed what openSync was given.
    if (mode !== undefined) chmodSync(temp, mode);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

const TEMP = '.onebrain-tmp';

/**
 * Removes the temporary files a killed write left beside `path`: each is a full copy of it, secrets
 * and all. Only under the lock, so none is still being written.
 */
function sweep(path: string): void {
  try {
    for (const name of readdirSync(dirname(path))) {
      if (name.startsWith(`.${basename(path)}.`) && name.endsWith(TEMP)) {
        rmSync(join(dirname(path), name), { force: true });
      }
    }
  } catch {}
}

/** The file a path names once every link is followed, also when it does not exist yet. */
function realOf(path: string, depth = 0): string {
  try {
    return realpathSync.native(path);
  } catch {}
  const parent = dirname(path);
  try {
    if (depth < 40 && lstatSync(path).isSymbolicLink()) {
      return realOf(resolve(parent, readlinkSync(path)), depth + 1);
    }
  } catch {}
  return parent === path ? path : join(realOf(parent, depth + 1), basename(path));
}

function highestMissing(dir: string): string | undefined {
  let missing: string | undefined;
  for (let at = dir; !existsSync(at) && dirname(at) !== at; at = dirname(at)) missing = at;
  return missing;
}

function readOrNull(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** A reason that names what failed, never what the file holds. */
class UndoFailure extends Error {}
function reasonOf(error: unknown): string {
  if (error instanceof UndoFailure) return error.message;
  const { code, syscall } = (error ?? {}) as NodeJS.ErrnoException;
  return code ? `${syscall ?? 'file'} failed: ${code}` : 'could not put it back';
}

const modeOf = (path: string) => statSync(path).mode & 0o7777;
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isDoc = (value: unknown): value is Doc =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function parseDoc(text: string): Doc | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isDoc(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function has(doc: Doc, path: string[]): boolean {
  let at: unknown = doc;
  for (const step of path) {
    if (!isDoc(at) || !Object.hasOwn(at, step)) return false;
    at = at[step];
  }
  return true;
}
