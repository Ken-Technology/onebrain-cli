import { loopProposeKey, QUEUES, sendJob } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import type { DraftJob, LoopDeps } from '../../types.ts';
import type { LoopState } from '../guard.ts';
import { MAX_JOB_MEMORIES, uuids } from '../propose/select.ts';
import { thresholds } from '../thresholds.ts';

/** At most this many files get a fix job in one tick. */
const FIXES_PER_TICK = 20;
const DAY_MS = 86_400_000;

/** Under this many unusable answers in a row at one version, a fix is held a day (task 220). */
const BAD_ANSWERS = 3;

/**
 * When a hold ends, as times a row's hold began before: `since`, reverifyDays ago; `retry`, a day
 * ago, for a row held for fewer than BAD_ANSWERS unusable answers in a row.
 */
type Holds = { since: string; retry: string };

/**
 * The cited row aliased t is not held: a fix job did not find its file too long for one job, nor
 * get an answer it could not use, at `version`, the file's version now, since `since`
 * (propose/fix.ts hold, tasks 211 and 217). A held row stays open and is sent again once the file
 * has another version or reverifyDays passed; or, held for fewer than BAD_ANSWERS unusable answers
 * in a row (t.bad_answers), a day after the hold (`retry`, task 220).
 */
const notHeld = (version: SQL, { since, retry }: Holds): SQL =>
  sql`(t.considered_version is distinct from ${version} or t.updated_at <= ${since}::timestamptz
       or (t.bad_answers between 1 and ${BAD_ANSWERS - 1}
           and t.updated_at <= ${retry}::timestamptz))`;

/**
 * How many applied changes have their restricted evidence read in one tick. restricted_evidence()
 * asks may_feed about the place of every memory a change cites, so a tick reads one page of
 * changes, not all of them: the next RESTRICTED_PAGE changes in id order after the last one the
 * previous tick read (restrictedAfter), and from the lowest id again once a page reaches the last
 * change. Each change is read once a round: with the tick every 5 minutes, a round of 1,200 changes
 * takes 5 hours. A page's files come first among the tick's jobs and a page holds at most
 * FIXES_PER_TICK changes, so what a page finds is never cut. A page change whose file already has a
 * fix job waiting (the send answers null: one job waits per file) is where the next page starts, so
 * what it found is not left for the next round either.
 */
export const RESTRICTED_PAGE = FIXES_PER_TICK;

/**
 * Per workspace, the id of the last applied change whose restricted evidence a tick read. This
 * process's memory: the tick runs as one job at a time (the loop-tick schedule), and after a restart
 * a round starts from the lowest id again, which only reads some changes before their turn.
 */
const restrictedAfter = new Map<string, string>();

/**
 * The loop's applied changes this step looks at: on any live file (a skill's and a person's
 * private one too, task 147), not reverted, with a cited row not handled yet
 * (memory_targets.fixed_at) nor held (notHeld, with `holds`), and on a file whose last fix is no
 * longer open. `handed`: the revert step left the change here instead of reverting it (a file it
 * created that someone wrote since, or an undo it cannot make: tick/revert.ts handToFix):
 * reverted_by names the change itself, with a revert_reason. `version`: the file's version now.
 * `ws` and `agentId` as withLoop gives them.
 */
const appliedChanges = (ws: string, agentId: string, holds: Holds): SQL => sql`
  select i.id, i.node_id, i.private_to, n.current_version as version,
         i.reverted_by = i.id and i.revert_reason is not null as handed
  from improvements i
  join nodes n on n.workspace_id = i.workspace_id and n.id = i.node_id
  where i.workspace_id = ${ws} and i.proposed_by = ${agentId} and i.status = 'accepted'
    and i.applied_version is not null and i.reverted_at is null
    and n.kind = 'file' and n.deleted_at is null
    and not exists (
      select 1 from improvements f
      where f.workspace_id = i.workspace_id and f.node_id = i.node_id
        and f.proposed_by = ${agentId} and f.origin = 'fix'
        and f.status in ('pending', 'deferred'))
    and exists (
      select 1 from memory_targets t
      where t.workspace_id = i.workspace_id and t.improvement_id = i.id
        and t.state = 'cited' and t.fixed_at is null
        and ${notHeld(sql`n.current_version`, holds)})`;

/**
 * S-tier D17: one fix job per file, and per person for the loop's private changes, that a change
 * the loop applied, and did not revert, built on a memory that is no longer live (outdated), fell
 * back to tier 6 after the change applied (a source delete can do that: D7 keeps tier 6 out of
 * files), or may no longer feed the file (restricted), for the rows not handled yet
 * (memory_targets.fixed_at). And every cited row of a change the revert step handed here (D23,
 * task 147). A row a fix job held, as too long for one job or for an answer it could not use
 * (notHeld), waits for the file's next version or reverifyDays, or a day after fewer than three
 * unusable answers in a row (task 220). A file whose last fix is still
 * open waits for it. A skill's file and a private file get theirs too: the fix takes their gate
 * (gateSkill, gatePrivate) as any loop change to them. The job holds ids only and is sent in both
 * loop modes: a fix never goes into a batch.
 * Answers how many jobs were sent.
 *
 * Outdated is one query over every applied change, each tick, as outdated_evidence() answers it:
 * the loop's role reads every memory of the workspace, and a cited row names a memory its change
 * cites (createLoopImprovement and settle_improvement write it so). Restricted is read for one
 * page of changes a tick (RESTRICTED_PAGE); `page` is for tests.
 */
export async function fixDerived(
  deps: LoopDeps,
  state: LoopState,
  page = RESTRICTED_PAGE,
): Promise<number> {
  const ws = state.workspaceId;
  const after = restrictedAfter.get(ws);
  const now = deps.now().getTime();
  const holds: Holds = {
    since: new Date(now - thresholds(deps.env).reverifyDays * DAY_MS).toISOString(),
    retry: new Date(now - DAY_MS).toISOString(),
  };
  const { due, read, more } = await withLoop(deps.db, ws, async (tx, agentId) => {
    // One more than the page, to know whether the round goes on past it.
    const next = await tx.execute<{ id: string }>(sql`
      with applied as (${appliedChanges(ws, agentId, holds)})
      select a.id from applied a
      ${after ? sql`where a.id > ${after}::uuid` : sql``}
      order by a.id
      limit ${page + 1}`);
    const read = next.slice(0, page).map((row) => row.id);
    const due = await tx.execute<{
      node_id: string;
      private_to: string | null;
      memory_ids: string[];
      paged: string[] | null;
    }>(sql`
      with applied as (${appliedChanges(ws, agentId, holds)}),
      stale as (
        select t.node_id, a.private_to, t.memory_id, null::uuid as change_id
        from applied a
        join memory_targets t
          on t.workspace_id = ${ws} and t.improvement_id = a.id and t.state = 'cited'
         and t.fixed_at is null and ${notHeld(sql`a.version`, holds)}
        left join memories m on m.workspace_id = t.workspace_id and m.id = t.memory_id
        where a.handed
           or not coalesce(m.status in ('unreviewed', 'accepted')
                           and (m.valid_to is null or m.valid_to > now()), false)
           or coalesce(m.source_tier, 4) = 6
        union all
        select t.node_id, a.private_to, t.memory_id, a.id
        from applied a
        cross join lateral (select restricted_evidence(a.id) as ids) e
        join memory_targets t
          on t.workspace_id = ${ws} and t.improvement_id = a.id and t.state = 'cited'
         and t.fixed_at is null and ${notHeld(sql`a.version`, holds)}
         and t.memory_id = any (e.ids)
        where a.id = any (${uuids(read)})
      )
      select s.node_id, s.private_to,
             to_jsonb((array_agg(distinct s.memory_id order by s.memory_id))[1:${MAX_JOB_MEMORIES}::int]) as memory_ids,
             array_agg(distinct s.change_id) filter (where s.change_id is not null) as paged
      from stale s
      group by s.node_id, s.private_to
      order by bool_or(s.change_id is not null) desc, s.node_id, s.private_to
      limit ${FIXES_PER_TICK}`);
    return { due, read, more: next.length > page };
  });
  let sent = 0;
  let held: string | undefined; // the first page change whose file already had a job waiting
  for (const row of due) {
    const job: DraftJob = {
      workspaceId: ws,
      kind: 'fix',
      nodeId: row.node_id,
      privateTo: row.private_to,
      memoryIds: row.memory_ids,
    };
    const id = await sendJob(deps.queue, QUEUES.loopPropose, job, {
      singletonKey: loopProposeKey(job),
    });
    if (id) {
      sent++;
      continue;
    }
    for (const change of row.paged ?? []) {
      if (!held || change < held) held = change;
    }
  }
  // The next page starts after the last change read, or before a held one. Ids compare as Postgres
  // orders uuids: lower-case hex with the dashes in the same places.
  const stop = held;
  const start = stop ? (read.filter((id) => id < stop).at(-1) ?? after) : more ? read.at(-1) : null;
  if (start) restrictedAfter.set(ws, start);
  else restrictedAfter.delete(ws);
  return sent;
}
