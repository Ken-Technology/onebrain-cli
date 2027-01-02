// Writes packages/sdk/src/look-alikes.ts and packages/sdk/test/look-alikes-list.ts from two files
// of one version of Unicode: `node scripts/messages/look-alikes.ts <confusables.txt>
// <UnicodeData.txt>`, from https://www.unicode.org/Public/<version>/security/confusables.txt, its
// list of the signs that are taken for each other, and
// https://www.unicode.org/Public/<version>/ucd/UnicodeData.txt, which says what each sign is. So
// the tables do not depend on which Unicode this Node knows. Run it again for a new version, and
// `pnpm biome check --write` on the two files.
//
// The first file is what tags.ts reads. The second is for its test: every sign of the list that
// stands for one of our letters, and those among them that have no row, each with the reason.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The letters that One Brain's own words for a sender and its tags are spelled with (tags.ts). */
const LETTERS = 'abcdefghimnoprstuy';
/** The plain signs that tags.ts already takes for a letter: what looks like one of these looks like it. */
const STANDS_FOR: Record<string, string> = {
  a: '4@',
  b: '8',
  e: '3',
  g: '9',
  i: '1l|',
  o: '0',
  s: '5$',
};
/**
 * What the first table of tags.ts reads as another letter than Unicode does, with that letter: the
 * Cyrillic ghe with a stroke is an f there, and an r with a stroke to Unicode. NFKD's reading of a
 * sign is worked out below.
 */
const FIRST_TABLE: Record<string, string> = { '\u0493': 'f' };

const [listFile, dataFile] = process.argv.slice(2);
if (!listFile || !dataFile) {
  throw new Error(
    'Usage: node scripts/messages/look-alikes.ts <confusables.txt> <UnicodeData.txt>',
  );
}
const signsOf = (numbers: string) =>
  String.fromCodePoint(...numbers.split(/\s+/).map((hex) => Number.parseInt(hex, 16)));

/** Of each sign: its kind (L a letter, N a digit, M a mark), what it is made of, its small letter. */
const kinds = new Map<string, string>();
const parts = new Map<string, string>();
const small = new Map<string, string>();
let first = 0;
for (const line of readFileSync(dataFile, 'utf8').split('\n')) {
  const [hex, name = '', kind = '', , , made = '', , , , , , , , lower = ''] = line.split(';');
  if (!hex) continue;
  const number = Number.parseInt(hex, 16);
  // A block of signs that the file names by its first and its last one.
  if (name.endsWith(', First>')) first = number;
  for (let one = name.endsWith(', Last>') ? first : number; one <= number; one++) {
    kinds.set(String.fromCodePoint(one), kind);
  }
  const of = made.replace(/^<[^>]*>\s*/, '');
  if (of) parts.set(String.fromCodePoint(number), signsOf(of));
  if (lower) small.set(String.fromCodePoint(number), signsOf(lower));
}
const kindOf = (sign: string) => (kinds.get(sign) ?? 'Cn')[0] as string;
const noMarks = (signs: string) =>
  signs.replace(/./gsu, (sign) => (kindOf(sign) === 'M' ? '' : sign));
/** A sign as NFKD has it, without its marks. */
const apart = (signs: string): string =>
  noMarks(
    [...signs].map((sign) => (parts.has(sign) ? apart(parts.get(sign) ?? '') : sign)).join(''),
  );

const list = readFileSync(listFile, 'utf8');
/** What the list says a sign is taken for. It names one for each sign, the last of a chain. */
const takenFor = new Map<string, string>();
for (const line of list.split('\n')) {
  const [from, to] = (line.split('#')[0] ?? '').split(';').map((part) => part.trim());
  if (from && to && !from.includes(' ')) takenFor.set(signsOf(from), signsOf(to));
}
const itself = (sign: string) => takenFor.get(sign) ?? sign;

/** Every sign of the list that stands for one of our letters: the letter, and the plain sign it looks like. */
const all = new Map<string, { letter: string; plain: string }>();
for (const letter of LETTERS) {
  // The list takes a capital I for a small l, and a small m for "rn". A letter with a mark through
  // it or on it counts as the letter, as NFKD has it for ours. The letter last: what looks like
  // an O and a 0 at once looks like the letter.
  for (const plain of `${STANDS_FOR[letter] ?? ''}${letter}${letter.toUpperCase()}`) {
    for (const [sign, target] of takenFor) {
      if (sign > '\x7f' && noMarks(target) === itself(plain)) all.set(sign, { letter, plain });
    }
  }
}
/** The plain signs that are read as a letter, each with that letter. */
const readAs = new Map<string, string>();
for (const letter of LETTERS) {
  for (const plain of `${letter}${letter.toUpperCase()}${STANDS_FOR[letter] ?? ''}`) {
    readAs.set(plain, letter);
  }
}
const digitOf = (letter: string) => /\d/.exec(STANDS_FOR[letter] ?? '')?.[0];

/** The rows of the table: a letter of another script under our letter, a digit under our digit for it. */
const rows = new Map<string, string[]>();
/** A second reading of a sign: the plain sign, and the signs that are read as it then. */
const also = new Map<string, string[]>();
/** The signs that have no row, by the reason. */
const left: Record<string, string[]> = { nfkd: [], marks: [], readOtherwise: [], symbols: [] };
const put = (map: Map<string, string[]>, key: string, sign: string) =>
  map.set(key, [...(map.get(key) ?? []), sign]);

// First where each sign would stand, then which of them NFKD already reads.
const place = new Map<string, string>();
for (const [sign, { letter }] of all) {
  const kind = kindOf(sign);
  // A digit under our digit for the letter, so it stays a digit; under the letter where we have none.
  if (kind === 'L') place.set(sign, letter);
  else if (kind === 'N') place.set(sign, digitOf(letter) ?? letter);
}
/** The letter that tags.ts reads a sign as without its row: by NFKD, as it is or as its small letter. */
const readBefore = (sign: string): string | undefined => {
  const made = apart(sign);
  if (made === sign) return undefined;
  const plain = readAs.get(made) ?? place.get(made) ?? place.get(small.get(made) ?? made);
  return plain === undefined ? undefined : (readAs.get(plain) ?? plain);
};
for (const [sign, { letter, plain }] of all) {
  const kind = kindOf(sign);
  const before = FIRST_TABLE[sign] ?? readBefore(sign);
  if (kind === 'M') {
    // Nobody sees a mark between two letters, and a name is said with it: read both ways.
    left.marks?.push(sign);
    put(also, /\d/.test(plain) ? plain : letter, sign);
  } else if (before === letter) {
    // No row where NFKD already makes the letter of the sign: the wide and the mathematical forms.
    left.nfkd?.push(sign);
  } else if (!place.has(sign)) {
    left.symbols?.push(sign);
  } else if (before !== undefined) {
    // Read as another letter of ours until now, the long s as the s that NFKD makes of it: it
    // keeps that reading, so what was found is found still, and gets the list's as its second.
    left.readOtherwise?.push(sign);
    put(also, place.get(sign) as string, sign);
  } else {
    put(rows, place.get(sign) as string, sign);
  }
}

const version = /^# Version: (.*)$/m.exec(list)?.[1];
const date = /^# Date: ([^,]*)/m.exec(list)?.[1];
const numbers = (signs: string[]) =>
  signs
    .map((sign) => sign.codePointAt(0) as number)
    .sort((a, b) => a - b)
    .map((number) => number.toString(16))
    .join(' ');
const table = (map: Map<string, string[]> | [string, string[]][]) =>
  [...map]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, signs]) => `  ${key}: '${numbers(signs)}',`)
    .join('\n');
const count = (map: Map<string, string[]>) =>
  [...map.values()].reduce((sum, signs) => sum + signs.length, 0);
const byLetter = new Map<string, string[]>();
for (const [sign, { letter }] of all) put(byLetter, letter, sign);

const root = join(import.meta.dirname, '..', '..');
writeFileSync(
  join(root, 'packages/sdk/src/look-alikes.ts'),
  `/**
 * The letters and digits of other scripts that are taken for a letter One Brain's own words are
 * spelled with: "One Brain", "onebrain-message", "your user", "your orchestrator", "system-reminder"
 * and the other words for a sender (tags.ts). Which sign looks like which is Unicode's own list,
 * confusables.txt of Unicode ${version} (${date}): the letters and digits that it takes for one of
 * these letters, small or capital, with a stroke or a mark too, or for a plain sign that tags.ts
 * reads as one (0 as o, 3 as e, \`@\` as a, l as i). Coptic, Hebrew, Arabic, Georgian and the rest
 * are in it, each sign by its number in hex: few fonts show them all, and some are written from
 * the right. ${count(rows)} signs.
 *
 * A letter stands under our letter, and a digit under our digit for it where we have one. A sign
 * that is no letter, no digit and no mark has no row, such as a circle for o or a bar for i: it may
 * stand between two letters of a word, and a letter may not. Nor has one that NFKD already makes
 * the same letter of, or that tags.ts read as another letter of ours before (\`ALSO\`). A Node from
 * before this Unicode does not know the newest letters and takes them for signs that nobody sees:
 * tags.ts reads a text with one of them a second time, with the letter that it has here.
 *
 * It is read to look for our words only. A name or a text in these scripts is said and shown as it
 * was typed. \`scripts/messages/look-alikes.ts\` writes this file from Unicode's two files, and
 * beside it the list of every sign that has no row, with the reason
 * (\`packages/sdk/test/look-alikes-list.ts\`).
 */
export const LOOK_ALIKES: Record<string, string> = {
${table(rows)}
};

/**
 * The signs that have two readings, each under the plain sign that the list takes it for: tags.ts
 * reads a text with one of them a second time, with each of them as that one. A mark of the list,
 * which nobody sees between two letters and which a name is said with. And a sign that tags.ts
 * read as another letter of ours before and still reads so the first time: the long s, an s to
 * NFKD and an f to the list, the Greek capital U+03F9, a C to the list and an o as the sigma that
 * NFKD makes of it, and the Cyrillic ghe with a stroke, an f in the first table of tags.ts and an
 * r to the list.
 */
export const ALSO: Record<string, string> = {
${table(also)}
};
`,
);
writeFileSync(
  join(root, 'packages/sdk/test/look-alikes-list.ts'),
  `// Written by scripts/messages/look-alikes.ts from confusables.txt of Unicode ${version} (${date}),
// not from the table of packages/sdk/src/look-alikes.ts: what look-alikes.test.ts tries.

/**
 * Every single sign that the list takes for a letter our words are spelled with, marks apart, or
 * for a plain sign that stands for one (0, 1, 3, 4, 5, 8, 9, l, \`@\`, \`$\`, \`|\`): under that
 * letter, by its number in hex. ${all.size} signs.
 */
export const TAKEN_FOR: Record<string, string> = {
${table(byLetter)}
};

/**
 * Those of them that have no row in the table, by the reason:
 * - \`nfkd\`: NFKD already makes the letter of it, or a sign that has a row under the same letter,
 *   so it is read as the letter without one: the wide and the mathematical forms.
 * - \`marks\`: a mark. Nobody sees one between two letters, so it stays what may stand there, and a
 *   text that holds one is read a second time with it as the letter (\`ALSO\`).
 * - \`readOtherwise\`: tags.ts read it as another letter of ours before, by NFKD or by its first
 *   table, and still does. It is read a second time as this one (\`ALSO\`).
 * - \`symbols\`: no letter, no digit and no mark, such as a circle for o and a bar for i. It may
 *   stand between two letters of a word, and a letter may not. A name is said without it. In the
 *   text of a message it stays as typed.
 */
export const LEFT_OUT: Record<string, string> = {
${table(Object.entries(left))}
};
`,
);
console.log(
  `Unicode ${version}: ${all.size} signs, ${count(rows)} with a row, ${count(also)} read a second time; left out: ${Object.entries(
    left,
  )
    .map(([why, signs]) => `${why} ${signs.length}`)
    .join(', ')}`,
);
