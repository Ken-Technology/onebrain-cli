import type { MemoryKind, ParsedQuery } from '../types.ts';

const DAY_MS = 86_400_000;
// A month's English name or its start; `sept` before `sep`, so the longer form is consumed.
const MONTH =
  '(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)';
const MONTH_STARTS = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
];
const ORDINAL = '(\\d{1,2})(?:st|nd|rd|th)?';
// Four digits and no fifth: "march 20241" names no year.
const YEAR = '(?:,?\\s+(\\d{4})(?!\\d))?';

const KIND_WORDS: [MemoryKind, RegExp][] = [
  ['decision', /\b(decide|decides|decided|deciding|decision|decisions)\b/i],
  ['preference', /\b(prefer|prefers|preferred|preference|preferences)\b/i],
  ['procedure', /\b(how to|how do i|how do we)\b/i],
];
const WHO =
  /^\s*who\b(?!m)|\bwho\s+(knows|owns|owned|worked|works|wrote|writes|handles|handled|is responsible|is in charge|can help)\b/i;

type Range = { from: Date; to?: Date };

/** Midnight UTC. setUTCFullYear keeps year 25 as 25, where Date.UTC would make it 1925. */
function utc(year: number, month: number, day: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  return date;
}
const monthOf = (word: string) => MONTH_STARTS.indexOf(word.slice(0, 3).toLowerCase());
/**
 * The date, or null when it does not exist: 30 February would roll into March, and Postgres has
 * no year 0 (1 BC comes right before 1 AD), so a range from it would fail the search.
 */
function dateOf(year: number, month: number, day: number): Date | null {
  const date = utc(year, month, day);
  return year >= 1 && date.getUTCMonth() === month && date.getUTCDate() === day ? date : null;
}
/**
 * With no year: the latest such date that is not after today. That is this year's or last
 * year's, but 29 February can be up to eight years back (2100 is not a leap year).
 */
function pastDate(month: number, day: number, year: string | undefined, today: Date): Date | null {
  if (year) return dateOf(Number(year), month, day);
  for (let back = 0; back <= 8; back++) {
    const date = dateOf(today.getUTCFullYear() - back, month, day);
    if (date && date <= today) return date;
  }
  return null;
}

/**
 * The first time phrase, in a fixed order; null when there is none. Every date is UTC.
 * "in <month>" is not a phrase: it usually names the fact ("Acme renews in March"), not when
 * the memory was saved, so a range on `validFrom` would drop the right answer.
 */
function timeRange(query: string, now: Date): Range | null {
  const today = utc(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const days = (n: number) => new Date(today.getTime() + n * DAY_MS);
  if (/\btoday\b/i.test(query)) return { from: today, to: days(1) };
  if (/\byesterday\b/i.test(query)) return { from: days(-1), to: today };
  if (/\blast\s+week\b/i.test(query)) {
    const monday = days(-((today.getUTCDay() + 6) % 7));
    return { from: new Date(monday.getTime() - 7 * DAY_MS), to: monday };
  }
  if (/\blast\s+month\b/i.test(query)) {
    return {
      from: utc(today.getUTCFullYear(), today.getUTCMonth() - 1, 1),
      to: utc(today.getUTCFullYear(), today.getUTCMonth(), 1),
    };
  }
  // (?!\d), not \b: "2026-03-05T10:00" is a date with a time after it.
  let m = /\bsince\s+(\d{4})-(\d{2})-(\d{2})(?!\d)/i.exec(query);
  if (m) {
    const date = dateOf(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return date ? { from: date } : null;
  }
  m = new RegExp(`\\bsince\\s+${ORDINAL}\\s+${MONTH}\\b${YEAR}`, 'i').exec(query);
  if (m) {
    const date = pastDate(monthOf(m[2] as string), Number(m[1]), m[3], today);
    return date ? { from: date } : null;
  }
  m = new RegExp(`\\bsince\\s+${MONTH}\\s+${ORDINAL}\\b${YEAR}`, 'i').exec(query);
  if (m) {
    const date = pastDate(monthOf(m[1] as string), Number(m[2]), m[3], today);
    return date ? { from: date } : null;
  }
  m = new RegExp(`\\bsince\\s+${MONTH}\\b${YEAR}`, 'i').exec(query);
  if (m) {
    const date = pastDate(monthOf(m[1] as string), 1, m[2], today);
    return date ? { from: date } : null;
  }
  return null;
}

/**
 * Reads a search query with no model call (D30): the first time phrase becomes a UTC range
 * (`from` inclusive, `to` exclusive), kind words become memory kinds, and a "who" question is
 * marked. `text` is the query as given, phrases left in. Keys for what was not found are left out.
 */
export function parseQuery(query: string, now: Date): ParsedQuery {
  const parsed: ParsedQuery = { text: query };
  const range = timeRange(query, now);
  if (range) {
    parsed.from = range.from;
    if (range.to) parsed.to = range.to;
  }
  const kinds = KIND_WORDS.filter(([, words]) => words.test(query)).map(([kind]) => kind);
  if (kinds.length > 0) parsed.memoryKinds = kinds;
  if (WHO.test(query)) parsed.who = true;
  return parsed;
}
