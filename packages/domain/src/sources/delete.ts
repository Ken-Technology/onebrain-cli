import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { idNotFound } from '../access/hints.ts';
import { assertCanWrite } from '../access/index.ts';
import { keyPaused, requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { countGuardEvent } from '../files/guard.ts';
import { isUuid } from '../memories/shape.ts';
import type { Ctx } from '../types.ts';
import { queueVerify } from '../verify/queue.ts';

// The same hint for a hidden source, a missing one and an id that is not one (access/hints.ts).
const notFound = () => idNotFound('No such source');

/** Every kind of source: a session, an upload, an agent's save (agent_save) and an import (item 30). */
const DELETABLE = ['session', 'upload', 'agent_save', 'import'];

/**
 * DELETE sources/{id}: deletes a source for good - a captured session, an uploaded text, an
 * agent's save or an import - with every quote taken from it, its extraction rows, and every
 * memory it leaves with no source: a memory whose own source it was, or that it quoted, is deleted
 * in the same transaction, with its chunks, when no other source supports it any more
 * (delete_source, packages/db/sql/236-stier-source-delete.sql), whether the loop is on or off. A
 * memory another source also supports keeps its other quotes or its own source, and takes the tier
 * the sources left give it; one that falls to tier 4 or weaker unchecked has its check queued once
 * this commits (task 145). A source in a folder needs write there; a private one is its owner's.
 * Someone who cannot see it, or a key limited to a path prefix it is outside, gets 404. An agent
 * key with the write scope deletes under the same checks, and each of its deletes is counted by the
 * large-deletion guard (files/guard.ts) as its delete of a file is (hardening 21): the 50th
 * counted event in 10 minutes, or the 1,000th in 24 hours, pauses the key instead of deleting, 403
 * key_paused, and nothing is removed. A call refused by a check is not counted. A loop proposal
 * nobody accepted that cited a deleted memory is hidden from every caller once this commits
 * (98-loop-orphan-visibility.sql); the loop's tick then erases its stored text
 * (loop/tick/orphans.ts). The event counts what went, and names no memory. Once the workspace key
 * is revoked it answers 423 key_revoked and deletes nothing, as a node delete does (hardening 36).
 */
export async function deleteSource(ctx: Ctx, caller: Caller, input: { id: string }): Promise<void> {
  requireScope(caller, 'write');
  if (!isUuid(input.id)) {
    throw notFound();
  }
  let waiting: string[] = [];
  const pausedAt = await withPrincipal(ctx.db, caller, async (tx): Promise<string | null> => {
    // First, so a refused call is not counted. A revoke that commits after this read is still
    // seen: delete_source locks the key row first and then lists no orphan.
    await assertKeyActive(tx, caller.workspaceId);
    // source_items_app shows a folder's sources to its readers and a private one to its owner.
    const [row] = await tx.execute<{
      kind: string;
      folder_node_id: string | null;
      path: string | null;
    }>(sql`
      select s.kind, s.folder_node_id, n.path
        from source_items s
        left join nodes n on n.workspace_id = s.workspace_id and n.id = s.folder_node_id
       where s.workspace_id = ${caller.workspaceId} and s.id = ${input.id}`);
    if (!row) {
      throw notFound();
    }
    try {
      requirePath(caller, row.path ?? '');
    } catch (error) {
      // A key limited to a path prefix gets the answer of a missing source, not a sign that one exists.
      if (error instanceof DomainError && error.code === 'insufficient_scope') throw notFound();
      throw error;
    }
    if (row.folder_node_id) {
      await assertCanWrite(tx, caller, row.folder_node_id);
    }
    if (!DELETABLE.includes(row.kind)) {
      throw new DomainError('invalid_request', 'This kind of source cannot be deleted');
    }
    // The large-deletion guard, as deleteNode applies it: after the checks above and before
    // anything is removed. The one that pauses the key is not applied: this transaction commits
    // the pause and its key.pause event and nothing else. A person's delete is not counted. The
    // count locks the key row before delete_source locks any memory: forget takes that row first
    // too (memories/forget.ts), so the two never wait for each other (hardening 26).
    const counted = caller.kind === 'agent' && caller.keyId !== undefined;
    if (counted) {
      const paused = await countGuardEvent(tx, caller);
      if (paused) {
        return paused;
      }
    }
    const [deleted] = await tx.execute<{ quotes: number; memories: number }>(
      sql`select quote_count as quotes, memory_count as memories from delete_source(${input.id}::uuid)`,
    );
    if (!deleted) {
      throw notFound(); // deleted by someone else since the read
    }
    waiting = await leftWaiting(tx);
    await recordAudit(tx, caller, {
      action: 'source.delete',
      resourceKind: 'source',
      resourceId: input.id,
      detail: {
        kind: row.kind,
        quotes: deleted.quotes,
        memories: deleted.memories,
        ...(counted ? { guard: 'delete', keyId: caller.keyId } : {}),
      },
    });
    return null;
  });
  if (pausedAt) {
    throw keyPaused(pausedAt);
  }
  for (const id of waiting) await queueVerify(ctx, caller.workspaceId, id);
}

/**
 * The memories the last delete_source of this transaction dropped to tier 4 or weaker and left
 * waiting for their check (236-stier-source-delete.sql, task 145), for the caller to queue once it
 * commits.
 */
export async function leftWaiting(tx: Tx): Promise<string[]> {
  const [row] = await tx.execute<{ ids: string | null }>(
    sql`select current_setting('onebrain.source_waiting', true) as ids`,
  );
  return row?.ids ? row.ids.split(',') : [];
}
