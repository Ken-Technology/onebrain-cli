// What a model wrote never brings a link or an image into the brain: extraction, edits and new
// files pass their text through here. The text is model output, so nothing is trusted to be what it
// looks like.
//
// Safety rests on one check that does not care where code is (linkMark below). Every link, image
// and tag a Markdown renderer can make needs one of these in the raw text: `](`, `][`, `![`, `]:`,
// a `<` before a letter, `/`, `!` or `?`, an address between angle brackets, or an address with a
// scheme (`ab://`, `www.`, `mailto:`). hasLinkOrImage answers true when the text holds one, code
// included, and stripLinksAndImages always ends with a text that holds none.
//
// That is on purpose, and it has a cost: code such as `m[i][j]` or `a <b` in model text is changed
// here, or refused by a caller that only asks hasLinkOrImage. The reason is that no reading of
// "this part is code" matches every renderer. A code span may cross a line, a fence ends with its
// list item, a table cuts cells before it reads spans, a lone CR ends a line: each of these let a
// whole image through while the stripper took it for code. A memory that loses a bracket is a
// small loss. An image address that leaves the brain with a secret in it is not.
//
// The readings before that check know code (a fenced block whose fences both start a line, a
// backtick span on one line), and are there only to make the result nicer: a link keeps its text,
// an image goes whole, a definition goes with its line. Nothing depends on them being right.
//
// The app's own Markdown parser (apps/web/src/ui/markdown-parse.ts) links a bare address that
// starts with `http://` or `https://`, whatever character it would read follows the scheme: in
// `https://(@evil.test/s` it links the whole of it, and a browser reads the host as evil.test.
// That is why an address with a scheme is a mark wherever it stands, also when a bracket or a
// backtick follows its `://`. A scheme with whitespace, `<`, `>` or nothing after its `://` is no
// address to that parser and no mark here: `s3://` and "the scheme is https:// here" stay as
// written. The extent of an address in an edit runs at least as far as that parser reads it, to
// the next whitespace, `<` or `>`, and on to the next whitespace when no other mark's extent
// holds it (see addsLinkMark).
//
// What cannot be stripped: a bare domain (`evil.test/x`, `//evil.test/x`) and a bare mail address.
// The app links none of them, and some other renderers do. Anything else that renders loop text
// therefore runs with that switched off (markdown-it `linkify: false`, the default; GFM does it
// unasked). apps/web/test/loop-strip.test.ts holds this file and the app's parser together.
//
// An edit of a text a person wrote is weighed another way, because such a text holds marks
// already (a link, a `<placeholder>`, a URL in a command) and hasLinkOrImage would refuse it
// whole. addsLinkMark(before, after) answers whether `after` holds a mark whose full extent
// `before` does not hold, as an exact string. What it promises: when addsLinkMark(before, after)
// is false, every link target, image source and raw HTML tag a CommonMark renderer (linkify off)
// or the app's own parser makes from `after` occurs in `before` as written. Two things are read
// loosely. A tag that runs over several lines comes out of a renderer without the quote marks and
// the indent its block takes from the start of each line, and is compared without them. And the
// app may link a bare address together with a `*`, `}` or backtick at its end, which the extent
// leaves out as a sentence's own: the host stays the one `before` holds. Two more, which the web
// test allows (apps/web/test/loop-strip.test.ts): the app's parser resolves backslash escapes in
// a `](target)`, and the `\|` of a table cell, so such a target is held when `before` holds it
// with its backslashes. It is as blind to code as
// hasLinkOrImage, and the cost is accepted: an edit that adds `ssh <host>` or `m[i][j]` to a text
// that does not hold them answers true. The extents are listed above addsLinkMark.
//
// Every step below reads the text once, left to right, with no backtracking pattern: a long or
// hostile answer costs time in proportion to its length. The code mask keeps to that by looking
// ahead only when it knows the closer is there (a later backtick run of the same length on the
// line, a closing fence below), and addresses are looked for only next to `://`, `www.` and
// `mailto:`.

const PUNCTUATION = /[!-/:-@[-`{-~]/;
const LINE_PREFIX = /[ \t>*+\-\d.)]/;
// Any scheme, not only http: a renderer may follow ftp:, and a link is a link. It is found
// wherever it stands, also right after `_`, a digit or a letter: renderers that link addresses by
// themselves do not agree on what may come before one. It ends before a backtick: an address
// written as code (`https://x.test/v1`) goes and both backticks stay, so no backtick is left
// alone to turn the prose after it into code. The scheme and its `://` are an address when a
// character the app would read follows them, whichever it is: the app links
// `https://(@evil.test/s` and `https://`@evil.test/s` whole, so a bracket or a backtick after the
// `://` does not make this less of a mark. With whitespace, `<`, `>` or nothing after the `://`
// the app links nothing, and the scheme is text: `s3://`, "the scheme is https:// here". `www.`
// and `mailto:` need one character after them: the app links neither, and `www.` ends many a
// sentence about a domain.
const ADDRESS =
  '(?:[a-z][a-z0-9+.-]{1,31}:\\/\\/(?=[^\\s<>])[^\\s<>()[\\]`]*|(?:www\\.|mailto:)[^\\s<>()[\\]`]+)';
const ADDRESS_HERE = new RegExp(ADDRESS, 'iy');
// No address is without one of these, within its first 33 characters.
const ADDRESS_SIGN = /:\/\/|www\.|mailto:/gi;
const TAG_START = /<[a-zA-Z/!?]/;
const MAX_PASSES = 6;

/**
 * Where each address starts and ends, left to right, as pairs; with `first`, the first one only.
 * The answer is the one ADDRESS gives when matched over the whole text. It is read faster: only
 * the 33 places up to each `://`, `www.` and `mailto:` are tried, each place once, so a long text
 * of letters with no address in it costs next to nothing.
 */
function addresses(text: string, first = false): number[] {
  const found: number[] = [];
  let from = 0; // no place before this one is tried again
  ADDRESS_SIGN.lastIndex = 0;
  for (let sign = ADDRESS_SIGN.exec(text); sign; sign = ADDRESS_SIGN.exec(text)) {
    ADDRESS_SIGN.lastIndex = sign.index + 1;
    for (let at = Math.max(from, sign.index - 32); at <= sign.index; at++) {
      ADDRESS_HERE.lastIndex = at;
      from = at + 1;
      if (!ADDRESS_HERE.test(text)) continue;
      from = ADDRESS_HERE.lastIndex;
      found.push(at, from);
      if (first) return found;
      ADDRESS_SIGN.lastIndex = Math.max(ADDRESS_SIGN.lastIndex, from);
      break;
    }
  }
  return found;
}

/** The text without its addresses. */
function removeAddresses(text: string): string {
  const found = addresses(text);
  if (found.length === 0) return text;
  const out: string[] = [];
  let kept = 0;
  for (let k = 0; k < found.length; k += 2) {
    out.push(text.slice(kept, found[k]));
    kept = found[k + 1] as number;
  }
  out.push(text.slice(kept));
  return out.join('');
}

/** Backslash and the punctuation mark after it: Markdown reads the mark as plain text. */
const escapes = (text: string, i: number, code: Uint8Array) =>
  text[i] === '\\' && i + 1 < text.length && !code[i + 1] && PUNCTUATION.test(text[i + 1] ?? '');

// The last text marked and its marks: the three steps of a reading ask for the same text again
// whenever the step before changed nothing.
let marked: { text: string; code: Uint8Array } | undefined;

/** Marks the characters of fenced blocks and backtick spans. 1 is code, 0 is prose. */
function codeMask(text: string): Uint8Array {
  if (marked?.text === text) return marked.code;
  const code = new Uint8Array(text.length);
  type Line = {
    start: number;
    end: number;
    mark: string;
    size: number;
    opens: boolean;
    closes: boolean;
  };
  const lines: Line[] = [];
  for (let start = 0; start <= text.length; ) {
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline + 1;
    let at = start;
    while (at - start < 3 && text[at] === ' ') at++;
    const mark = text[at] === '`' || text[at] === '~' ? (text[at] as string) : '';
    let size = 0;
    while (mark && text[at + size] === mark) size++;
    // Only a line that starts with three marks or more can open or close a fence.
    if (size >= 3) {
      const rest = text.slice(at + size, newline === -1 ? text.length : newline);
      lines.push({
        start,
        end,
        mark,
        size,
        // A backtick fence takes no backtick in its info string: that is a code span.
        opens: !(mark === '`' && rest.includes('`')),
        closes: rest.trim() === '',
      });
    }
    if (newline === -1) break;
    start = end;
  }
  // The largest closing line of each mark at or below a line. An opener looks for its closing
  // fence only when one that large stands below it, so every search ends at a fence and the lines
  // it read are code. An opener with none below is prose, and costs nothing.
  const below = { '`': new Int32Array(lines.length + 1), '~': new Int32Array(lines.length + 1) };
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] as Line;
    for (const mark of ['`', '~'] as const) {
      const size = line.closes && line.mark === mark ? line.size : 0;
      below[mark][i] = Math.max(size, below[mark][i + 1] as number);
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i] as Line;
    if (!open.opens || (below[open.mark as '`' | '~'][i + 1] as number) < open.size) continue;
    let j = i + 1;
    for (;;) {
      const line = lines[j] as Line;
      if (line.closes && line.mark === open.mark && line.size >= open.size) break;
      j++;
    }
    code.fill(1, open.start, (lines[j] as Line).end);
    i = j;
  }
  // Backtick spans in what is left: a run of backticks, closed by the next run of the same length
  // on the same line. An escaped backtick opens nothing. Per line, where the last run of each
  // length starts is noted once: a run looks ahead only when a later run of its length is there,
  // so every look ahead ends at its closer and what it read is code.
  const lastRun = new Map<number, number>();
  let noted = -1; // lastRun is for the line that ends here
  for (let i = 0; i < text.length; i++) {
    if (code[i]) continue;
    if (escapes(text, i, code)) i++;
    else if (text[i] === '`') {
      if (i > noted) {
        const newline = text.indexOf('\n', i);
        noted = newline === -1 ? text.length : newline;
        lastRun.clear();
        for (let k = i; k < noted; k++) {
          if (text[k] !== '`') continue;
          const start = k;
          while (text[k + 1] === '`') k++;
          lastRun.set(k + 1 - start, start);
        }
      }
      let run = 1;
      while (text[i + run] === '`') run++;
      if ((lastRun.get(run) as number) > i) {
        let close = i + run;
        for (;;) {
          while (text[close] !== '`') close++;
          let size = 1;
          while (text[close + size] === '`') size++;
          if (size === run) break;
          close += size;
        }
        code.fill(1, i, close + run);
        i = close + run - 1;
      } else i += run - 1;
    }
  }
  marked = { text, code };
  return code;
}

/** Where an address between angle brackets ends (`<1@evil.test>`), from its '<', or -1. */
function autolinkEnd(text: string, open: number): number {
  let k = open + 1;
  let named = false;
  while (k < text.length && !/[\s<>]/.test(text[k] as string)) {
    named ||= text[k] === ':' || text[k] === '@';
    k++;
  }
  return text[k] === '>' && named ? k + 1 : -1;
}

/**
 * HTML tags, comments and autolinks go; what stood between a pair of tags stays. A '<' that starts
 * a tag with no '>' after it goes alone: a page closes such a tag at its own next '>'.
 */
function removeTags(text: string): string {
  const code = codeMask(text);
  const out: string[] = [];
  let kept = 0; // text before this index is already in `out` or dropped
  let noMore = false; // no '>' is left in the text
  let noComment = false; // no '-->' is left in the text
  for (let i = 0; i < text.length; i++) {
    if (code[i] || text[i] !== '<') continue;
    let end = -1;
    if (!noComment && text.startsWith('<!--', i)) {
      const close = text.indexOf('-->', i + 4);
      if (close === -1) noComment = true;
      else end = close + 3;
    }
    if (end === -1 && TAG_START.test(text.slice(i, i + 2))) {
      // A tag, or an autolink with a scheme. It runs to the next '>', whatever is in between.
      const close = noMore ? -1 : text.indexOf('>', i + 1);
      if (close === -1) noMore = true;
      end = close === -1 ? i + 1 : close + 1;
    } else if (end === -1 && !noMore) {
      // An autolink that starts with no letter, such as an address: no space, and a ':' or '@'.
      end = autolinkEnd(text, i);
    }
    if (end === -1) continue;
    out.push(text.slice(kept, i));
    kept = end;
    i = end - 1;
  }
  out.push(text.slice(kept));
  return out.join('');
}

/**
 * Links, images and reference definitions go. A link keeps its text; an image goes whole, also the
 * shortcut form `![x]`; a definition goes with its line, and with the next line when its target
 * stands there. A target is dropped whatever it holds: any scheme, `//host`, a title.
 */
function removeLinks(text: string): string {
  const code = codeMask(text);
  const n = text.length;
  // For '[' and '(' the index of the bracket that closes it, or -1. Code and escaped marks are
  // no brackets. oneLine says a '[' and its ']' stand on the same line.
  const match = new Int32Array(n).fill(-1);
  const oneLine = new Uint8Array(n);
  const square: number[] = [];
  const round: number[] = [];
  const lineOf: number[] = [];
  for (let i = 0, lineNumber = 0; i < n; i++) {
    if (text[i] === '\n') lineNumber++;
    if (code[i]) continue;
    if (escapes(text, i, code)) i++;
    else if (text[i] === '[') {
      square.push(i);
      lineOf.push(lineNumber);
    } else if (text[i] === '(') round.push(i);
    else if (text[i] === ']' && square.length > 0) {
      const open = square.pop() as number;
      match[open] = i;
      oneLine[open] = lineOf.pop() === lineNumber ? 1 : 0;
    } else if (text[i] === ')' && round.length > 0) match[round.pop() as number] = i;
  }
  let lastParen = n; // no ')' at or after this index
  const targetEnd = (open: number): number => {
    if ((match[open] as number) !== -1) return match[open] as number;
    // Unbalanced: some renderers still take everything up to the next ')'.
    if (open >= lastParen) return -1;
    const close = text.indexOf(')', open + 1);
    if (close === -1) lastParen = open;
    return close;
  };
  /** Where the line of a definition's target ends, or -1 when nothing follows the colon. */
  const definitionEnd = (from: number): number => {
    let k = from;
    while (text[k] === ' ' || text[k] === '\t') k++;
    if (text[k] === '\n') {
      k++;
      while (text[k] === ' ' || text[k] === '\t' || text[k] === '>') k++;
    }
    if (k >= n || text[k] === '\n') return -1;
    const newline = text.indexOf('\n', k);
    return newline === -1 ? n : newline + 1;
  };

  // What is kept is written in runs: text[from, i) is read and not yet written.
  const done: string[] = [];
  let from = 0;
  const jump = new Int32Array(n).fill(-1); // at this ']' the text goes on there
  let prefix = true; // only quote marks, list marks and space so far on this line
  let i = 0;
  /** Writes what was read up to here and goes on at `next`, leaving out what lies between. */
  const skipTo = (next: number) => {
    done.push(text.slice(from, i));
    from = next;
    i = next;
    prefix = false;
  };
  while (i < n) {
    if ((jump[i] as number) !== -1) {
      skipTo(jump[i] as number);
      continue;
    }
    if (code[i]) {
      while (i < n && code[i]) i++;
      prefix = text[i - 1] === '\n';
      continue;
    }
    if (escapes(text, i, code)) {
      prefix = false;
      i += 2;
      continue;
    }
    const image = text[i] === '!' && text[i + 1] === '[' && !code[i + 1];
    const open = image ? i + 1 : i;
    const close = text[open] === '[' ? (match[open] as number) : -1;
    if (close !== -1) {
      const next = code[close + 1] ? '' : text[close + 1];
      let end = -1; // the last character of the target or the reference
      if (next === '(') end = targetEnd(close + 1);
      else if (next === '[') end = match[close + 1] as number;
      if (end !== -1 && !image) {
        // The label is read on as text, and at its ']' the target is skipped.
        jump[close] = end + 1;
        skipTo(open + 1);
        continue;
      }
      if (image) {
        skipTo((end === -1 ? close : end) + 1);
        continue;
      }
      const after = next === ':' && prefix ? definitionEnd(close + 2) : -1;
      if (after !== -1 && oneLine[open]) {
        // The whole line goes, its quote and list marks too: they are all this line holds so far.
        done.push(text.slice(from, Math.max(from, text.lastIndexOf('\n', i - 1) + 1)));
        from = after;
        i = after;
        continue;
      }
      // A label over several lines: it stays as text with no ']', and its target goes.
      if (after !== -1) jump[close] = after;
    }
    const character = text[i] as string;
    prefix = character === '\n' || (prefix && LINE_PREFIX.test(character));
    i++;
  }
  done.push(text.slice(from));
  return done.join('');
}

/** Addresses written out in prose go: any scheme, www. and mailto:. */
function removeUrls(text: string): string {
  const code = codeMask(text);
  const out: string[] = [];
  for (let i = 0; i < text.length; ) {
    let end = i;
    while (end < text.length && code[end] === code[i]) end++;
    const part = text.slice(i, end);
    out.push(code[i] ? part : removeAddresses(part));
    i = end;
  }
  return out.join('');
}

const pass = (text: string) => removeUrls(removeLinks(removeTags(text)));

/**
 * Whether the raw text holds anything a renderer could make a link, an image or a tag from. It
 * does not ask where code is: see the top of this file.
 */
function linkMark(text: string): boolean {
  if (text.includes('](') || text.includes('][') || text.includes('![') || text.includes(']:')) {
    return true;
  }
  if (addresses(text, true).length > 0) return true;
  for (let i = text.indexOf('<'); i !== -1; i = text.indexOf('<', i + 1)) {
    if (TAG_START.test(text.slice(i, i + 2)) || autolinkEnd(text, i) !== -1) return true;
  }
  return false;
}

/**
 * Every '<' that could start a tag or an autolink goes. The text is read from its end, because
 * what a '<' starts depends only on what is kept to its right: with one gone, the '<' before it
 * may start a tag or an address in its place (`<<a`, `<x<1@evil.test>`), and is judged on that.
 */
function dropTagStarts(text: string): string {
  const dropped: number[] = []; // from the end of the text to its start
  let next = ''; // the kept character to the right
  let closed = false; // the run of plain characters to the right ends at a '>'
  let named = false; // and it holds a ':' or '@'
  for (let i = text.length - 1; i >= 0; i--) {
    const character = text[i] as string;
    if (character === '<' && (TAG_START.test(`<${next}`) || (closed && named))) {
      dropped.push(i);
      continue;
    }
    if (character === '<' || character === '>' || /\s/.test(character)) {
      closed = character === '>';
      named = false;
    } else named ||= character === ':' || character === '@';
    next = character;
  }
  if (dropped.length === 0) return text;
  const out: string[] = [];
  let kept = 0;
  for (let k = dropped.length - 1; k >= 0; k--) {
    out.push(text.slice(kept, dropped[k]));
    kept = (dropped[k] as number) + 1;
  }
  out.push(text.slice(kept));
  return out.join('');
}

/**
 * The pairs `](`, `][`, `![` and `]:` are parted by taking out their first half: a ':' after a
 * ']' goes, and the ']' and '!' right before a '[', and the ']' right before a '('. A run of
 * these is read as one piece, so that what is left of it forms no new pair.
 */
function partPairs(text: string): string {
  const out: string[] = [];
  let kept = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== ']' && text[i] !== '!') continue;
    // The run of ']', '!' and ':' that starts here, without the colons that follow a ']'.
    const run: string[] = [];
    let end = i;
    for (; text[end] === ']' || text[end] === '!' || text[end] === ':'; end++) {
      if (text[end] !== ':' || run[run.length - 1] !== ']') run.push(text[end] as string);
    }
    const next = text[end];
    if (next === '[') while (run.length > 0 && run[run.length - 1] !== ':') run.pop();
    else if (next === '(') while (run[run.length - 1] === ']') run.pop();
    if (run.length < end - i) {
      out.push(text.slice(kept, i), run.join(''));
      kept = end;
    }
    i = end - 1;
  }
  out.push(text.slice(kept));
  return out.join('');
}

/**
 * Takes out what linkMark finds, wherever it stands. The order matters: dropping a '<' can join
 * the halves of an address, and dropping an address can join a ']' and a '(', never the other way
 * round. A text with no mark comes back as it is.
 */
const takeOutMarks = (text: string) => partPairs(removeAddresses(dropTagStarts(text)));

/**
 * The text without links and images. A Markdown link keeps its text and loses its target; images,
 * autolinks, reference definitions, HTML tags and comments, and bare URLs go. Nothing is tidied:
 * what stood around a removed piece stays as it was.
 *
 * Taking a piece out can bring two halves of a new link together (`[a]<b>(//host)`), so the text
 * is read again until a reading changes nothing, a few times at most. Whatever those readings
 * left, because they took it for code or ran out of turns, is then taken out by its marks alone:
 * the result never holds a link, an image or a tag, and hasLinkOrImage is false for it.
 */
export function stripLinksAndImages(text: string): string {
  // Most text: nothing below finds anything in it.
  if (!linkMark(text)) return text;
  try {
    let current = text;
    for (let i = 0; i < MAX_PASSES; i++) {
      const next = pass(current);
      if (next === current) break;
      current = next;
    }
    return takeOutMarks(current);
  } finally {
    marked = undefined; // no text is kept between calls
  }
}

/**
 * Whether the text holds anything stripLinksAndImages would remove: a link, an image, a tag or an
 * address, in prose or in code. The last check before model text is stored or written to a file.
 */
export function hasLinkOrImage(text: string): boolean {
  return linkMark(text);
}

// addsLinkMark: what an edit brings in. Each mark linkMark finds has an extent, the piece of raw
// text a renderer could read its target or its tag from. The extents, each read from the raw text
// alone, with no thought for where code is:
// - an address: from where it starts through the last character before the next whitespace, `<`
//   or `>`, without the full stop, comma, quote, closing bracket or backtick a sentence ends it
//   with. A bracket or a backtick in its middle does not end it: the app's parser reads an
//   address through them, so `https://app.test`@evil.test/x` is one piece. An address has no
//   extent of its own only when the extent of another mark holds all of it, to that same end;
// - a `<` that starts a tag or an autolink: through the `>` that closes it as a browser reads a
//   tag, or to the end of the text when there is none. A `>` inside a quoted attribute value
//   closes nothing, and neither does one that starts a line: a block quote takes that one away
//   before the tag is read. `<script` and `<style` run through their closing tag: what stands
//   between is code for the page, not text;
// - `](`: through the `)` that matches its `(`, nested parentheses counted, on whatever line it
//   stands. When readers may disagree on which `)` that is (a backslash, an address in angle
//   brackets, a title left open, a `>` that starts a line, parentheses that do not match),
//   through the last `)` of the paragraph, and to the paragraph's end when it holds none;
// - `]:`: through the end of the line its address stands on, which is the next line when nothing
//   follows the colon, and through the line after that when it starts with a title;
// - `![`: from the `!` through the `]` that matches, and through the `(...)` or `[...]` right
//   after it;
// - `][`: from the `[` that matches the `]` through the `]` that matches the `[`.
// A paragraph ends at a blank line. Brackets with no partner run to the paragraph's start or end.

/** Whether the paragraph ends at this newline: the next line is blank, or there is none. */
function endsParagraph(text: string, at: number): boolean {
  if (text[at] !== '\n') return false;
  let k = at + 1;
  while (text[k] === ' ' || text[k] === '\t' || text[k] === '\r') k++;
  return k >= text.length || text[k] === '\n';
}

/**
 * Where the address at text[from, matched) stops, and where its extent ends. It stops at the
 * next whitespace, `<` or `>`, wherever the stripper's own match ended: the app's parser reads a
 * bare address that far. The extent ends before the full stop, comma, quote, bracket or backtick
 * a sentence puts after an address, which is no part of it.
 */
function addressEnd(text: string, from: number, matched: number): [stop: number, end: number] {
  let stop = matched;
  while (stop < text.length && !/[\s<>]/.test(text[stop] as string)) stop++;
  let end = stop;
  while (end > from + 1 && /[.,;:!?'")\]}>*`]/.test(text[end - 1] as string)) end--;
  return [stop, end];
}

/** For an address no other extent holds: on past `<` and `>` to the next whitespace, trimmed as addressEnd trims. */
function looseEnd(text: string, from: number, stop: number): number {
  let end = stop;
  while (end < text.length && !/\s/.test(text[end] as string)) end++;
  while (end > from + 1 && /[.,;:!?'")\]}>*`]/.test(text[end - 1] as string)) end--;
  return end;
}

const CODE_ELEMENT = /^<(script|style)(?=[\s/>])/i;

/**
 * Where the tag that starts at this '<' closes, read the way a browser reads a tag: a quote opens
 * an attribute value only right after '=', and a '>' inside one closes nothing. What is no tag to
 * a browser (`<!`, `<?`, an address) closes at the next '>'. With none, the text's end.
 */
function tagClose(text: string, open: number): number {
  const n = text.length;
  const from = text[open + 1] === '/' ? open + 2 : open + 1;
  const tag = /[a-zA-Z]/.test(text[from] ?? '');
  // '' is a name (the tag's or an attribute's), '=' the place before a value, 'v' a value with no
  // quotes, and a quote mark the inside of a value in those quotes.
  let state = '';
  let inTagName = true; // in the tag's own name an '=' is a letter like any other
  let named = false; // an attribute name stands before this place: an '=' after it starts a value
  let lineStart = false; // only spaces, tabs and '>' so far on this line
  for (let k = from; k < n; k++) {
    const c = text[k] as string;
    const space = c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
    // A '>' that starts a line may be the mark of a block quote, which a renderer takes away
    // before it reads the tag: the tag does not close there, and the mark is no part of it.
    if (c === '\n' || c === '\r') lineStart = true;
    else if (lineStart && c === '>') continue;
    else if (c !== ' ' && c !== '\t') lineStart = false;
    if (state === '"' || state === "'") {
      if (c !== state) continue;
      state = '';
      named = false;
    } else if (c === '>') return k + 1;
    else if (!tag) continue;
    else if (state === '=') {
      if (c === '"' || c === "'") state = c;
      else if (!space) state = 'v';
    } else if (state === 'v') {
      if (!space) continue;
      state = '';
      named = false;
    } else if (inTagName) inTagName = !space && c !== '/';
    else if (c === '=' && named) state = '=';
    else if (c === '/') named = false;
    else if (!space) named = true;
  }
  return n;
}

/** Where the extent of the '<' at `open` ends: its tag, and for `<script` and `<style` their code. */
function tagEnd(text: string, open: number): number {
  const end = tagClose(text, open);
  const element = CODE_ELEMENT.exec(text.slice(open, open + 8))?.[1];
  if (!element || end === text.length) return end;
  // Everything up to the closing tag is code for the page: one piece with its tag.
  const closing = new RegExp(`</${element}(?=[\\s/>])`, 'gi');
  closing.lastIndex = end;
  const close = closing.exec(text);
  return close ? tagClose(text, close.index) : text.length;
}

/**
 * Where the extent of the `](` whose '(' stands at `open` ends, and how far the text was read to
 * know: see the list above.
 */
function targetEnd(text: string, open: number): [end: number, read: number] {
  let depth = 0;
  let last = -1; // the last ')' read
  let sure = true; // every reader closes this '(' at the ')' that matches it
  let titleOpen = false; // the last quote mark read stands after whitespace: it may open a title
  let leading = true; // nothing but whitespace since the '('
  let lineStart = false; // only spaces, tabs and '>' so far on this line
  let k = open;
  for (; k < text.length && !endsParagraph(text, k); k++) {
    const c = text[k] as string;
    // A '>' that starts a line may be the mark of a block quote: a renderer reads on without it.
    if (c === '\n' || c === '\r') lineStart = true;
    else if (lineStart && c === '>') {
      sure = false;
      continue;
    } else if (c !== ' ' && c !== '\t') lineStart = false;
    if (c === '(') depth++;
    else if (c === ')') {
      last = k;
      if (--depth > 0) continue;
      if (sure && !titleOpen) return [k + 1, k + 1];
      sure = false;
    } else if (c === '\\' || (c === '<' && leading)) sure = false;
    else if (c === '"' || c === "'") titleOpen = /\s/.test(text[k - 1] as string);
    if (k > open && !/\s/.test(c)) leading = false;
  }
  return [last === -1 ? k : last + 1, k];
}

/** Past the ']' that matches the '[' at `open`, or the end of its paragraph. */
function bracketEnd(text: string, open: number): number {
  let depth = 0;
  let k = open;
  for (; k < text.length && !endsParagraph(text, k); k++) {
    if (text[k] === '[') depth++;
    else if (text[k] === ']' && --depth === 0) return k + 1;
  }
  return k;
}

/** The '[' that matches the ']' at `close`, or the start of its paragraph. */
function bracketStart(text: string, close: number): number {
  let depth = 0;
  for (let k = close; k >= 0; k--) {
    if (text[k] === ']') depth++;
    else if (text[k] === '[' && --depth === 0) return k;
    else if (text[k] === '\n') {
      let before = k - 1;
      while (text[before] === ' ' || text[before] === '\t' || text[before] === '\r') before--;
      if (before < 0 || text[before] === '\n') return k + 1;
    }
  }
  return 0;
}

/** Where the extent of the `]:` whose ':' stands at `colon` ends. */
function definitionEnd(text: string, colon: number): number {
  const lineEnd = (from: number) => {
    const newline = text.indexOf('\n', from);
    return newline === -1 ? text.length : newline;
  };
  let end = lineEnd(colon + 1);
  // Nothing after the colon: the address may stand on the next line, unless that line is blank.
  if (end < text.length && text.slice(colon + 1, end).trim() === '') {
    const next = lineEnd(end + 1);
    if (text.slice(end + 1, next).trim() === '') return end;
    end = next;
  }
  // A title may stand alone on the line after the address, behind quote marks of its own.
  let k = end + 1;
  while (text[k] === ' ' || text[k] === '\t' || text[k] === '>') k++;
  if (end < text.length && (text[k] === '"' || text[k] === "'" || text[k] === '(')) {
    end = lineEnd(k);
  }
  return end;
}

/**
 * The extent of every mark in the text, as a set of exact strings, or null when reading them
 * costs more than 16 times the text's length: marks whose extents overlap that much are not
 * weighed one by one.
 */
function markExtents(text: string): Set<string> | null {
  const extents = new Set<string>();
  const spans: [from: number, to: number][] = [];
  let room = 16 * text.length + 10_000;
  /** Notes text[from, to), read up to `read`. False when there is no room left to read more. */
  const add = (from: number, to: number, read = to): boolean => {
    room -= read - from;
    spans.push([from, to]);
    extents.add(text.slice(from, to));
    return room >= 0;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    let ok = true;
    if (c === '<') {
      if (TAG_START.test(`<${next ?? ''}`) || autolinkEnd(text, i) !== -1) {
        ok = add(i, tagEnd(text, i));
      }
    } else if (c === '!' && next === '[') {
      let end = bracketEnd(text, i + 1);
      let read = end;
      if (text[end - 1] === ']' && text[end] === '(') [end, read] = targetEnd(text, end);
      else if (text[end - 1] === ']' && text[end] === '[') read = end = bracketEnd(text, end);
      ok = add(i, end, read);
    } else if (c === ']' && next === '(') ok = add(i, ...targetEnd(text, i + 1));
    else if (c === ']' && next === ':') ok = add(i, definitionEnd(text, i + 1));
    else if (c === ']' && next === '[') ok = add(bracketStart(text, i), bracketEnd(text, i + 1));
    if (!ok) return null;
  }
  // Addresses last: one that lies inside the extent of another mark, up to its own end, is held
  // by that extent. One that runs on past it is weighed alone: with the `[` of a link deleted,
  // `](https://app.test)@evil.test/x` keeps its `](...)` extent and the address reads on.
  spans.sort((a, b) => a[0] - b[0]);
  const found = addresses(text);
  let reach = 0; // how far the extents that start at or before this address run
  let seen = 0;
  // Addresses with no whitespace between them stop at the same place: it is read once for all of
  // them, so a long run of addresses inside one extent costs its length and no more.
  let stop = -1;
  let end = 0;
  for (let k = 0; k < found.length; k += 2) {
    const from = found[k] as number;
    const matched = found[k + 1] as number;
    for (; seen < spans.length && (spans[seen] as [number, number])[0] <= from; seen++) {
      reach = Math.max(reach, (spans[seen] as [number, number])[1]);
    }
    if (matched > stop) [stop, end] = addressEnd(text, from, matched);
    const until = Math.max(end, from + 1);
    if (reach >= until) continue;
    // No other extent holds it: what is put right after it, past a `<` or `>`, is part of it.
    if (!add(from, Math.max(until, looseEnd(text, from, stop)))) return null;
  }
  return extents;
}

/**
 * Whether `after` holds a mark that `before` does not hold, written the same way: the check for
 * an edit of a text a person wrote, where hasLinkOrImage would refuse every text that has a link
 * or a `<placeholder>` in it already.
 *
 * It compares extents (the list above) as exact strings, with set semantics: a mark of `before`
 * adds nothing however often `after` repeats it, and a mark whose extent differs by one character
 * is new. Marks are not counted and lines are not compared: a count lets a changed target through,
 * and a line lets a tag through whose `<img` and `src=` stand on two lines.
 *
 * What it promises: when it answers false, every link target, image source and raw HTML tag a
 * CommonMark renderer (linkify off) or the app's own parser makes from `after` occurs in `before`
 * as written. A tag that runs over several lines is compared without the quote marks and the
 * indent at the start of its lines, which a renderer takes away, and a bare address the app links
 * without the `*`, `}` or backtick at its end.
 *
 * It is as blind to code as hasLinkOrImage, and that has a cost that is accepted: an edit that
 * adds `ssh <host>` or `m[i][j]` to a text that does not hold them answers true, and so does one
 * that changes anything inside an extent, such as the words of a `<placeholder with words>`. An
 * edit that keeps them as they are answers false. It also answers true for a text whose marks
 * overlap so much that reading their extents would take too long.
 *
 * What it does not weigh: the words between a pair of tags and the label of a link are text, and
 * may change (the label of an image is part of its extent). A bare domain is no mark here either
 * (see the top of this file).
 */
export function addsLinkMark(before: string, after: string): boolean {
  if (!linkMark(after)) return false;
  const added = markExtents(after);
  if (added === null) return true;
  const held = linkMark(before) ? markExtents(before) : new Set<string>();
  if (held === null) return true;
  for (const extent of added) if (!held.has(extent)) return true;
  return false;
}
