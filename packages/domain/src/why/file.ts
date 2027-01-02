import type { Caller, Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { DEFAULT_THRESHOLDS } from '../loop/thresholds.ts';
import { isUuid } from '../memories/shape.ts';
import type { ConfidenceFactors, Why } from '../types.ts';
import { WHY_LIMIT, whyBlock } from './memory.ts';

type Stamp = string | Date;
type FactsRow = {
  in_skill: boolean;
  created_at: Stamp;
  overdue: boolean;
  uses: number;
  last_used_at: Stamp | null;
  reach: number;
  wrong: number;
  shown: number;
  reads: number;
  cited: number;
};

/**
 * The why block of a file (D35): tier 1, its confidence and parts, its use, and as sources the
 * memories its accepted, not reverted changes cited (kind 'memory'), those the caller may read
 * inside its key's path prefix, up to WHY_LIMIT: the prefix filters before the limit.
 * A file inside a skill is weighed as a skill, as search weighs it, and is overdue by the loop's
 * reverifyDays as search marks it (overdueFile). A file has no links. Runs in
 * getFile's transaction; records no audit event. Undefined for a node that is not a file the
 * caller may read.
 *
 * Two statements, each asking the access rule for this one file (packages/db/sql/251-file-read.sql)
 * and not the caller's whole readable set: file_why reads what loadFactors and whyCore
 * (why/memory.ts) read for a file or a skill, and file_cited_memories the sources. The factors
 * below are the ones loadFactors makes of a file or a skill (salience/factors.ts):
 * packages/domain/test/files/get-file-read.test.ts holds the two equal.
 */
export async function fileWhy(
  tx: Tx,
  caller: Caller,
  nodeId: string,
  reverifyDays: number = DEFAULT_THRESHOLDS.reverifyDays,
): Promise<Why | undefined> {
  if (!isUuid(nodeId)) return undefined;
  const [row] = await tx.execute<FactsRow>(
    sql`select * from file_why(${nodeId}::uuid, ${reverifyDays}::int)`,
  );
  if (!row) return undefined;
  const factors: ConfidenceFactors = {
    kind: row.in_skill ? 'skill' : 'file',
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
  };
  const cited = await tx.execute<{ id: string; at: Stamp }>(
    sql`select id, at from file_cited_memories(${nodeId}::uuid, ${caller.pathPrefix}::text,
                                               ${WHY_LIMIT}::int)`,
  );
  return {
    ...whyBlock(factors, row),
    sources: cited.map((source) => ({
      sourceId: source.id,
      kind: 'memory',
      at: new Date(source.at).toISOString(),
      quote: null,
    })),
    links: [],
  };
}
