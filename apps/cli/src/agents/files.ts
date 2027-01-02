import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ClientHook } from '../messages/client-hooks.ts';
import { CliError } from '../sign-in.ts';
import type { ContextHooks } from './index.ts';

type Doc = Record<string, unknown>;

/**
 * How a client lists the hooks of an event: in groups, as Claude Code, Codex and Gemini CLI do, or
 * one by one, as Cursor does.
 */
export type Shape = 'groups' | 'list';

/** The lines around the TOML block replaceBlock writes; cutBlock takes it out again. */
export const START = '# >>> onebrain (managed by onebrain init) >>>';
export const END = '# <<< onebrain <<<';

/** A JSON key setJsonKey changed: `before` is absent when the key was. */
/** `path` is a list in the ledger on disk; every release has written a key of the top object alone. */
export type JsonKeyEdit = { path: [key: string]; had: boolean; before?: unknown; value: unknown };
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

/** Through the ledger after useLedger, else (`capture on` where nothing is connected) backs up a file we did not make, once. */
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

/** What a person is told to do about a broken file a set-up would edit. */
const FIX_TO_SET_UP = 'fix it or remove it, then run onebrain connect again';
/** And one onebrain is taken out of: setting up again would put the hooks back. */
const FIX_FOR_REMOVE = 'fix it, then take onebrain out again';

/** Reads a JSON object (a missing file is `{}`), lets `change` edit it, writes it back only when it differs. */
export function updateJson(path: string, change: (doc: Doc) => void): void {
  editJson(path, FIX_TO_SET_UP, (doc) => {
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

/** Sets one key of a JSON settings file (`'autoMemoryEnabled'`), keeping what it held for undoAll. */
export function setJsonKey(path: string, key: string, value: unknown): void {
  editJson(path, FIX_TO_SET_UP, (doc) => {
    const edit: JsonKeyEdit = { path: [key], had: Object.hasOwn(doc, key), value };
    if (edit.had) edit.before = doc[key];
    doc[key] = value;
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

const handlersIn = (entry: Doc, shape: Shape): Doc[] =>
  shape === 'list' ? [entry] : Array.isArray(entry.hooks) ? (entry.hooks as Doc[]) : [];

/**
 * Puts `command` under `hooks.<event>`, replacing the hook that holds `marker` (a substring, or a
 * test of hook and group), so running again adds nothing. `extra`: more hook fields, `more`: fields
 * of a new group.
 */
export function upsertHook(
  doc: Doc,
  shape: Shape,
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
  if (shape === 'list') doc.version ??= 1;
  const hooks = child(doc, 'hooks');
  const entries = Array.isArray(hooks[event]) ? (hooks[event] as Doc[]) : [];
  hooks[event] = entries;
  for (const entry of entries) {
    for (const handler of handlersIn(entry, shape)) {
      if (isIt(handler, entry)) {
        handler.command = command;
        Object.assign(handler, extra);
        return;
      }
    }
  }
  const added = { command, ...extra };
  entries.push(shape === 'list' ? added : { ...more, hooks: [{ type: 'command', ...added }] });
}

/**
 * Backstop time limits in seconds. `capture` is Codex's maximum at session end; without one there Codex
 * stops after 1 s and Claude Code after 1.5.
 */
export const HOOK_TIMEOUT_S = { start: 5, prompt: 3, capture: 3 } as const;

/** What marks the session-start and prompt hooks of a client, as ' init hook <client>' marks its capture hooks. */
export function contextMarkers(client: string): ContextHooks {
  return { start: ` context --hook ${client}`, prompt: ` recall --hook ${client}` };
}

export const isDoc = (value: unknown): value is Doc =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const holds = (hook: unknown, markers: string[]): hook is Doc => {
  const command = isDoc(hook) ? hook.command : null;
  return typeof command === 'string' && markers.some((marker) => command.includes(marker));
};
export const captureMarker = (client: string) => ` init hook ${client}`;
/** What marks the message hooks of a client: the folder they all look into. */
export const messageMark = (client: string) => `/onebrain/mail/${client}/`;
/** Every text by which a hook of ours is known in a client's settings: capture, context, messages. */
export const markersOf = (client: string): string[] => [
  captureMarker(client),
  ...Object.values(contextMarkers(client)),
  messageMark(client),
];

/** An event's list without the hooks that go, and without a group they leave empty. */
export function without(list: unknown[], goes: (hook: Doc) => boolean): unknown[] {
  const isIt = (hook: unknown) => isDoc(hook) && goes(hook);
  return list.flatMap((entry) => {
    if (isIt(entry)) return [];
    if (!isDoc(entry) || !Array.isArray(entry.hooks)) return [entry];
    const others = entry.hooks.filter((hook: unknown) => !isIt(hook));
    if (others.length === entry.hooks.length) return [entry];
    return others.length > 0 ? [{ ...entry, hooks: others }] : [];
  });
}

/**
 * Takes the hooks that `goes` names out of a settings document, with a group or an event they leave
 * empty, unless `keepsEmpty` names the event. Answers whether any went.
 */
export function dropHooks(
  doc: Doc,
  goes: (hook: Doc) => boolean,
  keepsEmpty: (event: string) => boolean = () => false,
): boolean {
  let removed = false;
  const hooks = isDoc(doc.hooks) ? doc.hooks : {};
  for (const [event, list] of Object.entries(hooks)) {
    if (!Array.isArray(list)) continue;
    const kept = without(list, goes);
    if (kept.length === list.length && kept.every((entry, i) => entry === list[i])) continue;
    removed = true;
    if (kept.length > 0 || keepsEmpty(event)) hooks[event] = kept;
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
 * Puts the message hooks of Codex, Cursor or Gemini CLI (messages/client-hooks.ts) into its
 * settings, each where ours of its event and matcher stands: one event of Gemini CLI has two.
 */
export function putClientHooks(doc: Doc, shape: Shape, client: string, hooks: ClientHook[]): void {
  for (const { event, command, timeout, matcher, more } of hooks) {
    const isIt = (handler: Doc, group: Doc) =>
      holds(handler, [messageMark(client)]) && (shape === 'list' || group.matcher === matcher);
    const only = matcher === undefined ? {} : { matcher };
    upsertHook(doc, shape, event, command, isIt, { timeout, ...more }, only);
  }
  dropOldMessages(doc, client, hooks);
}

/**
 * Takes our hooks and MCP server out of a settings file and writes only if something was ours. The
 * server goes by name, so a hand-written `onebrain` entry goes too.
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

/** The command of the `hooks.<event>` hook that holds `marker`, or null. */
export function findHook(path: string, shape: Shape, event: string, marker: string): string | null {
  const hooks = readJson(path)?.hooks as Doc | undefined;
  const entries = Array.isArray(hooks?.[event]) ? (hooks[event] as Doc[]) : [];
  const found = entries
    .flatMap((entry) => handlersIn(entry, shape))
    .find((handler) => holds(handler, [marker]));
  return (found?.command as string | undefined) ?? null;
}

/** A hook's stdin JSON, or an empty object when it is none. */
function hookDoc(input: string): Doc {
  try {
    // Cursor on Windows pipes the input through Windows PowerShell with UTF-8 as its output
    // encoding, which puts byte order marks in front, sometimes two: JSON.parse refuses them.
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
 * Session id and transcript path of a hook's stdin JSON; null when missing or a subagent's (its
 * findings are in the parent session). `cwd`: the client's, or Cursor's first `workspace_roots`.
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
 * Per line, whether it starts inside a multi-line value (a `[` there opens no table); null if one
 * is never closed.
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

/** Takes our block out. Codex writes new tables before our END line, so only our tables go. */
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
 * Replaces the managed block of a TOML file, or appends it. A hand-written table of our server
 * stays and this throws, unless `instead`. A block already right keeps what Codex added
 * (approvals).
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
