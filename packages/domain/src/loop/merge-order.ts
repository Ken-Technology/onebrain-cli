import type { Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { ladderWinner } from '../salience/ladder.ts';
import { tierOf } from '../salience/tier.ts';
import type { LadderSide, SourceTier } from '../types.ts';

/** Which statement of a `corrects` pair stays live: the candidate (`new`) or the memory it was compared with. */
export type Kept = 'new' | 'existing';

/**
 * What the ladder made of a `corrects` pair: which stays live, and whether tier and time could not
 * separate them (`contradicts`). Then the candidate stays, the memory is retired, and merge links the
 * two `contradicts`, which caps the live one's confidence at 0.5 and lists the pair in the digest.
 */
export type Settled = { kept: Kept; contradicts: boolean };

const EXISTING: Settled = { kept: 'existing', contradicts: false };

/**
 * Which statement of a `corrects` pair stays live (the model only says they conflict): the stronger
 * source (lower tier), on the same tier the later one, whichever arrived first. Equal both keep the
 * candidate, marked contradicted. A time that is no date keeps the existing memory whatever the tiers:
 * a row went missing under the merge, and an unknown time must never retire anything.
 */
export function whichStays(candidate: LadderSide, existing: LadderSide): Settled {
  if (Number.isNaN(candidate.at.getTime()) || Number.isNaN(existing.at.getTime())) return EXISTING;
  const winner = ladderWinner(candidate, existing);
  if (winner === 'newer_low') return { kept: 'new', contradicts: true };
  return winner === 'a' ? { kept: 'new', contradicts: false } : EXISTING;
}

/**
 * When the statements of source `s` were made: when the session took place (`occurred_at`), never
 * later than its capture, so a fast clock cannot make a statement outlive everything. least() skips a
 * null.
 */
const STATED = sql`least(s.occurred_at, s.created_at)`;

/** Epoch milliseconds as a plain number, so no date string is parsed in JavaScript. */
const ms = (at: SQL) => sql`(extract(epoch from ${at}) * 1000)::float8`;

/** A time from the query below; a missing one is not a date, which keeps the existing memory. */
const toDate = (value: number | string | null | undefined) =>
  new Date(value === null || value === undefined ? Number.NaN : Number(value));

/**
 * A memory a person or agent saved, not one the loop extracted: it has no evidence row for its own
 * source (saveLoopMemory always adds one, remember never does). Not a null kind: a saved memory can
 * carry a kind. A null source_item_id (source deleted) reads as extracted, else every such memory
 * would read as saved. memory_evidence_memory_source_idx answers it.
 */
const SAVED = sql`m.source_item_id is not null and not exists (
    select 1 from memory_evidence own
     where own.workspace_id = m.workspace_id and own.memory_id = m.id
       and own.source_item_id = m.source_item_id)`;

/**
 * What whichStays compares, in one plain read (no lock) in the caller's withLoop transaction: the
 * candidate's source time (STATED); the memory's newest STATED among its evidence, and for a SAVED
 * one also its created_at, so an older session's quote never makes it older; with neither, its
 * created_at. Never created_at alone for an extracted memory: that is when the loop read the session.
 * The memory's tier is its source_tier, 4 when none.
 */
export async function statementTimes(
  tx: Tx,
  workspaceId: string,
  sourceItemId: string,
  memoryId: string,
): Promise<{ candidateAt: Date; existingAt: Date; existingTier: SourceTier }> {
  const existing = sql`coalesce(greatest(
      (select max(${STATED}) from memory_evidence ev
         join source_items s on s.workspace_id = ev.workspace_id and s.id = ev.source_item_id
        where ev.workspace_id = m.workspace_id and ev.memory_id = m.id),
      case when ${SAVED} then m.created_at end),
    m.created_at)`;
  const [row] = await tx.execute<{
    candidate_ms: number | string | null;
    existing_ms: number | string | null;
    existing_tier: number | null;
  }>(sql`
    select
      (select ${ms(STATED)} from source_items s
        where s.workspace_id = ${workspaceId} and s.id = ${sourceItemId}) as candidate_ms,
      (select ${ms(existing)} from memories m
        where m.workspace_id = ${workspaceId} and m.id = ${memoryId}) as existing_ms,
      (select m.source_tier from memories m
        where m.workspace_id = ${workspaceId} and m.id = ${memoryId}) as existing_tier`);
  return {
    candidateAt: toDate(row?.candidate_ms),
    existingAt: toDate(row?.existing_ms),
    existingTier: tierOf({ sourceTier: row?.existing_tier ?? null }),
  };
}
