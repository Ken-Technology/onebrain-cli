import type { Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { confidenceOf } from '../salience/confidence.ts';
import { loadFactors } from '../salience/factors.ts';

/**
 * Where each confidence band starts (checklist 12). A band runs to the next one's start; the last
 * runs to 1. 0.6 is the recall floor (RECALL_FLOOR_DEFAULT): these bands give it a measured meaning.
 */
export const CONFIDENCE_BANDS = [0, 0.3, 0.6, 0.75] as const;

/** One band: the judged memories whose confidence was from `from` (inclusive) to `to`, and how many were right. */
export type BandAccuracy = { from: number; to: number; sampled: number; right: number };

/**
 * Accuracy by confidence band (checklist 12): of the accuracy judge's labels on memories that
 * `where` picks (it reads quality_samples q and its folder's node n, left joined), how many were
 * right, by the memory's confidence when it was judged: the one the judge stored with its label
 * (quality_samples.confidence, task 198). A label written before that column has none, so it is
 * estimated: confidenceOf over the memory's factors now, as at its sampled_at (decay counts to
 * then), less the judge's own wrong vote: the judge marks wrong each memory it labels wrong (its
 * agent in item_usage.wrong_principals), and that vote, cast after the label, would lower the very
 * confidence the label is measured against. Row-level security decides what counts: a memory the
 * caller cannot read, or that is gone, has no factors and is left out. A change (improvement
 * sample) has no confidence and is never counted. Every band is listed, 0 of 0 where none fell.
 * Changes no weight. Reads numbers only.
 */
export async function accuracyByConfidence(tx: Tx, where: SQL): Promise<BandAccuracy[]> {
  const rows = await tx.execute<{
    id: string;
    sampled_at: string | Date;
    is_right: boolean;
    judge_voted: boolean;
    confidence: number | null;
  }>(sql`
    select q.item_id as id, q.sampled_at, q.label = 'right' as is_right, q.confidence,
           coalesce((select (select loop_agent_id()) = any (u.wrong_principals)
                       from item_usage u
                      where u.workspace_id = q.workspace_id and u.item_kind = 'memory'
                        and u.item_id = q.item_id), false) as judge_voted
      from quality_samples q
      left join nodes n on n.workspace_id = q.workspace_id and n.id = q.folder_node_id
     where ${where} and q.item_kind = 'memory'`);
  const factors = await loadFactors(
    tx,
    rows.map((row) => ({ kind: 'memory' as const, id: row.id })),
  );
  const bands: BandAccuracy[] = CONFIDENCE_BANDS.map((from, i) => ({
    from,
    to: CONFIDENCE_BANDS[i + 1] ?? 1,
    sampled: 0,
    right: 0,
  }));
  for (const row of rows) {
    const found = factors.get(`memory:${row.id}`);
    if (!found) continue;
    const judged = { ...found, wrong: Math.max(0, found.wrong - (row.judge_voted ? 1 : 0)) };
    const value = row.confidence ?? confidenceOf(judged, new Date(row.sampled_at)).value;
    const band = bands.filter((b) => value >= b.from).at(-1) as BandAccuracy;
    band.sampled += 1;
    if (row.is_right) band.right += 1;
  }
  return bands;
}
