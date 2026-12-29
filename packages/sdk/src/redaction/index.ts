import { readdirSync, readFileSync, statSync } from 'node:fs';
import { findAddressSecrets } from './addresses.ts';
import {
  findSecrets,
  keywordsIn,
  type RedactionKind,
  type Search,
  type Span,
  type View,
} from './detector.ts';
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
  const { masked } = maskAll(text, rules);
  return { text: masked.text, found: masked.found };
}

/**
 * redact of a text that is stored in parts: the masked text, cut where the text is cut at `cuts`
 * (increasing offsets into the text). Joined, the parts are what redact gives for the whole text,
 * character for character. A text cut first and masked part by part is not: a rule reads across
 * a line break (the value on the line after a command, a table's rows under its header, a
 * here-document), and a word anywhere in the text switches a rule on, so a part by itself can
 * keep a secret the whole text gives away (DEV-37367). No bound on how far a rule reaches holds:
 * a table's header can stand megabytes above a cell. So whoever holds the whole text masks it
 * here, once, and cuts after that.
 *
 * A mask is never cut: one that a cut falls into goes whole to the part before the cut. A part
 * whose text was all in masks of its neighbours comes back empty.
 */
export function redactInParts(
  text: string,
  cuts: readonly number[],
  rules: RedactRules = {},
): { parts: string[]; found: Redacted['found'] } {
  const { spans, masked } = maskAll(text, rules);
  const parts: string[] = [];
  let next = 0; // the first span that ends after the last cut
  let grown = 0; // how much longer the masks before it are than what they mask
  let from = 0;
  for (const cut of cuts) {
    for (let span = spans[next]; span && span.start < cut; span = spans[next]) {
      grown += `[redacted:${span.kind}]`.length - (span.end - span.start);
      next += 1;
    }
    // The spans are apart and in order, so the last one taken is the only one a cut can be in.
    const at = Math.max(from, Math.max(cut, spans[next - 1]?.end ?? 0) + grown);
    parts.push(masked.text.slice(from, at));
    from = at;
  }
  parts.push(masked.text.slice(from));
  return { parts, found: masked.found };
}

/**
 * The response header in which a server names the rules it masks a source by (rulesFingerprint),
 * on every answer of the route that stores one. The same name as in upload.ts, which runs where
 * this module cannot and so cannot import it: a test holds the two together.
 */
export const MASK_RULES_HEADER = 'OneBrain-Mask-Rules';

/**
 * The fingerprint of the rules this file was built with, which the package's build writes here
 * (scripts/build.mjs); null in the sources. The build also puts the modules that hold the rules, and
 * rules.json, in a folder named by it, and this file imports them from there. So the name and the
 * rules are of one install however late they are asked for: `onebrain` updates itself, and npm, by
 * putting another install at the same path, also while a command that runs from it is at work.
 */
const BUILT = null as string | null;

type Sources = { name: string; content: Uint8Array }[];

/** The redactor's source files in `folder`: every .ts file and rules.json, in the order of their names. */
function sourcesIn(folder: URL): Sources {
  return readdirSync(folder)
    .filter((name) => name === 'rules.json' || (name.endsWith('.ts') && !name.endsWith('.d.ts')))
    .sort()
    .map((name) => ({ name, content: readFileSync(new URL(name, folder)) }));
}

async function fingerprintOf(sources: Sources): Promise<string> {
  // Asked for at the first long capture, not when the module loads: a prompt waits for that.
  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256');
  for (const { name, content } of sources) {
    hash.update(`${name}\n${content.length}\n`).update(content);
  }
  return hash.digest('hex');
}

/**
 * The fingerprint of the redactor in `folder`: the SHA-256 of its source files (every .ts file and
 * rules.json), each by name and content, in the order of their names. Worked out from the rules
 * themselves, so no one has to remember a version: any change to any of them, a comment too, gives
 * another one, and two redactors with the same one mask every text the same.
 */
export const rulesFingerprintOf = async (folder: URL): Promise<string> =>
  fingerprintOf(sourcesIn(folder));

/**
 * The sources this module runs from, read as it loads (about 1 ms), or null where they may be
 * others than the ones Node loaded: a file written since the process started, as by a `git pull` in
 * the checkout, may have changed between Node's read and this one. Its ctime says so, which no copy
 * can set back. Only a whole tree renamed into this one's place in those milliseconds goes unseen.
 */
function loadedSources(): Sources | null {
  try {
    const here = new URL('./', import.meta.url);
    const sources = sourcesIn(here);
    const isOlder = ({ name }: { name: string }) =>
      statSync(new URL(name, here)).ctimeMs < performance.timeOrigin;
    return sources.every(isOlder) ? sources : null;
  } catch {
    return null;
  }
}

const loaded = BUILT === null ? loadedSources() : null;
let fingerprint: Promise<string> | undefined;

/**
 * The fingerprint of the rules this module masks by (rulesFingerprintOf). The server says its own
 * with every answer to a capture (MASK_RULES_HEADER), and a client masks a session before it cuts
 * it only when the two are the same (uploadSession): a text masked first by other rules can keep
 * what the server's rules alone would mask. In the monorepo, and so on the server, it is worked out
 * from the sources beside this file, as they were when it loaded. The npm package holds no sources:
 * its build works the same fingerprint out from them and writes it into this file (BUILT). Rejects
 * where the rules that are loaded cannot be named (loadedSources): the server then names none, and
 * a client cuts first.
 */
export function rulesFingerprint(): Promise<string> {
  if (BUILT !== null) return Promise.resolve(BUILT);
  if (loaded === null) {
    return Promise.reject(
      new Error("The redactor's sources were unreadable, or written after this process started"),
    );
  }
  fingerprint ??= fingerprintOf(loaded);
  return fingerprint;
}

/**
 * uploadSession's `mask` (`@useonebrain/sdk`): a session masked whole as the server masks a source,
 * `redactInParts` with `toolOutput`, and the fingerprint of the rules that does it.
 */
export async function sourceMask(): Promise<{
  rules: string;
  parts: (text: string, cuts: readonly number[]) => string[];
}> {
  return {
    rules: await rulesFingerprint(),
    parts: (text, cuts) => redactInParts(text, cuts, { toolOutput: true }).parts,
  };
}

/**
 * redact's spans and the text masked. Two searches, each with its rounds. The first reads only what
 * was read before DEV-32571 and runs to its end, so what it masked then it masks now, whatever the
 * second one finds. The second reads the rest (find's `search`), first in the text itself, and adds
 * to the first one's masks: a round of it can find less once a mask stands where a rule of the
 * first search would have read on, as in `sk_live_<another key>`.
 */
function maskAll(text: string, rules: RedactRules) {
  // Looking for every keyword is a large part of a search's time, so a later search looks only for
  // those in the text and those in a mask: no keyword holds a bracket or a colon, so one in the
  // masked text stands in a part of the text or in a mask.
  const keywords = keywordsIn(text);
  let spans: Span[] = [];
  let masked = mask(text, spans);
  const again = (search: Search) => {
    const inMasks = keywordsIn(
      Object.keys(masked.found)
        .map((kind) => `[redacted:${kind}]`)
        .join('\n'),
    );
    const among = keywordsIn(masked.text, [...keywords, ...inMasks]);
    return find(masked.text, among, rules, search).map(masked.back);
  };
  let more = find(text, keywords, rules, 'first');
  for (let round = 1; more.length > 0; round++) {
    spans = merge([...spans, ...more]);
    masked = mask(text, spans);
    more = round < ROUNDS ? again('first') : [];
  }
  // The second search looks in the masked text only for what it adds, until it has added something.
  let search: Search = 'second';
  more = find(text, keywords, rules, 'second');
  for (let round = 1; ; round++) {
    const fresh = unmasked(more, spans);
    if (fresh.length > 0) {
      spans = merge([...spans, ...fresh]);
      masked = mask(text, spans);
      search = 'both';
    } else if (round > 1) break;
    more = round < ROUNDS && spans.length > 0 ? again(search) : [];
    if (more.length === 0) break;
  }
  return { spans, masked };
}

/**
 * Those of `more` that hold a character no span of `spans` holds (both in order, each apart). A
 * span over masked text only changes nothing: two masks that touch stay two.
 */
function unmasked(more: Span[], spans: Span[]): Span[] {
  let i = 0;
  return more.filter((span) => {
    while ((spans[i]?.end ?? Infinity) <= span.start) i += 1;
    let at = span.start;
    for (let j = i; at < span.end && (spans[j]?.start ?? Infinity) <= at; j++) {
      at = spans[j]?.end ?? at;
    }
    return at < span.end;
  });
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
function find(text: string, keywords: Set<string>, rules: RedactRules, search: Search): Span[] {
  const isFirst = search !== 'second';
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
  // The second search reads the rules' glued patterns, and every key also behind the escapes other
  // than JSON's (written). A colour code written `\x1b[31m` is a joint there, for a source.
  const plain = search === 'first' ? undefined : written(views[0] ?? itself);
  const joinedToo = plain && rules.toolOutput ? joined(plain, JOINT) : [];
  const behind = (plain ? [plain, ...joinedToo] : []).map(
    (view): View => ({ ...view, search: 'both' }),
  );
  views.push(...inner, ...joints, ...behind);
  const inAddresses = rules.personal === false ? findAddressSecrets : findPersonalData;
  // Secrets come first, and sort is stable, so a secret wins a tie with personal data.
  const spans = [
    ...findSecrets(text, views, keywords, search),
    ...[...(isFirst ? all : []), ...behind].flatMap((view) =>
      findOwnKeys(view.text).map(view.back),
    ),
    ...(isFirst ? addressed : []).flatMap((view) => inAddresses(view.text).map(view.back)),
    ...(isFirst && rules.toolOutput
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

/**
 * An escape that is not JSON's: a percent escape, `\x3d`, an octal `\075`, `\U0000003d`, and the
 * `\e` of a colour code. Each alternative has a fixed length, so a search is one pass.
 */
const WRITTEN = /%[0-9A-Fa-f]{2}|\\(?:x[0-9A-Fa-f]{2}|[0-3][0-7]{2}|U[0-9A-Fa-f]{8}|e(?=\[))/g;
const HEX_PAIR = /[0-9A-Fa-f]{2}/y;

/**
 * A reading of a view with each escape that is not JSON's read as the character it names, or
 * undefined when it holds none. A URL in a URL writes `?token=<key>&` as `%3Ftoken%3D<key>%26`, a
 * shell's `$'...'` and Python's `repr` write `\x3d`, `printf` writes `\075` and `\033[31m`: the last
 * character of each is a letter or a digit, and a rule that knows a key by its shape wants none
 * right before it. So 62 of 106 kinds of key stayed readable behind one (DEV-32571).
 *
 * Any character but a printable ASCII one reads as a tab, which parts words as a blank does. A
 * percent sign encoded again (`%253D`, `%25253D`) reads as what it stands for at last. A mask
 * that starts or ends on such a character takes the whole escape. Only the gitleaks rules and One
 * Brain's own keys are looked for here: an address behind `%40` is read in the text itself
 * (pii.ts), and the letter after an escaped backslash (`\\n`) stays a letter, as in plain text.
 */
function written(view: View): View | undefined {
  const { text } = view;
  const at: number[] = []; // where each escape's reading stands in the new view
  const starts: number[] = []; // the escape in the view it was read from
  const ends: number[] = [];
  let out = '';
  let from = 0;
  WRITTEN.lastIndex = 0;
  for (let m = WRITTEN.exec(text); m !== null; m = WRITTEN.exec(text)) {
    const kind = m[0][1] ?? '';
    let end = m.index + m[0].length;
    let code = 0x1b;
    if (m[0][0] === '%') {
      code = Number.parseInt(m[0].slice(1), 16);
      for (
        HEX_PAIR.lastIndex = end;
        code === 0x25 && HEX_PAIR.test(text);
        HEX_PAIR.lastIndex = end
      ) {
        code = Number.parseInt(text.slice(end, end + 2), 16);
        end += 2;
      }
    } else if (kind === 'x' || kind === 'U') code = Number.parseInt(m[0].slice(2), 16);
    else if (kind !== 'e') code = Number.parseInt(m[0].slice(1), 8);
    out += text.slice(from, m.index);
    at.push(out.length);
    starts.push(m.index);
    ends.push(end);
    out += code >= 0x20 && code < 0x7f ? String.fromCharCode(code) : '\t';
    from = end;
    WRITTEN.lastIndex = end;
  }
  if (at.length === 0) return undefined;
  // By the last escape whose reading stands at the offset or before it: on it, the escape's edge.
  const toBase = (offset: number, isEnd: boolean) => {
    const i = lastUnder(at, offset + 1);
    if (i >= 0 && at[i] === offset) return (isEnd ? ends[i] : starts[i]) ?? offset;
    return offset + (i < 0 ? 0 : (ends[i] ?? 0) - (at[i] ?? 0) - 1) + (isEnd ? 1 : 0);
  };
  return {
    text: out + text.slice(from),
    back: (span) =>
      view.back({ ...span, start: toBase(span.start, false), end: toBase(span.end - 1, true) }),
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
