import { MEMORY_KINDS, type Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { workspaceModelId } from '../embeddings/settings.ts';
import { withoutJit } from '../no-jit.ts';
import type { LoopDeps } from '../types.ts';
import { sinceFirstOn } from './propose/select.ts';

/** A memory the loop may group: its place, its kind, the sources it was seen in, its vector. */
export type PlacedMemory = {
  id: string;
  folderNodeId: string | null;
  ownerPrincipalId: string | null;
  sourceItemIds: string[];
  kind: string | null;
  embedding: number[];
};

/**
 * The most memories one call reads, the newest first. 2,000 vectors of 1,024 numbers is about
 * 16 MB of text and at most about 2 million comparisons in clusterMemories, so a workspace with
 * 200,000 imported memories cannot stall a tick. Older ones wait for a later call.
 */
const READ_LIMIT = 2_000;
const KINDS: readonly string[] = MEMORY_KINDS;

type Row = {
  id: string;
  folder_node_id: string | null;
  owner_principal_id: string | null;
  kind: string | null;
  source_item_ids: string[];
  embedding: string;
};

/**
 * Live memories the target search has looked at (targeted_at set) and found nothing for (no
 * memory_targets row in any state), with their place, kind, evidence sources and the vector of
 * their chunk in the workspace's current embedding model; a memory without that vector waits for
 * the fill pass. With `firstEnabledAt`, the tick's: those made or checked since the loop's first
 * switch-on (SINCE_FIRST_ON in propose/select.ts, DEV-17070), and those whose regroup_at has passed.
 * The newest READ_LIMIT, in id order, so clusterMemories sees the same order every time. Run
 * inside withLoop: the loop role's policies keep it to the workspace, private memories included,
 * which clusterMemories keeps in their own place. Reads no text and writes nothing, so it records
 * no audit event: the caller records its own.
 *
 * The ids are picked first, newest first down an index of the targeted live memories
 * (302-loop-reads.sql), stopping at READ_LIMIT: memories_targeted_skills_idx for the skill kinds,
 * else memories_targeted_idx, both bounded at firstEnabledAt; memories_checked_targeted_idx
 * (311-checked-targeted.sql) for the older ones checked since; and memories_regroup_idx for the
 * held ones. The pick only checks that the vector exists; the vectors, as text, and the
 * sources are read for the picked rows alone. A sort of every targeted memory with its vector took
 * 16 to 96 seconds at a million memories, twice a tick (DEV-16061).
 */
export async function untargetedMemories(
  tx: Tx,
  deps: LoopDeps,
  where: { firstEnabledAt?: Date; kinds?: string[] },
): Promise<PlacedMemory[]> {
  // Literals, not parameters, so a cached generic plan can still tell the skill kinds' index
  // holds them. A kind that is not a memory kind matches no row.
  const kinds = where.kinds?.filter((kind) => KINDS.includes(kind));
  if (kinds?.length === 0) return [];
  // Raises OB001 when the caller is not inside withLoop.
  const [scope] = await tx.execute<{ id: string }>(sql`select app_workspace_id() as id`);
  const workspaceId = (scope as { id: string }).id;
  const model = await workspaceModelId(tx, deps.env, workspaceId);
  const ofKind = kinds
    ? sql`and m.kind in (${sql.raw(kinds.map((k) => `'${k}'`).join(', '))})`
    : sql``;
  /**
   * The newest READ_LIMIT that pass, with `bound` on top of the rest. `offset 0` keeps each of the
   * two checks a probe by the memory's id as the walk meets it: as a join, a planner that misjudges
   * the row counts reads every target row or every chunk once per memory.
   */
  const pick = (bound: SQL) => sql`
    select m.id, m.workspace_id, m.folder_node_id, m.owner_principal_id, m.kind, m.created_at
    from memories m
    where m.workspace_id = ${workspaceId}
      and m.targeted_at is not null
      and m.status in ('unreviewed', 'accepted')
      and (m.valid_to is null or m.valid_to > now())
      and (m.folder_node_id is null or exists (
            select 1 from nodes f where f.workspace_id = m.workspace_id
              and f.id = m.folder_node_id and f.deleted_at is null))
      and not exists (
            select 1 from memory_targets t
            where t.workspace_id = m.workspace_id and t.memory_id = m.id
            offset 0)
      and exists (
            select 1 from chunks c
            join chunk_embeddings e on e.workspace_id = c.workspace_id and e.chunk_id = c.id
                                   and e.model_id = ${model} and e.embedding is not null
            where c.workspace_id = m.workspace_id and c.owner_kind = 'memory'
              and c.owner_id = m.id and c.ordinal = 0
            offset 0)
      ${ofKind} ${bound}
    order by m.created_at desc, m.id desc
    limit ${READ_LIMIT}`;
  // With firstEnabledAt: those made or checked since then, or one the first pass sent in a draft,
  // once its hold is over (first-pass.ts): it has no row, so that draft waited or was lost, and the
  // tick takes it whatever its age. Three picks, so each walk stops where its rows end. They part
  // the rows the one condition `SINCE_FIRST_ON or regroup_at <= now()` takes: created_at is never
  // null, and `is not true` keeps a held memory that was never checked.
  const since = where.firstEnabledAt && sinceFirstOn({ firstEnabledAt: where.firstEnabledAt });
  const picked = since
    ? sql`
      select * from (${pick(sql`and ${since.made}`)}) made
      union all
      select * from (${pick(sql`and not (${since.made}) and ${since.checked}`)}) checked
      union all
      select * from (${pick(sql`and not (${since.made}) and (${since.checked}) is not true
                                and m.regroup_at <= now()`)}) held
      order by created_at desc, id desc
      limit ${READ_LIMIT}`
    : pick(sql``);
  // The planner prices the two probes for every row the walks might meet, which puts the
  // statement past jit_optimize_above_cost: at a million memories it compiled for 0.8 seconds to
  // run one that takes 0.3 (no-jit.ts).
  await withoutJit(tx);
  // Each picked memory's vector, by its id. A memory has at most one chunk of ordinal 0
  // (chunks_owner_unique) and that chunk one vector per model (chunk_embeddings_unique), so each
  // picked id gets exactly one row. Lateral and `offset 0` for the same reason as in the pick: as
  // a plain join, a misjudged count ran the whole pick again for every vector of the workspace.
  const rows = await tx.execute<Row>(sql`
    select m.id, m.folder_node_id, m.owner_principal_id, m.kind,
           array(select ev.source_item_id from memory_evidence ev
                 where ev.workspace_id = m.workspace_id and ev.memory_id = m.id
                 order by ev.source_item_id) as source_item_ids,
           v.embedding
    from (${picked}) m
    cross join lateral (
      select e.embedding::text as embedding
      from chunks c
      join chunk_embeddings e on e.workspace_id = c.workspace_id and e.chunk_id = c.id
                             and e.model_id = ${model} and e.embedding is not null
      where c.workspace_id = m.workspace_id and c.owner_kind = 'memory'
        and c.owner_id = m.id and c.ordinal = 0
      offset 0
    ) v
    order by m.id`);
  return rows.map((row) => ({
    id: row.id,
    folderNodeId: row.folder_node_id,
    ownerPrincipalId: row.owner_principal_id,
    sourceItemIds: row.source_item_ids,
    kind: row.kind,
    embedding: JSON.parse(row.embedding) as number[],
  }));
}

/** A vector with its length, worked out once per memory. */
type Vec = { values: number[]; norm: number };

function vec(values: number[]): Vec {
  let sum = 0;
  for (const value of values) sum += value * value;
  return { values, norm: Math.sqrt(sum) };
}

function similarity(a: Vec, b: Vec): number {
  if (a.values.length !== b.values.length || a.norm === 0 || b.norm === 0) return 0;
  let dot = 0;
  for (let i = 0; i < a.values.length; i++)
    dot += (a.values[i] as number) * (b.values[i] as number);
  return dot / (a.norm * b.norm);
}

/**
 * Cosine similarity: 1 for the same direction, 0 for unrelated, -1 for opposite. 0 when either
 * vector is all zeros or the lengths differ, so a bad vector never joins a group and never throws.
 */
export function cosine(a: number[], b: number[]): number {
  return similarity(vec(a), vec(b));
}

/**
 * A memory's place: its folder, else its private owner; null when it has neither. A folder under
 * me/ is a place of its own like any folder; whether a place is shared is the caller's check.
 */
function placeOf(memory: PlacedMemory): string | null {
  if (memory.folderNodeId !== null) return `folder:${memory.folderNodeId}`;
  if (memory.ownerPrincipalId !== null) return `owner:${memory.ownerPrincipalId}`;
  return null;
}

type Group = { seed: Vec; members: PlacedMemory[] };

/**
 * Groups memories that sit close together, never across places. One pass in input order: a memory
 * joins the group of its place whose first member it is most similar to, at or above `floor` (the
 * group that started first on a tie), else it starts a group. Only first members are compared, so
 * groups never chain. Deterministic for a given order; untargetedMemories returns id order. Groups
 * come largest first, equal sizes in the order they started; members keep input order. A memory
 * with neither a folder nor an owner is left out.
 */
export function clusterMemories(memories: PlacedMemory[], floor: number): PlacedMemory[][] {
  const groups: Group[] = [];
  const byPlace = new Map<string, Group[]>();
  for (const memory of memories) {
    const place = placeOf(memory);
    if (place === null) continue;
    const own = byPlace.get(place) ?? [];
    byPlace.set(place, own);
    const v = vec(memory.embedding);
    let home: Group | undefined;
    let best = Number.NEGATIVE_INFINITY;
    for (const group of own) {
      const score = similarity(v, group.seed);
      if (score >= floor && score > best) {
        home = group;
        best = score;
      }
    }
    if (home) {
      home.members.push(memory);
    } else {
      const group = { seed: v, members: [memory] };
      own.push(group);
      groups.push(group);
    }
  }
  // Array.prototype.sort is stable: equal sizes keep the order in which they started.
  return groups.map((group) => group.members).sort((a, b) => b.length - a.length);
}
