/** What an erased term becomes wherever it stood. */
export const ERASED_MASK = '[erased]';

// An escape right before a match: \n and the like, as JSON has a line break, or %3D and \u003c, which
// stand for a character that ends a word (the hex numbers are all of those). Its last character is no
// part of the word after it.
const ESCAPE =
  '(?:\\\\[bfnrt]|(?:%|\\\\u00)(?:[01][\\da-f]|2[0-46-9acf]|3[a-f]|40|5[b-e]|60|7[b-f]))';
// Before a match: such an escape, or no letter, digit, _, %, + or - (part of the same word or
// address), and no letter or digit followed by a dot (mary.jane@example.com is another address).
// After it: no letter, digit, _ or -, and no dot followed by a letter or digit (jane@example.com.au).
const BEFORE = `(?:(?<=${ESCAPE})|(?<![\\p{L}\\p{N}_%+-])(?<![\\p{L}\\p{N}]\\.))`;
const AFTER = '(?![\\p{L}\\p{N}_-])(?!\\.[\\p{L}\\p{N}])';

/** The words of a term, each character for itself, but for @ and + also as a link spells them. */
const wordsOf = (term: string): string[] =>
  term
    .trim()
    .split(/\s+/u)
    .map((word) =>
      word
        .replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
        .replaceAll('@', '(?:@|%40)')
        .replaceAll('\\+', '(?:\\+|%2B)'),
    );

/**
 * Case-insensitive; each run of whitespace in the term matches any run of whitespace, its characters stand
 * for themselves, and only a whole word or address matches. Global: use it with holdsTerm, maskTerm and
 * maskJson only.
 */
export function termPattern(term: string): RegExp {
  const words = wordsOf(term).join('\\s+');
  // The words first, and what stands before them only where they are found: 70 times faster over a long
  // text than a pattern that starts with BEFORE.
  return new RegExp(`${words}(?<=${BEFORE}${words})${AFTER}`, 'giu');
}

/**
 * For a text that is a name itself (a branch, a repository): it has no spaces, so the term also matches
 * inside a word, with anything but a letter or digit, or nothing, between its words: fix/jane-doe-signature,
 * xJaneDoe.
 */
export function namePattern(term: string): RegExp {
  return new RegExp(wordsOf(term).join('[^\\p{L}\\p{N}]*'), 'giu');
}

/** Whether `text` holds the term. `search` ignores the pattern's lastIndex, so any call answers the same. */
export function holdsTerm(text: string, pattern: RegExp): boolean {
  return text.search(pattern) !== -1;
}

/** `text` with each match replaced by ERASED_MASK, and how many there were. */
export function maskTerm(text: string, pattern: RegExp): { text: string; count: number } {
  let count = 0;
  const masked = text.replace(pattern, () => {
    count += 1;
    return ERASED_MASK;
  });
  return { text: masked, count };
}

/** A JSON value with every string in it masked, keys and other values as they were. */
export function maskJson(value: unknown, pattern: RegExp): { value: unknown; count: number } {
  let count = 0;
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const masked = maskTerm(node, pattern);
      count += masked.count;
      return masked.text;
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node).map(([key, item]) => [key, walk(item)]));
    }
    return node;
  };
  return { value: walk(value), count };
}
