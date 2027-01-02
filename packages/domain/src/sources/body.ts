// The one function that reads a session's body. A body is in source_items.content_enc, in the
// transcripts area of the file store (content_enc empty, content_blob names the object), or removed
// at its keep time (content_removed_at). Both places hold the same bytes, encryptField's for
// content_enc and the row's id, so they pass to the same decrypt.
import { type FileStore, type KeyStore, log } from '@onebrain/core';
import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
// From index.ts, not fields.ts: the loop's tests count decryptField calls through that module.
import { decryptField } from '../crypto/index.ts';
import { type SourceSummary, sourceSummarySchema, transcriptKey } from '../transcripts/shared.ts';

const CONTENT_COLUMN = 'source_items.content_enc';
const SUMMARY_COLUMN = 'source_items.summary_enc';

/** The columns a caller selects to read a body or a summary. */
export type SourceBodyRow = {
  id: string;
  workspaceId: string;
  contentEnc: Uint8Array | null;
  contentBlob: string | null;
  contentRemovedAt: Date | null;
};

/** The body columns as a raw select (tx.execute) answers them: a timestamp comes back as text. */
export type RawBodyColumns = {
  content_enc: Uint8Array | null;
  content_blob: string | null;
  content_removed_at: string | Date | null;
};

/** A SourceBodyRow from a raw select of source_items.content_enc, content_blob, content_removed_at. */
export const bodyRow = (id: string, workspaceId: string, raw: RawBodyColumns): SourceBodyRow => ({
  id,
  workspaceId,
  contentEnc: raw.content_enc,
  contentBlob: raw.content_blob,
  contentRemovedAt: raw.content_removed_at === null ? null : new Date(raw.content_removed_at),
});

/** A row names an object the store does not hold, or this process has no transcripts store. */
export class SourceBodyMissingError extends Error {
  constructor(message = 'A source body is not where its row says') {
    super(message);
    this.name = 'SourceBodyMissingError';
  }
}

/** What a store answers for a row that names an object it does not hold. */
export const NOT_IN_STORE = 'not_in_store';

/** The line a missing body leaves: ids and the reason only, never content. */
export function logMissingBody(
  row: Pick<SourceBodyRow, 'id' | 'workspaceId'>,
  reason: typeof NOT_IN_STORE | 'no_store' | 'no_body' = NOT_IN_STORE,
): void {
  log.error('A source body is missing', { workspaceId: row.workspaceId, sourceId: row.id, reason });
}

function missing(row: SourceBodyRow, reason: typeof NOT_IN_STORE | 'no_store' | 'no_body'): never {
  logMissingBody(row, reason);
  throw new SourceBodyMissingError();
}

/**
 * A body as fetchSourceBody answers it: the sealed bytes, null once removed at its keep time, or
 * NOT_IN_STORE when the row names an object the store does not hold.
 */
export type FetchedBody = Uint8Array | null | typeof NOT_IN_STORE;
/** Store reads one reader has open at once: as many as the expiry's deletes. */
export const BODY_READS_AT_ONCE = 16;

/**
 * A body's sealed bytes with nothing decrypted: null once removed; from the store when the row names
 * an object, else from the column. NOT_IN_STORE, logged by nobody, when the store has no such object:
 * the caller reads the row again, as a removal or erasure committed since explains it. No transcripts
 * store, or a row with no body, throws SourceBodyMissingError; other store errors are thrown as is.
 */
export async function fetchSourceBody(
  ctx: { transcripts?: FileStore },
  row: SourceBodyRow,
): Promise<FetchedBody> {
  if (row.contentRemovedAt !== null) return null;
  if (row.contentBlob !== null) {
    if (!ctx.transcripts) return missing(row, 'no_store');
    const sealed = await ctx.transcripts.get(transcriptKey(row.workspaceId, row.contentBlob));
    return sealed ?? NOT_IN_STORE;
  }
  return row.contentEnc ?? missing(row, 'no_body');
}

/**
 * fetchSourceBody for each item, BODY_READS_AT_ONCE at once, in the items' order. Item i + 16 is
 * fetched only after the caller has taken item i and come back, so at most 16 fetched bodies wait. A
 * failed fetch is thrown at its item's turn; fetches already started are left to end.
 */
export async function* fetchSourceBodies<T>(
  ctx: { transcripts?: FileStore },
  items: readonly T[],
  rowOf: (item: T) => SourceBodyRow,
): AsyncGenerator<{ item: T; fetched: FetchedBody }> {
  const started: (Promise<FetchedBody> | undefined)[] = [];
  const start = (at: number) => {
    if (at >= items.length) return;
    const fetching = fetchSourceBody(ctx, rowOf(items[at] as T));
    fetching.catch(() => {}); // thrown at its turn; dropped when the caller stops before it
    started[at] = fetching;
  };
  for (let at = 0; at < BODY_READS_AT_ONCE; at++) start(at);
  for (let at = 0; at < items.length; at++) {
    const fetched = (await started[at]) as FetchedBody;
    started[at] = undefined;
    yield { item: items[at] as T, fetched };
    start(at + BODY_READS_AT_ONCE);
  }
}

/**
 * A fetched body opened: its text, or null when removed at its keep time. Removal stamps
 * content_removed_at then deletes the object, and an erasure moves the row to a new object then
 * deletes the old one, so a row read before either commit can name an object that is gone. On a miss
 * one fresh statement in `tx` (read committed) reads the stamp and key again: removed reads as null,
 * a moved body is read from its new object, once. A row still naming the missing object answers
 * NOT_IN_STORE and the caller decides (readSourceBody throws, the erasure masks what the row has
 * left). A new object that is gone too throws SourceBodyMissingError after one line with ids, so the
 * caller retries rather than pass over a body that exists.
 */
export async function openSourceBody(
  tx: Tx,
  ctx: { keys: KeyStore; transcripts?: FileStore },
  row: SourceBodyRow,
  fetched: FetchedBody,
): Promise<string | null | typeof NOT_IN_STORE> {
  let sealed = fetched;
  if (sealed === NOT_IN_STORE) {
    const [now] = await tx.execute<{ removed: boolean; blob: string | null }>(sql`
      select content_removed_at is not null as removed, content_blob as blob from source_items
       where workspace_id = ${row.workspaceId} and id = ${row.id}`);
    if (now?.removed) return null;
    if (!now?.blob || now.blob === row.contentBlob) return NOT_IN_STORE;
    sealed = await fetchSourceBody(ctx, { ...row, contentBlob: now.blob });
    if (sealed === NOT_IN_STORE) return missing(row, NOT_IN_STORE);
  }
  if (sealed === null) return null;
  return decryptField(tx, ctx, row.workspaceId, CONTENT_COLUMN, row.id, sealed);
}

/**
 * The body's text from the store or the column, or null when removed at its keep time. One still
 * missing after its row was read again throws SourceBodyMissingError.
 */
export async function readSourceBody(
  tx: Tx,
  ctx: { keys: KeyStore; transcripts?: FileStore },
  row: SourceBodyRow,
): Promise<string | null> {
  const body = await openSourceBody(tx, ctx, row, await fetchSourceBody(ctx, row));
  return body === NOT_IN_STORE ? missing(row, NOT_IN_STORE) : body;
}

/**
 * The summary, or null when the row has none. summary_enc holds
 * encryptField(..., 'source_items.summary_enc', <row id>, JSON.stringify(summary)).
 */
export async function readSourceSummary(
  tx: Tx,
  ctx: { keys: KeyStore },
  row: { id: string; workspaceId: string; summaryEnc: Uint8Array | null },
): Promise<SourceSummary | null> {
  if (row.summaryEnc === null) return null;
  const json = await decryptField(tx, ctx, row.workspaceId, SUMMARY_COLUMN, row.id, row.summaryEnc);
  return sourceSummarySchema.parse(JSON.parse(json));
}
