// The S-tier tables (drizzle/0011_stier_tables.sql), their policies (sql/110-stier-tables.sql),
// what a delete takes with it (sql/111-stier-lifecycle.sql) and the workspace functions
// (sql/112-stier-workspaces.sql): what the migration holds, what each table refuses, who may read
// and write each row, and that a purge, a key revoke and a workspace delete still work.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Db,
  DROP_REASONS,
  MODEL_JOB_KINDS,
  type Tx,
  USAGE_EVENTS,
  withLoop,
  withPrincipal,
  withWorkspaceWorker,
} from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const NEW_TABLES = [
  'dream_runs',
  'erasures',
  'item_usage',
  'memory_links',
  'quality_daily',
  'quality_samples',
  'usage_events',
];
// Every column 0011 adds to an older table, with the type information_schema gives it.
const ADDED: Record<string, string> = {
  'chunks.context_version': 'integer',
  'improvements.applied_version': 'integer',
  'improvements.deferred_reason': 'text',
  'improvements.drop_reason': 'text',
  'improvements.gate_attempts': 'integer',
  'improvements.gated_at': 'timestamp with time zone',
  'improvements.origin': 'text',
  'improvements.revert_reason': 'text',
  'improvements.reverted_at': 'timestamp with time zone',
  'improvements.reverted_by': 'uuid',
  'improvements.verifier_confidence': 'real',
  'memories.archived_at': 'timestamp with time zone',
  'memories.prior_status': 'text',
  'memories.source_tier': 'integer',
  'memories.time_checked_at': 'timestamp with time zone',
  'memories.verified_at': 'timestamp with time zone',
  'memories.verifier_confidence': 'real',
  'memories.verify_state': 'text',
  'memory_targets.fixed_at': 'timestamp with time zone',
  'source_items.batch_id': 'uuid',
  'workspaces.global_paths': 'ARRAY',
};
const DENIED = '42501'; // permission denied, and a row the policy's with check refuses
const CHECK = '23514';
const UNIQUE = '23505';
const FOREIGN = '23503';
const FORBIDDEN = 'OB403';

let database: TestDatabase;
let admin: Db;
let app: Db;
let worker: Db;
let loop: Db;
let a: Caller; // the admin of workspace a
let editor: Caller; // an editor of a
let viewer: Caller; // a viewer of a
let b: Caller; // the admin of another workspace
let agentA: string; // a's one-brain agent
// name -> id in workspace a (and m-b in b): a node by its path, a memory or an improvement by name.
const ids = new Map<string, string>();
const at = (name: string) => ids.get(name) as string;
const nameOf = (id: string) => [...ids].find(([, value]) => value === id)?.[0] ?? id;

/** 'ok', or the SQLSTATE the statement failed with. */
const outcome = async (run: Promise<unknown>) => {
  try {
    await run;
    return 'ok';
  } catch (error) {
    return ((error as { cause?: { code?: string } }).cause ?? (error as { code?: string })).code;
  }
};
const as = <T>(caller: Caller, run: (tx: Tx) => Promise<T>) => withPrincipal(app, caller, run);
const asWorker = <T>(run: (tx: Tx) => Promise<T>) =>
  withWorkspaceWorker(worker, a.workspaceId, run);
const asLoop = <T>(run: (tx: Tx, agentId: string) => Promise<T>) =>
  withLoop(loop, a.workspaceId, run);
/** What one statement does for whoever sends it: 'ok' or its SQLSTATE. */
const tried = (caller: Caller, statement: ReturnType<typeof sql>) =>
  outcome(as(caller, (tx) => tx.execute(statement)));
const workerTried = (statement: ReturnType<typeof sql>) =>
  outcome(asWorker((tx) => tx.execute(statement)));
const loopTried = (statement: ReturnType<typeof sql>) =>
  outcome(asLoop((tx) => tx.execute(statement)));
/** The names in `column` of the rows `caller` sees in `table`, sorted. No join: it would hide a leak. */
const seen = async (caller: Caller, table: string, column: string, none = 'none') => {
  const rows = await as(caller, (tx) =>
    tx.execute<{ id: string | null }>(
      sql`select ${sql.identifier(column)} as id from ${sql.identifier(table)}`,
    ),
  );
  return rows.map((row) => (row.id === null ? none : nameOf(row.id))).sort();
};

const member = async (name: string, role: 'editor' | 'viewer'): Promise<Caller> => {
  const [user] = await admin.$client`
    insert into principals (kind, display_name, email)
    values ('user', ${name}, ${`${name}@test`}) returning id`;
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${a.workspaceId}, ${user?.id}, ${role})`;
  return {
    ...a,
    principalId: user?.id,
    actsAs: user?.id,
    displayName: name,
    email: `${name}@test`,
    role,
  };
};
/** A node written as the superuser, in agreement with its parent (path, ancestors). */
const node = async (
  kind: 'folder' | 'file',
  path: string,
  access: 'open' | 'restricted' | null = null,
) => {
  const parts = path.split('/');
  const parent = parts.length > 1 ? at(parts.slice(0, -1).join('/')) : null;
  const [row] = await admin.$client`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, access, current_version)
    values (${a.workspaceId}, ${parent}, ${kind}, ${parts.at(-1) as string}, ${path},
            ${parent ? `{${parent}}` : '{}'}::uuid[], ${a.principalId}, ${access}, ${kind === 'file' ? 1 : null})
    returning id`;
  ids.set(path, row?.id);
};
/** A memory in a folder (by path) or private to a person, written as the superuser. */
const memory = async (name: string, place: { folder?: string; owner?: string }, of: Caller = a) => {
  const [row] = await admin.$client`
    insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc,
                          author_principal_id, dedupe_key)
    values (${of.workspaceId}, ${place.folder ? at(place.folder) : null}, ${place.owner ?? null},
            '\\x00', ${of.principalId}, ${randomUUID()})
    returning id`;
  ids.set(name, row?.id);
};
const improvement = async (name: string, path: string) => {
  const [row] = await admin.$client`
    insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc,
                              new_body_enc, proposed_by)
    values (${a.workspaceId}, ${at(path)}, 1, '\\x00', '\\x00', '\\x00', ${a.principalId})
    returning id`;
  ids.set(name, row?.id);
};
// Rows of the new tables, written as the superuser.
const usage = (item: string, kind = 'memory', workspaceId = a.workspaceId) => admin.$client`
  insert into item_usage (workspace_id, item_kind, item_id, reads)
  values (${workspaceId}, ${kind}, ${at(item)}, 1)`;
const event = (item: string, kind = 'memory') => admin.$client`
  insert into usage_events (workspace_id, item_kind, item_id, principal_id, event)
  values (${a.workspaceId}, ${kind}, ${at(item)}, ${a.principalId}, 'read')`;
const link = (one: string, two: string, type = 'duplicate') => {
  const [lo, hi] = [at(one), at(two)].sort(); // memory_id < other_id
  return admin.$client`
    insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
    values (${a.workspaceId}, ${lo as string}, ${hi as string}, ${type}, ${a.principalId})`;
};
const run = (place: { folder?: string; owner?: string }) => admin.$client`
  insert into dream_runs (workspace_id, folder_node_id, owner_principal_id)
  values (${a.workspaceId}, ${place.folder ? at(place.folder) : null}, ${place.owner ?? null})`;
const sample = (item: string, kind = 'memory', folder: string | null = null) => admin.$client`
  insert into quality_samples (workspace_id, item_kind, item_id, folder_node_id, label, writer_kind, endpoint)
  values (${a.workspaceId}, ${kind}, ${at(item)}, ${folder ? at(folder) : null}, 'right', 'agent', 'fake')`;
const daily = (metric: string, folder: string | null) => admin.$client`
  insert into quality_daily (workspace_id, day, metric, folder_node_id, numerator, denominator)
  values (${a.workspaceId}, '2026-11-20', ${metric}, ${folder ? at(folder) : null}, 1, 2)`;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  worker = database.connect('worker');
  loop = database.connect('loop');
  a = await seed(admin, 'a');
  b = await seed(admin, 'b');
  editor = await member('ed', 'editor');
  viewer = await member('vi', 'viewer');
  await admin.$client`
    insert into workspace_keys (workspace_id, wrapped_key, key_ref)
    values (${a.workspaceId}, '\\x00', 'test')`;
  const [agent] = await as(a, (tx) =>
    tx.execute<{ id: string }>(sql`select ensure_loop_agent() as id`),
  );
  agentA = agent?.id as string;

  await node('folder', 'handbook', 'open');
  await node('file', 'handbook/pto.md');
  await node('folder', 'secret', 'restricted'); // the admin alone
  await node('file', 'secret/plan.md');
  await node('folder', 'old', 'open'); // deleted, then purged, below
  await node('file', 'old/a.md');
  await memory('m-open', { folder: 'handbook' });
  await memory('m-open-2', { folder: 'handbook' });
  await memory('m-secret', { folder: 'secret' });
  await memory('m-private', { owner: editor.principalId });
  await memory('m-old', { folder: 'old' });
  await memory('m-b', { owner: b.principalId }, b);
  await improvement('i-open', 'handbook/pto.md');

  for (const name of ['m-open', 'm-secret', 'm-private']) await usage(name);
  for (const path of ['handbook/pto.md', 'secret/plan.md']) await usage(path, 'file');
  await usage('m-b', 'memory', b.workspaceId);
  await link('m-open', 'm-open-2');
  await link('m-open', 'm-secret', 'contradicts');
  await run({ folder: 'handbook' });
  await run({ folder: 'secret' });
  await run({ owner: editor.principalId });
  await sample('m-open', 'memory', 'handbook');
  await sample('m-secret', 'memory', 'secret');
  await sample('i-open', 'improvement', 'handbook');
  await daily('hit', null);
  await daily('junk', 'handbook');
  await daily('junk', 'secret');
  for (const path of ['handbook/pto.md', 'secret/plan.md']) {
    await admin.$client`
      insert into node_meta (node_id, workspace_id, review_by, updated_by)
      values (${at(path)}, ${a.workspaceId}, '2026-12-01', ${a.principalId})`;
  }
});
afterAll(() => database?.drop());

describe('the migration', () => {
  const journal = JSON.parse(
    readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'),
  ) as { entries: { idx: number; tag: string }[] };
  const tag = journal.entries.find((entry) => entry.idx === 11)?.tag;

  it('holds the seven tables, 21 added columns, the widened checks and the dedupe index, and nothing else', () => {
    expect(tag).toBe('0011_stier_tables');
    const statements = readFileSync(new URL(`../drizzle/${tag}.sql`, import.meta.url), 'utf8')
      .split('--> statement-breakpoint')
      .map((statement) => statement.trim())
      .filter((statement) => statement !== '');
    const fresh = NEW_TABLES.join('|');
    const older = 'memories|improvements|memory_targets|chunks|workspaces|source_items';
    const widened =
      'memories_status_check|memories_kind_check|improvements_status_check|model_usage_job_kind_check';
    const added =
      'memories_source_tier_check|memories_verify_state_check|memories_prior_status_check|improvements_origin_check|improvements_drop_reason_check|improvements_deferred_reason_check|improvements_revert_reason_check';
    const type = 'integer|text|real|uuid|timestamp with time zone|text\\[\\]';
    const allowed = [
      new RegExp(`^CREATE TABLE "(${fresh})" \\(`),
      new RegExp(`^ALTER TABLE "(${fresh})" ADD CONSTRAINT "\\w+" FOREIGN KEY `),
      new RegExp(`^CREATE (UNIQUE )?INDEX "\\w+" ON "(${fresh})" `),
      // Nullable, no default: the statement ends right after the type.
      new RegExp(`^ALTER TABLE "(${older})" ADD COLUMN "\\w+" (${type});$`),
      /^ALTER TABLE "improvements" ADD COLUMN "gate_attempts" integer DEFAULT 0 NOT NULL;$/,
      /^CREATE INDEX "improvements_reverted_by_idx" ON "improvements" /,
      /^CREATE INDEX "source_items_batch_idx" ON "source_items" .* WHERE "batch_id" is not null;$/,
      // One live memory per key, and an archived memory is not live (store.ts findLive).
      /^DROP INDEX "memories_dedupe_idx";$/,
      /^CREATE UNIQUE INDEX "memories_dedupe_idx" ON "memories" USING btree \("workspace_id","dedupe_key"\) WHERE "valid_to" is null and "status" <> 'archived';$/,
      new RegExp(`^ALTER TABLE "\\w+" DROP CONSTRAINT "(${widened})";$`),
      new RegExp(`^ALTER TABLE "\\w+" ADD CONSTRAINT "(${widened}|${added})" CHECK \\(`),
    ];
    expect(statements.filter((s) => !allowed.some((pattern) => pattern.test(s)))).toEqual([]);
    const count = (pattern: RegExp) => statements.filter((s) => pattern.test(s)).length;
    expect(count(/^CREATE TABLE/)).toBe(7);
    expect(count(/ ADD COLUMN /)).toBe(21);
    expect(count(/ DROP CONSTRAINT /)).toBe(4);
    expect(count(/^ALTER TABLE "(memories|improvements|model_usage)" ADD CONSTRAINT/)).toBe(11);
  });

  it('adds 21 columns: every one nullable with no default, but the gate_attempts counter', async () => {
    const tables = [...new Set(Object.keys(ADDED).map((key) => key.split('.')[0] as string))];
    const columns = await admin.$client`
      select table_name || '.' || column_name as name, data_type, is_nullable, column_default
        from information_schema.columns
       where table_schema = 'public' and table_name in ${admin.$client(tables)}`;
    const found = columns.filter((column) => column.name in ADDED);
    expect(
      Object.fromEntries(found.map((column) => [column.name, column.data_type]).sort()),
    ).toEqual(ADDED);
    expect(
      found
        .filter((column) => column.is_nullable !== 'YES' || column.column_default !== null)
        .map((column) => ({ ...column })),
    ).toEqual([
      {
        name: 'improvements.gate_attempts',
        data_type: 'integer',
        is_nullable: 'NO',
        column_default: '0',
      },
    ]);
  });
});

describe('what the columns and tables refuse', () => {
  const memoryWith = (column: string, value: string | number) =>
    outcome(admin.$client`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key,
                            ${admin.$client(column)})
      values (${a.workspaceId}, ${at('handbook')}, '\\x00', ${a.principalId}, ${randomUUID()},
              ${value})`);
  const improvementWith = (column: string, value: string) =>
    outcome(admin.$client`
      insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc,
                                new_body_enc, proposed_by, ${admin.$client(column)})
      values (${a.workspaceId}, ${at('handbook/pto.md')}, 1, '\\x00', '\\x00', '\\x00',
              ${a.principalId}, ${value})`);

  it('memories: the new status, kinds, tiers and states, and no other value', async () => {
    for (const [column, value, expected] of [
      ['status', 'archived', 'ok'],
      ['status', 'bogus', CHECK],
      ['kind', 'event', 'ok'],
      ['kind', 'opinion', 'ok'],
      ['kind', 'correction', 'ok'],
      ['kind', 'bogus', CHECK],
      ['source_tier', 1, 'ok'],
      ['source_tier', 6, 'ok'],
      ['source_tier', 0, CHECK],
      ['source_tier', 7, CHECK],
      ['verify_state', 'no_evidence', 'ok'],
      ['verify_state', 'bogus', CHECK],
      ['prior_status', 'accepted', 'ok'],
      ['prior_status', 'bogus', CHECK],
    ] as const) {
      expect(await memoryWith(column, value), `${column} ${value}`).toBe(expected);
    }
  });

  it('memories: an archived memory gives its dedupe key up, a live one keeps it', async () => {
    const key = randomUUID();
    const withKey = (status: string) =>
      outcome(admin.$client`
        insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id,
                              dedupe_key, status)
        values (${a.workspaceId}, ${at('handbook')}, '\\x00', ${a.principalId}, ${key},
                ${status})`);
    expect(await withKey('archived')).toBe('ok');
    expect(await withKey('accepted')).toBe('ok'); // the same statement saved again, live
    expect(await withKey('unreviewed')).toBe(UNIQUE); // still one live memory per key
  });

  it('improvements: the new statuses, origins and reasons, and no other value', async () => {
    for (const [column, value, expected] of [
      ['status', 'deferred', 'ok'],
      ['status', 'dropped', 'ok'],
      ['status', 'bogus', CHECK],
      ['origin', 'revert', 'ok'],
      ['origin', 'bogus', CHECK],
      ['deferred_reason', 'uncalibrated', 'ok'],
      ['deferred_reason', 'bogus', CHECK],
      ['revert_reason', 'feedback', 'ok'],
      ['revert_reason', 'bogus', CHECK],
      ['drop_reason', 'bogus', CHECK],
    ] as const) {
      expect(await improvementWith(column, value), `${column} ${value}`).toBe(expected);
    }
    for (const reason of DROP_REASONS) {
      expect(await improvementWith('drop_reason', reason), reason).toBe('ok');
    }
  });

  it('model_usage: every job kind, and no other', async () => {
    const usageOf = (kind: string) =>
      outcome(admin.$client`
        insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens,
                                 output_tokens, cost_microusd)
        values (${a.workspaceId}, ${kind}, 'fake', 'fake-1', 1, 1, 1, 1)`);
    for (const kind of MODEL_JOB_KINDS) expect(await usageOf(kind), kind).toBe('ok');
    expect(await usageOf('bogus')).toBe(CHECK);
  });

  it('the seven tables', async () => {
    const ws = a.workspaceId;
    const me = a.principalId;
    const [lo, hi] = [at('m-open'), at('m-open-2')].sort() as [string, string];
    const eventOf = (kind: string, name: string) =>
      outcome(admin.$client`
        insert into usage_events (workspace_id, item_kind, item_id, principal_id, event)
        values (${ws}, ${kind}, ${at('m-open-2')}, ${me}, ${name})`);
    for (const name of USAGE_EVENTS) expect(await eventOf('memory', name), name).toBe('ok');
    expect(await eventOf('memory', 'opened')).toBe(CHECK);
    expect(await eventOf('folder', 'read')).toBe(CHECK);

    expect(await outcome(usage('m-open'))).toBe(UNIQUE);

    const linkOf = (one: string, two: string, type: string) =>
      outcome(admin.$client`
        insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
        values (${ws}, ${one}, ${two}, ${type}, ${me})`);
    expect(await linkOf(hi, lo, 'duplicate')).toBe(CHECK); // the smaller id comes first
    expect(await linkOf(lo, lo, 'duplicate')).toBe(CHECK);
    expect(await linkOf(lo, hi, 'related')).toBe(CHECK);
    expect(await linkOf(lo, hi, 'duplicate')).toBe(UNIQUE);
    const [x, y] = [at('m-open'), at('m-b')].sort() as [string, string];
    expect(await linkOf(x, y, 'duplicate')).toBe(FOREIGN); // m-b is another workspace's

    const runOf = (folder: string | null, owner: string | null, state = 'queued') =>
      outcome(admin.$client`
        insert into dream_runs (workspace_id, folder_node_id, owner_principal_id, state)
        values (${ws}, ${folder}, ${owner}, ${state})`);
    expect(await runOf(null, null)).toBe(CHECK); // exactly one place
    expect(await runOf(at('handbook'), me)).toBe(CHECK);
    expect(await runOf(at('handbook'), null, 'paused')).toBe(CHECK);

    const sampleOf = (kind: string, label: string, writer: string) =>
      outcome(admin.$client`
        insert into quality_samples (workspace_id, item_kind, item_id, label, writer_kind, endpoint)
        values (${ws}, ${kind}, ${randomUUID()}, ${label}, ${writer}, 'fake')`);
    expect(await sampleOf('file', 'right', 'agent')).toBe(CHECK);
    expect(await sampleOf('memory', 'fine', 'agent')).toBe(CHECK);
    expect(await sampleOf('memory', 'right', 'bot')).toBe(CHECK);
    expect(await outcome(sample('m-open'))).toBe(UNIQUE);

    expect(await outcome(daily('speed', null))).toBe(CHECK);
    expect(await outcome(daily('hit', null))).toBe(UNIQUE); // its nulls are not distinct

    const erasureOf = (kind: string, state: string) =>
      outcome(admin.$client`
        insert into erasures (workspace_id, requested_by, term_kind, state)
        values (${b.workspaceId}, ${b.principalId}, ${kind}, ${state})`);
    expect(await erasureOf('phone', 'queued')).toBe(CHECK);
    expect(await erasureOf('email', 'paused')).toBe(CHECK);
  });
});

describe('who reads and writes each table', () => {
  const useRow = (
    workspaceId: string,
    principalId: string,
    item = 'm-open',
    kind = 'memory',
  ) => sql`
    insert into usage_events (workspace_id, item_kind, item_id, principal_id, event)
    values (${workspaceId}, ${kind}, ${at(item)}, ${principalId}, 'shown')`;
  const count = (table: string) => (tx: Tx) =>
    tx.execute<{ n: number }>(sql`select count(*)::int as n from ${sql.identifier(table)}`);

  it('usage_events: a request records its own uses of what it can read, and reads none', async () => {
    expect(await tried(viewer, useRow(a.workspaceId, viewer.principalId))).toBe('ok');
    expect(await tried(viewer, useRow(a.workspaceId, editor.principalId))).toBe(DENIED);
    expect(await tried(viewer, useRow(b.workspaceId, viewer.principalId))).toBe(DENIED);
    // Only about an item the caller can read: a memory, or a file through its nodes.
    const { principalId: ed } = editor;
    expect(await tried(editor, useRow(a.workspaceId, ed, 'm-private'))).toBe('ok');
    expect(await tried(editor, useRow(a.workspaceId, ed, 'handbook/pto.md', 'file'))).toBe('ok');
    const vi = viewer.principalId;
    expect(await tried(viewer, useRow(a.workspaceId, vi, 'm-secret'))).toBe(DENIED);
    expect(await tried(viewer, useRow(a.workspaceId, vi, 'm-private'))).toBe(DENIED);
    expect(await tried(viewer, useRow(a.workspaceId, vi, 'secret/plan.md', 'file'))).toBe(DENIED);
    expect(await tried(a, useRow(a.workspaceId, a.principalId, 'm-b'))).toBe(DENIED);
    expect(await tried(viewer, sql`select 1 from usage_events`)).toBe(DENIED);
    expect(await tried(a, sql`update usage_events set rolled_at = now()`)).toBe(DENIED);
    expect(await tried(a, sql`delete from usage_events`)).toBe(DENIED);
  });

  it('usage_events: the worker reads, marks and removes; the loop reads and adds', async () => {
    expect(await workerTried(useRow(a.workspaceId, a.principalId))).toBe(DENIED);
    const marked = await asWorker((tx) =>
      tx.execute(
        sql`update usage_events set rolled_at = now() where principal_id = ${viewer.principalId} returning id`,
      ),
    );
    expect(marked).toHaveLength(1);
    const removed = await asWorker((tx) =>
      tx.execute(
        sql`delete from usage_events where principal_id = ${viewer.principalId} returning id`,
      ),
    );
    expect(removed).toHaveLength(1);
    const inB = await withWorkspaceWorker(worker, b.workspaceId, count('usage_events'));
    expect(inB[0]?.n).toBe(0); // its policy is the workspace wall

    expect(await loopTried(useRow(a.workspaceId, agentA))).toBe('ok');
    expect(await loopTried(useRow(b.workspaceId, agentA))).toBe(DENIED);
    expect((await asLoop(count('usage_events')))[0]?.n).toBeGreaterThan(0);
    expect(await loopTried(sql`update usage_events set rolled_at = now()`)).toBe(DENIED);
    expect(await loopTried(sql`delete from usage_events`)).toBe(DENIED);
  });

  it('item_usage: a member reads the counts of what they can read, and of nothing else', async () => {
    expect(await seen(viewer, 'item_usage', 'item_id')).toEqual(['handbook/pto.md', 'm-open']);
    expect(await seen(editor, 'item_usage', 'item_id')).toEqual([
      'handbook/pto.md',
      'm-open',
      'm-private',
    ]);
    expect(await seen(a, 'item_usage', 'item_id')).toEqual([
      'handbook/pto.md',
      'm-open',
      'm-secret',
      'secret/plan.md',
    ]);
    expect(await seen(b, 'item_usage', 'item_id')).toEqual(['m-b']);
    expect(
      await tried(
        a,
        sql`insert into item_usage (workspace_id, item_kind, item_id) values (${a.workspaceId}, 'memory', ${at('m-open-2')})`,
      ),
    ).toBe(DENIED);
    expect(await tried(a, sql`update item_usage set shown = 9`)).toBe(DENIED);
    expect(await tried(a, sql`delete from item_usage`)).toBe(DENIED);
  });

  it('item_usage: the worker writes the rollup, the loop only reads it', async () => {
    const upsert = sql`
      insert into item_usage (workspace_id, item_kind, item_id, shown)
      values (${a.workspaceId}, 'memory', ${at('m-open-2')}, 1)
      on conflict (workspace_id, item_kind, item_id)
      do update set shown = item_usage.shown + 1, updated_at = now()
      returning shown`;
    const shown = async () =>
      (await asWorker((tx) => tx.execute<{ shown: number }>(upsert)))[0]?.shown;
    expect(await shown()).toBe(1);
    expect(await shown()).toBe(2);
    expect(await workerTried(sql`delete from item_usage where item_id = ${at('m-open-2')}`)).toBe(
      'ok',
    );
    expect((await asLoop(count('item_usage')))[0]?.n).toBe(5);
    expect(await loopTried(sql`update item_usage set shown = 9`)).toBe(DENIED);
    expect(await loopTried(sql`delete from item_usage`)).toBe(DENIED);
  });

  const linkRow = (one: string, two: string, by: string) => {
    const [lo, hi] = [at(one), at(two)].sort() as [string, string];
    return sql`
      insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
      values (${a.workspaceId}, ${lo}, ${hi}, 'contradicts', ${by})`;
  };
  const links = async (caller: Caller) =>
    (
      await as(caller, (tx) =>
        tx.execute<{ memory_id: string; other_id: string }>(
          sql`select memory_id, other_id from memory_links`,
        ),
      )
    )
      .map((row) => [nameOf(row.memory_id), nameOf(row.other_id)].sort().join(' + '))
      .sort();

  it('memory_links: a member reads and adds a link only between two memories they can read', async () => {
    expect(await links(viewer)).toEqual(['m-open + m-open-2']);
    expect(await links(a)).toEqual(['m-open + m-open-2', 'm-open + m-secret']);
    expect(await tried(editor, linkRow('m-open-2', 'm-private', editor.principalId))).toBe('ok');
    expect(await links(editor)).toEqual(['m-open + m-open-2', 'm-open-2 + m-private']);
    expect(await links(viewer)).toEqual(['m-open + m-open-2']); // the private end hides the link
    expect(await tried(viewer, linkRow('m-open-2', 'm-secret', viewer.principalId))).toBe(DENIED);
    // Under someone else's name.
    expect(await tried(editor, linkRow('m-open', 'm-private', a.principalId))).toBe(DENIED);
    expect(await tried(a, sql`update memory_links set type = 'duplicate'`)).toBe(DENIED);
    expect(await tried(a, sql`delete from memory_links`)).toBe(DENIED);
  });

  it('memory_links: the loop adds and removes links; the worker reads them and writes none', async () => {
    expect(await loopTried(linkRow('m-open-2', 'm-secret', agentA))).toBe('ok');
    const removed = await asLoop((tx) =>
      tx.execute(sql`delete from memory_links where created_by = ${agentA} returning id`),
    );
    expect(removed).toHaveLength(1);
    expect(await loopTried(sql`update memory_links set type = 'duplicate'`)).toBe(DENIED);
    // The digest email (a worker job) lists contradictions: every link of the workspace.
    expect((await asWorker(count('memory_links')))[0]?.n).toBe(3);
    const inB = await withWorkspaceWorker(worker, b.workspaceId, count('memory_links'));
    expect(inB[0]?.n).toBe(0);
    expect(await workerTried(linkRow('m-open', 'm-private', a.principalId))).toBe(DENIED);
    expect(await workerTried(sql`update memory_links set type = 'duplicate'`)).toBe(DENIED);
    expect(await workerTried(sql`delete from memory_links`)).toBe(DENIED);
  });

  it('dream_runs: read with the folder, or by the person whose private memories it ran on', async () => {
    expect(await seen(viewer, 'dream_runs', 'folder_node_id', 'private')).toEqual(['handbook']);
    expect(await seen(editor, 'dream_runs', 'folder_node_id', 'private')).toEqual([
      'handbook',
      'private',
    ]);
    expect(await seen(a, 'dream_runs', 'folder_node_id', 'private')).toEqual([
      'handbook',
      'secret',
    ]);
    expect(
      await tried(
        a,
        sql`insert into dream_runs (workspace_id, folder_node_id) values (${a.workspaceId}, ${at('handbook')})`,
      ),
    ).toBe(DENIED);
    expect(await tried(a, sql`update dream_runs set state = 'done'`)).toBe(DENIED);
  });

  it('dream_runs: the loop queues and ends a run and deletes none; the worker reads them', async () => {
    const [queued] = await asLoop((tx) =>
      tx.execute<{ id: string }>(
        sql`insert into dream_runs (workspace_id, folder_node_id) values (${a.workspaceId}, ${at('old')}) returning id`,
      ),
    );
    const ended = await asLoop((tx) =>
      tx.execute(
        sql`update dream_runs set state = 'done', merged = 2, finished_at = now() where id = ${queued?.id} returning id`,
      ),
    );
    expect(ended).toHaveLength(1);
    expect(await loopTried(sql`delete from dream_runs`)).toBe(DENIED);
    // The digest email lists merges and archives: every run of the workspace, written by nobody but
    // the loop.
    expect((await asWorker(count('dream_runs')))[0]?.n).toBe(4);
    expect(
      await workerTried(
        sql`insert into dream_runs (workspace_id, folder_node_id) values (${a.workspaceId}, ${at('handbook')})`,
      ),
    ).toBe(DENIED);
    expect(await workerTried(sql`update dream_runs set state = 'failed'`)).toBe(DENIED);
    expect(await workerTried(sql`delete from dream_runs`)).toBe(DENIED);
  });

  const sampleRow = (item: string) => sql`
    insert into quality_samples (workspace_id, item_kind, item_id, label, writer_kind, endpoint)
    values (${a.workspaceId}, 'memory', ${at(item)}, 'wrong', 'loop', 'fake')`;

  it('quality_samples: an admin reads all, a member those of what they can read', async () => {
    const memorySamples = async (caller: Caller) =>
      (
        await as(caller, (tx) =>
          tx.execute<{ item_id: string }>(
            sql`select item_id from quality_samples where item_kind = 'memory'`,
          ),
        )
      )
        .map((row) => nameOf(row.item_id))
        .sort();
    expect(await memorySamples(viewer)).toEqual(['m-open']);
    expect(await seen(a, 'quality_samples', 'item_id')).toEqual(['i-open', 'm-open', 'm-secret']);
    expect(await seen(b, 'quality_samples', 'item_id')).toEqual([]);
    expect(await tried(a, sampleRow('m-open-2'))).toBe(DENIED);
    expect(await tried(a, sql`delete from quality_samples`)).toBe(DENIED);
  });

  it('quality_samples: the loop adds a label and changes none; the worker reads', async () => {
    expect(await loopTried(sampleRow('m-open-2'))).toBe('ok');
    expect(await loopTried(sql`update quality_samples set label = 'right'`)).toBe(DENIED);
    expect(await loopTried(sql`delete from quality_samples`)).toBe(DENIED);
    expect((await asWorker(count('quality_samples')))[0]?.n).toBe(4);
    expect(await workerTried(sampleRow('m-private'))).toBe(DENIED);
  });

  it('quality_daily: every member reads the workspace rows, a folder row goes with its folder', async () => {
    expect(await seen(viewer, 'quality_daily', 'folder_node_id', 'all')).toEqual([
      'all',
      'handbook',
    ]);
    expect(await seen(a, 'quality_daily', 'folder_node_id', 'all')).toEqual([
      'all',
      'handbook',
      'secret',
    ]);
    const upsert = sql`
      insert into quality_daily (workspace_id, day, metric, numerator, denominator)
      values (${a.workspaceId}, '2026-11-20', 'hit', 3, 4)
      on conflict on constraint quality_daily_unique
      do update set numerator = excluded.numerator, denominator = excluded.denominator
      returning numerator`;
    expect(await tried(a, upsert)).toBe(DENIED);
    const [row] = await asWorker((tx) => tx.execute<{ numerator: number }>(upsert));
    expect(row?.numerator).toBe(3);
    expect((await asWorker(count('quality_daily')))[0]?.n).toBe(3); // it found the seeded row
    expect(await loopTried(sql`select 1 from quality_daily`)).toBe(DENIED);
  });

  const eraseRow = (workspaceId: string, by: string) => sql`
    insert into erasures (workspace_id, requested_by, term_kind, term_enc)
    values (${workspaceId}, ${by}, 'email', '\\x00')`;

  it('erasures: only an admin asks for one and sees them', async () => {
    expect(await tried(a, eraseRow(a.workspaceId, a.principalId))).toBe('ok');
    expect(await tried(a, eraseRow(a.workspaceId, editor.principalId))).toBe(DENIED);
    expect(await tried(a, eraseRow(b.workspaceId, a.principalId))).toBe(DENIED);
    expect(await tried(editor, eraseRow(a.workspaceId, editor.principalId))).toBe(DENIED);
    expect((await as(a, count('erasures')))[0]?.n).toBe(1);
    expect((await as(editor, count('erasures')))[0]?.n).toBe(0);
    expect((await as(b, count('erasures')))[0]?.n).toBe(0);
    expect(await tried(a, sql`update erasures set state = 'done'`)).toBe(DENIED);
    expect(await tried(a, sql`delete from erasures`)).toBe(DENIED);
  });

  it('erasures: the worker ends one and clears its term; the loop holds nothing', async () => {
    const ended = await asWorker((tx) =>
      tx.execute(sql`
        update erasures
           set state = 'done', term_enc = null, finished_at = now(),
               counts = '{"memories":1,"sources":0,"forgotten":0,"chunks":2,"fileVersions":0,
                          "evidence":1,"extractions":0,"improvements":0,"descriptions":0,
                          "skillVersions":0,"messages":0}'::jsonb
         where requested_by = ${a.principalId} returning id`),
    );
    expect(ended).toHaveLength(1);
    expect(await workerTried(eraseRow(a.workspaceId, a.principalId))).toBe(DENIED);
    expect(await workerTried(sql`delete from erasures`)).toBe(DENIED);
    expect(await loopTried(sql`select 1 from erasures`)).toBe(DENIED);
  });

  it('memory_evidence: a member adds evidence to a memory they may write, from a source they read', async () => {
    /** A session source in a folder (by path) or private to a person, written as the superuser. */
    const source = async (name: string, place: { folder?: string; owner?: string }, of = a) => {
      const [row] = await admin.$client`
        insert into source_items (workspace_id, kind, folder_node_id, owner_principal_id,
                                  content_enc, content_hash)
        values (${of.workspaceId}, 'session', ${place.folder ? at(place.folder) : null},
                ${place.owner ?? null}, '\\x00', ${randomUUID()})
        returning id`;
      ids.set(name, row?.id);
    };
    await source('s-open', { folder: 'handbook' });
    await source('s-secret', { folder: 'secret' });
    await source('s-private', { owner: editor.principalId });
    await source('s-b', { owner: b.principalId }, b);
    const evidence = (workspaceId: string, item: string, from: string) => sql`
      insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
      values (${workspaceId}, ${at(item)}, ${at(from)}, '\\x00')`;

    // A folder they edit, and their own private memory.
    expect(await tried(editor, evidence(a.workspaceId, 'm-open', 's-open'))).toBe('ok');
    expect(await tried(editor, evidence(a.workspaceId, 'm-private', 's-private'))).toBe('ok');
    expect(await seen(editor, 'memory_evidence', 'source_item_id')).toEqual([
      's-open',
      's-private',
    ]);
    // A folder they only read.
    expect(await tried(viewer, evidence(a.workspaceId, 'm-open-2', 's-open'))).toBe(DENIED);
    // Another person's private memory: an admin writes every folder, not a person's own memories.
    expect(await tried(a, evidence(a.workspaceId, 'm-private', 's-open'))).toBe(DENIED);
    // A memory they may write, with a source they cannot read.
    expect(await tried(editor, evidence(a.workspaceId, 'm-open-2', 's-secret'))).toBe(DENIED);
    expect(await tried(a, evidence(a.workspaceId, 'm-open-2', 's-private'))).toBe(DENIED);
    // Another workspace, either way round.
    expect(await tried(editor, evidence(b.workspaceId, 'm-b', 's-b'))).toBe(DENIED);
    expect(await tried(b, evidence(a.workspaceId, 'm-open-2', 's-open'))).toBe(DENIED);
    // And no change to a quote once it is there.
    expect(await tried(editor, sql`update memory_evidence set quote_enc = '\\x01'`)).toBe(DENIED);
    expect(await tried(a, sql`delete from memory_evidence`)).toBe(DENIED);
  });

  it('node_meta: the loop renews a review and changes nothing else', async () => {
    const renewed = await asLoop((tx, agentId) =>
      tx.execute(sql`
        update node_meta
           set review_by = current_date + 90, reviewed_at = now(), reviewed_by = ${agentId},
               updated_by = ${agentId}, updated_at = now()
         where node_id = ${at('handbook/pto.md')} returning node_id`),
    );
    expect(renewed).toHaveLength(1);
    // A file nobody gave a row yet.
    expect(
      await outcome(
        asLoop((tx, agentId) =>
          tx.execute(sql`
            insert into node_meta (node_id, workspace_id, reviewed_at, reviewed_by, updated_by)
            values (${at('old/a.md')}, ${a.workspaceId}, now(), ${agentId}, ${agentId})`),
        ),
      ),
    ).toBe('ok');
    expect(await loopTried(sql`update node_meta set tags = '{x}'`)).toBe(DENIED);
    expect(await loopTried(sql`update node_meta set sensitivity = 'public'`)).toBe(DENIED);
    expect(
      await loopTried(sql`
        insert into node_meta (node_id, workspace_id, tags, updated_by)
        values (${at('handbook')}, ${a.workspaceId}, '{x}', ${agentA})`),
    ).toBe(DENIED);
    expect(await loopTried(sql`delete from node_meta`)).toBe(DENIED);
  });

  it('node_meta: a member still reads review_by of a file they can read, and of no other', async () => {
    const due = (caller: Caller, path: string) =>
      as(caller, (tx) =>
        tx.execute(sql`select review_by from node_meta where node_id = ${at(path)}`),
      );
    expect(await due(viewer, 'handbook/pto.md')).toHaveLength(1);
    expect(await due(viewer, 'secret/plan.md')).toHaveLength(0);
    expect(await due(a, 'secret/plan.md')).toHaveLength(1);
  });

  it('reverted_by points at an improvement of the same workspace, and a delete nulls only it', async () => {
    await improvement('i-revert', 'handbook/pto.md');
    const insert = (revertedBy: string) => admin.$client`
      insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc,
                                new_body_enc, proposed_by, reverted_by)
      values (${a.workspaceId}, ${at('handbook/pto.md')}, 1, '\\x00', '\\x00', '\\x00',
              ${a.principalId}, ${revertedBy})
      returning id`;
    expect(await outcome(insert(randomUUID()))).toBe(FOREIGN);
    const [undone] = await insert(at('i-revert'));
    await admin.$client`delete from improvements where id = ${at('i-revert')}`;
    const rows = await admin.$client`
      select reverted_by, workspace_id from improvements where id = ${undone?.id}`;
    expect(rows.map((row) => ({ ...row }))).toEqual([
      { reverted_by: null, workspace_id: a.workspaceId },
    ]);
  });
});

describe('the workspace functions', () => {
  it('set_global_paths: a person who is an admin, for their own workspace', async () => {
    const paths = async () =>
      (await admin.$client`select global_paths from workspaces where id = ${a.workspaceId}`)[0]
        ?.global_paths as string[] | null;
    const set = (caller: Caller, workspaceId: string, value: string) =>
      tried(caller, sql`select set_global_paths(${workspaceId}::uuid, ${value}::text[])`);
    expect(await set(a, a.workspaceId, '{handbook,clients/acme}')).toBe('ok');
    expect(await paths()).toEqual(['handbook', 'clients/acme']);
    const read = await as(viewer, (tx) =>
      tx.execute<{ global_paths: string[] }>(
        sql`select global_paths from workspaces where id = ${a.workspaceId}`,
      ),
    );
    expect(read[0]?.global_paths).toEqual(['handbook', 'clients/acme']);
    expect(await set(editor, a.workspaceId, '{x}')).toBe(FORBIDDEN);
    expect(await set(a, b.workspaceId, '{x}')).toBe(FORBIDDEN);
    expect(
      await workerTried(sql`select set_global_paths(${a.workspaceId}::uuid, '{x}'::text[])`),
    ).toBe(DENIED);
    // No request writes the column directly: refused, or no row its policies let it change.
    await tried(a, sql`update workspaces set global_paths = '{x}'`);
    expect(await paths()).toEqual(['handbook', 'clients/acme']);
    expect(await set(a, a.workspaceId, '{}')).toBe('ok');
    expect(await paths()).toBeNull(); // empty is stored as null
  });

  it('the workspace lists are for the worker alone', async () => {
    await event('m-open'); // a has a use event nobody rolled up; b has none
    const pending = await worker.execute<{ id: string }>(
      sql`select usage_pending_workspaces() as id`,
    );
    expect(pending.map((row) => row.id)).toContain(a.workspaceId);
    expect(pending.map((row) => row.id)).not.toContain(b.workspaceId);
    const all = await worker.execute<{ id: string }>(sql`select stier_workspaces() as id`);
    expect(all.map((row) => row.id)).toEqual(
      expect.arrayContaining([a.workspaceId, b.workspaceId]),
    );
    for (const name of ['usage_pending_workspaces', 'stier_workspaces']) {
      const call = sql`select ${sql.identifier(name)}()`;
      expect(await tried(a, call), name).toBe(DENIED);
      expect(await loopTried(call), name).toBe(DENIED);
    }
  });
});

describe('what a delete takes with it', () => {
  const ITEM_TABLES = ['item_usage', 'usage_events', 'quality_samples'];
  /** The names of the given items that still have a row in `table`. */
  const left = async (table: string, items: string[]) => {
    const rows = await admin.$client`
      select distinct item_id from ${admin.$client(table)}
       where item_id in ${admin.$client(items.map(at))}`;
    return rows.map((row) => nameOf(row.item_id)).sort();
  };

  it('a deleted memory takes its counts, its events, its label and its links', async () => {
    await memory('m-gone', { folder: 'handbook' });
    await memory('m-kept', { folder: 'handbook' });
    for (const name of ['m-gone', 'm-kept']) {
      await usage(name);
      await event(name);
      await sample(name, 'memory', 'handbook');
    }
    await link('m-gone', 'm-kept');
    await admin.$client`delete from memories where id = ${at('m-gone')}`;
    for (const table of ITEM_TABLES) {
      expect(await left(table, ['m-gone', 'm-kept']), table).toEqual(['m-kept']);
    }
    const [links] = await admin.$client`
      select count(*)::int as n from memory_links
       where ${at('m-gone')} in (memory_id, other_id)`;
    expect(links?.n).toBe(0);
  });

  it('a deleted improvement takes its label', async () => {
    await improvement('i-gone', 'handbook/pto.md');
    await sample('i-gone', 'improvement', 'handbook');
    await admin.$client`delete from improvements where id = ${at('i-gone')}`;
    expect(await left('quality_samples', ['i-gone', 'i-open'])).toEqual(['i-open']);
  });

  it('purge_deleted still removes a deleted folder, with the rows that named its file and its memory', async () => {
    await usage('old/a.md', 'file');
    await event('old/a.md', 'file');
    await usage('m-old');
    await event('m-old');
    await sample('m-old', 'memory', 'old');
    await run({ folder: 'old' });
    await admin.$client`
      update nodes set deleted_at = now() - interval '31 days'
       where id in (${at('old')}, ${at('old/a.md')})`;
    const [purged] = await asWorker((tx) =>
      tx.execute<{ purged_nodes: number; purged_memories: number }>(
        sql`select * from purge_deleted(${a.workspaceId}::uuid, now(), 100)`,
      ),
    );
    expect(purged?.purged_nodes).toBe(2);
    expect(purged?.purged_memories).toBe(1);
    for (const table of ITEM_TABLES) {
      expect(await left(table, ['old/a.md', 'm-old']), table).toEqual([]);
    }
    const [runs] = await admin.$client`
      select count(*)::int as n from dream_runs where folder_node_id = ${at('old')}`;
    expect(runs?.n).toBe(0);
    // What is about a live item stays.
    expect(await left('item_usage', ['m-open', 'handbook/pto.md'])).toEqual([
      'handbook/pto.md',
      'm-open',
    ]);
  });

  it('delete_workspace still removes a workspace that has rows in all seven tables', async () => {
    const c = await seed(admin, 'c');
    const ws = c.workspaceId;
    const me = c.principalId;
    const [folder] = await admin.$client`
      insert into nodes (workspace_id, kind, name, path, owner_principal_id, access)
      values (${ws}, 'folder', 'notes', 'notes', ${me}, 'open') returning id`;
    const mem = async () => {
      const [row] = await admin.$client`
        insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key)
        values (${ws}, ${folder?.id}, '\\x00', ${me}, ${randomUUID()}) returning id`;
      return row?.id as string;
    };
    const [lo, hi] = [await mem(), await mem()].sort() as [string, string];
    await admin.$client`
      insert into usage_events (workspace_id, item_kind, item_id, principal_id, event)
      values (${ws}, 'memory', ${lo}, ${me}, 'read')`;
    await admin.$client`
      insert into item_usage (workspace_id, item_kind, item_id) values (${ws}, 'memory', ${lo})`;
    await admin.$client`
      insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
      values (${ws}, ${lo}, ${hi}, 'duplicate', ${me})`;
    await admin.$client`
      insert into dream_runs (workspace_id, folder_node_id) values (${ws}, ${folder?.id})`;
    await admin.$client`
      insert into quality_samples (workspace_id, item_kind, item_id, label, writer_kind, endpoint)
      values (${ws}, 'memory', ${lo}, 'right', 'agent', 'fake')`;
    await admin.$client`
      insert into quality_daily (workspace_id, day, metric, numerator, denominator)
      values (${ws}, '2026-11-20', 'hit', 1, 2)`;
    await admin.$client`
      insert into erasures (workspace_id, requested_by, term_kind, term_enc)
      values (${ws}, ${me}, 'name', '\\x00')`;
    const count = async (table: string) => {
      const [row] = await admin.$client`
        select count(*)::int as n from ${admin.$client(table)} where workspace_id = ${ws}`;
      return row?.n as number;
    };
    for (const table of NEW_TABLES) expect(await count(table), table).toBe(1);

    await withPrincipal(app, c, (tx) => tx.execute(sql`select delete_workspace(${ws}::uuid)`));
    for (const table of NEW_TABLES) expect(await count(table), table).toBe(0);
  });

  it('a key revoke fails the erasures that have not ended and drops their terms', async () => {
    const d = await seed(admin, 'd');
    await admin.$client`
      insert into workspace_keys (workspace_id, wrapped_key, key_ref)
      values (${d.workspaceId}, '\\x00', 'test')`;
    await admin.$client`
      insert into erasures (workspace_id, requested_by, term_kind, term_enc, state, finished_at)
      values (${d.workspaceId}, ${d.principalId}, 'email', '\\x00', 'queued', null),
             (${d.workspaceId}, ${d.principalId}, 'name', '\\x00', 'running', null),
             (${d.workspaceId}, ${d.principalId}, 'name', null, 'done', now())`;
    await withPrincipal(app, d, (tx) =>
      tx.execute(sql`select revoke_workspace_key(${d.workspaceId}::uuid)`),
    );
    const [counts] = await withWorkspaceWorker(worker, d.workspaceId, (tx) =>
      tx.execute(sql`select * from delete_loop_data(${d.workspaceId}::uuid)`),
    );
    expect({ ...counts }).toEqual({
      deleted_evidence: 0,
      deleted_extractions: 0,
      failed_batches: 0,
    });
    const rows = await admin.$client`
      select state, term_enc is null as cleared, finished_at is not null as ended
        from erasures where workspace_id = ${d.workspaceId} order by state`;
    expect(rows.map((row) => ({ ...row }))).toEqual([
      { state: 'done', cleared: true, ended: true },
      { state: 'failed', cleared: true, ended: true },
      { state: 'failed', cleared: true, ended: true },
    ]);
  });
});
