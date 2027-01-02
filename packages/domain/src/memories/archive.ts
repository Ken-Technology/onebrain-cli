import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive } from '../crypto/index.ts';
import type { Ctx, Memory } from '../types.ts';
import {
  batchIds,
  conflictOnDeadlock,
  fromFolder,
  insidePrefix,
  stillIn,
  uuidArray,
} from './move.ts';
import { isUuid, visibleTo } from './shape.ts';

export type ArchiveSkipReason = 'not_found' | 'forbidden' | 'not_live' | 'refused' | 'elsewhere';
export type ArchiveResult = {
  archived: number;
  /** The ids left as they were, in the order given, each with why. */
  skipped: { id: string; reason: ArchiveSkipReason }[];
};

/**
 * POST memories/archive: archives up to MOVE_MAX live memories in one transaction, the way the
 * dream pass's archive step does (dream/steps/archive.ts): status archived, archived_at now, and
 * the status it had kept in prior_status, so POST memories/{id}/restore puts it back. Nothing is
 * deleted: an archived memory keeps its chunks and vectors, stays out of search and recall unless
 * asked for, and gives its dedupe key up. Needs the remember scope, like forget and restore. Each
 * memory is taken or skipped on its own:
 *
 * - `not_found`: no memory the caller can read has the id, or the key's path prefix does not
 *   cover it;
 * - `forbidden`: the caller may not write the folder it is in (a memory with no folder is the
 *   caller's own);
 * - `not_live`: it is not unreviewed or accepted with no end: already archived, retired or
 *   rejected;
 * - `refused`: an applied change cites it (memory_targets state cited), as the dream pass's
 *   archive never takes one (dream/steps/archive.ts): an archived memory no longer counts as live,
 *   so the loop would send a paid fix job to rework each file built on it (fixDerived). No caller
 *   and no second try changes that.
 * - `elsewhere`: the call names `from` and the memory is not live and directly in that folder (a
 *   person moved or archived it since the caller planned the archive, or it has no folder). It
 *   comes after not_found and forbidden, before not_live: with `from`, an archived memory answers
 *   elsewhere. A `from` that is missing or that the caller cannot read holds nothing.
 *
 * The rows are locked in id order, as the dream pass's merge locks its two, and read after the
 * lock, so a memory another call moved while this one waited is read where it is now (a locked
 * read joined to its old folder would drop it). A deadlock answers 409 conflict with nothing
 * written (conflictOnDeadlock). One memory.archive
 * event for the call, last, with the counts and the folder ids; the dream pass records one a
 * memory.
 */
export async function archiveMemories(
  ctx: Ctx,
  caller: Caller,
  input: { ids: string[]; from?: string },
): Promise<ArchiveResult> {
  requireScope(caller, 'remember');
  const asked = batchIds(input.ids);
  const workspaceId = caller.workspaceId;
  const reasons = new Map<string, ArchiveSkipReason>();
  const real = asked.filter((id) => {
    if (!isUuid(id)) reasons.set(id, 'not_found');
    return isUuid(id);
  });

  const archived = await conflictOnDeadlock(() =>
    withPrincipal(ctx.db, caller, async (tx) => {
      await assertKeyActive(tx, workspaceId); // nothing here is decrypted
      const planned = input.from !== undefined;
      const fromId = planned ? await fromFolder(tx, caller, input.from) : null;
      if (real.length > 0) {
        await tx.execute(sql`
          select m.id from memories m
           where m.workspace_id = ${workspaceId} and m.id = any (${uuidArray(real)})
           order by m.id
             for update of m`);
      }
      const rows =
        real.length === 0
          ? []
          : await tx.execute<{
              id: string;
              folder_node_id: string | null;
              status: Memory['status'];
              open: boolean;
              path: string | null;
              writable: boolean;
              cited: boolean;
            }>(sql`
            select m.id, m.folder_node_id, m.status, m.valid_to is null as open, n.path,
                   (m.folder_node_id is null or can_write(m.folder_node_id)) as writable,
                   exists (select 1 from memory_targets t
                            where t.workspace_id = m.workspace_id and t.memory_id = m.id
                              and t.state = 'cited') as cited
              from memories m left join nodes n on n.id = m.folder_node_id
             where m.workspace_id = ${workspaceId} and m.id = any (${uuidArray(real)})
               and ${visibleTo(caller)}
               and (m.folder_node_id is null or n.deleted_at is null)`);
      const byId = new Map([...rows].map((row) => [row.id, row]));
      const taken: { id: string; folder: string | null }[] = [];
      for (const id of real) {
        const row = byId.get(id);
        if (!row || !insidePrefix(caller, row.path)) reasons.set(id, 'not_found');
        else if (!row.writable) reasons.set(id, 'forbidden');
        else if (planned && !stillIn(fromId, row)) reasons.set(id, 'elsewhere');
        else if (!row.open || (row.status !== 'unreviewed' && row.status !== 'accepted')) {
          reasons.set(id, 'not_live');
        } else if (row.cited) reasons.set(id, 'refused');
        else taken.push({ id, folder: row.folder_node_id });
      }
      if (taken.length > 0) {
        // One statement, so the counts take one row a place (345-memory-counts.sql).
        await tx.execute(sql`
        update memories m
           set status = 'archived', archived_at = now(), prior_status = m.status
         where m.workspace_id = ${workspaceId}
           and m.id = any (${uuidArray(taken.map((memory) => memory.id))})`);
      }
      await recordAudit(tx, caller, {
        action: 'memory.archive',
        resourceKind: 'memory',
        detail: {
          archived: taken.length,
          skipped: reasons.size,
          // The folders they are in; `private` stands for memories that have none.
          folders: [...new Set(taken.map((memory) => memory.folder ?? 'private'))],
        },
      });
      return taken.length;
    }),
  );
  return {
    archived,
    skipped: asked.flatMap((id) => {
      const reason = reasons.get(id);
      return reason ? [{ id, reason }] : [];
    }),
  };
}
