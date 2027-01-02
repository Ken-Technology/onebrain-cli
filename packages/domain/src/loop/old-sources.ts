import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { recordAudit } from '../audit/record.ts';
import type { LoopDeps } from '../types.ts';
import { sourceIsLive } from './extract.ts';
import { type LoopState, loopCaller } from './guard.ts';
import { cutNow } from './thresholds.ts';

/** At most this many sources a run, oldest first; a second run takes the next lot. */
export const OLD_SOURCES_PER_RUN = 5_000;

/**
 * POST loop/run with sourcesSince, on the worker (runLoopJob): queues an extraction (ordinal 0) for
 * each session and upload created at or after `since` that has none, whatever enabled_at says, at
 * most OLD_SOURCES_PER_RUN, oldest first. Private sessions are read too, as the tick reads them:
 * what they yield stays private to their owner, because merge saves a memory where its source is.
 * A source whose folder is deleted is not queued, as in the tick. An agent_save or import source
 * is a memory already and is never queued. Each row keeps today's cut, as the tick's rows do
 * (insertExtractions). Sends no job: the tick sends these rows like any other,
 * and every call is checked against the cap. Records loop.old_sources with the count, also when it
 * is 0, and answers it.
 */
export async function queueOldSources(
  deps: LoopDeps,
  state: LoopState,
  since: Date,
): Promise<number> {
  if (Number.isNaN(since.getTime())) throw new Error('queueOldSources: since is not a date');
  return withLoop(deps.db, state.workspaceId, async (tx, agentId) => {
    // The two kinds are EXTRACT_SOURCE_KINDS (prompts/extract.ts), written out as the tick does.
    const inserted = await tx.execute<{ id: string }>(sql`
      insert into extractions (workspace_id, source_item_id, ordinal, state, cut)
      select s.workspace_id, s.id, 0, 'queued', ${JSON.stringify(cutNow(deps.env))}::jsonb
      from source_items s
      where s.workspace_id = ${state.workspaceId}
        and s.kind in ('session', 'upload')
        and s.created_at >= ${since.toISOString()}::timestamptz
        and ${sourceIsLive(sql`s`)}
        and not exists (
          select 1 from extractions e where e.workspace_id = s.workspace_id and e.source_item_id = s.id)
      order by s.created_at, s.id
      limit ${OLD_SOURCES_PER_RUN}
      on conflict (source_item_id, ordinal) do nothing
      returning id`);
    await recordAudit(tx, loopCaller(state.workspaceId, agentId), {
      action: 'loop.old_sources',
      resourceKind: 'workspace',
      resourceId: state.workspaceId,
      detail: { queued: inserted.length, since: since.toISOString().slice(0, 10) },
    });
    return inserted.length;
  });
}
