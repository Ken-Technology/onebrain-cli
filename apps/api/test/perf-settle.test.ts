import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { LocalKeyStore } from '@onebrain/domain';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { bootstrap } from '../../../packages/domain/src/bootstrap.ts';
import { settle } from '../scripts/perf-load.ts';

// DEV-35560: perf-reads.ts loads its database with autovacuum off and then stands in for it, once.
// Autovacuum also merges what Postgres keeps beside a GIN index of rows written since: a list
// every lookup reads whole. Since readable_node_ids_now() reads nodes_ancestors_idx
// (sql/102-readable-once.sql), that list, never merged, was in every read the script timed: the
// set of nodes a caller may read took 177 to 567 ms with 16,000 new nodes in it and 35 to 166 ms
// merged, measured in turns on one database. No server with autovacuum on carries it.

let database: TestDatabase;
let admin: Db;
let made: Awaited<ReturnType<typeof bootstrap>>;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  made = await bootstrap({
    databaseUrl: database.url,
    keys: new LocalKeyStore(kekFile),
    org: 'kenso',
    ownerEmail: 'owner@test',
    workspace: 'kenso',
  });
});
afterAll(() => database?.drop());

const PENDING = `select coalesce(sum(gin_clean_pending_list(c.oid)), 0)::int as pages
                   from pg_class c join pg_am a on a.oid = c.relam
                  where a.amname = 'gin' and c.relname = 'nodes_ancestors_idx'`;

it('merges what a load with autovacuum off leaves beside the index of ancestors', async () => {
  const sql = admin.$client;
  // As perf-load.ts: nothing merges the list behind the load's back.
  await sql`alter table nodes set (autovacuum_enabled = false)`;
  // This index keeps a list here whatever sql/ sets for it (#1110 switches its list off): the other
  // GIN indexes of the schema (chunks_search_idx, node_meta_tags_idx) keep theirs, and settle is
  // for every one of them.
  await sql`alter index nodes_ancestors_idx set (fastupdate = on)`;
  const [top] = await sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                       visibility, access, write_policy, current_version)
    values (${made.workspaceId}, null, 'folder', 'top', 'top', '{}'::uuid[], ${made.ownerPrincipalId},
            'workspace', 'open', 'inherit', null)
    returning id`;
  await sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                       visibility, access, write_policy, current_version)
    select ${made.workspaceId}, ${top?.id}, 'folder', 'f-' || g, 'top/f-' || g, array[${top?.id}::uuid],
           ${made.ownerPrincipalId}, 'workspace', 'open', 'inherit', null
      from generate_series(1, 500) g`;

  // 500 rows of one key each are a few pages of the list. The load's 22,000 were 283.
  expect(await settle(admin)).toBeGreaterThan(0);
  // Nothing is left of it: a lookup reads the index alone, as on a server autovacuum looks after.
  const [left] = await sql.unsafe(PENDING);
  expect(left?.pages).toBe(0);
  const [found] =
    await sql`select count(*)::int as n from nodes where ancestors && array[${top?.id}::uuid]`;
  expect(found?.n).toBe(500);
});
