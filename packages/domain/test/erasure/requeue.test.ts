// Task 101 (erasure-requeue): no erasure stays queued or running for good. The 15-minute sweep
// sends the job again of an erasure whose job is gone (never sent, dropped, or killed during its
// last attempt) once it was asked for 15 minutes ago, and ends failed, with the counts its pages
// saved, one whose job it sent again three times and finds lost once more (task 143: by the
// resends it counts, not by the clock). And a run that fails midway leaves all eleven counts on the
// row, so an erasure the key revoke ends reads back whole.
import { randomUUID } from 'node:crypto';
import { type ErasureJob, type PgBoss, QUEUES } from '@onebrain/core';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sweepIndex } from '../../src/chunks/sweep.ts';
import { encryptField } from '../../src/crypto/index.ts';
import { getErasure } from '../../src/erasure/request.ts';
import { runErasure } from '../../src/erasure/run.ts';
import { putFile } from '../../src/files/put.ts';
import { deleteSearchData } from '../../src/lifecycle/revoke.ts';
import { type Fixture, setup } from '../chunks/fixture.ts';

let fx: Fixture;
let worker: PgBoss; // the worker's queue: the sweep sends through it, and the tests fetch from it
beforeAll(async () => {
  fx = await setup();
  worker = await fx.queue('worker');
});
afterAll(() => fx?.close());

const ZERO = {
  memories: 0,
  sources: 0,
  forgotten: 0,
  chunks: 0,
  evidence: 0,
  extractions: 0,
  fileVersions: 0,
  improvements: 0,
  descriptions: 0,
  skillVersions: 0,
  messages: 0,
};
const one = async <T>(query: SQL) => (await fx.admin.execute(query))[0] as T;
const encrypt = (workspaceId: string, column: string, id: string, text: string) =>
  fx.admin.transaction(async (tx) =>
    Buffer.from(await encryptField(tx, fx.ctx, workspaceId, column, id, text)),
  );
/** An erasure as requestErasure leaves it, asked for `minutes` ago, whose job was never sent. */
const ask = async (term: string, minutes: number, workspaceId = fx.kenso) => {
  const id = randomUUID();
  const termEnc = await encrypt(workspaceId, 'erasures.term_enc', id, term);
  await fx.admin.execute(sql`
    insert into erasures (id, workspace_id, requested_by, term_kind, term_enc, created_at)
    values (${id}, ${workspaceId}, ${fx.a}, 'name', ${termEnc}, now() - make_interval(mins => ${minutes}))`);
  return id;
};
const sweep = () => sweepIndex({ ...fx.deps, queue: worker });
/** The states of the erasure jobs pg-boss holds for one erasure, oldest first. */
const jobsOf = async (erasureId: string) =>
  (
    await fx.admin.execute<{ state: string }>(sql`
      select state from pgboss.job
       where name = ${QUEUES.erasure} and data ->> 'erasureId' = ${erasureId}
       order by created_on, id`)
  ).map((job) => job.state);
const loseJobsOf = (erasureId: string) =>
  fx.admin.execute(sql`
    delete from pgboss.job where name = ${QUEUES.erasure} and data ->> 'erasureId' = ${erasureId}`);
const rowOf = (id: string) =>
  one<{
    state: string;
    term_enc: Buffer | null;
    counts: unknown;
    finished_at: Date | null;
    resends: number;
  }>(sql`select state, term_enc, counts, finished_at, resends from erasures where id = ${id}`);
const runsOf = async (id: string) =>
  (
    await one<{ n: number }>(
      sql`select count(*)::int as n from audit_events where action = 'erasure.run' and resource_id = ${id}`,
    )
  ).n;
const memoryLeft = async (id: string) =>
  (await one<{ n: number }>(sql`select count(*)::int as n from memories where id = ${id}`)).n === 1;
/** Fetches the erasure jobs as the worker does and runs each, until none waits. */
const drain = async () => {
  for (;;) {
    const [job] = await worker.fetch<ErasureJob>(QUEUES.erasure);
    if (!job) return;
    await runErasure(fx.deps, job.data);
    await worker.complete(QUEUES.erasure, job.id);
  }
};

describe('the sweep and erasures whose job is gone', () => {
  it('sends the job again of a queued erasure whose job was never sent, 15 minutes after it was asked for, once', async () => {
    const memory = await fx.addMemory('Nora Quinn approves the budget.', null, 'accepted');
    const fresh = await ask('Nora Quinn', 5);
    const lost = await ask('Nora Quinn', 16);

    await sweep();
    await sweep(); // its job waits now: not sent twice

    expect(await jobsOf(fresh)).toEqual([]);
    expect(await jobsOf(lost)).toEqual(['created']);
    await drain();
    expect(await rowOf(lost)).toMatchObject({
      state: 'done',
      term_enc: null,
      counts: { ...ZERO, memories: 1 },
    });
    expect(await memoryLeft(memory)).toBe(false);
    await fx.admin.execute(sql`delete from erasures where id = ${fresh}`);
  });

  it('sends the job again of a running erasure whose job failed, and that job resumes with its term and its counts', async () => {
    const memory = await fx.addMemory('Owen Price signs the order.', null, 'accepted');
    const id = await ask('Owen Price', 20);
    // A worker killed during the job's last attempt: running, two sources counted, and pg-boss
    // has failed the job.
    await fx.admin.execute(sql`
      update erasures set state = 'running', counts = ${JSON.stringify({ ...ZERO, sources: 2 })}::jsonb
       where id = ${id}`);
    const job = await worker.send(QUEUES.erasure, { workspaceId: fx.kenso, erasureId: id });
    await fx.admin.execute(sql`update pgboss.job set state = 'failed' where id = ${job}`);

    await sweep();

    expect(await jobsOf(id)).toEqual(['failed', 'created']);
    await drain();
    expect(await rowOf(id)).toMatchObject({
      state: 'done',
      term_enc: null,
      counts: { ...ZERO, sources: 2, memories: 1 },
    });
    expect(await memoryLeft(memory)).toBe(false);
  });

  it('leaves an erasure whose job waits, retries or runs, however long ago it was asked for', async () => {
    const ids: string[] = [];
    for (const state of ['created', 'retry', 'active']) {
      const id = await ask('Pia Lund', 90);
      await fx.admin.execute(sql`update erasures set state = 'running' where id = ${id}`);
      const job = await worker.send(QUEUES.erasure, { workspaceId: fx.kenso, erasureId: id });
      await fx.admin.execute(
        sql`update pgboss.job set state = ${state}::pgboss.job_state where id = ${job}`,
      );
      ids.push(id);
    }

    await sweep();

    for (const id of ids) {
      expect(await jobsOf(id)).toHaveLength(1);
      expect(await rowOf(id)).toMatchObject({ state: 'running', resends: 0 });
      expect(await runsOf(id)).toBe(0);
      await loseJobsOf(id);
      await fx.admin.execute(sql`delete from erasures where id = ${id}`);
    }
  });

  it('sends a lost job again three times, however close together the sweeps, and ends the erasure failed with its counts at the fourth loss', async () => {
    const id = await ask('Quin Moss', 16);
    await fx.admin.execute(sql`
      update erasures set state = 'running', counts = ${JSON.stringify({ ...ZERO, sources: 1 })}::jsonb
       where id = ${id}`);
    for (const resends of [1, 2, 3]) {
      await sweep();
      expect(await jobsOf(id)).toEqual(['created']);
      expect(await rowOf(id)).toMatchObject({ state: 'running', resends });
      await loseJobsOf(id); // lost again: a worker hard-killed during a deploy
    }

    await sweep();

    expect(await jobsOf(id)).toEqual([]);
    expect(await rowOf(id)).toMatchObject({
      state: 'failed',
      term_enc: null,
      counts: { ...ZERO, sources: 1 },
      resends: 3,
    });
    await sweep(); // ended: one erasure.run
    expect(await runsOf(id)).toBe(1);
  });

  it('sends the job again of an erasure asked for over an hour ago that no sweep saw, rather than ending it failed', async () => {
    const memory = await fx.addMemory('Tess Vale owns the budget.', null, 'accepted');
    const never = await ask('Tess Vale', 61); // queued, its job never sent, no sweep since

    await sweep();

    expect(await jobsOf(never)).toEqual(['created']);
    expect(await rowOf(never)).toMatchObject({ state: 'queued', resends: 1 });
    expect(await runsOf(never)).toBe(0);
    await drain();
    expect(await rowOf(never)).toMatchObject({
      state: 'done',
      term_enc: null,
      counts: { ...ZERO, memories: 1 },
    });
    expect(await memoryLeft(memory)).toBe(false);
  });

  it('never touches an erasure that ended', async () => {
    const ended: string[] = [];
    for (const state of ['done', 'failed']) {
      const id = await ask('Rae Holt', 120);
      await fx.admin.execute(sql`
        update erasures set state = ${state}, term_enc = null, finished_at = now() - interval '1 hour',
               counts = ${JSON.stringify(ZERO)}::jsonb
         where id = ${id}`);
      ended.push(id);
    }
    const before = await Promise.all(ended.map(rowOf));

    await sweep();

    expect(await Promise.all(ended.map(rowOf))).toEqual(before);
    for (const id of ended) {
      expect(await jobsOf(id)).toEqual([]);
      expect(await runsOf(id)).toBe(0);
    }
  });
});

describe('a run that fails midway', () => {
  // Last: it revokes the other workspace's key for good.
  it('leaves all eleven counts on the row, so an erasure the key revoke ends reads back whole', async () => {
    // The first file page masks the version and saves its count; the folder description after
    // it does not open (sealed for another row id), so the run throws there.
    await putFile(fx.ctx, fx.asAInOther, {
      path: 'notes/sol.md',
      body: 'Sol Ivers owns the rollout.',
      baseVersion: 0,
    });
    const folder = (
      await one<{ id: string }>(
        sql`select id from nodes where workspace_id = ${fx.other} and path = 'notes'`,
      )
    ).id;
    const sealed = await encrypt(fx.other, 'node_meta.description_enc', randomUUID(), 'Notes');
    await fx.admin.execute(sql`
      insert into node_meta (node_id, workspace_id, description_enc, updated_by)
      values (${folder}, ${fx.other}, ${sealed}, ${fx.a})`);
    const id = await ask('Sol Ivers', 0, fx.other);

    await expect(runErasure(fx.deps, { workspaceId: fx.other, erasureId: id })).rejects.toThrow();

    expect(await rowOf(id)).toMatchObject({
      state: 'running',
      counts: { ...ZERO, fileVersions: 1 },
    });
    // A key revoke ends every erasure still queued or running failed, with the counts on its row.
    await fx.admin.execute(
      sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.other}`,
    );
    await deleteSearchData(fx.deps.db, fx.other);
    await fx.admin.execute(sql`
      update workspace_members set role = 'admin'
       where workspace_id = ${fx.other} and principal_id = ${fx.a}`);
    const read = await getErasure(fx.ctx, { ...fx.asAInOther, role: 'admin' }, id);
    expect(read).toMatchObject({ state: 'failed', counts: { ...ZERO, fileVersions: 1 } });
  });
});
