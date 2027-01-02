import { describe, expect, it } from 'vitest';
import { MAX_CHUNK, spansOf, splitMarkdown } from '../../src/chunks/split.ts';

describe('splitMarkdown', () => {
  it('prefixes each section with its heading path', () => {
    expect(splitMarkdown('# Acme\nRenewal is in March. Pricing tier: Growth.')).toEqual([
      'Acme\n\nRenewal is in March. Pricing tier: Growth.',
    ]);
    expect(splitMarkdown('Intro line\n# A\n## B\nUnder B\n## C\nUnder C\n# D\nUnder D')).toEqual([
      'Intro line',
      'A > B\n\nUnder B',
      'A > C\n\nUnder C',
      'D\n\nUnder D',
    ]);
  });

  it('keeps every piece at or under 1,200 characters, prefix included', () => {
    const paragraph = 'word '.repeat(100).trim();
    const pieces = splitMarkdown(
      `# Long\n${Array(8).fill(paragraph).join('\n\n')}\n\n${'x'.repeat(5000)}`,
    );
    expect(pieces.length).toBeGreaterThan(5);
    for (const piece of pieces) {
      expect(piece.length).toBeLessThanOrEqual(MAX_CHUNK);
      expect(piece.startsWith('Long\n\n')).toBe(true);
    }
  });

  it('does not treat # inside a code fence as a heading', () => {
    expect(splitMarkdown('# Run\n```sh\n# not a heading\necho hi\n```')).toEqual([
      'Run\n\n```sh\n# not a heading\necho hi\n```',
    ]);
  });

  it('returns one piece for text without headings, and nothing for blank text', () => {
    expect(splitMarkdown('Just a memory')).toEqual(['Just a memory']);
    expect(splitMarkdown('# Only a title')).toEqual(['# Only a title']);
    expect(splitMarkdown('  \n ')).toEqual([]);
  });

  it('says where each piece stands in the text, whatever its line ends', () => {
    const text =
      'Intro\r\n\r\n# A\r\n\r\nalpha one\r\nalpha two\n\n\nalpha three\r\n# B\r\n\r\n  beta\r\n';
    const spans = spansOf(text);
    expect(spans.map((span) => span.text)).toEqual(splitMarkdown(text));
    expect(spans.map((span) => text.slice(span.start, span.end))).toEqual([
      'Intro',
      'alpha one\r\nalpha two\n\n\nalpha three',
      'beta',
    ]);
    // Pieces of one long section: each between its own ends, none over another.
    const long = `# Long\r\n${Array.from({ length: 40 }, (_, i) => `line ${i} ${'word '.repeat(20)}`).join('\r\n')}`;
    const pieces = spansOf(long);
    expect(pieces.length).toBeGreaterThan(2);
    for (const [i, piece] of pieces.entries()) {
      expect(piece.start).toBeGreaterThanOrEqual(pieces[i - 1]?.end ?? 0);
      const lines = long.slice(piece.start, piece.end).split('\r\n');
      expect(piece.text).toBe(`Long\n\n${lines.join('\n\n')}`);
    }
    // Only headings: the text as it is, from its first character that is no white space.
    expect(spansOf('\n # Only a title \n')).toEqual([
      { text: '# Only a title', start: 2, end: 16 },
    ]);
    expect(spansOf(' \n ')).toEqual([]);
  });
});
