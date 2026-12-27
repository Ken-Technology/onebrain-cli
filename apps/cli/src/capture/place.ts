import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import type { SessionState } from './state.ts';
import {
  endOfLines,
  firstLineOf,
  hashOf,
  isLineStart,
  lineBefore,
  opensDocument,
  readRange,
  readTail,
} from './tail.ts';
import { liveFile } from './target.ts';

/**
 * What of each session file never goes over a connection (connection.ts), by its place in the file. What
 * a line says of its time counts for nothing: a clock may be wrong, and some clients note no time.
 */

/** From which byte on, and up to which. */
export type Stretch = [from: number, to: number];

export type Held = {
  /** In their order, with something between them. */
  closed: Stretch[];
  /** Of one that is over: up to where its text was said while it was not. */
  end?: number;
  /** The hash of the line that ends at `end`, or where `closed` does: with another one there the file is anew. */
  last?: string | undefined;
};

/** By the session's own id, then by a hash of where the file is. */
export type Connection = { files: Record<string, Record<string, Held>> };

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
/** Every client names a session's file by its id: a copy of it elsewhere has the same name. */
export const sessionIn = (path: string): string => {
  const name = basename(path).replace(/\.jsonl?$/, '');
  return name.match(UUID)?.at(-1)?.toLowerCase() ?? name;
};

/** Says nothing about the path. */
export function placeOf(path: string): string {
  let real = path;
  try {
    real = realpathSync(path);
  } catch {}
  return createHash('sha256').update(real).digest('hex').slice(0, 16);
}

/** What is kept of one that is over, for when the same person comes back. */
export const overFile = (home: string, id: string) => liveFile(home, `${id}.over`);

/** Null: there is none. It throws when nobody can read it: then nobody can tell what may be sent. */
export function readConnection(file: string): Connection | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const { files } = JSON.parse(text) as Connection;
  const isWhole = Object.values(files).every((places) =>
    Object.values(places).every(({ closed }) => Array.isArray(closed)),
  );
  if (!isWhole) throw new Error('not a connection');
  return { files };
}

/** One list of them, in order, with what touches put together. */
export function joined(all: Stretch[]): Stretch[] {
  const out: Stretch[] = [];
  for (const [from, to] of [...all].sort(([a], [b]) => a - b)) {
    const last = out.at(-1);
    if (from >= to) continue;
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

/** What is held of a session file. Of one that was copied or moved since: all that is of its session. */
export function heldIn({ files }: Connection, path: string): Held {
  const places = files[sessionIn(path)] ?? {};
  const all = Object.values(places);
  const own = all.length > 0 ? places[placeOf(path)] : undefined;
  const endOf = ({ closed }: Held) => closed.at(-1)?.[1] ?? 0;
  return (
    own ?? {
      closed: joined(all.flatMap(({ closed }) => closed)),
      last: all.sort((a, b) => endOf(a) - endOf(b)).at(-1)?.last,
    }
  );
}

/** From now on this alone is held of a session file: all that stands in it before `size`. */
export function holdUpTo({ files }: Connection, path: string, size: number): void {
  const held = { closed: joined([[0, size]]), last: lastOf(path, size) };
  files[sessionIn(path)] = { ...files[sessionIn(path)], [placeOf(path)]: held };
}

/** The hash of the line that ends at a place. Undefined: there is none. */
export function lastOf(path: string, at: number): string | undefined {
  if (at === 0) return undefined;
  try {
    return hashOf(lineBefore(path, at));
  } catch {
    return ''; // it went just now, or is shorter: no line is like that
  }
}

/**
 * Cursor ends a turn with a line of its own, which is not in the file any more once the session goes on:
 * what is said next starts where that line did.
 */
export function endOfText(path: string, size: number): number {
  const last = endOfLines(path, size - 1);
  const line = Buffer.from(readRange(path, last, size)).toString('utf8');
  return /"type"\s*:\s*"turn_ended"/.test(line) ? last : size;
}

/** Codex names the session a fork is from. With `history_base` it leaves that one's text where it is. */
export function isFork({
  client,
  path,
  isFork: noted,
}: Pick<SessionState, 'client' | 'path' | 'isFork'>): boolean {
  if (client !== 'codex') return noted === true;
  try {
    const { payload } = JSON.parse(Buffer.from(firstLineOf(path)).toString('utf8'));
    return Boolean(payload?.forked_from_id) && !payload.history_base;
  } catch {
    return false;
  }
}

/** Where the next text of a session starts that may be sent, and where that ends. */
export type Open = { at: number; to: number; isAnew?: boolean };

/**
 * The next of a session file from `offset` on that may go over its connection. Null: only a line that is
 * not whole yet. A line that was half there at the beginning counts as from before it.
 *
 * No place holds in a file that its client wrote anew as a whole: Gemini CLI's one document always, and any
 * other when the line before the place is another one, as Cursor may do. A place past the end of a file says
 * the same. Then all that is in the file by now counts as from before (holdUpTo), and what is added goes.
 */
export function openFrom(
  path: string,
  offset: number,
  size: number,
  ended: boolean,
  { closed, last }: Held,
): Open | null {
  let at = offset;
  for (const [from, to] of closed) {
    if (to <= at) continue;
    if (from > at) {
      const line = readTail(path, at, 1, false);
      if (line && line.next <= from) return { at, to: from };
    }
    const isLast = to === closed.at(-1)?.[1];
    const isAnew =
      size < to ||
      opensDocument(firstLineOf(path)) ||
      (isLast && last !== undefined && hashOf(lineBefore(path, to)) !== last);
    if (isAnew) return { at: endOfText(path, size), to: Number.POSITIVE_INFINITY, isAnew };
    if (isLineStart(path, to)) at = to;
    else {
      const rest = readTail(path, to, 1, ended);
      if (!rest) return null;
      at = rest.next;
    }
  }
  return { at, to: Number.POSITIVE_INFINITY };
}
