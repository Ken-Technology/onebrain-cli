import { log } from '@onebrain/core';
import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { fuse } from '../search/fuse.ts';
import {
  chunkMeta,
  filters,
  fullText,
  nearest,
  reading,
  type SearchExtra,
} from '../search/query.ts';
import type { Ctx, Expert, Ranked } from '../types.ts';

/** What each kind of evidence counts toward a principal's score on a topic. */
export const EXPERT_WEIGHTS = { files: 3, memories: 2, edits: 1, citations: 1 } as const;
/** The most files, skills and memories a topic is made of. */
export const EXPERT_ITEMS = 30;
export const EXPERTS_DEFAULT_LIMIT = 5;

/** An expert, with the best confidence of the items that credit them when the items carry one. */
export type RankedExpert = Expert & { confidence?: number };
type Embedded = { embedding: number[]; modelId: string } | null;

const uuidArray = (ids: string[]) => `{${ids.join(',')}}`;

/** The query's embedding, or null (no embedder, or it failed): then the topic is found by words. */
async function embedTopic(ctx: Ctx, query: string, workspaceId: string): Promise<Embedded> {
  try {
    return (await ctx.embed(query, 'query', workspaceId)) ?? null;
  } catch (error) {
    log.warn('Topic embedding failed', { error: error instanceof Error ? error.name : 'unknown' });
    return null;
  }
}

/**
 * The files, skills and memories the caller can read that match `query` best, found as search
 * finds them (full text, and meaning when there is a vector, fused), at most EXPERT_ITEMS, best
 * first, as search's ranking (rankResults) takes them. `extra` is filters' fifth argument: a
 * "who" search passes its parsed time range and memory kinds.
 */
export async function topicItems(
  tx: Tx,
  caller: Caller,
  query: string,
  embedded: Embedded,
  extra: SearchExtra = {},
): Promise<Ranked[]> {
  const where = filters(['file', 'skill', 'memory'], null, caller.pathPrefix, {}, extra);
  const known = await reading(tx, where);
  const words = await fullText(tx, query, where, undefined, known);
  const meaning = embedded
    ? await nearest(tx, embedded.embedding, embedded.modelId, where, known)
    : [];
  const scores = fuse(embedded ? [words, meaning] : [words]);
  const best = new Map<string, Ranked>();
  for (const chunk of await chunkMeta(tx, [...scores.keys()], where)) {
    const memory = chunk.owner_kind === 'memory';
    const id = memory ? chunk.owner_id : (chunk.node_id as string);
    const score = scores.get(chunk.id) ?? 0;
    const seen = best.get(id);
    if (!seen || score > seen.score) {
      best.set(id, {
        id,
        kind: memory ? 'memory' : chunk.in_skill ? 'skill' : 'file',
        score,
        accepted: !memory || chunk.memory_status === 'accepted',
      });
    }
  }
  return [...best.values()]
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, EXPERT_ITEMS);
}

/**
 * Who wrote, edited, saved and was cited on the topic's items, under the caller's row-level
 * security: one Expert per principal with a score above 0, best first, at most `limit`. The loop
 * agent, and anyone the loop saved a memory for, get nothing from the loop's memories. When the
 * items carry a confidence (rankResults), each expert gets the highest among those crediting them.
 */
export async function rankExperts(
  tx: Tx,
  caller: Caller,
  items: Pick<Ranked, 'id' | 'kind' | 'confidence'>[],
  limit: number,
): Promise<RankedExpert[]> {
  if (items.length === 0) return [];
  const nodeIds = items.filter((item) => item.kind !== 'memory').map((item) => item.id);
  const memoryIds = items.filter((item) => item.kind === 'memory').map((item) => item.id);
  const confidence = new Map<string, number>();
  for (const item of items) {
    if (item.confidence !== undefined) confidence.set(item.id, item.confidence);
  }
  const ws = caller.workspaceId;
  const rows = await tx.execute<{
    principal_id: string;
    name: string;
    kind: 'user' | 'agent';
    files: number;
    edits: number;
    memories: number;
    citations: number;
    item_ids: string[];
  }>(sql`
    with loop_agent as (select loop_agent_id() as id),
    versions as (
      select distinct fv.id, fv.node_id, fv.change_kind, who.id as principal_id
        from file_versions fv
        cross join lateral (values (fv.author_principal_id), (fv.on_behalf_of)) as who(id)
       where fv.workspace_id = ${ws} and fv.node_id = any(${uuidArray(nodeIds)}::uuid[])
         and fv.change_kind <> 'restore' and who.id is not null
    ),
    saved as (
      select distinct m.id, who.id as principal_id, coalesce(u.cited, 0) as cited
        from memories m
        left join item_usage u
          on u.workspace_id = m.workspace_id and u.item_kind = 'memory' and u.item_id = m.id
        cross join lateral (values (m.author_principal_id), (m.on_behalf_of)) as who(id)
       where m.workspace_id = ${ws} and m.id = any(${uuidArray(memoryIds)}::uuid[])
         and who.id is not null
         and m.author_principal_id is distinct from (select id from loop_agent)
         -- on_behalf_of counts for the person whose own agent saved the memory (memories/store.ts).
         -- The loop's agent is the workspace's, and names the owner of a private place there
         -- (loop/save.ts): that never counts, even when loop_agent_id() is null (agent deleted).
         and (who.id = m.author_principal_id
              or exists (select 1 from principals a
                          where a.id = m.author_principal_id and a.kind = 'agent'
                            and a.owner_principal_id = m.on_behalf_of))
    ),
    counted as (
      select principal_id, count(distinct node_id)::int as files,
             (count(distinct id) filter (where change_kind = 'edit'))::int as edits,
             0 as memories, 0 as citations
        from versions group by principal_id
      union all
      select principal_id, 0, 0, count(distinct id)::int, sum(cited)::int
        from saved group by principal_id
    ),
    credits as (
      select principal_id, node_id as item_id from versions
      union
      select principal_id, id from saved
    )
    select c.principal_id, p.display_name as name, p.kind,
           sum(c.files)::int as files, sum(c.edits)::int as edits,
           sum(c.memories)::int as memories, sum(c.citations)::int as citations,
           (select jsonb_agg(cr.item_id) from credits cr
             where cr.principal_id = c.principal_id) as item_ids
      from counted c
      join principals p on p.id = c.principal_id and p.deleted_at is null
     where c.principal_id is distinct from (select id from loop_agent)
     group by c.principal_id, p.display_name, p.kind`);
  const w = EXPERT_WEIGHTS;
  return rows
    .map((row) => {
      const counts = {
        files: Number(row.files),
        memories: Number(row.memories),
        citations: Number(row.citations),
        edits: Number(row.edits),
      };
      const score =
        w.files * counts.files +
        w.memories * counts.memories +
        w.edits * counts.edits +
        w.citations * counts.citations;
      const known = row.item_ids.flatMap((id) => confidence.get(id) ?? []);
      return {
        principalId: row.principal_id,
        name: row.name,
        kind: row.kind,
        score,
        ...counts,
        ...(known.length > 0 ? { confidence: Math.max(...known) } : {}),
      };
    })
    .filter((expert) => expert.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.name.localeCompare(b.name) ||
        (a.principalId < b.principalId ? -1 : a.principalId > b.principalId ? 1 : 0),
    )
    .slice(0, limit);
}

/** An expert's counts as words, for a person result's snippet: "1 file, 2 memories, 3 citations". */
export function expertWords(
  expert: Pick<Expert, 'files' | 'memories' | 'edits' | 'citations'>,
): string {
  const parts: [number, string, string][] = [
    [expert.files, 'file', 'files'],
    [expert.memories, 'memory', 'memories'],
    [expert.edits, 'edit', 'edits'],
    [expert.citations, 'citation', 'citations'],
  ];
  return parts
    .filter(([n]) => n > 0)
    .map(([n, one, many]) => `${n} ${n === 1 ? one : many}`)
    .join(', ');
}

/**
 * GET experts?q=: who knows about a topic (D27), computed when asked over what the caller can read
 * (planner-notes 7): the topic's files, skills and memories, then per principal the files they
 * wrote, their edits, the memories they saved or that were saved for them, and the citations of
 * those memories. Best first, at most `limit` (default 5, 1 to 20).
 */
export async function findExperts(
  ctx: Ctx,
  caller: Caller,
  input: { q: string; limit?: number },
): Promise<Expert[]> {
  requireScope(caller, 'read');
  const q = typeof input.q === 'string' ? input.q.trim() : '';
  if (q === '' || q.length > 200) {
    throw new DomainError('invalid_request', 'q is a topic of 1 to 200 characters');
  }
  const limit = input.limit ?? EXPERTS_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
    throw new DomainError('invalid_request', 'limit is a whole number from 1 to 20');
  }
  const embedded = await embedTopic(ctx, q, caller.workspaceId);
  return withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId);
    const experts = await rankExperts(tx, caller, await topicItems(tx, caller, q, embedded), limit);
    await recordAudit(tx, caller, {
      action: 'experts.search',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: { results: experts.length },
    });
    return experts;
  });
}
