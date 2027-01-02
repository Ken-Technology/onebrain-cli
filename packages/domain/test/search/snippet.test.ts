// What a search hit shows of a long text (DEV-35567): the passage that says most about the query.
import { describe, expect, it } from 'vitest';
import { buildSnippet, type SnippetWork } from '../../src/search/snippet.ts';

const filler = (sentence: string, times: number) => `${sentence} `.repeat(times);

describe('buildSnippet', () => {
  it('gives a text of at most max characters back whole, white space collapsed', () => {
    expect(buildSnippet('Acme  renews\nin April.', 'anything')).toBe('Acme renews in April.');
    expect(buildSnippet('x'.repeat(240), 'x')).toHaveLength(240);
  });

  it('shows the passage with the telling words, not the first place a common one stands', () => {
    const text = `Harrowgate contract > Terms The contract is yearly. ${filler('The fees are due in the month after the invoice.', 12)}Backups of the data stay in the Frankfurt region and never leave Germany. ${filler('The team meets on Mondays.', 12)}`;
    const snippet = buildSnippet(text, 'Where are the backups of the data kept?');
    expect(snippet).toContain('stay in the Frankfurt region');
    expect(snippet.startsWith('...')).toBe(true);
    expect(snippet.endsWith('...')).toBe(true);
    // max characters of the text, and the two marks.
    expect(snippet.length).toBeLessThanOrEqual(246);
    // It starts at a word, up to 60 characters before its first match.
    const body = snippet.slice(3);
    expect(text).toContain(` ${body.slice(0, 20)}`);
    expect(body.toLowerCase().search(/\b(where|are|the|back|of|data|kept)/)).toBeLessThanOrEqual(
      60,
    );
  });

  it('takes the earliest of passages that weigh the same, and the start with no match', () => {
    const text = `${filler('Renewal is in March.', 20)}${filler('Other words follow here.', 20)}`;
    expect(buildSnippet(text, 'renewal').startsWith('Renewal is in March.')).toBe(true);
    expect(buildSnippet(text, 'zebra quartz').startsWith('Renewal is in March.')).toBe(true);
    expect(buildSnippet(text, 'zebra quartz').endsWith('...')).toBe(true);
  });

  it('matches a query word on its first four letters, where a word starts', () => {
    const text = `${filler('The database holds the rest.', 20)}Our base camp moved to Skipton in the spring. ${filler('Nothing else changed.', 20)}`;
    // "base" is inside "database" forty times and a word of its own once.
    expect(buildSnippet(text, 'base')).toContain('base camp moved to Skipton');
    expect(buildSnippet(text, 'Skiptonian winters')).toContain('moved to Skipton');
  });

  // The work is counted, not timed: a time measures how busy the machine is as much as the code,
  // and 500 ms was once passed by a function that takes 5 to 20 (DEV-35567).
  it('keeps to a smaller max, and on a text full of matches does work that grows with the text, up to a fixed number of matches', () => {
    // Ten places a query word stands in each sentence.
    const workOn = (sentences: number): SnippetWork => {
      const work = { matches: 0, steps: 0 };
      const text = filler('The plan of the team is the plan of the year.', sentences);
      const snippet = buildSnippet(text, 'the plan of the team for the year', 120, work);
      expect(snippet.length).toBeLessThanOrEqual(123);
      return work;
    };
    // Under the most matches kept: four times the text has four times the matches, and the search
    // over them takes four times the steps. One that looked at every match from each match would
    // take sixteen times.
    const short = workOn(40);
    const fourfold = workOn(160);
    expect(short.matches).toBe(400);
    expect(fourfold.matches).toBe(1_600);
    expect(short.steps).toBeGreaterThan(short.matches);
    expect(fourfold.steps / short.steps).toBeGreaterThan(3);
    expect(fourfold.steps / short.steps).toBeLessThan(5);
    // Past it (MATCHES_MAX, 2,000): a text four times as long is not searched any further.
    const long = workOn(2_000);
    expect(long.matches).toBe(2_000);
    expect(workOn(8_000)).toEqual(long);
  });

  it('answers the same with and without the count of its work', () => {
    const text = `${filler('The fees are due in the month after the invoice.', 30)}Backups stay in the Frankfurt region. ${filler('The team meets on Mondays.', 30)}`;
    const query = 'where are the backups of the team';
    expect(buildSnippet(text, query, 240, { matches: 0, steps: 0 })).toBe(
      buildSnippet(text, query),
    );
  });
});
