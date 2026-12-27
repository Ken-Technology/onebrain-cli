import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';

/** Reading a transcript its client is still writing: whole lines only, from a byte offset on. */

export type Tail = { bytes: Uint8Array; next: number };

const LINE_END = 0x0a;
/** How much is read at once while looking for the end of a long line. */
const CHUNK = 64 * 1024;
/** How much of two files is compared at once. */
const COMPARED = 1024 * 1024;

/** The whole lines after `offset`, at most `maxBytes` (more only for one longer line). */
export function readTail(
  path: string,
  offset: number,
  maxBytes: number,
  ended: boolean,
): Tail | null {
  return withFile(path, (fd, size) => {
    if (size <= offset) return null;
    let bytes = read(fd, offset, Math.min(size, offset + maxBytes));
    let end = bytes.lastIndexOf(LINE_END) + 1;
    if (end === 0) {
      bytes = readLine(fd, offset, size);
      if (bytes.at(-1) === LINE_END) end = bytes.length;
    }
    // The last line of a session that ended may never get its line end. One that is no JSON was
    // cut off while it was written, or still is being written.
    // A file that is one JSON document has its last line without one too, and that line is no JSON.
    const toTheEnd = offset + bytes.length === size;
    if (toTheEnd && end < bytes.length) {
      const whole = () => (offset === 0 ? bytes : read(fd, 0, size));
      const isLast = ended && isJson(bytes.subarray(end));
      if (isLast || (opensDocument(readLine(fd, 0, size)) && isJson(whole()))) end = bytes.length;
    }
    return end === 0 ? null : { bytes: bytes.subarray(0, end), next: offset + end };
  });
}

/** The bytes from `start` to `end`: a part that was cut before, to send it again as it was. */
export function readRange(path: string, start: number, end: number): Uint8Array {
  return withFile(path, (fd, size) => read(fd, start, Math.min(size, end)));
}

/** How much of a part its first half is, cut at a line end near its middle. Null: it is one line. */
export function halfOf(bytes: Uint8Array): number | null {
  if (bytes.length < 2) return null;
  const middle = bytes.length >> 1;
  const end = bytes.lastIndexOf(LINE_END, middle - 1) + 1 || bytes.indexOf(LINE_END, middle) + 1;
  return end === 0 || end === bytes.length ? null : end;
}

/** The first line with its line end, when it has one. */
export function firstLineOf(path: string): Uint8Array {
  return withFile(path, (fd, size) => readLine(fd, 0, size));
}

/** Whether a file's first line is only the start of a document, as in JSON written over many lines. */
export function opensDocument(first: Uint8Array): boolean {
  return /^\s*[{[]/.test(Buffer.from(first.subarray(0, CHUNK)).toString('utf8')) && !isJson(first);
}

/** What the Python script (from-script.ts) notes of a first line: the SHA-1 of its first 4096 bytes. */
export const scriptHashOf = (line: Uint8Array) =>
  createHash('sha1').update(line.subarray(0, 4096)).digest('hex');

/**
 * Whether a line starts at `offset`, or the line before it ends there: a last line that was taken
 * without its line end may have got it since. False: the text before the offset is not what it was.
 */
export function isLineStart(path: string, offset: number): boolean {
  if (offset === 0) return true;
  return withFile(path, (fd, size) => {
    const around = read(fd, offset - 1, Math.min(size, offset + 1));
    return around[0] === LINE_END || around.length < 2 || around[1] === LINE_END;
  });
}

/**
 * From which byte on a transcript was said after `until`: the first line that gives a later time,
 * with no earlier one after it. `isNew`: the whole session began later. One whose lines give no time
 * did when its file was made later (`made`), and is else all from before.
 */
export function saidSince(
  bytes: Buffer,
  until: string,
  made: number | null,
): { from: number; isNew: boolean } {
  const moment = Date.parse(until);
  let since: number | null = null;
  let earlier = false;
  for (let at = 0; at < bytes.length; ) {
    const end = bytes.indexOf(LINE_END, at) + 1 || bytes.length;
    const time = timeIn(bytes.toString('utf8', at, end));
    if (time !== null && time > moment) since ??= at;
    else if (time !== null) {
      since = null;
      earlier = true;
    }
    at = end;
  }
  const isNew = !earlier && (since !== null || (made !== null && made > moment));
  return { from: since ?? (isNew ? 0 : bytes.length), isNew };
}

/** When a line was written, as each client notes it; `startTime` is of Gemini CLI's first line. */
function timeIn(line: string): number | null {
  try {
    const record = JSON.parse(line);
    const time = Date.parse(record?.timestamp ?? record?.startTime);
    return Number.isNaN(time) ? null : time;
  } catch {
    return null;
  }
}

/** When a file was made. Null: not told. Some disks give the time of its last change for it. */
export function madeAt(path: string): number | null {
  const file = statSync(path, { throwIfNoEntry: false });
  return file && file.birthtimeMs < file.ctimeMs ? file.birthtimeMs : null;
}

/** Where the last whole line up to `limit` ends: 0 when there is none. */
export function endOfLines(path: string, limit = Number.POSITIVE_INFINITY): number {
  return withFile(path, (fd, size) => {
    for (let end = Math.min(size, limit); end > 0; end -= CHUNK) {
      const start = Math.max(0, end - CHUNK);
      const at = read(fd, start, end).lastIndexOf(LINE_END);
      if (at !== -1) return start + at + 1;
    }
    return 0;
  });
}

/** Of a line without its line end, which a last line may get later. */
export const hashOf = (line: Uint8Array): string =>
  createHash('sha256')
    .update(line.at(-1) === LINE_END ? line.subarray(0, -1) : line)
    .digest('hex');

/** The line that ends at `offset`: the last one of what was sent up to there. */
export const lineBefore = (path: string, offset: number): Uint8Array =>
  readRange(path, endOfLines(path, offset - 1), offset);

/** How many bytes two files start with alike. `from`: up to where they were alike before. */
export function alikeUpTo(a: string, b: string, from: number): number {
  return withFile(a, (one, oneSize) =>
    withFile(b, (other, otherSize) => {
      const size = Math.min(oneSize, otherSize);
      for (let at = Math.min(from, size); at < size; ) {
        const end = Math.min(size, at + COMPARED);
        const [left, right] = [read(one, at, end), read(other, at, end)];
        if (!left.equals(right)) return at + left.findIndex((byte, n) => byte !== right[n]);
        if (left.length === 0) return at; // cut short since its size was taken
        at += left.length;
      }
      return size;
    }),
  );
}

/** `work` on the open file and its size, taken once: what is written meanwhile is for the next look. */
function withFile<T>(path: string, work: (fd: number, size: number) => T): T {
  const fd = openSync(path, 'r');
  try {
    return work(fd, fstatSync(fd).size);
  } finally {
    closeSync(fd);
  }
}

function read(fd: number, start: number, end: number): Buffer {
  const bytes = Buffer.alloc(Math.max(0, end - start));
  let done = 0;
  while (done < bytes.length) {
    const count = readSync(fd, bytes, done, bytes.length - done, start + done);
    if (count === 0) break; // cut short since its size was taken
    done += count;
  }
  return bytes.subarray(0, done);
}

/** The line at `start` with its line end, or all there is up to `size` when it has none yet. */
function readLine(fd: number, start: number, size: number): Buffer {
  const chunks: Buffer[] = [];
  for (let at = start; at < size; ) {
    const chunk = read(fd, at, Math.min(size, at + CHUNK));
    if (chunk.length === 0) break;
    const end = chunk.indexOf(LINE_END) + 1;
    chunks.push(end === 0 ? chunk : chunk.subarray(0, end));
    if (end !== 0) break;
    at += chunk.length;
  }
  return Buffer.concat(chunks);
}

function isJson(bytes: Uint8Array): boolean {
  try {
    JSON.parse(Buffer.from(bytes).toString('utf8'));
    return true;
  } catch {
    return false;
  }
}
