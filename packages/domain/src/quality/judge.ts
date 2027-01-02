import { log } from '@onebrain/core';
import { type Tx, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { recordAudit } from '../audit/record.ts';
import { decryptField } from '../crypto/index.ts';
import { pgErrorCode } from '../errors.ts';
import { type LoopState, loopCaller } from '../loop/guard.ts';
import { JudgeAnswer, type JudgeInput, judgePrompt } from '../loop/prompts/judge.ts';
import { thresholds } from '../loop/thresholds.ts';
import { isUuid } from '../memories/shape.ts';
import { assertCanCall, callModelWithMeta } from '../models/call.ts';
import { BadAnswer, LoopWait } from '../models/errors.ts';
import { confidenceOf } from '../salience/confidence.ts';
import { loadFactors } from '../salience/factors.ts';
import {
  MORE_LISTS,
  nearestSaid,
  READ_WHOLE,
  storedModel,
  vectorOf,
  vectorsIn,
  WALK_BEFORE,
} from '../search/query.ts';
import type { LoopDeps } from '../types.ts';
import { recordUse } from '../usage/record.ts';

/** How much the judge reads of one item. */
const QUOTES = 3;
const NEARBY = 3;
const CITED = 5;
const CHANGE_CHARS = 4_000;

type Item = {
  kind: 'memory' | 'improvement';
  id: string;
  folderNodeId: string | null;
  writerKind: 'user' | 'agent' | 'loop';
  sourceKind: string | null;
  input: JudgeInput;
};
type Labeled = Item & { label: JudgeAnswer['label']; endpoint: string };

const uuids = (ids: string[]) => `{${ids.join(',')}}`;

/**
 * The daily accuracy judge (D37). For each workspace where the loop is on, one at a time: a random
 * sample of the live memories created in the last 24 hours (at most judgeMemories) and of the
 * loop's changes applied in the last 24 hours (at most judgeChanges), none sampled before; one
 * model call each; the labels in quality_samples, each memory's with its confidence then, a
 * feedback_wrong use event by one-brain for each memory labeled wrong (in the label's transaction,
 * M12) and one quality.judge event. Revert (loop/tick/revert.ts) counts the judge's events as one
 * reader, one-brain: the judge alone never undoes a change, one more reader or session must say
 * so too. A workspace that has to wait
 * (the loop off, the cap, no endpoint: assertCanCall) is skipped before anything is decrypted. A
 * BadAnswer skips the item (a later run may take it); a LoopWait ends that workspace and keeps
 * what was labeled. A label is written only for an item that still exists: one deleted during the
 * calls has had its samples removed already (111-stier-lifecycle.sql), and one whose delete is
 * still running holds its row until it commits. A workspace that fails is logged by name and
 * SQLSTATE. Answers the rows written.
 */
export async function judgeQuality(deps: LoopDeps): Promise<{ sampled: number }> {
  // loop_workspaces() (72-loop-agent.sql): a definer function granted to onebrain_loop, ids only.
  const rows = await deps.db.execute<{ id: string }>(sql`select loop_workspaces() as id`);
  let sampled = 0;
  for (const { id } of rows) {
    try {
      sampled += await judgeWorkspace(deps, id);
    } catch (error) {
      log.error('Quality judge failed', {
        workspaceId: id,
        name: error instanceof Error ? error.name : 'Error',
        code: pgErrorCode(error),
      });
    }
  }
  return { sampled };
}

async function judgeWorkspace(deps: LoopDeps, workspaceId: string): Promise<number> {
  // The check before the sample is the first call's: each later call checks the cap itself.
  let checked: LoopState | undefined;
  try {
    checked = await assertCanCall(deps, workspaceId);
  } catch (error) {
    if (error instanceof LoopWait) return 0;
    throw error;
  }
  const today = deps.now().toISOString().slice(0, 10);
  const items = await withLoop(deps.db, workspaceId, async (tx, agentId) => [
    ...(await sampleMemories(tx, deps, workspaceId, agentId, today)),
    ...(await sampleChanges(tx, deps, workspaceId, today)),
  ]);
  const labeled: Labeled[] = [];
  for (const [i, item] of items.entries()) {
    const { input } = item;
    try {
      const { value, meta } = await callModelWithMeta(deps, {
        workspaceId,
        jobKind: 'judge',
        charsRead: [input.text, ...input.evidence, ...input.nearby].reduce(
          (n, t) => n + t.length,
          0,
        ),
        request: judgePrompt(input),
        schema: JudgeAnswer,
        checked: i === 0 ? checked : undefined,
      });
      labeled.push({ ...item, label: value.label, endpoint: meta.endpoint });
    } catch (error) {
      if (error instanceof LoopWait) break; // the cap or the endpoint: keep what was labeled
      if (!(error instanceof BadAnswer)) throw error;
    }
  }
  if (labeled.length === 0) return 0;
  // Written in id order, the order a move locks memories in (memories/move.ts): each label takes
  // its memory's key-share lock, and two transactions that take row locks in opposite orders
  // deadlock. Sampled at random, so the paid labels would be the ones lost.
  labeled.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  return withLoop(deps.db, workspaceId, async (tx, agentId) => {
    let written = 0;
    const wrong: string[] = [];
    // Each memory's confidence as the judge labels it, before its own wrong vote below: the
    // confidence bands (quality/bands.ts) measure the label against this. A change has none.
    const factors = await loadFactors(
      tx,
      labeled
        .filter((item) => item.kind === 'memory')
        .map((item) => ({ kind: 'memory' as const, id: item.id })),
    );
    const now = deps.now();
    for (const item of labeled) {
      const found = item.kind === 'memory' ? factors.get(`memory:${item.id}`) : undefined;
      const confidence = found ? confidenceOf(found, now).value : null;
      const table = sql.raw(item.kind === 'memory' ? 'memories' : 'improvements');
      const folderNodeId =
        item.kind === 'memory' ? await folderNow(tx, workspaceId, item.id) : item.folderNodeId;
      // for key share: a delete that has run its trigger and not committed yet holds the row, so
      // the label waits for it and finds the row gone; a delete that comes later waits for this
      // transaction, and its trigger then removes the label.
      const inserted = await tx.execute(sql`
        insert into quality_samples (workspace_id, item_kind, item_id, folder_node_id, label,
                                     writer_kind, source_kind, endpoint, confidence)
        select ${workspaceId}, ${item.kind}, ${item.id}, ${folderNodeId}, ${item.label},
               ${item.writerKind}, ${item.sourceKind}, ${item.endpoint}, ${confidence}
         where exists (select 1 from ${table} x
                        where x.workspace_id = ${workspaceId} and x.id = ${item.id}
                          for key share)
        on conflict (workspace_id, item_kind, item_id) do nothing
        returning id`);
      written += inserted.length;
      if (inserted.length > 0 && item.kind === 'memory' && item.label === 'wrong') {
        wrong.push(item.id);
      }
    }
    // A wrong memory is feedback (M12): one vote by one-brain, only with the label this run wrote,
    // so two runs racing on one memory vote once. A change has no use-event kind: none for it.
    await recordUse(
      tx,
      { workspaceId, principalId: agentId },
      wrong.map((id) => ({ kind: 'memory' as const, id, event: 'feedback_wrong' as const })),
    );
    if (written > 0) {
      await recordAudit(tx, loopCaller(workspaceId, agentId), {
        action: 'quality.judge',
        resourceKind: 'workspace',
        resourceId: workspaceId,
        detail: { sampled: written },
      });
    }
    return written;
  });
}

/** New live memories never sampled, with up to QUOTES quotes and NEARBY neighbours each. */
async function sampleMemories(
  tx: Tx,
  deps: LoopDeps,
  workspaceId: string,
  agentId: string,
  today: string,
): Promise<Item[]> {
  const rows = await tx.execute<{
    id: string;
    text_enc: Uint8Array;
    folder_node_id: string | null;
    owner_principal_id: string | null;
    sample_folder: string | null;
    writer_kind: Item['writerKind'];
    source_kind: string | null;
  }>(sql`
    select m.id, m.text_enc, m.folder_node_id, m.owner_principal_id,
           case when n.visibility = 'private' then null else m.folder_node_id end as sample_folder,
           case when m.author_principal_id = ${agentId} then 'loop'
                when exists (select 1 from principals p
                              where p.id = m.author_principal_id and p.kind = 'agent') then 'agent'
                else 'user' end as writer_kind,
           s.kind as source_kind
      from memories m
      left join nodes n on n.workspace_id = m.workspace_id and n.id = m.folder_node_id
      left join source_items s on s.workspace_id = m.workspace_id and s.id = m.source_item_id
     where m.workspace_id = ${workspaceId}
       and m.status in ('unreviewed', 'accepted') and m.valid_to is null
       and m.created_at >= now() - interval '1 day'
       and not exists (select 1 from quality_samples q
                        where q.workspace_id = m.workspace_id and q.item_kind = 'memory'
                          and q.item_id = m.id)
     order by random()
     limit ${thresholds(deps.env).judgeMemories}`);
  if (rows.length === 0) return [];
  const quotes = await tx.execute<{ id: string; memory_id: string; quote_enc: Uint8Array }>(sql`
    select id, memory_id, quote_enc from (
      select e.id, e.memory_id, e.quote_enc,
             row_number() over (partition by e.memory_id order by e.created_at, e.id) as n
        from memory_evidence e
       where e.workspace_id = ${workspaceId}
         and e.memory_id = any(${uuids(rows.map((row) => row.id))}::uuid[])) q
     where n <= ${QUOTES}`);
  const items: Item[] = [];
  for (const row of rows) {
    const decrypt = (column: string, id: string, bytes: Uint8Array) =>
      decryptField(tx, deps, workspaceId, column, id, bytes);
    const inPlace = row.folder_node_id
      ? sql`m.folder_node_id = ${row.folder_node_id}`
      : sql`(m.folder_node_id is null and m.owner_principal_id = ${row.owner_principal_id})`;
    // The memory's own stored vector is the probe; a memory not chunked yet, or whose text the
    // endpoint refused (a null vector), has none and gets []. A neighbour with a null vector has no
    // distance, so it is left out too: a null probe or distance orders the rows at random.
    const modelId = await storedModel(tx, workspaceId, row.id);
    const near = modelId
      ? await nearestSaid<{ id: string; text_enc: Uint8Array }>(
          tx,
          {
            from: vectorOf(workspaceId, modelId, row.id),
            columns: sql`m.id, m.text_enc`,
            rows: sql`
          join chunks c on c.workspace_id = e.workspace_id and c.id = e.chunk_id
          join memories m on m.workspace_id = c.workspace_id and m.id = c.owner_id
         where e.workspace_id = ${workspaceId} and e.model_id = ${modelId}
           and e.embedding is not null and c.owner_kind = 'memory' and m.id <> ${row.id}
           and m.status in ('unreviewed', 'accepted') and m.valid_to is null and ${inPlace}`,
            own: vectorsIn({
              folderNodeId: row.folder_node_id,
              ownerPrincipalId: row.owner_principal_id,
            }),
            whole: READ_WHOLE,
            lists: MORE_LISTS.quality,
            limit: NEARBY,
            answer: sql`select id, text_enc from nearest order by distance + 0, id`,
          },
          WALK_BEFORE.efSearch,
        )
      : [];
    const evidence: string[] = [];
    for (const quote of quotes.filter((q) => q.memory_id === row.id)) {
      evidence.push(await decrypt('memory_evidence.quote_enc', quote.id, quote.quote_enc));
    }
    const nearby: string[] = [];
    for (const other of near) {
      nearby.push(await decrypt('memories.text_enc', other.id, other.text_enc));
    }
    items.push({
      kind: 'memory',
      id: row.id,
      folderNodeId: row.sample_folder,
      writerKind: row.writer_kind,
      sourceKind: row.source_kind,
      input: {
        subject: 'memory',
        text: await decrypt('memories.text_enc', row.id, row.text_enc),
        evidence,
        nearby,
        today,
      },
    });
  }
  return items;
}

/**
 * A memory's folder for its label as it is now, read under a lock a move waits for (a move locks
 * the row for update): one moved while the judge answered (POST memories/move) is counted where it
 * is, and one in a person's private folder, or with none, in no folder. Null too when it is gone,
 * and then no label is written.
 */
async function folderNow(tx: Tx, workspaceId: string, id: string): Promise<string | null> {
  await tx.execute(sql`
    select 1 from memories where workspace_id = ${workspaceId} and id = ${id} for key share`);
  const [row] = await tx.execute<{ folder: string | null }>(sql`
    select case when n.visibility = 'private' then null else m.folder_node_id end as folder
      from memories m
      left join nodes n on n.workspace_id = m.workspace_id and n.id = m.folder_node_id
     where m.workspace_id = ${workspaceId} and m.id = ${id}`);
  return row?.folder ?? null;
}

/**
 * The loop's changes applied in the last day and never sampled, with the memories each cites. A
 * change to a top-level file is sampled too, with no folder (its parent_id is null), as a private
 * one is.
 */
async function sampleChanges(
  tx: Tx,
  deps: LoopDeps,
  workspaceId: string,
  today: string,
): Promise<Item[]> {
  const rows = await tx.execute<{
    id: string;
    title_enc: Uint8Array;
    new_body_enc: Uint8Array;
    citations: { kind: string; ref: string }[] | null;
    sample_folder: string | null;
  }>(sql`
    select i.id, i.title_enc, i.new_body_enc, i.citations,
           case when i.private_to is null and n.visibility <> 'private' then n.parent_id end
             as sample_folder
      from improvements i
      join nodes n on n.workspace_id = i.workspace_id and n.id = i.node_id
     where i.workspace_id = ${workspaceId}
       and i.origin is not null and i.applied_version is not null
       and i.decided_at >= now() - interval '1 day'
       and not exists (select 1 from quality_samples q
                        where q.workspace_id = i.workspace_id and q.item_kind = 'improvement'
                          and q.item_id = i.id)
     order by random()
     limit ${thresholds(deps.env).judgeChanges}`);
  const items: Item[] = [];
  for (const row of rows) {
    const decrypt = (column: string, id: string, bytes: Uint8Array) =>
      decryptField(tx, deps, workspaceId, column, id, bytes);
    // A ref that is not a uuid would fail the cast and with it the workspace's whole run.
    const cited = (row.citations ?? [])
      .filter((c) => c.kind === 'memory' && isUuid(c.ref))
      .slice(0, CITED)
      .map((c) => c.ref);
    const memoriesCited =
      cited.length === 0
        ? []
        : await tx.execute<{ id: string; text_enc: Uint8Array }>(sql`
            select id, text_enc from memories
             where workspace_id = ${workspaceId} and id = any(${uuids(cited)}::uuid[])
             order by id`);
    const evidence: string[] = [];
    for (const memory of memoriesCited) {
      evidence.push(await decrypt('memories.text_enc', memory.id, memory.text_enc));
    }
    const title = await decrypt('improvements.title_enc', row.id, row.title_enc);
    const body = await decrypt('improvements.new_body_enc', row.id, row.new_body_enc);
    items.push({
      kind: 'improvement',
      id: row.id,
      folderNodeId: row.sample_folder,
      writerKind: 'loop',
      sourceKind: null,
      input: {
        subject: 'change',
        text: `${title}\n\n${body.slice(0, CHANGE_CHARS)}`,
        evidence,
        nearby: [],
        today,
      },
    });
  }
  return items;
}
