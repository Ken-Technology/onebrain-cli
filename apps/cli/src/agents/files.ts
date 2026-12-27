import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ClientHook } from '../messages/client-hooks.ts';
import { CliError } from '../sign-in.ts';
import type { ContextHooks } from './index.ts';

type Doc = Record<string, unknown>;

export const hasFolder = (home: string, folder: string): boolean => existsSync(join(home, folder));

/** The lines around the TOML block replaceBlock writes; cutBlock takes it out again. */
export const START = '# >>> onebrain (managed by onebrain init) >>>';
export const END = '# <<< onebrain <<<';

/** A JSON key setJsonKey changed: `before` is absent when the key was. */
export type JsonKeyEdit = { path: string[]; had: boolean; before?: unknown; value: unknown };
/** A TOML key setTomlKey changed: `before` is the value as written, null when the key was absent. */
export type TomlKeyEdit = {
  table: string;
  key: string;
  before: string | null;
  value: string;
  tableAdded: boolean;
};
export type KeyEdit = JsonKeyEdit | TomlKeyEdit;
export type Format = 'json' | 'toml';
export type Writer = (path: string, content: string, format: Format, edits: KeyEdit[]) => void;

/** Set by useLedger (ledger.ts): from then on every write below goes through the ledger. */
let writer: Writer | null = null;

/** Hands every write of this process to `next`. Only useLedger calls it. */
export function routeWrites(next: Writer): void {
  writer = next;
}

/** Files this process created: they hold only what onebrain wrote, so there is nothing to back up. */
const created = new Set<string>();

/**
 * Writes `content` through the ledger when useLedger was called. Otherwise, as onebrain init always
 * did: copies an existing file to `<file>.onebrain-backup` once (unless this process created it).
 */
function write(path: string, content: string, format: Format, edits: KeyEdit[] = []): void {
  if (writer) {
    writer(path, content, format, edits);
    return;
  }
  if (!existsSync(path)) created.add(path);
  else if (!created.has(path) && !existsSync(`${path}.onebrain-backup`)) {
    copyFileSync(path, `${path}.onebrain-backup`);
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** What a person is told to do about a broken file init would edit. */
const FIX_FOR_INIT = 'fix it or remove it, then run onebrain init again';
/** And one onebrain is taken out of: running init again would put the hooks back. */
const FIX_FOR_REMOVE = 'fix it, then take onebrain out again';

/** Reads a JSON object (a missing file is `{}`), lets `change` edit it, writes it back only when it differs. */
export function updateJson(path: string, change: (doc: Doc) => void): void {
  editJson(path, FIX_FOR_INIT, (doc) => {
    change(doc);
    return [];
  });
}

/** `change` answers the keys it set, or null to leave the file as it is. */
function editJson(path: string, fix: string, change: (doc: Doc) => KeyEdit[] | null): void {
  const raw = existsSync(path) ? readFileSync(path, 'utf8') : null;
  let doc: Doc = {};
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      doc = parsed as Doc;
    } catch {
      throw new CliError(`${path} is not valid JSON; ${fix}.`);
    }
  }
  const edits = change(doc);
  if (edits === null) return;
  const next = `${JSON.stringify(doc, null, 2)}\n`;
  if (next !== raw) write(path, next, 'json', edits);
}

/** Sets one key of a JSON settings file (`['autoMemoryEnabled']`), keeping what it held for undoAll. */
export function setJsonKey(path: string, keyPath: readonly string[], value: unknown): void {
  const last = keyPath.at(-1);
  if (last === undefined) throw new Error('setJsonKey needs a key');
  editJson(path, FIX_FOR_INIT, (doc) => {
    let at = doc;
    for (const [i, key] of keyPath.slice(0, -1).entries()) {
      const next = at[key];
      // child() would put an object in its place, and undo could not give it back.
      if (
        next !== undefined &&
        (next === null || typeof next !== 'object' || Array.isArray(next))
      ) {
        throw new CliError(
          `${path} holds no object at ${keyPath.slice(0, i + 1).join('.')}; left it alone.`,
        );
      }
      at = child(at, key);
    }
    const had = Object.hasOwn(at, last);
    const edit: JsonKeyEdit = { path: [...keyPath], had, value };
    if (had) edit.before = at[last];
    at[last] = value;
    return [edit];
  });
}

/** The object at `doc[key]`, created when missing. */
export function child(doc: Doc, key: string): Doc {
  const value = doc[key];
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Doc;
  const created: Doc = {};
  doc[key] = created;
  return created;
}

/**
 * Puts `command` under `hooks.<event>` in the `{ hooks: [{ type: 'command', command }] }` shape that
 * Claude Code, Codex and Gemini CLI share. An entry already holding `marker` (' init hook <client>',
 * or a contextMarkers one) is replaced in place, so running init again adds nothing. `marker` may be
 * a test of the handler and its group, for two hooks of one event. `extra` holds more fields of the
 * handler, such as its timeout, written on insert and on replace, `more` those of a new group, such
 * as its matcher.
 */
export function upsertNestedHook(
  doc: Doc,
  event: string,
  command: string,
  marker: string | ((handler: Doc, group: Doc) => boolean),
  extra: Doc = {},
  more: Doc = {},
): void {
  const isIt = (handler: Doc, group: Doc) =>
    typeof marker === 'string'
      ? holds(handler, [marker])
      : isDoc(handler) && marker(handler, group);
  const hooks = child(doc, 'hooks');
  const groups = Array.isArray(hooks[event]) ? (hooks[event] as Doc[]) : [];
  hooks[event] = groups;
  for (const group of groups) {
    const handlers = Array.isArray(group.hooks) ? (group.hooks as Doc[]) : [];
    for (const handler of handlers) {
      if (isIt(handler, group)) {
        handler.command = command;
        Object.assign(handler, extra);
        return;
      }
    }
  }
  groups.push({ ...more, hooks: [{ type: 'command', command, ...extra }] });
}

/**
 * The hooks' own time limits, in seconds: the backstop when the CLI misses its own deadline (a slow
 * start). `capture` is the most Codex allows at a session's end. With none, Codex stops a hook there
 * after 1 second and Claude Code after 1.5, which a slow start can miss.
 */
export const HOOK_TIMEOUT_S = { start: 5, prompt: 3, capture: 3 } as const;

/** What marks the session-start and prompt hooks init wrote for a client, as ' init hook <client>' marks the session-end one. */
export function contextMarkers(client: string): ContextHooks {
  return { start: ` context --hook ${client}`, prompt: ` recall --hook ${client}` };
}

const isDoc = (value: unknown): value is Doc =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const holds = (hook: unknown, markers: string[]): hook is Doc => {
  const command = isDoc(hook) ? hook.command : null;
  return typeof command === 'string' && markers.some((marker) => command.includes(marker));
};
const captureMarker = (client: string) => ` init hook ${client}`;
/** What marks the message hooks of a client: the folder they all look into. */
export const messageMark = (client: string) => `/onebrain/mail/${client}/`;
/** Every text by which a hook of ours is known in a client's settings: capture, context, messages. */
export const markersOf = (client: string): string[] => [
  captureMarker(client),
  ...Object.values(contextMarkers(client)),
  messageMark(client),
];

/**
 * Gives every capture hook that is there the command init just wrote at the session's end. One left
 * with --shared after each turn would go on sharing what init said stays private.
 */
export function alignCaptureHooks(doc: Doc, client: string, command: string): void {
  for (const list of Object.values(child(doc, 'hooks'))) {
    for (const entry of Array.isArray(list) ? list : []) {
      // Cursor's entries are the hooks themselves; the others group them.
      for (const hook of Array.isArray(entry?.hooks) ? entry.hooks : [entry]) {
        if (holds(hook, [captureMarker(client)])) hook.command = command;
      }
    }
  }
}

/**
 * Runs every step of a removal, then throws the first CliError: a file that cannot be read must
 * not keep our hooks in the other files running.
 */
export function removeEach(steps: (() => string[])[]): string[] {
  const changed: string[] = [];
  let failed: CliError | null = null;
  for (const step of steps) {
    try {
      changed.push(...step());
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      failed ??= error;
    }
  }
  if (failed) throw failed;
  return changed;
}

/**
 * Takes the hooks that `goes` names out of a settings document, with a group or an event they leave
 * empty. Answers whether any went.
 */
export function dropHooks(doc: Doc, goes: (hook: Doc) => boolean): boolean {
  let removed = false;
  const hooks = isDoc(doc.hooks) ? doc.hooks : {};
  const isIt = (hook: unknown) => isDoc(hook) && goes(hook);
  for (const [event, list] of Object.entries(hooks)) {
    if (!Array.isArray(list)) continue;
    const kept = list.flatMap((entry) => {
      if (isIt(entry)) return [];
      if (!Array.isArray(entry?.hooks)) return [entry];
      const others = entry.hooks.filter((hook: unknown) => !isIt(hook));
      if (others.length === entry.hooks.length) return [entry];
      return others.length > 0 ? [{ ...entry, hooks: others }] : [];
    });
    if (kept.length === list.length && kept.every((entry, i) => entry === list[i])) continue;
    removed = true;
    if (kept.length > 0) hooks[event] = kept;
    else delete hooks[event];
  }
  return removed;
}

/** Takes the message hooks of `client` out that are none of `hooks`: another version of ours left them. */
export function dropOldMessages(doc: Doc, client: string, hooks: { command: string }[]): void {
  const now = new Set<unknown>(hooks.map(({ command }) => command));
  dropHooks(doc, (hook) => holds(hook, [messageMark(client)]) && !now.has(hook.command));
}

/** Takes all of them out of a settings file: messages are off, or this machine cannot run the hooks. */
export const removeMessageHooks = (path: string, client: string): void =>
  updateJson(path, (doc) => dropOldMessages(doc, client, []));

/** Whether a settings file has message hooks of `client`. */
export function hasMessageHooks(path: string, client: string): boolean {
  try {
    return readFileSync(path, 'utf8').includes(messageMark(client));
  } catch {
    return false;
  }
}

/**
 * Puts the message hooks of Codex or Gemini CLI (messages/client-hooks.ts) into its settings, each
 * where ours of its event and matcher stands: one event of Gemini CLI has two.
 */
export function putClientHooks(doc: Doc, client: string, hooks: ClientHook[]): void {
  for (const { event, command, timeout, matcher, more } of hooks) {
    const isIt = (handler: Doc, group: Doc) =>
      holds(handler, [messageMark(client)]) && group.matcher === matcher;
    const only = matcher === undefined ? {} : { matcher };
    upsertNestedHook(doc, event, command, isIt, { timeout, ...more }, only);
  }
  dropOldMessages(doc, client, hooks);
}

/**
 * Takes every hook of ours for `client` and our MCP server out of a settings file, with a group or
 * an event they leave empty, and keeps the rest. An empty `hooks` or `mcpServers` stays: the person
 * may have had it. A file with nothing of ours is not written. Returns the file when it was.
 * The server goes by its name: an `onebrain` entry written by hand goes too, as registering one
 * already replaces it.
 */
export const removeOurs = (path: string, client: string): string[] =>
  takeOut(path, markersOf(client), true);

/** Whether a settings file has a capture hook of ours, by its words: also one that is no valid JSON now. */
export const hasCaptureHook = (path: string, client: string): boolean =>
  existsSync(path) && readFileSync(path, 'utf8').includes(captureMarker(client));

/** The same as removeOurs for the capture hooks alone: what else of ours is in the file goes on. */
export const removeCaptureHooks = (path: string, client: string): string[] =>
  hasCaptureHook(path, client) ? takeOut(path, [captureMarker(client)], false) : [];

function takeOut(path: string, markers: string[], server: boolean): string[] {
  if (!existsSync(path)) return [];
  let removed = false;
  editJson(path, FIX_FOR_REMOVE, (doc) => {
    removed = dropHooks(doc, (hook) => holds(hook, markers));
    if (server && isDoc(doc.mcpServers) && 'onebrain' in doc.mcpServers) {
      removed = true;
      delete doc.mcpServers.onebrain;
    }
    return removed ? [] : null;
  });
  return removed ? [path] : [];
}

/** A JSON object file, or null when it is missing or not one. Never throws. */
export function readJson(path: string): Doc | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Doc) : null;
  } catch {
    return null;
  }
}

/** The address of the One Brain MCP server in a client's JSON file, or null. */
export function findMcpUrl(path: string): string | null {
  const servers = readJson(path)?.mcpServers as Record<string, Doc | null> | null | undefined;
  const url = servers?.onebrain?.url ?? servers?.onebrain?.httpUrl;
  return typeof url === 'string' ? url : null;
}

/** The command of the `hooks.<event>` entry upsertNestedHook wrote (the one holding `marker`), or null. */
export function findNestedHook(path: string, event: string, marker: string): string | null {
  const hooks = readJson(path)?.hooks as Doc | undefined;
  const groups = Array.isArray(hooks?.[event]) ? (hooks[event] as Doc[]) : [];
  for (const group of groups) {
    const handlers = Array.isArray(group.hooks) ? (group.hooks as Doc[]) : [];
    for (const handler of handlers) {
      if (typeof handler.command === 'string' && handler.command.includes(marker)) {
        return handler.command;
      }
    }
  }
  return null;
}

/** A hook's stdin JSON, or an empty object when it is none. */
function hookDoc(input: string): Doc {
  try {
    // Cursor on Windows pipes the input through Windows PowerShell with UTF-8 as its output
    // encoding, which puts byte order marks in front, two on the Zenbook: JSON.parse refuses them.
    const data: unknown = JSON.parse(input.replace(/^\uFEFF+/, ''));
    return data && typeof data === 'object' ? (data as Doc) : {};
  } catch {
    return {};
  }
}

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** Folders as a hook names them. Cursor on Windows writes one as `/c:/work`. */
const foldersIn = (named: unknown[]): string[] =>
  named.filter(isText).map((folder) => folder.replace(/^\/(?=[a-z]:)/i, ''));
const rootsOf = ({ workspace_roots: roots }: Doc): unknown[] => (Array.isArray(roots) ? roots : []);

/**
 * The session id and transcript path out of a hook's stdin JSON, or null when either is missing,
 * or when the transcript is a subagent's: what it found is in the session it worked for.
 * `cwd` is the folder the session worked in where the client says it (`cwd`, or the first of
 * Cursor's `workspace_roots`).
 */
export function parseHookInput(
  input: string,
): { transcriptPath: string; sessionId: string; cwd?: string } | null {
  const data = hookDoc(input);
  const sessionId = data.session_id ?? data.conversation_id;
  const transcriptPath = data.transcript_path;
  if (!isText(sessionId) || !isText(transcriptPath)) return null;
  if (transcriptPath === data.agent_transcript_path) return null;
  const [cwd] = foldersIn([data.cwd ?? rootsOf(data)[0]]);
  return cwd ? { transcriptPath, sessionId, cwd } : { transcriptPath, sessionId };
}

/** What else a hook's stdin JSON says, whether it names a session or not. */
export function parseHookEvent(input: string): {
  /** Whether the session ended: SessionEnd, and sessionEnd in Cursor. */
  ended: boolean;
  /** Whether Cursor runs the hook. */
  inCursor: boolean;
  /** Whether it starts as a fork of another session, with that one's text in its file. */
  isFork: boolean;
  /** Whether it goes on, by a client that says how it starts. */
  goesOn: boolean;
  /** Every folder that is open: Cursor may have more than the one a session is filed by. */
  folders: string[];
} {
  const data = hookDoc(input);
  return {
    ended: /^sessionEnd$/i.test(String(data.hook_event_name)),
    inCursor: data.cursor_version !== undefined,
    isFork: data.source === 'fork',
    goesOn: isText(data.source) && !/^(startup|clear)$/.test(data.source),
    folders: foldersIn([data.cwd, ...rootsOf(data)]),
  };
}

/** Strings, comments, brackets and line ends: what decides whether a TOML line starts inside a value. */
const TOML_TOKEN =
  /"""(?:\\[\s\S]|[^\\])*?"{3,5}|'''[\s\S]*?'{3,5}|"""|'''|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|#.*|[[\]{}]|\n/g;

/**
 * For each line of a TOML text, whether it starts inside a value begun on a line above (an array or
 * a string over several lines): a `[` there opens no table. Null when a value is never closed.
 */
export function insideValues(text: string): boolean[] | null {
  const inside = [false];
  let depth = 0;
  for (const [token] of text.matchAll(TOML_TOKEN)) {
    if (token === '\n') inside.push(depth > 0);
    else if (token === '[' || token === '{') depth++;
    else if (token === ']' || token === '}') depth--;
    else if (token === '"""' || token === "'''") return null;
    else for (let ends = token.split('\n').length; ends > 1; ends--) inside.push(true);
    if (depth < 0) return null;
  }
  return depth === 0 ? inside : null;
}

/** Our MCP server's table and the ones under it, such as Codex's per-tool approvals. */
const OUR_TABLE = /^\s*\[\s*mcp_servers\s*\.\s*["']?onebrain["']?\s*[\].]/;

/**
 * Takes our block out of a TOML file. Codex writes its new tables before our END line (`codex mcp
 * add`, `codex features enable`), so only our own tables between the markers go: the rest stays.
 */
export function cutBlock(text: string): string {
  const start = text.indexOf(START);
  const end = text.indexOf(END, start);
  if (start < 0 || end <= start) return text;
  const block = text.slice(start + START.length, end);
  const inside = insideValues(block) ?? [];
  const kept: string[] = [];
  // Blank lines and comments not placed yet: they go only when more of our table follows them.
  let notes: string[] = [];
  let ours = false;
  for (const [i, line] of block.split('\n').entries()) {
    const header = !inside[i] && /^\s*\[/.test(line);
    if (header) ours = OUR_TABLE.test(line);
    if (!inside[i] && /^\s*(#.*)?$/.test(line)) notes.push(line);
    else {
      if (header || !ours) kept.push(...notes);
      notes = [];
      if (!ours) kept.push(line);
    }
  }
  const theirs = [...kept, ...notes]
    .join('\n')
    .replace(/^\s*\n/, '')
    .trimEnd();
  const after = text.slice(end + END.length).replace(/^\r?\n/, '');
  return text.slice(0, start) + (theirs && `${theirs}\n`) + after;
}

/**
 * Splits a TOML text into the tables of our MCP server that stand in it, and everything else. Blank
 * lines and comments after such a table belong to what follows.
 */
export function cutServer(text: string): { rest: string; server: string } {
  const inside = insideValues(text);
  if (!inside) return { rest: text, server: '' };
  const rest: string[] = [];
  const server: string[] = [];
  let ours = false;
  const leave = () => {
    let end = server.length;
    while (end > 0 && /^\s*(#.*)?$/.test(server[end - 1] as string)) end--;
    rest.push(...server.splice(end));
  };
  for (const [i, line] of text.split('\n').entries()) {
    if (!inside[i] && /^\s*\[/.test(line)) {
      const next = OUR_TABLE.test(line);
      if (ours && !next) leave();
      ours = next;
    }
    (ours ? server : rest).push(line);
  }
  leave();
  return { rest: rest.join('\n'), server: server.join('\n') };
}

/**
 * Replaces the managed block of a TOML file (or appends it at the end, where a table is always valid).
 * The rest of the file is never parsed. A `[mcp_servers.<name>]` table outside the block was written
 * by hand: it stays, and this throws, unless the caller says to take its place (`instead`). A block
 * that is right already stays with all Codex added to it, such as which tools the person approved.
 */
export function replaceBlock(
  path: string,
  block: string,
  handWrittenTable: RegExp,
  instead = false,
): void {
  const raw = existsSync(path) ? readFileSync(path, 'utf8') : '';
  if (raw.includes(`${START}\n${block}\n`) && raw.includes(END)) return;
  const others = cutBlock(raw);
  const rest = instead ? cutServer(others).rest : others;
  if (handWrittenTable.test(rest)) {
    throw new CliError(
      `${path} already has a [mcp_servers.onebrain] table that onebrain did not write; left it alone.`,
    );
  }
  const body = rest.trimEnd();
  const next = `${body}${body.length > 0 ? '\n\n' : ''}${START}\n${block}\n${END}\n`;
  if (next !== raw) write(path, next, 'toml');
}

/** Takes the managed block out of a TOML file. Returns the file when there was one. */
export function removeBlock(path: string): string[] {
  const raw = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const rest = cutBlock(raw);
  if (rest === raw) return [];
  // replaceBlock put a blank line before a block at the end.
  write(path, /\n\s*\n$/.test(rest) ? `${rest.trimEnd()}\n` : rest, 'toml');
  return [path];
}

/** Matches a TOML name however it is written: bare or in quotes, part by part when dotted. */
const namePattern = (name: string) =>
  name
    .split('.')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .map((part) => `(?:${part}|"${part}"|'${part}')`)
    .join('\\s*\\.\\s*');
/** A value on one line: a basic or literal string, or a bare word such as true or 42. */
const ONE_LINE_VALUE = /^("(?:[^"\\]|\\.)*"|'[^']*'|[^\s#"'[{]+)(\s*(?:#.*)?\r?)$/;

/** Where `key` sits in `[table]`; `line` is -1 when the table has no such key, `value` null when it spans lines. */
export type TomlSpot = {
  lines: string[];
  header: number;
  end: number;
  line: number;
  lead: string;
  value: string | null;
  rest: string;
};

/** Finds `key = value` in `[table]` without parsing the rest of the file. Null when there is no `[table]`. */
export function findTomlKey(text: string, table: string, key: string): TomlSpot | null {
  const lines = text.split('\n');
  const inside = insideValues(text) ?? [];
  const isHeader = new RegExp(`^\\s*\\[\\s*${namePattern(table)}\\s*\\]\\s*(#.*)?\\r?$`);
  const header = lines.findIndex((line, i) => !inside[i] && isHeader.test(line));
  if (header < 0) return null;
  let end = header + 1;
  while (end < lines.length && (inside[end] || !/^\s*\[/.test(lines[end] ?? ''))) end++;
  const isKey = new RegExp(`^(\\s*${namePattern(key)}\\s*=\\s*)(.*)$`);
  for (let line = header + 1; line < end; line++) {
    const found = inside[line] ? null : isKey.exec(lines[line] ?? '');
    if (!found) continue;
    const value = ONE_LINE_VALUE.exec(found[2] ?? '');
    return {
      lines,
      header,
      end,
      line,
      lead: found[1] ?? '',
      value: value?.[1] ?? null,
      rest: value?.[2] ?? '',
    };
  }
  return { lines, header, end, line: -1, lead: '', value: null, rest: '' };
}

/**
 * True when the file sets the table or the key in a form that a line of ours would make invalid:
 * `table = {...}` or `table.x = ...` before the first table, `[[table]]`, `[table.key]`, or
 * `key.x = ...` in the table.
 */
function setElsewhere(
  text: string,
  inside: boolean[],
  spot: TomlSpot | null,
  table: string,
  key: string,
): boolean {
  const statements = (from: number, to?: number) =>
    text
      .split('\n')
      .map((line, i) => (inside[i] ? '' : line))
      .slice(from, to)
      .join('\n');
  const t = namePattern(table);
  const k = namePattern(key);
  const all = statements(0);
  if (new RegExp(`^\\s*\\[\\[?\\s*${t}\\s*\\.\\s*${k}\\s*[\\].]`, 'm').test(all)) return true;
  if (spot) {
    return new RegExp(`^\\s*${k}\\s*\\.`, 'm').test(statements(spot.header + 1, spot.end));
  }
  return (
    new RegExp(`^\\s*${t}\\s*[.=]`, 'm').test(all.split(/^\s*\[/m)[0] ?? '') ||
    new RegExp(`^\\s*\\[\\[\\s*${t}\\s*\\]\\]`, 'm').test(all)
  );
}

/**
 * Sets `key = value` inside `[table]` of a TOML file, adding the table when missing, in place: a
 * second [table] is invalid TOML. Comments and the other keys stay as they are. Undoable.
 */
export function setTomlKey(path: string, table: string, key: string, value: string): void {
  const raw = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const cr = raw.includes('\r\n') ? '\r' : '';
  const inside = insideValues(raw);
  if (!inside) throw new CliError(`${path} is not valid TOML; left it alone.`);
  const spot = findTomlKey(raw, table, key);
  if (setElsewhere(raw, inside, spot, table, key)) {
    throw new CliError(`${path} sets ${table} in a form onebrain does not edit; left it alone.`);
  }
  let next: string;
  let edit: TomlKeyEdit;
  if (!spot) {
    const gap = raw.length === 0 ? '' : raw.endsWith('\n') ? `${cr}\n` : `${cr}\n${cr}\n`;
    next = `${raw}${gap}[${table}]${cr}\n${key} = ${value}${cr}\n`;
    edit = { table, key, before: null, value, tableAdded: true };
  } else if (spot.line < 0) {
    // After the table's last line that is not blank or a comment, so it stays in the table.
    let at = spot.header;
    for (let i = spot.header + 1; i < spot.end; i++) {
      const line = (spot.lines[i] ?? '').trim();
      if (line && !line.startsWith('#')) at = i;
    }
    spot.lines.splice(at + 1, 0, `${key} = ${value}${cr}`);
    next = spot.lines.join('\n');
    edit = { table, key, before: null, value, tableAdded: false };
  } else {
    if (spot.value === null) {
      throw new CliError(
        `${path} sets ${key} in [${table}] in a form onebrain does not edit; left it alone.`,
      );
    }
    if (spot.value === value) return;
    spot.lines[spot.line] = `${spot.lead}${value}${spot.rest}`;
    next = spot.lines.join('\n');
    edit = { table, key, before: spot.value, value, tableAdded: false };
  }
  if (next !== raw) write(path, next, 'toml', [edit]);
}
