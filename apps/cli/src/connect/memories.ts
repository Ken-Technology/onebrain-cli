// The memories a harness kept on this machine, brought into One Brain once. Then the harness's own
// memory goes off, where it has a setting for that: two memories would drift apart.
//
// Where each one keeps them, and its setting:
// - Claude Code: code.claude.com/docs/en/memory, settings-reference (autoMemoryDirectory,
//   autoMemoryEnabled) and sub-agents: the same setting silences the memory of subagents too, which
//   is in the config folder and in each project.
// - Codex: learn.chatgpt.com/docs/customization/memories.
// - Gemini CLI: memoryTool.ts in google-gemini/gemini-cli. No setting.
// - Cursor documents no place.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { redact } from '@useonebrain/sdk/redaction';
import { readJson, setJsonKey, setTomlKey } from '../agents/files.ts';
import type { HarnessFolder } from '../agents/folders.ts';
import { type ClientName, clients } from '../agents/index.ts';
import { useLedger } from '../agents/ledger.ts';
import {
  closedTo,
  dashed,
  isUnder,
  readMarks,
  realOf,
  refusal,
  type Why,
  whyPrivate,
} from '../capture/private.ts';
import { ApiError, CliError, type OneBrainClient, unwrap } from '../client.ts';
import { configDir, ensureConfigDir } from '../config.ts';
import { withLockSync } from '../credentials.ts';
import { writePrivate } from '../device.ts';
import { DEFAULT_CONCURRENCY, OutOfTime, pool, send } from '../import/upload.ts';

export type HarnessMemory = {
  client: ClientName;
  /** `harness:<client>:<sha256 of project folder and file name>`, the same for as long as the file is there. */
  ref: string;
  /** Masked, and within the server's limit. */
  text: string;
  /** The file's date. */
  validFrom: string;
  /** The file, for the person: it is not sent. */
  path: string;
};
export type Imported = {
  imported: number;
  already: number;
  /** Refused as a guess or the state of a task, as in every save: settled, and still on the disk. */
  leftOut: number;
  /** Not accepted. A later run sends them again. */
  failed: number;
};
export type BroughtIn = Imported & {
  /** Files about a folder that is marked --never: nothing of them is sent. */
  held: number;
  /** Not sent before the time limit. The next run goes on with them. */
  waiting: number;
  /** The harness's own memory is off, in every folder but those of leftOn and keepOn. */
  off: boolean;
  /** One folder for each settings file that could not be changed, and why. */
  leftOn: { dir: string; why: string }[];
  /** The files that did not come in, to name them: as in leftOut and held, or refused for good. */
  files: Record<'leftOut' | 'held' | 'refused', string[]>;
};

/** The most characters a memory may have: the server refuses a longer one. */
const MAX_TEXT = 20_000;
const MAX_TITLE = 200;
const INDEX = 'MEMORY.md';
const GEMINI_FILE = 'GEMINI.md';
const GEMINI_SECTION = '## Gemini Added Memories';

/**
 * Every memory this folder's harness holds. A place that is not there holds none, but one that
 * cannot be read throws: a memory passed over in silence would be lost to the person once
 * switchOff follows. Folders may share files by symlink: give the calls for one machine the same
 * `seen` to read each real file once, and then switch off only when all of them are in (bringIn).
 * What is about a folder marked --never is left out, and `held` is told how often.
 */
export function readHarnessMemories(
  folder: HarnessFolder,
  home: string,
  seen: Set<string> = new Set(),
  held: (path: string) => void = () => {},
): HarnessMemory[] {
  const isClosed = closedFiles(folder, home);
  /** The files under the folder of an index that come in themselves. */
  const besideOf = (index: string) =>
    markdownIn(dirname(index)).flatMap((path) => {
      const file = path === index ? null : readOnce(path, new Set());
      return file && !isClosed(path, file) ? [{ path, text: file.text }] : [];
    });
  return FILES[folder.client](folder, home).flatMap((path) => {
    const file = readOnce(path, seen);
    if (!file) return [];
    if (isClosed(path, file)) {
      held(path);
      return [];
    }
    const isGeminiMd = folder.client === 'gemini' && path === join(folder.dir, GEMINI_FILE);
    const isIndex = folder.client === 'claude-code' && basename(path) === INDEX;
    const text = isGeminiMd
      ? geminiSection(file.text)
      : isIndex
        ? factsOf(file.text, besideOf(path))
        : file.text;
    const id = createHash('sha256')
      .update(`${dirname(file.real)}\n${basename(file.real)}`)
      .digest('hex');
    return textsOf(text, `Source: ${clients[folder.client].label} memory`).map((part, i) => ({
      client: folder.client,
      ref: `harness:${folder.client}:${id}${i === 0 ? '' : `#part-${i + 1}`}`,
      text: part,
      validFrom: file.date,
      path,
    }));
  });
}

/**
 * Tells whether a memory file is about a folder nothing may leave (onebrain private --never): it is
 * in one, was learned in one, or names one. In doubt it is.
 */
function closedFiles({ client, dir, env }: HarnessFolder, home: string) {
  const marks = readMarks(home);
  if (!marks) throw new CliError(refusal(whyPrivate(home, home, marks) as Why));
  /** The projects Claude Code knows, by what it calls their folder: there may be 22,000. */
  let known: Map<string, string[]> | null = null;
  /** Where a file was learned, by the folder the harness keeps it in. Null: nobody can tell. */
  const learnedIn = (path: string, closed: string[]): boolean | null => {
    /** The project's folder in this one, however deep the file is in it. */
    const projectIn = (name: string) => {
      const all = join(dir, name) + sep;
      return path.startsWith(all) ? join(all, path.slice(all.length).split(sep)[0] ?? '') : null;
    };
    const project = projectIn(client === 'claude-code' ? 'projects' : 'tmp');
    if (client === 'claude-code' && project) {
      // Two folders may share the name Claude Code makes of them: then either counts.
      known ??= byName(projects(env.CLAUDE_CONFIG_DIR || home));
      const name = basename(project);
      const named = known.get(name);
      if (named) return named.some((one) => isUnder(one, closed, marks));
      return closed.some((one) => `${name}-`.startsWith(`${dashed(one)}-`));
    }
    if (client === 'gemini' && project) {
      const root = readOnce(join(project, '.project_root'), new Set())?.text.trim();
      return root ? isUnder(root, closed, marks) : null;
    }
    return false;
  };
  return (path: string, { text, date }: { text: string; date: string }): boolean => {
    const closed = closedTo(marks, date);
    if (closed.length === 0) return false;
    return (
      isUnder(path, closed, marks) ||
      (learnedIn(path, closed) ?? true) ||
      closed.some((one) => names(text, one, home)) ||
      // Codex heads what it kept of a session with its folder, which may go by a link's name.
      [...text.matchAll(/\bcwd\s*[:=]\s*["'`]?([^\s"'`,;]+)/g)].some(
        ([, cwd = '']) => isAbsolute(cwd) && isUnder(cwd, closed, marks),
      )
    );
  };
}

/** Projects by what Claude Code calls their folder. */
function byName(paths: string[]): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const path of paths) {
    const name = dashed(path);
    found.set(name, [...(found.get(name) ?? []), path]);
  }
  return found;
}

/** Whether a text names a folder or something in it, also as ~/... */
function names(text: string, dir: string, home: string): boolean {
  const own = realOf(home) ?? home;
  const forms = [dir];
  if (dir.startsWith(own + sep)) {
    const rest = dir.slice(own.length);
    forms.push(home + rest, `~${rest}`);
  }
  return forms.some((form) => {
    const exact = form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![\\w.~-])${exact}(?![\\w-])`, 'i').test(text);
  });
}

/** The files that may hold memories, for each harness. */
const FILES: Record<ClientName, (folder: HarnessFolder, home: string) => string[]> = {
  'claude-code': ({ dir, env }, home) => {
    const own = readJson(join(dir, 'settings.json'))?.autoMemoryDirectory;
    const named = typeof own === 'string' ? own.replace(/^~(?=[\\/])/, () => home) : '';
    const folders = [
      ...list(join(dir, 'projects')).map((project) => join(project, 'memory')),
      ...list(join(dir, 'agent-memory')),
      ...projects(env.CLAUDE_CONFIG_DIR || home).flatMap(subagentFolders),
      ...(isAbsolute(named) ? [named] : []),
    ];
    return folders.flatMap((folder) => markdownIn(folder));
  },
  codex: ({ dir }) => ['memories', 'memories_v2'].flatMap((store) => textFiles(join(dir, store))),
  cursor: () => [],
  gemini: ({ dir }) => [
    ...list(join(dir, 'tmp')).flatMap((project) => markdownIn(join(project, 'memory'))),
    join(dir, GEMINI_FILE),
  ],
};

/**
 * Every project Claude Code was opened in, from its state file. The transcripts name them too, but
 * one of each has to be opened for it: a minute on a machine with 22,000 projects.
 */
function projects(stateDir: string): string[] {
  const known = readJson(join(stateDir, '.claude.json'))?.projects;
  return known && typeof known === 'object' ? Object.keys(known).filter(isAbsolute) : [];
}

/** One folder for each subagent with a memory in this project. Most projects are gone or have none. */
const subagentFolders = (project: string) =>
  ['agent-memory', 'agent-memory-local']
    .map((name) => join(project, '.claude', name))
    .filter((path) => existsSync(path))
    .flatMap(list);

/** True when a path leads nowhere, or to something that is not what was asked for. */
const notThere = (error: unknown) =>
  ['ENOENT', 'ENOTDIR', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

/** The paths in a folder, by name. */
function list(dir: string): string[] {
  try {
    return readdirSync(dir)
      .sort()
      .map((name) => join(dir, name));
  } catch (error) {
    if (notThere(error)) return [];
    throw error;
  }
}

/** The Markdown files in a folder and the folders in it. `above`: a link may lead back to one of those. */
function markdownIn(dir: string, above: string[] = []): string[] {
  const real = realOf(dir) ?? dir;
  if (above.includes(real)) return [];
  return list(dir).flatMap((path) => {
    if (path.endsWith('.md')) return [path];
    return basename(path).startsWith('.') ? [] : markdownIn(path, [...above, real]);
  });
}

/** The text files under a folder. Hidden ones are not memories: Codex keeps a .git there. */
function textFiles(dir: string): string[] {
  return list(dir).flatMap((path) => {
    if (basename(path).startsWith('.')) return [];
    return /\.(md|markdown|txt)$/i.test(path) ? [path] : textFiles(path);
  });
}

function readOnce(path: string, seen: Set<string>) {
  try {
    const real = realpathSync(path);
    if (seen.has(real)) return null;
    const file = {
      real,
      text: readFileSync(real, 'utf8')
        .replace(/^\uFEFF/, '')
        .replaceAll('\r\n', '\n'),
      date: statSync(real).mtime.toISOString(),
    };
    seen.add(real);
    return file;
  } catch (error) {
    if (notThere(error)) return null;
    throw error;
  }
}

/** How a link names a memory file: by its name, in small letters and with no `.md`. */
const nameOf = (path: string) =>
  basename(path.replace(/#.*$/, ''))
    .replace(/\.md$/i, '')
    .replace(/%20|[\s_]+/g, '-')
    .toLowerCase();

/** `[[file]]`, `[title](file.md)` or `file.md`. */
const NAMED =
  /\[\[([^\]|]+)(?:\|([^\]]*))?\]\]|\[([^\]]*)\]\(<?([^)>\s]+\.md(?:#[^)>\s]*)?)>?[^)]*\)|([^\s|()[\]]+\.md)\b/gi;
/** What may stand around the files (each a \0): a short label or `see`, and what comes after a mark. */
const AROUND =
  /^\s*(?:see(?: also)?:?|[^\0:→]{1,30}(?::|→|->))?\s*\0(?:[\s,&]|and|\0)*(?:[.:;(—–-].*)?$/i;
/** How many words a pointer may say of its file, and which of them say more than what it is about. */
const FEW = 6;
const TELLS =
  /\b(?:is|are|was|were|has|have|do|does|not|no|never|always|only|must|should|ask|use|old|outdated|wrong|gone|moved)\b|n['’]t\b|\d/i;
const isFew = (text: string) =>
  (text.match(/[\p{L}\p{N}][\p{L}\p{N}'’./-]*/gu) ?? []).length <= FEW;

/**
 * Whether a line of MEMORY.md only points to a memory file, which comes in as a whole: a list item, a row
 * of a table or a `[[link]]`, with at most a few words about it. In doubt it is a fact, and comes in.
 */
function isPointer(line: string, files: Set<string>): boolean {
  const [, item, row] = /^\s*(?:(?:[-*+]|\d+[.)])\s+(.*)|\|(.*))$/.exec(line) ?? [];
  const titles: string[] = [];
  let isLink = false;
  const text = (item ?? row ?? line).replace(/[*`]|\b_|_\b/g, '');
  const rest = text.replace(NAMED, (whole, wiki, alias = '', title = '', path, bare) => {
    const to: string = wiki ?? path ?? bare;
    if (to.includes('://') || !files.has(nameOf(to))) return whole;
    titles.push(alias || title);
    isLink ||= wiki !== undefined;
    return '\0';
  });
  if (titles.length === 0 || (item === undefined && row === undefined && !isLink)) return false;
  const isAlone = row === undefined ? AROUND.test(rest) : /(?:^|\|)\s*\0\s*(?:\||$)/.test(rest);
  return isAlone && !TELLS.test(rest) && [rest, ...titles].every(isFew);
}

/** The line under the head of a table. */
const UNDER_HEAD = /^\s*\|[\s:|-]*-[\s:|-]*$/;
/** A line without its list mark, to find the same words elsewhere. */
const wordsOf = (line: string) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').trim();

/**
 * What Claude Code's MEMORY.md says itself: its lines but those that only point to one of the files beside
 * it or stand there word for word, and the headings and heads of tables that then have nothing under them.
 */
function factsOf(index: string, beside: { path: string; text: string }[]): string {
  const files = new Set(beside.map(({ path }) => nameOf(path)));
  const there = new Set(beside.flatMap(({ text }) => text.split('\n').map(wordsOf)));
  const kept: string[] = [];
  /** A heading stays when it is above the level of the last one kept, 7 when a line came since. */
  let level = 0;
  /** Of the table below: whether one of its rows stays. Null: there is no row. */
  let table: boolean | null = null;
  let isEmpty = false;
  for (const line of index.split('\n').reverse()) {
    const isHead = isEmpty;
    isEmpty = table === false && UNDER_HEAD.test(line);
    const isRow = /^\s*\|/.test(line);
    table = isRow ? (table ?? false) : null;
    if (isHead || isEmpty || isPointer(line, files)) continue;
    const heading = /^(#{1,6}) /.exec(line)?.[1]?.length;
    if (heading && heading >= level) continue;
    const says = /[\p{L}\p{N}]/u.test(line);
    if (!heading && says && there.has(wordsOf(line))) continue;
    if (isRow) table = true;
    if (heading || (level < 7 && says)) level = heading ?? 7;
    kept.push(line);
  }
  return level === 0 ? '' : kept.reverse().join('\n');
}

/** What Gemini CLI saved itself: the rest of GEMINI.md is the person's own instructions. */
function geminiSection(text: string): string {
  const [, section = ''] = `\n${text}`.split(`\n${GEMINI_SECTION}`);
  return section.split('\n## ')[0] ?? '';
}

/**
 * A file as the texts to save: its title and description, its body, and the harness it is from.
 * Masked before it is split, as a mask may be longer than what it hides.
 */
function textsOf(file: string, source: string): string[] {
  const front = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(file);
  const field = (key: string) => frontmatterField(front?.[1] ?? '', key);
  const title = mask(field('title') || field('name'))
    .slice(0, MAX_TITLE)
    .replace(/[\uD800-\uDBFF]$/, ''); // half a character
  const body = [field('description'), file.slice(front?.[0].length ?? 0).trim()]
    .filter(Boolean)
    .join('\n\n');
  if (!title && !body) return [];
  const room = MAX_TEXT - title.length - source.length - ' (part 999)\n\n\n'.length;
  return split(mask(body), room).map((part, i) => {
    const head = title && `${title}${i === 0 ? '' : ` (part ${i + 1})`}\n`;
    return `${`${head}${part}`.trim()}\n\n${source}`;
  });
}

/** One top-level value of a YAML block, on one line: plain, quoted, or folded over indented lines. */
function frontmatterField(yaml: string, key: string): string {
  const raw = new RegExp(`^${key}:(.*(?:\\n[ \\t]+.*)*)`, 'm').exec(yaml)?.[1] ?? '';
  const value = raw
    .replace(/^\s*[>|][+-]?\s*\n/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (/^'.*'$/.test(value)) return value.slice(1, -1).replaceAll("''", "'");
  if (!/^".*"$/.test(value)) return value;
  try {
    return String(JSON.parse(value));
  } catch {
    return value.slice(1, -1);
  }
}

/** Cuts a text at its headings into parts of at most `limit`; a longer section at a line end. */
function split(text: string, limit: number): string[] {
  const parts = [''];
  for (const section of text.split(/^(?=#{1,6} )/m)) {
    for (const piece of cut(section, limit)) {
      const last = parts.at(-1) ?? '';
      if (last.length + piece.length > limit) parts.push(piece);
      else parts[parts.length - 1] = last + piece;
    }
  }
  return parts.map((part) => part.trim()).filter((part, i) => part || i === 0);
}

function cut(text: string, limit: number): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let at = rest.lastIndexOf('\n', limit - 1) + 1;
    // No line end: cut the line, but not between the two halves of a character.
    if (at === 0) at = /[\uD800-\uDBFF]/.test(rest.charAt(limit - 1)) ? limit - 1 : limit;
    pieces.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  return [...pieces, rest];
}

/**
 * With the rules for a session: an agent's notes hold the same passwords from commands and prose,
 * which the rules for a person's own memory leave alone.
 */
const mask = (text: string) => redact(text, { toolOutput: true }).text;

/**
 * Saves each memory once as a private import: a harness kept it for one person, who never agreed
 * to share it. Give it a client with retryBusy: false, as it sends a busy request again itself. It
 * throws when the sign-in is refused.
 */
export function importHarnessMemories(
  api: OneBrainClient,
  workspace: string,
  memories: HarnessMemory[],
): Promise<Imported> {
  return upload(api, workspace, memories, () => {});
}

async function upload(
  api: OneBrainClient,
  workspace: string,
  memories: HarnessMemory[],
  onSettled: (memory: HarnessMemory, as: 'texts' | 'leftOut' | 'refused') => void,
  until = Number.POSITIVE_INFINITY,
): Promise<Imported> {
  const counts: Imported = { imported: 0, already: 0, leftOut: 0, failed: 0 };
  const batch = randomUUID(); // DELETE sources?batch= takes the whole run back
  // Ends a request still under way when the time is up: a server may never answer it.
  const signal = Number.isFinite(until)
    ? AbortSignal.timeout(Math.max(0, until - Date.now()))
    : null;
  let gone = false;
  let late = false;
  const save = async (memory: HarnessMemory) => {
    // Each request waits half a minute for a server that is gone: the rest would all do the same.
    if (gone) {
      counts.failed++;
      return;
    }
    // Out of time: in no count, so bringIn sees how many are left.
    if (late || signal?.aborted) return;
    try {
      const result = await send(
        () =>
          api.POST('/v1/workspaces/{workspace}/memories', {
            params: { path: { workspace } },
            body: {
              // Masked again, whoever made it: this is where it leaves the machine.
              text: mask(memory.text),
              visibility: 'private',
              validFrom: memory.validFrom,
              source: { kind: 'import', ref: memory.ref, batch },
            },
            signal,
          }),
        until,
      );
      unwrap(result);
      if (result.response.status === 200) counts.already++;
      else counts.imported++;
    } catch (error) {
      if (error instanceof OutOfTime || signal?.aborted) {
        late = true;
        return;
      }
      if (!(error instanceof ApiError)) throw error;
      const { reason } = error.extra;
      if (reason === 'task_state' || reason === 'tentative') {
        counts.leftOut++;
        onSettled(memory, 'leftOut');
        return;
      }
      // The person had One Brain forget it, so it is settled there: it must not come back.
      if (error.code !== 'forgotten') {
        counts.failed++;
        // What send gave up on: a server that is not there (0), over its limit or broken.
        const isDown = error.status === 0 || error.status === 429 || error.status >= 500;
        gone ||= isDown;
        if (!isDown) onSettled(memory, 'refused');
        return;
      }
      counts.already++;
    }
    onSettled(memory, 'texts');
  };
  const once = [...new Map(memories.map((memory) => [memory.ref, memory])).values()];
  await pool(once, DEFAULT_CONCURRENCY, save, () => {});
  return counts;
}

/** How long one round of memories takes: a key saves 60 a minute, and sessions need some of them. */
export const MEMORIES_LIMIT_MS = 30_000;

/** The setting that switches a harness's own memory off. Gemini CLI and Cursor have none. */
const SWITCHES: Partial<Record<ClientName, { file: string; set: (path: string) => void }>> = {
  'claude-code': {
    file: 'settings.json',
    set: (path) => setJsonKey(path, ['autoMemoryEnabled'], false),
  },
  codex: {
    file: 'config.toml',
    set: (path) => setTomlKey(path, 'features', 'memories', 'false'),
  },
};

/**
 * Switches the harness's own memory off in this folder, through the ledger, so disconnect puts
 * back what was there. Its files stay. Only for a folder whose memories are all in: bringIn checks.
 */
export function switchOff(folder: HarnessFolder, home: string): 'off' | 'no_setting' {
  const own = SWITCHES[folder.client];
  if (!own) return 'no_setting';
  useLedger(home);
  own.set(join(folder.dir, own.file));
  return 'off';
}

const RECORD = 'harness-memories.json';
const DAY_MS = 24 * 60 * 60 * 1000;
/** What one workspace of one server took: hashes only, no text and no path. */
type Taken = {
  /** When all a harness held was last brought in, ISO 8601. */
  read: Partial<Record<ClientName, string>>;
  /** SHA-256 of each text the server accepted, by ref. */
  texts: Record<string, string>;
  /** The same for each text it refused for good. */
  leftOut: Record<string, string>;
};

/** What is known of each place. A record that is gone or damaged is an empty one. */
const readRecord = (home: string) =>
  (readJson(join(configDir(home), RECORD)) ?? {}) as Record<string, Partial<Taken>>;

const merged = (old: Partial<Taken> = {}, news: Partial<Taken> = {}): Taken => ({
  read: { ...old.read, ...news.read },
  texts: { ...old.texts, ...news.texts },
  leftOut: { ...old.leftOut, ...news.leftOut },
});

/**
 * Adds what this run settled to the record as it is now, one process at a time: connect and the
 * daily sender run side by side, and the last to write would drop what the other one had settled.
 */
function addToRecord(home: string, place: string, news: Taken): void {
  const busy = () =>
    new CliError('Another onebrain is bringing in memories. Try again in a moment.');
  withLockSync(join(ensureConfigDir(home), `${RECORD}.lock`), busy, () => {
    const record = readRecord(home);
    record[place] = merged(record[place], news);
    writePrivate(home, RECORD, record);
  });
}

/**
 * Brings in what is new in every folder of one harness, then switches its own memory off when the
 * server has all of it. One failure leaves all its folders on, as folders may share their files.
 * connect calls it for each harness, and the sender for the ones that stay on: a harness with no
 * setting is read at most once a day, not counting a run that did not get all of it in.
 *
 * What the server took is remembered here, so it is never sent twice: a memory the person moved,
 * changed or retired since would come back as a new one. So a run that stops at `limitMs`
 * (milliseconds) loses nothing, and the next one goes on from there.
 *
 * `keepOn`: the folders (dir) One Brain could not be set up in. Their memories come in too, but
 * their own memory stays on, as nothing would take its place.
 */
export async function bringIn(
  to: { api: OneBrainClient; workspace: string; server: string },
  client: ClientName,
  folders: HarnessFolder[],
  home: string,
  {
    now = new Date(),
    limitMs = Number.POSITIVE_INFINITY,
    keepOn = new Set(),
  }: { now?: Date; limitMs?: number; keepOn?: ReadonlySet<string> } = {},
): Promise<BroughtIn> {
  const until = Date.now() + limitMs;
  const mine = folders.filter((folder) => folder.client === client);
  const result: BroughtIn = {
    imported: 0,
    already: 0,
    leftOut: 0,
    failed: 0,
    held: 0,
    waiting: 0,
    off: false,
    leftOn: [],
    files: { leftOut: [], held: [], refused: [] },
  };
  if (mine.length === 0) return result;

  const place = `${to.server} ${to.workspace}`;
  const taken = merged(readRecord(home)[place]);
  const last = Date.parse(taken.read[client] ?? '');
  if (!SWITCHES[client] && Math.abs(now.getTime() - last) < DAY_MS) return result;

  const seen = new Set<string>();
  const held = (path: string) => {
    result.held++;
    result.files.held.push(path);
  };
  const memories = mine.flatMap((folder) => readHarnessMemories(folder, home, seen, held));
  const fresh: HarnessMemory[] = [];
  for (const memory of memories) {
    const text = hash(memory.text);
    if (taken.texts[memory.ref] === text) result.already++;
    else if (taken.leftOut[memory.ref] === text) {
      result.leftOut++;
      result.files.leftOut.push(memory.path);
    } else fresh.push(memory);
  }
  const news = merged();
  try {
    const sent = await upload(
      to.api,
      to.workspace,
      fresh,
      ({ ref, text, path }, as) => {
        if (as !== 'texts') result.files[as].push(path);
        if (as !== 'refused') news[as][ref] = hash(text);
      },
      until,
    );
    result.imported = sent.imported;
    result.already += sent.already;
    result.leftOut += sent.leftOut;
    result.failed = sent.failed;
    result.waiting = fresh.length - sent.imported - sent.already - sent.leftOut - sent.failed;
    if (result.failed + result.waiting === 0) news.read[client] = now.toISOString();
  } finally {
    addToRecord(home, place, news);
  }
  if (result.failed + result.waiting > 0) return result;
  const tried = new Set<string>();
  for (const folder of mine) {
    if (keepOn.has(folder.dir)) continue;
    const path = join(folder.dir, SWITCHES[client]?.file ?? '');
    const file = realOf(path) ?? path;
    if (tried.has(file)) continue; // 150 folders may link to one
    tried.add(file);
    // One file nobody can edit must not keep the other folders on, nor lose the counts.
    try {
      if (switchOff(folder, home) === 'off') result.off = true;
    } catch (error) {
      result.leftOn.push({ dir: folder.dir, why: (error as Error).message });
    }
  }
  return result;
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
