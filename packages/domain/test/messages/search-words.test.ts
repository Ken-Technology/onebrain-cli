// DEV-33784: what somebody types into the message board's search, as the words the database looks for,
// and the piece of a found text that is shown.
import { describe, expect, it } from 'vitest';
import { pieceOf, searchWords } from '../../src/messages/search.ts';

const filler = (length: number) => 'rounding '.repeat(Math.ceil(length / 9)).slice(0, length);

describe('searchWords', () => {
  it.each([
    ['bill', '', '', 'bill'],
    ['billing ', 'billing', '', ''],
    ['rounding refu', 'rounding', '', 'refu'],
    ['   ', '', '', ''],
    ['', '', '', ''],
    // A name is its neighbours, and the last two are still being typed.
    ['"DEV-431"', '', '', 'dev-431'],
    ['DEV-431 ', '', 'dev-431', ''],
    ['dev-3', '', '', 'dev-3'],
    ['packages/db/sql/42', '', 'packages-db db-sql', 'sql-42'],
    ['2261 ', '', '2261', ''],
    ['4d3bc', '', '', '4d3bc'],
    // Marks at a word's ends, and what is nothing else.
    ['(src/billing.ts), #2261 -- .env', '', 'src-billing billing-ts 2261', 'env'],
    ['billing -', 'billing', '', ''],
    ['two\nlines\tand', 'two lines', '', 'and'],
    ['List<Invoice> b', 'list invoice', '', 'b'],
    ["it's\\x", 'it', '', 's-x'],
    ['Cafe\u0301 Mu\u0308ller', 'cafe', '', 'muller'],
    ['Straße \u0000', 'strasse', '', ''],
  ])('%j', (q, words, names, last) => {
    const list = (text: string) => text.split(' ').filter(Boolean);
    expect(searchWords(q)).toMatchObject({ words: list(words), names: list(names), last });
  });

  it('keeps each name as it was typed, to mark it in what is found', () => {
    expect(searchWords('see src/Billing.ts and DEV-4').typed).toEqual(['src/billing.ts', 'dev-4']);
  });

  it('takes the first 10 words, and none of those after them as the one being typed', () => {
    const ten = [...'abcdefghij'];
    expect(searchWords(ten.join(' '))).toMatchObject({ words: ten.slice(0, 9), last: 'j' });
    expect(searchWords(`${ten.join(' ')} more`)).toMatchObject({ words: ten, last: '' });
  });
});

describe('pieceOf', () => {
  const marked = (text: string, words: string[]) => {
    const piece = pieceOf(text, words);
    expect(piece.text.length).toBeLessThanOrEqual(160);
    return { ...piece, marks: piece.marks.map(([start, end]) => piece.text.slice(start, end)) };
  };

  it('shows a short text whole, and marks each word that starts with one of these', () => {
    expect(pieceOf('Billing is done, ask bill.', ['bill'])).toEqual({
      text: 'Billing is done, ask bill.',
      marks: [
        [0, 7],
        [21, 25],
      ],
    });
    expect(marked('The rounding was refused twice', ['rounding', 'refu']).marks).toEqual([
      'rounding',
      'refused',
    ]);
    expect(marked('A handbill', ['bill']).marks).toEqual([]);
  });

  it('cuts a long text at spaces around the first match', () => {
    const start = marked(`Billing is done. ${filler(2_000)}`, ['billing']);
    expect(start.text).toMatch(/^Billing is done\. (rounding )+rounding\.\.\.$/);
    expect(start.marks).toEqual(['Billing']);

    const middle = marked(`${filler(1_000)} the Billing is done ${filler(1_000)}`, ['bill']);
    expect(middle.text).toMatch(/^\.\.\.rounding .*the Billing is done .*rounding\.\.\.$/);
    expect(middle.text.length).toBeGreaterThan(130);
    expect(middle.marks).toEqual(['Billing']);

    const end = marked(`${filler(2_000)} the billing`, ['billing']);
    expect(end.text).toMatch(/^\.\.\.rounding .* the billing$/);
    expect(end.text.length).toBeGreaterThan(130);
    expect(end.marks).toEqual(['billing']);
  });

  it('marks the part of a name, and a name with marks in it whole', () => {
    expect(pieceOf('See src/billing.ts', ['billing'])).toEqual({
      text: 'See src/billing.ts',
      marks: [[8, 15]],
    });
    expect(marked('See chargeCustomer now', ['charge']).marks).toEqual(['chargeCustomer']);
    expect(marked('See chargeCustomer now', ['customer']).marks).toEqual(['Customer']);
    expect(marked('DEV-431 and DEV-4310, not DEV-99', ['DEV-431']).marks).toEqual([
      'DEV-431',
      'DEV-4310',
    ]);
    expect(marked('#2261', ['2261']).marks).toEqual(['2261']);
  });

  it('is the start of the text when no word starts so, as with happy stored as happi', () => {
    expect(pieceOf('They are happy', ['happi'])).toEqual({ text: 'They are happy', marks: [] });
    const none = pieceOf(filler(2_000), ['happi']);
    expect(none.text).toMatch(/^(rounding )+rounding\.\.\.$/);
    expect(none.marks).toEqual([]);
    expect(pieceOf('', ['happi'])).toEqual({ text: '', marks: [] });
    expect(pieceOf('Nothing asked', [])).toEqual({ text: 'Nothing asked', marks: [] });
  });

  it('puts lines into one, and cuts a text without a space, never inside of a character', () => {
    expect(marked('\n Two\n\n\tlines of  billing\n', ['billing'])).toEqual({
      text: 'Two lines of billing',
      marks: ['billing'],
    });
    const long = marked('x'.repeat(2_000), ['xx']);
    expect(long.text).toBe(`${'x'.repeat(long.text.length - 3)}...`);
    expect(long.marks).toHaveLength(1);
    const faces = pieceOf(`${'\u{1F600}'.repeat(200)}bill${'\u{1F600}'.repeat(200)}`, ['bill']);
    // Half a character would come back as another one.
    expect(Buffer.from(faces.text).toString()).toBe(faces.text);
    expect(faces.text.length).toBeLessThanOrEqual(160);
    expect(faces.text.slice(...(faces.marks[0] as [number, number]))).toBe('bill');
    // Letters that get longer or shorter without their accent move no mark.
    expect(marked('\u0130\u0130\u0130 ß Mu\u0308 Billing', ['bill']).marks).toEqual(['Billing']);
  });

  it('marks a word with an accent for the one without, and the other way round', () => {
    expect(marked('Im Café: Müller, größer', ['cafe', 'mull', 'gross']).marks).toEqual([
      'Café',
      'Müller',
      'größer',
    ]);
    expect(marked('Mu\u0308ller and Muller', ['müller']).marks).toEqual(['Mu\u0308ller', 'Muller']);
  });
});
