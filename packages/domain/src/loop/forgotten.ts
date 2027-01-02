import { log } from '@onebrain/core';
import { LoopNotReady, type Tx, withLoop, withWorkspaceWorker } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { seenByAllWith } from '../access-rules/compare.ts';
import type { AccessKeys } from '../access-rules/index.ts';
import { recordAudit } from '../audit/record.ts';
import { enqueueChunk } from '../chunks/enqueue.ts';
import { withFieldDecrypter } from '../crypto/fields.ts';
import { decryptField } from '../crypto/index.ts';
import {
  FORGET_CANDIDATES,
  FORGET_SIMILARITY,
  forgottenTexts,
  restates,
} from '../memories/forgotten-check.ts';
import { dedupeKey, memoryScope } from '../memories/keys.ts';
import { lockKey } from '../memories/store.ts';
import { DOUBLE_WALKS, walkIndex } from '../search/query.ts';
import type { LoopDeps } from '../types.ts';
import { loopCaller } from './guard.ts';

/**
 * Where a memory lives, a folder or one person, and the keys it has there. Left out they are none:
 * only a forget that everyone in the place may know of counts.
 */
type Place = {
  folderNodeId: string | null;
  ownerPrincipalId: string | null;
  accessKeys?: AccessKeys;
};

/**
 * A place with at most this many forgets has them all read and compared: exact, and a few
 * milliseconds. A larger place walks the vector index (restatedForgets).
 */
export const FORGETS_READ_WHOLE = 1_000;

/**
 * Exactly this place, on the kept vector `f`. The loop role's policies stop at the workspace, so
 * this condition is what keeps a private forget and a shared one, or two people's, apart.
 */
const inPlace = (place: Place): SQL =>
  place.folderNodeId
    ? sql`f.folder_node_id = ${place.folderNodeId}`
    : sql`(f.folder_node_id is null and f.owner_principal_id = ${place.ownerPrincipalId})`;

/**
 * Whether a candidate restates what a person or an agent forgot in exactly this place (D16), by
 * remember's own rule (restates, memories/forgotten-check.ts): the same dedupe key, or one of the
 * FORGET_CANDIDATES nearest kept vectors of the same model at FORGET_SIMILARITY or more whose memory
 * states the same facts. Without `text` only the vector is compared, at FORGOTTEN_VECTOR_ONLY; with
 * no vector (the embedder failed) only the dedupe key is. Stores and logs nothing.
 * - The loop's own retirements keep no row here. A forget of a memory with no vector keeps its
 *   dedupe key alone.
 * - A vector of another model is never compared. A re-embed embeds each forgotten memory again
 *   before it ends (reembedForgotten).
 * - A forget stops counting once its text is live again in its place (saved again or restored), and
 *   is gone once a person saved the statement in other words. An archived copy holds no dedupe key,
 *   so it never cancels one, but the forgotten memory itself, restored and then archived, does.
 * - It outlives the memory's row: a deleted source deletes the memory, and the forget still holds
 *   by its key, its vector and the text it kept.
 * - Only a forget that everyone who will see the memory may know of counts: one whose access keys
 *   are all among `place`'s, or are rules removed since. Else a statement would vanish for people
 *   because of a forget nobody could show them.
 */
export async function isForgotten(
  tx: Tx,
  deps: LoopDeps,
  workspaceId: string,
  place: Place,
  embedded: { vector: number[]; modelId: string } | null,
  text?: string,
): Promise<boolean> {
  return (await restatedForgets(tx, deps, workspaceId, place, embedded, text)).length > 0;
}

/**
 * The forgotten memories a statement restates in this place, by isForgotten's rule. With `savedAt`
 * only a forget kept before counts: remember let such a save through when its saver may not see the
 * forget, and taking it back would tell them.
 * A key is hashed with a memory's access keys (memoryScope), so the same words are looked for under
 * the place alone and under `place`'s keys. The nearest, in a place with more than
 * FORGETS_READ_WHOLE forgets, are ordered by distance alone under a literal limit with the floor
 * outside, so Postgres can walk the HNSW index (the plan is checked in
 * test/memories/forgotten-after-embed.test.ts). That walk is approximate and bounded over one index
 * of every workspace, so in a smaller place other workspaces' forgets could end it before it met
 * this place's: such a place has every forget read, in a materialized CTE the walk cannot serve.
 */
async function restatedForgets(
  tx: Tx,
  deps: Pick<LoopDeps, 'keys'>,
  workspaceId: string,
  place: Place,
  embedded: { vector: number[]; modelId: string } | null,
  text?: string,
  savedAt: string | null = null,
): Promise<string[]> {
  const { folderNodeId, ownerPrincipalId, accessKeys } = place;
  const keys: string[] = [];
  if (text !== undefined) {
    for (const under of accessKeys?.length ? [null, accessKeys] : [null]) {
      const scope = memoryScope(folderNodeId, ownerPrincipalId, under);
      keys.push(await dedupeKey(tx, deps, workspaceId, scope, text));
    }
  }
  // A removed rule hides nothing any more: everyone may know of a forget it covered.
  const removed = await tx.execute<{ id: string }>(sql`
    select id from access_rules where workspace_id = ${workspaceId} and state = 'removed'`);
  const literal = embedded ? `[${embedded.vector.join(',')}]` : null;
  // Kept in exactly this place, for no fewer people than `place` says (and before `savedAt`), and its
  // text not live again there: no memory with its key and no valid_to, an archived one counting only
  // when it is the forgotten memory itself (isForgotten, above). That one is found by its place, not
  // its key, which a rule that covers it since has changed. The condition is two lookups, so each
  // reads one index: memories_dedupe_idx, whose predicate holds status <> 'archived', and the
  // memory's own row.
  // Written as one `not exists` with `status <> 'archived' or id = memory_id`, the read of the
  // forgets near the vector could use neither, and every check read the whole memories table
  // (the plan is checked in test/memories/forgotten-after-embed.test.ts).
  const standing = sql`f.workspace_id = ${workspaceId} and ${inPlace(place)}
    and ${seenByAllWith(sql`f.access_keys`, [...(accessKeys ?? []), ...removed.map((r) => r.id)])}
    and ${savedAt ? sql`f.created_at < ${savedAt}::timestamptz` : sql`true`}
    and not exists (
      select 1 from memories l
       where l.workspace_id = f.workspace_id and l.dedupe_key = f.dedupe_key
         and l.valid_to is null and l.status <> 'archived')
    and not exists (
      select 1 from memories l
       where l.id = f.memory_id and l.workspace_id = f.workspace_id
         and l.folder_node_id is not distinct from f.folder_node_id
         and l.owner_principal_id is not distinct from f.owner_principal_id
         and l.valid_to is null)`;
  let walk = false;
  if (literal) {
    // How many forgets the place holds, counted up to one past FORGETS_READ_WHOLE.
    const [placed] = await tx.execute<{ many: boolean }>(sql`
      select count(*) > ${FORGETS_READ_WHOLE} as many from (
        select 1 from forgotten_memories f
         where f.workspace_id = ${workspaceId} and ${inPlace(place)}
         limit ${FORGETS_READ_WHOLE + 1}) p`);
    walk = placed?.many === true;
  }
  const scan = sql`
    select f.memory_id, f.id as kept_id, f.text_enc,
           f.embedding <=> ${literal}::halfvec(1024) as distance
      from forgotten_memories f
     where ${literal}::text is not null and f.model_id = ${embedded?.modelId ?? null}
       and f.embedding is not null and ${standing}`;
  const top = sql`order by distance limit ${sql.raw(String(FORGET_CANDIDATES))}`;
  const nearest = walk
    ? sql`nearest as materialized (${scan} ${top})`
    : sql`placed as materialized (${scan}), nearest as (select * from placed ${top})`;
  type Restated = {
    memory_id: string;
    similarity: number | null;
    same_key: boolean;
    kept_id: string | null;
    text_enc: Buffer | null;
  };
  const statement = sql`
      with ${nearest}, near as (
        select memory_id, 1 - distance as similarity, kept_id, text_enc
          from nearest where distance <= ${1 - FORGET_SIMILARITY}
      ), keyed as (
        select distinct f.memory_id from forgotten_memories f
         where f.dedupe_key = any(${`{${keys.join(',')}}`}::text[]) and ${standing}
      )
      select coalesce(n.memory_id, k.memory_id) as memory_id, n.similarity,
             k.memory_id is not null as same_key, n.kept_id, n.text_enc
        from near n full join keyed k on k.memory_id = n.memory_id
       order by k.memory_id is not null desc, n.similarity desc nulls last`;
  // A forget the walk misses is a forgotten memory saved again, so it walks wide (DOUBLE_WALKS).
  const rows = walk
    ? await walkIndex<Restated>(tx, statement, DOUBLE_WALKS.loopForgotten)
    : await tx.execute<Restated>(statement);
  // The same key restates whatever the texts say: only the others are read.
  const open = rows.filter((row) => !row.same_key);
  const texts =
    text === undefined || open.length === 0
      ? new Map<string, string>()
      : await forgottenTexts(
          tx,
          deps,
          workspaceId,
          open.map((row) => row.memory_id),
        );
  // A memory whose row is gone: the text its forget kept, compared by its facts, not the vector alone.
  const gone = open.filter((row) => row.kept_id && row.text_enc && !texts.has(row.memory_id));
  if (text !== undefined && gone.length > 0) {
    await withFieldDecrypter(tx, deps, workspaceId, (decrypt) => {
      for (const row of gone) {
        if (!row.kept_id || !row.text_enc) continue;
        texts.set(row.memory_id, decrypt('forgotten_memories.text_enc', row.kept_id, row.text_enc));
      }
    });
  }
  return rows
    .filter((row) =>
      restates(text ?? null, {
        memoryId: row.memory_id,
        similarity: row.similarity,
        sameKey: row.same_key,
        text: texts.get(row.memory_id) ?? null,
      }),
    )
    .map((row) => row.memory_id);
}

/**
 * D16 for a save whose forgotten check had no vector: remember then checks the dedupe key alone, so
 * other words for a forgotten statement get through. Called once a memory's first vector is stored.
 * A memory still unreviewed and live, not a person's own and not last restored by a person, is
 * checked against the forgets kept in its place before it was saved, and one that restates one is
 * retired as a forget retires, by one-brain, with a memory.forget event that names it (`restates`):
 * so only a person in the web app restores it. A person's own live save (tier 1) lifts every forget
 * it restates instead, as remember does.
 * Each memory in its own transaction: a probe for any forget first, only then the dedupe lock and
 * the row, as forget takes them. Makes the one-brain agent where the loop was never on. Never
 * throws: a failure is logged with ids only. Answers the ids it retired.
 */
export async function retireRestatedSaves(
  deps: Pick<LoopDeps, 'db' | 'keys' | 'queue'>,
  workspaceId: string,
  ids: string[],
): Promise<string[]> {
  const retired: string[] = [];
  let made = false; // the one-brain agent, made once where the loop was never on
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i] as string;
    let done: boolean;
    try {
      done = await withLoop(deps.db, workspaceId, async (tx, agentId) => {
        // The unlocked read gives the key to lock and the place to look in. Only a move changes
        // them (memories/move.ts), and it checks the new place's forgets itself: a memory that
        // moved in between no longer has this key under the row lock below, and is left alone.
        const [seen] = await tx.execute<{
          dedupe_key: string;
          folder_node_id: string | null;
          owner_principal_id: string | null;
          created_at: string;
        }>(sql`
          select dedupe_key, folder_node_id, owner_principal_id, created_at::text as created_at
            from memories where workspace_id = ${workspaceId} and id = ${id}`);
        if (!seen) return false;
        const place = {
          folderNodeId: seen.folder_node_id,
          ownerPrincipalId: seen.owner_principal_id,
        };
        // Most places hold no forget: one probe (forgotten_memories_place_idx), then no lock, no
        // decryption and no vector read.
        const [kept] = await tx.execute<{ found: boolean }>(sql`
          select exists (
            select 1 from forgotten_memories f
             where f.workspace_id = ${workspaceId} and ${inPlace(place)}
               and f.created_at < ${seen.created_at}::timestamptz) as found`);
        if (!kept?.found) return false;
        await lockKey(tx, seen.dedupe_key);
        // A person's own save in the web app (tier 1, unreviewed or accepted) lifts what it
        // restates; any other save is checked only while unreviewed. The loop's role sees no
        // person, so loop_lift_forgotten checks that a person wrote it; one-brain's own tier 1
        // memories (learned from a person's upload) are left out here.
        const [row] = await tx.execute<{
          on_behalf_of: string | null;
          text_enc: Uint8Array;
          access_keys: AccessKeys;
          lifts: boolean;
        }>(sql`
          select m.on_behalf_of, m.text_enc, m.access_keys, coalesce(m.source_tier, 4) = 1 as lifts
            from memories m
           where m.workspace_id = ${workspaceId} and m.id = ${id} and m.valid_to is null
             and m.dedupe_key = ${seen.dedupe_key}
             and case when coalesce(m.source_tier, 4) = 1
                      then m.status in ('unreviewed', 'accepted')
                           and m.author_principal_id <> ${agentId}::uuid
                      else m.status = 'unreviewed' and not loop_person_restored(m.id) end
             for update`);
        if (!row) return false;
        const vectors = await tx.execute<{ model_id: string; embedding: string }>(sql`
          select e.model_id, e.embedding::text as embedding
            from chunks c
            join chunk_embeddings e on e.workspace_id = c.workspace_id and e.chunk_id = c.id
           where c.workspace_id = ${workspaceId} and c.owner_kind = 'memory' and c.owner_id = ${id}
             and e.embedding is not null`);
        if (vectors.length === 0) return false;
        const text = await decryptField(
          tx,
          deps,
          workspaceId,
          'memories.text_enc',
          id,
          row.text_enc,
        );
        const restated = new Set<string>();
        for (const v of vectors) {
          const embedded = { vector: JSON.parse(v.embedding) as number[], modelId: v.model_id };
          const found = await restatedForgets(
            tx,
            deps,
            workspaceId,
            { ...place, accessKeys: row.access_keys },
            embedded,
            text,
            seen.created_at,
          );
          for (const forgotten of found) restated.add(forgotten);
        }
        const [first] = restated;
        if (!first) return false;
        if (row.lifts) {
          // As remember's checkForgotten lifts with the embedder up (lift_forgotten); the loop
          // acts as one-brain, so loop_lift_forgotten (317-stier-embed-check-lifts.sql) checks
          // that this is a person's save in the web app and deletes the kept rows.
          await tx.execute(sql`
            select loop_lift_forgotten(${id}::uuid, array[${sql.join(
              [...restated].map((forgotten) => sql`${forgotten}::uuid`),
              sql`, `,
            )}])`);
          return false;
        }
        await tx.execute(sql`
          update memories set prior_status = status, status = 'retired', valid_to = now()
           where workspace_id = ${workspaceId} and id = ${id}`);
        await recordAudit(tx, loopCaller(workspaceId, agentId, row.on_behalf_of), {
          action: 'memory.forget',
          resourceKind: 'memory',
          resourceId: id,
          detail: { restates: first },
        });
        return true;
      });
    } catch (error) {
      if (error instanceof LoopNotReady) {
        // No one-brain agent: the loop was never on here. It is made once, where a forget is kept,
        // and this memory is checked again.
        if (error.reason === 'no_agent' && !made) {
          made = true;
          if (await forgetCheckAgent(deps, workspaceId)) {
            i -= 1;
            continue;
          }
        }
        // No active key, or no agent made: so for every memory of the workspace.
        break;
      }
      log.warn('Could not check a new vector against forgotten memories', {
        workspaceId,
        memoryId: id,
        name: (error as Error).name,
      });
      continue;
    }
    if (!done) continue;
    retired.push(id);
    // After the commit, as forget and the loop's merge do: the chunk job drops a retired memory's
    // chunks.
    await enqueueChunk(deps, { workspaceId, ownerKind: 'memory', ownerId: id }).catch(
      (error: unknown) => log.warn('Could not queue chunking', { name: (error as Error).name }),
    );
  }
  return retired;
}

/**
 * The workspace's one-brain agent, made with the loop left off where a forget is kept; null where
 * none is, the key is not active or it could not be made. Never throws.
 */
async function forgetCheckAgent(deps: Pick<LoopDeps, 'db'>, workspaceId: string) {
  try {
    const [row] = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
      tx.execute<{ id: string | null }>(sql`select loop_forget_check_agent() as id`),
    );
    return row?.id ?? null;
  } catch (error) {
    log.warn('Could not make the loop agent for the forgotten check', {
      workspaceId,
      name: (error as Error).name,
    });
    return null;
  }
}
