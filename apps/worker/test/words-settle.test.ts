// DEV-35179: the words-settle job as the worker runs it. New chunks put their words on a list beside each
// index of words, which every search of that index then reads whole. The job empties the lists.
import { randomUUID } from 'node:crypto';
import { loadEnv, QUEUE_POLICIES, QUEUES } from '@onebrain/core';
import type { Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { settleWords, type WorkerDeps } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { jobs } from '../src/jobs/index.ts';

const handle = jobs[QUEUES.wordsSettle];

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
  // Nothing else may empty a list meanwhile.
  await admin.execute(sql`alter table chunks set (autovacuum_enabled = off)`);
  await admin.execute(sql`create index chunks_search_sample_idx on chunks using gin (search)
    where id < '10000000-0000-0000-0000-000000000000'`);
}, 120_000);
afterAll(() => database?.drop());

/** Chunks with words of their own, half of them in the sample's sixteenth. */
const write = (count: number) =>
  admin.execute(sql`
    insert into chunks (id, workspace_id, owner_kind, owner_id, ordinal, text_enc, search)
    select overlay(gen_random_uuid()::text placing case i % 2 when 0 then '0' else 'f' end from 1 for 1)::uuid,
           ${workspaceId}, 'memory', ${randomUUID()}, i, '\\x00',
           to_tsvector('simple', (select string_agg('w' || i || 'x' || j, ' ') from generate_series(1, 30) j))
      from generate_series(1, ${count}) i`);

it('is wired as a queue of its own, one job at a time', () => {
  expect(jobs[QUEUES.wordsSettle]).toBe(handle);
  expect(QUEUE_POLICIES[QUEUES.wordsSettle]).toBe('exclusive');
});

it('refuses a payload that is not empty', async () => {
  await expect(handle(deps, { workspaceId })).rejects.toThrow();
});

it('empties the list of each index of words, and finds none the next time', async () => {
  await settleWords(deps);
  await write(400);
  await handle(deps, {});
  const [left] = await admin.execute<{ whole: string; sample: string }>(sql`
    select gin_clean_pending_list('chunks_search_idx') as whole,
           gin_clean_pending_list('chunks_search_sample_idx') as sample`);
  expect(left).toEqual({ whole: '0', sample: '0' });
  // It says how many pages waited: of both indexes.
  await write(400);
  const [whole] = await admin.execute<{ pages: string }>(
    sql`select gin_clean_pending_list('chunks_search_idx') as pages`,
  );
  expect(Number(whole?.pages)).toBeGreaterThan(0);
  expect(await settleWords(deps)).toBeGreaterThan(0); // the sample's
  expect(await settleWords(deps)).toBe(0);
});

it('leaves an index that is still being built alone', async () => {
  const valid = (is: boolean) =>
    admin.execute(sql`update pg_index set indisvalid = ${is}
      where indexrelid = 'chunks_search_sample_idx'::regclass`);
  await settleWords(deps);
  await write(400);
  await valid(false);
  await settleWords(deps);
  await valid(true);
  expect(await settleWords(deps)).toBeGreaterThan(0);
});

it('runs for the worker alone', async () => {
  const [row] = await admin.execute(sql`
    select has_function_privilege('onebrain_worker', f, 'execute') as worker,
           has_function_privilege('onebrain_app', f, 'execute') as app,
           has_function_privilege('onebrain_loop', f, 'execute') as loop,
           has_function_privilege('public', f, 'execute') as open
      from (values ('words_settle()')) v(f)`);
  expect(row).toEqual({ worker: true, app: false, loop: false, open: false });
});
