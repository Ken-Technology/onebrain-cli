// DEV-19275: a workspace an admin deleted is never left half deleted. DELETE answers 202 and
// queues one workspace-delete job (DEV-17155); if that job fails all its tries, or its send is
// lost, the 15-minute sweep sends it again with nobody acting: 15 minutes after the request, then
// with a backoff that doubles up to 16 hours, so a job that keeps failing never spins. One job per
// workspace is queued or running at a time, two sweeps at once send one, and the job still
// deletes only a workspace an admin marked.
import { type PgBoss, QUEUES, type WorkspaceJob } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sweepIndex } from '../src/chunks/sweep.ts';
import { createWorkspaceKey } from '../src/crypto/index.ts';
import { putFile } from '../src/files/put.ts';
import {
  deleteWorkspace,
  requeueWorkspaceDeletes,
  runWorkspaceDelete,
} from '../src/lifecycle/delete.ts';
import { type Fixture, setup } from './chunks/fixture.ts';

let fx: Fixture;
let app: PgBoss; // the API's queue: DELETE sends through it
let worker: PgBoss; // the worker's queue: the sweep sends through it, and the tests fetch from it
beforeAll(async () => {
  fx = await setup();
  app = await fx.queue('app');
  worker = await fx.queue('worker');
});
afterAll(() => fx?.close());

const one = async <T>(query: SQL) => (await fx.admin.execute(query))[0] as T;
const sweep = () => sweepIndex({ ...fx.deps, queue: worker });

/** A workspace with a key, a file, and a@test as its admin: what an admin may delete. */
async function workspaceToDelete(slug: string): Promise<{ id: string; admin: Caller }> {
  const { id: org } = await one<{ id: string }>(sql`select organization_id as id from workspaces
    where id = ${fx.kenso}`);
  const { id } = await one<{ id: string }>(sql`
    insert into workspaces (organization_id, name, slug) values (${org}, ${slug}, ${slug})
    returning id`);
  await fx.admin.transaction((tx) => createWorkspaceKey(tx, fx.ctx, id));
  await fx.admin.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${id}, ${fx.a}, 'admin')`);
  const admin: Caller = { ...fx.asA, workspaceId: id, workspaceSlug: slug, role: 'admin' };
  await putFile(fx.ctx, admin, { path: 'notes/plan.md', body: 'The plan.', baseVersion: 0 });
  return { id, admin };
}

/** DELETE /v1/workspaces/{workspace} as the admin, through the API's real queue. */
const requestDelete = (admin: Caller) => deleteWorkspace({ ...fx.ctx, queue: app }, admin);

/** The states of the workspace-delete jobs pg-boss holds for one workspace, oldest first. */
const jobsOf = async (workspaceId: string) =>
  (
    await fx.admin.execute<{ state: string }>(sql`
      select state from pgboss.job
       where name = ${QUEUES.workspaceDelete} and data ->> 'workspaceId' = ${workspaceId}
       order by created_on, id`)
  ).map((job) => job.state);

/** Every waiting or running job of the workspace fails its last try: pg-boss marks it failed. */
const failJobsOf = (workspaceId: string) =>
  fx.admin.execute(sql`
    update pgboss.job set state = 'failed', retry_count = retry_limit, completed_on = now()
     where name = ${QUEUES.workspaceDelete} and data ->> 'workspaceId' = ${workspaceId}
       and state in ('created', 'retry', 'active')`);

/** The request, and the sweep's last resend, `minutes` ago, as if that much time had passed. */
const markedAgo = (workspaceId: string, minutes: number) =>
  fx.admin.execute(sql`
    update workspaces set delete_requested_at = now() - make_interval(mins => ${minutes})
     where id = ${workspaceId}`);
const resentAgo = (workspaceId: string, minutes: number) =>
  fx.admin.execute(sql`
    update workspaces set delete_resent_at = now() - make_interval(mins => ${minutes})
     where id = ${workspaceId}`);

const rowOf = (workspaceId: string) =>
  one<{ delete_resends: number; marked: boolean } | undefined>(sql`
    select delete_resends, delete_requested_at is not null as marked
      from workspaces where id = ${workspaceId}`);

/** Fetches the workspace-delete jobs as the worker does and runs each, until none waits. */
const drain = async () => {
  for (;;) {
    const [job] = await worker.fetch<WorkspaceJob>(QUEUES.workspaceDelete);
    if (!job) return;
    await runWorkspaceDelete(fx.deps.db, job.data.workspaceId);
    await worker.complete(QUEUES.workspaceDelete, job.id);
  }
};

describe('the sweep and workspace deletes whose job is gone', () => {
  it('deletes a marked workspace whose job failed all its tries, with nobody acting', async () => {
    const { id, admin } = await workspaceToDelete('gone-failed');
    expect(await requestDelete(admin)).toEqual({ state: 'deleting' });
    expect(await jobsOf(id)).toEqual(['created']);
    await failJobsOf(id);

    await sweep(); // within 15 minutes of the request: the job may still be on its way
    expect(await jobsOf(id)).toEqual(['failed']);

    await markedAgo(id, 16);
    await sweep();

    expect(await jobsOf(id)).toEqual(['failed', 'created']);
    expect(await rowOf(id)).toEqual({ delete_resends: 1, marked: true });
    await drain();
    expect(await rowOf(id)).toBeUndefined();
    const left = await one<{ n: number }>(
      sql`select count(*)::int as n from nodes where workspace_id = ${id}`,
    );
    expect(left.n).toBe(0);
  });

  it('sends the job again of a marked workspace whose send was lost', async () => {
    const { id, admin } = await workspaceToDelete('gone-lost');
    await requestDelete(admin);
    // A restart between the request's commit and its send: no job at all.
    await fx.admin.execute(sql`
      delete from pgboss.job where name = ${QUEUES.workspaceDelete} and data ->> 'workspaceId' = ${id}`);
    await markedAgo(id, 16);

    await sweep();

    expect(await jobsOf(id)).toEqual(['created']);
    await drain();
    expect(await rowOf(id)).toBeUndefined();
  });

  it('backs off: a job that keeps failing is sent again 30 minutes after the last resend, then 60, never in a loop', async () => {
    const { id, admin } = await workspaceToDelete('gone-backoff');
    await requestDelete(admin);
    await failJobsOf(id);
    await markedAgo(id, 16);
    await sweep();
    expect(await jobsOf(id)).toEqual(['failed', 'created']);

    await failJobsOf(id);
    await sweep(); // however close together the sweeps (a backlog queues the next one at once)
    await sweep();
    await resentAgo(id, 29);
    await sweep();
    expect(await jobsOf(id)).toEqual(['failed', 'failed']);
    expect(await rowOf(id)).toMatchObject({ delete_resends: 1 });

    await resentAgo(id, 31);
    await sweep();
    expect(await jobsOf(id)).toEqual(['failed', 'failed', 'created']);
    expect(await rowOf(id)).toMatchObject({ delete_resends: 2 });

    await failJobsOf(id);
    await resentAgo(id, 59);
    await sweep();
    expect(await jobsOf(id)).toHaveLength(3);
    await resentAgo(id, 61);
    await sweep();
    expect(await jobsOf(id)).toEqual(['failed', 'failed', 'failed', 'created']);
    expect(await rowOf(id)).toMatchObject({ delete_resends: 3 });
    await drain();
    expect(await rowOf(id)).toBeUndefined();
  });

  it('waits 16 hours at most between two resends, however many came before', async () => {
    const { id, admin } = await workspaceToDelete('gone-capped');
    await requestDelete(admin);
    await failJobsOf(id);
    await markedAgo(id, 60 * 24 * 30);
    // A month of failures, past where 2^resends would overflow without the cap.
    await fx.admin.execute(sql`update workspaces set delete_resends = 2000 where id = ${id}`);

    await resentAgo(id, 15 * 60);
    await sweep();
    expect(await jobsOf(id)).toEqual(['failed']);
    await resentAgo(id, 16 * 60 + 1);
    await sweep();
    expect(await jobsOf(id)).toEqual(['failed', 'created']);
    expect(await rowOf(id)).toMatchObject({ delete_resends: 2001 });
    await drain();
  });

  it('leaves a marked workspace whose job waits, retries or runs, however long ago it was marked', async () => {
    for (const state of ['created', 'retry', 'active']) {
      const { id, admin } = await workspaceToDelete(`gone-${state}`);
      await requestDelete(admin);
      await fx.admin.execute(sql`
        update pgboss.job set state = ${state}::pgboss.job_state
         where name = ${QUEUES.workspaceDelete} and data ->> 'workspaceId' = ${id}`);
      await markedAgo(id, 90);

      await sweep();

      expect(await jobsOf(id), state).toEqual([state]);
      expect(await rowOf(id), state).toMatchObject({ delete_resends: 0 });
      await fx.admin.execute(sql`
        delete from pgboss.job where name = ${QUEUES.workspaceDelete} and data ->> 'workspaceId' = ${id}`);
      await fx.admin.execute(
        sql`update workspaces set delete_requested_at = null where id = ${id}`,
      );
    }
  });

  it('never sends a job for a workspace no admin marked, and the job deletes nothing there', async () => {
    await sweep();
    expect(await jobsOf(fx.kenso)).toEqual([]);
    expect(await jobsOf(fx.other)).toEqual([]);
    // A job that names it anyway (anyone who can send can name any workspace) deletes nothing.
    await worker.send(
      QUEUES.workspaceDelete,
      { workspaceId: fx.kenso },
      { singletonKey: fx.kenso },
    );
    await drain();
    expect(await rowOf(fx.kenso)).toEqual({ delete_resends: 0, marked: false });
  });
});

describe('two sweeps at once', () => {
  it('send one job: the second skips the workspace the first holds, and finds it resent once the first commits', async () => {
    const { id, admin } = await workspaceToDelete('gone-race');
    await requestDelete(admin);
    await failJobsOf(id);
    await markedAgo(id, 16);

    // The first sweep's call, as onebrain_worker, still in its transaction while a second sweep
    // runs whole on another connection.
    await fx.deps.db.transaction(async (tx) => {
      const first = await tx.execute<{ workspace_id: string }>(
        sql`select workspace_id from requeue_workspace_deletes()`,
      );
      expect(first.map((row) => row.workspace_id)).toEqual([id]);
      await sweep();
      expect(await jobsOf(id)).toEqual(['failed']);
    });
    await worker.send(QUEUES.workspaceDelete, { workspaceId: id }, { singletonKey: id });
    // A sweep right after the first committed finds the resend stamped: its backoff holds it.
    await sweep();

    expect(await jobsOf(id)).toEqual(['failed', 'created']);
    expect(await rowOf(id)).toMatchObject({ delete_resends: 1 });
    await drain();
  });

  it('send one job whichever runs first', async () => {
    const { id, admin } = await workspaceToDelete('gone-pair');
    await requestDelete(admin);
    await failJobsOf(id);
    await markedAgo(id, 16);

    const sent = await Promise.all([
      requeueWorkspaceDeletes({ db: fx.deps.db, queue: worker }),
      requeueWorkspaceDeletes({ db: fx.deps.db, queue: worker }),
    ]);
    await Promise.all([sweep(), sweep()]);

    expect(sent[0] + sent[1]).toBe(1);
    expect(await jobsOf(id)).toEqual(['failed', 'created']);
    expect(await rowOf(id)).toMatchObject({ delete_resends: 1 });
    await drain();
    expect(await rowOf(id)).toBeUndefined();
  });

  it('an admin who sends the delete again while the resent job waits queues no second one', async () => {
    const { id, admin } = await workspaceToDelete('gone-again');
    await requestDelete(admin);
    await failJobsOf(id);
    await markedAgo(id, 16);
    await sweep();

    await requestDelete(admin);

    expect(await jobsOf(id)).toEqual(['failed', 'created']);
    await drain();
  });
});

describe('the resend function', () => {
  it('is for the worker only', async () => {
    const asRole = (role: string) =>
      fx.admin
        .transaction(async (tx) => {
          await tx.execute(sql.raw(`set local role ${role}`));
          await tx.execute(sql`select * from requeue_workspace_deletes()`);
          return 'ok';
        })
        .catch(
          (error: { cause?: { code?: string }; code?: string }) => error.cause?.code ?? error.code,
        );
    expect(await asRole('onebrain_app')).toBe('42501');
    expect(await asRole('onebrain_worker')).toBe('ok');
  });
});

describe('what agents wrote to each other, in a workspace that is deleted', () => {
  /** 60 messages between two sessions, each in a talk with its words, and a row in every other table. */
  const fill = async (workspace: string) => {
    const rows = await fx.admin.execute<{ id: string }>(sql`
      insert into agent_sessions (workspace_id, address, principal_id, person_id, root_id, job_id,
                                  harness, client_session, id)
      select ${workspace}, id, ${fx.a}, ${fx.a}, id, id, 'codex', id, id
        from (select gen_random_uuid() as id from generate_series(1, 2)) made returning id`);
    const [one, two] = rows.map(({ id }) => id).sort() as [string, string];
    await fx.admin.execute(sql`
      with talks as (
             insert into agent_talks (workspace_id, audience_id, crosses, job_ids, person_ids)
             select ${workspace}, ${workspace}, true, array[${one}, ${two}]::uuid[], array[${fx.a}]::uuid[]
               from generate_series(1, 60) returning id),
           marks as (
             insert into agent_talk_marks (workspace_id, person_id, talk_id)
             select ${workspace}, ${fx.a}, id from talks),
           places as (
             insert into agent_talk_jobs (talk_id, job_id, workspace_id, person_id, shelf, last_at, shut,
                                          seen_shelf)
             select id, ${one}, ${workspace}, ${fx.a}, 'between', now(), false, 'between' from talks),
           messages as (
             insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id,
                                         to_person_id, text_enc, audience_id, talk_id)
             select ${workspace}, 'note', 'delivered', ${one}, ${fx.a}, ${two}, ${fx.a}, '\\x01',
                    ${workspace}, id from talks returning id, talk_id)
      insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids, stems)
      select id, ${workspace}, 'talk', talk_id, now(), ${workspace}, '{}', 'rate' from messages`);
    await fx.admin.execute(sql`
      insert into agent_files (workspace_id, session_id, path_hash)
      values (${workspace}, ${one}, 'hash'), (${workspace}, ${two}, 'hash')`);
    await fx.admin.execute(sql`
      insert into agent_overlaps (workspace_id, first_id, second_id, path_hash)
      values (${workspace}, ${one}, ${two}, 'hash')`);
    await fx.admin.execute(sql`
      insert into agent_jobs (id, workspace_id, person_id) values (${one}, ${workspace}, ${fx.a})`);
    await fx.admin.execute(sql`
      insert into agent_board_visits (workspace_id, person_id, since) values (${workspace}, ${fx.a}, now())`);
  };
  /** Every table of the messages that has rows of a workspace, and how many. */
  const left = async (workspace: string) => {
    const tables = await fx.admin.execute<{ name: string }>(sql`
      select table_name as name from information_schema.columns
       where table_schema = 'public' and column_name = 'workspace_id'
         and table_name like 'agent\\_%' and table_name <> 'agent_keys' order by 1`);
    const counts: Record<string, number> = {};
    for (const { name } of tables) {
      const { n } = await one<{ n: number }>(sql`
        select count(*)::int as n from ${sql.identifier(name)} where workspace_id = ${workspace}`);
      if (n > 0) counts[name] = n;
    }
    return counts;
  };
  const FULL = {
    agent_board_visits: 1,
    agent_files: 2,
    agent_jobs: 1,
    agent_message_words: 60,
    agent_messages: 60,
    agent_overlaps: 1,
    agent_sessions: 2,
    agent_talk_jobs: 60,
    agent_talk_marks: 60,
    agent_talks: 60,
  };

  it('is gone for good when the last statement fails, and the next try has only the rest', async () => {
    const { id, admin } = await workspaceToDelete('gone-halfway');
    await fill(id);
    await fill(fx.other);
    expect(await left(id)).toEqual(FULL);
    // Not marked: no page of it goes.
    await runWorkspaceDelete(fx.deps.db, id);
    expect(await left(id)).toEqual(FULL);

    await requestDelete(admin);
    await fx.admin.execute(sql`
      create function refuse_nodes() returns trigger language plpgsql as $$
      begin raise exception 'too slow'; end $$`);
    await fx.admin.execute(sql`
      create trigger refuse_nodes before delete on nodes for each row execute function refuse_nodes()`);
    try {
      await expect(runWorkspaceDelete(fx.deps.db, id)).rejects.toThrow();
    } finally {
      await fx.admin.execute(sql`drop function refuse_nodes() cascade`);
    }
    expect(await rowOf(id)).toMatchObject({ marked: true });
    expect(await left(id)).toEqual({});

    expect(await runWorkspaceDelete(fx.deps.db, id)).toBe(true);
    expect(await rowOf(id)).toBeUndefined();
    expect(await left(fx.other)).toEqual(FULL);
  });

  it('goes page by page, and stops between two when the job is told to', async () => {
    const { id, admin } = await workspaceToDelete('gone-stopped');
    await fill(id);
    await requestDelete(admin);
    const stop = new AbortController();
    let pages = 0;
    const db = new Proxy(fx.deps.db, {
      get: (target, key) =>
        key !== 'transaction'
          ? Reflect.get(target, key)
          : async (...args: Parameters<typeof target.transaction>) => {
              pages += 1;
              if (pages === 4) stop.abort();
              return target.transaction(...args);
            },
    });
    await expect(runWorkspaceDelete(db, id, { signal: stop.signal, page: 25 })).rejects.toThrow(
      /abort/i,
    );
    // The words, 25, 25 and 10, and 25 messages.
    const { agent_message_words: _, ...rest } = FULL;
    expect(await left(id)).toEqual({ ...rest, agent_messages: 35 });
    expect(await rowOf(id)).toMatchObject({ marked: true });
    expect(await runWorkspaceDelete(fx.deps.db, id)).toBe(true);
    expect(await rowOf(id)).toBeUndefined();
  });
});
