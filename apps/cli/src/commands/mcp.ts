import {
  existsSync,
  type FSWatcher,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { addAbortSignal } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { showsMessages } from '../agents/folders.ts';
import type { ClientName } from '../agents/index.ts';
import { isOwnPath, moveRefusal, refusal, whyPrivate } from '../capture/private.ts';
import { CliError, type Command, getBearer, SignedOut } from '../client.ts';
import { configDir, ensureConfigDir } from '../config.ts';
import type { OtherClient } from '../messages/client-hooks.ts';
import { withFiles } from '../messages/find-files.ts';
import { forgetMail, mailDir, makeMail } from '../messages/mail.ts';
import { maskedLine } from '../messages/masked.ts';
import type { Sender } from '../messages/own-sessions.ts';
import { withoutSecrets } from '../recall-ask.ts';
import {
  NOTED_LIMIT_MS,
  noteAnswer,
  noteNoAnswer,
  quitWhenNoted,
  waitsAlways,
} from '../start-late.ts';

/** The longest a request waits for the server, sign-in included, before it gets an error. */
const LIMIT_MS = 10_000;
/**
 * The same for a tool call once it is sent: the server may be at work on it, and lets one statement
 * run 60 seconds. Just under the 60 seconds an MCP client waits by default, so the agent reads our
 * sentence and not its client's.
 */
const CALL_LIMIT_MS = 55_000;
/** The same for what a start asks and the copy can answer: a harness gives a whole start about 10 seconds. */
const COPY_LIMIT_MS = 3_000;
/** A limit that ends a request this much too late was held up with the whole process, in ms. */
const STOPPED_MS = 500;
/** How long the answers still under way have once stdin closes. */
const CLOSE_MS = 5_000;
/** How long a call of the tool message waits for the session's address, and for a sub-agent's. */
export const ADDRESS_MS = 2_000;
const UNREACHABLE = 'One Brain is not reachable';
const LATE = 'One Brain did not answer in time; the call may still have gone through';
/**
 * What a call gets on a machine that is not signed in, or whose key the server no longer takes. It
 * names no command and nobody to ask (DEV-35730): "Ask the person to run: onebrain connect" was a
 * task that every session of a revoked key passed on to its person. `onebrain status` tells the
 * person, and stderr has the code.
 */
const DISCONNECTED =
  'One Brain is not connected on this machine, so this call did nothing. Go on without it.';
/** How often it looks whether a hook of the session ran, beside the watch on its folder. */
const PROOF_MS = 2_000;
/** How far the time of a file may be behind the clock it was written at: 2 seconds on the coarsest disks. */
const PROOF_SLACK_MS = 2_000;

/** What a message gets where one of several agents sent it and nothing says which: it goes to nobody. */
const WHICH =
  'Not sent: several agents are open in this program, and One Brain cannot tell which of them you are. Send it with a command in the terminal, with your own address after --from: onebrain message <to> <text> --from <address>. To answer: onebrain message --reply-to <id> <text> --from <address>. For a question add --needs-reply after <text>.';
/** What a question gets in a run of `cursor-agent -p`, which ends without asking any hook of ours. */
const NO_WAIT =
  'This run of Cursor cannot wait for the answer: it is over when you end your turn. An answer that comes before that is shown after a tool call. If you cannot do without it, run sleep 60 a few times; else go on with your best guess and say so.';

/** What an agent is told once where messages are on, and its program has no hooks to show them. */
const NO_HOOKS =
  'One Brain: tell your user that agents on this machine get messages from each other once they run `onebrain connect` here.';

type Json = Record<string, unknown>;
/** What the last good answers were, for a session that starts offline: mcp-tools.json. */
type Copy = { initialize?: Json; tools?: unknown[]; resources?: unknown[] };
/**
 * The lists a client asks for as it starts, and where an answer and the copy hold them. Claude Code
 * (2.1.358) gives a headless run no first turn before it has both, and asks four times for one that fails:
 * with a server that hangs, the resources took 42 seconds (DEV-35560). The server lists one, the brief, and
 * the same for everybody.
 */
const LISTS = new Map<unknown, 'tools' | 'resources'>([
  ['tools/list', 'tools'],
  ['resources/list', 'resources'],
]);
/** What Claude Code asks before its hello: a server that knows the newer protocol answers it, ours refuses it. */
const DISCOVER = 'server/discover';

const isJson = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The server answered with a status that is no answer to the message. */
class Refused extends Error {
  status: number;
  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

/** The server's answer ended, or was no JSON, before the request had its own. */
class BadAnswer extends Error {}

/** A tool call that does not leave this machine. The agent reads the message. */
class NotSent extends Error {}

/**
 * Why a request got no answer: the code stderr gets, what the harness is told, and whether One
 * Brain is down. `called`: it is a tool call the server may have taken. `gone`: this machine is not
 * connected, or not any more.
 */
function explain(
  error: unknown,
  timedOut: boolean,
  called: boolean,
): { code: string; say: string; down: boolean; gone?: true } {
  if (error instanceof Refused) {
    const code = `http_${error.status}`;
    if (error.status === 401 || error.status === 403)
      return { code, say: DISCONNECTED, down: false, gone: true };
    if (error.status >= 500) return { code, say: UNREACHABLE, down: true };
    return { code, say: `One Brain refused the request (HTTP ${error.status})`, down: false };
  }
  if (error instanceof SignedOut)
    return { code: 'signed_out', say: DISCONNECTED, down: false, gone: true };
  const down = { say: UNREACHABLE, down: true };
  if (timedOut) return { code: 'timeout', say: called ? LATE : UNREACHABLE, down: true };
  if (error instanceof BadAnswer) return { code: error.message, ...down };
  // The CLI's own sentence: a locked keychain, a busy refresh lock, a server address that is none.
  if (error instanceof CliError) return { code: `sign_in: ${error.message}`, ...down };
  // Never another error's message: it can quote what was sent or received.
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return { code: typeof cause === 'string' ? cause : 'network_error', ...down };
}

function readCopy(home: string): Copy {
  try {
    const copy = JSON.parse(readFileSync(join(configDir(home), 'mcp-tools.json'), 'utf8')) as Json;
    return {
      ...(isJson(copy.initialize) ? { initialize: copy.initialize } : {}),
      ...(Array.isArray(copy.tools) ? { tools: copy.tools } : {}),
      ...(Array.isArray(copy.resources) ? { resources: copy.resources } : {}),
    };
  } catch {
    return {};
  }
}

/** Renamed into place, so another session's bridge never reads half a file. */
function writeCopy(home: string, patch: Copy): void {
  const before = readCopy(home);
  const next = { ...before, ...patch };
  if (JSON.stringify(next) === JSON.stringify(before)) return;
  const file = join(ensureConfigDir(home), 'mcp-tools.json');
  const aside = `${file}.${process.pid}`;
  try {
    writeFileSync(aside, `${JSON.stringify(next)}\n`, { mode: 0o600 });
    renameSync(aside, file);
  } catch (error) {
    rmSync(aside, { force: true });
    throw error;
  }
}

/**
 * What initialize or one of the LISTS answers while One Brain is down, and whether a saved copy gave it.
 * Null for any other method.
 */
function fromCopy(message: Json, home: string): { result: Json; saved: boolean } | null {
  const list = LISTS.get(message.method);
  if (list) {
    const saved = readCopy(home)[list];
    return { result: { [list]: saved ?? [] }, saved: saved !== undefined };
  }
  if (message.method !== 'initialize') return null;
  const { initialize } = readCopy(home);
  const asked = isJson(message.params) ? message.params.protocolVersion : undefined;
  const result = {
    protocolVersion: '2025-06-18',
    capabilities: { tools: {} },
    serverInfo: { name: 'onebrain', version: '0' },
    ...initialize,
    // The copy may come from another harness: each is answered in the version it speaks.
    ...(typeof asked === 'string' ? { protocolVersion: asked } : {}),
  };
  return { result, saved: initialize !== undefined };
}

/**
 * The hello of a machine that is not connected: a server with tools alone, of which it then lists
 * none. Not the server's instructions, which tell the agent to search and to save, and none of its
 * other capabilities, which the client would ask for and get an error.
 */
function bare(hello: Json): Json {
  const rest = Object.entries(hello).filter(([key]) => key !== 'instructions');
  return { ...Object.fromEntries(rest), capabilities: { tools: {} } };
}

/** The lines of a byte stream. Not readline: it also cuts at U+2028, which JSON holds unescaped. */
export async function* linesOf(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = '';
  for await (const chunk of chunks) {
    const [first = '', ...more] = decoder.decode(chunk, { stream: true }).split('\n');
    rest += first;
    for (const next of more) {
      yield rest.replace(/\r$/, '');
      rest = next;
    }
  }
  rest += decoder.decode();
  if (rest !== '') yield rest;
}

/**
 * What comes in a body, until `signal` aborts. The signal given to fetch does not see to that alone:
 * Node 22.23 and 22.24 lose it once the answer has begun and memory was cleared up, and a stream that
 * says nothing would stay open for good.
 */
export async function* chunksOf(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  const cut = () => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', cut);
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted(); // a cut one says that it is done
      if (done) return;
      yield value;
    }
  } finally {
    signal.removeEventListener('abort', cut);
    cut();
  }
}

/** The messages of an answer: the body, or the data of each event of a stream. */
async function* messagesOf(
  response: Response,
  streams: boolean,
  signal: AbortSignal,
): AsyncGenerator<string> {
  if (!response.body) return;
  const chunks = chunksOf(response.body, signal);
  if (!streams) {
    const all: Uint8Array[] = [];
    for await (const chunk of chunks) all.push(chunk);
    yield new TextDecoder().decode(Buffer.concat(all));
    return;
  }
  let data: string[] = [];
  for await (const line of linesOf(chunks)) {
    if (line.startsWith('data:')) data.push(line.slice(5));
    else if (line === '') {
      yield data.join('\n');
      data = [];
    }
  }
  yield data.join('\n');
}

/** The tools that change nothing in One Brain. Any other, also one this version does not know, may. */
export const CHANGE_NOTHING: unknown[] = [
  ...['search', 'read', 'list', 'folder_map'],
  // Over the coding agents: those that only look.
  ...`agent_options agent_pick agent_servers agent_accounts agent_branches agent_worktrees agent_list
      agent_needs agent_get agent_read agent_events agent_tool_output agent_logs agent_diff agent_tree agent_wait
      agent_usage agent_share agent_page_answers agent_screen agent_skills_list
      agent_skills_get agent_commands`.split(/\s+/),
];

/**
 * A message as the marks of the folder let it go (onebrain private). In a private folder a memory
 * is saved as private, without the shared folder it names: the server refuses both together. A
 * string says why a call may not go.
 */
function asMarked(message: Json, cwd: string | null, home: string): Json | string {
  const { method, params } = message;
  if (method !== 'tools/call' || !isJson(params) || CHANGE_NOTHING.includes(params.name)) {
    return message;
  }
  const why = whyPrivate(cwd, home);
  if (why === null) return message;
  const given = isJson(params.arguments) ? params.arguments : {};
  if (params.name === 'move_memories') return moveRefusal(why, given.to) ?? message;
  if (why.mark !== 'private') return refusal(why);
  if (params.name === 'remember') {
    const { folder, ...rest } = given;
    const own = isOwnPath(folder) ? { folder } : {};
    return { ...message, params: { ...params, arguments: { ...rest, ...own, private: true } } };
  }
  const shares =
    (params.name === 'write' && !isOwnPath(given.path)) ||
    (params.name === 'forget' && given.correction !== undefined);
  return shares
    ? `Nothing was saved: ${why.by} is private, and others may read this place. Use remember: what it saves from here is only this person's.`
    : message;
}

/**
 * A call of the tool search as it leaves this machine: without the secrets in its questions, and with
 * those in every other string of its arguments and its _meta masked, a name or a value, however deep.
 * A folder is named by an id as often as not (`notion/<32 hex>`): in `folder` and `scope` only a key
 * of a known shape is a secret. A key names no folder and its mask names none either, so such a call
 * does not leave (NotSent): the agent reads here what to change, where the server only said that it
 * knows no such path (DEV-32571).
 */
async function maskedCall(message: Json): Promise<Json> {
  const { arguments: given, _meta, ...params } = message.params as Json;
  // A call that holds no name and no string has nothing to mask, and waits for nothing.
  if (!JSON.stringify([given, _meta]).includes('"')) return message;
  const { maskSecrets, redact } = await import('@useonebrain/sdk/redaction');
  const each = (text: (one: string) => string) => {
    const masked = (one: unknown): unknown => {
      if (typeof one === 'string') return text(one);
      if (Array.isArray(one)) return one.map(masked);
      if (!isJson(one)) return one;
      return Object.fromEntries(Object.entries(one).map((pair) => pair.map(masked)));
    };
    return masked;
  };
  const masked = each((one) => maskSecrets(one).text);
  const paths = each((one) => redact(one, { personal: false }).text);
  const clean = async (one: unknown) =>
    typeof one === 'string' ? withoutSecrets(one) : masked(one);
  const { query, also, folder, scope, ...rest } = isJson(given) ? given : {};
  const more = Array.isArray(also) ? await Promise.all(also.map(clean)) : await clean(also);
  for (const [name, given] of Object.entries({ folder, scope })) {
    // Of a list, the path that holds the key is the one named, as sentScope names it.
    const left = (Array.isArray(given) ? given : [given])
      .map((path) => [JSON.stringify(path), JSON.stringify(paths(path))])
      .find(([path, masked]) => path !== masked)?.[1];
    if (left === undefined) continue;
    throw new NotSent(
      `Nothing was searched: "${name}" holds a key (${left.slice(0, 100)}). Name the folder without the key and search again.`,
    );
  }
  const kept = { ...(masked(rest) as Json), folder, scope };
  return {
    ...message,
    params: {
      ...params,
      arguments: { ...kept, query: await clean(query), also: more },
      _meta: masked(_meta),
    },
  };
}

/** A request of a start: which server has it, since when, and what ends that which goes on beside it. */
type Out = { url: string; at: number; ends: (() => void)[] };

/** The other clients onebrain connect gives this server to. */
const OTHERS = ['codex', 'cursor', 'gemini'] satisfies OtherClient[];
/** Where a newer client says who it is: with every message, and no hello. */
const CLIENT_INFO = 'io.modelcontextprotocol/clientInfo';
/**
 * Which client says who it is in this message, when it is another one than Claude Code. Started by
 * an agent of Claude Code, Cursor passes on that agent's variables too, and must not take its
 * messages.
 */
function otherClient({ params }: Json): OtherClient | null {
  if (!isJson(params)) return null;
  const info = params.clientInfo ?? (isJson(params._meta) ? params._meta[CLIENT_INFO] : null);
  const said = isJson(info) ? String(info.name).toLowerCase() : '';
  return OTHERS.find((name) => said.includes(name)) ?? null;
}

/** Whether messages were on here before, and the hooks of the client are there to show them. */
const wereOn = (client: ClientName, { env, home }: BridgeOptions): boolean =>
  existsSync(dirname(mailDir(home, client, 'any') as string)) && showsMessages(client, home, env);
/** Whether a list of tools has the one for messages. The server lists it only while they are on. */
const hasMessage = (tools: unknown): boolean =>
  Array.isArray(tools) && tools.some((tool) => tool?.name === 'message');

/**
 * The list of tools for a session whose hooks hand it every message: the tool `message` without
 * `take` (DEV-35730). The server lists it for every client, as it cannot tell one beside
 * `onebrain mcp` from one that connects with its key alone, and refuses it in a call that names a
 * sender: so an agent here was offered what it could never use.
 */
function withoutTake(tools: unknown[]): unknown[] {
  return tools.map((tool) => {
    if (!isJson(tool) || tool.name !== 'message' || !isJson(tool.inputSchema)) return tool;
    const { properties } = tool.inputSchema;
    if (!isJson(properties) || !('take' in properties)) return tool;
    const { take: _, ...rest } = properties;
    return { ...tool, inputSchema: { ...tool.inputSchema, properties: rest } };
  });
}

/** Whether an address is the one of a sub-agent of `own`: k7f2.1 of k7f2. */
const isUnder = (own: string, address: unknown): boolean =>
  typeof address === 'string' &&
  address.startsWith(`${own}.`) &&
  /^[1-9][0-9]{0,3}$/.test(address.slice(own.length + 1));

/** The questions a call of the tool message asked, by its answer: the name of each, and whom. */
function askedIn(result: Json): [ref: string, to: string][] {
  try {
    const [first] = result.content as { text: string }[];
    const { asked, id } = JSON.parse(first?.text ?? '');
    const all: Json[] = Array.isArray(asked) ? asked : [{ to: asked, id }]; // all sub-agents, or one
    return all.flatMap((one) =>
      typeof one.id === 'string' && typeof one.to === 'string' ? [[one.id, one.to]] : [],
    );
  } catch {
    return [];
  }
}

/** The answer to a call with more words of ours. */
function withWords(answer: Json, words: string[]): string | null {
  const { result } = answer;
  if (!isJson(result) || !Array.isArray(result.content)) return null;
  const content = [...result.content, ...words.map((text) => ({ type: 'text', text }))];
  return JSON.stringify({ ...answer, result: { ...result, content } });
}

/** The answer of a tool that did not do it, with the reason for the agent. */
const refusedCall = (text: string): Json => ({ content: [{ type: 'text', text }], isError: true });

/**
 * What a server says of itself, for Codex: that its list of tools is not to be kept. Codex keeps it
 * for half an hour, and a chat that finds it there starts no `onebrain mcp` until its agent calls a
 * tool. All its terminals then have the line of the one that was first, and lose it when that one
 * closes. A server marked `required` is started too, but where it cannot be, Codex does not start.
 */
function forCodex(result: Json): Json {
  const { capabilities } = result;
  if (!isJson(capabilities)) return result;
  const experimental = {
    ...(isJson(capabilities.experimental) ? capabilities.experimental : {}),
    'codex/tool-catalog-cache': { cacheable: false },
  };
  return { ...result, capabilities: { ...capabilities, experimental } };
}

export type BridgeOptions = {
  input: AsyncIterable<Uint8Array>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: Record<string, string | undefined>;
  home: string;
  /** The folder it was started in: its marks hold for every save. */
  cwd?: string;
  fetch?: typeof fetch;
  /** Aborted when the process is asked to end, which ends what is under way too. */
  signal?: AbortSignal;
};

/**
 * Passes each JSON-RPC message of `input` to the server's /mcp and writes its answers, one a line,
 * until `input` ends. Every request gets exactly one answer. A failure never ends it: stderr gets
 * one line with a code, never content. It answers what is under way within 5 seconds of the end of
 * `input`; only a token call already sent to the issuer keeps the process longer, 20 seconds at
 * most, since cutting that off could sign the machine out (refreshLogin).
 */
export async function bridge(options: BridgeOptions): Promise<void> {
  const { env, home } = options;
  const send = options.fetch ?? fetch;
  // One line, whatever a setting a message quotes holds.
  const warn = (code: string) => options.stderr(`onebrain mcp: ${code.replace(/\s+/g, ' ')}\n`);
  /** The Mcp-Session-Id and MCP-Protocol-Version to send once the server gave them. */
  const kept: Record<string, string> = {};
  /** A bearer the server refused though it was just renewed: renewing it again changes nothing. */
  let hopeless = '';
  const running = new Map<AbortController, Promise<void>>();
  /** The oldest request of a start that is still with the server. */
  let oldest: Out | undefined;
  /** When the server last answered this process, whatever it said. */
  let heardAt = Number.NEGATIVE_INFINITY;
  /** When this process last sent it a ping (askBeside). */
  let pingAt = Number.NEGATIVE_INFINITY;
  const over = new AbortController();
  /**
   * The lines that messages from other agents come down (messages/line.ts): the one for a tool call
   * with these params (`several`: own-sessions.ts), and when all are over. And their start.
   */
  let mail:
    | {
        of: (params: Json) => Sender | 'several' | null;
        folders: () => string[];
        done: Promise<void>;
      }
    | undefined;
  let starting: Promise<void> | undefined;
  /** The client, once it said who it is. Null for one that has no hooks of ours. */
  let client: ClientName | null = null;
  /** What the agent is still to be told, with the answer to its next call. Undefined: nobody looked yet. */
  let missing: string | null | undefined;
  /** The mail folder of the session of Claude Code we are in. */
  const folder = mailDir(home, 'claude-code', env.CLAUDE_CODE_SESSION_ID ?? '');
  const makeFolder = () => {
    try {
      if (folder) mkdirSync(folder, { recursive: true, mode: 0o700 });
    } catch {} // the line makes it
  };
  /** When this process started: what a hook wrote since then, it wrote for this session of now. */
  const since = Date.now() - process.uptime() * 1000 - PROOF_SLACK_MS;
  /**
   * Whether a hook of this session ran while we do (DEV-35730). The settings file of the config
   * folder is one place hooks come from: `--settings`, managed settings and a plugin are others,
   * and a session with those got no address. So the hook says it itself: every prompt and every end
   * of a turn writes the file `state` into the session's folder, which is made here where the
   * settings show no hooks. A session whose hooks do not run writes none, and gets no address that
   * nobody would deliver to.
   */
  const stateAt = (): number | undefined =>
    folder ? statSync(join(folder, 'state'), { throwIfNoEntry: false })?.mtimeMs : undefined;
  const hookRan = (): boolean => (stateAt() ?? 0) >= since;
  /** The look for that, while the settings do not show the hooks. */
  let asking: { timer: NodeJS.Timeout; watcher?: FSWatcher; made: string[] } | undefined;
  const askNoMore = () => {
    clearInterval(asking?.timer);
    asking?.watcher?.close();
    asking = undefined;
  };
  /** Makes the folder for the hooks to answer in, and looks until one did. */
  const askHooks = () => {
    if (asking || !folder) return;
    const made = [folder, dirname(folder), dirname(dirname(folder))].filter(
      (dir) => !existsSync(dir),
    );
    try {
      makeMail(home, 'claude-code');
      makeFolder();
    } catch {
      return; // nowhere to answer
    }
    const look = () => {
      try {
        isOn();
      } catch {} // the next look tries again
    };
    asking = { timer: setInterval(look, PROOF_MS), made };
    asking.timer.unref();
    try {
      asking.watcher = watch(folder, { persistent: false }, look).on('error', () => {});
    } catch {} // the timer finds it
  };
  /**
   * Takes away what it made for hooks that never answered, when empty: the folder, and those above
   * it that were not there. Not the ones `onebrain connect` made: the hook at a session's start
   * goes by them.
   */
  const unask = () => {
    const made = asking?.made ?? [];
    askNoMore();
    for (const dir of made) {
      try {
        rmdirSync(dir); // only an empty one goes
      } catch {
        return;
      }
    }
  };
  const openLine = async (client: ClientName) => {
    const cwd = options.cwd ?? home;
    const common = { env, home, cwd, signal: over.signal, warn, fetch: options.fetch };
    // With the line, not once it is over: npm may have put another version in our place by then.
    const { onAgain } = await import('../messages/off.ts');
    if (client !== 'claude-code') {
      const { keepSessions } = await import('../messages/own-sessions.ts');
      mail = keepSessions({ ...common, client });
    } else {
      const { keepLine } = await import('../messages/line.ts');
      const line = keepLine(common);
      const folders = () => [line.folder()].filter((one) => one !== null);
      mail = { of: () => ({ line, waits: true }), folders, done: line.done };
    }
    /** Messages went off: they are asked for again with the next prompt, and then the line opens anew. */
    const reopen = async () => {
      if (over.signal.aborted) return;
      const folders = mail?.folders() ?? [];
      if (await onAgain({ ...common, client, folders })) starting = openLine(client);
    };
    void mail.done.then(reopen);
  };
  /**
   * Messages are on: the client has the tool in its list, or calls it. The line is opened where hooks
   * can show what comes down it. Else no message is taken, and the agent hears what is missing.
   */
  const isOn = () => {
    if (client === null || starting || over.signal.aborted) return;
    const proven = client === 'claude-code' && hookRan();
    if (!proven && (missing !== undefined || !showsMessages(client, home, env))) {
      // The hooks of Claude Code can be somewhere the settings do not show: they are asked.
      if (client === 'claude-code' && folder) askHooks();
      // On Windows only Claude Code can run them.
      else if (missing === undefined) missing = process.platform !== 'win32' ? NO_HOOKS : null;
      return;
    }
    askNoMore();
    missing = null; // nothing is missing
    try {
      makeMail(home, client);
    } catch {} // the line makes it
    // Before it is registered: a first turn that ends at once waits for messages too.
    if (client === 'claude-code') makeFolder();
    starting = openLine(client);
  };
  /**
   * What the agent is told with the answer to a call, once: that the hooks are missing. Of Claude
   * Code only when none answered by its first call, which comes after its first prompt. A session
   * that was given its prompt before this made the folder hears it wrongly, and gets its line when
   * that turn ends.
   */
  const stillMissing = (): string | null => {
    if (asking && missing === undefined) {
      isOn();
      // An older note of a hook: an `onebrain mcp` that was started again in a running session.
      // Its hooks ran before, so they are not called missing: the next prompt or end of a turn says.
      if (!starting && stateAt() === undefined) missing = NO_HOOKS;
    }
    const words = missing ?? null;
    if (words !== null) missing = null;
    return words;
  };
  /**
   * This machine is not connected: no session here gets an address. Its folder goes, so that no
   * hook does any work there, or tells the agent with its first prompt that others can write to it.
   * Not once it has a line, or a hook noted more than the start words there: then it was connected,
   * and the line hears of the rest itself.
   */
  const notConnected = async () => {
    if (starting || !folder || client !== 'claude-code') return;
    askNoMore();
    try {
      const { TOLD } = await import('../messages/hooks.ts');
      // Only where the note of the start hook is all there is: in a folder that stays, it keeps
      // the next prompt from bringing the start words.
      if (readdirSync(folder).some((name) => name !== TOLD)) return;
      rmSync(join(folder, TOLD), { force: true });
      rmdirSync(folder);
    } catch {}
  };

  /** The session a call comes from, whose address is waited for up to 2 seconds. */
  const senderOf = async (params: Json): Promise<Sender | 'several' | null> => {
    isOn();
    await starting;
    const sender = mail?.of(params);
    if (!sender || sender === 'several') return sender ?? null;
    const { line } = sender;
    let none = false;
    void line.done.then(() => {
      none = true; // and there will be none
    });
    for (let waited = 0; !line.address() && !none && waited < ADDRESS_MS; waited += 50) {
      await sleep(50);
    }
    return sender;
  };

  /**
   * A call of the tool message as it leaves this machine: from the session that sends it, whatever
   * the model wrote there, and with the secrets in its text masked. All sessions here have one key,
   * so the server cannot tell that a sender is another one.
   *
   * Claude Code gives the id of the call, by which a hook noted a sub-agent that makes it. One that
   * has no address yet sends without a sender, which the server turns down, so it knows that its
   * message did not go. Without that id only the address of a sub-agent of the session stays. The
   * sub-agents of other clients have no address: theirs go out as their session's.
   *
   * `masked` says how many secrets there were, and `sender` whose call it is.
   */
  const signed = async (message: Json) => {
    const params = message.params as Json;
    const toolUse = isJson(params._meta) ? params._meta['claudecode/toolUseId'] : undefined;
    const { from: given, ...args } = isJson(params.arguments) ? params.arguments : {};
    let masked = 0;
    if (typeof args.text === 'string') {
      // Imported only here: it takes about 90 ms to load, which every start would pay.
      const { maskSecrets } = await import('@useonebrain/sdk/redaction');
      ({ text: args.text, masked } = maskSecrets(args.text));
    }
    // A word of find that names a file of this machine says its repository too (find-files.ts).
    if (typeof args.find === 'string') args.find = withFiles(args.find, options.cwd ?? null, home);
    const found = await senderOf(params);
    const writes = args.to !== undefined || args.reply_to !== undefined; // else it looks agents up
    if (found === 'several' && writes) throw new NotSent(WHICH);
    const sender = found === 'several' ? null : found;
    const address = sender?.line.address();
    let from = address;
    if (address && client === 'claude-code') {
      if (typeof toolUse === 'string') from = await sender?.line.sender(toolUse);
      else if (isUnder(address, given)) from = given as string;
    }
    if (from) args.from = from;
    const sent = { ...message, params: { ...params, arguments: args } };
    return { sent, from: from || undefined, masked, sender };
  };

  /**
   * Asks the server at `to` for a ping once a request of a start has waited for half of its time and
   * `silent` says that nothing was heard since: of a server that is only slow, one request may take that
   * long, and its answer to this one says that it does not hang. Answers what ends it.
   */
  const askBeside = (to: string, headers: Record<string, string>, silent: () => boolean) => {
    const control = new AbortController();
    const ask = async () => {
      if (!silent()) return;
      const at = performance.now();
      pingAt = at;
      try {
        const body = JSON.stringify({ jsonrpc: '2.0', id: 'beside', method: 'ping' });
        const response = await send(to, { method: 'POST', headers, body, signal: control.signal });
        heardAt = performance.now();
        noteAnswer(options, to, heardAt - at);
        await response.body?.cancel();
      } catch {} // no answer, as to the request beside it
    };
    const timer = setTimeout(ask, COPY_LIMIT_MS / 2);
    return () => {
      clearTimeout(timer);
      control.abort();
    };
  };

  const pass = async (message: Json, control: AbortController): Promise<void> => {
    const { id, method } = message;
    const asks = typeof method === 'string' && id !== undefined && id !== null;
    const calls = method === 'tools/call';
    const tool = calls && isJson(message.params) ? message.params.name : null;
    const writes = tool === 'message';
    const list = LISTS.get(method);
    const { signal } = control;
    let answered = false;
    let called = false;
    /** Signed once, also when it is sent again with a new login: the note of who calls is read once. */
    let own: Awaited<ReturnType<typeof signed>> | undefined;
    let timer: NodeJS.Timeout | undefined;
    /** This one, while the server has it. */
    let out: Out | undefined;
    /** The copy answered, and the request is still with the server. */
    let early = false;
    const within = (ms: number) => {
      clearTimeout(timer);
      const end = () => {
        if (timer !== mine) return;
        if (out && heardAt < out.at) {
          const waited = performance.now() - out.at;
          // Not for one that was sent late, as after a slow sign-in, nor when this process was stopped
          // and may never have sent it: neither says anything about the server.
          if (waited >= ms / 2 && waited < ms + STOPPED_MS) noteNoAnswer(options, out.url, waited);
        }
        control.abort();
      };
      // What had arrived by then is read first: this process may have been stopped for a while.
      const mine = setTimeout(() => setImmediate(end), ms);
      timer = mine;
    };

    const sign = (refused?: string) => {
      called = false;
      if (calls) within(LIMIT_MS);
      // Raced too: the token call of a refresh is never stopped. It goes on, and the next request
      // finds the new token.
      return Promise.race([
        getBearer({ env, home, signal, fetch: send, refused }),
        new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      ]);
    };
    const post = async ({ url, bearer }: { url: string; bearer: string }) => {
      if (writes) own ??= await signed(message);
      const sent = tool === 'search' ? await maskedCall(message) : (own?.sent ?? message);
      called = calls;
      if (calls) within(CALL_LIMIT_MS);
      const to = `${url}/mcp`;
      const headers = {
        ...(method === 'initialize' ? {} : kept),
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      if (begins) {
        const at = performance.now();
        // The hello of this session may have had that time a moment ago: its lists do not wait it again.
        const left = Math.max(0, NOTED_LIMIT_MS - (at - (oldest?.at ?? at)));
        const ends: Out['ends'] = [
          ...(hurries ? [quitWhenNoted(options, to, left, answerEarly)] : []),
          // One that was sent after this request speaks for it too.
          ...(more ? [askBeside(to, headers, () => !early && Math.max(heardAt, pingAt) < at)] : []),
        ];
        out = { url, at, ends };
        oldest ??= out;
      }
      const response = await send(to, {
        method: 'POST',
        headers,
        body: JSON.stringify(sent),
        signal,
      });
      heardAt = performance.now();
      if (out) noteAnswer(options, to, heardAt - out.at);
      back();
      return response;
    };
    /** The server does not have it any more: it answered, or nobody waits for that. */
    const back = () => {
      for (const end of out?.ends ?? []) end();
      if (oldest === out) oldest = undefined;
      out = undefined;
    };

    const say = (answer: Json) => {
      options.stdout(`${JSON.stringify({ jsonrpc: '2.0', id, ...answer })}\n`);
    };
    const sayError = (message: string) => say({ error: { code: -32603, message } });
    /** What the copy holds, as this client gets it. Null for a request that has no copy. */
    const savedAnswer = (): Json | null => {
      const codex = client === 'codex' && wereOn(client, options);
      return copy && (codex ? forCodex(copy.result) : copy.result);
    };
    /** Answers with it while One Brain is down. */
    const sayCopy = (saved: Json) => {
      // Before the client has the list, as when the server answers it (deliver).
      const listed = hasMessage(saved.tools);
      try {
        if (listed) isOn();
      } catch {} // the list goes out whatever the folder did
      const shown = listed && starting ? withoutTake(saved.tools as unknown[]) : null;
      say({ result: shown ? { ...saved, tools: shown } : saved });
    };
    /** The same when the server is noted to give starts no answer, and gave this request none so far. */
    const answerEarly = () => {
      if (answered) return;
      answered = true;
      early = true;
      warn('timeout');
      const saved = savedAnswer();
      if (saved) sayCopy(saved);
      else sayError(UNREACHABLE);
      // Nobody waits for the server's own answer, so it holds no process that is asked to end.
      const end = () => control.abort();
      if (over.signal.aborted) end();
      else over.signal.addEventListener('abort', end, { once: true });
    };

    /** The list the client got from the copy is not the server's any more: it asks for it once more. */
    const listAgain = () => {
      const changed = { jsonrpc: '2.0', method: `notifications/${method}_changed` };
      options.stdout(`${JSON.stringify(changed)}\n`);
    };

    const keepCopy = (result: Json) => {
      try {
        if (method === 'initialize') writeCopy(home, { initialize: result });
        if (!list || !Array.isArray(result[list])) return;
        // One that comes late is left to the line, which was opened by then and hears it too.
        if (list === 'tools' && !early && !hasMessage(result.tools)) {
          askNoMore();
          forgetMail(options, client === 'claude-code' ? folder : null);
        }
        writeCopy(home, { [list]: result[list] });
      } catch (error) {
        warn(`copy_not_saved (${(error as { code?: string }).code ?? 'error'})`);
      }
    };

    const deliver = (text: string) => {
      if (text.trim() === '') return;
      let answer: unknown;
      try {
        answer = JSON.parse(text);
      } catch {
        throw new BadAnswer('bad_answer');
      }
      if (!isJson(answer)) return;
      const isOwn = answer.id === id && answer.method === undefined && isJson(answer.result);
      const got = isOwn ? (answer.result as Json) : {};
      if (early) {
        // The client has its answer. This one is newer, for the next start that needs the copy.
        if (isOwn) keepCopy(got);
        const [newer, given] = list ? [got[list], copy?.result[list]] : [];
        if (Array.isArray(newer) && JSON.stringify(newer) !== JSON.stringify(given)) listAgain();
        return;
      }
      // Noted before the agent hears of it: a headless run may end right after.
      const questions = writes ? askedIn(got) : [];
      for (const asked of questions) own?.sender?.line.asked(...asked, own.from);
      const words = [
        ...(own && own.masked > 0 && got.isError !== true ? [maskedLine(own.masked)] : []),
        ...(questions.length > 0 && own?.sender?.waits === false ? [NO_WAIT] : []),
      ];
      if (calls && Array.isArray(got.content)) {
        const lacks = stillMissing();
        if (lacks !== null) words.push(lacks);
      }
      let said = isOwn && words.length > 0 ? withWords(answer, words) : null;
      if (isJson(got.capabilities) && client === 'codex' && wereOn(client, options)) {
        said = JSON.stringify({ ...answer, result: forCodex(got) });
      }
      // Before the client has the list: a headless run gives its prompt as soon as it has, and the
      // hook of that prompt finds the folder made, or tells its agent nothing (DEV-35730).
      const lists = isOwn && method === 'tools/list' && Array.isArray(got.tools);
      if (lists && hasMessage(got.tools)) {
        try {
          isOn();
        } catch {} // the list goes out whatever the folder did
        // The line is open, so a hook shows each message: there is nothing to take.
        if (starting) {
          const tools = withoutTake(got.tools as unknown[]);
          said = JSON.stringify({ ...answer, result: { ...got, tools } });
        }
      }
      // A line end in JSON is only ever between its values, so this changes no value.
      options.stdout(`${said ?? text.replace(/[\r\n]+/g, ' ').trim()}\n`);
      if (!asks || answer.id !== id || answer.method !== undefined) return;
      answered = true;
      const { result } = answer;
      if (!isJson(result)) return;
      if (method === 'initialize' && typeof result.protocolVersion === 'string')
        kept['mcp-protocol-version'] = result.protocolVersion;
      keepCopy(result);
    };

    // With the setting the resources and the first question are requests like any other, as they were.
    const more = !waitsAlways(options);
    const copy = asks && (more || method !== 'resources/list') ? fromCopy(message, home) : null;
    /** Whether a client asks it as it starts, and whether it needs no answer of the server's for that. */
    const begins = copy !== null || (more && asks && method === DISCOVER);
    const hurries = begins && copy?.saved !== false;
    within(hurries ? COPY_LIMIT_MS : LIMIT_MS);
    try {
      const first = await sign();
      let response = await post(first);
      // The server can refuse a saved login this machine's clock calls valid: renewed once, as
      // getClient does, before the person is told to connect again.
      if (response.status === 401 && first.bearer !== hopeless) {
        await response.body?.cancel();
        const second = await sign(first.bearer);
        if (second.bearer !== first.bearer) {
          response = await post(second);
          if (response.status === 401) hopeless = second.bearer;
        }
      }
      for (const name of ['mcp-session-id', 'mcp-protocol-version']) {
        const value = response.headers.get(name);
        if (value) kept[name] = value;
      }
      if (!response.ok || response.status === 202) {
        await response.body?.cancel();
        if (!response.ok) throw new Refused(response.status);
      } else {
        const streams = /^text\/event-stream\b/i.test(response.headers.get('content-type') ?? '');
        for await (const text of messagesOf(response, streams, signal)) {
          if (calls) within(CALL_LIMIT_MS); // a stream may take its time, as long as it says something
          deliver(text);
        }
      }
      if (asks && !answered) throw new BadAnswer('no_answer');
    } catch (error) {
      if (error instanceof NotSent) {
        const result = refusedCall(error.message);
        if (asks) options.stdout(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
        return;
      }
      const { code, say: words, down, gone } = explain(error, signal.aborted, called);
      if (!(early && signal.aborted)) warn(code); // said when the copy answered
      if (gone) await notConnected();
      if (gone && early && list) listAgain();
      if (!asks || answered) return;
      const saved = savedAnswer();
      if (down && saved) return sayCopy(saved);
      // Not connected: the client gets a server with no tools, so its agent reads nothing of it,
      // and has nothing to call. The hello is the copy's, as when One Brain is down.
      // Codex keeps a list of tools for half an hour: never this empty one, with hooks or without.
      const hello = (one: Json) => (client === 'codex' ? forCodex(bare(one)) : bare(one));
      const quiet = gone && saved && (list ? { [list]: [] } : hello(saved));
      if (quiet) say({ result: quiet });
      else sayError(words);
    } finally {
      back();
      clearTimeout(timer);
    }
  };

  const take = (line: string): void => {
    if (line.trim() === '') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {}
    // A batch is sent as its messages, so each request is answered on a line of its own.
    for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
      if (!isJson(message)) {
        warn('parse_error');
        continue;
      }
      // Asked for each call: the folder may be marked while the session runs.
      const marked = asMarked(message, options.cwd ?? null, home);
      if (typeof marked === 'string') {
        const { id } = message;
        const result = refusedCall(marked);
        if (id !== undefined && id !== null) {
          options.stdout(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
        }
        continue;
      }
      const control = new AbortController();
      const done = pass(marked, control).finally(() => running.delete(control));
      running.set(control, done);
      if (client) continue;
      client = otherClient(message);
      if (client || message.method !== 'initialize' || !env.CLAUDE_CODE_SESSION_ID) continue;
      client = 'claude-code';
      // A headless run is given its prompt before the server can say what the session is called, and
      // the prompt hook notes it there.
      if (wereOn(client, options)) makeFolder();
    }
  };

  try {
    for await (const line of linesOf(options.input)) take(line);
  } catch (error) {
    // As good as closed.
    if (!options.signal?.aborted) {
      warn(`stdin_failed (${(error as { code?: string }).code ?? 'error'})`);
    }
  }
  over.abort();
  unask();
  const giveUp = () => {
    for (const control of running.keys()) control.abort();
  };
  if (options.signal?.aborted) giveUp();
  const closing = setTimeout(giveUp, CLOSE_MS);
  await Promise.all([...running.values(), starting?.then(() => mail?.done)]);
  clearTimeout(closing);
}

export default {
  name: 'mcp',
  describe: [
    'Give an AI client the One Brain tools: an MCP server on stdin and stdout',
    '',
    'Usage: onebrain mcp',
    '',
    "It passes each message to the server's /mcp with this machine's sign-in, so the client needs no",
    'key and no sign-in of its own. It works in the workspace of the key, or in your current one',
    '(onebrain workspace use); --workspace does not change it. It ends when stdin closes.',
  ].join('\n'),
  run: async (_args, io) => {
    // Claude Code ends a server with SIGINT, leaves stdin open, and kills it half a second later.
    const asked = new AbortController();
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      process.once(name, () => asked.abort());
    }
    await bridge({
      input: addAbortSignal(asked.signal, process.stdin),
      stdout: io.stdout,
      stderr: io.stderr,
      env: io.env,
      home: io.home,
      cwd: io.cwd,
      signal: asked.signal,
    });
    return 0;
  },
} satisfies Command;
