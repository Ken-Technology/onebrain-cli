import { createReadStream } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { log, type ObjectClient } from '@onebrain/core';

/** The newest anchors of a workspace that verify compares from the file: more than a year at one a day. */
export const ANCHORS_COMPARED = 400;

/**
 * Verify compares the anchor objects of this many days back from the newest one, going by the time in their
 * names and not by count, so added objects cannot push a real one out.
 */
export const ANCHOR_DAYS_COMPARED = 400;

/** More objects than this in the window is an error. One a day and a retry one more is a little over 400. */
export const MAX_ANCHOR_OBJECTS = 1_000;

/**
 * A larger object in the window is an error, refused before any is read, as every get loads it whole. A line
 * is about 160 bytes: about 100,000 workspaces.
 */
export const MAX_ANCHOR_OBJECT_BYTES = 16 * 1024 * 1024;

/**
 * More objects than this listed among the anchors, of any name, is an error: the list is read whole on every verify.
 */
export const MAX_LISTED_OBJECTS = 100_000;

/** One anchor line of a workspace, from the anchor file or an anchor object (verify.ts writes both). */
export type AuditAnchor = { at: string; seq: number; hash: string };

/**
 * The anchor file or objects could not be read, or hold a line that is not an anchor or one the worker could
 * not have written. The API answers 500 with this message, which never names the path, the store or a line's
 * content.
 */
export class AnchorFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AnchorFileError';
  }
}

/**
 * The newest ANCHORS_COMPARED anchors of `workspaceId`, oldest first, or null when the file does not exist
 * yet. Every whole line must be an anchor, any workspace's: one that is not means damage. A last line with no
 * newline is skipped: only the line the worker is appending can be partial.
 */
export async function readAuditAnchors(
  file: string,
  workspaceId: string,
): Promise<AuditAnchor[] | null> {
  const kept: AuditAnchor[] = [];
  const decoder = new StringDecoder('utf8');
  let partial = '';
  let lineNumber = 0;
  const take = (text: string) => {
    lineNumber += 1;
    const anchor = parseLine(text);
    if (!anchor) {
      throw new AnchorFileError(
        `The audit anchor file has a line that is not an anchor (line ${lineNumber})`,
      );
    }
    if (anchor.workspaceId !== workspaceId) return;
    kept.push({ at: anchor.at, seq: anchor.seq, hash: anchor.hash });
    if (kept.length > ANCHORS_COMPARED) kept.shift();
  };
  try {
    for await (const chunk of createReadStream(file)) {
      const lines = (partial + decoder.write(chunk as Buffer)).split('\n');
      partial = lines.pop() ?? '';
      for (const line of lines) take(line);
    }
  } catch (error) {
    if (error instanceof AnchorFileError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    log.warn('The audit anchor file could not be read', { code });
    throw new AnchorFileError('The audit anchor file could not be read');
  }
  return kept;
}

/** The object a run at `at` writes: its time with ':' as '-', then '.jsonl'. Names sort by time. */
export function anchorObjectName(at: Date): string {
  return `${at.toISOString().replaceAll(':', '-')}.jsonl`;
}

const OBJECT_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z\.jsonl$/;
const READ_AT_ONCE = 16;
const DAY_MS = 24 * 60 * 60 * 1000;
/** How far past the reader's clock a name may be dated: the worker's clock may run a little ahead. */
const FUTURE_SLACK_MS = 60 * 60 * 1000;

/**
 * The time in an anchor object's name, in milliseconds (the inverse of anchorObjectName), or null
 * when no time gives that name: an operator's note, or a date such as February 30.
 */
function timeOfName(name: string): number | null {
  if (!OBJECT_NAME.test(name)) return null;
  const [date, time] = name.slice(0, -'.jsonl'.length).split('T') as [string, string];
  const at = Date.parse(`${date}T${time.replaceAll('-', ':')}`);
  if (Number.isNaN(at) || anchorObjectName(new Date(at)) !== name) return null;
  return at;
}

/**
 * Every anchor of `workspaceId` in the anchor objects of the ANCHOR_DAYS_COMPARED days up to the newest one,
 * oldest first, or null when there is none yet. Each run writes one object, named by its time, with at most
 * one line per workspace, each holding that time. Whoever may create objects in the store (the server itself
 * must) cannot push a real anchor out by adding objects. An object the worker could not have written is an
 * error, not skipped: dated more than an hour after `now`, empty, with two lines of `workspaceId` or a line
 * whose time is not its name's, more than MAX_ANCHOR_OBJECTS in the window, or larger than
 * MAX_ANCHOR_OBJECT_BYTES. Other names are left alone, up to MAX_LISTED_OBJECTS in all.
 */
export async function readAnchorObjects(
  client: ObjectClient,
  workspaceId: string,
  now: Date = new Date(),
): Promise<AuditAnchor[] | null> {
  const found: { name: string; at: number; size: number }[] = [];
  let listed = 0;
  try {
    for await (const object of client.list('')) {
      listed += 1;
      if (listed > MAX_LISTED_OBJECTS) {
        throw new AnchorFileError(
          'The audit check found more objects among the anchors than it lists',
        );
      }
      const at = timeOfName(object.name);
      if (at !== null) found.push({ name: object.name, at, size: object.size });
    }
  } catch (error) {
    if (error instanceof AnchorFileError) throw error;
    throw unreadable(error);
  }
  if (found.length === 0) return null;
  found.sort((a, b) => a.at - b.at);
  const newest = found.at(-1) as (typeof found)[number];
  if (newest.at > now.getTime() + FUTURE_SLACK_MS) {
    throw new AnchorFileError(`The audit anchor ${newest.name} is dated in the future`);
  }
  const from = newest.at - ANCHOR_DAYS_COMPARED * DAY_MS;
  const window = found.filter((object) => object.at > from);
  if (window.length > MAX_ANCHOR_OBJECTS) {
    throw new AnchorFileError(
      'The audit check found more anchor objects than the daily job writes',
    );
  }
  const large = window.find((object) => object.size > MAX_ANCHOR_OBJECT_BYTES);
  if (large) {
    throw new AnchorFileError(`The audit anchor ${large.name} is larger than the daily job writes`);
  }
  const kept: AuditAnchor[] = [];
  for (let i = 0; i < window.length; i += READ_AT_ONCE) {
    const batch = window.slice(i, i + READ_AT_ONCE);
    let bodies: (Uint8Array | null)[];
    try {
      bodies = await Promise.all(batch.map((object) => client.get(object.name)));
    } catch (error) {
      throw unreadable(error);
    }
    batch.forEach(({ name, at }, j) => {
      const lines = new TextDecoder().decode(bodies[j] ?? new Uint8Array()).split('\n');
      if (lines.at(-1) === '') lines.pop();
      // The worker writes no object when there is no head, so an empty one is not its.
      if (lines.length === 0) throw new AnchorFileError(`The audit anchor ${name} is empty`);
      // The worker writes every line of an object with the time it names the object by, and one
      // line per workspace (audit_heads), so one object adds at most one anchor of the workspace.
      const time = new Date(at).toISOString();
      let mine = false;
      lines.forEach((text, index) => {
        const anchor = parseLine(text);
        if (!anchor || anchor.at !== time) {
          throw new AnchorFileError(
            `The audit anchor ${name} has a line that is not an anchor (line ${index + 1})`,
          );
        }
        if (anchor.workspaceId === workspaceId) {
          if (mine) {
            throw new AnchorFileError(`The audit anchor ${name} has two lines of the workspace`);
          }
          mine = true;
          kept.push({ at: anchor.at, seq: anchor.seq, hash: anchor.hash });
        }
      });
    });
  }
  return kept;
}

/** Logs why the store could not be read, by the error's name only, and answers the error verify throws. */
function unreadable(error: unknown): AnchorFileError {
  log.warn('The audit anchors could not be read', {
    error: error instanceof Error ? error.name : typeof error,
  });
  return new AnchorFileError('The audit anchors could not be read');
}

function parseLine(text: string): (AuditAnchor & { workspaceId: string }) | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { at, workspaceId, seq, hash } = value as Record<string, unknown>;
  if (typeof at !== 'string' || typeof workspaceId !== 'string' || typeof hash !== 'string') {
    return null;
  }
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) return null;
  return { at, workspaceId, seq, hash };
}
