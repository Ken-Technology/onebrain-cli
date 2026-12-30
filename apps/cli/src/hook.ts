// What every hook the CLI is started from shares. It imports nothing: a prompt waits for each file.

/**
 * Where a hook's budget starts, on performance.now()'s clock, whose 0 is when Node was up. The person
 * waits from before that until the process is gone: 50 ms of the budget are for both. Tests move it.
 */
export const clock = { startedAt: -50 };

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
 * What Claude Code writes into a prompt by itself, each block from a line that is only its tag: that a
 * background command or a sub-agent ended, and what a hook that woke the agent said. One without its
 * end was cut, so it goes on to the end of the prompt.
 */
const NOTICES =
  /^[ \t]*<(task-notification|system-reminder)>[ \t]*\r?\n[\s\S]*?(?:<\/\1>|(?![\s\S]))/gm;

/**
 * A prompt without those notices: the words somebody typed, '' when nobody did. A tag that is named in
 * a sentence is one of the words.
 */
export const typedWords = (prompt: string): string => prompt.replace(NOTICES, '').trim();

/**
 * What a hook prints, by client (the vendors' hook docs, read 23 Nov 2026): Claude Code and Codex
 * add plain stdout to the context; Cursor's sessionStart reads { additional_context } and its
 * prompt hook cannot add context; Gemini CLI reads hookSpecificOutput.additionalContext and wants
 * JSON alone on stdout. No --hook prints plain text. Another client name prints nothing.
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

// What the command prints of a memory goes into an agent's context and onto a person's terminal, and
// anybody in the workspace may have written it. So nothing in it acts there: no control character, no
// mark that shows text in another order than it is stored in, and no character that shows nowhere and
// that no language is written with, in which words for the agent alone could ride. The server cleans
// what its MCP tools answer by the same rule, in a copy of its own (clean.ts there): the two change
// together.

/**
 * What goes, but the control characters:
 * - The embeddings, the overrides and the isolates (U+202A to U+202E, U+2066 to U+2069), which turn the
 *   direction of the text after them. The direction marks (U+200E, U+200F, U+061C) stay: Arabic and
 *   Hebrew are spelled with them.
 * - The characters of no width that no language needs: the word joiner and the invisible operators of
 *   mathematics (U+2060 to U+2065), the deprecated format characters (U+206A to U+206F), the byte order
 *   mark inside a text (U+FEFF), the anchors of interlinear notes (U+FFF9 to U+FFFB) and the musical
 *   format characters (U+1D173 to U+1D17A).
 *
 * What stays of those without width, each because a language is written with it: the joiner and the
 * non-joiner (U+200D, U+200C: Persian, Hindi and the other Indic scripts, and emoji joined), the
 * zero-width space (U+200B: Thai, Lao, Khmer and Burmese mark their words with it), the grapheme joiner
 * (U+034F), Mongolian's selectors and vowel separator (U+180B to U+180F) and the variation selectors,
 * which choose the form of an emoji or of a Japanese name. What One Brain learns from a session keeps
 * the same ones.
 */
const UNSEEN = '\\u202a-\\u202e\\u2060-\\u206f\\ufeff\\ufff9-\\ufffb\\u{1d173}-\\u{1d17a}';
/**
 * The tag characters (U+E0000 to U+E007F): they show nowhere and spell every ASCII letter, so a memory
 * could carry a whole instruction in them that no person sees. They belong only to a flag: after the
 * black flag (U+1F3F4), the letters and digits of a region, three to six as ISO 3166-2 has them, and the
 * tag that ends them, as in the flags of England, Scotland and Wales. Such a flag is the first group.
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
