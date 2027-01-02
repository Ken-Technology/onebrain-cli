import type { Caller, Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { isUuid, visibleTo } from '../memories/shape.ts';
import { confidenceOf } from '../salience/confidence.ts';
import { loadFactors } from '../salience/factors.ts';
import type { ConfidenceFactors, ItemRef, Why } from '../types.ts';

/** At most this many sources and this many links in one why block. */
export const WHY_LIMIT = 20;

const iso = (value: string | Date) => new Date(value).toISOString();

/**
 * The key's path prefix admits the path, as requirePath decides, in SQL so it filters before WHY_LIMIT. A
 * private memory's null path is outside every prefix.
 */
export function whyOnPath(caller: Caller, path: SQL): SQL {
  const prefix = caller.pathPrefix;
  if (prefix === null || prefix === '') return sql`true`;
  return sql`(${path} = ${prefix} or starts_with(${path}, ${`${prefix}/`}))`;
}

/**
 * The confidence block and the use block of a why, for one item the caller may read, or
 * undefined when loadFactors does not see it. Shared by memoryWhy and fileWhy.
 */
export async function whyCore(
  tx: Tx,
  item: ItemRef,
): Promise<Omit<Why, 'sources' | 'links'> | undefined> {
  const factors: ConfidenceFactors | undefined = (await loadFactors(tx, [item])).get(
    `${item.kind}:${item.id}`,
  );
  if (!factors) return undefined;
  const [counts] = await tx.execute<{ shown: number; reads: number; cited: number }>(sql`
    select shown, reads, cited from item_usage
     where workspace_id = (select app_workspace_id())
       and item_kind = ${item.kind} and item_id = ${item.id}`);
  return whyBlock(factors, counts ?? { shown: 0, reads: 0, cited: 0 });
}

/** The confidence block and the use block of a why, from an item's factors and its use counts. */
export function whyBlock(
  factors: ConfidenceFactors,
  { shown, reads, cited }: { shown: number; reads: number; cited: number },
): Omit<Why, 'sources' | 'links'> {
  const { value, parts } = confidenceOf(factors, new Date());
  return {
    tier: factors.tier,
    corroboration: factors.corroboration,
    confidence: value,
    parts,
    use: {
      shown,
      reads,
      cited,
      reach: factors.reach,
      lastUsedAt: factors.lastUsedAt ? factors.lastUsedAt.toISOString() : null,
    },
  };
}

/**
 * The memory's own source and its evidence sources, one per source id, oldest first. While the
 * workspace has an active access rule, only those the caller may read, as memoryEvidence answers.
 */
async function sources(tx: Tx, memoryId: string): Promise<Why['sources']> {
  const rows = await tx.execute<{ source_id: string; kind: string | null; at: string | Date }>(sql`
    select x.source_id, s.kind, min(coalesce(s.occurred_at, s.created_at, x.made_at)) as at
      from (select m.source_item_id as source_id, m.created_at as made_at
              from memories m
             where m.workspace_id = (select app_workspace_id()) and m.id = ${memoryId}
               and m.source_item_id is not null
            union all
            select e.source_item_id, e.created_at
              from memory_evidence e
             where e.workspace_id = (select app_workspace_id()) and e.memory_id = ${memoryId}) x
      left join source_items s
        on s.workspace_id = (select app_workspace_id()) and s.id = x.source_id
     where s.id is not null or not (select access_rules_active())
     group by x.source_id, s.kind
     order by at, x.source_id
     limit ${WHY_LIMIT}::int`);
  return rows.map((row) => ({
    sourceId: row.source_id,
    kind: row.kind ?? 'unknown',
    at: iso(row.at),
    quote: null,
  }));
}

type MemoryLink = {
  id: string;
  type: 'duplicate' | 'contradicts' | 'supersedes' | 'superseded_by';
};

/**
 * Each only when the caller may read the other end: duplicates and contradictions either way, what it
 * supersedes and is superseded by, and the files an accepted, not reverted change cited it in.
 */
async function links(tx: Tx, caller: Caller, memoryId: string): Promise<Why['links']> {
  const memories = await tx.execute<MemoryLink>(sql`
    select m.id, x.type
      from (select case when l.memory_id = ${memoryId} then l.other_id else l.memory_id end as id,
                   l.type, l.created_at as at
              from memory_links l
             where l.workspace_id = (select app_workspace_id())
               and (l.memory_id = ${memoryId} or l.other_id = ${memoryId})
            union all
            select s.supersedes_id, 'supersedes', s.created_at
              from memories s
             where s.workspace_id = (select app_workspace_id()) and s.id = ${memoryId}
               and s.supersedes_id is not null
            union all
            select s.id, 'superseded_by', s.created_at
              from memories s
             where s.workspace_id = (select app_workspace_id()) and s.supersedes_id = ${memoryId}) x
      join memories m on m.workspace_id = (select app_workspace_id()) and m.id = x.id
      left join nodes n on n.workspace_id = m.workspace_id and n.id = m.folder_node_id
     where ${visibleTo(caller)} and ${whyOnPath(caller, sql`n.path`)}
     order by x.at, m.id
     limit ${WHY_LIMIT}::int`);
  const files = await tx.execute<{ id: string; path: string }>(sql`
    select distinct n.id, n.path
      from memory_targets t
      join improvements i on i.workspace_id = t.workspace_id and i.id = t.improvement_id
      join nodes n on n.workspace_id = t.workspace_id and n.id = t.node_id
     where t.workspace_id = (select app_workspace_id()) and t.memory_id = ${memoryId}
       and t.state = 'cited' and i.status = 'accepted' and i.reverted_at is null
       and n.deleted_at is null
       and (n.visibility = 'workspace' or n.owner_principal_id = ${caller.actsAs})
       and ${whyOnPath(caller, sql`n.path`)}
     order by n.path
     limit ${WHY_LIMIT}::int`);
  return [
    ...memories.map((row) => ({ id: row.id, type: row.type })),
    ...files.map((row) => ({ id: row.id, type: 'cited_by' as const, path: row.path })),
  ].slice(0, WHY_LIMIT);
}

/**
 * The why block of a memory (D35). Runs in getMemory's transaction, after the prefix check; no audit event.
 * Undefined for a memory the caller cannot read. Quotes stay in `evidence`: with no ctx they cannot be read
 * here.
 */
export async function memoryWhy(
  tx: Tx,
  caller: Caller,
  memoryId: string,
): Promise<Why | undefined> {
  if (!isUuid(memoryId)) return undefined;
  const core = await whyCore(tx, { kind: 'memory', id: memoryId });
  if (!core) return undefined;
  return {
    ...core,
    sources: await sources(tx, memoryId),
    links: await links(tx, caller, memoryId),
  };
}
