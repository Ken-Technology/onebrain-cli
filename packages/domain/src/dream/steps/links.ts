import { type Tx, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { recordAudit } from '../../audit/record.ts';
import { decryptField } from '../../crypto/index.ts';
import { loopCaller } from '../../loop/guard.ts';
import { sameFacts } from '../../salience/facts.ts';
import { DEDUPE_SIMILARITY } from '../../salience/weights.ts';
import { DOUBLE_WALKS, nearestSaid } from '../../search/query.ts';
import type { LoopDeps } from '../../types.ts';
import type { DreamRun } from '../steps.ts';
import { after, type Point, resumePoint, storePoint } from './resume.ts';
import { embeddingModel, neighbourLimit, walk } from './walk.ts';

/**
 * The most memories one run reads for twins; the next pass goes on after the last (resume.ts). A
 * local run on the test database, in the shape of the links-step tests, took 13 ms a memory (120
 * memories in 1.6 s: the memory's vector lookup, two decrypts, a link for every other one). 1000
 * take 13 s there; at ten times that on a loaded box, about 130 s, a seventh of the dream job's
 * 900-second expiry.
 */
export const LINKS_PER_RUN = 1000;

/** A twin in another folder, and who the run's memory was saved for (the audit event's on_behalf_of). */
type Twin = { otherId: string; onBehalfOf: string | null };

const LIVE = sql`m.status in ('unreviewed', 'accepted') and m.valid_to is null`;

/** The memory's folder exists and is not deleted (a folder delete marks every folder below it too). */
const FOLDER_LIVE = sql`exists (select 1 from nodes n
  where n.workspace_id = m.workspace_id and n.id = m.folder_node_id and n.deleted_at is null)`;

/**
 * The live memories of the folder after `from` (where the folder's last pass stopped, resume.ts),
 * oldest first, at most `limit`, each as a point. None when the folder is deleted.
 */
function nextMemories(
  tx: Tx,
  run: DreamRun,
  folderNodeId: string,
  from: Point,
  limit: number,
): Promise<{ at: string; id: string }[]> {
  return tx.execute<{ at: string; id: string }>(sql`
    select m.created_at::text as at, m.id from memories m
    where m.workspace_id = ${run.workspaceId} and m.folder_node_id = ${folderNodeId} and ${LIVE}
      and ${FOLDER_LIVE} and ${after(from)}
    order by m.created_at, m.id
    limit ${limit}`);
}

/**
 * The live memories of other folders (not deleted, never a private memory) at similarity
 * DEDUPE_SIMILARITY or more to this memory that state the same facts (sameFacts, interfaces rule
 * 13), nearest first: none when the memory is no longer live in its folder or has no vector under
 * this model yet. The query vector is the memory's own stored one, in the shape of loop merge's
 * nearestMemories (a memory is one chunk). Texts are decrypted only for sameFacts.
 */
async function twinsElsewhere(
  tx: Tx,
  deps: LoopDeps,
  run: DreamRun,
  folderNodeId: string,
  memoryId: string,
  near: { modelId: string; limit: number },
): Promise<Twin[]> {
  const { modelId, limit } = near;
  const ownVector = sql`
    select oe.embedding from chunk_embeddings oe
    join chunks oc on oc.workspace_id = oe.workspace_id and oc.id = oe.chunk_id
    where oe.workspace_id = ${run.workspaceId} and oe.model_id = ${modelId}
      and oc.owner_kind = 'memory' and oc.owner_id = ${memoryId}`;
  const [own] = await tx.execute<{ on_behalf_of: string | null; text_enc: Buffer }>(sql`
    select m.on_behalf_of, m.text_enc from memories m
    where m.workspace_id = ${run.workspaceId} and m.id = ${memoryId}
      and m.folder_node_id = ${folderNodeId} and ${LIVE}
      and exists (${ownVector})`);
  if (!own) return [];
  // A twin the look misses stays a double nobody links (nearestSaid).
  const rows = await nearestSaid<{ id: string; text_enc: Buffer }>(
    tx,
    {
      from: sql`(${ownVector} limit 1)`,
      columns: sql`m.id, m.text_enc`,
      rows: sql`
      join chunks c on c.workspace_id = e.workspace_id and c.id = e.chunk_id
      join memories m on m.workspace_id = c.workspace_id and m.id = c.owner_id
      where e.workspace_id = ${run.workspaceId} and e.model_id = ${modelId}
        and c.owner_kind = 'memory' and ${LIVE}
        and m.folder_node_id is not null and m.folder_node_id <> ${folderNodeId}
        and ${FOLDER_LIVE}`,
      own: sql`e.node_id <> ${folderNodeId}`,
      limit,
      farthest: 1 - DEDUPE_SIMILARITY,
      answer: sql`
    select id, text_enc from nearest
    where distance <= ${1 - DEDUPE_SIMILARITY}
    order by distance + 0, id`,
    },
    DOUBLE_WALKS.dreamLinks,
  );
  if (rows.length === 0) return [];
  const text = (id: string, bytes: Buffer) =>
    decryptField(tx, deps, run.workspaceId, 'memories.text_enc', id, bytes);
  const mine = await text(memoryId, own.text_enc);
  const twins: Twin[] = [];
  for (const row of rows) {
    if (sameFacts(mine, await text(row.id, row.text_enc))) {
      twins.push({ otherId: row.id, onBehalfOf: own.on_behalf_of });
    }
  }
  return twins;
}

/**
 * One `duplicate` link, smaller id first, while both memories are live and the twin is still in
 * another folder that is not deleted (twinsElsewhere's rule, checked again here: a person may have
 * deleted the folder or moved the twin since), and its memory.link event last. Answers whether a
 * row was inserted: a pair already linked (at save, by the other folder's pass or by an earlier
 * pass) writes nothing.
 */
async function link(
  tx: Tx,
  agentId: string,
  run: DreamRun,
  memoryId: string,
  twin: Twin,
): Promise<boolean> {
  const inserted = await tx.execute<{ id: string }>(sql`
    insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
    select m.workspace_id, least(m.id, o.id), greatest(m.id, o.id), 'duplicate', ${agentId}
    from memories m
    join memories o on o.workspace_id = m.workspace_id and o.id = ${twin.otherId}
    where m.workspace_id = ${run.workspaceId} and m.id = ${memoryId} and ${LIVE}
      and o.status in ('unreviewed', 'accepted') and o.valid_to is null
      and o.folder_node_id is not null and o.folder_node_id <> m.folder_node_id
      and exists (select 1 from nodes n
        where n.workspace_id = o.workspace_id and n.id = o.folder_node_id and n.deleted_at is null)
    on conflict (memory_id, other_id, type) do nothing
    returning id`);
  if (inserted.length === 0) return false;
  await recordAudit(tx, loopCaller(run.workspaceId, agentId, twin.onBehalfOf), {
    action: 'memory.link',
    resourceKind: 'memory',
    resourceId: memoryId,
    detail: { otherId: twin.otherId, type: 'duplicate' },
  });
  return true;
}

/**
 * The dream pass's second step (D12). A memory of the run's folder saved after where the
 * folder's last pass stopped (resume.ts) that says the same thing as a live memory of another
 * folder (similarity DEDUPE_SIMILARITY or more and the same facts) is linked to it as `duplicate`,
 * never merged: a folder decides who reads a memory. A private place links nothing. It calls no
 * model, so it runs with the loop off; it changes no memory row and commits each link as it goes.
 * It reads at most `budget` memories, and an aborted `signal` stops it between memories: either
 * way it stores the last memory it read on the run, and the next pass goes on after it; once it
 * reads the newest it stores the run's start. An embedder that fails throws LoopWait before it
 * reads any, so the pass ends waited, not done, and the next one reads the same memories. Answers
 * the links inserted (dream_runs.linked). Logs ids only.
 */
export async function linkDuplicates(
  deps: LoopDeps,
  run: DreamRun,
  signal?: AbortSignal,
  budget = LINKS_PER_RUN,
): Promise<number> {
  const folderNodeId = run.folderNodeId;
  if (!folderNodeId) return 0;
  const modelId = await embeddingModel(deps, run, 'The dream links wait for the embedder');
  const limit = neighbourLimit(deps);
  const { from, next } = await withLoop(deps.db, run.workspaceId, async (tx) => {
    const from = await resumePoint(tx, run, 'links');
    return { from, next: await nextMemories(tx, run, folderNodeId, from, budget + 1) };
  });
  let linked = 0;
  const { last, stopped } = await walk(run, from, next, {
    waits: 'The dream links stop: the loop waits',
    ends: (_memory, index) => index === budget || signal?.aborted === true,
    async one(memory) {
      const twins = await withLoop(deps.db, run.workspaceId, (tx) =>
        twinsElsewhere(tx, deps, run, folderNodeId, memory.id, { modelId, limit }),
      );
      for (const twin of twins) {
        const made = await withLoop(deps.db, run.workspaceId, (tx, agentId) =>
          link(tx, agentId, run, memory.id, twin),
        );
        if (made) linked += 1;
      }
      return true;
    },
    point: (memory) => memory,
  });
  await withLoop(deps.db, run.workspaceId, (tx) =>
    storePoint(tx, run, 'links', stopped ? last : null),
  );
  return linked;
}
