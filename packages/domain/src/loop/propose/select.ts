import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import type { DraftJob, LoopDeps } from '../../types.ts';
import { mayFeed } from '../feeds.ts';
import type { LoopState } from '../guard.ts';
import { thresholds } from '../thresholds.ts';
import { uuids } from '../uuids.ts';

export { uuids };

export const MAX_JOB_MEMORIES = 60; // the loop-propose payload takes no more
export const MAX_DUE = 50; // drafts per workspace per call: the strongest go first, the rest wait a tick
const DAY_MS = 86_400_000;
const LIVE = sql`(m.valid_to is null or m.valid_to > now()) and m.status in ('unreviewed', 'accepted')`;
/**
 * The memory aliased m is one the loop drafts from (S-tier C2, I7): not tier 6, which never applies
 * to a file (D7) and makes the gate drop the whole change it rides in, and not waiting for its
 * check, held at the cap or contradicted by the verifier. One with no check (tier 1 to 3), or
 * checked supported or no_evidence, is.
 */
export const DRAFTABLE = sql`coalesce(m.source_tier, 4) <> 6
  and coalesce(m.verify_state, '') not in ('waiting', 'capped', 'unsupported')`;

/**
 * The memory aliased m is the tick's, not the first pass's: made since the loop was first switched
 * on, or checked since then. The first pass leaves out an older memory that waits for its check
 * (DRAFTABLE), and before the first switch-on every agent save and import waits, so the tick takes
 * one once its check answers (DEV-16861). The checked arm reads memories_checked_untargeted_idx in
 * the target search (309-checked-untargeted.sql). Every tick step that picks memories reads it
 * (DEV-17070): this, the target search, new files and skills, private drafts and the replaced check.
 */
export const SINCE_FIRST_ON = (state: Pick<LoopState, 'firstEnabledAt'>) => {
  const { made, checked } = sinceFirstOn(state);
  return sql`(${made} or ${checked})`;
};

/**
 * SINCE_FIRST_ON's two arms, for a read that walks one index per arm and stops at a limit
 * (untargetedMemories). `checked` is null for a memory never checked.
 */
export const sinceFirstOn = (state: Pick<LoopState, 'firstEnabledAt'>) => {
  const first = state.firstEnabledAt.toISOString();
  return {
    made: sql`m.created_at >= ${first}::timestamptz`,
    checked: sql`m.verified_at >= ${first}::timestamptz`,
  };
};

/**
 * A memory_targets row t that waits with updated_at past created_at was set back: a supersede
 * (tick/orphans.ts, also for tick/lifecycle.ts) is the only write that moves a row back to waiting,
 * and every insert of a waiting row writes the two times alike. Such a row makes its target due at
 * the next tick whatever the count, and is taken whatever the age of its memory. The first pass
 * sets back the rows of the drafts it sends an hour ahead (first-pass.ts): until then a row is its
 * own job's (FIRST_PASS_HOLDS), and only if that job waited is it still waiting when the hour is up.
 */
export const SET_BACK = sql`(t.state = 'waiting' and t.updated_at > t.created_at and t.updated_at <= now())`;
const FIRST_PASS_HOLDS = sql`(t.state = 'waiting' and t.updated_at > t.created_at and t.updated_at > now())`;

type Row = {
  node_id: string;
  memory_id: string;
  state: string;
  considered_version: number | null;
  score: number;
  created_at: string;
  set_back: boolean;
  newer: boolean; // waiting, and made after the newest row held at this version was looked at
  folder_node_id: string;
  version: number;
};
/** Open: never offered, or looked at when the file was at another version. */
const isOpen = (row: Pick<Row, 'state' | 'considered_version'>, version: number) =>
  row.state === 'waiting' ||
  (row.state === 'considered' && Number(row.considered_version) !== version);

/**
 * The targets to draft now, strongest evidence first, as loop-propose jobs. Shared memories the
 * loop may draft from (DRAFTABLE) only, made or checked since the loop was first switched on
 * (SINCE_FIRST_ON: the first pass owns older ones), or on a row a supersede set back (SET_BACK). A target is due with
 * draftMinWaiting waiting rows, one that was made draftMaxWaitDays ago, or one that was set back
 * (a considered row never makes one due, it only rides along, and only once redraftAfter waiting
 * rows were made after the newest row held at this version was looked at); every memory is checked
 * against the access rule again; a target with an open loop proposal or in a submitted batch is
 * left out; so is a file an admin locked for the loop, or one under a locked folder. No folder
 * holds a draft back: the gate applies or drops each proposal (S-tier D1). Reads ids, states and
 * scores only.
 */
export async function dueTargets(tx: Tx, deps: LoopDeps, state: LoopState): Promise<DraftJob[]> {
  const t = thresholds(deps.env);
  // newer is worked out here: the driver's dates keep milliseconds, the database's microseconds.
  const rows = await tx.execute<Row>(sql`
    select t.node_id, t.memory_id, t.state, t.considered_version, t.score, t.created_at,
           ${SET_BACK} as set_back,
           (t.state = 'waiting' and t.created_at > coalesce(max(t.updated_at) filter (
              where t.state = 'considered' and t.considered_version = n.current_version)
              over (partition by t.node_id), '-infinity')) as newer,
           m.folder_node_id, n.current_version as version
    from memory_targets t
    join memories m on m.workspace_id = t.workspace_id and m.id = t.memory_id
    join nodes n on n.workspace_id = t.workspace_id and n.id = t.node_id
    where t.workspace_id = ${state.workspaceId} and t.state in ('waiting', 'considered')
      and ${LIVE} and ${DRAFTABLE} and m.folder_node_id is not null
      and (${SINCE_FIRST_ON(state)} or ${SET_BACK})
      and not ${FIRST_PASS_HOLDS}
      and n.kind = 'file' and n.deleted_at is null and n.current_version >= 1
      and not loop_locked(t.node_id)
      and not exists (select 1 from improvements i
                      where i.workspace_id = t.workspace_id and i.node_id = t.node_id and i.status in ('pending', 'deferred')
                        and i.proposed_by = ${state.agentId} and i.private_to is null)
      and not exists (select 1 from loop_batches b cross join lateral jsonb_array_elements(b.items) item
                      where b.workspace_id = t.workspace_id and b.state = 'submitted' and b.kind = 'draft'
                        and item -> 'draft' ->> 'nodeId' = t.node_id::text)
    order by t.node_id, t.score desc, t.memory_id
    limit 5000`);
  const byNode = new Map<string, Row[]>();
  for (const row of rows) byNode.set(row.node_id, [...(byNode.get(row.node_id) ?? []), row]);

  const cutoff = deps.now().getTime() - t.draftMaxWaitDays * DAY_MS;
  const allowed = new Map<string, boolean>(); // per folder and target: readers_of is not cheap
  const due: { job: DraftJob; count: number; sum: number }[] = [];
  for (const [nodeId, group] of byNode) {
    const version = Number((group[0] as Row).version);
    // Only waiting rows make a target due, and the days count from the day the row was made. A
    // row a supersede set back makes it due at once.
    const isDue = (list: Row[]) => {
      const waiting = list.filter((row) => row.state === 'waiting');
      return (
        waiting.length >= t.draftMinWaiting ||
        waiting.some((row) => row.set_back || new Date(row.created_at).getTime() <= cutoff)
      );
    };
    if (!isDue(group)) continue;
    // Rows that waited before a dismiss (made during the draft, or past the 60) are not new to it.
    const fresh = group.filter((row) => row.newer).length;
    const offered: Row[] = [];
    for (const row of group) {
      if (!isOpen(row, version) && fresh < t.redraftAfter) continue; // held until redraftAfter new ones arrive
      const key = `${row.folder_node_id}:${nodeId}`;
      if (!allowed.has(key)) {
        allowed.set(
          key,
          await mayFeed(tx, { folderNodeId: row.folder_node_id, ownerPrincipalId: null }, nodeId),
        );
      }
      if (allowed.get(key)) offered.push(row);
    }
    if (!isDue(offered)) continue;
    // Waiting rows first, so the 60 a job may carry always include one; then the query's order, by score.
    const picked = [
      ...offered.filter((row) => row.state === 'waiting'),
      ...offered.filter((row) => row.state !== 'waiting'),
    ];
    due.push({
      job: {
        workspaceId: state.workspaceId,
        kind: 'edit',
        nodeId,
        privateTo: null,
        memoryIds: picked.slice(0, MAX_JOB_MEMORIES).map((row) => row.memory_id),
      },
      count: offered.length,
      sum: offered.reduce((sum, row) => sum + Number(row.score), 0),
    });
  }
  due.sort(
    (a, b) => b.count - a.count || b.sum - a.sum || a.job.nodeId.localeCompare(b.job.nodeId),
  );

  return due.slice(0, MAX_DUE).map(({ job }) => job);
}

/**
 * The access rule for a whole draft: may every one of these memories feed this node? A shared
 * draft (privateTo null) takes live shared memories whose folder's readers include every reader of
 * the node (may_feed). A private draft takes that person's own live private memories, for a node
 * that person can read (owner_can_read). One memory that fails fails the draft.
 */
export async function feedAllowed(
  tx: Tx,
  privateTo: string | null,
  nodeId: string,
  memoryIds: string[],
): Promise<boolean> {
  if (memoryIds.length === 0) return false;
  const places = await tx.execute<{
    folder_node_id: string | null;
    owner_principal_id: string | null;
    n: number;
  }>(sql`
    select m.folder_node_id, m.owner_principal_id, count(*)::int as n
    from memories m where m.id = any (${uuids(memoryIds)}) and ${LIVE}
    group by 1, 2`);
  if (places.reduce((sum, place) => sum + Number(place.n), 0) !== new Set(memoryIds).size)
    return false; // one is gone
  if (privateTo !== null) {
    if (
      places.some(
        (place) => place.folder_node_id !== null || place.owner_principal_id !== privateTo,
      )
    )
      return false;
    const [row] = await tx.execute<{ ok: boolean }>(
      sql`select owner_can_read(${privateTo}::uuid, ${nodeId}::uuid) as ok`,
    );
    return row?.ok === true;
  }
  for (const place of places) {
    if (place.folder_node_id === null) return false; // a private memory feeds nothing shared
    if (
      !(await mayFeed(tx, { folderNodeId: place.folder_node_id, ownerPrincipalId: null }, nodeId))
    )
      return false;
  }
  return true;
}

export type Offered = { id: string; textEnc: Buffer; createdAt: string };

/**
 * The memories of a draft job as they stand now, in the job's order, or null when the job must not
 * run: a memory has no row on the node in state waiting or considered (it was cited, or never
 * offered), no row is open at this version of the file (the job ran already), the access rule
 * fails for one of them, or an admin locked the file for the loop since the job was sent. All or
 * nothing: a prompt or an answer built from the whole list is never used for a part of it.
 */
export async function offeredMemories(
  tx: Tx,
  job: DraftJob,
  version: number,
): Promise<Offered[] | null> {
  const ids = job.memoryIds;
  if (ids.length === 0 || new Set(ids).size !== ids.length) return null;
  const rows = await tx.execute<{
    id: string;
    state: string;
    considered_version: number | null;
    text_enc: Buffer;
    created_at: string;
  }>(sql`
    select m.id, t.state, t.considered_version, m.text_enc, m.created_at
    from memory_targets t
    join memories m on m.workspace_id = t.workspace_id and m.id = t.memory_id
    where t.workspace_id = ${job.workspaceId} and t.node_id = ${job.nodeId}
      and t.memory_id = any (${uuids(ids)}) and t.state in ('waiting', 'considered')
      and not loop_locked(t.node_id)`);
  if (rows.length !== ids.length || !rows.some((row) => isOpen(row, version))) return null;
  if (!(await feedAllowed(tx, job.privateTo, job.nodeId, ids))) return null;
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.map((id) => {
    const row = byId.get(id) as (typeof rows)[number];
    return { id, textEnc: row.text_enc, createdAt: row.created_at };
  });
}
