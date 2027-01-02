import { ALSO, LOOK_ALIKES } from './look-alikes.ts';

/**
 * The tags One Brain puts around a message that it shows an agent, and how a text loses what looks
 * like one. The server cleans what its MCP tools show, and the command line what it prints: an agent
 * reads both, and takes a block with such a tag for words of its user or its orchestrator.
 */

/**
 * What a reader takes for a sign of our tags though it is another one. The wide and the small forms
 * of a sign, and letters with a mark, need no line here: NFKD takes them apart.
 */
const LOOKS_LIKE: Record<string, string> = {
  '<': '‹〈⟨❬❮❰«《˂ᐸ≺⋖',
  '>': '›〉⟩❭❯❱»》˃ᐳ≻⋗',
  '"': '“”„‟″',
  "'": '‘’‚‛′ʼʻʹꞌ',
  '=': '꞊᐀⹀',
  a: 'аαɑᴀ@4',
  b: 'ЬьƄβвʙ8',
  c: 'сϲᴄ',
  d: 'ԁɗᴅ',
  e: 'еєεҽᴇ3',
  f: 'ғϝꜰ',
  g: 'ԍɡցɢ9',
  h: 'һհʜ',
  i: 'іɩιıӏɪl1|',
  m: 'мᴍ',
  n: 'пηոոɴ',
  o: 'оοօσᴏ0',
  p: 'рρᴘ',
  r: 'гᴦʀ',
  s: 'ѕꜱ5$',
  t: 'тτᴛ',
  u: 'υսцᴜ',
  y: 'уүγʏ',
};
/**
 * The small letters of Cherokee (U+AB70 to U+ABBF, U+13FB, U+13FC) that look like one of ours.
 * Unicode's list (LISTED) has the capitals and few of these. By number, as few fonts show them.
 */
const CHEROKEE: Record<string, string> = {
  a: '\uab7a', // of U+13AA
  b: '\u13fc\uab9f', // of U+13F4 and U+13CF
  c: '\uabaf', // of U+13DF
  d: '\uab70\uabb7', // of U+13A0 and U+13E7
  e: '\uab7c', // of U+13AC
  g: '\uab90\u13fb', // of U+13C0 and U+13F3
  h: '\uab8b\uab92', // of U+13BB and U+13C2
  i: '\uab75', // of U+13A5
  m: '\uab87', // of U+13B7
  p: '\uabb2', // of U+13E2
  r: '\uab71\uaba2\uab81', // of U+13A1 and U+13D2, and U+AB81 itself
  s: '\uaba5\uabaa', // of U+13D5 and U+13DA
  t: '\uab72', // of U+13A2
  y: '\uab79\uab8d', // of U+13A9 and U+13BD
};
/** Latin letters and digits stay in the text that is searched: the patterns below take them for each other. */
const PLAIN = new Map(
  [LOOKS_LIKE, CHEROKEE].flatMap((table) =>
    Object.entries(table).flatMap(([plain, others]) =>
      [...others].filter((other) => other > '\x7f').map((other) => [other, plain] as const),
    ),
  ),
);
/** A table of look-alikes.ts: each sign, there by its number, with the plain one it stands under. */
const byNumber = (table: Record<string, string>): Map<string, string> =>
  new Map(
    Object.entries(table).flatMap(([plain, numbers]) =>
      numbers
        .split(' ')
        .map((hex) => [String.fromCodePoint(Number.parseInt(hex, 16)), plain] as const),
    ),
  );
/**
 * Unicode's list of the signs of other scripts that are taken for one of ours (look-alikes.ts),
 * each with the plain sign it is read as. The tables above hold what it does not.
 */
const LISTED = byNumber(LOOK_ALIKES);
/**
 * The signs with two readings, each with the one Unicode's list gives (ALSO in look-alikes.ts), and
 * letters from a newer Unicode than this Node knows, which it takes for signs nobody sees. A text
 * that holds one is read twice, first as before and then with each as the list has it, and counts
 * as what either reading finds.
 */
const SECOND = byNumber(ALSO);
for (const [sign, plain] of LISTED) if (/\p{Cn}/u.test(sign)) SECOND.set(sign, plain);
const TWICE = new RegExp(`[${[...SECOND.keys()].join('')}]`, 'u');
const lookedUp = (sign: string): string | undefined => PLAIN.get(sign) ?? LISTED.get(sign);
/**
 * The plain sign for one that looks like it: as it was typed, or as its small letter. The first
 * table holds small letters, and a capital whose small letter looks like one of ours is read as
 * that one where the list has no row for the capital itself: the Cyrillic Ц as the u that ц is.
 */
const plainOf = (sign: string): string => lookedUp(sign) ?? lookedUp(sign.toLowerCase()) ?? sign;
const UNSEEN = /[\p{C}\p{M}\p{Default_Ignorable_Code_Point}]/u;

/**
 * A text with the plain sign for each that looks like it, and where in the text each one stood.
 * `second`: its second reading, with a sign of SECOND as the list has it.
 */
function plainly(text: string, second = false): { plain: string; at: number[] } {
  let plain = '';
  const at: number[] = [];
  let index = 0;
  for (const sign of text) {
    const other = second ? SECOND.get(sign) : undefined;
    // A sign of Unicode's list is looked up whole: NFKD makes a sigma of the Greek c (U+03F2).
    const whole = other ?? (sign < '\x80' || LISTED.has(sign) ? sign : sign.normalize('NFKD'));
    for (const part of whole) {
      const seen = /\s/.test(part) ? part : UNSEEN.test(part) ? '\0' : plainOf(part);
      for (const unit of seen.toLowerCase().split('')) {
        plain += unit;
        at.push(index);
      }
    }
    index += sign.length;
  }
  at.push(index);
  return { plain, at };
}
/** A text as it is read: once, and a second time where it holds a sign that has two readings. */
const readings = (text: string): string[] =>
  TWICE.test(text) ? [plainly(text).plain, plainly(text, true).plain] : [plainly(text).plain];

/** A letter and the plain signs that look like it. */
const alike = (letter: string): string =>
  `${letter}${(LOOKS_LIKE[letter] ?? '').replace(/[^\x21-\x7e]/g, '')}`;
/** A word as people read it: whatever is no letter and no digit may stand between its letters. */
const spelled = (word: string): string =>
  [...word].map((letter) => `[${alike(letter)}]`).join('[^\\p{L}\\p{N}]*');
/** What may stand between two letters of a name: whatever is no letter and no digit. */
const BETWEEN = '[^\\p{L}\\p{N}]';
/**
 * A tag name's letters behind the first, each with what may stand before it, read in one way only.
 * `$`, `@` and `|` look like a letter and may also stand between two letters, so a sign is the
 * letter only where it is the first of its kind behind the letter before: trying each took seconds
 * on a long run of them. `words` have at least one sign between two.
 */
function restOf(...words: string[]): string {
  const isSign = (one: string) => !/[\p{L}\p{N}]/u.test(one);
  return words
    .map((word, n) =>
      [...word]
        .map((letter, i) => {
          const all = [...alike(letter)];
          const signs = all.filter(isSign).join('');
          const plain = all.filter((one) => !isSign(one)).join('');
          // Behind the gap between two words stands a letter that no sign looks like.
          if (signs === '') return `${BETWEEN}${n > 0 && i === 0 ? '+' : '*'}[${plain}]`;
          return `(?:${BETWEEN}*[${plain}]|[^\\p{L}\\p{N}${signs}]*[${signs}])`;
        })
        .join(''),
    )
    .join('');
}
const OUR_NAME = `[${alike('o')}]${restOf('nebrain', 'message')}`;
/**
 * The tag Claude Code puts a hook's words, a user's note and its own reminders in. One Brain's
 * answers stand inside one, so a typed `</system-reminder>` would end it and what follows read as
 * the user's. The first letter is no `$`, which may also stand between two letters.
 */
const ITS_NAME = `[s5]${restOf('ystem', 'reminder')}`;
/** Either, in every spelling. */
const A_NAME = `(?:${OUR_NAME}|${ITS_NAME})`;
// `<` and `>`, also as HTML, an address and a string of a program write them.
const sign = (names: string, code: string) =>
  `(?:${names[0]}|&(?:amp;)*(?:${names.slice(1)}|#0*${Number.parseInt(code, 16)}|#x0*${code});?|\\\\(?:u0*|x|u\\{0*)${code}\\}?|%${code})`;
const OPENS = sign('<lt', '3c');
const CLOSES = sign('>gt', '3e');
/** The attributes of a tag, and its end when it has one. */
const ATTRIBUTES = `(?:\\s*[\\p{L}\\p{N}_.:\\-]+\\s*=\\s*(?:"[^"\\n]*"?|'[^'\\n]*'?|[^\\s<>"']+))*(?:[\\s\\/\\\\]*${CLOSES})?`;
/** Everything up to the end of a tag, whatever it is. An end inside quotes is none. */
const TO_ITS_END = `(?:(?:"[^"\\n]*"|[^<>"]){0,300}?${CLOSES}|[^<>]{0,300}?${CLOSES}|${ATTRIBUTES})`;
/**
 * The word `means` and its `=`. A sign nobody sees may stand inside the word and beside the `=`: it
 * reads the same with a zero-width space in it (DEV-37310).
 */
const MEANS = `${[...'means'].join('\\0*')}[\\s\\0]*=[\\s\\0]*`;
/**
 * What looks like a tag of ours or a hook's: the name behind `<`, spaces and signs; the name with a
 * sender behind it or as an end, in any bracket; and any tag or none that names "(your user)" or
 * the like as sender, or says what it `means`, as ours do. Only the word `means` itself, not
 * `kmeans`.
 *
 * A sender chooses the text: no part of this may match one stretch in two ways, and between the `<`
 * of the last kind and its `from` or `means` stands no other `<`, or a long text takes for ever.
 */
const TAG = new RegExp(
  `${OPENS}[^\\p{L}\\p{N}<>&\\-]*${A_NAME}${TO_ITS_END}` +
    `|[\\[\\{\\(]\\s*\\/\\s*${A_NAME}\\s*[\\]\\}\\)]` +
    `|${A_NAME}(?=[^\\p{L}\\p{N}]{1,20}from[^\\p{L}\\p{N}=]*=)${ATTRIBUTES}` +
    `|(?:${OPENS}(?:(?!${OPENS})[^<>]){0,100}?)?(?:from\\s*=\\s*["']?[^<>"\\n]{0,200}\\([^\\(\\)<>"\\n]{0,30}your\\s[^<>"\\n]{0,60}["']?` +
    `|(?<![\\p{L}\\p{N}_])${MEANS}(?:"[^<>"\\n]{0,400}"?|'[^<>'\\n]{0,400}'?))${ATTRIBUTES}`,
  'gu',
);
/** What stands for a tag that somebody typed into a text. */
const TYPED = '[a tag the sender typed]';

const NO_LETTER = '[^\\p{L}\\p{N}]';
/** "your" and "yours", as a word. */
const YOUR = new RegExp(
  `(?<![\\p{L}\\p{N}])${spelled('your')}(?:${NO_LETTER}*${spelled('s')})?(?![\\p{L}\\p{N}])`,
  'u',
);
/** Whether a name says "your": with "'s agent" behind it, it would read as one of our words for a sender. */
export const saysYour = (name: string): boolean => readings(name).some((plain) => YOUR.test(plain));

/**
 * "One Brain" however spelled and wherever it stands, also inside a word. Its letters are read in
 * one way only (restOf).
 */
const OUR_OWN = new RegExp(`[${alike('o')}]${restOf('nebrain')}`, 'u');
/**
 * Where a sentence ends: `!`, `?`, `:`, a sentence's end in any script, and a period before a
 * blank, so "Bob Stone Jr." and "bob.stone" have none. With the few letters and digits that look
 * like one and that a name keeps.
 */
const ENDS = /[!?:\u01c3\u02d0\ua4fd]|[^\P{Sentence_Terminal}.]|[.\u0660\u06f0\ua4f8](?=[\s\0])/u;
/** Whether a text is none that One Brain says as a person's name. */
function isNoName(text: string): boolean {
  return readings(text).some(
    (plain) => YOUR.test(plain) || OUR_OWN.test(plain) || ENDS.test(plain),
  );
}

/**
 * How many characters of a name a list shows; SHORTENED, which no name keeps, stands for the rest.
 */
const NAME_SHOWN = 40;
const NAME_CUT = '\u2026';

/**
 * A person's name as One Brain says it in its own words, or '' for one it does not say. People
 * choose their names, and a name stands in One Brain's own sentences, where every agent reads it as
 * One Brain's. So only letters, digits, marks, spaces, `.`, `'` and `-` are said, and nothing of a
 * name that says "your" or "One Brain" or has a sentence end inside it (ENDS), as typed or as said.
 * `short`, for a list of agents, cuts after 40 characters, and what is left is checked again.
 */
export function shownName(name: string | null | undefined, short = false): string {
  const typed = (name ?? '').trim();
  const said = typed.replace(/[^\p{L}\p{M}\p{N} .'-]/gu, '').trim();
  if (said === '' || isNoName(typed) || isNoName(said)) return '';
  const signs = [...said];
  if (!short || signs.length <= NAME_SHOWN) return said;
  const cut = signs.slice(0, NAME_SHOWN).join('').trimEnd();
  return isNoName(cut) ? '' : `${cut}${NAME_CUT}`;
}

/** What stands for our words for a sender that somebody typed. */
const TYPED_WORDS = '[words the sender typed]';

/**
 * The words that say in a tag of ours who wrote a block, as One Brain's server writes them, and
 * some of them as somebody shortens them. Only their letters: a text is compared in the same form.
 * "(Bob's agent)" is not one of these: `isWhose` below.
 */
const LABELS = new Set(
  [
    'your user',
    'your orchestrator',
    'your sub-agent',
    'another agent of yours',
    'another agent of yours, not your orchestrator',
    'agent of yours',
    "a person on your user's team",
    "person on your user's team",
    'a person on your user',
    'person on your user',
  ].map((label) => label.replace(/[^a-z]/g, '')),
);
const LONGEST = Math.max(...[...LABELS].map((label) => label.length));
/** How many signs behind a bracket are looked at, spaces and what nobody sees apart: our longest label has 45. */
const PIECE = 80;

/** What a sign is to a label. */
const IS = {
  space: 1,
  unseen: 2,
  letter: 3,
  digit: 4,
  /** `$` and `@`, which stand for a letter as some digits do. */
  soft: 5,
  open: 6,
  close: 7,
  /** A comma or a colon: a label can end there, or begin behind it. */
  cut: 8,
  dash: 9,
  /** The apostrophe of "Bob's". */
  tick: 10,
  amp: 11,
  other: 12,
} as const;
const KINDS = new Uint8Array(0x10000);
/** What one sign of a plain text is. The two ornate brackets are named the wrong way round in Unicode. */
function kindOf(sign: string): number {
  if (sign === '\0') return IS.unseen;
  if (/\s/.test(sign)) return IS.space;
  if (/\p{L}/u.test(sign)) return IS.letter;
  if (/\p{N}/u.test(sign)) return IS.digit;
  if (sign === '$' || sign === '@') return IS.soft;
  if (sign === '<' || sign === '\ufd3e' || (/\p{Ps}/u.test(sign) && sign !== '\ufd3f')) {
    return IS.open;
  }
  if (sign === '>' || /\p{Pe}/u.test(sign) || sign === '\ufd3f') return IS.close;
  if (',:\u060c\u3001'.includes(sign)) return IS.cut;
  if (/\p{Pd}/u.test(sign)) return IS.dash;
  if (sign === "'" || sign === '`') return IS.tick;
  return sign === '&' ? IS.amp : IS.other;
}
/** The digits that stand for a letter of our labels, as `$` stands for s and `@` for a. */
const DIGITS: Record<string, string> = { 0: 'o', 3: 'e', 4: 'a', 5: 's', 8: 'b', 9: 'g' };
/** A bracket as a page writes it: `&#40;`, `&#x28;`, `&lpar;`, `&lt;`. Every part of it has an end. */
const ENTITY =
  /&(?:amp;){0,3}(?:#0{0,8}(\d{1,7})|#x0{0,8}([0-9a-f]{1,6})|([lr](?:par|brack|sqb|brace|cub|aquo|saquo|angle|ang)|[lg]t));?/y;
/**
 * The sign at a place of a plain text: what it is, and how many units it takes, as kind + 16 * units.
 * A bracket that a page wrote counts as the bracket.
 */
function signAt(plain: string, i: number): number {
  const unit = plain.charCodeAt(i);
  const known = KINDS[unit] as number;
  if (known !== 0 && known !== IS.amp) return known + 16;
  if (unit >= 0xd800 && unit <= 0xdbff) {
    // Outside the basic plane: a letter or a digit of some alphabet, or nothing to a label.
    const sign = String.fromCodePoint(plain.codePointAt(i) as number);
    return (/[\p{L}\p{N}]/u.test(sign) ? IS.letter : IS.other) + 16 * sign.length;
  }
  if (known === 0) {
    KINDS[unit] = kindOf(plain[i] as string);
    return signAt(plain, i);
  }
  ENTITY.lastIndex = i;
  const [all, number, hex, name] = ENTITY.exec(plain) ?? [];
  if (all === undefined) return IS.other + 16;
  if (name) return (name.startsWith('l') ? IS.open : IS.close) + 16 * all.length;
  const code = Number.parseInt((number ?? hex) as string, number ? 10 : 16);
  const { plain: sign } = plainly(code > 0x10ffff ? '' : String.fromCodePoint(code));
  const kind = sign.length === 1 ? kindOf(sign) : IS.other;
  return kind === IS.open || kind === IS.close ? kind + 16 * all.length : IS.other + 16;
}

const inWord = (is: number): boolean => is === IS.letter || is === IS.digit || is === IS.soft;
const isHyphen = (sign: string | undefined): boolean =>
  sign === '-' || sign === '\u2010' || sign === '\u2011';
/** What stands between two letters of a piece: nothing, spaces, an apostrophe as its last sign, or more. */
const GAP = { none: 0, spaces: 1, tick: 2, more: 3 } as const;
type Edit = { from: number; to: number; put: string };

/**
 * Our words for a sender in a plain text, as what is put for them. One walk, each sign read once,
 * so the time grows with the text and nothing a sender chooses.
 *
 * A piece is what stands behind an opening bracket, up to the next bracket, brought to its letters
 * alone, with a digit, `$` or `@` inside a word read as the letter it looks like. A label counts
 * when it is the whole bracket, "(your user)"; its beginning up to a comma, colon or dash that
 * stands apart; its end behind one; or right behind an unclosed bracket with a space after it. So
 * "(your user guide)" and "(yourUser.id === x)" stay. "(Bob's agent)" is a teammate's agent, which
 * approves nothing: it stays, marked as typed, unless the name says "your".
 */
function labelsIn(
  text: string,
  plain: string,
  at: number[],
  from: number,
  to: number,
  edits: Edit[],
): void {
  /** The letters of a piece, where each one ends, and what stood before it. */
  let letters = '';
  const ends: number[] = [];
  const gaps: number[] = [];
  /** How many letters stood before each comma, colon and dash. */
  const cuts: number[] = [];
  /** Where a label of ours ends, at a cut and behind a space, and one of somebody's agent, with its name's end. */
  let label = -1;
  let spaced = -1;
  let whose = -1;
  let named = -1;
  const last = () => ends[ends.length - 1] as number;
  const isOurs = () => letters !== '' && letters.length <= LONGEST && LABELS.has(letters);
  /** "<name>'s agent": the apostrophe right before the s, and at most spaces inside the rest. */
  const isWhose = () => {
    const s = letters.length - 'sagent'.length;
    if (s < 1 || !letters.endsWith('sagent') || gaps[s] !== GAP.tick) return false;
    for (let k = s + 1; k < gaps.length; k++) if ((gaps[k] as number) > GAP.spaces) return false;
    return true;
  };
  const noteEnd = () => {
    if (label < 0 && isOurs()) label = last();
    if (whose < 0 && isWhose()) {
      whose = last();
      named = ends[letters.length - 7] as number;
    }
  };
  const isEnd = (cut: number) => letters.length - cut <= LONGEST && LABELS.has(letters.slice(cut));
  for (let i = from; i < to; ) {
    const opening = signAt(plain, i);
    if ((opening & 15) !== IS.open) {
      i += opening >> 4;
      continue;
    }
    const start = i + (opening >> 4);
    letters = '';
    ends.length = 0;
    gaps.length = 0;
    cuts.length = 0;
    label = -1;
    spaced = -1;
    whose = -1;
    named = -1;
    let gap: number = GAP.none;
    let seen = 0;
    let j = start;
    /** How long the bracket is that closes the piece: 0 when none does. */
    let closes = 0;
    let ended = false;
    while (j < to && seen <= PIECE && !ended) {
      const sign = signAt(plain, j);
      const kind = sign & 15;
      const units = sign >> 4;
      if (kind === IS.open || kind === IS.close) {
        closes = kind === IS.close ? units : 0;
        ended = true;
      } else if (kind === IS.letter || kind === IS.digit || kind === IS.soft) {
        // A word: letters, digits, `$` and `@`, with what nobody sees between them. One without a
        // letter says nothing: "(your user 5)".
        let end = j;
        let isWord = false;
        while (end < to) {
          const next = signAt(plain, end);
          const is = next & 15;
          if (is === IS.letter) isWord = true;
          else if (is !== IS.digit && is !== IS.soft && is !== IS.unseen) break;
          end += next >> 4;
        }
        while (j < end) {
          const next = signAt(plain, j);
          const one = plain.slice(j, j + (next >> 4));
          j += one.length;
          if ((next & 15) === IS.unseen) continue;
          seen += 1;
          if (!isWord) continue;
          const letter = one === '$' ? 's' : one === '@' ? 'a' : (DIGITS[one] ?? one);
          for (let unit = 0; unit < letter.length; unit++) {
            letters += letter[unit];
            ends.push(j);
            gaps.push(gap);
            gap = GAP.none;
          }
        }
        if (!isWord) gap = GAP.more;
      } else {
        if (kind === IS.space) {
          // Only right behind the bracket: ":( your user is angry" is what people write.
          if (gap === GAP.none && spaced < 0 && gaps[0] === GAP.none && isOurs()) spaced = last();
          gap = gap === GAP.none || gap === GAP.spaces ? GAP.spaces : GAP.more;
        } else if (kind === IS.tick) {
          gap = GAP.tick;
        } else if (kind !== IS.unseen) {
          // A hyphen between two letters is a part of their word: "(your user-agent string)".
          const before = j > start ? (KINDS[plain.charCodeAt(j - 1)] as number) : IS.other;
          const after = j + units < to ? signAt(plain, j + units) & 15 : IS.other;
          const joins = kind === IS.dash && isHyphen(plain[j]) && inWord(before) && inWord(after);
          if (kind === IS.cut || (kind === IS.dash && !joins)) {
            noteEnd();
            cuts.push(letters.length);
          }
          gap = GAP.more;
        }
        if (kind !== IS.space && kind !== IS.unseen) seen += 1;
        j += units;
      }
    }
    const isShort = seen <= PIECE;
    if (isShort) noteEnd();
    // Of a longer piece only whether a bracket closes it counts.
    while (j < to && !ended) {
      const sign = signAt(plain, j);
      const kind = sign & 15;
      const units = sign >> 4;
      if (kind === IS.open || kind === IS.close) {
        closes = kind === IS.close ? units : 0;
        ended = true;
      } else j += units;
    }
    const isWhole = closes > 0 && isShort;
    if (closes === 0 && spaced >= 0 && (label < 0 || spaced < label)) label = spaced;
    // The name of somebody's agent says "your".
    const isYours = label < 0 && whose >= 0 && YOUR.test(plain.slice(start, named));
    if (isWhole && (label >= 0 || isYours || cuts.some(isEnd))) {
      edits.push({ from: i, to: j + closes, put: TYPED_WORDS });
      i = j + closes;
      continue;
    }
    if (label >= 0 || isYours) {
      edits.push({ from: i, to: isYours ? whose : label, put: TYPED_WORDS });
    } else if (whose >= 0) {
      // Once: what is cleaned twice says it once.
      let behind = at[whose] as number;
      while (text[behind] === ' ') behind += 1;
      if (!text.startsWith(TYPED_WORDS, behind)) {
        edits.push({ from: whose, to: whose, put: ` ${TYPED_WORDS}` });
      }
    }
    i = j;
  }
}

/**
 * A text without the tags in it that look like ours, and with `labels` without our words for a
 * sender. What is left is read a second time where it holds a sign that has two readings (SECOND).
 */
function without(text: string, labels: boolean): string {
  const once = withoutAs(text, labels, false);
  return TWICE.test(once) ? withoutAs(once, labels, true) : once;
}
/** The same in one reading of the text. */
function withoutAs(text: string, labels: boolean, second: boolean): string {
  const { plain, at } = plainly(text, second);
  const edits: Edit[] = [];
  let from = 0;
  // A tag first: a label is looked for in what stands between two of them.
  for (const { index, 0: tag } of plain.matchAll(TAG)) {
    if (labels) labelsIn(text, plain, at, from, index, edits);
    edits.push({ from: index, to: index + tag.length, put: TYPED });
    from = index + tag.length;
  }
  if (labels) labelsIn(text, plain, at, from, plain.length, edits);
  let left = '';
  let done = 0;
  for (const { from, to, put } of edits) {
    left += text.slice(done, at[from]) + put;
    done = at[to] as number;
  }
  return left + text.slice(done);
}

/**
 * A text that cannot end a block of ours, or open one from somebody else. The whole tag goes, its
 * attributes too: with only its `<` escaped, a model can take a typed block for its user's yes
 * (DEV-33780). For One Brain's own words, and for what has some in it: asTyped is for the rest.
 */
export const withoutTags = (text: string): string => without(text, false);

/**
 * What somebody else typed, as an agent reads it: without tags and without our words for who wrote
 * a block. An approval comes only from "(your user)", which a model would take from any text. For
 * every message, branch, task and file name One Brain quotes, and what a model wrote from them,
 * never One Brain's own words.
 */
export const asTyped = (text: string): string => without(text, true);
