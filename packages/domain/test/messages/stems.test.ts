// DEV-33731, DEV-33784: what a text on the message board is found by, as it goes into the index and as
// somebody types it: words, which Postgres makes stems of, and names as they are.
import { describe, expect, it } from 'vitest';
import { plain, wordsAndNames } from '../../src/messages/stems.ts';

const long = 'x'.repeat(35);

describe('wordsAndNames', () => {
  it.each([
    [
      'Both changed chargeCustomer in src/billing.ts.',
      'both changed chargecustomer charge customer in src billing ts',
      'src-billing billing-ts',
    ],
    ['charge_customer', 'charge customer', 'charge-customer'],
    ['DEV-431 and #2261', 'dev and', '431 dev-431 2261'],
    ['HTTPServer', 'httpserver http server', ''],
    ['S3Bucket', 'bucket', 's3bucket s3'],
    ['ask k7f2.1', 'ask', 'k7f2 1 k7f2-1'],
    ['It is done. Really: yes', 'it is done really yes', ''],
    ['Run /deploy, then read .env', 'run deploy then read env', ''],
    // Postgres would read this commit as the number 02e74 and an "f".
    ['Commit 02e74f1', 'commit', '02e74f1'],
    // Capitals with a plural s are one word.
    ['Two PRs and three URLs', 'two prs and three urls', ''],
    // Postgres takes what stands in < and > for a tag, and &rate; for a character.
    ['A List<Invoice> of &rate; <limit', 'a list invoice of rate limit', ''],
    ['foo(bar,baz) user_id=42', 'foo bar baz user id', 'user-id 42'],
    ["O'Brien can't", 'o brien can t', ''],
    ['Müller_Straße', 'muller strasse', 'muller-strasse'],
    ['The café in țara, Mu\u0308ller', 'the cafe in tara muller', ''],
    ['счёт за हिन्दी', 'счет за हिन्दी', ''],
    ['a, -- and ...', 'a and', ''],
    ['two\u0000words \u{1F600}', 'two words', ''],
    ['', '', ''],
  ])('%j', (text, words, names) => {
    const found = wordsAndNames(text);
    expect(found.words.join(' ')).toBe(words);
    expect(found.names.join(' ')).toBe(names);
  });

  it('gives each once, and cuts what is longer than anybody types', () => {
    expect(wordsAndNames('src/a.ts src/a.ts SRC/A.TS')).toEqual({
      words: ['src', 'a', 'ts'],
      names: ['src-a', 'a-ts'],
    });
    expect(wordsAndNames(`${long}/${long}`).names).toEqual([`${long}-${long}`]);
    expect(wordsAndNames(`a_${'z'.repeat(200)}`).names).toEqual([`a-${'z'.repeat(126)}`]);
  });

  it('keeps every one of 80 paths', () => {
    const paths = Array.from({ length: 80 }, (_, i) => `packages/area${i}/src/file${i}.test.ts`);
    const names = new Set(wordsAndNames(paths.join('\n')).names);
    for (let i = 0; i < 80; i++) {
      for (const name of [`packages-area${i}`, `src-file${i}`, `file${i}-test`, `file${i}`]) {
        expect(names, name).toContain(name);
      }
    }
  });

  it('is quick with 8,000 characters of pairs, of marks and of capitals', () => {
    const texts = [
      'a/b '.repeat(2_000),
      'a/b/'.repeat(2_000),
      Array.from({ length: 1_600 }, (_, i) => `${i % 10}${i % 7}/a`).join(' '),
      `a${'-'.repeat(7_998)}b`,
      '-'.repeat(8_000),
      'aB'.repeat(4_000),
      'é'.repeat(8_000),
    ];
    for (const text of texts) {
      // The best of ten: on a busy machine any one run can stand still for a while.
      const times = Array.from({ length: 10 }, () => {
        const start = performance.now();
        wordsAndNames(text);
        return performance.now() - start;
      });
      expect(Math.min(...times), text.slice(0, 12)).toBeLessThan(20);
    }
  });
});

it('plain takes the accents off and leaves other scripts whole', () => {
  expect(plain('Çà et là, Łódź, SØREN, æ, ı, İ')).toBe('Ca et la, Lodz, SOREN, ae, i, I');
  expect(plain('हिन्दी 한국어 日本語')).toBe('हिन्दी 한국어 日本語');
});
