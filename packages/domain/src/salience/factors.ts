import { PREPARED, type Tx, together } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { DEFAULT_THRESHOLDS } from '../loop/thresholds.ts';
import type { ConfidenceFactors, ItemRef, MemoryKind, VerifyState } from '../types.ts';
import { tierOf } from './tier.ts';

type Stamp = string | Date;
type UseRow = {
  uses: number;
  last_used_at: Stamp | null;
  reach: number;
  wrong: number;
};
/** What EVIDENCE reads. */
type EvidenceRow = { sources: number; citing: number; person_turn: boolean };
type MemoryRow = UseRow & {
  id: string;
  source_item_id: string | null;
  source_tier: number | null;
  verify_state: VerifyState | null;
  verifier_confidence: number | null;
  created_at: Stamp;
  contradicted: boolean;
  status: string;
  kind: MemoryKind | null;
};
type NodeRow = UseRow & { kind: 'file' | 'skill'; id: string; created_at: Stamp; overdue: boolean };

const uuidArray = (ids: string[]) => `{${ids.join(',')}}`;
/** A use is a read, a citation or a "useful". A `shown` is not. */
const USES = sql`coalesce(u.reads + u.cited + u.useful, 0)::int as uses`;
/**
 * A wrong signal is a reader who marked it wrong, counted once (an agent as the person it acts for,
 * as dueReverts counts it). file_why (251-file-read.sql) counts the same.
 */
const WRONG = sql`(select count(distinct coalesce(p.owner_principal_id, w))
     from unnest(u.wrong_principals) w left join principals p on p.id = w)::int as wrong`;

/** What a search needs of a memory beside its factors, by its id. */
export type Told = Map<
  string,
  { status: string; kind: MemoryKind | null; sourceItemId: string | null }
>;

/** What the evidence of a memory m says of it, and the files that cite it: most of what is read. */
const EVIDENCE = sql`
  (select count(*)::int from (
     select m.source_item_id as source_id where m.source_item_id is not null
     union
     select e.source_item_id from memory_evidence e
      where e.workspace_id = m.workspace_id and e.memory_id = m.id) s) as sources,
  (select count(distinct t.node_id)::int
     from memory_targets t
     join improvements i on i.workspace_id = t.workspace_id and i.id = t.improvement_id
    where t.workspace_id = m.workspace_id and t.memory_id = m.id and t.state = 'cited'
      and i.status = 'accepted' and i.reverted_at is null) as citing,
  exists (select 1 from memory_evidence e
           where e.workspace_id = m.workspace_id and e.memory_id = m.id
             and e.person_turn) as person_turn`;
/** Factors without evidence, with what EVIDENCE read of the memory added. */
const withEvidence = (factors: ConfidenceFactors, row: EvidenceRow): ConfidenceFactors => ({
  ...factors,
  corroboration: Math.max(row.sources, 1),
  reach: factors.reach + row.citing,
  personTurn: row.person_turn,
});

/** A memory's factors as its row and its usage say them, without its evidence (withEvidence). */
const memoryFactors = (
  row: Omit<MemoryRow, 'id' | 'source_item_id' | 'status' | 'kind'>,
): ConfidenceFactors => ({
  kind: 'memory',
  tier: tierOf({ sourceTier: row.source_tier }),
  corroboration: 1,
  verifyState: row.verify_state,
  verifierConfidence: row.verifier_confidence,
  uses: row.uses,
  lastUsedAt: row.last_used_at ? new Date(row.last_used_at) : null,
  createdAt: new Date(row.created_at),
  reach: row.reach,
  wrong: row.wrong,
  overdue: false,
  contradicted: row.contradicted,
  personTurn: false,
});

/**
 * What loadFactors answers for a memory its own transaction has just inserted, with no statement:
 * nothing has read, cited, used or marked it yet and its one source is its own. Only for such one.
 */
export const newMemoryFactors = (memory: {
  sourceTier: number | null;
  verifyState: VerifyState | null;
  createdAt: Stamp;
}): ConfidenceFactors =>
  withEvidence(
    memoryFactors({
      source_tier: memory.sourceTier,
      verify_state: memory.verifyState,
      verifier_confidence: null,
      created_at: memory.createdAt,
      contradicted: false,
      uses: 0,
      last_used_at: null,
      reach: 0,
      wrong: 0,
    }),
    { sources: 1, citing: 0, person_turn: false },
  );

/**
 * Whether node n (with node_meta nm, left joined) is a file overdue for review at `at` (D25): its
 * review date passed, or it was last reviewed, else created, reverifyDays or more ago. file_why
 * (251-file-read.sql) states the same rule. Never null.
 */
export const overdueFile = (reverifyDays: number, at: SQL = sql`now()`): SQL =>
  sql`(n.kind = 'file'
       and (coalesce(nm.review_by < (${at} at time zone 'utc')::date, false)
            or coalesce(nm.reviewed_at, n.created_at)
               <= ${at} - make_interval(days => ${reverifyDays}::int)))`;

/**
 * What confidenceOf needs about each item, keyed `<kind>:<id>` (D22), in the given transaction, so
 * row-level security decides: an item the caller cannot read has no entry, and the API role counts
 * only citing files the caller reads. Two statements at most.
 * - corroboration: the memory's distinct sources, its own and its evidence's.
 * - reach: item_usage.reach plus the files an applied change cited it in.
 * - wrong: WRONG.
 * - overdue: overdueFile, by reverifyDays, which a caller with the env passes.
 * - contradicted: a `contradicts` link whose other memory is still there and at least as strong: once
 *   this one becomes the stronger, the ladder settles the pair and the cap lifts.
 * - personTurn: an evidence row is a line the person typed (F8).
 * `told` gets each memory's status, kind and source, so ranking does not read them again.
 * `evidence` false is for ranking alone: evidence and citations are left unread and each memory gets
 * the least they can say (one source). No other caller may take those for a memory's factors.
 */
export async function loadFactors(
  tx: Tx,
  items: ItemRef[],
  reverifyDays: number = DEFAULT_THRESHOLDS.reverifyDays,
  told?: Told,
  evidence = true,
): Promise<Map<string, ConfidenceFactors>> {
  const found = new Map<string, ConfidenceFactors>();
  const memoryIds = [...new Set(items.filter((i) => i.kind === 'memory').map((i) => i.id))];
  const nodes = items.filter((item) => item.kind !== 'memory');

  const ofMemories = async () => {
    const rows = await tx.execute<MemoryRow & EvidenceRow>(sql`
      select m.id, m.status, m.kind, m.source_tier, m.verify_state, m.verifier_confidence, m.created_at,
             m.source_item_id, ${evidence ? sql`${EVIDENCE},` : sql``}
             exists (select 1 from memory_links l
                       join memories o on o.workspace_id = l.workspace_id
                        and o.id = case when l.memory_id = m.id then l.other_id else l.memory_id end
                      where l.workspace_id = m.workspace_id and l.type = 'contradicts'
                        and (l.memory_id = m.id or l.other_id = m.id)
                        and o.status in ('unreviewed', 'accepted', 'retired')
                        and coalesce(o.source_tier, 4) <= coalesce(m.source_tier, 4)) as contradicted,
             ${USES}, u.last_used_at, coalesce(u.reach, 0)::int as reach,
             ${WRONG}
        from memories m
        left join item_usage u
          on u.workspace_id = m.workspace_id and u.item_kind = 'memory' and u.item_id = m.id
       where m.workspace_id = (select app_workspace_id())
         and m.id = any(${uuidArray(memoryIds)}::uuid[]) ${PREPARED}`);
    for (const row of rows) {
      told?.set(row.id, {
        status: row.status,
        kind: row.kind,
        sourceItemId: row.source_item_id,
      });
      const factors = memoryFactors(row);
      found.set(`memory:${row.id}`, evidence ? withEvidence(factors, row) : factors);
    }
  };

  const ofNodes = async () => {
    const rows = await tx.execute<NodeRow>(sql`
      select r.kind, n.id, n.created_at, ${overdueFile(reverifyDays)} as overdue,
             ${USES}, u.last_used_at, coalesce(u.reach, 0)::int as reach,
             ${WRONG}
        from (select distinct * from unnest(
                ${`{${nodes.map((item) => item.kind).join(',')}}`}::text[],
                ${uuidArray(nodes.map((item) => item.id))}::uuid[]) as x(kind, id)) r
        join nodes n on n.id = r.id
        left join node_meta nm on nm.workspace_id = n.workspace_id and nm.node_id = n.id
        left join item_usage u
          on u.workspace_id = n.workspace_id and u.item_kind = r.kind and u.item_id = n.id
       where n.workspace_id = (select app_workspace_id()) and n.deleted_at is null`);
    for (const row of rows) {
      found.set(`${row.kind}:${row.id}`, {
        kind: row.kind,
        tier: 1,
        corroboration: 1,
        verifyState: null,
        verifierConfidence: null,
        uses: row.uses,
        lastUsedAt: row.last_used_at ? new Date(row.last_used_at) : null,
        createdAt: new Date(row.created_at),
        reach: row.reach,
        wrong: row.wrong,
        overdue: row.overdue,
        contradicted: false,
      });
    }
  };
  await together([memoryIds.length > 0 && ofMemories(), nodes.length > 0 && ofNodes()]);
  return found;
}

/**
 * The factors of these memories with evidence and citations, from those loadFactors gave with
 * `evidence` false and the source it `told`. One statement, none for no memories.
 */
export async function loadEvidence(
  tx: Tx,
  memories: { id: string; sourceItemId: string | null; factors: ConfidenceFactors }[],
): Promise<Map<string, ConfidenceFactors>> {
  if (memories.length === 0) return new Map();
  const rows = await tx.execute<EvidenceRow & { id: string }>(sql`
    select m.id, ${EVIDENCE}
      from (select x.id, x.source_item_id, (select app_workspace_id()) as workspace_id
              from unnest(${uuidArray(memories.map((one) => one.id))}::uuid[],
                          ${uuidArray(memories.map((one) => one.sourceItemId ?? 'null'))}::uuid[])
                     as x(id, source_item_id)) m`);
  const read = new Map(rows.map((row) => [row.id, row]));
  return new Map(
    memories.flatMap(({ id, factors }) => {
      const row = read.get(id);
      return row ? [[`memory:${id}`, withEvidence(factors, row)] as const] : [];
    }),
  );
}
