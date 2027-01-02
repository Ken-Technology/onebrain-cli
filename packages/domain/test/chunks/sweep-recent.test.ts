// DEV-16064: the 15-minute sweep looks at the last day's owners and chunks; the nightly full pass,
// and one an erasure or a context backfill queues, at every one.
import { NEXT_SWEEP_KEY, type PgBoss, QUEUES } from '@onebrain/core';
import { withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type IndexDeps, indexOwner } from '../../src/chunks/index-owner.ts';
import { sweepIndex } from '../../src/chunks/sweep.ts';
import { missingChunks } from '../../src/embeddings/reembed.ts';
import { putFile } from '../../src/files/put.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
let worker: PgBoss; // the worker's queue: the sweep sends its chunk jobs and its next pass here
beforeAll(async () => {
  fx = await setup();
  worker = await fx.queue('worker');
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.admin.execute(sql`delete from pgboss.job`);
});

const sweep = (deps: IndexDeps, options: { full?: boolean; passMs?: number } = {}) =>
  sweepIndex({ ...deps, queue: worker }, undefined, options);
/** Moves a row's created_at back by `age`, as if it was written then. */
const written = (table: 'memories' | 'file_versions' | 'chunks', id: string, age: string) =>
  fx.admin.execute(sql`
    update ${sql.identifier(table)} set created_at = now() - ${age}::interval
    where ${table === 'chunks' ? sql`owner_id` : sql`id`} = ${id}`);
const queuedOwners = async () => (await fx.waiting()).map((job) => job.data.ownerId).sort();
const vectors = async (ownerId: string) =>
  (
    await fx.admin.execute<{ n: number }>(sql`
      select count(e.id)::int as n from chunks c join chunk_embeddings e on e.chunk_id = c.id
      where c.owner_id = ${ownerId}`)
  )[0]?.n;
/** The rebuild-index jobs waiting, as the admin reads pgboss.job. */
const sweepsWaiting = async () =>
  (
    await fx.admin.execute<{ data: unknown; singleton_key: string | null }>(sql`
      select data, singleton_key from pgboss.job
      where name = ${QUEUES.rebuildIndex} and state = 'created'`)
  ).map((row) => ({ ...row }));

describe('the 15-minute pass and the full one', () => {
  it('queues the lost owners of the last day; a full pass every lost owner, files too', async () => {
    const recent = await fx.addMemory('A renewal fact from this morning', null, 'accepted');
    const old = await fx.addMemory('A renewal fact from last week', null, 'accepted');
    // fx.ctx sends its chunk jobs nowhere: the file is never chunked, as after a lost send.
    await putFile(fx.ctx, fx.asA, {
      path: 'clients/acme/last-week.md',
      body: '# Last week\nThe renewal moved.',
      baseVersion: 0,
    });
    const file = await fx.versionId('clients/acme/last-week.md');
    await written('memories', recent, '1 hour');
    await written('memories', old, '2 days');
    await written('file_versions', file, '2 days');

    expect(await sweep(fx.deps)).toEqual({ owners: 1 });
    expect(await queuedOwners()).toEqual([recent]);

    await fx.admin.execute(sql`delete from pgboss.job`);
    expect(await sweep(fx.deps, { full: true })).toEqual({ owners: 3 });
    expect(await queuedOwners()).toEqual([recent, old, file].sort());

    // Indexed, none is listed again, by either pass.
    await fx.drain(worker);
    expect(await sweep(fx.deps, { full: true })).toEqual({ owners: 0 });
  });

  it("embeds the last day's chunks; a full pass the older ones too", async () => {
    const recent = await fx.addMemory('A puffin fact from this morning', null, 'accepted');
    const old = await fx.addMemory('A puffin fact from last week', null, 'accepted');
    for (const ownerId of [recent, old]) {
      // A bulk job writes chunks only: the fill embeds them.
      await indexOwner(fx.deps, {
        workspaceId: fx.kenso,
        ownerKind: 'memory',
        ownerId,
        bulk: true,
      });
    }
    await written('chunks', recent, '1 hour');
    await written('chunks', old, '2 days');
    expect([await vectors(recent), await vectors(old)]).toEqual([0, 0]);

    await sweep(fx.deps);
    expect([await vectors(recent), await vectors(old)]).toEqual([1, 0]);
    await sweep(fx.deps, { full: true });
    expect([await vectors(recent), await vectors(old)]).toEqual([1, 1]);
  });

  it('after a pass that ran out of time, queues a full one: a backlog fills to its end, however old', async () => {
    const backlog = async (age: string, n: number) => {
      const ids: string[] = [];
      for (let i = 0; i < n; i++) {
        const id = await fx.addMemory(`A gannet fact ${age} old, number ${i}`, null, 'accepted');
        await indexOwner(fx.deps, {
          workspaceId: fx.kenso,
          ownerKind: 'memory',
          ownerId: id,
          bulk: true,
        });
        await written('chunks', id, age);
        ids.push(id);
      }
      return ids;
    };
    const old = await backlog('3 days', 2);
    // An embedder slower than a whole pass: one text a pass.
    const slow: IndexDeps = {
      ...fx.deps,
      embed: async (text, kind) => {
        await new Promise((resolve) => setTimeout(resolve, 600));
        return fx.deps.embed(text, kind);
      },
    };
    // Nothing of the last day to fill: the 15-minute pass embeds nothing and queues no next pass.
    await sweep(slow, { passMs: 500 });
    expect(await sweepsWaiting()).toEqual([]);
    expect(await Promise.all(old.map(vectors))).toEqual([0, 0]);

    // A backlog of today too: the pass takes one text and queues a full pass, which goes on with
    // the rest, last week's included, pass after pass.
    const today = await backlog('1 hour', 2);
    await sweep(slow, { passMs: 500 });
    expect(await sweepsWaiting()).toEqual([
      { data: { sweep: true, full: true }, singleton_key: NEXT_SWEEP_KEY },
    ]);
    for (;;) {
      const [job] = await worker.fetch(QUEUES.rebuildIndex);
      if (!job) break;
      await sweep(slow, { full: true, passMs: 500 });
      await worker.complete(QUEUES.rebuildIndex, job.id);
    }
    expect(await Promise.all([...today, ...old].map(vectors))).toEqual([1, 1, 1, 1]);
  });
});

/**
 * The rows a statement looked at as the worker, the work inside a function included: the rows its
 * sequential scans read and the entries its index scans returned, in the tables and indexes of
 * `public`, from the transaction's counters before and after. Not the blocks an explain reports
 * (DEV-17479): a plpgsql function plans its query as it runs, so on a connection that has not
 * planned it yet those include about 1,700 catalog blocks, and the pool picks the connection.
 * Rows do not depend on the connection or on what is cached, and a sequential scan counts each.
 */
async function rowsRead(statement: string): Promise<number> {
  const looked = sql`
    select coalesce(sum(pg_stat_get_xact_tuples_returned(c.oid)), 0)::int as n
    from pg_class c where c.relnamespace = 'public'::regnamespace`;
  return fx.deps.db.transaction(async (tx) => {
    const [before] = await tx.execute<{ n: number }>(looked);
    await tx.execute(sql.raw(statement));
    const [after] = await tx.execute<{ n: number }>(looked);
    return (after?.n ?? 0) - (before?.n ?? 0);
  });
}

describe('what the 15-minute pass reads', () => {
  it('reads the last day of memories and chunks, not every one: a tenth of the full pass or less', async () => {
    // 3,000 memories of last week and 30 of today, each chunked and embedded: nothing to do, so
    // what each pass reads is what it looks at.
    const seed = (n: number, age: string, tag: string) =>
      fx.admin.execute(sql`
        with m as (
          insert into memories (workspace_id, owner_principal_id, author_principal_id, text_enc,
                                dedupe_key, created_at, status)
          select ${fx.kenso}, ${fx.a}, ${fx.a}, '\\x00'::bytea, ${tag} || i,
                 now() - ${age}::interval - i * interval '1 second', 'accepted'
          from generate_series(1, ${n}) i
          returning id, workspace_id, owner_principal_id, created_at),
        c as (
          insert into chunks (workspace_id, owner_kind, owner_id, owner_principal_id, ordinal,
                              text_enc, search, created_at)
          select workspace_id, 'memory', id, owner_principal_id, 0, decode(repeat('ab', 40), 'hex'),
                 ''::tsvector, created_at
          from m returning id, workspace_id, owner_principal_id)
        insert into chunk_embeddings (workspace_id, chunk_id, owner_principal_id, model_id, embedding)
        select workspace_id, id, owner_principal_id, 'fake', null from c`);
    await seed(3_000, '7 days', 'week-');
    await seed(30, '1 hour', 'today-');
    for (const table of ['memories', 'chunks', 'chunk_embeddings', 'file_versions', 'nodes']) {
      await fx.admin.execute(sql.raw(`vacuum analyze ${table}`));
    }
    try {
      const day = `now() - interval '1 day'`;
      // Nothing is lost and nothing lacks a vector: both passes find nothing...
      for (const since of [day, `'-infinity'`]) {
        const rows = async (query: string) => [...(await fx.deps.db.$client.unsafe(query))];
        expect(await rows(`select * from unchunked_owners(${since})`)).toEqual([]);
        expect(await rows(`select * from fill_pending('fake', ${since})`)).toEqual([]);
      }
      // ... and the 15-minute pass looks at a small part of the rows the full one looks at to say
      // so: about 60 against 6,000 here, where a sequential scan of memories would be 3,000.
      const owners = {
        day: await rowsRead(`select * from unchunked_owners(${day})`),
        all: await rowsRead(`select * from unchunked_owners('-infinity')`),
      };
      const fills = {
        day: await rowsRead(`select * from fill_pending('fake', ${day})`),
        all: await rowsRead(`select * from fill_pending('fake', '-infinity')`),
      };
      expect(owners.all, 'the full pass looks at each memory').toBeGreaterThan(3_000);
      expect(fills.all, 'the full fill looks at each chunk').toBeGreaterThan(3_000);
      expect(owners.day * 10, `unchunked_owners: ${JSON.stringify(owners)}`).toBeLessThan(
        owners.all,
      );
      expect(fills.day * 10, `fill_pending: ${JSON.stringify(fills)}`).toBeLessThan(fills.all);
    } finally {
      await fx.admin.execute(sql`
        delete from memories where dedupe_key like 'week-%' or dedupe_key like 'today-%'`);
    }
  });

  it("finds a fill's next chunks between the day's bound and the cursor in chunks_fill_idx", async () => {
    const plan = await withWorkspaceWorker(fx.deps.db, fx.kenso, async (tx) => {
      await tx.execute(
        sql`select set_config('enable_seqscan', 'off', true), set_config('enable_bitmapscan', 'off', true)`,
      );
      const [since] = await tx.execute<{ at: string }>(
        sql`select (now() - interval '1 day')::text as at`,
      );
      const rows = await tx.execute(
        sql`explain (format json) ${missingChunks(fx.kenso, 'fake', null, 64, 120_000, since?.at)}`,
      );
      const cell = Object.values(rows[0] as Record<string, unknown>)[0];
      return (typeof cell === 'string' ? JSON.parse(cell) : cell) as {
        Plan: Record<string, unknown>;
      }[];
    });
    const scans: { index: unknown; cond: unknown }[] = [];
    const walk = (node: Record<string, unknown>) => {
      if (node['Relation Name'] === 'chunks') {
        scans.push({ index: node['Index Name'], cond: node['Index Cond'] });
      }
      for (const child of (node.Plans as Record<string, unknown>[] | undefined) ?? []) walk(child);
    };
    walk((plan[0] as { Plan: Record<string, unknown> }).Plan);
    // One scan of chunks, through chunks_fill_idx, with the day's lower bound in the index
    // condition: under row-level security too, the walk stops at the bound.
    expect(scans).toHaveLength(1);
    expect(scans[0]?.index).toBe('chunks_fill_idx');
    expect(String(scans[0]?.cond)).toMatch(/created_at > /);
  });

  it("walks memories_created_idx for the day's memories, built as 303-memories-created.sql builds it", async () => {
    // 303-memories-created.sql (DEV-16062) states memories_created_idx too, newest first
    // with the id. onebrain_deploy.index skips a name that exists, so two definitions would leave
    // a server that runs on with whichever deployed first, and CI and new databases with 303's.
    const [index] = await fx.admin.execute<{ def: string }>(
      sql`select pg_get_indexdef('memories_created_idx'::regclass) as def`,
    );
    expect(index?.def).toBe(
      'CREATE INDEX memories_created_idx ON public.memories USING btree (workspace_id, created_at DESC, id DESC)',
    );

    // 10,000 memories of last week and 30 of today. With sequential and bitmap scans off, the
    // 15-minute pass takes the index wherever it fits. unchunked_owners is plpgsql, so its inner
    // plan is not in an explain of the call: the transaction's counters are. The index pages it
    // reads show the day's bound starts and ends the walk, not a filter over the whole index.
    const seed = (n: number, age: string, tag: string) =>
      fx.admin.execute(sql`
        insert into memories (workspace_id, owner_principal_id, author_principal_id, text_enc,
                              dedupe_key, created_at, status)
        select ${fx.kenso}, ${fx.a}, ${fx.a}, '\\x00'::bytea, ${tag} || i,
               now() - ${age}::interval - i * interval '1 second', 'accepted'
        from generate_series(1, ${n}) i`);
    await seed(10_000, '7 days', 'idx-week-');
    await seed(30, '1 hour', 'idx-today-');
    await fx.admin.execute(sql`analyze memories`);
    try {
      type Read = { scans: number; entries: number; blocks: number; pages: number };
      const read = await fx.deps.db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('enable_seqscan', 'off', true),
                                    set_config('enable_bitmapscan', 'off', true)`);
        await tx.execute(sql`select * from unchunked_owners(now() - interval '1 day')`);
        const [row] = await tx.execute<Read>(sql`
          select pg_stat_get_xact_numscans('memories_created_idx'::regclass)::int as scans,
                 pg_stat_get_xact_tuples_returned('memories_created_idx'::regclass)::int as entries,
                 pg_stat_get_xact_blocks_fetched('memories_created_idx'::regclass)::int as blocks,
                 (pg_relation_size('memories_created_idx') / 8192)::int as pages`);
        return row;
      });
      const seen = JSON.stringify(read);
      expect(read?.scans, seen).toBeGreaterThan(0);
      expect(
        read?.entries,
        `today's 30 and the earlier tests' few: ${seen}`,
      ).toBeGreaterThanOrEqual(30);
      expect(read?.entries, `none of last week's 10,000: ${seen}`).toBeLessThan(1_000);
      expect(read?.blocks, `a few pages of the index, not all: ${seen}`).toBeLessThan(
        (read?.pages ?? 0) / 2,
      );
    } finally {
      await fx.admin.execute(sql`delete from memories where dedupe_key like 'idx-%'`);
    }
  });
});
