/**
 * The facts two similar texts must share to be one statement (I14, interfaces rule 13): numbers,
 * money, percentages, dates, months, weekdays and frequencies, normalized; names; "not" and
 * opposite words; and the order of who does what. "Pricing is $25 monthly" and "Pricing is $30
 * monthly" embed almost alike and contradict each other, as "the deal is won" and "lost" do (0.82 to
 * 0.94 on the local model, scripts/eval/same-fact.ts), so no check by similarity may count them as
 * one statement. No model call.
 */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_NAMES =
  'january|february|march|april|may|june|july|august|september|october|november|december';
const FULL_MONTHS = new Set(MONTH_NAMES.split('|'));
const MONTH = String.raw`\b(${MONTH_NAMES}|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)\.?(?![a-z])`;
const WEEKDAYS = 'mon|tues|wednes|thurs|fri|satur|sun';
// How often, as one period: "monthly", "every month", "per month", "$30 a month", "$30/mo".
const PERIODS: Record<string, string> = {
  daily: 'day',
  day: 'day',
  weekly: 'week',
  week: 'week',
  wk: 'week',
  biweekly: '2week',
  fortnightly: '2week',
  fortnight: '2week',
  monthly: 'month',
  month: 'month',
  mo: 'month',
  quarterly: 'quarter',
  quarter: 'quarter',
  qtr: 'quarter',
  yearly: 'year',
  annually: 'year',
  annual: 'year',
  annum: 'year',
  year: 'year',
  yr: 'year',
};
const PERIOD = 'day|week|fortnight|month|quarter|year|annum';
const every = (word: string) => `every:${PERIODS[word.replace('-', '')] ?? word}`;
// Digits with , or . between groups ("1,200" is 1200); a sign only where a word starts.
const NUM = String.raw`((?:(?<=^|[\s(])[-+])?(?<![\d.,])\d+(?:[.,]\d+)*)`;
const SCALE = String.raw`(?:\s?(k|m|bn|thousand|million|billion)\b)?`;
const CODES = 'usd|eur|gbp|chf|cad|aud|jpy|inr|ron|mdl';
const SIGNS: Record<string, string> = { $: 'usd', '€': 'eur', '£': 'gbp' };
const WORDS: Record<string, string> = { dollar: 'usd', euro: 'eur', pound: 'gbp' };
const SCALES: Record<string, number> = {
  k: 1e3,
  thousand: 1e3,
  m: 1e6,
  million: 1e6,
  bn: 1e9,
  billion: 1e9,
};

/** A rule's token for a match of the lower-cased text, or null for no fact: its span stays for the rules after it. */
type Rule = [RegExp, (m: RegExpMatchArray, text: string) => string | null];
const group = (m: RegExpMatchArray, i: number) => m[i] ?? '';
const pad = (n: string) => n.padStart(2, '0');
const month = (name: string) => pad(String(MONTHS.indexOf(name.slice(0, 3)) + 1));
const amount = (digits: string, scale = '') => {
  const n = Number(digits.replace(/,/g, '')) * (SCALES[scale] ?? 1);
  // 15 significant digits drop the float error a scale brings: 8.2 x 1e6 is 8199999.999999999.
  return Number.isNaN(n) ? digits : String(Number(n.toPrecision(15)));
};
const rule = (source: string, token: Rule[1]): Rule => [new RegExp(source, 'g'), token];

// In this order: a span one rule takes is blanked for the rules after it, so "$25" is money and not
// also the number 25, and "every 2 weeks" one frequency. A year on its own is a number.
const RULES: Rule[] = [
  rule(
    String.raw`\b(daily|weekly|bi-?weekly|fortnightly|monthly|quarterly|yearly|annually|annual)\b`,
    (m) => every(group(m, 1)),
  ),
  rule(String.raw`\b(?:every|each|per)\s+(?:other\s+week|two\s+weeks|2\s+weeks)\b`, () =>
    every('fortnight'),
  ),
  rule(String.raw`\b(?:every|each|per)\s+(${PERIOD})\b`, (m) => every(group(m, 1))),
  // "a month" only after a number, "once", "twice" or "times", so "a year ago" is no frequency.
  rule(String.raw`(?<=(?:\d|\bonce|\btwice|\btimes)\s?)an?\s+(${PERIOD})\b`, (m) =>
    every(group(m, 1)),
  ),
  rule(String.raw`(?<=\d\s?)/\s?(day|week|wk|month|mo|quarter|qtr|year|yr)\b`, (m) =>
    every(group(m, 1)),
  ),
  rule(
    String.raw`\b(\d{4})-(\d{2})-(\d{2})\b`,
    (m) => `date:${group(m, 1)}-${group(m, 2)}-${group(m, 3)}`,
  ),
  rule(
    String.raw`(?<![\d.,])(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?${MONTH}(?:,?\s+(\d{4})(?!\d))?`,
    (m) => `date:${group(m, 3)}-${month(group(m, 2))}-${pad(group(m, 1))}`,
  ),
  rule(
    String.raw`${MONTH}\s+(\d{1,2})(?:st|nd|rd|th)?(?!\d)(?:,?\s+(\d{4})(?!\d))?`,
    (m) => `date:${group(m, 3)}-${month(group(m, 1))}-${pad(group(m, 2))}`,
  ),
  rule(String.raw`${MONTH}\s+(\d{4})(?!\d)`, (m) => `month:${group(m, 2)}-${month(group(m, 1))}`),
  // A month named on its own: the full name, or an abbreviation with its capital ("mar" and "jan"
  // are words), and "may" only written "May".
  rule(
    String.raw`\b(${MONTH_NAMES}|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)\b`,
    (m, text) => {
      const from = m.index ?? 0;
      const word = group(m, 1);
      if (word === 'may' && text.slice(from, from + 3) !== 'May') return null;
      if (!FULL_MONTHS.has(word) && !/\p{Lu}/u.test(text.charAt(from))) return null;
      return `month:-${month(word)}`;
    },
  ),
  rule(String.raw`\b(${WEEKDAYS})days?\b`, (m) => `day:${group(m, 1).slice(0, 3)}`),
  rule(
    String.raw`([$€£])\s?${NUM}${SCALE}`,
    (m) => `money:${SIGNS[group(m, 1)]}:${amount(group(m, 2), group(m, 3))}`,
  ),
  rule(
    String.raw`\b(${CODES})\s?${NUM}${SCALE}`,
    (m) => `money:${group(m, 1)}:${amount(group(m, 2), group(m, 3))}`,
  ),
  rule(String.raw`${NUM}${SCALE}\s?(${CODES}|dollars?|euros?|pounds?)\b`, (m) => {
    const code = group(m, 3);
    return `money:${WORDS[code.replace(/s$/, '')] ?? code}:${amount(group(m, 1), group(m, 2))}`;
  }),
  rule(String.raw`${NUM}\s?(?:%|percent\b|per\s+cent\b)`, (m) => `pct:${amount(group(m, 1))}`),
  rule(`${NUM}${SCALE}`, (m) => `num:${amount(group(m, 1), group(m, 2))}`),
];

/**
 * The facts of a text in the order they occur: `money:usd:25`, `pct:30`, `date:2026-01-01`,
 * `month:-04`, `day:tue`, `every:month`, ...
 */
export function factTokens(text: string): string[] {
  let rest = text.toLowerCase();
  const found: { from: number; token: string }[] = [];
  for (const [pattern, token] of RULES) {
    for (const m of rest.matchAll(pattern)) {
      const fact = token(m, text);
      if (fact === null) continue;
      const from = m.index ?? 0;
      found.push({ from, token: fact });
      rest = rest.slice(0, from) + ' '.repeat(m[0].length) + rest.slice(from + m[0].length);
    }
  }
  return found.sort((a, b) => a.from - b.from).map((fact) => fact.token);
}

// "not", "never", "cannot", "no longer" and a "n't".
const NEGATION = /\b(?:not|never|cannot|no\s+longer)\b|n['’]t\b/i;
// A word that starts with a capital letter: "Acme", "O'Brien", "Coca-Cola", "AWS".
const CAPITALISED = /(?<![\p{L}\p{N}'’])\p{Lu}[\p{L}\p{N}]*(?:['’-]\p{L}+)*/gu;
const WORD = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu;
// Text that ends where a sentence starts: nothing, or . ! ? : ; or a line break, then white space,
// quotes, brackets or a list mark.
const SENTENCE_START = /(?:^|[.!?:;\n])[\s"'“‘([*•–-]*$/u;
// Capitalised words that are no name: a month, a weekday, a currency code, "I", or one with a digit.
const NOT_NAME = new RegExp(
  String.raw`^(?:${MONTH_NAMES}|${MONTHS.join('|')}|sept|(?:${WEEKDAYS})days?|${CODES}|i|.*\d.*)$`,
);

// Words that name nothing and say little. Any other capitalised first word is a lead: a name or a
// noun, which the text alone cannot tell apart.
const COMMON = new Set(
  [
    'a an the this that these those there here it its we our us they their he his she her you your',
    'my each every all any some no both either neither most many more few several other another such',
    'what which who whose when where why how if as at by for from in into of on onto over to under',
    'with without after before during since until while about across along among around between',
    'through within per via and but or nor so yet also then however still only just not now today than',
    'currently always usually often once last next first is are was were be been being has have had',
    'do does did will would shall should can could may might must',
    'anything everything nothing something anyone everyone',
  ]
    .join(' ')
    .split(' '),
);

/** A word as names are compared: lower case, without a possessive "'s". */
const bare = (word: string) => word.toLowerCase().replace(/['’]s$/, '');

/** The words of a text, as names are compared. */
const wordsOf = (text: string) => new Set(Array.from(text.matchAll(WORD), (m) => bare(m[0])));

/**
 * A word as leads are compared: from 5 letters, without one ending, so "Deploys" and "Deployments"
 * are one subject. A name is compared whole.
 */
const stem = (word: string) =>
  word.length < 5 ? word : word.replace(/(?:ments?|ings?|ions?|ers?|ed|es|s|e)$/, '');

/** The stems of a text's words. */
const stemsOf = (words: Set<string>) => new Set(Array.from(words, stem));

/**
 * The capitalised words of a text that are no fact: its names, which start no sentence, and its
 * leads, which start one and are no common word.
 */
function named(text: string): { names: string[]; leads: string[] } {
  const found = { names: [] as string[], leads: [] as string[] };
  for (const m of text.matchAll(CAPITALISED)) {
    const word = bare(m[0]);
    if (NOT_NAME.test(word)) continue;
    if (!SENTENCE_START.test(text.slice(0, m.index ?? 0))) found.names.push(word);
    else if (!COMMON.has(word)) found.leads.push(word);
  }
  return found;
}

// A word and its opposite. Each side lists the forms its stem does not join; words compare by stem.
// "on"/"off" and "yes"/"no" compare whole only ("offer" stems to "off"). "end" and "stop" are one
// side, and "min" is none ("15 min max" is minutes).
const OPPOSITES: [string, string][] = [
  ['win wins won winning', 'lose loses lost'],
  ['before', 'after'],
  ['upgrade', 'downgrade'],
  ['require', 'optional'],
  ['public', 'private'],
  ['active', 'inactive'],
  ['succeed succeeded success successful', 'fail failure'],
  ['open', 'close'],
  ['approve approval', 'reject'],
  ['enable', 'disable'],
  ['increase', 'decrease'],
  ['include', 'exclude'],
  ['accept', 'decline'],
  ['start begin began beginning', 'stop stopped end ends'],
  ['allow', 'deny denied forbid forbidden'],
  ['internal', 'external'],
  ['import', 'export'],
  ['paid', 'unpaid'],
  ['first', 'last'],
  ['most', 'least fewest'],
  ['largest biggest', 'smallest'],
  ['highest', 'lowest'],
  ['max maximum', 'minimum'],
  ['best', 'worst'],
];
// Comparatives, which say the same with the other side and the two swapped, as "before" and "after"
// do. Whole words only, and with "than" one or two words after them.
const COMPARATIVES: [string, string][] = [
  ['more', 'less fewer'],
  ['earlier', 'later'],
  ['higher', 'lower'],
  ['bigger larger', 'smaller'],
  ['older', 'newer younger'],
  ['faster', 'slower'],
];
/** Each word of a list of pairs, in the form `form` gives it, with the words of its other side. */
const sidesOf = (pairs: [string, string][], form: (word: string) => string) =>
  new Map(
    pairs.flatMap(([one, other]) => {
      const [x, y] = [one.split(' ').map(form), other.split(' ').map(form)];
      return [...x.map((s) => [s, new Set(y)] as const), ...y.map((s) => [s, new Set(x)] as const)];
    }),
  );
const OPPOSITE = sidesOf(OPPOSITES, stem);
const COMPARATIVE = sidesOf(COMPARATIVES, (word) => word);
const WHOLE_OPPOSITE = new Map([
  ['on', 'off'],
  ['off', 'on'],
  ['yes', 'no'],
  ['no', 'yes'],
]);
// A prefix that negates the rest of a word of 4 letters or more, so "to" and "into" stay apart.
const NEGATING = ['un', 'in', 'im', 'non', 'dis'];
// The pairs with nothing between their words, so "not" before one says the other: "cannot open" is
// "closed". A deal not won may still be open.
const COMPLEMENTS = new Set(
  'require public active open enable include allow internal paid on'.split(' ').map(stem),
);
// A relation between two things, which says the same with its opposite and the two swapped (task
// 165): "Deploy after the migration runs." and "Run the migration before you deploy.".
const CONVERSE = new Set(['before', 'after']);
// Words that compare two things one way ("prefers email over phone calls"). They compare only after
// a word both texts keep before them; else "over" is part of a verb ("took over").
const COMPARE = new Set(['over', 'than']);
// Words that order two things one way, read against every word both texts share.
const RELATION = new Set([...CONVERSE, ...COMPARE]);
// The forms of "be": a passive ("Jane is managed by Bob.") and the subject of "is".
const BE = new Set(['is', 'are', 'was', 'were', 'be', 'been', 'being']);
// Words that start a noun phrase: a word right after one names a thing, not a relation.
const DETERMINERS = new Set(
  'a an the this that these those our their its his her my your'.split(' '),
);
// A clause fronted with "before" or "after" and a comma, read in its plain form.
const FRONTED = /(^|[.!?;:\n][^\S\n]*)((?:before|after)\s[^,.!?;:\n]*),\s*([^.!?;:\n]*)/giu;
// The comma that sets one thing against another: "The key goes in the header, not the URL.".
const CONTRAST = /,\s*not\b/iu;
// Where a sentence splits into clauses: at "and", with or without a comma, and at ";".
const CLAUSE_END = /(?:(?<!\s)\s+)?;\s*|,\s+and\s+|(?<!\s)\s+and\s+/iu;

/** Whether word `y` is word `x` with a negating prefix. */
const prefixed = (x: string, y: string) =>
  x.length >= 4 && NEGATING.some((prefix) => y === prefix + x || y === `${prefix}-${x}`);

/** Whether word `y` says the opposite of word `x`: a pair above, or `x` with a negating prefix. */
const opposes = (x: string, y: string) =>
  WHOLE_OPPOSITE.get(x) === y || OPPOSITE.get(stem(x))?.has(stem(y)) === true || prefixed(x, y);

/** Whether `x[i]` and `y[j]` are the two sides of a comparative pair, each with "than" after it. */
const compares = (x: string[], i: number, y: string[], j: number) =>
  COMPARATIVE.get(x[i] ?? '')?.has(y[j] ?? '') === true &&
  x.slice(i + 1, i + 3).includes('than') &&
  y.slice(j + 1, j + 3).includes('than');

/** Whether the opposite words `x` and `y` are a complement pair. */
const complement = (x: string, y: string) =>
  prefixed(x, y) || prefixed(y, x) || COMPLEMENTS.has(stem(x)) || COMPLEMENTS.has(stem(y));

/** Whether a word of NEGATION ends one or two words before `words[i]`. */
const notBefore = (words: string[], i: number) =>
  [i - 1, i - 2].some(
    (k) =>
      /^(?:not|never|cannot|.+n['’]t)$/.test(words[k] ?? '') ||
      (words[k] === 'longer' && words[k - 1] === 'no'),
  );

/**
 * The stems in `shared` of the words left of `words[i]` and of those right of it, but for a word on
 * both sides, which moves nowhere.
 */
function sides(words: string[], i: number, shared: Set<string>): [Set<string>, Set<string>] {
  const side = (part: string[]) => new Set(part.map(stem).filter((word) => shared.has(word)));
  const [left, right] = [side(words.slice(0, i)), side(words.slice(i + 1))];
  const both = [...left].filter((word) => right.has(word));
  for (const word of both) {
    left.delete(word);
    right.delete(word);
  }
  return [left, right];
}

const meet = (one: Set<string>, other: Set<string>) => [...one].some((word) => other.has(word));

/** Whether words swapped sides: one goes each way, and not both sides keep one. */
const crossed = (
  left: Set<string>,
  right: Set<string>,
  toLeft: Set<string>,
  toRight: Set<string>,
) => meet(left, toRight) && meet(right, toLeft) && !(meet(left, toLeft) && meet(right, toRight));

/** Whether `word` owns the word after it: "Hooli's" in "Hooli's invoices", but not "it's". */
const owns = (word: string, next: string | undefined): next is string =>
  next !== undefined && /['’]s$/i.test(word) && !COMMON.has(bare(word));

/**
 * A text's words as contradicts reads them: a fronted clause last, and an owner after the word it
 * owns ("Hooli's invoices" as "invoices Hooli").
 */
function ordered(text: string): string[] {
  const words = Array.from(text.replace(FRONTED, '$1$3 $2').matchAll(WORD), (m) => m[0]);
  const read: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const [word, next] = [words[i] ?? '', words[i + 1]];
    if (owns(word, next)) {
      read.push(bare(next), bare(word));
      i += 1;
    } else {
      read.push(bare(word));
    }
  }
  return read;
}

/** The owner of each word a sentence owns, by stem. A thing owned "with" another is theirs both. */
function owners(sentence: string): Map<string, string> {
  const words = Array.from(sentence.matchAll(WORD), (m) => m[0]);
  return new Map(
    words.flatMap((word, i) => {
      const next = words[i + 1];
      return owns(word, next) && words[i + 2] !== 'with' ? [[stem(bare(next)), bare(word)]] : [];
    }),
  );
}

/**
 * Whether a word both sentences own has an owner in each that the other names: "Jane's manager is
 * Bob." and "Bob's manager is Jane.".
 */
function ownerSwapped(s: string, t: string): boolean {
  const [mine, theirs] = [owners(s), owners(t)];
  const [ws, wt] = [wordsOf(s), wordsOf(t)];
  return [...mine].some(([word, owner]) => {
    const other = theirs.get(word);
    return other !== undefined && other !== owner && wt.has(owner) && ws.has(other);
  });
}

/** The stems in `shared` of the words after "from" and after "to", each up to the other. */
function ends(words: string[], shared: Set<string>): [Set<string>, Set<string>] {
  const [from, to] = [new Set<string>(), new Set<string>()];
  let side: Set<string> | undefined;
  for (const word of words) {
    if (word === 'from') side = from;
    else if (word === 'to') side = to;
    else if (shared.has(stem(word))) side?.add(stem(word));
  }
  return [from, to];
}

/**
 * Whether each sentence sets one thing against another with ", not" and the two are swapped: "in the
 * header, not the URL" and "in the URL, not the header".
 */
function contrastSwapped(s: string, t: string, shared: Set<string>): boolean {
  const split = (sentence: string) => {
    const at = CONTRAST.exec(sentence);
    if (!at) return undefined;
    const before = ordered(sentence.slice(0, at.index));
    const words = [...before, 'not', ...ordered(sentence.slice(at.index + at[0].length))];
    return sides(words, before.length, shared);
  };
  const [one, other] = [split(s), split(t)];
  return one !== undefined && other !== undefined && crossed(...one, ...other);
}

/** A text's clauses (sentences split at "and" and ";"), each in the words contradicts reads. */
const clausesOf = (text: string) =>
  text
    .split(SENTENCE_END)
    .flatMap((sentence) => sentence.split(CLAUSE_END))
    .map(ordered)
    .filter((words) => words.length > 0);

/**
 * Whether the texts are the same clauses in another order ("starts at 9am and ends at 5pm"): each
 * clause, without the subject both start with and its own leading common words, is a clause of the
 * other word for word.
 */
function sameClauses(a: string, b: string): boolean {
  const [xs, ys] = [clausesOf(a), clausesOf(b)];
  if (xs.length < 2 || xs.length !== ys.length) return false;
  const [x, y] = [xs[0] ?? [], ys[0] ?? []];
  let lead = 0;
  while (lead < Math.min(x.length, y.length) - 1 && x[lead] === y[lead]) lead += 1;
  const subject = x.slice(0, lead);
  const key = (words: string[]) => {
    let rest = subject.every((word, i) => words[i] === word) ? words.slice(lead) : words;
    while (rest.length > 1 && COMMON.has(rest[0] ?? '')) rest = rest.slice(1);
    return rest.join(' ');
  };
  const [mine, theirs] = [xs.map(key).sort(), ys.map(key).sort()];
  return mine.every((clause, i) => clause === theirs[i]);
}

/** The stems of the words that hold a fact, which reassigned reads as names. */
const valuesOf = (text: string) =>
  new Set(
    Array.from(text.matchAll(WORD), (m) => m[0])
      .filter((word) => factTokens(word).length > 0)
      .map((word) => stem(bare(word))),
  );

/**
 * Whether a sentence or clause of each text is the other's with one name (or value of both) changed
 * to another, and neither text holds the other's: "Jane owns billing. Bob owns support." and the two
 * names swapped.
 */
function reassigned(xs: string[][], ys: string[][], names: Set<string>): boolean {
  const [sx, sy] = [xs.map((s) => s.map(stem)), ys.map((s) => s.map(stem))];
  const within = (s: string[], t: string[]) => s.every((word) => t.includes(word));
  const holds = (sentences: string[][], s: string[]) =>
    sentences.some((t) => within(s, t) || within(t, s));
  return sx.some(
    (s) =>
      !holds(sy, s) &&
      sy.some((t) => {
        if (t.length !== s.length || holds(sx, t)) return false;
        const [moved, into] = [
          s.filter((word, k) => word !== t[k]),
          t.filter((w, k) => w !== s[k]),
        ];
        return moved.length === 1 && names.has(moved[0] ?? '') && names.has(into[0] ?? '');
      }),
  );
}

/** Whether `words[i]` is a passive, whose doer stands after it: "be" before it and "by" after. */
const passive = (words: string[], i: number) =>
  [i - 1, i - 2].some((k) => BE.has(words[k] ?? '')) && words.slice(i + 1).includes('by');

/**
 * Whether `words[i]` names a thing, not a relation: after a determiner, alone or with a name between,
 * or in the subject of "is".
 */
const thing = (words: string[], i: number, names: Set<string>) =>
  DETERMINERS.has(words[i - 1] ?? '') ||
  (names.has(stem(words[i - 1] ?? '')) && DETERMINERS.has(words[i - 2] ?? '')) ||
  BE.has(words.slice(i + 1).find((word) => BE.has(word) || names.has(stem(word))) ?? '');

/**
 * Whether a sentence of each text holds the same words in an order that reverses who does what: at a
 * word both hold, words swap sides around it. Around "before", "after", "over" and "than" these are
 * all shared words; around another relation (no name and no thing) only the names, so a noun phrase
 * turned round is no swap. A passive on one side only puts the doer after the relation, and a
 * relation followed by "with" goes both ways. What comes after "from" and "to" swapped is one too.
 */
function reverses(x: string[], y: string[], shared: Set<string>, names: Set<string>): boolean {
  if (crossed(...ends(x, shared), ...ends(y, shared))) return true;
  for (let i = 0; i < x.length; i += 1) {
    for (let j = 0; j < y.length; j += 1) {
      const [u, v] = [x[i] ?? '', y[j] ?? ''];
      const relation = RELATION.has(u) && u === v;
      const word =
        !relation &&
        stem(u) === stem(v) &&
        shared.has(stem(u)) &&
        !names.has(stem(u)) &&
        x[i + 1] !== 'with' &&
        y[j + 1] !== 'with' &&
        !thing(x, i, names) &&
        !thing(y, j, names);
      if (!relation && !word) continue;
      const [left, right] = sides(x, i, relation ? shared : names);
      let [otherLeft, otherRight] = sides(y, j, relation ? shared : names);
      if (COMPARE.has(u) && !meet(left, otherLeft)) continue;
      if (word && passive(x, i) !== passive(y, j)) {
        [otherLeft, otherRight] = [otherRight, otherLeft];
      }
      if (crossed(left, right, otherLeft, otherRight)) return true;
    }
  }
  return false;
}

/**
 * Whether one text says the opposite of the other: "not" on one side only, or a word where the other
 * holds its opposite, between what both start and end with. A word of the lists on one side alone is
 * a rewording. Two forms of one statement are none: a converse or comparative pair with the words
 * swapped around it, "not" on one side right before a complement ("closed" and "cannot open"), and
 * the same clauses in another order. Without a converse swap, a reversed order of who does what, a
 * swapped owner, contrast, name or value is a contradiction too.
 */
function contradicts(a: string, b: string): boolean {
  if (sameClauses(a, b)) return false;
  const [x, y] = [ordered(a), ordered(b)];
  let start = 0;
  while (start < x.length && start < y.length && x[start] === y[start]) start += 1;
  let end = 0;
  while (
    end < Math.min(x.length, y.length) - start &&
    x[x.length - 1 - end] === y[y.length - 1 - end]
  ) {
    end += 1;
  }
  const content = (words: string[]) => words.filter((word) => !COMMON.has(word)).map(stem);
  const theirs = new Set(content(y));
  const shared = new Set(content(x).filter((word) => theirs.has(word)));
  const pairs: [number, number][] = [];
  let converse = false;
  for (let i = start; i < x.length - end; i += 1) {
    for (let j = start; j < y.length - end; j += 1) {
      const [u, v] = [x[i] ?? '', y[j] ?? ''];
      const comparative = compares(x, i, y, j);
      if (!comparative && !opposes(u, v) && !opposes(v, u)) continue;
      const [left, right] = sides(x, i, shared);
      const [otherLeft, otherRight] = sides(y, j, shared);
      if ((comparative || CONVERSE.has(u)) && crossed(left, right, otherLeft, otherRight)) {
        converse = true;
      } else {
        pairs.push([i, j]);
      }
    }
  }
  const names = new Set(
    [named(a), named(b)]
      .flatMap((found) => [...found.names, ...found.leads].map(stem))
      .filter((word) => shared.has(word)),
  );
  const [mine, others] = [a.split(SENTENCE_END), b.split(SENTENCE_END)];
  const [xs, ys] = [mine.map(ordered), others.map(ordered)];
  const theirValues = valuesOf(b);
  const values = [...valuesOf(a)].filter((word) => theirValues.has(word));
  // A converse pair that swapped its words says the swap itself, so no order is reversed.
  const reversed = () =>
    xs.some((s) => ys.some((t) => reverses(s, t, shared, names))) ||
    mine.some((s) => others.some((t) => ownerSwapped(s, t) || contrastSwapped(s, t, shared))) ||
    reassigned(clausesOf(a), clausesOf(b), new Set([...names, ...values]));
  if (!converse && reversed()) return true;
  const [na, nb] = [NEGATION.test(a), NEGATION.test(b)];
  if (na === nb) return pairs.length > 0;
  return !(
    pairs.length > 0 &&
    pairs.every(([i, j]) => complement(x[i] ?? '', y[j] ?? '') && notBefore(na ? x : y, na ? i : j))
  );
}

const isFrequency = (token: string) => token.startsWith('every:');

/**
 * Whether two texts hold the same facts but for names: fact tokens, frequencies, "not", and no word
 * in the place of its opposite.
 */
function sameTokens(a: string, b: string): boolean {
  const [ta, tb] = [factTokens(a), factTokens(b)];
  const rest = (tokens: string[]) => tokens.filter((token) => !isFrequency(token)).sort();
  const [x, y] = [rest(ta), rest(tb)];
  if (x.length !== y.length || x.some((token, i) => token !== y[i])) return false;
  const [fa, fb] = [new Set(ta.filter(isFrequency)), new Set(tb.filter(isFrequency))];
  if (fa.size > 0 && fb.size > 0 && (fa.size !== fb.size || [...fa].some((t) => !fb.has(t)))) {
    return false;
  }
  return !contradicts(a, b);
}

/**
 * Whether two texts hold the same facts: sameTokens (the same fact tokens in any order, frequencies
 * where both name one, nothing contradicts finds), each text's names among the other's words, and
 * one subject: when each starts a sentence with a lead whose stem the other lacks, they are about
 * two; one side alone is a rewording.
 */
export function sameFacts(a: string, b: string): boolean {
  if (!sameTokens(a, b)) return false;
  const [na, nb] = [named(a), named(b)];
  const [wa, wb] = [wordsOf(a), wordsOf(b)];
  if (!na.names.every((word) => wb.has(word)) || !nb.names.every((word) => wa.has(word))) {
    return false;
  }
  const [sa, sb] = [stemsOf(wa), stemsOf(wb)];
  return !(
    na.leads.some((word) => !sb.has(stem(word))) && nb.leads.some((word) => !sa.has(stem(word)))
  );
}

// The heading path splitMarkdown starts a chunk with ("Acme > Billing"), then a blank line.
const HEADING_PATH = /^([^\n]*[^\n.!?])\n\n/;
// Where a chunk splits into sentences: white space after . ! or ?, but not after a short capitalised
// abbreviation ("Dr.", "U.S."), and each line break.
const SENTENCE_END = /(?<=[.!?])(?<!(?:^|[\s("'“‘])\p{Lu}(?:\.?\p{L}){0,2}\.)\s+|\n+/u;

/**
 * Whether a file chunk states `text` (D14): one sentence of it says something `text` says (a shared
 * word that is no name, lead or common word), holds the same facts, names nothing `text` does not,
 * and has every name and lead stem of `text` among its words or the heading path's. Stricter than
 * sameFacts on a lead: "The Acme account is large." does not state "Lee owns the Acme account.".
 */
export function statedIn(text: string, chunk: string): boolean {
  const heading = HEADING_PATH.exec(chunk)?.[1] ?? '';
  const own = named(text);
  const words = wordsOf(text);
  return chunk
    .slice(heading.includes(' > ') ? heading.length + 2 : 0)
    .split(SENTENCE_END)
    .some((sentence) => {
      const its = named(sentence);
      const who = new Set([...its.names, ...its.leads]);
      const about = [...wordsOf(sentence)].some(
        (word) => words.has(word) && !who.has(word) && !COMMON.has(word),
      );
      if (!about || !sameTokens(text, sentence)) return false;
      const said = wordsOf(`${heading}\n${sentence}`);
      const stems = stemsOf(said);
      return (
        own.names.every((word) => said.has(word)) &&
        own.leads.every((word) => stems.has(stem(word))) &&
        its.names.every((word) => words.has(word))
      );
    });
}
