import { randomUUID } from 'node:crypto';
import { log } from '@onebrain/core';
import { withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { holdRules } from '../access-rules/lock.ts';
import { decryptField, encryptField } from '../crypto/index.ts';
import { pgErrorCode } from '../errors.ts';
import type { WorkerDeps } from '../types.ts';
import { countMessage, placeMessage, TEXT_COLUMN } from './talks.ts';
import { live, writeNotice } from './wake-notice.ts';

/**
 * The worker's side of a pool (438-agent-pools.sql): a question parked (state `move`) with a member that
 * cannot take it is neither handed out nor called for. Oldest first, each in its own transaction, it goes:
 *
 * - to another member able to take it now that its sender may write to (agent_pool_pick): a new question of
 * the same name is written as a send would, the first loses its text and counts as answered. Under an access
 * rule the new one waits for its check where a send would. The trigger agent_messages_access skips the worker's
 * writes, so moveOne sets state and keys itself: keep the two alike;
 *
 * - back to its own member when that one is best again (agent_pool_back);
 *
 * - nowhere: it stays parked and the asker is told once.
 *
 * Only a `ready` question moves. A pass looks at every one that can move, with no bound, or one pool's
 * unmovable questions would starve the others.
 *
 * A question that cannot move costs no transaction once its asker was told: readPage leaves it out by what
 * agent_pool_pick would say, read a page at a time, so 1,000 waiting on one member cost what one does. When a
 * member stops taking during a pass, the rest is read again.
 *
 * Only the transaction that looked and found no member tells the asker (moveOne), never what a pass read
 * before.
 *
 * A question its member took (`delivered`) is that member's: it is not parked, its failed call says nothing
 * of the member, and nothing here reads it. It keeps its turn.
 *
 * A stop (`signal`) is asked before the pools, each page and each question, so it waits for one transaction
 * at most.
 */

/** How many ids one statement reads: the size of a page, and no bound on what a pass looks at. */
const PAGE = 500;

export type PoolRun = {
  /** written to another member */
  moved: number;
  /** given back to the member they waited with */
  back: number;
  /** askers told that no member can take their question now */
  told: number;
  /** of `moved`: they wait for their check against the access rules */
  checking: number;
  /**
   * In how many ms a member with a parked question can take a task by time alone (webhook retry due, or busy
   * time over). Null for none within AGAIN_WITHIN_MS.
   */
  againInMs: number | null;
};

/** The longest wait between two tries of a failing webhook (agent_pool_failed). */
const AGAIN_WITHIN_MS = 600_000;

/**
 * What an asker reads when no member can take its question. A member that takes tasks may still hold this
 * name already.
 */
export function noMemberText(pool: string, ref: string): string {
  return `No agent of ${pool} can take your question ${ref} now: each one is busy, is paused, cannot be woken or had it before. The question waits, and goes to the first that can take it. You need not ask again.`;
}

const SWITCHED_ON = sql`(select w.id from workspaces w where w.id = app_workspace_id() and w.agent_messages)`;

/** A parked question as the pass reads it: its id, and where a page that ends with it ends. */
type Waiting = { id: string; at: string };

type Parked = {
  ref: string;
  fromId: string;
  fromPerson: string;
  fromJob: string;
  toId: string;
  textEnc: Buffer;
  byTerminal: boolean;
  poolId: string;
  pool: string;
  told: boolean;
  asking: boolean;
};

/**
 * One pass for one workspace. A failed question is logged by id and waits for the next. `pageSize` for tests.
 * `signal` ends the pass with what it did.
 */
export async function movePoolTasks(
  deps: WorkerDeps,
  workspaceId: string,
  pageSize: number = PAGE,
  signal?: AbortSignal,
): Promise<PoolRun> {
  const run: PoolRun = { moved: 0, back: 0, told: 0, checking: 0, againInMs: null };
  if (signal?.aborted) return run;
  const [any] = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
    tx.execute(sql`select 1 from agent_pool_tasks t
                    where t.workspace_id = ${SWITCHED_ON} and t.state = 'move' limit 1`),
  );
  if (!any) return run;
  let after: Waiting | undefined;
  for (;;) {
    if (signal?.aborted) return run;
    const page = await readPage(deps, workspaceId, pageSize, after);
    after = page.at(-1);
    let again = false;
    for (const task of page) {
      if (signal?.aborted) return run;
      try {
        const went = await moveOne(deps, workspaceId, task.id);
        if (went === 'moved' || went === 'checking') run.moved += 1;
        if (went === 'checking') run.checking += 1;
        if (went === 'back') run.back += 1;
        if (went === 'told') run.told += 1;
        if (went === 'late') {
          // The page says of the questions behind this one what was true before: read them again.
          after = task;
          again = true;
          break;
        }
      } catch (error) {
        log.error('Could not move a question of a pool on', {
          workspaceId,
          messageId: task.id,
          name: error instanceof Error ? error.name : 'Error',
          code: pgErrorCode(error),
        });
      }
    }
    if (!again && page.length < pageSize) break;
  }
  // Nothing for a pool whose questions all went: it has none that is parked.
  const [next] = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
    tx.execute<{ ms: number | null }>(sql`
      select ceil(extract(epoch from min(x.at) - now()) * 1000)::int as ms
        from agent_pool_tasks t
        join agent_pool_members m on m.pool_id = t.pool_id
        cross join lateral (values (m.retry_at), (m.busy_until)) x (at)
       where t.workspace_id = app_workspace_id() and t.state = 'move'
         and x.at > now() and x.at <= now() + make_interval(secs => ${AGAIN_WITHIN_MS / 1000})`),
  );
  run.againInMs = next?.ms ?? null;
  return run;
}

/**
 * The next parked questions with something to do, oldest first: asker not told yet, or a member can take it
 * now (takes a task, sender may write to it, not the sender, and holds it or has no question of its name).
 * Members and senders are asked once each. Pages continue after the last (`after`, as text to keep
 * microseconds), so none is read twice.
 */
async function readPage(
  deps: WorkerDeps,
  workspaceId: string,
  pageSize: number,
  after: Waiting | undefined,
): Promise<Waiting[]> {
  const from = after
    ? sql`and (t.created_at, t.message_id) > (${after.at}::timestamptz, ${after.id}::uuid)`
    : sql``;
  return withWorkspaceWorker(deps.db, workspaceId, (tx) =>
    tx.execute<Waiting>(sql`
      with parked as materialized (
        select t.message_id, t.pool_id, t.told_at, t.created_at, q.from_id, q.to_id, q.ref
          from agent_pool_tasks t
          join agent_messages q on q.workspace_id = t.workspace_id and q.id = t.message_id
         where t.workspace_id = ${SWITCHED_ON} and t.state = 'move' and q.state = 'ready'
           and q.answered_at is null and q.text_enc is not null ${from}
      ), takes as materialized (
        select m.pool_id, a.session_id
          from agent_pool_members m join agent_addresses a on a.id = m.member_id
         where a.session_id is not null and m.pool_id in (select p.pool_id from parked p)
           and agent_pool_skip(m.pool_id, m.member_id) is null
      ), reach as materialized (
        select s.pool_id, s.from_id, array_agg(m.session_id) as sessions
          from (select distinct p.pool_id, p.from_id from parked p where p.told_at is not null) s
          join takes m on m.pool_id = s.pool_id
         where m.session_id <> s.from_id and agent_may_write(s.from_id, m.session_id)
         group by s.pool_id, s.from_id
      )
      select p.message_id as id, p.created_at::text as at
        from parked p left join reach r on r.pool_id = p.pool_id and r.from_id = p.from_id
       where p.told_at is null
          or exists (select 1 from unnest(r.sessions) as m (session_id)
                      where m.session_id = p.to_id
                         or not exists (select 1 from agent_messages o
                                         where o.workspace_id = app_workspace_id()
                                           and o.to_id = m.session_id and o.ref = p.ref))
       order by p.created_at, p.message_id limit ${pageSize}`),
  );
}

/**
 * One parked question in its own transaction. A member is always looked for, so nobody is told none can take
 * it while one can.
 *
 * - `moved`, `checking`, `back`: it went to a member (`checking` waits for the check);
 *
 * - `told`: nobody can take it and the asker was told now;
 *
 * - `waits`: nobody can and the asker has ended;
 *
 * - `late`: nobody can, the asker knows, though the page said one could;
 *
 * - `gone`: taken, answered or settled since, or another worker has it.
 */
async function moveOne(
  deps: WorkerDeps,
  workspaceId: string,
  id: string,
): Promise<'moved' | 'checking' | 'back' | 'told' | 'waits' | 'late' | 'gone'> {
  return withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
    // First, as every write that goes by the rules (settle in allowed.ts): they stay as they are read.
    await holdRules(tx, workspaceId);
    const [task] = await tx.execute<Parked>(sql`
      select q.ref, q.from_id as "fromId", q.from_person_id as "fromPerson",
             coalesce(f.job_id, f.root_id) as "fromJob", q.to_id as "toId", q.text_enc as "textEnc",
             q.by_terminal as "byTerminal", t.pool_id as "poolId", pa.address as pool,
             t.told_at is not null as told, ${live(sql`f`, sql`fr`)} as asking
        from agent_pool_tasks t
        join agent_messages q on q.workspace_id = t.workspace_id and q.id = t.message_id
        join agent_addresses pa on pa.id = t.pool_id
        join agent_sessions f on f.id = q.from_id
        join agent_sessions fr on fr.id = f.root_id
       where t.workspace_id = ${SWITCHED_ON} and t.message_id = ${id} and t.state = 'move'
         and q.state = 'ready' and q.answered_at is null and q.text_enc is not null
         for update of q skip locked`);
    // Taken, answered or settled since, or another worker has it.
    if (!task) return 'gone';
    // A member that already has a question of this name cannot get this one: its name stays, as
    // whoever asked waits for the answer by it.
    const not: string[] = [];
    for (;;) {
      const [pick] = await tx.execute<{ memberId: string; sessionId: string }>(sql`
        select member_id as "memberId", session_id as "sessionId"
          from agent_pool_pick(${task.poolId}::uuid, ${task.fromId}::uuid, true, true,
                               ${`{${not.join(',')}}`}::uuid[])`);
      if (!pick) {
        if (task.told) return 'late';
        if (task.asking) {
          const to = { id: task.fromId, personId: task.fromPerson, jobId: task.fromJob };
          const text = noMemberText(task.pool, task.ref);
          await writeNotice(tx, deps, workspaceId, to, text, null);
        }
        await tx.execute(sql`select agent_pool_told(${id}::uuid)`);
        return task.asking ? 'told' : 'waits';
      }
      if (pick.sessionId === task.toId) {
        await tx.execute(sql`select agent_pool_back(${id}::uuid)`);
        return 'back';
      }
      const [to] = await tx.execute<{
        personId: string;
        jobId: string;
        named: boolean;
        rules: boolean;
        checked: boolean;
      }>(sql`
        select t.person_id as "personId", coalesce(t.job_id, t.root_id) as "jobId",
               exists (select 1 from agent_messages o
                        where o.workspace_id = t.workspace_id and o.to_id = t.id
                          and o.ref = ${task.ref}) as named,
               exists (select 1 from access_rules r
                        where r.workspace_id = t.workspace_id and r.state = 'active') as rules,
               coalesce(t.person_id <> ${task.fromPerson}::uuid
                        or (agent_session_reader(t.id) <> t.person_id
                            and agent_session_reader(t.id)
                                is distinct from agent_session_reader(${task.fromId}::uuid)),
                        false) as checked
          from agent_sessions t
         where t.workspace_id = app_workspace_id() and t.id = ${pick.sessionId}`);
      if (!to || to.named) {
        not.push(pick.memberId);
        continue;
      }
      const text = await decryptField(tx, deps, workspaceId, TEXT_COLUMN, id, task.textEnc);
      const copy = randomUUID();
      const sealed = await encryptField(tx, deps, workspaceId, TEXT_COLUMN, copy, text);
      const waits = to.rules && to.checked;
      const placed = waits
        ? { talkId: null, jobId: null, audienceId: null }
        : await placeMessage(tx, deps, workspaceId, {
            from: { id: task.fromId, jobId: task.fromJob },
            to: { id: pick.sessionId, jobId: to.jobId },
            kind: 'question',
            questionId: null,
            text,
          });
      // The key a send gets while a rule is active: its sender's person, until it is judged.
      const keys = to.rules ? sql`array[${task.fromPerson}::uuid]` : sql`null::uuid[]`;
      await tx.execute(sql`
        insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                    to_person_id, ref, text_enc, ready_at, by_terminal, talk_id,
                                    job_id, audience_id, access_keys)
        values (${copy}, ${workspaceId}, 'question', ${waits ? 'checking' : 'ready'}, ${task.fromId},
                ${task.fromPerson}, ${pick.sessionId}, ${to.personId}, ${task.ref},
                ${Buffer.from(sealed)}, ${waits ? null : sql`now()`}, ${task.byTerminal},
                ${placed.talkId}, ${placed.jobId}, ${placed.audienceId}, ${keys})`);
      await tx.execute(sql`select agent_pool_moved(${id}::uuid, ${copy}::uuid)`);
      // Last, as in a send: it locks the talk.
      if (!waits) await countMessage(tx, copy, text);
      return waits ? 'checking' : 'moved';
    }
  });
}
