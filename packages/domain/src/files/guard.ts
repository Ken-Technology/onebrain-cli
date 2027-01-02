import { type Caller, fileVersions, type Tx } from '@onebrain/db';
import { and, eq, sql } from 'drizzle-orm';
import { keyPaused } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { decryptField } from '../crypto/index.ts';
import { DomainError, pgErrorCode, pgErrorDetail, SQLSTATE_KEY_PAUSED } from '../errors.ts';
import type { Ctx } from '../types.ts';

// The large-deletion guard. An agent's or MCP write removing most of a shared file is refused (409
// large_deletion); under me/, and with allowLargeDeletion, it is applied and counted. An agent key's deletes
// and forgets count too, and 50 in 10 minutes or 1,000 in 24 hours pause the key. High on purpose, as agents
// sharing a key correct memories all day.
//
// The six numbers are constants. note_key_guard_event (100-key-pause-daily.sql) holds the last four: change them
// together (key-pause.test.ts fails otherwise).

/** A file under this many bytes is a stub: emptying it is not a large deletion. */
export const LARGE_DELETION_MIN_BYTES = 1_000;
/** A write that keeps fewer than this many percent of the old bytes is a large deletion. */
export const LARGE_DELETION_KEEP_PERCENT = 20;
/** This many counted events by one key inside the window pause the key. */
export const GUARD_BURST_EVENTS = 50;
export const GUARD_WINDOW_MINUTES = 10;
/** And so do this many inside the daily window: a key that deletes slowly stops within a day. */
export const GUARD_DAILY_EVENTS = 1_000;
export const GUARD_DAILY_WINDOW_HOURS = 24;

/** The numbers key.pause reports, by the window note_key_guard_event says tripped. */
const TRIPPED = {
  burst: { count: GUARD_BURST_EVENTS, windowMinutes: GUARD_WINDOW_MINUTES },
  daily: { count: GUARD_DAILY_EVENTS, windowMinutes: GUARD_DAILY_WINDOW_HOURS * 60 },
} as const;

/** The sizes of a large deletion, in UTF-8 bytes of the bodies as stored (after redaction). */
export type Shrink = { oldBytes: number; newBytes: number };

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

/**
 * Whether the new body removes most of the old: 1,000 bytes or more and fewer than 20% left. By size, so a
 * same-length rewrite is an edit.
 */
export function isLargeDeletion(oldBody: string, newBody: string): boolean {
  const oldBytes = bytes(oldBody);
  return (
    oldBytes >= LARGE_DELETION_MIN_BYTES &&
    bytes(newBody) * 100 < oldBytes * LARGE_DELETION_KEEP_PERCENT
  );
}

/** The share of the old bytes a write keeps, in whole percent, rounded down: 0 to 19 for a large deletion. */
export function keptPercent({ oldBytes, newBytes }: Shrink): number {
  return Math.floor((100 * newBytes) / oldBytes);
}

/**
 * The 409 for a write or restore that is a large deletion; nothing is held, the caller narrows it or a person
 * does it in the app. An import's message names allowLargeDeletion. Sizes and path only, never text.
 */
export function largeDeletionError(path: string, shrink: Shrink, imported = false): DomainError {
  const kept = keptPercent(shrink);
  return new DomainError(
    'large_deletion',
    imported
      ? 'This would delete most of the file. Send it again with allowLargeDeletion.'
      : `This change would keep ${kept}% of ${path} (${shrink.newBytes} of ${shrink.oldBytes} bytes). A write by an agent or through MCP cannot remove most of a file: change only the parts that are wrong.`,
    { path, keptPercent: kept },
  );
}

/**
 * Audit fields of a large deletion on file.write: only me/ writes and allowLargeDeletion imports apply one; a
 * refused one records nothing.
 */
export function guardDetail(caller: Caller, shrink: Shrink): Record<string, unknown> {
  return {
    guard: 'large_deletion',
    oldBytes: shrink.oldBytes,
    newBytes: shrink.newBytes,
    ...(caller.keyId ? { keyId: caller.keyId } : {}),
  };
}

/**
 * The sizes when this write is a large deletion, else null. Decrypts the body: call only for guarded callers
 * (reviewsWrites) with the file locked.
 */
export async function largeDeletionOf(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  nodeId: string,
  currentVersion: number,
  newBody: string,
): Promise<Shrink | null> {
  if (currentVersion === 0) return null;
  const [current] = await tx
    .select()
    .from(fileVersions)
    .where(and(eq(fileVersions.nodeId, nodeId), eq(fileVersions.version, currentVersion)));
  if (!current) return null;
  const oldBody = await decryptField(
    tx,
    ctx,
    caller.workspaceId,
    'file_versions.body_enc',
    current.id,
    current.bodyEnc,
  );
  return isLargeDeletion(oldBody, newBody)
    ? { oldBytes: bytes(oldBody), newBytes: bytes(newBody) }
    : null;
}

/**
 * Counts one event for the caller's agent key; on the one that pauses, records key.pause here and returns the
 * time. People and the loop's agent are never counted. A call that signed in before the pause is refused like
 * one after, applying nothing.
 */
export async function countGuardEvent(tx: Tx, caller: Caller): Promise<string | null> {
  if (caller.kind !== 'agent' || !caller.keyId) return null;
  const [counted] = await tx
    .execute<{
      tripped: keyof typeof TRIPPED | null;
    }>(sql`select note_key_guard_event(${caller.keyId}) as tripped`)
    .catch((error: unknown) => {
      // The transaction is aborted: thrown out of it, the error rolls everything back.
      const pausedAt = pgErrorDetail(error);
      if (pgErrorCode(error) === SQLSTATE_KEY_PAUSED && pausedAt) throw keyPaused(pausedAt);
      throw error;
    });
  const window = counted?.tripped ? TRIPPED[counted.tripped] : undefined;
  if (!window) return null;
  const [key] = await tx.execute<{ id: string; paused_at: string | Date }>(
    sql`select id, paused_at from agent_keys where key_id = ${caller.keyId}`,
  );
  if (!key) throw new Error('The paused key came back empty');
  await recordAudit(tx, caller, {
    action: 'key.pause',
    resourceKind: 'agent_key',
    resourceId: key.id,
    detail: { keyId: caller.keyId, reason: 'large_deletions', ...window },
  });
  return new Date(key.paused_at).toISOString();
}
