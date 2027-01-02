// What every hook the CLI is started from shares. It imports nothing: a prompt waits for each file.

/**
 * Where a hook's budget starts, on performance.now()'s clock, whose 0 is when Node was up. The person
 * waits from before that until the process is gone: 50 ms of the budget are for both. Tests move it.
 */
export const clock = { startedAt: -50 };

/**
 * How long a recall's question is waited for, in ms, before where the session starts is noted beside it
 * (index.ts). Tests move it.
 */
export const noteWait = { ms: 250 };

/** The values of ONEBRAIN_RECALL_WAIT and ONEBRAIN_START_WAIT that leave their rule on: recall-late.ts, start-late.ts. */
export const BY_RULE = ['', 'auto', '0', 'false', 'no', 'off'];

/** Whether `args` are a hook that somebody waits for: the brief of a session, or a prompt's recall. */
export const isWaitedFor = ([name, ...args]: string[]): boolean =>
  (name === 'recall' || name === 'context') && args.some((arg) => /^--hook(=|$)/.test(arg));

/** The prompt and the working folder out of a hook's stdin JSON. Every client sends `prompt` and `cwd`. */
export function hookInput(raw: string | null): { prompt: string | null; cwd: string | null } {
  try {
    const data = JSON.parse(raw ?? '') as Record<string, unknown> | null;
    return {
      prompt: typeof data?.prompt === 'string' ? data.prompt : null,
      cwd: typeof data?.cwd === 'string' && data.cwd !== '' ? data.cwd : null,
    };
  } catch {
    return { prompt: null, cwd: null };
  }
}

/**
 * Blocks Claude Code writes into prompts itself (background task ended, hook woke the agent). One
 * without its end was cut: it goes to the end of the prompt.
 */
const NOTICES =
  /^[ \t]*<(task-notification|system-reminder)>[ \t]*\r?\n[\s\S]*?(?:<\/\1>|(?![\s\S]))/gm;

/**
 * A prompt without those notices: the words somebody typed, '' when nobody did. A tag that is named in
 * a sentence is one of the words.
 */
export const typedWords = (prompt: string): string => prompt.replace(NOTICES, '').trim();

/**
 * By client: Claude Code and Codex add plain stdout; Cursor's sessionStart takes additional_context
 * (its prompt hook takes none); Gemini CLI wants JSON only. No --hook: plain text. Another
 * client: nothing.
 */
export function hookOutput(
  client: string | undefined,
  event: 'start' | 'prompt',
  text: string,
): string {
  if (text.trim() === '') return '';
  if (client === undefined || client === 'claude-code' || client === 'codex') {
    return text.endsWith('\n') ? text : `${text}\n`;
  }
  if (client === 'cursor') {
    return event === 'start' ? `${JSON.stringify({ additional_context: text })}\n` : '';
  }
  if (client === 'gemini') {
    const hookEventName = event === 'start' ? 'SessionStart' : 'BeforeAgent';
    return `${JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: text } })}\n`;
  }
  return '';
}

/** One Brain paths from --scope flags: slashes and spaces trimmed, empty ones dropped. */
export function scopeFlags(values: string[] | undefined): string[] {
  return (values ?? []).map((path) => path.replace(/^[\s/]+|[\s/]+$/g, '')).filter(Boolean);
}

// Memory text goes into agents' contexts and terminals and anyone may write it, so control
// characters, reordering marks and invisible ones go. The server's clean.ts holds the same rule.

/**
 * Removed: bidi embeddings, overrides and isolates (U+202A-202E, U+2066-2069), invisible operators
 * and deprecated format characters (U+2060-206F), U+FEFF, U+FFF9-FFFB, U+1D173-1D17A. Kept, as
 * languages and emoji use them: direction marks, ZWJ, ZWNJ, ZWSP, U+034F, Mongolian and variation
 * selectors.
 */
const UNSEEN = '\\u202a-\\u202e\\u2060-\\u206f\\ufeff\\ufff9-\\ufffb\\u{1d173}-\\u{1d17a}';
/**
 * Tag characters (U+E0000-E007F) spell invisible ASCII; kept only inside a flag emoji (first
 * group).
 */
const FLAG = '(\\u{1f3f4}[\\u{e0030}-\\u{e0039}\\u{e0061}-\\u{e007a}]{3,6}\\u{e007f})';
const TAGS = '\\u{e0000}-\\u{e007f}';
const HIDDEN = new RegExp(`${FLAG}|[${UNSEEN}${TAGS}]`, 'gu');
const unhidden = (text: string): string => text.replace(HIDDEN, '$1');

/** One line: no line break of its own, so it cannot pass for one of ours. Cut at `max`. */
export function oneLine(text: string, max = Number.POSITIVE_INFINITY): string {
  const line = unhidden(text)
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
  return line.length > max ? `${line.slice(0, max - 3)}...` : line;
}

/** Text of more lines, which keeps its line ends and its tabs. */
export const plain = (text: string): string =>
  unhidden(text).replace(/(?![\t\n]|\r\n)\p{Cc}/gu, '');

const RAW = new RegExp(`${FLAG}|[\\x7f-\\x9f${UNSEEN}${TAGS}]`, 'gu');
/** `value` as JSON to print. What JSON leaves as it is goes in as \uXXXX, which reads as the same value. */
export const printedJson = (value: unknown, indent = 2): string =>
  JSON.stringify(value, null, indent).replace(RAW, (character, flag?: string) =>
    flag !== undefined
      ? flag
      : Array.from(
          { length: character.length },
          (_, unit) => `\\u${character.charCodeAt(unit).toString(16).padStart(4, '0')}`,
        ).join(''),
  );
