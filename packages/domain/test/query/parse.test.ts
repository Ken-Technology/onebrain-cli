import { describe, expect, it } from 'vitest';
import { parseQuery } from '../../src/query/parse.ts';

const NOW = new Date('2026-11-23T15:30:00Z'); // a Monday
const SUNDAY = new Date('2026-11-29T10:00:00Z');
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const range = (query: string, now = NOW) => {
  const parsed = parseQuery(query, now);
  return { from: parsed.from?.toISOString(), to: parsed.to?.toISOString() };
};
const iso = (d: string) => day(d).toISOString();

describe('parseQuery', () => {
  it('leaves a plain query as it is, with no other key', () => {
    expect(parseQuery('acme renewal', NOW)).toStrictEqual({ text: 'acme renewal' });
  });

  it('keeps the phrases in the text', () => {
    expect(parseQuery('what did we decide last week', NOW).text).toBe(
      'what did we decide last week',
    );
  });

  it.each([
    ['notes from today', '2026-11-23', '2026-11-24'],
    ['TODAY', '2026-11-23', '2026-11-24'],
    ['what changed yesterday', '2026-11-22', '2026-11-23'],
    ['pricing calls last week', '2026-11-16', '2026-11-23'],
    ['pricing calls Last Week', '2026-11-16', '2026-11-23'],
    ['renewals last month', '2026-10-01', '2026-11-01'],
  ])('%s is [%s, %s)', (query, from, to) => {
    expect(range(query)).toEqual({ from: iso(from), to: iso(to) });
  });

  it.each([
    ['changes since 2026-03-05', '2026-03-05'],
    ['since march 5', '2026-03-05'],
    ['since March 5th, 2024', '2024-03-05'],
    ['since 5 march', '2026-03-05'],
    ['since 21st feb 2025', '2025-02-21'],
    ['since december 5', '2025-12-05'],
    ['since march', '2026-03-01'],
    ['since december', '2025-12-01'],
    ['since nov 2025', '2025-11-01'],
  ])('%s starts on %s and has no end', (query, from) => {
    expect(range(query)).toEqual({ from: iso(from), to: undefined });
  });

  it('takes the week before the current ISO week on a Sunday too', () => {
    expect(range('last week', SUNDAY)).toEqual({ from: iso('2026-11-16'), to: iso('2026-11-23') });
  });

  it('crosses the year for last month in January', () => {
    expect(range('last month', new Date('2026-01-15T08:00:00Z'))).toEqual({
      from: iso('2025-12-01'),
      to: iso('2026-01-01'),
    });
  });

  it.each(['in march', 'the review in Sept', 'in november', 'in may 2024', 'in jan, 2025'])(
    '%s sets no range: a month after "in" names the fact, not when it was saved',
    (query) => {
      expect(range(query)).toEqual({ from: undefined, to: undefined });
    },
  );

  it('leaves "Acme renews in March" as a plain query', () => {
    expect(parseQuery('Acme renews in March', NOW)).toStrictEqual({
      text: 'Acme renews in March',
    });
  });

  it('sets no range for a date that does not exist or a month outside since', () => {
    expect(range('since february 30')).toEqual({ from: undefined, to: undefined });
    expect(range('since 2026-02-30')).toEqual({ from: undefined, to: undefined });
    expect(range('march to the office')).toEqual({ from: undefined, to: undefined });
    expect(range('logged in maybe')).toEqual({ from: undefined, to: undefined });
  });

  it('reads a date followed by a time, but not one followed by another digit', () => {
    expect(range('since 2026-03-05T10:00')).toEqual({ from: iso('2026-03-05'), to: undefined });
    expect(range('changes since 2026-03-05T10:00:00Z')).toEqual({
      from: iso('2026-03-05'),
      to: undefined,
    });
    expect(range('since 2026-03-055')).toEqual({ from: undefined, to: undefined });
  });

  it.each([
    ['since march 5, 20241', '2026-03-05'],
    ['since 5 march 20241', '2026-03-05'],
    ['since march 20241', '2026-03-01'],
  ])('%s takes no year from the longer number: %s', (query, from) => {
    expect(range(query)).toEqual({ from: iso(from), to: undefined });
  });

  it('keeps a year below 100 as written, and sets no range for year 0', () => {
    expect(range('since 0025-03-05')).toEqual({ from: iso('0025-03-05'), to: undefined });
    expect(range('since march 5, 0099')).toEqual({ from: iso('0099-03-05'), to: undefined });
    expect(range('since nov 0042')).toEqual({ from: iso('0042-11-01'), to: undefined });
    // Postgres has no year 0 (1 BC comes before 1 AD), so the search would fail on it.
    expect(parseQuery('since 0000-03-05', NOW)).toStrictEqual({ text: 'since 0000-03-05' });
    expect(parseQuery('since may 0000', NOW)).toStrictEqual({ text: 'since may 0000' });
  });

  it.each([
    ['since february 29', NOW.toISOString(), '2024-02-29'],
    ['since 29th feb', NOW.toISOString(), '2024-02-29'],
    ['since feb 29', '2028-01-10T12:00:00Z', '2024-02-29'],
    ['since feb 29', '2028-02-29T05:00:00Z', '2028-02-29'],
    ['since feb 29', '2028-03-01T00:00:00Z', '2028-02-29'],
    // 2100 is not a leap year: eight years back to the one before.
    ['since feb 29', '2104-01-10T00:00:00Z', '2096-02-29'],
  ])('%s on %s starts on the latest 29 February that has passed, %s', (query, now, from) => {
    expect(range(query, new Date(now))).toEqual({ from: iso(from), to: undefined });
  });

  it('sets no range for 29 February in a year that has none', () => {
    expect(range('since february 29, 2026')).toEqual({ from: undefined, to: undefined });
  });

  it('takes the first phrase in its fixed order', () => {
    expect(range('yesterday or today')).toEqual({ from: iso('2026-11-23'), to: iso('2026-11-24') });
    expect(range('last month, since 2026-06-01')).toEqual({
      from: iso('2026-10-01'),
      to: iso('2026-11-01'),
    });
    expect(range('in march, since 2026-06-01')).toEqual({ from: iso('2026-06-01'), to: undefined });
  });

  it.each([
    ['what did we decide about pricing', ['decision']],
    ['Decisions on the Acme renewal', ['decision']],
    ['which tier does Acme prefer', ['preference']],
    ['preferred vendors', ['preference']],
    ['how to rotate the database password', ['procedure']],
    ['How do we deploy the worker', ['procedure']],
    [
      'preferences and decisions for Acme, and how to file them',
      ['decision', 'preference', 'procedure'],
    ],
  ])('%s asks for %j', (query, kinds) => {
    expect(parseQuery(query, NOW).memoryKinds).toEqual(kinds);
  });

  it('finds no kind in words that only contain one', () => {
    expect(parseQuery('undecided preferential howto', NOW).memoryKinds).toBeUndefined();
  });

  it.each([
    ['who knows the Acme contract', true],
    ['Who owns billing?', true],
    ['  who is on call', true],
    ['the person who wrote the runbook', true],
    ['someone who is responsible for renewals', true],
    ['notes from the whoami command', undefined],
    ['to whom it may concern', undefined],
    ['the who and the what', undefined],
  ])('%s is who: %s', (query, who) => {
    expect(parseQuery(query, NOW).who).toBe(who);
  });

  it('combines a range, a kind and who', () => {
    expect(parseQuery('who decided the price last month', NOW)).toEqual({
      text: 'who decided the price last month',
      from: day('2026-10-01'),
      to: day('2026-11-01'),
      memoryKinds: ['decision'],
      who: true,
    });
  });
});
