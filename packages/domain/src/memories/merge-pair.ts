import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { decryptField } from '../crypto/index.ts';
import { addEvidence } from '../loop/save.ts';
import type { LoopDeps } from '../types.ts';

/** `keep` supersedes `drop`, unless it supersedes another already, and a `duplicate` link joins them. */
export async function supersedeDuplicate(
  tx: Tx,
  workspaceId: string,
  by: string,
  keepId: string,
  dropId: string,
): Promise<void> {
  await tx.execute(sql`
    update memories set supersedes_id = ${dropId}
     where workspace_id = ${workspaceId} and id = ${keepId} and supersedes_id is null`);
  await tx.execute(sql`
    insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
    values (${workspaceId}, least(${keepId}::uuid, ${dropId}::uuid),
            greatest(${keepId}::uuid, ${dropId}::uuid), 'duplicate', ${by})
    on conflict (memory_id, other_id, type) do nothing`);
}

/** `drop` is retired, not deleted: its status is kept, so a restore puts it back. */
export async function retireDuplicate(
  tx: Tx,
  workspaceId: string,
  by: string,
  keepId: string,
  dropId: string,
): Promise<void> {
  await tx.execute(sql`
    update memories set prior_status = status, status = 'retired', valid_to = now()
     where workspace_id = ${workspaceId} and id = ${dropId}`);
  await supersedeDuplicate(tx, workspaceId, by, keepId, dropId);
}

/**
 * Every quote of `drop` onto `keep`, as the loop role: each with its tier and whether the person
 * typed it (addEvidence), and `drop`'s own source with its words when no quote is from it (a saved
 * memory: no tier, so delete_source reads its source's).
 */
export async function copyEvidence(
  tx: Tx,
  deps: LoopDeps,
  workspaceId: string,
  keepId: string,
  drop: { id: string; source_item_id: string | null },
  words: () => string | Promise<string>,
): Promise<void> {
  const quotes = await tx.execute<{
    id: string;
    source_item_id: string;
    quote_enc: Buffer;
    person_turn: boolean;
    source_tier: number | null;
  }>(sql`
    select id, source_item_id, quote_enc, person_turn, source_tier from memory_evidence
     where workspace_id = ${workspaceId} and memory_id = ${drop.id}
     order by created_at, id`);
  for (const quote of quotes) {
    const said = await decryptField(
      tx,
      deps,
      workspaceId,
      'memory_evidence.quote_enc',
      quote.id,
      quote.quote_enc,
    );
    const { source_item_id: source, person_turn: typed, source_tier: tier } = quote;
    await addEvidence(tx, deps, keepId, source, said, typed, tier);
  }
  const own = drop.source_item_id;
  if (own && !quotes.some((quote) => quote.source_item_id === own)) {
    await addEvidence(tx, deps, keepId, own, await words());
  }
}
