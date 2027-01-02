import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { withFieldDecrypter } from '../../crypto/fields.ts';
import { detectInstructions } from '../../trust/detect.ts';
import type { LoopDeps } from '../../types.ts';
import type { LoopState } from '../guard.ts';
import { uuids } from '../uuids.ts';

/** How many memories one run reads: one transaction, each text decrypted, read and dropped. */
export const SCAN_BATCH = 500;

/**
 * S-tier task 202 (D7, D43), once per workspace: the memories saved before the instruction detector
 * were tiered by their kind only (packages/db/sql/223-stier-trust-tiers.sql), so one that carries
 * instructions aimed at an AI could still feed files and recall. This reads every memory of the
 * workspace once with the detector a new save runs (detectInstructions, local: no model call), in
 * id order, `batch` a run, from the id loop_settings.instruction_scan_after keeps, so a run that
 * stops resumes where the last one committed. Archived and retired ones too (task 210): the old
 * memories are the ones the dream pass archives, search with includeArchived shows them, and a
 * restore (D10) brings one back with the tier it has (restoreMemory runs the detector as well). A
 * flagged memory moves to tier 6 as a flagged save is stored at tier 6 (quarantine.ts): out of the
 * brief and recall, never drafted from, and the derived fix (fix-derived.ts) takes its claim out of
 * every file a loop change put it in. A clean one keeps its tier. A run that reads fewer than
 * `batch` sets instruction_scan_done_at, and from then on the step reads nothing in that
 * workspace. Memories saved since the detector are read too: it flags the same text the same way,
 * and one saved under an older list of its patterns is read with today's. The tick runs it where
 * the loop is on, the settle job where it is off (settleEverywhere, loop_tend_workspaces names a
 * workspace until its scan finished). Ids and numbers only, so no audit event. Answers how many
 * memories it moved to tier 6.
 */
export async function scanInstructions(
  deps: LoopDeps,
  state: Pick<LoopState, 'workspaceId'>,
  batch = SCAN_BATCH,
): Promise<number> {
  const ws = state.workspaceId;
  return withLoop(deps.db, ws, async (tx) => {
    // The row lock keeps two runs from reading the same batch.
    const [scan] = await tx.execute<{ after: string | null; done: boolean }>(sql`
      select instruction_scan_after as after, instruction_scan_done_at is not null as done
        from loop_settings where workspace_id = ${ws}
         for update`);
    if (!scan || scan.done) return 0;
    const rows = await tx.execute<{ id: string; text_enc: Buffer }>(sql`
      select m.id, m.text_enc from memories m
       where m.workspace_id = ${ws} ${scan.after ? sql`and m.id > ${scan.after}::uuid` : sql``}
       order by m.id
       limit ${batch}`);
    const flagged = await withFieldDecrypter(tx, deps, ws, (decrypt) =>
      rows
        .filter((row) => detectInstructions(decrypt('memories.text_enc', row.id, row.text_enc)))
        .map((row) => row.id),
    );
    const moved =
      flagged.length === 0
        ? []
        : await tx.execute<{ id: string }>(sql`
            update memories set source_tier = 6
             where workspace_id = ${ws} and id = any (${uuids(flagged)})
               and coalesce(source_tier, 4) <> 6
            returning id`);
    const last = rows.at(-1)?.id ?? scan.after;
    await tx.execute(sql`
      update loop_settings
         set instruction_scan_after = ${last},
             instruction_scan_done_at = ${rows.length < batch ? sql`now()` : sql`null`}
       where workspace_id = ${ws}`);
    return moved.length;
  });
}
