// DEV-20542: the memory-counts job as the worker runs it: it fills the counts of a workspace that
// held memories before the count triggers existed, stops at once when its signal is aborted, and
// has a handler, a schedule slot and one job at a time like every scheduled job.
import { randomUUID } from 'node:crypto';
import { loadEnv, QUEUE_POLICIES, QUEUES } from '@onebrain/core';
import type { Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import type { WorkerDeps } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { jobs } from '../src/jobs/index.ts';

const handle = jobs[QUEUES.memoryCounts];

let database: TestDatabase;
let admin: Db;
let deps: WorkerDeps;
let workspaceId: string;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  deps = { db: database.connect('worker'), keys: {} as WorkerDeps['keys'], env: loadEnv({}) };
  const [org] = await admin.execute<{ id: string }>(
    sql`insert into organizations (name, region) values ('Test', 'eu') returning id`,
  );
  const [ws] = await admin.execute<{ id: string }>(
    sql`insert into workspaces (organization_id, name, slug) values (${org?.id}, 'kenso', 'kenso') returning id`,
  );
  workspaceId = ws?.id as string;
  const [person] = await admin.execute<{ id: string }>(
    sql`insert into principals (kind, display_name, email) values ('user', 'a@test', 'a@test') returning id`,
  );
  // Three memories from before the triggers, and the fill row the deploy leaves for the workspace.
  await admin.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`);
    for (let i = 0; i < 3; i++) {
      await tx.execute(sql`
        insert into memories (workspace_id, owner_principal_id, text_enc, author_principal_id, dedupe_key, status)
        values (${workspaceId}, ${person?.id}, '\\x00', ${person?.id}, ${randomUUID()}, 'accepted')`);
    }
  });
  await admin.execute(sql`insert into memory_count_fills (workspace_id) values (${workspaceId})`);
}, 120_000);
afterAll(() => database?.drop());

const counted = async () =>
  (
    await admin.execute<{ n: number }>(sql`
      select coalesce(sum(count), 0)::int as n from memory_counts where workspace_id = ${workspaceId}`)
  )[0]?.n;

describe('the memory-counts job', () => {
  it('is wired as a queue of its own, one job at a time', () => {
    expect(jobs[QUEUES.memoryCounts]).toBe(handle);
    expect(QUEUE_POLICIES[QUEUES.memoryCounts]).toBe('exclusive');
  });

  it('refuses a payload that is not empty', async () => {
    await expect(handle(deps, { workspaceId })).rejects.toThrow();
  });

  it('counts nothing once its signal is aborted, then fills the workspace', async () => {
    const stopped = new AbortController();
    stopped.abort();
    await handle(deps, {}, stopped.signal);
    expect(await counted()).toBe(0);

    await handle(deps, {});
    expect(await counted()).toBe(3);
    const [fill] = await admin.execute<{ done: boolean }>(
      sql`select done_at is not null as done from memory_count_fills where workspace_id = ${workspaceId}`,
    );
    expect(fill?.done).toBe(true);
    // Again: nothing left to do.
    await handle(deps, {});
    expect(await counted()).toBe(3);
  });
});
