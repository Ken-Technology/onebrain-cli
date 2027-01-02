import type { Caller, Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import type { AccessKeys } from '../access-rules/types.ts';
import { withFieldDecrypter } from '../crypto/fields.ts';
import { fieldDecrypter } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { sameFacts } from '../salience/facts.ts';
import type { Ctx, SavePlace, SaveVector, SourceTier } from '../types.ts';
import { dedupeKeys, readableKeySets } from './keys.ts';
import { findReadable } from './store.ts';

/** On: remember embeds each save (embed-save.ts reads this) and checkForgotten compares it. */
export const FORGOTTEN_CHECK_ON: boolean = true;

/**
 * Cosine similarity from which a forgotten statement is read and compared fact by fact. No floor
 * tells a rewording from a correction (local model: rewordings 0.71 to 0.95, corrections up to 0.94,
 * scripts/eval/same-fact.ts). From 0.72 to 0.76 this floor with sameFacts blocks 41 of the set's 46
 * rewordings and 2 of its 66 corrections, where the vector alone blocks 56 corrections. Remember
 * (checkForgotten) and the loop (loop/forgotten.ts) both use it.
 */
export const FORGET_SIMILARITY = 0.75;
/** The nearest forgotten statements one check reads, at most. */
export const FORGET_CANDIDATES = 5;
/**
 * The vector alone blocks from here, when a text is unknown on either side so no facts can be
 * compared. A correction of one word scores up to 0.937 on the local model, so 0.94 is the lowest
 * floor blocking none of the set's corrections; this adds 0.01. Kept apart from DEDUPE_SIMILARITY, so
 * lowering dedupe's floor never lowers it.
 */
export const FORGOTTEN_VECTOR_ONLY = 0.95;

/**
 * A forgotten memory near a statement: cosine similarity (null when only the dedupe key matched),
 * whether the key is the statement's, and its text: the row's, else the one its forget kept, else
 * null.
 */
export type NearForgotten = {
  memoryId: string;
  similarity: number | null;
  sameKey: boolean;
  text: string | null;
};

/**
 * Whether a statement says what a forgotten memory said: the same dedupe key, or a vector at
 * FORGET_SIMILARITY or more and the same facts (sameFacts), so a correction is never taken for it.
 * With a text unknown on either side, only a vector at FORGOTTEN_VECTOR_ONLY or more.
 */
export function restates(text: string | null, forgotten: NearForgotten): boolean {
  if (forgotten.sameKey) return true;
  if (forgotten.similarity === null) return false;
  if (text === null || forgotten.text === null) {
    return forgotten.similarity >= FORGOTTEN_VECTOR_ONLY;
  }
  return forgotten.similarity >= FORGET_SIMILARITY && sameFacts(text, forgotten.text);
}

/**
 * The texts of `ids` that the caller can read, decrypted. The retired row of a forgotten memory
 * stays until its source is deleted.
 */
export async function forgottenTexts(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  workspaceId: string,
  ids: string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await tx.execute<{ id: string; text_enc: Buffer }>(sql`
    select m.id, m.text_enc from memories m
     where m.workspace_id = ${workspaceId}
       and m.id in (${sql.join(
         ids.map((id) => sql`${id}::uuid`),
         sql`, `,
       )})`);
  if (rows.length === 0) return new Map();
  const decrypt = await fieldDecrypter(tx, ctx, workspaceId);
  return new Map(rows.map((row) => [row.id, decrypt('memories.text_enc', row.id, row.text_enc)]));
}

/**
 * The texts the forgets in exactly `place` kept of the forgotten memories `ids` whose rows are gone,
 * decrypted: forgotten_kept_texts (314-stier-save-check-reads-kept-text.sql), since the API role
 * reads no forgotten_memories row.
 */
async function keptTexts(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  workspaceId: string,
  place: Pick<SavePlace, 'folderNodeId' | 'ownerPrincipalId'>,
  ids: string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await tx.execute<{ memory_id: string; id: string; text_enc: Buffer }>(sql`
    select k.memory_id, k.id, k.text_enc
      from forgotten_kept_texts(${place.folderNodeId}::uuid, ${place.ownerPrincipalId}::uuid,
             array[${sql.join(
               ids.map((id) => sql`${id}::uuid`),
               sql`, `,
             )}]) k`);
  if (rows.length === 0) return new Map();
  return withFieldDecrypter(
    tx,
    ctx,
    workspaceId,
    (decrypt) =>
      new Map(
        rows.map((row) => [
          row.memory_id,
          decrypt('forgotten_memories.text_enc', row.id, row.text_enc),
        ]),
      ),
  );
}

/**
 * The texts of the forgotten memories `ids` in exactly `place`: the row's (forgottenTexts), else the
 * one its forget kept (keptTexts); none when neither is there.
 */
async function textsOf(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  workspaceId: string,
  place: Pick<SavePlace, 'folderNodeId' | 'ownerPrincipalId'>,
  ids: string[],
): Promise<Map<string, string>> {
  const texts = await forgottenTexts(tx, ctx, workspaceId, ids);
  const kept = await keptTexts(
    tx,
    ctx,
    workspaceId,
    place,
    ids.filter((id) => !texts.has(id)),
  );
  for (const [id, keptText] of kept) texts.set(id, keptText);
  return texts;
}

/**
 * The first of the forgotten memories `ids` in exactly `place` whose text states the same facts as
 * `text`, or null. An agent's restore compares a memory with the forgotten ones a dream merge or
 * rewrite led it into (restore.ts): the retired memory's vector is gone, so neither key nor vector
 * would find them.
 */
export async function sameFactsAs(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  caller: Caller,
  place: Pick<SavePlace, 'folderNodeId' | 'ownerPrincipalId'>,
  ids: string[],
  text: string,
): Promise<string | null> {
  const texts = await textsOf(tx, ctx, caller.workspaceId, place, ids);
  return (
    ids.find((id) => {
      const forgotten = texts.get(id);
      return forgotten !== undefined && sameFacts(text, forgotten);
    }) ?? null
  );
}

/**
 * The forgotten memories in exactly `place` that a statement restates, by its dedupe key under each
 * of `sets` (readableKeySets), its text and its vector (none: keys alone), and whose text is not live
 * again there for this caller under any of `sets`. forgotten_match
 * (363-forgotten-match-live-check.sql) answers the key matches and the FORGET_CANDIDATES nearest;
 * their texts are read here through the caller's own access, so the facts are compared as the loop
 * compares them. Remember's check and an agent's restore read it.
 */
export async function restatedForgets(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  caller: Caller,
  place: Pick<SavePlace, 'folderNodeId' | 'ownerPrincipalId'>,
  sets: AccessKeys[],
  vector: SaveVector | null,
  text: string,
): Promise<string[]> {
  const keysOf = (said: string) => dedupeKeys(tx, ctx, caller.workspaceId, place, sets, said);
  const near = await tx.execute<{
    memory_id: string;
    similarity: number | null;
    same_key: boolean;
  }>(
    sql`
      select f.memory_id, f.similarity, f.same_key
        from forgotten_match(${place.folderNodeId}::uuid, ${place.ownerPrincipalId}::uuid,
               ${(await keysOf(text)).join(',')},
               ${vector?.modelId ?? null}, ${vector ? `[${vector.embedding.join(',')}]` : null},
               ${FORGET_SIMILARITY}::float8, ${FORGET_CANDIDATES}::int) f`,
  );
  const texts = await textsOf(
    tx,
    ctx,
    caller.workspaceId,
    place,
    near.filter((row) => !row.same_key).map((row) => row.memory_id),
  );
  const standing: string[] = [];
  for (const row of near) {
    const said = row.same_key ? text : (texts.get(row.memory_id) ?? null);
    const forgotten = { memoryId: row.memory_id, similarity: row.similarity, text: said };
    if (!restates(text, { ...forgotten, sameKey: row.same_key })) continue;
    // forgotten_match looked for it under the keys it was forgotten with alone.
    if (said !== null && (await findReadable(tx, caller, await keysOf(said)))) continue;
    standing.push(row.memory_id);
  }
  return standing;
}

/** 409 forgotten, naming the forgotten memory a save or a restore restates. */
export const forgottenError = (forgottenId: string): DomainError =>
  new DomainError(
    'forgotten',
    'This was forgotten in this place. A person can save it again to take the forget back.',
    { forgottenId },
  );

/**
 * A forget sticks: a save that restates what was forgotten in exactly this place is refused with 409
 * forgotten and the memory's id, unless that text is live again there. With no vector the dedupe key
 * alone is checked. A person's own save (tier 1, via 'rest') is never refused: it lifts the block,
 * deleting what it restates (lift_forgotten). `text` is the redacted text the save stores.
 */
export async function checkForgotten(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  caller: Caller,
  place: SavePlace,
  vector: SaveVector | null,
  text: string,
  tier: SourceTier,
): Promise<void> {
  const sets = await readableKeySets(tx, caller, place);
  const restated = await restatedForgets(tx, ctx, caller, place, sets, vector, text);
  if (tier === 1 && caller.kind === 'user') {
    if (restated.length > 0) {
      await tx.execute(sql`
        select lift_forgotten(${place.folderNodeId}::uuid, ${place.ownerPrincipalId}::uuid,
          array[${sql.join(
            restated.map((id) => sql`${id}::uuid`),
            sql`, `,
          )}])`);
    }
    return;
  }
  const first = restated[0];
  if (first) throw forgottenError(first);
}
