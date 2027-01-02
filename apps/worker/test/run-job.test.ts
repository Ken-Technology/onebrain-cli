// Task 33 (cloud, DEV-20381): deploy/run-job.ts sends one job of five scheduled or loop queues now,
// for an operator, and refuses any other; the worker runs it. Also as an admin that is not a
// superuser, as a cloud's database service gives one (task 11).
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { FRESH_SUMMARY_PRIORITY } from '@onebrain/core';
import { closeDb, createDb, type Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase, testServerUrl } from '@onebrain/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseRunJob, RUN_JOB_QUEUES, runJob } from '../../../deploy/run-job.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SCRIPT = 'deploy/run-job.ts';
const ws = randomUUID();
const src = randomUUID();

/** The script as an operator runs it, from the repository root. */
const cli = (args: string[], databaseUrl?: string) =>
  spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...(databaseUrl ? { DATABASE_URL: databaseUrl } : {}) },
    timeout: 60_000,
  });

describe('parseRunJob', () => {
  it('takes the five queues, and both ids for loop-summarize only', () => {
    expect(RUN_JOB_QUEUES).toEqual([
      'transcript-expire',
      'transcripts-move',
      'transcripts-sweep',
      'audit-anchor',
      'loop-summarize',
    ]);
    for (const queue of RUN_JOB_QUEUES.filter((name) => name !== 'loop-summarize')) {
      expect(parseRunJob([queue])).toEqual({ queue });
    }
    expect(parseRunJob(['loop-summarize', '--workspace', ws, '--source', src])).toEqual({
      queue: 'loop-summarize',
      workspaceId: ws,
      sourceId: src,
    });
  });

  it('refuses any other queue, missing or extra ids, and anything else on the line', () => {
    for (const args of [
      [],
      ['rebuild-index'],
      ['erasure', '--workspace', ws],
      ['loop-summarize'],
      ['loop-summarize', '--workspace', ws],
      ['loop-summarize', '--workspace', ws, '--source', 'not-an-id'],
      ['transcript-expire', '--workspace', ws],
      ['transcript-expire', 'audit-anchor'],
      ['audit-anchor', '--force'],
    ]) {
      expect(parseRunJob(args)).toBeNull();
    }
  });
});

describe('deploy/run-job.ts', () => {
  let database: TestDatabase;
  let admin: Db;
  let server: Db; // the test server's own admin, which makes and drops the role below
  const role = `ob_run_job_${randomBytes(4).toString('hex')}`;
  const password = randomBytes(12).toString('hex');

  beforeAll(async () => {
    database = await createTestDatabase();
    admin = database.connect('admin');
    server = createDb(testServerUrl(), { max: 1 });
  });
  afterAll(async () => {
    await server?.$client.unsafe(`drop role if exists ${role}`);
    if (server) await closeDb(server);
    await database?.drop();
  });

  const jobs = async (name: string) =>
    (
      await admin.$client<{ data: unknown; priority: number; singleton_key: string | null }[]>`
        select data, priority, singleton_key from pgboss.job where name = ${name}
         order by created_on`
    ).map((row) => ({ ...row }));

  it('prints the usage with the queues it takes and exits 2 for any other, before it connects', () => {
    for (const args of [['rebuild-index'], ['loop-summarize'], []]) {
      const run = cli(args);
      expect(run.status).toBe(2);
      expect(run.stderr).toContain('Usage: node deploy/run-job.ts <queue>');
      expect(run.stderr).toContain(RUN_JOB_QUEUES.join(', '));
      expect(run.stdout).toBe('');
    }
  });

  it('sends one job of each queue it takes, with no ids where the queue takes none', async () => {
    for (const queue of ['transcript-expire', 'transcripts-move', 'transcripts-sweep'] as const) {
      expect(await runJob(database.url, { queue })).toEqual(expect.any(String));
      expect(await jobs(queue)).toEqual([{ data: {}, priority: 0, singleton_key: null }]);
    }
    const run = cli(['audit-anchor'], database.url);
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/^Sent audit-anchor job [0-9a-f-]{36}\n$/);
    expect(await jobs('audit-anchor')).toEqual([{ data: {}, priority: 0, singleton_key: null }]);
  });

  it("sends loop-summarize with the source id as its key and a fresh session's priority, once while it waits", async () => {
    const args = ['loop-summarize', '--workspace', ws, '--source', src];
    const first = cli(args, database.url);
    expect(first.status).toBe(0);
    expect(first.stdout).toMatch(/^Sent loop-summarize job [0-9a-f-]{36}\n$/);
    const again = cli(args, database.url);
    expect(again.status).toBe(0);
    expect(again.stdout).toBe('A loop-summarize job already waits: nothing was sent\n');
    expect(await jobs('loop-summarize')).toEqual([
      {
        data: { workspaceId: ws, sourceId: src },
        priority: FRESH_SUMMARY_PRIORITY,
        singleton_key: src,
      },
    ]);
  });

  it('sends as an admin that is not a superuser and holds the owner role as the migrate step grants it', async () => {
    // A database service's admin (task 11): no superuser; the migrate step grants it
    // onebrain_owner with INHERIT and SET, and onebrain_owner owns pgboss.
    await server.$client.unsafe(`create role ${role} login nosuperuser password '${password}'`);
    await server.$client.unsafe(`grant onebrain_owner to ${role} with inherit true, set true`);
    const url = new URL(database.url);
    url.username = role;
    url.password = password;
    const sender = createDb(url.href, { max: 1 });
    try {
      const [me] = await sender.$client`select rolsuper from pg_roles where rolname = current_user`;
      expect(me?.rolsuper).toBe(false);
    } finally {
      await closeDb(sender);
    }
    const before = (await jobs('transcript-expire')).length;
    expect(await runJob(url.href, { queue: 'transcript-expire' })).toEqual(expect.any(String));
    expect(await jobs('transcript-expire')).toHaveLength(before + 1);
  });
});
