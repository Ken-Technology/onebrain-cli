import { randomUUID } from 'node:crypto';
import { log } from '@onebrain/core';
import { type Caller, memories, sourceItems, type Tx } from '@onebrain/db';
import { and, eq, isNull, ne, type SQL, sql } from 'drizzle-orm';
import { enqueueChunk } from '../chunks/index.ts';
import { encryptField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { tierFor } from '../salience/tier.ts';
import { assertReadBack, checkingSaves } from '../save-parity.ts';
import { detectInstructions } from '../trust/detect.ts';
import type { Ctx, MemoryKind, SourceTier, TierInput, VerifyState } from '../types.ts';
import { memoryScope, savedBy, sourceHash } from './keys.ts';

/**
 * Queues chunking for memories, after their transaction committed. A failed send is logged without
 * text and does not fail the call: the sweep chunks every live memory with no chunks.
 */
export async function queueChunks(
  ctx: Pick<Ctx, 'queue'>,
  workspaceId: string,
  ids: string[],
  options: { bulk?: boolean } = {},
): Promise<void> {
  for (const ownerId of ids) {
    try {
      await enqueueChunk(ctx, { workspaceId, ownerKind: 'memory', ownerId }, options);
    } catch (error) {
      log.warn('Could not queue chunking', { name: (error as Error).name });
    }
  }
}

/**
 * The caller's own principals, as a subquery of ids for `in`: itself, the person it acts as and that
 * person's agents in the workspace. A save by any of them is the caller's (memories/move.ts
 * savedByOthers, and remember's repeat).
 */
export const ownPrincipals = (caller: Caller) => sql`(
  select ${caller.principalId}::uuid as id
  union select ${caller.actsAs}::uuid
  union select p.id from principals p
         where p.kind = 'agent' and p.workspace_id = ${caller.workspaceId}
           and p.owner_principal_id = ${caller.actsAs}::uuid)`;

/**
 * Whether a memory's own save is one of `principals`, in a query naming the memory `m` and its own
 * source `own`. A person's or agent's memory was saved by its author. Only one the loop wrote
 * (loop_agent_id()) is whom its source was saved for: captured_by, or a private source's owner. A
 * source two people posted has no captured_by, so it is nobody's own.
 */
export const ownSaveIn = (principals: SQL) => sql`(case
  when m.author_principal_id = (select loop_agent_id())
    then coalesce(coalesce(own.captured_by, own.owner_principal_id) in ${principals}, false)
  else coalesce(m.author_principal_id in ${principals}, false) end)`;

/** Holds the dedupe key until the transaction ends, so two saves of one text cannot both insert. */
export async function lockKey(tx: Tx, key: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/**
 * The id of the live memory with this dedupe key: valid_to null and not archived, which
 * memories_dedupe_idx holds once. Retired and rejected ones have valid_to set. An archived memory
 * gives its key up, so the same statement saved again is a new memory, not evidence on a row search
 * no longer shows.
 */
export async function findLive(tx: Tx, caller: Caller, key: string): Promise<string | null> {
  const rows = await tx
    .select({ id: memories.id })
    .from(memories)
    .where(
      and(
        eq(memories.workspaceId, caller.workspaceId),
        eq(memories.dedupeKey, key),
        isNull(memories.validTo),
        ne(memories.status, 'archived'),
      ),
    )
    .limit(1);
  return rows[0]?.id ?? null;
}

/**
 * The live memory with one of `keys`, a text's dedupe keys under every access-key set the caller
 * holds; the most open one when several. `except` does not count. `hold` locks its row until commit,
 * for a caller that writes to it: one the access check hides at that moment is then not found, rather
 * than found and gone, which would tell of it.
 */
export async function findReadable(
  tx: Tx,
  caller: Caller,
  keys: string[],
  options: { except?: string; hold?: boolean } = {},
): Promise<string | null> {
  const [row] = await tx.execute<{ id: string }>(sql`
    select m.id from memories m
     where m.workspace_id = ${caller.workspaceId} and m.dedupe_key = any (${`{${keys.join(',')}}`}::text[])
       and m.valid_to is null and m.status <> 'archived'
       and m.id is distinct from ${options.except ?? null}::uuid
     order by cardinality(m.access_keys) nulls first, m.id
     limit 1
     ${options.hold ? sql`for no key update of m` : sql``}`);
  return row?.id ?? null;
}

/**
 * Stores a source item and returns its id; one with the same kind and hash is reused and keeps its
 * first batch (`batchId`, the import run). The hash covers the place, whom the save is for (actsAs)
 * and `hashed` (else the content), so a row holds one saver's saves only, a person and their agents
 * counting as one. The row keeps the tier of the save that wrote it (`tier`, else tierFor); a reused
 * one takes a stronger tier, which delete_source reads.
 *
 * A folder source records whom it was saved for (captured_by), so a move into a private folder knows
 * whose save it is; a private one has its owner. A reused folder row with none learns it: every save
 * its hash admits is that saver's. While the workspace has an active access rule nobody reads such a
 * row (374-access-sources.sql), so the save gets a row of its own, under a hash naming the saver once
 * more.
 *
 * The insert returns nothing and names no conflict target. Either makes Postgres check the read
 * policy too (about 50 ms at 20,000 nodes), which can never fail after the write policy admitted the
 * row (access_level, packages/db/sql/30-access.sql). With no target any unique index passes a
 * conflict over; the table's others are on its new random id, and save-no-readback.test.ts fails
 * when it gets another.
 */
export async function insertSource(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  item: SourceToStore,
): Promise<string> {
  return (await storeSource(tx, ctx, caller, item)).id;
}

type SourceToStore = {
  kind: string;
  folderNodeId: string | null;
  ownerPrincipalId: string | null;
  externalRef: string | null;
  content: string;
  hashed?: string;
  batchId?: string | null;
  tier?: SourceTier;
};

/** insertSource, with the ref of the row it answers: this save's, or the one of the row it reused. */
export async function storeSource(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  item: SourceToStore,
  /** Set by the second try alone: the first one's place, with the saver named once more. */
  again?: string,
): Promise<{ id: string; ref: string | null }> {
  const tier =
    item.tier ??
    tierFor({
      sourceKind: item.kind as TierInput['sourceKind'], // remember allows agent_save and import
      callerKind: caller.kind,
      via: caller.via,
      untrusted: detectInstructions(item.content),
    });
  const scope = memoryScope(item.folderNodeId, item.ownerPrincipalId);
  const place = again ?? savedBy(scope, caller.actsAs);
  const contentHash = await sourceHash(
    tx,
    ctx,
    caller.workspaceId,
    place,
    item.hashed ?? item.content,
  );
  const saver = item.folderNodeId ? caller.actsAs : null;
  const id = randomUUID();
  const inserted = await tx
    .insert(sourceItems)
    .values({
      id,
      workspaceId: caller.workspaceId,
      kind: item.kind,
      folderNodeId: item.folderNodeId,
      ownerPrincipalId: item.ownerPrincipalId,
      capturedBy: saver,
      externalRef: item.externalRef,
      contentEnc: await encryptField(
        tx,
        ctx,
        caller.workspaceId,
        'source_items.content_enc',
        id,
        item.content,
      ),
      contentHash,
      batchId: item.batchId ?? null,
      occurredAt: new Date(),
      sourceTier: tier,
    })
    .onConflictDoNothing();
  if (inserted.count === 1) {
    if (checkingSaves()) {
      // In tests alone (save-parity.ts): the new row is there for its writer, as the returning
      // clause and the conflict target held it until DEV-35560.
      const [read] = await tx
        .select({ id: sourceItems.id })
        .from(sourceItems)
        .where(and(eq(sourceItems.workspaceId, caller.workspaceId), eq(sourceItems.id, id)));
      assertReadBack('A source of a memory (storeSource)', read);
    }
    return { id, ref: item.externalRef };
  }
  // The hash covers the place, which the caller may write: source_items_app lets it update the row,
  // when the caller may read it.
  const [existing] = await tx
    .select({ id: sourceItems.id, ref: sourceItems.externalRef })
    .from(sourceItems)
    .where(
      and(
        eq(sourceItems.workspaceId, caller.workspaceId),
        eq(sourceItems.kind, item.kind),
        eq(sourceItems.contentHash, contentHash),
      ),
    )
    .limit(1);
  if (!existing) {
    if (again !== undefined) throw new DomainError('not_found', 'Source not found');
    return storeSource(tx, ctx, caller, item, savedBy(place, caller.actsAs));
  }
  // One statement, and a write only when something changes: the stronger tier, the saver it lacks.
  await tx.execute(sql`
    update source_items set source_tier = least(coalesce(source_tier, 7), ${tier}),
                            captured_by = coalesce(captured_by, ${saver}::uuid)
     where workspace_id = ${caller.workspaceId} and id = ${existing.id}
       and (coalesce(source_tier, 7) > ${tier}
            or (captured_by is null and ${saver}::uuid is not null))`);
  return existing;
}

/**
 * Stores an unreviewed memory and returns its id, made here. No returning clause, as in insertSource:
 * it would check the read policy for a row the write policy has just admitted (access_level,
 * packages/db/sql/30-access.sql; its keys are memories_access_insert,
 * packages/db/sql/371-access-keys.sql).
 */
export async function insertMemory(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  memory: {
    text: string;
    folderNodeId: string | null;
    ownerPrincipalId: string | null;
    sourceItemId: string;
    dedupeKey: string;
    supersedesId: string | null;
    validFrom: Date;
    kind: MemoryKind | null; // set by the caller of remember (D13); null for none
    sourceTier: SourceTier;
    verifyState: VerifyState | null; // 'waiting' for tier 4 and higher (D7)
  },
): Promise<string> {
  const id = randomUUID();
  await tx.insert(memories).values({
    id,
    workspaceId: caller.workspaceId,
    folderNodeId: memory.folderNodeId,
    ownerPrincipalId: memory.ownerPrincipalId,
    textEnc: await encryptField(tx, ctx, caller.workspaceId, 'memories.text_enc', id, memory.text),
    status: 'unreviewed',
    validFrom: memory.validFrom,
    supersedesId: memory.supersedesId,
    sourceItemId: memory.sourceItemId,
    authorPrincipalId: caller.principalId,
    onBehalfOf: caller.ownerPrincipalId,
    dedupeKey: memory.dedupeKey,
    kind: memory.kind,
    sourceTier: memory.sourceTier,
    verifyState: memory.verifyState,
  });
  if (checkingSaves()) {
    // In tests alone (save-parity.ts): the new row is there for its writer, as the returning
    // clause held it until DEV-35560. remember then compares its whole answer; a forget with a
    // correction reads the replacement itself.
    const [read] = await tx
      .select({ id: memories.id })
      .from(memories)
      .where(and(eq(memories.workspaceId, caller.workspaceId), eq(memories.id, id)));
    assertReadBack('A memory (insertMemory)', read);
  }
  return id;
}
