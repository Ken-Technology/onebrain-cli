// DEV-20542: the memory-counts job (backfill/memory-counts.ts) counts the memories a workspace
// held before the count triggers existed, a page at a time, and folds the rows the triggers add.
// Everything runs as onebrain_worker, as the job does.
import { randomUUID } from 'node:crypto';
import type { Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MEMORY_COUNTS_PAGE, tendMemoryCounts } from '../../src/backfill/memory-counts.ts';

let database: TestDatabase;
let admin: Db;
let worker: Db;
let kenso: string;
let other: string;
let person: string;
let folder: string;

const one = async <T>(query: ReturnType<typeof sql>) => (await admin.execute(query))[0] as T;

/** Memories written with the triggers off: what a workspace held before the counts existed. */
const seedUncounted = async (workspaceId: string, many: number, status = 'accepted') => {
  await admin.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`);
    for (let i = 0; i < many; i++) {
      await tx.execute(sql`
        insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc,
                              author_principal_id, dedupe_key, status)
        values (${workspaceId}, ${workspaceId === kenso ? folder : null},
                ${workspaceId === kenso ? null : person}, '\\x00', ${person}, ${randomUUID()},
                ${status})`);
    }
  });
};
const sums = async (workspaceId: string) => {
  const rows = await admin.execute<{ status: string; count: number }>(sql`
    select status, sum(count)::int as count from memory_counts
     where workspace_id = ${workspaceId} group by 1 having sum(count) <> 0 order by 1`);
  return Object.fromEntries(rows.map((row) => [row.status, row.count]));
};
const rowsOf = async (workspaceId: string) =>
  (
    await one<{ n: number }>(
      sql`select count(*)::int as n from memory_counts where workspace_id = ${workspaceId}`,
    )
  ).n;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  worker = database.connect('worker');
  const org = await one<{ id: string }>(
    sql`insert into organizations (name, region) values ('Test', 'eu') returning id`,
  );
  const workspace = async (slug: string) =>
    (
      await one<{ id: string }>(
        sql`insert into workspaces (organization_id, name, slug) values (${org.id}, ${slug}, ${slug}) returning id`,
      )
    ).id;
  kenso = await workspace('kenso');
  other = await workspace('other');
  person = (
    await one<{ id: string }>(
      sql`insert into principals (kind, display_name, email) values ('user', 'a@test', 'a@test') returning id`,
    )
  ).id;
  folder = (
    await one<{ id: string }>(sql`
      insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id)
      values (${kenso}, 'folder', 'notes', 'notes', '{}'::uuid[], ${person}) returning id`)
  ).id;
}, 60_000);
afterAll(() => database?.drop());

describe('tendMemoryCounts', () => {
  it('counts 2,000 memories a page by default', async () => {
    // Each page holds every memory write of its workspace (the fill lock) while it reads its rows
    // through the (workspace_id, id) index and the table, in random uuid order: 20,000 a page could
    // take seconds on a cold cache, 2,000 costs nothing more over a million memories (review item 8).
    const [made] = await admin.execute<{ id: string }>(sql`
      insert into workspaces (organization_id, name, slug)
      select organization_id, 'paged', 'paged' from workspaces where id = ${kenso} returning id`);
    const paged = made?.id as string;
    await admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`
        insert into memories (workspace_id, owner_principal_id, text_enc, author_principal_id,
                              dedupe_key, status)
        select ${paged}, ${person}, '\\x00', ${person}, gen_random_uuid()::text, 'unreviewed'
          from generate_series(1, ${MEMORY_COUNTS_PAGE + 1})`);
    });
    await admin.execute(sql`insert into memory_count_fills (workspace_id) values (${paged})`);
    // Stopped after its first page.
    const stop = new AbortController();
    const onePage = {
      execute: worker.execute.bind(worker),
      transaction: (async (...args: Parameters<Db['transaction']>) => {
        const result = await worker.transaction(...args);
        stop.abort();
        return result;
      }) as Db['transaction'],
    } as unknown as Db;
    expect(await tendMemoryCounts({ db: onePage }, { signal: stop.signal })).toEqual({
      filled: 2_000,
      workspaces: 0,
      compacted: 0,
    });
    expect((await tendMemoryCounts({ db: worker })).filled).toBe(1);
    expect(await sums(paged)).toEqual({ unreviewed: 2_001 });
  });

  it('does nothing where no fill is pending and nothing is to fold', async () => {
    expect(await tendMemoryCounts({ db: worker })).toEqual({
      filled: 0,
      workspaces: 0,
      compacted: 0,
    });
  });

  it('counts what each pending workspace already held, in pages, exactly once', async () => {
    await seedUncounted(kenso, 7);
    await seedUncounted(kenso, 2, 'archived');
    await seedUncounted(other, 3, 'unreviewed');
    // As the deploy that first makes the triggers leaves it: a fill row for each workspace.
    await admin.execute(
      sql`insert into memory_count_fills (workspace_id) values (${kenso}), (${other})`,
    );
    expect(await sums(kenso)).toEqual({});

    const run = await tendMemoryCounts({ db: worker }, { pageSize: 4 });
    expect(run.filled).toBe(12);
    expect(run.workspaces).toBe(2);
    expect(await sums(kenso)).toEqual({ accepted: 7, archived: 2 });
    expect(await sums(other)).toEqual({ unreviewed: 3 });
    // The fold left one row a key: three pages of kenso had added more.
    expect(await rowsOf(kenso)).toBe(2);
    expect(run.compacted).toBeGreaterThan(0);

    // Again: nothing is counted twice.
    expect(await tendMemoryCounts({ db: worker }, { pageSize: 4 })).toEqual({
      filled: 0,
      workspaces: 0,
      compacted: 0,
    });
    expect(await sums(kenso)).toEqual({ accepted: 7, archived: 2 });
  });

  it('goes on from its cursor after a run that ran out of time', async () => {
    const [made] = await admin.execute<{ id: string }>(sql`
      insert into workspaces (organization_id, name, slug)
      select organization_id, 'late', 'late' from workspaces where id = ${kenso} returning id`);
    const late = made?.id as string;
    await seedUncounted(late, 5, 'unreviewed');
    await admin.execute(sql`insert into memory_count_fills (workspace_id) values (${late})`);

    // No time at all: no page starts, and the fold waits too.
    expect(await tendMemoryCounts({ db: worker }, { pageSize: 2, budgetMs: 0 })).toEqual({
      filled: 0,
      workspaces: 0,
      compacted: 0,
    });
    // Aborted after its first page.
    const stop = new AbortController();
    let pages = 0;
    const counting = {
      execute: worker.execute.bind(worker),
      transaction: (async (...args: Parameters<Db['transaction']>) => {
        const result = await worker.transaction(...args);
        pages += 1;
        if (pages === 1) stop.abort();
        return result;
      }) as Db['transaction'],
    } as unknown as Db;
    const first = await tendMemoryCounts({ db: counting }, { pageSize: 2, signal: stop.signal });
    expect(first).toEqual({ filled: 2, workspaces: 0, compacted: 0 });
    expect(await sums(late)).toEqual({ unreviewed: 2 });

    const rest = await tendMemoryCounts({ db: worker }, { pageSize: 2 });
    expect(rest.filled).toBe(3);
    expect(rest.workspaces).toBe(1);
    expect(await sums(late)).toEqual({ unreviewed: 5 });
  });

  it('leaves a workspace to the next run while an open write holds its fill lock', async () => {
    const [made] = await admin.execute<{ id: string }>(sql`
      insert into workspaces (organization_id, name, slug)
      select organization_id, 'busy', 'busy' from workspaces where id = ${kenso} returning id`);
    const busy = made?.id as string;
    await seedUncounted(busy, 3, 'unreviewed');
    await admin.execute(sql`insert into memory_count_fills (workspace_id) values (${busy})`);

    // A write of the workspace, still open: it holds the shared side of the fill lock, as the
    // count trigger takes it (memory_counts_apply).
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding = () => {};
    const held = new Promise<void>((resolve) => {
      holding = resolve;
    });
    const write = admin.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock_shared(hashtextextended(${`memory-counts:${busy}`}, 0))`,
      );
      holding();
      await released;
    });
    await held;
    const started = Date.now();
    const blocked = await tendMemoryCounts({ db: worker }, { pageSize: 2 });
    // Three pages of two seconds each, not the length of the write.
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(blocked.filled).toBe(0);
    expect(blocked.workspaces).toBe(0);
    expect(await sums(busy)).toEqual({});
    release();
    await write;

    const after = await tendMemoryCounts({ db: worker }, { pageSize: 2 });
    expect(after.filled).toBe(3);
    expect(after.workspaces).toBe(1);
    expect(await sums(busy)).toEqual({ unreviewed: 3 });
  }, 30_000);

  it('folds the rows the triggers add, keeping every sum', async () => {
    for (let i = 0; i < 3; i++) {
      await admin.execute(sql`
        insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key, status)
        values (${kenso}, ${folder}, '\\x00', ${person}, ${randomUUID()}, 'accepted')`);
    }
    expect(await rowsOf(kenso)).toBe(5);
    const run = await tendMemoryCounts({ db: worker });
    expect(run.compacted).toBe(4);
    expect(await rowsOf(kenso)).toBe(2);
    expect(await sums(kenso)).toEqual({ accepted: 10, archived: 2 });
  });
});
