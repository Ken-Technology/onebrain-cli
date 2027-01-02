// A search hit names parts of a file by the place of its chunks, and a read cuts the file there
// (src/files/parts.ts). So the cut has to be the splitter's own (chunks/split.ts): the first test
// fails when one of the two changes and the other does not follow.
import { describe, expect, it } from 'vitest';
import { splitMarkdown, spansOf as splitterSpans } from '../../src/chunks/split.ts';
import {
  fileParts,
  formatParts,
  GAP,
  HIT_NEAR,
  HIT_PARTS,
  HIT_SURE,
  isWhole,
  partsOfHit,
  readParts,
  spansOf,
  splitReference,
  WHOLE_FROM,
} from '../../src/files/parts.ts';
import { normalizePath } from '../../src/tree/nodes.ts';

const words = (count: number, word: string) => Array.from({ length: count }, () => word).join(' ');
const TEXTS: Record<string, string> = {
  blank: '  \n\n ',
  'no headings': `one two three\n\nfour five\n\n\n\nsix`,
  'headings only': '# Title\n## Under it\n### Deeper',
  sections: `intro line\n\n# A\n\nalpha\n\n## B ##\n\nbeta one\nbeta two\n\n# C\n\n\ngamma\n`,
  'long section': `# Long\n\n${Array.from({ length: 40 }, (_, i) => words(12, `p${i}`)).join('\n\n')}`,
  'long paragraph': `# Lines\n\n${Array.from({ length: 80 }, (_, i) => words(6, `l${i}`)).join('\n')}`,
  'long line': `# One line\n\n${words(900, 'x')}\n\nafter it`,
  fenced: `# Code\n\n\`\`\`\n# not a heading\n${words(300, 'code')}\n\`\`\`\n\n## After\n\ntext`,
  'long heading path': `# ${words(60, 'title')}\n\n## ${words(60, 'under')}\n\n${words(400, 'body')}`,
  indented: `# List\n\n  - one\n  - two\n\n    indented block\n\n# Next\n\n\ttabbed`,
  'one chunk': '# Title\n\nOne short paragraph.',
  // Places count UTF-16 units, as the splitter's slices do: a long line of pairs is cut inside one.
  unicode: `# Ünïcödé 日本語 🙂\n\n${'🙂'.repeat(700)}\n\n## Ελληνικά\n\ne\u0301te\u0301 ${words(300, 'γάμμα')}`,
};

describe('a file in parts', () => {
  it.each(Object.entries(TEXTS))('cuts %s where splitMarkdown does', (_name, text) => {
    const spans = spansOf(text);
    expect(spans.map((span) => span.text)).toEqual(splitMarkdown(text));
    // Each piece stands in the text between its ends, in order.
    let from = 0;
    for (const span of spans) {
      expect(span.start).toBeGreaterThanOrEqual(from);
      expect(span.end).toBeGreaterThan(span.start);
      from = span.end;
    }
    expect(from).toBeLessThanOrEqual(text.length);
  });

  it.each(Object.entries(TEXTS))('the parts of %s are the whole text', (_name, text) => {
    const parts = fileParts(text);
    expect(parts.join('')).toBe(text);
    expect(parts).toHaveLength(Math.max(1, splitMarkdown(text).length));
  });

  it('reads \\r\\n as \\n, as the splitter does', () => {
    const text = '# A\r\n\r\nalpha\r\n\r\n# B\r\n\r\nbeta\r\n';
    expect(spansOf(text.replace(/\r\n/g, '\n')).map((span) => span.text)).toEqual(
      splitMarkdown(text),
    );
    expect(fileParts(text).join('')).toBe(text.replace(/\r\n/g, '\n'));
  });

  it('cuts at the places the splitter itself gives: it has no cut of its own', () => {
    expect(spansOf).toBe(splitterSpans);
    for (const text of Object.values(TEXTS)) {
      const spans = splitterSpans(text);
      expect(spans.map((span) => span.text)).toEqual(splitMarkdown(text));
      // Part n ends where piece n does, and the last one at the end of the text.
      const parts = fileParts(text);
      const ends = parts.map((_, i) => parts.slice(0, i + 1).join('').length);
      expect(ends).toEqual([...spans.map((span) => span.end).slice(0, -1), text.length]);
    }
  });

  // The splitter packs a text of only headings as it is, and reads a \r before \r\n as part of its
  // line: a cut of the text with \r\n as \n held other lines in each part than its chunk does.
  it.each([
    [
      'only headings, with \\r\\n',
      Array.from({ length: 60 }, (_, i) => `## Heading ${i} of the outline, in a few words`).join(
        '\r\n\r\n',
      ),
    ],
    [
      'a \\r before \\r\\n',
      `# A\r\n\r\n${Array.from({ length: 300 }, (_, i) => `line ${i} ${'w'.repeat(1 + (i % 7))}\r`).join('\r\n')}`,
    ],
  ])('cuts %s where its chunks end', (_name, text) => {
    const squash = (part: string) => part.replace(/\s+/g, ' ').trim();
    const chunks = splitMarkdown(text).map((chunk) => squash(chunk.replace(/^A\n\n/, '')));
    const parts = fileParts(text);
    expect(chunks.length).toBeGreaterThan(2);
    expect(parts.map((part) => squash(part.replace(/^# A/, '')))).toEqual(chunks);
    expect(parts.join('')).toBe(text.replace(/\r\n/g, '\n'));
  });

  it('keeps a heading with the part under it', () => {
    expect(fileParts(TEXTS.sections as string)).toEqual([
      'intro line',
      '\n\n# A\n\nalpha',
      '\n\n## B ##\n\nbeta one\nbeta two',
      '\n\n# C\n\n\ngamma\n',
    ]);
  });
});

describe('the parts a hit names', () => {
  it('writes numbers in order, a run as its ends', () => {
    expect(formatParts([15, 3, 7, 6, 3])).toBe('3+6-7+15');
    expect(formatParts([1])).toBe('1');
    expect(formatParts([1, 2, 3])).toBe('1-3');
  });

  it('names the best chunks of a hit, counted from 1', () => {
    const scored = (ordinals: number[]) =>
      new Map(ordinals.map((ordinal, i) => [ordinal, 1 - i / 10]));
    expect(partsOfHit(scored([0]))).toBe('1');
    expect(partsOfHit(scored([14, 2, 5, 6, 30, 31]))).toBe('3+6-7+15+31-32');
    expect(partsOfHit(scored([19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9]))).toBe('12-20');
    expect(partsOfHit(scored([14, 2, 5, 6, 40, 41, 50, 60, 70, 30, 31]))).toBe(
      '3+6-7+15+41-42+51+61+71',
    );
    // The earlier of two that score the same.
    expect(
      partsOfHit(
        new Map([
          [8, 0.5],
          [3, 0.5],
          [1, 0.5],
          [6, 0.5],
          [2, 0.5],
        ]),
      ),
    ).toBe('2-4+7+9');
    // The best HIT_PARTS, the earlier of equals: of twelve chunks, the nine that scored most.
    const twelve = new Map(
      Array.from({ length: 12 }, (_, i) => [i * 2, i < 3 ? 0.1 : 0.5] as const),
    );
    expect(partsOfHit(new Map(twelve))).toBe('7+9+11+13+15+17+19+21+23');
    expect(HIT_PARTS).toBe(9);
  });

  it('fills up with the file’s own ranking after what the search ranked of it', () => {
    const matched = new Map([
      [4, 0.3],
      [11, 0.9],
    ]);
    // The file's chunks as it ranks them itself, all as good as its best.
    const own = (ordinals: number[]) => ordinals.map((ordinal) => ({ ordinal, rank: 0.2 }));
    expect(partsOfHit(matched)).toBe('5+12');
    // Its own best first, without the ones named already, and HIT_PARTS in all.
    expect(partsOfHit(matched, own([11, 20, 4, 1]))).toBe('2+5+12+21');
    expect(partsOfHit(matched, own([30, 28, 26, 24, 22, 20, 18, 16, 14]))).toBe(
      '5+12+19+21+23+25+27+29+31',
    );
    // As many as the search ranked itself: the file's own ranking adds none.
    const many = new Map(Array.from({ length: 9 }, (_, at) => [at * 2, 1] as const));
    expect(partsOfHit(new Map(many), own([40]))).toBe('1+3+5+7+9+11+13+15+17');
    expect(partsOfHit(new Map(), own([3]))).toBe('4');
    expect(partsOfHit(new Map())).toBe('');
  });

  it('past the fourth, leaves out a part that ranks far under the file’s best', () => {
    expect([HIT_SURE, HIT_NEAR]).toEqual([4, 0.35]);
    // Eight chunks by the file's own rank: the best 0.5, so 0.175 is the least that is still named.
    const own = [0.5, 0.45, 0.1, 0.1, 0.3, 0.2, 0.17, 0.05].map((rank, ordinal) => ({
      ordinal: ordinal * 2,
      rank,
    }));
    const byRank = [...own].sort((a, b) => b.rank - a.rank);
    // By its own ranking alone: the best four, and the fifth (0.17) and the rest are left out.
    expect(partsOfHit(new Map(), byRank)).toBe('1+3+9+11');
    // The search's own order comes first, and its first four are named whatever they rank in the
    // file (5, 7, 13 and 15 here); behind them only what ranks 0.175 or more.
    const matched = new Map([4, 6, 14, 12].map((ordinal, i) => [ordinal, 1 - i / 10] as const));
    expect(partsOfHit(matched, byRank)).toBe('1+3+5+7+9+11+13+15');
    // The search's fifth is held to the same: 7 ranks 0.1 in its file and is left out.
    const five = new Map([0, 2, 8, 4, 6].map((ordinal, i) => [ordinal, 1 - i / 10] as const));
    expect(partsOfHit(five, byRank)).toBe('1+3+5+9+11');
    // A chunk the search found and the file's own ranking does not know (by meaning, not by a
    // word) stays, wherever it stands: 15 and 31 here.
    const known = byRank.filter((chunk) => chunk.ordinal !== 14);
    const seven = new Map(
      [0, 2, 8, 10, 14, 30, 4].map((ordinal, i) => [ordinal, 1 - i / 10] as const),
    );
    expect(partsOfHit(seven, known)).toBe('1+3+9+11+15+31');
  });

  it('takes a reference apart only when it ends in parts', () => {
    expect(splitReference('notes/a.md:3+6-7')).toEqual({ path: 'notes/a.md', parts: '3+6-7' });
    expect(splitReference('notes/a.md')).toEqual({ path: 'notes/a.md' });
    expect(splitReference('notes/a.md:')).toEqual({ path: 'notes/a.md:' });
    expect(splitReference('notes/a.md:three')).toEqual({ path: 'notes/a.md:three' });
    expect(splitReference('notes/a.md:3+')).toEqual({ path: 'notes/a.md:3+' });
  });
});

// A file whose own name ended like a reference (logs/run:7) would be read as part 7 of logs/run.
// There is none: every write and every read of a path goes through normalizePath, which takes no
// colon and no space. If it ever takes one, this fails, and splitReference and the CLI's read
// (apps/cli/src/commands/read.ts) have to try the whole reference as a path too.
describe('a reference and a path', () => {
  it.each(['logs/run:7', 'notes/meeting 12:30', 'a:1', 'notes/plan.md:3+6-7', 'notes/a.md:x'])(
    '%s is no path a file can have',
    (reference) => {
      expect(() => normalizePath(reference)).toThrow(/A path is letters, digits/);
    },
  );

  it('a path that a file can have is never taken apart', () => {
    for (const path of ['notes/plan.md', 'logs/run-7', 'notes/12.30', 'a/3-6-7', '2026/12/28']) {
      expect(normalizePath(path)).toBe(path);
      expect(splitReference(path)).toEqual({ path });
    }
  });
});

describe('a read of parts', () => {
  const text = TEXTS.sections as string;
  // Six parts of about the same length: two of them are a third of the file.
  const six = ['one', 'two', 'three', 'four', 'five', 'six']
    .map((word, i) => `# H${i + 1}\n\n${word}`)
    .join('\n\n');

  it('returns the named parts in the file order, with a mark where text is left out', () => {
    expect(readParts(text, '2')).toEqual({
      body: `${GAP}\n# A\n\nalpha\n${GAP}`,
      shown: '2',
      of: 4,
    });
    // Two of four are half of the file: the whole file (below). Two of six are parts.
    expect(readParts(text, '4+1')).toBeNull();
    expect(readParts(six, '6+1')).toEqual({
      body: `# H1\n\none\n${GAP}\n# H6\n\nsix`,
      shown: '1+6',
      of: 6,
    });
    expect(readParts(six, '2-3')?.body).toBe(`${GAP}\n# H2\n\ntwo\n\n# H3\n\nthree\n${GAP}`);
  });

  it('is the whole file when the named parts are half of its parts or more', () => {
    // Ten parts: four are under half, five are not, wherever they stand.
    const ten = Array.from({ length: 10 }, (_, i) => `# H${i}\n\n${'word '.repeat(40)}`).join(
      '\n\n',
    );
    expect(fileParts(ten)).toHaveLength(10);
    expect(readParts(ten, '1-4')).toMatchObject({ shown: '1-4', of: 10 });
    expect(readParts(ten, '2+4+6+8')).toMatchObject({ shown: '2+4+6+8', of: 10 });
    expect(readParts(ten, '1-5')).toBeNull();
    expect(readParts(ten, '2+4+6+7+8+10')).toBeNull();
    expect(WHOLE_FROM).toBe(0.5);
    // By count, not by text, which a search does not know: one long part of three is a part
    // read, two short ones are the whole file.
    const long = `# A\n\nshort\n\n# B\n\n${'word '.repeat(100)}\n\n# C\n\nshort`;
    expect(fileParts(long)).toHaveLength(3);
    expect(readParts(long, '2')).toMatchObject({ shown: '2', of: 3 });
    expect(readParts(long, '1+3')).toBeNull();
    expect([isWhole(1, 1), isWhole(1, 2), isWhole(1, 3), isWhole(4, 9), isWhole(5, 9)]).toEqual([
      true,
      true,
      false,
      false,
      true,
    ]);
  });

  it('a hit names no parts when a read of them is the whole file', () => {
    const own = [3, 1, 0].map((ordinal) => ({ ordinal, rank: 0.2 }));
    // Three of seven parts are a part read, three of six are the whole file, as readParts has it.
    expect(partsOfHit(new Map(), own, 7)).toBe('1-2+4');
    expect(partsOfHit(new Map(), own, 6)).toBe('');
    expect(partsOfHit(new Map([[0, 1]]), [], 1)).toBe('');
    // A file whose count is not known keeps its parts: the read decides.
    expect(partsOfHit(new Map([[0, 1]]))).toBe('1');
  });

  it('is the whole file when every part is named, or none that exists', () => {
    expect(readParts(text, '1-4')).toBeNull();
    expect(readParts(text, '1+2+3+4+9')).toBeNull();
    expect(readParts(text, '7')).toBeNull();
    expect(readParts(text, '0')).toBeNull();
    expect(readParts(text, 'two')).toBeNull();
    expect(readParts('one part', '1')).toBeNull();
  });

  it('takes 50 runs of parts and no more, and reads a run named last first as naming nothing', () => {
    const fifty = Array.from({ length: 50 }, (_, i) => `${i + 1}`).join('+');
    expect(splitReference(`a.md:${fifty}`)).toEqual({ path: 'a.md', parts: fifty });
    expect(splitReference(`a.md:${fifty}+51`)).toEqual({ path: `a.md:${fifty}+51` });
    expect(readParts(six, fifty)).toBeNull();
    expect(readParts(six, '5-2')).toBeNull();
    expect(readParts(six, '2+6-4')).toMatchObject({ shown: '2', of: 6 });
    expect(readParts(six, '000002')).toMatchObject({ shown: '2', of: 6 });
    expect(readParts(six, '1-999999')).toBeNull();
  });

  it('leaves out what a reference names past the end', () => {
    expect(readParts(text, '3+12')).toMatchObject({ shown: '3', of: 4 });
    expect(readParts(six, '5-90')).toMatchObject({ shown: '5-6', of: 6 });
  });
});
