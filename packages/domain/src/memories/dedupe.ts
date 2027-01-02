import { randomUUID } from 'node:crypto';
import type { Caller, Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { encryptField, fieldDecrypter } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { liftTier } from '../loop/save.ts';
import { uuids } from '../loop/uuids.ts';
import { sameFacts } from '../salience/facts.ts';
import { tierFor } from '../salience/tier.ts';
import { DEDUPE_SIMILARITY } from '../salience/weights.ts';
import { DOUBLE_WALKS, nearestSaid } from '../search/query.ts';
import { detectInstructions } from '../trust/detect.ts';
import type { Ctx, SavePlace, SaveVector, TierInput } from '../types.ts';

/**
 * Dedupe at write (D15): the same statement in the same place becomes evidence of that memory; in
 * another readable folder it is linked. On: remember embeds each save (embed-save.ts reads this)
 * and findDuplicate compares it.
 */
export const DEDUPE_ON: boolean = true;

/** sameId: the memory in the save's own place that says the same; otherIds: those in other folders. */
export type Duplicate = { sameId: string | null; otherIds: string[] };

/** The most memories in other folders one save is linked to. */
const MAX_LINKS = 5;
/** Chunks read from the vector index before the bar is applied. */
const CANDIDATES = 50;

/**
 * The memories that say what a save says: the live ones (valid_to null, unreviewed or accepted)
 * the caller can read (and, for a key with a path prefix, inside it) whose vector, under the
 * save's model, is at cosine similarity DEDUPE_SIMILARITY or more to the save's, and that state
 * the same numbers, amounts, percentages and dates (sameFacts, rule 13: a changed number is a
 * contradiction, left for task 42). sameId:
 * the nearest in the save's own place (the same folder; or no folder and the same owner) with the
 * same readers (`place.accessKeys`: the quote would show a save that waits for its check to
 * everyone who reads the other, and the check joins the two once it is decided), locked
 * for share until the save commits so it stays live. otherIds: up to MAX_LINKS in other folders,
 * nearest first. A private memory in another place is neither. Null when there is no match or no
 * vector. `text` is the redacted text the save stores; the keys read a candidate's stored text.
 * Untrusted text never merges (D7): a save detectInstructions flags has no sameId, so it is stored
 * as its own tier 6 memory and never raises another's corroboration; a tier 6 memory takes no
 * evidence, so a clean statement is never kept only inside a quarantined one. Links stay. A sameId
 * that a forget or a merge retires while the save waits for its lock throws 409 conflict: sent
 * again, the save meets the forget's checks (D16) instead of coming back as a new memory. So does
 * one a move takes out of the save's place meanwhile: its quote would land in the other folder.
 */
export async function findDuplicate(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  caller: Caller,
  place: SavePlace,
  vector: SaveVector | null,
  text: string,
): Promise<Duplicate | null> {
  if (!vector) return null;
  const inPlace = place.folderNodeId
    ? sql`near.folder_node_id = ${place.folderNodeId}`
    : sql`(near.folder_node_id is null and near.owner_principal_id = ${place.ownerPrincipalId})`;
  const readers = uuids(place.accessKeys ?? []);
  const samePlace = sql`(${inPlace} and coalesce(near.access_keys, '{}'::uuid[]) <@ ${readers}
                         and coalesce(near.access_keys, '{}'::uuid[]) @> ${readers})`;
  // A key with a path prefix reads only inside it (listMemories, search): no candidate outside,
  // so a reply never names a memory the key cannot read. A private memory has no path: outside.
  const prefix = caller.pathPrefix?.replace(/(?<!\/)\/+$/, '') || null;
  const inPrefix = prefix
    ? sql`and (n.path = ${prefix} or starts_with(n.path, ${`${prefix}/`}))`
    : sql``;
  // A neighbour the look misses is a memory saved twice (nearestSaid).
  const rows = await nearestSaid<{ id: string; text_enc: Buffer; tier: number; same: boolean }>(
    tx,
    {
      from: sql`${`[${vector.embedding.join(',')}]`}::halfvec(1024)`,
      columns: sql`m.id, m.text_enc, m.folder_node_id, m.owner_principal_id, m.access_keys,
             coalesce(m.source_tier, 4)::int as tier`,
      rows: sql`
        join chunks c on c.workspace_id = e.workspace_id and c.id = e.chunk_id
        join memories m on m.workspace_id = c.workspace_id and m.id = c.owner_id
        left join nodes n on n.id = m.folder_node_id
       where e.workspace_id = ${caller.workspaceId} and e.model_id = ${vector.modelId}
         and c.owner_kind = 'memory'
         and m.status in ('unreviewed', 'accepted') and m.valid_to is null
         ${inPrefix}`,
      limit: CANDIDATES,
      farthest: 1 - DEDUPE_SIMILARITY,
      answer: sql`
    select near.id, near.text_enc, near.tier, ${samePlace} as same
      from nearest near
     where near.distance <= ${1 - DEDUPE_SIMILARITY}
       and (${samePlace} or (near.folder_node_id is not null and not ${inPlace}))
     order by near.distance + 0, near.id`,
    },
    DOUBLE_WALKS.save,
  );
  if (rows.length === 0) return null;
  const decrypt = await fieldDecrypter(tx, ctx, caller.workspaceId);
  const untrusted = detectInstructions(text);
  const seen = new Set<string>(); // a memory with several chunks comes once per chunk
  let sameId: string | null = null;
  const otherIds: string[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    if (!sameFacts(text, decrypt('memories.text_enc', row.id, row.text_enc))) continue;
    if (row.same) {
      if (!untrusted && row.tier !== 6) sameId ??= row.id;
    } else if (otherIds.length < MAX_LINKS) {
      otherIds.push(row.id);
    }
  }
  if (sameId) {
    // Held until the save commits: a forget or a merge of this memory waits, so the evidence never
    // lands on a memory retired in between. remember already holds the new text's dedupe lock; this
    // row lock comes second, as in forget and the loop's merge.
    const [live] = await tx.execute<{ id: string }>(sql`
      select near.id from memories near
       where near.workspace_id = ${caller.workspaceId} and near.id = ${sameId}
         and near.status in ('unreviewed', 'accepted') and near.valid_to is null
         and ${samePlace}
       for share`);
    // Retired while this save waited: checkForgotten ran before that forget committed, so a new
    // memory here would relearn what was just forgotten. Sent again, the save meets it. Or moved
    // to another folder (POST memories/move): the quote would land there, before that folder's
    // readers. Sent again, the save finds no twin in its place.
    if (!live) {
      throw new DomainError(
        'conflict',
        'The memory this repeats changed while you were saving. Try again.',
      );
    }
  }
  return sameId || otherIds.length > 0 ? { sameId, otherIds } : null;
}

/**
 * Adds the save's source as evidence of the memory it duplicates, with the saved text (redacted)
 * as the quote, encrypted for the new row, as the loop's addEvidence does (loop/save.ts). The API
 * role's insert policy (memory_evidence_app_insert) admits it on a memory the caller may write
 * with a source the caller reads. A second call with the same source adds no row; a stronger one
 * sets the quote's tier to its own (memory_evidence_app_update). The memory keeps the better
 * source (D6): its source_tier drops to the save's when that is lower (liftTier, which also clears
 * a cap the verifier will not look at again), so a person's own save (tier 1) of what an agent
 * said is not held under the recall floor at tier 4. The save's tier is the one
 * readySave gives it, from the source's kind, the caller and the text, and the quote keeps it
 * (source_tier, task 163) for delete_source. No audit event of its own: remember records
 * memory.merge. Answers whether it added the quote: false when the memory already had it.
 */
export async function mergeDuplicate(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  caller: Caller,
  memoryId: string,
  sourceItemId: string,
  quote: string,
): Promise<boolean> {
  const [source] = await tx.execute<{ kind: TierInput['sourceKind'] }>(sql`
    select kind from source_items where workspace_id = ${caller.workspaceId} and id = ${sourceItemId}`);
  const tier = tierFor({
    sourceKind: source?.kind ?? 'agent_save',
    callerKind: caller.kind,
    via: caller.via,
    untrusted: detectInstructions(quote),
  });
  const id = randomUUID();
  const quoteEnc = Buffer.from(
    await encryptField(tx, ctx, caller.workspaceId, 'memory_evidence.quote_enc', id, quote),
  );
  // One saver's same words in the same place reuse their source row (remember names whom the saver
  // acts for in its hash), so that saver's stronger repeat finds the quote already there: it takes
  // the stronger tier, as the loop's addEvidence does. 7 is weaker than any tier
  // (sql/317-stier-evidence-app-stronger-tier.sql).
  // xmax is 0 on a row this statement inserted, and set on one it updated.
  const [row] = await tx.execute<{ inserted: boolean }>(sql`
    insert into memory_evidence (id, workspace_id, memory_id, source_item_id, quote_enc, source_tier)
    values (${id}, ${caller.workspaceId}, ${memoryId}, ${sourceItemId}, ${quoteEnc}, ${tier})
    on conflict (memory_id, source_item_id) do update set source_tier = excluded.source_tier
     where excluded.source_tier < coalesce(memory_evidence.source_tier, 7)
    returning (xmax = 0) as inserted`);
  await liftTier(tx, caller.workspaceId, memoryId, tier);
  return row?.inserted === true;
}

/**
 * Links a new memory to each memory in another folder it duplicates (memory_links, type
 * duplicate), the lower id first as the table's check requires. The API role's policy admits the
 * row when both memories are readable and created_by is the caller. No audit event of its own: it
 * runs inside remember's transaction, whose memory.create is the last statement.
 */
export async function linkDuplicate(
  tx: Tx,
  caller: Caller,
  memoryId: string,
  otherIds: string[],
): Promise<void> {
  for (const otherId of otherIds) {
    await tx.execute(sql`
      insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
      values (${caller.workspaceId},
              least(${memoryId}::uuid, ${otherId}::uuid), greatest(${memoryId}::uuid, ${otherId}::uuid),
              'duplicate', ${caller.principalId})
      on conflict (memory_id, other_id, type) do nothing`);
  }
}
