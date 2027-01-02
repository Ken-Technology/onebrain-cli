// What a board text is found by, for messages, summaries and queries alike. Postgres stems plain English
// words only: it keeps "src/billing.ts" whole, drops <tags> and reads some commit hashes as numbers, so both
// words and names are made here and nowhere else.

const LETTER = String.raw`\p{L}\p{N}\p{M}`;
const MARK = String.raw`_\-./\\#:@$`;
/** Runs of letters and digits, with the marks between them. */
const NAME = new RegExp(`[${LETTER}]+(?:[${MARK}]+[${LETTER}]+)*`, 'gu');
const MARKS = new RegExp(`[${MARK}]+`, 'u');
// chargeCustomer, HTTPServer and S3Bucket have one, and PRs, URLs and 10MB have none.
export const HUMP = /(?<=\p{Ll})(?=\p{Lu})|(?<=[\p{Lu}\p{N}])(?=\p{Lu}\p{Ll}{2})/u;
const DIGIT = /\p{N}/u;
/** Most words of a text: nothing in them to take apart. */
const SMALL = /^[a-z]+$/;

/** Letters that are not a plain one with an accent. */
const PLAIN: Record<string, string> = {
  ...{ ß: 'ss', ẞ: 'SS', æ: 'ae', Æ: 'AE', œ: 'oe', Œ: 'OE', ø: 'o', Ø: 'O' },
  ...{ ł: 'l', Ł: 'L', đ: 'd', Đ: 'D', ı: 'i' },
};
const NOT_PLAIN = new RegExp(`[${Object.keys(PLAIN).join('')}]`, 'g');
/** A text without its accents: `cafe` is how both "café" and "cafe" are kept and asked for. */
export const plain = (text: string): string =>
  text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .replace(NOT_PLAIN, (letter) => PLAIN[letter] as string);

/** The names in a text without accents, each as the pieces between its marks. "Billing" is one of one piece. */
export const namesIn = (text: string): { at: number; name: string; pieces: string[] }[] =>
  Array.from(text.matchAll(NAME), ({ 0: name, index }) => ({
    at: index,
    name,
    pieces: name.split(MARKS),
  }));

// Longer than any name somebody types, and far below what the index takes.
const LONGEST = 128;
/**
 * A name is kept as its neighbours (src/billing.ts as `src-billing` and `billing-ts`), so any part typed with
 * any marks finds it, and "dev-3" is not a "3".
 */
export const pairsOf = (pieces: string[]): string[] =>
  pieces.slice(1).map((piece, i) => exact(`${pieces[i]}-${piece}`));
/** A name as the index has it. A word is cut the same way before Postgres makes its stem. */
export const exact = (name: string): string => name.toLowerCase().slice(0, LONGEST);
/** Whether a piece of a name is a word that has a stem: 0a1b2c3d4 has none. */
export const isWord = (piece: string): boolean => !DIGIT.test(piece);

/** What a text is found by, each once: words, which Postgres makes the stems of, and names as they are. */
export function wordsAndNames(text: string): { words: string[]; names: string[] } {
  const words = new Set<string>();
  const names = new Set<string>();
  for (const { pieces } of namesIn(plain(text))) {
    for (const piece of pieces) {
      const parts = SMALL.test(piece) ? [piece] : new Set([piece, ...piece.split(HUMP)]);
      for (const part of parts) {
        (isWord(part) ? words : names).add(exact(part));
      }
    }
    for (const pair of pairsOf(pieces)) names.add(pair);
  }
  return { words: [...words], names: [...names] };
}
