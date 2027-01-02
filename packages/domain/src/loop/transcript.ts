import { isObject } from '../models/parse.ts';
import {
  ESCAPED_CONTEXT,
  eachHookContext,
  HOOK_ADDS,
  HOOKED_TAG,
  messagesReadHere,
  OWN_RECALL_MARKER,
} from './own-recall.ts';
import type { Thresholds } from './thresholds.ts';

/**
 * The reader of a Claude Code, Codex, Gemini CLI or Grok transcript. A captured session is the
 * client's transcript file as it is, of which only a few percent is what the person and the
 * assistant wrote. readTranscript turns it into its conversation, one plain message per block:
 * - `user: <text>`: what the person typed;
 * - `user: [not typed by the person] <text>` (NOT_TYPED): what a program or an agent wrote in the
 *   person's place (a headless run's prompt, a subagent's brief, another agent's message). Read like
 *   the person's, but its memory does not start as a line the person typed (F8);
 * - `assistant: <text>`, and `assistant: [tool <name>] <its input as JSON>` for a tool call;
 * - `tool: <text>`: a tool's output.
 * A call of at most COMMAND_LINES lines keeps its first toolCommandKeep characters; any other long
 * call keeps both ends (cutMiddle), as tool output does in windowsOfMessages. A later line of a
 * message that would start another (MESSAGE_START) gets one space in front, as the SDK's
 * toTranscript writes it, so a tool's output stays that tool's when the window is cut into messages
 * again.
 *
 * A message of One Brain that is read in the session that got it (messagesReadHere, own-recall.ts)
 * is one `user:` NOT_TYPED message, also out of a record that is otherwise left out: what a hook put
 * before the agent. Each client is read at the one place that has the message whole, so none is read
 * twice:
 * - Claude Code: a hook's `hook_additional_context`, the `isMeta` `Stop hook feedback:` record and
 *   the `task-notification` that woke an idle session (WOKEN), not the copies in other records;
 * - Codex: a `developer` message, and the `<hook_prompt>` its stop hook goes on with;
 * - Gemini CLI: a `<hook_context>` block, in a prompt and at the end of a tool's output;
 * - each of them: a prompt, where the client writes a stop hook's words as one.
 *
 * A session is a client's when one message is a JSON object that only that client writes:
 * - Claude Code (also a part of a long session): a `user` or `assistant` record with a `message`
 *   object, or a string `sessionId`, or a file-history type. Gemini CLI writes `sessionId` only
 *   where there is no `type`.
 * - Codex: a rollout record (CODEX_RECORDS) with a `payload` object.
 * - Gemini CLI: `sessionId` and `projectHash`, or `type` `gemini`.
 * - Grok: `type` `user`, `assistant` or `system` with a `content`, or `tool_result` with a
 *   `tool_call_id`. Asked last: Gemini CLI's `user` records look alike.
 * In such a session a message that is JSON with no string `type`, or starts like JSON and is none
 * (cut off), is left out; a `<system-reminder>` on lines of its own is taken out; and when no record
 * gives a message, nothing is read.
 *
 * What is kept is what a person or the assistant wrote, never what the client wrote for the model.
 *
 * Claude Code:
 * - `user` and `assistant` records: text, tool_use and tool_result blocks. Not thinking: what it
 *   concluded is in its text.
 * - An `assistant` record the client wrote itself (`isApiErrorMessage`, model `<synthetic>`) is left
 *   out. A `SubagentHandback` call's `message` is the assistant's text, whole. An `Agent` (`Task`)
 *   call is read without its `prompt`, and the brief after it as the assistant's text, up to
 *   BRIEF_MAX: a person's standing rules are written out there.
 * - `origin.kind` says who sent a `user` record: `human` or none is the person, `coordinator` and
 *   `peer` are NOT_TYPED, also when `isMeta`, `task-notification` is `tool:`, any other is left out.
 *   An `isMeta` record with no origin and a compaction summary are left out. What would be the
 *   person's is NOT_TYPED in a session no person types into (personTypesIn).
 * - A command's printed output and the echo of a slash command are `tool:`, recognized only at the
 *   start of the text, so a tag quoted in a sentence stays the person's. The interrupt notice is
 *   left out.
 * - An `attachment` of type `queued_command` is a message sent while the assistant worked, which is
 *   in no `user` record. Every other record is left out, also a type nobody has seen yet.
 *
 * Codex:
 * - `event_msg` `user_message` is what the person typed, NOT_TYPED when a session_meta says no
 *   person types into the session (codexTyped). Every part of a session stored in parts starts with
 *   its session_meta (packages/sdk/src/upload.ts, partHead); a part with none is read as typed.
 * - `response_item`: an assistant `message`; `agent_message` (NOT_TYPED); the three call types
 *   (`spawn_agent`'s brief as an `Agent` call's); their outputs as `tool:`. A `message` of another
 *   role is the copy of a user_message event or the client's own context, so only a message of One
 *   Brain is read in it.
 * - Everything else is left out: session_meta, turn_context, compacted, reasoning, token counts and
 *   repeated events.
 *
 * Gemini CLI writes JSON lines (a message again under its id each time it changes; `$rewindTo`
 * drops the message it names and all later ones) or, up to 0.38, one document with `messages`. It is
 * read as the client reads it back: each message as it last was, where it first stood.
 * - `user`: its `displayContent`, else its `content`. A `<hook_context>` block and One Brain's
 *   marker are taken out.
 * - `gemini`: its content, then each of its `toolCalls` and the call's result as `tool:`. Thoughts
 *   are left out.
 * - Left out: what the client writes for the model as a `user` message with no `displayContent`
 *   (isContextForModel), the summary and acknowledgement of a compression (isCompression), from
 *   0.64 on the copies of kept turns after one (a person who repeats an earlier prompt after a
 *   compression loses only the repeat), and every other line.
 *
 * Grok:
 * - `user` with no `synthetic_reason`: the text between `<user_query>` tags, else the text. One that
 *   starts with `<user_info>` is the client's context.
 * - `assistant`: its content and `tool_calls` (`spawn_subagent`'s brief as an `Agent` call's).
 *   `tool_result` as `tool:`. Everything else is left out.
 *
 * A Gemini CLI or Grok `user` message is read as typed: neither file says how the session was run.
 * Grok's hook names updates.jsonl, which no reader here knows, so what it sends is read as it is.
 *
 * Everything else is returned as it is, byte for byte, with the marker leaveOutOwnRecall put (it
 * runs first, tying answers to calls by the records' ids). But a plain line that says it is the
 * person's (`user:`, `human:`) is read as NOT_TYPED: no record shows a person typed it (S-tier F3).
 * Pure.
 */

type Json = Record<string, unknown>;
/** How tool calls and tool output are cut. With no toolCommandKeep, a short call is cut like any other. */
type Cut = Pick<Thresholds, 'toolOutputMax' | 'toolOutputKeep'> &
  Partial<Pick<Thresholds, 'toolCommandKeep' | 'toolOutputEnd' | 'toolCallMax'>>;
/** `prompt`: a message to the assistant that no person typed, written `user:` NOT_TYPED. */
type Role = 'user' | 'prompt' | 'assistant' | 'tool';

/**
 * What the reader writes after `user: ` for a message no person typed: a headless run's prompt, a
 * subagent's brief, a message from another agent, a plain transcript's `user:` line.
 * typedByPerson (candidate-tier.ts) reads it.
 */
export const NOT_TYPED = '[not typed by the person]';
/** The origin kinds of a message another agent sent: the agent that coordinates this one, another session. */
const AGENT_SENDERS: readonly unknown[] = ['coordinator', 'peer'];
/**
 * The `entrypoint` of a Claude Code session a person types into on their own machine: its terminal,
 * VS Code extension and desktop app. Every other value (`claude -p`, the SDK, cloud, SSH, Slack, one
 * not known here) is read as no person's, the side on which a memory only waits a day longer.
 */
const TYPED_ENTRYPOINTS: readonly unknown[] = [
  'cli',
  'claude-vscode',
  'claude-desktop',
  'claude-desktop-3p',
];
/**
 * The `source` of a Codex session a person types into: its terminal UI, and its IDE extension and
 * app, which is also what a rollout with no source is. `codex exec`, subagents and Codex as an MCP
 * server write others.
 */
const CODEX_TYPED_SOURCES: readonly unknown[] = ['cli', 'vscode'];
const CODEX_EXEC = 'codex_exec';
/** What a command the person ran in the client printed, which the client records as the person's message. */
const COMMAND_OUTPUT = /^<(?:local-command|bash)-std(?:out|err)>/;
/** The client's echo of a slash command the person ran: its markup, which starts the record's text. */
const COMMAND_ECHO = /^<command-(?:name|message)>/;
const COMMAND_NAME = /<command-name>([\s\S]*?)<\/command-name>/;
const COMMAND_MESSAGE = /<command-message>([\s\S]*?)<\/command-message>/;
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;
/** The note the client puts before a command's echo, for the model. */
const COMMAND_CAVEAT = /^<local-command-caveat>/;
/** The whole text of the notice the client records as a `user` text block when the person interrupts the assistant. */
const INTERRUPTED: readonly unknown[] = [
  '[Request interrupted by user]',
  '[Request interrupted by user for tool use]',
];
/** How Claude Code starts what a stop hook said: as a message of its own, and in what woke the session. */
const STOP_FEEDBACK = /^Stop hook feedback:/;
const WOKEN = /<system-reminder>\s*Stop hook blocking error from command/;
/** How Codex starts what its stop hook goes on with. */
const HOOK_PROMPT = /^<hook_prompt[ >]/;
const EMPTY_CONTEXT = /^<hook_context>\s*<\/hook_context>$/;
/** The tool a subagent calls to deliver its final report, in `message`. */
const HANDBACK = 'SubagentHandback';
/**
 * One Brain's tool that sends a message to another agent, as each client names it. Its `text` is
 * read as a brief is: the receiver's copy is left out.
 */
const MESSAGE_TOOLS = ['mcp__onebrain__message', 'onebrain__message'];
/** Claude Code's tools with a text for another agent, each with the input field that holds it. */
const BRIEF_IN = new Map<string, string>([
  ['Agent', 'prompt'],
  ['Task', 'prompt'],
  ...MESSAGE_TOOLS.map((name): [string, string] => [name, 'text']),
]);
/** The longest brief read whole. A longer one keeps its first and last BRIEF_MAX / 2 characters. */
export const BRIEF_MAX = 20_000;
const BRIEF_CUT: Cut = { toolOutputMax: BRIEF_MAX, toolOutputKeep: BRIEF_MAX / 2 };
/** Claude Code's records that carry no `sessionId`. */
const NO_SESSION_ID: readonly unknown[] = ['file-history-snapshot', 'file-history-delta'];
/** The records of a Codex rollout file, each with a `payload` object. */
const CODEX_RECORDS: readonly unknown[] = [
  'session_meta',
  'response_item',
  'event_msg',
  'turn_context',
  'compacted',
];
/** The types of a text part in a Codex message or tool output; a string content is one `text` part. */
const CODEX_TEXT: readonly unknown[] = ['text', 'input_text', 'output_text'];
/** The summary Gemini CLI writes as a `user` message when it compresses the chat: the model's raw output, the tag anywhere in it. */
const GEMINI_SUMMARY = /<state_snapshot>[\s\S]*<\/state_snapshot>/;
/** What Gemini CLI writes as the model's message right after that summary. */
const GEMINI_SUMMARY_ACK = 'Got it. Thanks for the additional context!';
/** The context Gemini CLI starts a session with, its whole text. */
const GEMINI_SESSION_CONTEXT =
  /^<session_context>\nThis is the Gemini CLI\. We are setting up the context for our chat\.\n[\s\S]*<\/session_context>$/;
/**
 * The keys, in their order, of the state snapshot Gemini CLI's context management writes as JSON.
 */
const GEMINI_STATE_KEYS = 'active_tasks,discovered_facts,constraints_and_preferences,recent_arc';
/** Grok's records that carry a `content`. */
const GROK_RECORDS: readonly unknown[] = ['user', 'assistant', 'system'];
/** Grok's context for the model (the person, the folder, the rules), which it records as a `user` message. */
const GROK_CONTEXT = /^<user_info>/;
/** What the person wrote in Grok, between the tags Grok puts around it. */
const GROK_QUERY = /^<user_query>([\s\S]*)<\/user_query>/;
/** The same of Codex and Grok, whose first two start a subagent, and of Gemini CLI. */
const SPAWN_BRIEF = new Map<string, string>([
  ['spawn_agent', 'message'],
  ['spawn_subagent', 'prompt'],
  ...MESSAGE_TOOLS.map((name): [string, string] => [name, 'text']),
]);
/** A reminder the client adds for the model, on lines of its own. */
const REMINDER = /^[ \t]*<system-reminder>[\s\S]*?<\/system-reminder>[ \t]*$\n?/gm;
/**
 * What cutMiddle writes on a line of its own where it cut: `[tool call cut: N characters]` or
 * `[tool output cut: N characters]`. screenItems finds a quote across a cut by it.
 */
export const CUT_MARKER = /\[tool (?:call|output) cut: \d+ characters\]/;
/**
 * A line that starts a message of a plain transcript: `{` or a role and a colon, at the very start
 * of the line. sessionMessages (windows.ts) starts a message at each one. The SDK's toTranscript
 * puts a space before such a line by its own copy in packages/sdk/src/transcript.ts, as the
 * published SDK cannot import this package: the two change together.
 */
export const MESSAGE_START = /^(?:\{|(?:user|assistant|system|tool|human)\s*:)/i;
/** What a message that starts like a JSON record parses to when it is no JSON. */
const BROKEN = Symbol('broken');

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * A client's session as its conversation; any other session's messages as they are, but for one that
 * says it is the person's (PLAIN_PERSON).
 */
export function readTranscript(messages: string[], t: Cut): string[] {
  const parsed = messages.map(parse);
  const plain = readSession(parsed, t);
  if (plain === null) return messages.map(notTyped);
  if (!plain.some((out) => out !== null && out.length > 0)) return [];
  // Only a message that is no JSON object (it does not start with `{`) is returned as it is.
  return messages.flatMap(
    (message, index) =>
      plain[index]?.map(oneMessage) ?? (parsed[index] === null ? [notTyped(message)] : []),
  );
}

/**
 * No record shows that a person typed a plain `user:` line: the SDK writes every turn it captures
 * so, a support bot's customer's too, and an agent key may post any text (S-tier F3).
 */
const PLAIN_PERSON = /^(?:user|human)\s*:[ \t]?/i;

/** A plain message as it is, or one that says it is the person's as `user:` NOT_TYPED. */
function notTyped(message: string): string {
  if (!PLAIN_PERSON.test(message) || message.startsWith(`user: ${NOT_TYPED}`)) return message;
  return message.replace(PLAIN_PERSON, `user: ${NOT_TYPED} `);
}

/**
 * A message over toolOutputMax characters (a tool call: over toolCallMax, where there is one): its
 * first and last toolOutputKeep characters, with a line between saying how many of `what` went.
 * Tool output keeps a shorter end where toolOutputEnd says so, never a longer one than its start.
 * A surrogate pair at a cut goes whole. The kept end gets one space in front when it would start a
 * message (MESSAGE_START).
 */
export function cutMiddle(message: string, what: 'tool output' | 'tool call', t: Cut): string {
  const max = what === 'tool call' ? (t.toolCallMax ?? t.toolOutputMax) : t.toolOutputMax;
  if (message.length <= max) return message;
  const last =
    what === 'tool output'
      ? Math.min(t.toolOutputEnd ?? t.toolOutputKeep, t.toolOutputKeep)
      : t.toolOutputKeep;
  let end = t.toolOutputKeep;
  let start = message.length - last;
  if (isHighSurrogate(message.charCodeAt(end - 1))) end -= 1;
  if (isLowSurrogate(message.charCodeAt(start))) start += 1;
  if (start <= end) return message;
  const rest = message.slice(start);
  return `${message.slice(0, end)}\n[${what} cut: ${start - end} characters]\n${MESSAGE_START.test(rest) ? ' ' : ''}${rest}`;
}

/** A message the reader wrote, with one space before each later line that would start another (MESSAGE_START). */
const oneMessage = (message: string) =>
  message
    .split('\n')
    .map((line, index) => (index > 0 && MESSAGE_START.test(line) ? ` ${line}` : line))
    .join('\n');

/** A message that starts with `{`, parsed, or BROKEN when it is no JSON; null for any other message. */
function parse(message: string): unknown {
  if (!message.startsWith('{')) return null;
  try {
    return JSON.parse(message);
  } catch {
    return BROKEN;
  }
}

/** Whether a record (a JSON object with a string `type`) is Claude Code's: see the comment at the top. */
function isClaudeCode(record: Json | null): boolean {
  if (record === null) return false;
  if ((record.type === 'user' || record.type === 'assistant') && isObject(record.message)) {
    return true;
  }
  return typeof record.sessionId === 'string' || NO_SESSION_ID.includes(record.type);
}

/** Whether a record is of a Codex rollout file: see the comment at the top. */
const isCodex = (record: Json | null) =>
  record !== null && CODEX_RECORDS.includes(record.type) && isObject(record.payload);

/** Whether a record is of Grok's chat_history.jsonl: see the comment at the top. */
function isGrok(record: Json | null): boolean {
  if (record === null) return false;
  if (record.type === 'tool_result') return typeof record.tool_call_id === 'string';
  return (
    GROK_RECORDS.includes(record.type) &&
    (typeof record.content === 'string' || Array.isArray(record.content))
  );
}

/** Whether a parsed message is of a Gemini CLI session: see the comment at the top. */
const isGemini = (value: unknown) =>
  isObject(value) &&
  ((typeof value.sessionId === 'string' && typeof value.projectHash === 'string') ||
    value.type === 'gemini');

/**
 * What each message of a session gives, read as the client that wrote one of its records writes
 * them (Gemini CLI's before Grok's, whose `user` records look alike): null for a message that is
 * none of its records. Null when none of the four clients wrote the session.
 */
function readSession(parsed: unknown[], t: Cut): (string[] | null)[] | null {
  const records = parsed.map((value) =>
    isObject(value) && typeof value.type === 'string' ? value : null,
  );
  const each = (read: (record: Json, t: Cut) => string[]) =>
    records.map((record) => (record ? read(record, t) : null));
  if (records.some(isClaudeCode)) return each(readClaudeCode);
  if (records.some(isCodex)) {
    const typed = records.every((record) => record?.type !== 'session_meta' || codexTyped(record));
    return each((record) => readCodex(record, t, typed));
  }
  if (parsed.some(isGemini)) return readGemini(parsed, t);
  return records.some(isGrok) ? each(readGrok) : null;
}

/**
 * A call of at most this many lines is a command, a path or a query, and its start says what was
 * run. A longer one is a text the assistant wrote and is read like tool output, from both ends.
 */
const COMMAND_LINES = 3;
/** A command this little over toolCommandKeep stays whole: the line that marks the cut is as long. */
const COMMAND_SLACK = 40;
/** A line break in a call's input: a real one, or `\n` as JSON writes one (after an even run of backslashes). */
const LINE_BREAK = /\n|(?<!\\)(?:\\\\)*\\n/g;

/** Whether a call's message is at most COMMAND_LINES lines. Reads no further than the first line too many. */
function isCommand(message: string): boolean {
  let lines = 1;
  for (const _ of message.trimEnd().matchAll(LINE_BREAK)) {
    lines += 1;
    if (lines > COMMAND_LINES) return false;
  }
  return true;
}

/**
 * A tool call's message as it is read: a command (isCommand) over toolCommandKeep characters keeps
 * its start, with the line that says how much went after it; any other call is cut in its middle
 * over toolOutputMax (cutMiddle).
 */
function cutCall(message: string, t: Cut): string {
  const keep = t.toolCommandKeep;
  if (keep === undefined || message.length <= keep + COMMAND_SLACK || !isCommand(message)) {
    return cutMiddle(message, 'tool call', t);
  }
  const end = isHighSurrogate(message.charCodeAt(keep - 1)) ? keep - 1 : keep;
  return `${message.slice(0, end)}\n[tool call cut: ${message.length - end} characters]\n`;
}

/** A tool call as one plain message, cut as cutCall cuts one. */
const toolCall = (name: string, input: unknown, t: Cut) =>
  cutCall(`assistant: [tool ${name}] ${JSON.stringify(input ?? null)}\n`, t);

/** The call that starts a subagent: the call without its brief, then the brief as the assistant's text. */
const briefed = (name: string, rest: Json, brief: string, t: Cut) => [
  toolCall(name, rest, t),
  ...said('assistant', cutMiddle(brief.trim(), 'tool call', BRIEF_CUT)),
];

/**
 * A tool call of Codex or Grok, which keep a call's input as text, written as it is. The call that
 * starts a subagent or sends a message (SPAWN_BRIEF) is read without its brief, and the brief after
 * it. `server`: Codex names an MCP tool's server beside its name (`namespace`).
 */
function textCall(tool: unknown, input: unknown, t: Cut, server?: unknown): string[] {
  const name = typeof tool === 'string' ? tool : '';
  const text = typeof input === 'string' ? input.trim() : JSON.stringify(input ?? null);
  const briefIn = SPAWN_BRIEF.get(typeof server === 'string' ? `${server}__${name}` : name);
  const parsed = briefIn === undefined ? null : parse(text);
  if (briefIn !== undefined && isObject(parsed)) {
    const { [briefIn]: brief, ...rest } = parsed;
    if (typeof brief === 'string') return briefed(name, rest, brief, t);
  }
  return [cutCall(`assistant: [tool ${name}] ${text}\n`, t)];
}

/** Whether a Codex session_meta is of a session a person types into: see the comment at the top. */
function codexTyped(record: Json): boolean {
  const meta: Json = isObject(record.payload) ? record.payload : {};
  return (
    meta.originator !== CODEX_EXEC &&
    (meta.source === undefined || CODEX_TYPED_SOURCES.includes(meta.source))
  );
}

/**
 * The plain messages of one record of a Codex rollout file: see the comment at the top. `typed`:
 * no session_meta of the session says it is one no person types into (codexTyped).
 */
function readCodex(record: Json, t: Cut, typed: boolean): string[] {
  const payload: Json = isObject(record.payload) ? record.payload : {};
  if (record.type === 'event_msg') {
    return payload.type === 'user_message' ? sent(typed ? 'user' : 'prompt', payload.message) : [];
  }
  if (record.type !== 'response_item') return [];
  switch (payload.type) {
    case 'message': {
      const text = textOf(payload.content, CODEX_TEXT);
      if (payload.role === 'assistant') return said('assistant', text);
      const stop = HOOK_PROMPT.test(text);
      return stop || payload.role === 'developer' ? received(text, stop) : [];
    }
    case 'agent_message':
      return said('prompt', textOf(payload.content, CODEX_TEXT));
    case 'function_call':
      return textCall(payload.name, payload.arguments, t, payload.namespace);
    case 'custom_tool_call':
      return textCall(payload.name, payload.input, t);
    case 'local_shell_call':
      return textCall('local_shell', payload.action, t);
    case 'function_call_output':
    case 'custom_tool_call_output':
      return said('tool', textOf(payload.output, CODEX_TEXT));
    default:
      return [];
  }
}

/**
 * The plain messages of a Gemini CLI session, each message read at the line where it first stood:
 * see the comment at the top.
 */
function readGemini(parsed: unknown[], t: Cut): (string[] | null)[] {
  // Each message by its id (by itself when it has none), in order: its first line, its last record.
  const kept = new Map<unknown, { at: number; record: Json }>();
  parsed.forEach((value, at) => {
    if (!isObject(value)) return;
    if (typeof value.$rewindTo === 'string') {
      const keys = [...kept.keys()];
      const from = keys.indexOf(value.$rewindTo);
      for (const key of from === -1 ? keys : keys.slice(from)) kept.delete(key);
      return;
    }
    for (const record of Array.isArray(value.messages)
      ? value.messages.filter(isObject)
      : [value]) {
      const key = typeof record.id === 'string' ? record.id : record;
      kept.set(key, { at: kept.get(key)?.at ?? at, record });
    }
  });
  const plain: (string[] | null)[] = parsed.map(() => null);
  const messages = [...kept.values()];
  // What the messages say, by type and the text of their content: all so far, and those before
  // the last compression, which a copy of a turn it kept repeats.
  const seen = new Set<string>();
  let seenBeforeCompression = new Set<string>();
  messages.forEach(({ at, record }, index) => {
    const [before, after] = [messages[index - 1]?.record, messages[index + 1]?.record];
    if (isCompression(record, after)) seenBeforeCompression = new Set(seen);
    if (isCompression(record, after) || isCompression(before, record)) return;
    const says = JSON.stringify([record.type, geminiText(record.content).trim()]);
    seen.add(says);
    if (isContextForModel(record) || (isCopy(record) && seenBeforeCompression.has(says))) return;
    plain[at] = [...(plain[at] ?? []), ...readGeminiMessage(record, t)];
  });
  return plain;
}

/**
 * Whether a Gemini CLI message is what the client wrote for the model as a `user` message, by the
 * one shape it writes it in: no `displayContent`, one text part that is its session context
 * (GEMINI_SESSION_CONTEXT) or the JSON of its state snapshot (GEMINI_STATE_KEYS, each an array).
 */
function isContextForModel(record: Json): boolean {
  const parts = record.content;
  if (record.type !== 'user' || record.displayContent !== undefined) return false;
  if (!Array.isArray(parts) || parts.length !== 1 || !isObject(parts[0])) return false;
  const text = parts[0].text;
  if (typeof text !== 'string') return false;
  const state = parse(text);
  return (
    GEMINI_SESSION_CONTEXT.test(text) ||
    (isObject(state) &&
      Object.keys(state).join() === GEMINI_STATE_KEYS &&
      Object.values(state).every(Array.isArray))
  );
}

/**
 * Whether a Gemini CLI message has only what the client writes for a turn it records again (its
 * id, time, type and content): no `displayContent` and no `toolCalls`.
 */
const isCopy = (record: Json) =>
  record.displayContent === undefined && record.toolCalls === undefined;

/**
 * Whether two messages are the pair Gemini CLI writes when it compresses the chat: the summary as a
 * `user` message with no `displayContent`, then the fixed acknowledgement as the model's. A typed
 * prompt has no `displayContent` either when it equals its content, but is never answered with it.
 */
function isCompression(summary: Json | undefined, ack: Json | undefined): boolean {
  return (
    summary?.type === 'user' &&
    summary.displayContent === undefined &&
    GEMINI_SUMMARY.test(geminiText(summary.content)) &&
    ack?.type === 'gemini' &&
    geminiText(ack.content).trim() === GEMINI_SUMMARY_ACK
  );
}

/** The plain messages of one message of a Gemini CLI session: see the comment at the top. */
function readGeminiMessage(record: Json, t: Cut): string[] {
  if (record.type === 'user') {
    const text = geminiText(record.displayContent ?? record.content);
    return [
      ...sent('user', eachHookContext(text, () => '').replaceAll(OWN_RECALL_MARKER, '')),
      // What a hook added is in the content alone, not in what the person typed.
      ...hooked(geminiText(record.content)).messages,
    ];
  }
  if (record.type !== 'gemini') return [];
  const calls = Array.isArray(record.toolCalls) ? record.toolCalls.filter(isObject) : [];
  return [
    ...said('assistant', geminiText(record.content)),
    ...calls.flatMap((call) => {
      const { rest, messages } = hooked(geminiResult(call.result));
      return [...textCall(call.name, call.args, t), ...said('tool', rest), ...messages];
    }),
  ];
}

/** The messages read here that stand in the hook contexts of a Gemini CLI text, and the text without them. */
function hooked(text: string): { messages: string[]; rest: string } {
  const messages: string[] = [];
  if (!text.includes(HOOKED_TAG)) return { messages, rest: text };
  const rest = text.replace(ESCAPED_CONTEXT, (context) => {
    const got = messagesReadHere(context, true);
    messages.push(...got.messages.flatMap((message) => said('prompt', message)));
    return EMPTY_CONTEXT.test(got.rest) ? '' : got.rest;
  });
  return { messages, rest };
}

/** The text of a Gemini CLI content: a string, or the text of its parts, strings or `{ text }`, but thoughts. */
function geminiText(content: unknown): string {
  return (Array.isArray(content) ? content : [content])
    .map((part) => {
      if (typeof part === 'string') return part;
      return isObject(part) && part.thought !== true && typeof part.text === 'string'
        ? part.text
        : '';
    })
    .join('');
}

/** A tool's result as Gemini CLI keeps it: each function response's output or error (else the response as JSON), and its text. */
function geminiResult(result: unknown): string {
  return (Array.isArray(result) ? result : [result])
    .map((part) => {
      const fn: Json =
        isObject(part) && isObject(part.functionResponse) ? part.functionResponse : {};
      const response: Json = isObject(fn.response) ? fn.response : {};
      const out = response.output ?? response.error;
      if (typeof out === 'string') return out;
      return fn.response === undefined ? geminiText(part) : JSON.stringify(fn.response);
    })
    .join('\n');
}

/** The plain messages of one record of Grok's chat_history.jsonl: see the comment at the top. */
function readGrok(record: Json, t: Cut): string[] {
  if (record.type === 'tool_result') return said('tool', textOf(record.content));
  if (record.type === 'assistant') {
    const calls = Array.isArray(record.tool_calls) ? record.tool_calls.filter(isObject) : [];
    return [
      ...said('assistant', textOf(record.content)),
      ...calls.flatMap((call) => textCall(call.name, call.arguments, t)),
    ];
  }
  if (record.type !== 'user' || typeof record.synthetic_reason === 'string') return [];
  return blocksOf(record.content).flatMap((part) => {
    if (part.type !== 'text' || typeof part.text !== 'string') return [];
    const kept = part.text.replace(REMINDER, '').trim();
    return GROK_CONTEXT.test(kept) ? [] : sent('user', GROK_QUERY.exec(kept)?.[1] ?? kept);
  });
}

/**
 * The plain messages of one Claude Code record, in the order of its blocks: a text block as the
 * record's role, a tool_use block as a call, a tool_result block as `tool:`, any other block not
 * at all. None for a record that is not read.
 */
function readClaudeCode(record: Json, t: Cut): string[] {
  const attachment: Json = isObject(record.attachment) ? record.attachment : {};
  if (record.type === 'attachment' && attachment.type === 'queued_command') {
    const role = roleOf(record, attachment.origin, attachment.isMeta);
    return role === null ? [] : sent(role, textOf(attachment.prompt));
  }
  if (record.type === 'attachment' && attachment.type === HOOK_ADDS) {
    return [attachment.content].flat().flatMap((text) => received(text));
  }
  const message: Json = isObject(record.message) ? record.message : {};
  const role = roleOfRecord(record, message);
  if (role === null) {
    if (record.type !== 'user' || record.isCompactSummary === true) return [];
    const text = textOf(message.content);
    return STOP_FEEDBACK.test(text) ? received(text) : [];
  }
  return blocksOf(message.content).flatMap((block) => {
    if (block.type === 'text') {
      const notice = record.type === 'user' && INTERRUPTED.includes(block.text);
      return notice ? [] : sent(role, block.text);
    }
    if (block.type === 'tool_result') return said('tool', textOf(block.content));
    if (block.type !== 'tool_use') return [];
    const input: Json = isObject(block.input) ? block.input : {};
    if (block.name === HANDBACK && typeof input.message === 'string') {
      return said('assistant', input.message);
    }
    const name = typeof block.name === 'string' ? block.name : '';
    const { [BRIEF_IN.get(name) ?? '']: brief, ...rest } = input;
    if (BRIEF_IN.has(name) && typeof brief === 'string') return briefed(name, rest, brief, t);
    return [toolCall(name, block.input, t)];
  });
}

/** Who a `user` or `assistant` record's text is from, or null when it is not read. */
function roleOfRecord(record: Json, message: Json): Role | null {
  if (record.type === 'assistant') {
    return message.model === '<synthetic>' || record.isApiErrorMessage === true
      ? null
      : 'assistant';
  }
  if (record.type !== 'user' || record.isCompactSummary === true) return null;
  return roleOf(record, record.origin, record.isMeta);
}

/**
 * How a message to the assistant is read: by who sent it (`origin.kind`), else by whether the
 * client wrote it (`isMeta`). What would be the person's is `prompt` when the record is of a
 * session no person types into (personTypesIn).
 */
function roleOf(record: Json, origin: unknown, isMeta: unknown): Role | null {
  const kind = isObject(origin) ? origin.kind : undefined;
  if (kind === 'task-notification') return 'tool';
  if (AGENT_SENDERS.includes(kind)) return 'prompt';
  if (kind !== undefined && kind !== 'human') return null;
  if (kind === undefined && isMeta === true) return null;
  return personTypesIn(record) ? 'user' : 'prompt';
}

/**
 * Whether a person types into the session a Claude Code record is of: an interactive one (its
 * `entrypoint` is one of TYPED_ENTRYPOINTS, or none, as before the client wrote it), and not a
 * subagent's side conversation (`isSidechain`), whose `user` records its parent agent wrote.
 */
const personTypesIn = (record: Json) =>
  (record.entrypoint === undefined || TYPED_ENTRYPOINTS.includes(record.entrypoint)) &&
  record.isSidechain !== true;

/** A message's content as blocks: a string is one text block. */
function blocksOf(content: unknown): Json[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content.filter(isObject) : [];
}

/** The text of a tool's output or a message: a string, or the text of its text parts (of type `text`, or one of `types`), one per line. */
function textOf(content: unknown, types: readonly unknown[] = ['text']): string {
  return blocksOf(content)
    .flatMap((part) =>
      types.includes(part.type) && typeof part.text === 'string' ? [part.text] : [],
    )
    .join('\n');
}

/** The messages of One Brain in a text that are read here, each as one no person typed: see the comment at the top. */
const received = (text: unknown, escaped = false): string[] =>
  typeof text === 'string'
    ? messagesReadHere(text, escaped).messages.flatMap((message) => said('prompt', message))
    : [];

/**
 * What was sent to the assistant, and after it the messages of One Brain that stood in a prompt or
 * in what woke the session: a person typed neither. In any other text they stay where they are.
 */
function sent(role: Role, text: unknown): string[] {
  if (typeof text !== 'string' || !(role === 'user' || (role === 'tool' && WOKEN.test(text)))) {
    return said(role, text);
  }
  const { messages, rest } = messagesReadHere(text);
  return [...said(role, rest), ...messages.flatMap((message) => said('prompt', message))];
}

/** One plain message, or none when no text is left once the client's reminders are out of what it delivered. */
function said(role: Role, text: unknown): string[] {
  if (typeof text !== 'string') return [];
  const kept = (role === 'assistant' ? text : text.replace(REMINDER, '')).trim();
  if (kept === '') return [];
  const toAssistant = role === 'user' || role === 'prompt';
  if (toAssistant && COMMAND_CAVEAT.test(kept)) return [];
  if (toAssistant && COMMAND_ECHO.test(kept)) return commandRan(kept);
  if (toAssistant && COMMAND_OUTPUT.test(kept)) return [`tool: ${kept}\n`];
  return [`${role === 'prompt' ? `user: ${NOT_TYPED}` : `${role}:`} ${kept}\n`];
}

/** The client's echo of a command the person ran as one `tool:` line naming it and its arguments; none when it names no command. */
function commandRan(echo: string): string[] {
  const name = (COMMAND_NAME.exec(echo)?.[1] ?? COMMAND_MESSAGE.exec(echo)?.[1] ?? '').trim();
  if (name === '') return [];
  const args = (COMMAND_ARGS.exec(echo)?.[1] ?? '').trim();
  return [`tool: the person ran /${name.replace(/^\//, '')}${args === '' ? '' : ` ${args}`}\n`];
}
