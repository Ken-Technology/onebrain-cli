import type { Pattern } from './detector.ts';

/**
 * gitleaks' generic prefix: up to 50 characters of a name before the keyword (`my_cohere` in
 * `my_cohere_key=...`). 100 rules start with it, 5 of them twice, the second time inside a group.
 */
const LEAD = '[\\w.-]{0,50}?';
const DOUBLED = `${LEAD}(?:${LEAD}`;

/**
 * A rule's pattern as it is searched: one part per alternative of the pattern (a `|` outside
 * every group), each the whole pattern with the other alternatives switched off by `(?!)`, so the
 * groups keep their numbers, and with its own alternative's generic prefix taken off. `lead` is
 * how many characters that prefix took: 50, 100 for a doubled one, 0 for none.
 *
 * Why. In a run of word characters (base64, a minified bundle, a long id) the prefix makes the
 * engine try every length from 0 to 50 at every position, and 51 x 51 for a doubled one, before
 * the keyword fails: on a real 7 MB session line one doubled rule took over a minute. Without the
 * prefix the search is for the keyword itself.
 *
 * Why the matches stay the same. Take one alternative `[\w.-]{0,50}?R`. Searched from p, it
 * matches at the first s >= p where some u in [s, s + 50] has R matching at u with only `[\w.-]`
 * in [s, u). Let u0 be the first place at or after p where R matches. No match starts after u0
 * (s = u0 itself matches), and none starts before s0 = max(p, u0 - 50, the start of the `[\w.-]`
 * run that ends at u0): from there no place R matches is in reach. So the match starts at s0, and
 * since the lazy prefix takes the shortest length that works and R matches nowhere in [s0, u0), it
 * is R's match at u0 from s0 on: the same end, the same groups (the prefix has none). The doubled
 * prefix (`[\w.-]{0,50}?(?:[\w.-]{0,50}?R1)R2`, with no `|` in the group and no quantifier
 * after it, so the group is taken exactly once) is the same with 100: two lazy runs of the same
 * characters, of up to 50 each, reach exactly the places up to 100 away, and the first R1R2 match
 * at u0 is the one either order of trying finds. Any other doubled prefix is searched whole: with
 * `)?` the group may be skipped and the reach is 50 (DEV-14302). With alternatives, the
 * pattern matches at the first place any of them does, and there the first alternative that
 * matches: so the earliest start of the parts wins, and on a tie the part listed first. The next
 * search starts at the match's end in both, one further on after an empty match.
 */
export type Scanner = { parts: { regex: RegExp; lead: number }[] };

/** A match as matchAll gives it, with the whole match as [start, end) of the text. */
export type Hit = { m: RegExpExecArray; start: number; end: number };

export function scanner({ source, flags }: Pattern): Scanner {
  const alternatives = splitBars(unrollOpenRepeats(source));
  const stripped = alternatives.map(stripLead);
  return {
    parts: stripped.map(({ body, lead }, i) => ({
      regex: new RegExp(
        alternatives.length === 1
          ? body
          : alternatives.map((other, j) => (j === i ? body : `(?!)${other}`)).join('|'),
        `${flags}dg`,
      ),
      lead,
    })),
  };
}

/**
 * Every match of the scanner's pattern in the text, in order: the ones text.matchAll(new
 * RegExp(pattern.source, pattern.flags + 'dg')) gives, each with its groups and its whole span.
 */
export function* scan(text: string, { parts }: Scanner): Generator<Hit> {
  // Each part's first match at or after the last search's start; null once it has none left.
  const next: (RegExpExecArray | null | undefined)[] = parts.map(() => undefined);
  let from = 0;
  while (from <= text.length) {
    let best: Hit | null = null;
    for (const [i, { regex, lead }] of parts.entries()) {
      let m = next[i];
      if (m === undefined || (m !== null && m.index < from)) {
        regex.lastIndex = from;
        m = regex.exec(text);
        next[i] = m;
      }
      if (m === null) continue;
      let start = m.index;
      const limit = Math.max(from, m.index - lead);
      while (start > limit && isNamePart(text.charCodeAt(start - 1))) start -= 1;
      if (best === null || start < best.start) best = { m, start, end: m.index + m[0].length };
    }
    if (best === null) return;
    yield best;
    from = best.end > best.start ? best.end : best.end + 1;
  }
}

/**
 * The pattern with each open repeat of a class, `[...]{n,}` or `[...]{n,}?`, written as the
 * class n times and then the class any number of times: `[...]{n}[...]*`, or `*?` for a lazy one.
 *
 * Why. V8's regex engine writes out a repeat of up to three, but keeps a count for `{4,}` and
 * longer and pushes one backtrack entry a character, so on one run of a few million characters
 * it runs out of stack and redact throws RangeError (DEV-17491: `password=` and 8 MB of one
 * letter, through generic-api-key's `{11,}`). It runs `*` with no count and no entry a character.
 *
 * Why the matches stay the same. Both forms take n characters of the class, then as many more as
 * they can (or as few, for a lazy one), giving back one at a time when what follows fails: the
 * same lengths in the same order. A class holds no group, so the groups keep their numbers.
 * Only a repeat of a class is written out: rules.json has no other open repeat, and a test holds
 * that no compiled pattern keeps one.
 */
export function unrollOpenRepeats(source: string): string {
  let out = '';
  let from = 0;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') i += 1;
    else if (c === '[') {
      const end = classEnd(source, i);
      const open = /^\{(\d+),\}(\??)/.exec(source.slice(end + 1));
      if (open) {
        out += `${source.slice(from, end + 1)}{${open[1]}}${source.slice(i, end + 1)}*${open[2]}`;
        from = end + 1 + open[0].length;
      }
      i = end; // what follows is the quantifier: digits, `,`, `}` and `?`
    }
  }
  return out + source.slice(from);
}

/**
 * An allowlist pattern for test(), with a run of a class that opens an alternative, `[...]*` or
 * `[...]*?`, taken off: from each alternative of the pattern, and of a `(?:...)` group that opens
 * one and is taken once.
 *
 * Why. generic-api-key's match allowlist holds `[a-zA-Z0-9-]*?[aA][pP][iI][a-zA-Z0-9-]*?:...`.
 * V8 tries it from every place of a run of those characters and reads to the run's end from each:
 * on one token of 40,000 letters and digits a test took 2 seconds, on a few MB hours (DEV-17491).
 *
 * Why test() gives the same answer. The run may be empty, so where the alternative matches with
 * the run, the rest matches where the run ends, and where the rest matches, the alternative
 * matches with an empty run. A group taken once, opening its alternative, starts where it does.
 */
export function withoutLeadingRuns(source: string): string {
  return splitBars(source).map(dropRuns).join('|');
}

function dropRuns(alternative: string): string {
  let rest = alternative;
  for (;;) {
    if (rest.startsWith('[')) {
      const end = classEnd(rest, 0);
      const run = /^\*\??/.exec(rest.slice(end + 1));
      if (!run) return rest;
      rest = rest.slice(end + 1 + run[0].length);
    } else if (rest.startsWith('(?:')) {
      const close = groupEnd(rest);
      // A quantifier after the group takes it again later in the match: kept as it is.
      if (close < 0 || /^[?*+{]/.test(rest.slice(close + 1))) return rest;
      return `(?:${withoutLeadingRuns(rest.slice(3, close))}${rest.slice(close)}`;
    } else {
      return rest;
    }
  }
}

/** The alternative without its generic prefix, and how many characters the prefix took. */
function stripLead(alternative: string): { body: string; lead: number } {
  if (alternative.startsWith(DOUBLED)) {
    const body = `(?:${alternative.slice(DOUBLED.length)}`;
    const close = groupEnd(body);
    // A quantifier after the group lets the search skip or repeat it: searched whole.
    if (
      close > 0 &&
      !/^[?*+{]/.test(body.slice(close + 1)) &&
      splitBars(body.slice(3, close)).length === 1
    ) {
      return { body, lead: 100 };
    }
  } else if (alternative.startsWith(LEAD)) {
    return { body: alternative.slice(LEAD.length), lead: 50 };
  }
  return { body: alternative, lead: 0 };
}

/**
 * Whether a UTF-16 unit is one of `[\w.-]`: ASCII letters, digits, `_`, `.` and `-`. With the
 * `i` flag and no `u` flag the class is the same (no non-ASCII unit folds into it).
 */
function isNamePart(c: number): boolean {
  return (
    (c >= 0x61 && c <= 0x7a) ||
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x30 && c <= 0x39) ||
    c === 0x5f ||
    c === 0x2e ||
    c === 0x2d
  );
}

/** A pattern's alternatives: its text cut at each `|` outside every group and class. */
function splitBars(source: string): string[] {
  const alternatives: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') i += 1;
    else if (c === '[') i = classEnd(source, i);
    else if (c === '(') depth += 1;
    else if (c === ')') depth -= 1;
    else if (c === '|' && depth === 0) {
      alternatives.push(source.slice(from, i));
      from = i + 1;
    }
  }
  alternatives.push(source.slice(from));
  return alternatives;
}

/** Where the group that opens at 0 closes, or -1. */
function groupEnd(source: string): number {
  let depth = 0;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') i += 1;
    else if (c === '[') i = classEnd(source, i);
    else if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** The `]` that ends the class opened at `at`: without the `u` or `v` flag a `[` inside is a character. */
function classEnd(source: string, at: number): number {
  for (let i = at + 1; i < source.length; i++) {
    if (source[i] === '\\') i += 1;
    else if (source[i] === ']') return i;
  }
  return source.length;
}
