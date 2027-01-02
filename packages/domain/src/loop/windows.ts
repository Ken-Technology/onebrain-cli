import { leaveOutOwnRecall } from './own-recall.ts';
import type { WindowCut } from './thresholds.ts';
import { cutMiddle, MESSAGE_START, readTranscript } from './transcript.ts';

/** A message that is tool output: a plain `tool:` message (readTranscript writes Claude Code's so). */
const PLAIN_TOOL_OUTPUT = /^tool\s*:/i;
/** A JSON line that is tool output, in a session readTranscript returns as it is: a record of a tool's result (OpenAI-style). */
const JSON_TOOL_OUTPUT = /"tool_result"|"function_call_output"|"role"\s*:\s*"tool"/i;
const HEADING = /^#{1,6}\s/;
/** Where a piece too long for one window may be cut, best first: after a paragraph, after a sentence. Last, anywhere. */
const BREAKS = [/(?<=\n[ \t]*\n\s*)(?=\S)/, /(?<=[.!?]\s+)(?=\S)/];

/** A window's size in characters: windowTokens tokens of Math.ceil(chars / 4). */
const windowChars = (t: WindowCut) => Math.max(1, t.windowTokens * 4);

/**
 * Cuts a source's text into the windows the model reads, each at most windowTokens tokens. A
 * session is cut between messages (sessionMessages, then leaveOutOwnRecall, then readTranscript,
 * then windowsOfMessages); an upload, and any other kind, at headings and paragraphs. A piece
 * longer than a window is cut after a paragraph, then after a sentence, then anywhere. Apart from
 * cut tool output and a Claude Code, Codex, Gemini CLI or Grok session, which the reader writes as
 * plain messages, the windows are the text itself: joined, they give it back. Pure: the same text
 * and thresholds give the same windows, which is how a row finds its window again by its ordinal.
 * Of the thresholds only WindowCut's are read, the ones an extraction row keeps for that.
 */
export function cutWindows(source: { kind: string; text: string }, t: WindowCut): string[] {
  if (source.kind === 'session') {
    return windowsOfMessages(readTranscript(leaveOutOwnRecall(sessionMessages(source.text)), t), t);
  }
  const max = windowChars(t);
  const pieces = group(
    source.text,
    (line, previous) => HEADING.test(line) || (previous.trim() === '' && line.trim() !== ''),
  );
  return pack(
    pieces.flatMap((piece) => fit(piece, max, 0)),
    max,
  );
}

/**
 * A session's text in messages, in order, each with its line ends: a line that starts a message
 * (MESSAGE_START, in transcript.ts) begins one, and only at its very start, so a line with a space
 * in front continues the message above. The session-end hook posts the AI client's own transcript
 * file as it is: JSON lines for Claude Code, Codex, Grok and Gemini CLI from 0.39 on, one record
 * per line, and one JSON document for Gemini CLI up to 0.38. A plain transcript (onebrain capture
 * of a text file, the SDK, the tests) starts each message with its role. readTranscript then reads
 * the transcript of those four as plain messages that start with their role, and a window cut at
 * message starts again gives back those messages.
 */
export function sessionMessages(text: string): string[] {
  return group(text, (line) => MESSAGE_START.test(line));
}

/**
 * The windows of a session, from its messages in order: tool output longer than toolOutputMax
 * keeps its first toolOutputKeep and last toolOutputEnd characters with a marker line between, and whole
 * messages are packed into windows. The one place a session's messages become windows: a message
 * left out of `messages` is in no window (One Brain's own answers are left out here).
 */
export function windowsOfMessages(messages: string[], t: WindowCut): string[] {
  const max = windowChars(t);
  return pack(
    messages.map((message) => cutToolOutput(message, t)).flatMap((piece) => fit(piece, max, 0)),
    max,
  );
}

/** The text's lines, each with its line end, in pieces: a line for which `starts` is true begins a new piece. */
function group(text: string, starts: (line: string, previous: string) => boolean): string[] {
  const pieces: string[] = [];
  let previous = '';
  for (const line of text.split(/(?<=\n)/)) {
    if (pieces.length > 0 && !starts(line, previous)) pieces[pieces.length - 1] += line;
    else pieces.push(line);
    previous = line;
  }
  return pieces;
}

/**
 * Tool output over toolOutputMax: its first toolOutputKeep and last toolOutputEnd characters, and
 * a line saying how much went. Only a `tool:` message or a JSON line is tool output: a `user:` or `assistant:`
 * message that names a tool result is what someone wrote, and stays whole.
 */
function cutToolOutput(message: string, t: WindowCut): string {
  const tool =
    PLAIN_TOOL_OUTPUT.test(message) || (message.startsWith('{') && JSON_TOOL_OUTPUT.test(message));
  return tool ? cutMiddle(message, 'tool output', t) : message;
}

/** A piece cut until every part fits one window: at the break of `level`, then at the next, then anywhere. */
function fit(piece: string, max: number, level: number): string[] {
  if (piece.length <= max) return [piece];
  const pattern = BREAKS[level];
  if (!pattern) return hardCut(piece, max);
  return piece.split(pattern).flatMap((part) => fit(part, max, level + 1));
}

/** Cuts every `max` characters, never between the two halves of a character outside the basic plane. */
function hardCut(text: string, max: number): string[] {
  const parts: string[] = [];
  for (let at = 0; at < text.length; ) {
    let end = Math.min(at + max, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && end - at > 1 && last >= 0xd800 && last <= 0xdbff) end -= 1;
    parts.push(text.slice(at, end));
    at = end;
  }
  return parts;
}

/** Fills each window with whole parts, in order, and starts the next window when a part does not fit. */
function pack(parts: string[], max: number): string[] {
  const windows: string[] = [];
  let current = '';
  for (const part of parts) {
    if (current !== '' && current.length + part.length > max) {
      windows.push(current);
      current = '';
    }
    current += part;
  }
  windows.push(current);
  return windows.filter((window) => window.trim() !== '');
}
