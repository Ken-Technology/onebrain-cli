// Cloud task 03 (DEV-20381): what drizzle/0031_cloud_transcripts.sql holds. The transcript
// columns, all nullable, content_enc nullable, the keep time's default and range on workspaces,
// and the model_usage job-kind check that takes summarize, added NOT VALID.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Caller, Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

let database: TestDatabase;
let admin: Sql;
let a: Caller;

beforeAll(async () => {
  database = await createTestDatabase();
  const db = database.connect('admin');
  admin = db.$client;
  a = await seed(db, 'a');
}, 60_000);
afterAll(() => database?.drop());

/** 'ok', or the SQLSTATE the statement failed with. */
const outcome = async (run: Promise<unknown>) => {
  try {
    await run;
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code;
  }
};

const COLUMNS: Record<string, string> = {
  'source_items.content_blob': 'uuid',
  'source_items.content_bytes': 'integer',
  'source_items.content_enc': 'bytea',
  'source_items.content_removed_at': 'timestamp with time zone',
  'source_items.summary_at': 'timestamp with time zone',
  'source_items.summary_enc': 'bytea',
  'workspace_keys.recovery_wrapped_key': 'bytea',
  'workspaces.transcript_expire_started_at': 'timestamp with time zone',
  'workspaces.transcript_retention_changed_at': 'timestamp with time zone',
  'workspaces.transcript_retention_days': 'integer',
};

it('adds the transcript columns, every one nullable, and lets content_enc be null', async () => {
  const rows = await admin<{ name: string; type: string; nullable: string }[]>`
    select table_name || '.' || column_name as name, data_type as type, is_nullable as nullable
      from information_schema.columns
     where table_schema = 'public'
       and table_name || '.' || column_name = any(${Object.keys(COLUMNS)}::text[])
     order by 1`;
  expect(Object.fromEntries(rows.map((row) => [row.name, row.type]))).toEqual(COLUMNS);
  expect(rows.filter((row) => row.nullable !== 'YES')).toEqual([]);
  const stored = admin`
    insert into source_items (workspace_id, kind, owner_principal_id, content_enc, content_hash,
                              content_blob, content_bytes)
    values (${a.workspaceId}, 'session', ${a.principalId}, null, ${randomUUID()},
            ${randomUUID()}, 1200)`;
  expect(await outcome(stored)).toBe('ok');
});

it('keeps transcripts 180 days by default, and takes 30 to 3,650 days or null', async () => {
  const [row] = await admin<{ days: number | null }[]>`
    select transcript_retention_days as days from workspaces where id = ${a.workspaceId}`;
  expect(row?.days).toBe(180);
  const set = (days: number | null) =>
    outcome(admin`
      update workspaces set transcript_retention_days = ${days} where id = ${a.workspaceId}`);
  expect([await set(30), await set(3650), await set(null), await set(29), await set(3651)]).toEqual(
    ['ok', 'ok', 'ok', '23514', '23514'],
  );
});

it('meters summarize in model_usage, under a check added NOT VALID', async () => {
  const [check] = await admin<{ valid: boolean }[]>`
    select convalidated as valid from pg_constraint where conname = 'model_usage_job_kind_check'`;
  expect(check?.valid).toBe(false);
  const usage = (kind: string) =>
    outcome(admin`
      insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens,
                               output_tokens, cost_microusd)
      values (${a.workspaceId}, ${kind}, 'e', 'm', 1, 1, 1, 1)`);
  expect([await usage('summarize'), await usage('nope')]).toEqual(['ok', '23514']);
});
