import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  endOfLines,
  firstLineOf,
  halfOf,
  isLineStart,
  readRange,
  readTail,
} from '../src/capture/tail.ts';

let file = '';
beforeEach(() => {
  file = join(mkdtempSync(join(tmpdir(), 'onebrain-tail-')), 'session.jsonl');
});

/** readTail with its bytes as text. */
const tail = (offset: number, maxBytes = 1000, ended = false) => {
  const found = readTail(file, offset, maxBytes, ended);
  return found && { text: Buffer.from(found.bytes).toString(), next: found.next };
};

describe('endOfLines', () => {
  it('is where the last whole line ends', () => {
    const end = (text: string) => {
      writeFileSync(file, text);
      return endOfLines(file);
    };
    expect([end(''), end('{"n":'), end('{"n":1}\n'), end('{"n":1}\n{"n":')]).toEqual([0, 0, 8, 8]);
    expect(end(`{"n":1}\n${'x'.repeat(200_000)}`)).toBe(8);
  });
});

describe('readTail', () => {
  it('gives the whole lines after the offset', () => {
    writeFileSync(file, '{"n":1}\n{"n":2}\n{"n":3}\n');
    expect(tail(0)).toEqual({ text: '{"n":1}\n{"n":2}\n{"n":3}\n', next: 24 });
    expect(tail(8)).toEqual({ text: '{"n":2}\n{"n":3}\n', next: 24 });
  });

  it('answers null when nothing is new', () => {
    writeFileSync(file, '');
    expect(tail(0)).toBeNull();
    writeFileSync(file, '{"n":1}\n');
    expect(tail(8)).toBeNull();
    expect(tail(8, 1000, true)).toBeNull();
    expect(tail(50)).toBeNull(); // cut short since: the sender sees that itself
  });

  it('leaves a line with no line end until it has one', () => {
    writeFileSync(file, '{"n":1}\n{"n":');
    expect(tail(0)).toEqual({ text: '{"n":1}\n', next: 8 });
    expect(tail(8)).toBeNull();
    appendFileSync(file, '2}\n');
    expect(tail(8)).toEqual({ text: '{"n":2}\n', next: 16 });
  });

  it('takes the last line without a line end only when the session ended and it is JSON', () => {
    writeFileSync(file, '{"n":1}\n{"n":2}');
    expect(tail(0)).toEqual({ text: '{"n":1}\n', next: 8 });
    expect(tail(0, 1000, true)).toEqual({ text: '{"n":1}\n{"n":2}', next: 15 });
    expect(tail(8, 1, true)).toEqual({ text: '{"n":2}', next: 15 }); // over the limit, alone
    writeFileSync(file, '{"n":1}\n{"n":');
    expect(tail(0, 1000, true)).toEqual({ text: '{"n":1}\n', next: 8 });
    expect(tail(8, 1000, true)).toBeNull();
  });

  it('takes a file that is one JSON document to its end, its last line without a line end too', () => {
    const doc = JSON.stringify({ messages: ['one', 'two'] }, null, 2);
    for (const ended of [false, true]) {
      writeFileSync(file, doc);
      expect(tail(0, 1000, ended)).toEqual({ text: doc, next: doc.length });
      // The rest of one that was too long for one part.
      expect(tail(2, 1000, ended)).toEqual({ text: doc.slice(2), next: doc.length });
      // Not whole yet, or no document: the last line waits as ever.
      const cut = doc.slice(0, -2);
      writeFileSync(file, cut);
      expect(tail(0, 1000, ended)?.next).toBe(cut.lastIndexOf('\n') + 1);
      writeFileSync(file, '{"n":1}\n}');
      expect(tail(0, 1000, ended)).toEqual({ text: '{"n":1}\n', next: 8 });
    }
  });

  it('stays within the limit, cut at a line end', () => {
    writeFileSync(file, '{"n":1}\n{"n":2}\n{"n":3}\n');
    expect(tail(0, 16)).toEqual({ text: '{"n":1}\n{"n":2}\n', next: 16 });
    expect(tail(0, 23)).toEqual({ text: '{"n":1}\n{"n":2}\n', next: 16 });
    expect(tail(16, 16)).toEqual({ text: '{"n":3}\n', next: 24 });
    // The end of the session is not in reach of the limit: the last line waits for its turn.
    writeFileSync(file, '{"n":1}\n{"n":2}');
    expect(tail(0, 10, true)).toEqual({ text: '{"n":1}\n', next: 8 });
  });

  it('gives a line over the limit alone', () => {
    const long = `{"text":"${'x'.repeat(200_000)}"}\n`;
    writeFileSync(file, `{"n":1}\n${long}{"n":2}`);
    expect(tail(0, 100)).toEqual({ text: '{"n":1}\n', next: 8 });
    expect(tail(8, 100)).toEqual({ text: long, next: 8 + long.length });
    expect(tail(8, 100, true)).toEqual({ text: long, next: 8 + long.length });
  });

  it('never cuts inside a character', () => {
    const line = `{"text":"${'é🧠'.repeat(5)}"}\n`;
    const size = Buffer.byteLength(line);
    writeFileSync(file, line.repeat(4));
    for (let max = 1; max <= size * 4; max++) {
      let read = '';
      for (let at = 0; ; ) {
        const part = tail(at, max);
        if (!part) break;
        read += part.text;
        at = part.next;
      }
      expect(read).toBe(line.repeat(4));
    }
  });
});

describe('halfOf', () => {
  const half = (text: string) => halfOf(Buffer.from(text));

  it('cuts at the last line end of the first half, else after the first line', () => {
    expect(half('1\n2\n3\n4\n')).toBe(4);
    expect(half('1\n2\n3\n')).toBe(2);
    expect(half('a long line\n2\n')).toBe(12);
    expect(half('1\na long line')).toBe(2);
  });

  it('answers null for one line, with or without its line end', () => {
    for (const text of ['', '\n', '1', '1\n', 'a long line', 'a long line\n'])
      expect(half(text)).toBeNull();
  });
});

describe('what tells a rewritten transcript', () => {
  it('reads a range again byte for byte', () => {
    writeFileSync(file, '{"n":1}\n{"n":2}');
    expect(Buffer.from(readRange(file, 8, 15)).toString()).toBe('{"n":2}');
  });

  it('answers the first line, with its line end', () => {
    writeFileSync(file, `{"text":"${'x'.repeat(100_000)}"}\n{"n":2}\n`);
    expect(firstLineOf(file).length).toBe(100_012);
    writeFileSync(file, '{"n":1}');
    expect(Buffer.from(firstLineOf(file)).toString()).toBe('{"n":1}');
    writeFileSync(file, '');
    expect(firstLineOf(file).length).toBe(0);
  });

  it('knows whether an offset is where a line starts', () => {
    writeFileSync(file, '{"n":1}\n{"n":2}\n');
    expect(isLineStart(file, 0)).toBe(true);
    expect(isLineStart(file, 8)).toBe(true);
    expect(isLineStart(file, 10)).toBe(false);
    // The end of a last line taken without its line end, which came later.
    expect(isLineStart(file, 7)).toBe(true);
    expect(isLineStart(file, 16)).toBe(true);
  });
});
