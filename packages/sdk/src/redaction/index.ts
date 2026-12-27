import { findAddressSecrets } from './addresses.ts';
import { findSecrets, keywordsIn, type RedactionKind, type Span, type View } from './detector.ts';
import { findOwnKeys } from './own-keys.ts';
import { findPersonalData } from './pii.ts';
import { findStatedSecrets } from './statements.ts';
import { findToolOutputSecrets } from './tool-output.ts';

export type { RedactionKind } from './detector.ts';

export type Redacted = { text: string; found: Partial<Record<RedactionKind, number>> };

/**
 * `toolOutput`: also mask the secret shapes tool output carries that the gitleaks rules miss
 * (tool-output.ts): passwords after sshpass, a password flag or a password name, cookie headers,
 * and long machine-made runs of hex or base64. The server asks for them for a source; a
 * person's file or memory does not.
 *
 * `personal: false`: leave out personal data. The mask of an email address also covers the password
 * in `postgres://app:<password>@db.example.com`, so what is secret in an address is looked for by
 * itself then (addresses.ts), and the rest of it stays.
 *
 * `digests` does nothing any more: `toolOutput` leaves a hash that says it is one (`sha256:...`).
 */
export type RedactRules = { toolOutput?: boolean; personal?: boolean; digests?: boolean };

/**
 * The JSON escapes of a text, in order: where each starts and ends. Read left to right, a run of
 * backslashes pairs up from its start, so after an even run (`\\n`) the letter is plain text and
 * starts nothing. Kept as numbers: a session holds hundreds of thousands of them.
 */
type Escapes = { starts: number[]; ends: number[] };
const UNICODE = /[0-9a-fA-F]{4}/y;

function escapesIn(text: string): Escapes {
  const starts: number[] = [];
  const ends: number[] = [];
  for (let at = text.indexOf('\\'); at !== -1; ) {
    const letter = text[at + 1];
    let end = at + 1;
    if (letter === 'u') {
      UNICODE.lastIndex = at + 2;
      if (UNICODE.test(text)) end = at + 6;
    } else if (letter !== undefined && 'nrtbf"\\/'.includes(letter)) end = at + 2;
    if (end > at + 1) {
      starts.push(at);
      ends.push(end);
    }
    at = text[end] === '\\' ? end : text.indexOf('\\', end);
  }
  return { starts, ends };
}

/** The last place in `sorted` whose number is under `limit`, or -1. */
function lastUnder(sorted: number[], limit: number): number {
  let low = 0;
  let high = sorted.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((sorted[middle] ?? 0) < limit) low = middle + 1;
    else high = middle - 1;
  }
  return high;
}

/**
 * The most searches one redact makes: the text, then the masked text while that shows more. A
 * fixed number keeps redact linear: each search reads the whole text.
 */
const ROUNDS = 4;

/**
 * Masks secrets (the gitleaks rules and One Brain's own agent keys), email addresses, phone
 * numbers and card numbers before text is stored. Pure and synchronous.
 *
 * A captured session is JSON lines, where a line break in a message is the two characters `\n`.
 * The letter of an escape is a word character, so a rule that starts or ends at a word boundary
 * misses a value right after or before one, and a rule that allows a few characters between a
 * name and its value misses one that escapes push further away. So when the text holds an
 * escape, the rules also read a view of it where `\n`, `\r`, `\t`, `\b`, `\f` and `\uXXXX` are
 * each one tab (a `\uXXXX` that names a character with no width is that character, NO_WIDTH), `\"`
 * is a quote, and in `\\` and `\/` the backslash is a space and the character stays. A tab parts
 * words and ends a value as a space does, and like a tab in plain text it does
 * not join the digit groups of a card or phone number. When the text holds a `\/`, the rules also
 * read a second view where it is a slash alone, so a URL written with `\/` is read as one. When it
 * holds a `\uXXXX` that names a character other than a control character (U+0000-U+001F,
 * U+007F-U+009F) or half of a surrogate pair, the rules also read a third view where each such
 * escape is the character it names, so a card or an IBAN whose groups are parted by `\u00a0` or
 * `\u202f` (the no-break spaces a browser or a word processor writes) is read as one. The first
 * view still reads it as a tab: a character glued to a value can hide it from a rule that needs a
 * space after it, as `é` after a Stripe key does. A span found in a view is taken back to the
 * text, where what an escape reads as stands on its last characters. The text itself is still
 * read too, so a value it masked before is still masked. A mask then never starts or ends inside
 * an escape (its edge moves off it, toward the mask's middle), so a JSON line stays JSON. Text
 * with no backslash is read once, as before.
 *
 * Masking a value can show another one glued to it: in `4242424242424242+44 20 7946 0958` the
 * card is found, and the phone number only once a mask stands before it. So the masked text is
 * searched again while that finds more, ROUNDS searches at most, and what it finds is taken back
 * to the text: redact of the result finds nothing more, and `found` counts each mask once. Text
 * where one search finds everything gets what it got from one search.
 */
export function redact(text: string, rules: RedactRules = {}): Redacted {
  // Looking for every keyword is a large part of a search's time, so a later search looks only for
  // those in the text and those in a mask: no keyword holds a bracket or a colon, so one in the
  // masked text stands in a part of the text or in a mask.
  const keywords = keywordsIn(text);
  let spans = find(text, keywords, rules);
  let masked = mask(text, spans);
  for (let round = 1; round < ROUNDS && spans.length > 0; round++) {
    const inMasks = keywordsIn(
      Object.keys(masked.found)
        .map((kind) => `[redacted:${kind}]`)
        .join('\n'),
    );
    const more = find(masked.text, keywordsIn(masked.text, [...keywords, ...inMasks]), rules);
    if (more.length === 0) break;
    spans = merge([...spans, ...more.map(masked.back)]);
    masked = mask(text, spans);
  }
  return { text: masked.text, found: masked.found };
}

/**
 * What an agent writes to another one, with its secrets masked, and how many there were. Everything
 * else arrives as it was written: they talk about inboxes, remotes and images all day.
 */
export function maskSecrets(text: string): { text: string; masked: number } {
  const { text: left, found } = redact(text, { toolOutput: true, personal: false });
  return { text: left, masked: found.secret ?? 0 };
}

/** The spans to mask in the text, in order, overlapping ones merged. */
function find(text: string, keywords: Set<string>, rules: RedactRules): Span[] {
  const escapes = escapesIn(text);
  const holds = (isIt: (start: number) => boolean) => escapes.starts.some(isIt);
  const views = escapes.starts.length === 0 ? [] : [squeeze(text, escapes, 'tab')];
  if (holds((at) => text[at + 1] === '/')) views.push(squeeze(text, escapes, 'slash'));
  if (holds((at) => named(text, at) !== undefined)) views.push(squeeze(text, escapes, 'named'));
  const inner = rules.toolOutput ? nested(text, escapes) : [];
  const isInJson = jsonStrings(text, escapes);
  // What parts a word is taken out of the readings that hold it as one character.
  const itself: View = { text, back: (span) => span };
  const whole = inner.length > 0 ? inner : [views[0] ?? itself];
  const joints = whole.flatMap((view) => joined(view, rules.toolOutput ? JOINT : NO_WIDTH));
  // The rules of DEV-34294 read each word once: where an escape is one character, or its letter.
  const read = inner.length > 0 ? inner : views.length > 0 ? views.slice() : [itself];
  const all: View[] = [itself, ...views, ...inner, ...joints];
  // An address with a character of no width in it is the loop's to refuse whole (loop/extract.ts).
  const addressed = rules.toolOutput ? all : [itself, ...views];
  views.push(...inner, ...joints);
  const inAddresses = rules.personal === false ? findAddressSecrets : findPersonalData;
  // Secrets come first, and sort is stable, so a secret wins a tie with personal data.
  const spans = [
    ...findSecrets(text, views, keywords),
    ...all.flatMap((view) => findOwnKeys(view.text).map(view.back)),
    ...addressed.flatMap((view) => inAddresses(view.text).map(view.back)),
    ...(rules.toolOutput
      ? [
          ...all.flatMap((view) => findToolOutputSecrets(view.text).map(view.back)),
          ...[...read, ...joints].flatMap((view) => findStatedSecrets(view.text).map(view.back)),
        ]
      : []),
  ]
    .map((span) => offEscapes(span, escapes))
    .map((span) => (inner.length > 0 && isInJson(span.start) ? plainEdges(span, text) : span))
    .filter((span) => span.start < span.end && !(rules.toolOutput && isGitRemote(text, span)));
  return merge(spans);
}

/**
 * Whether an address is a git remote's (`git@github.com:org/repo`, `ssh://git@host/x`): `git` is the
 * user every one signs in as, so it names no person. In a sentence `git@example.com` is an address.
 */
function isGitRemote(text: string, { rule, start, end }: Span): boolean {
  if (rule !== 'email' || !text.startsWith('git@', start)) return false;
  const host = text.slice(start + 4, end);
  if (!/^[A-Za-z0-9.-]+$/.test(host)) return false;
  return FORGE.test(host) || /^:[\w~/.]/.test(text.slice(end, end + 2)) || text[start - 1] === '/';
}
const FORGE =
  /^(?:[a-z0-9-]+\.)*(?:git(?:hub|lab|ea)?|bitbucket|codeberg)\.[a-z0-9.-]+$|^ssh\.dev\.azure\.com$/i;

/**
 * How many times nested reads the escapes: a record's strings, the JSON in one (a Codex tool's
 * output), and the JSON in that (a command's JSON body), which may hold JSON twice more.
 */
const NESTED = 5;

/**
 * Readings of JSON in a JSON string, for a source. A Codex record holds a tool's output as JSON in a
 * JSON string, so a quote in a command it ran is `\\\"` in the record's raw text and `\"` in the view
 * redact describes, and a value in quotes there stands behind a backslash in both: the rules that
 * know a secret by its name and its quotes (`token = "..."`) missed it. Here the record's escapes are
 * read (`\\` is one backslash, `\"` a quote, a line break a tab), then the escapes of that reading,
 * up to NESTED times, and each reading is a view. The first one differs from the view redact
 * describes only where the record holds a `\\`, which it reads as the one backslash the string holds
 * (`-U CORP\admin%...`), so only text that holds a `\\` has these views, and the way back goes
 * through every reading. Each reading of nothing but backslashes is half as long as the one before.
 * The gitleaks rules read each with its line breaks as they are (`lines`): some of them read to the
 * end of a line, and a record is one line of up to a few MB.
 */
function nested(text: string, escapes: Escapes): View[] {
  if (!escapes.starts.some((at) => text[at + 1] === '\\')) return [];
  const views: View[] = [];
  let level: View = { text, back: (span) => span };
  let marks = escapes;
  for (let depth = 1; depth <= NESTED && marks.starts.length > 0; depth++) {
    const read = squeeze(level.text, marks, 'decoded');
    const outer = level.back;
    level = { text: read.text, lines: read.lines, back: (span) => outer(read.back(span)) };
    const { back } = level;
    views.push({ ...level, back: (span) => plainEdges(back(span), text) });
    marks = escapesIn(level.text);
  }
  return views;
}

const ESC = '\\u001b';
/**
 * A terminal's code: any that starts with ESC and `[` (a colour, a cursor that moves, a line that is
 * cleared), and `ESC(B`, which `tput sgr0` writes before one. In a view ESC reads as a tab, and there a
 * code with no number in it may be a word in brackets behind one: `[ERROR]`, `(Beta)`.
 */
const CODE = [
  String.raw`${ESC}\[[0-?]{0,40}[ -/]{0,4}[@-~]`,
  String.raw`\t\[(?:[0-?]{1,40}(?: q|[@A-Za-z])|!p|[mK]|[A-Za-z](?![^\]\n\t]{0,60}\]))`,
  String.raw`${ESC}\(B`,
  String.raw`\t\(B(?![^)\n\t]{0,60}\))`,
].join('|');
/**
 * A character with no width, which a page or a chat may put into a key, and the soft hyphen of a
 * page that breaks its words: a joint in every text.
 */
const NO_WIDTH = /[\u00ad\u200b-\u200d\u2060\ufeff]/g;
/**
 * What parts a word and is none of it: a terminal's code (grep writes them into the middle of
 * a name: `DB_<code>PASSWORD<code>=...`), a shell line continuation with no blank around it, what
 * stands between two string literals that are added up (`"..." + "..."`), and a character with no
 * width. In a view a line break reads as a tab.
 */
const JOINT = new RegExp(
  String.raw`${CODE}|\\(?:\r?\n|\t)(?=\S)|(["'\x60])[ \t]{0,20}\+[ \t]{0,20}(?:\r?\n[ \t]{0,20})?\1|${NO_WIDTH.source}`,
  'g',
);

/** What stands this near a joint is read with it: more than a name, a value and the words between. */
const NEAR = 1000;

/**
 * The text around each joint with the joints taken out, each stretch a view of its own; the text
 * itself keeps them. What no joint is near is not read once more.
 */
function joined(view: View, joint: RegExp): View[] {
  const views: View[] = [];
  let joints: [number, number][] = [];
  const read = () => {
    const first = joints[0]?.[0];
    const last = joints.at(-1)?.[1];
    if (first !== undefined && last !== undefined) {
      views.push(without(view, joints, blank(view.text, first, -1), blank(view.text, last, 1)));
    }
    joints = [];
  };
  for (const m of view.text.matchAll(joint)) {
    if (m.index - (joints.at(-1)?.[1] ?? m.index) > 2 * NEAR) read();
    joints.push([m.index, m.index + m[0].length]);
  }
  read();
  return views;
}

/** The end of a stretch: NEAR characters from `at` one way (`step`), and on to a blank when one is close. */
function blank(text: string, at: number, step: 1 | -1): number {
  const edge = Math.min(text.length, Math.max(0, at + step * NEAR));
  for (let end = edge; end > 0 && end < text.length && Math.abs(end - edge) < 200; end += step) {
    if (/\s/.test(text[end] ?? '')) return end;
  }
  return edge;
}

/** [start, end) of the view with the joints in it taken out. */
function without(view: View, joints: [number, number][], start: number, end: number): View {
  const at: number[] = []; // where the text goes on after each joint, in the new view
  const shift: number[] = [];
  let cut = start;
  for (const [from, to] of joints) {
    at.push(from - cut);
    cut += to - from;
    shift.push(cut);
  }
  const cutOut = (text: string) => {
    let out = '';
    let from = start;
    for (const joint of joints) {
      out += text.slice(from, joint[0]);
      from = joint[1];
    }
    return out + text.slice(from, end);
  };
  const toView = (offset: number) => offset + (shift[lastUnder(at, offset + 1)] ?? start);
  const text = cutOut(view.text);
  return {
    text,
    lines: view.lines === undefined ? undefined : cutOut(view.lines),
    keywords: keywordsIn(text),
    back: (span) =>
      view.back({ ...span, start: toView(span.start), end: toView(span.end - 1) + 1 }),
  };
}

/**
 * A span of a text with JSON in its JSON, with each edge moved toward its middle until it stands on a
 * character that no escape holds at any depth: not a backslash, not after one, and not a digit of
 * a `\uXXXX`. So a mask leaves every escape of the record and of the JSON inside it whole, and the
 * JSON in the string stays JSON.
 */
function plainEdges(span: Span, text: string): Span {
  let { start, end } = span;
  while (start < end && !plain(text, start)) start += 1;
  while (end > start && !plain(text, end - 1)) end -= 1;
  return { ...span, start, end };
}

/**
 * Tells whether a place of the text is in a string that holds JSON itself: one that starts with a
 * brace or a bracket. Only there is the `n` of a `\\n` the letter of an escape, and in
 * `C:\\nina@example.com` it is one of the name.
 */
function jsonStrings(text: string, { starts }: Escapes): (at: number) => boolean {
  let quotes: number[] | undefined;
  const isEscaped = (at: number) => starts[lastUnder(starts, at)] === at - 1;
  return (at) => {
    if (!quotes) {
      quotes = [];
      for (let q = text.indexOf('"'); q !== -1; q = text.indexOf('"', q + 1)) {
        if (!isEscaped(q)) quotes.push(q);
      }
    }
    const open = quotes[lastUnder(quotes, at)];
    return open !== undefined && /^\s*[[{]/.test(text.slice(open + 1, open + 9));
  };
}

function plain(text: string, at: number): boolean {
  if (text[at] === '\\') return false;
  if (text[at - 1] === '\\' && 'nrtbfu"/'.includes(text[at] ?? '')) return false;
  return !/\\u[0-9a-fA-F]{0,3}$/.test(text.slice(Math.max(0, at - 5), at));
}

function merge(spans: Span[]): Span[] {
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Span[] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && span.start < last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }
  return merged;
}

/**
 * The text with each span (in order, apart) masked, what was masked, and the way from a span of
 * the result back to the text: an edge inside a mask goes to that edge of the span it masks.
 */
function mask(text: string, spans: Span[]): Redacted & { back: (span: Span) => Span } {
  const found: Partial<Record<RedactionKind, number>> = {};
  const starts: number[] = []; // where each mask starts in the result
  const ends: number[] = [];
  let out = '';
  let at = 0;
  for (const span of spans) {
    out += text.slice(at, span.start);
    starts.push(out.length);
    out += `[redacted:${span.kind}]`;
    ends.push(out.length);
    at = span.end;
    found[span.kind] = (found[span.kind] ?? 0) + 1;
  }
  const toText = (offset: number, isEnd: boolean) => {
    // The last mask that starts before the offset, or at it for a start.
    let low = 0;
    let high = spans.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const start = starts[middle] ?? 0;
      if (start < offset || (!isEnd && start === offset)) low = middle + 1;
      else high = middle - 1;
    }
    const span = spans[high];
    const end = ends[high] ?? 0;
    if (!span) return offset;
    if (isEnd ? offset <= end : offset < end) return isEnd ? span.end : span.start;
    return span.end + offset - end;
  };
  return {
    text: out + text.slice(at),
    found,
    back: (span) => ({ ...span, start: toText(span.start, false), end: toText(span.end, true) }),
  };
}

/**
 * The text with each escape read as redact describes, and the way back: what an escape reads as
 * stands on the escape's last characters in the text. In the `slash` view `\/` reads as `/` alone,
 * in the `named` view a `\uXXXX` as the character it names (named), when it names one. The
 * `decoded` reading is the string JSON holds, but for a line break or a control character, which
 * reads as a tab (nested): `\\` is one backslash, `\/` a slash and `\uXXXX` what it names.
 */
function squeeze(
  text: string,
  escapes: Escapes,
  reading: 'tab' | 'slash' | 'named' | 'decoded',
): View {
  const at: number[] = []; // where each escape's reading starts in the view
  const shift: number[] = []; // the text offset minus the view offset, from that reading on
  const decoded = reading === 'decoded';
  const breaks: number[] = []; // where a line break reads as a tab
  let view = '';
  let from = 0;
  for (const [i, start] of escapes.starts.entries()) {
    view += text.slice(from, start);
    at.push(view.length);
    const second = text[start + 1];
    if (second === '"' || ((decoded || reading === 'slash') && second === '/')) view += second;
    else if (decoded && second === '\\') view += second;
    else if (second === '\\' || second === '/') view += ` ${second}`;
    else {
      if (second === 'n') breaks.push(view.length);
      const name = named(text, start);
      // A written `\u200b` is the joint the character is, in every reading.
      view += (reading === 'named' || decoded || name?.match(NO_WIDTH) ? name : undefined) ?? '\t';
    }
    from = escapes.ends[i] ?? from;
    shift.push(from - view.length);
  }
  view += text.slice(from);
  // By the last escape whose reading starts at the offset or before it.
  const toText = (offset: number) => offset + (shift[lastUnder(at, offset + 1)] ?? 0);
  return {
    text: view,
    lines: decoded ? withBreaks(view, breaks) : undefined,
    back: (span) => ({ ...span, start: toText(span.start), end: toText(span.end - 1) + 1 }),
  };
}

/** The view with a line break in the place of each tab that stands for one. */
function withBreaks(view: string, breaks: number[]): string {
  let out = '';
  let from = 0;
  for (const at of breaks) {
    out += `${view.slice(from, at)}\n`;
    from = at + 1;
  }
  return out + view.slice(from);
}

/**
 * The character the `\uXXXX` escape at `at` names, unless it is a control character (U+0000-U+001F,
 * U+007F-U+009F) or half of a surrogate pair (U+D800-U+DFFF); undefined for other escapes.
 */
function named(text: string, at: number): string | undefined {
  if (text[at + 1] !== 'u') return undefined;
  const code = Number.parseInt(text.slice(at + 2, at + 6), 16);
  const control = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
  return control || (code >= 0xd800 && code <= 0xdfff) ? undefined : String.fromCharCode(code);
}

/**
 * The span with an edge that falls inside an escape moved off it, toward the span's middle: the
 * mask covers a whole escape or none of it, and a span left empty is dropped by the caller.
 */
function offEscapes(span: Span, { starts, ends }: Escapes): Span {
  // By the last escape that starts before the edge: they are in order and do not overlap.
  const first = lastUnder(starts, span.start);
  const last = lastUnder(starts, span.end);
  return {
    ...span,
    start: Math.max(span.start, ends[first] ?? 0),
    end: (ends[last] ?? 0) > span.end ? (starts[last] ?? 0) : span.end,
  };
}
