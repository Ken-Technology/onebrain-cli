import { BULK_PRIORITY, type PgBoss, type WorkerQueue } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { enqueueChunk } from '../../src/chunks/enqueue.ts';
import { indexOwner } from '../../src/chunks/index-owner.ts';
import { type QueueDeps, rebuildIndex } from '../../src/chunks/rebuild.ts';
import { sweepIndex } from '../../src/chunks/sweep.ts';
import { putFile } from '../../src/files/put.ts';
import { deleteSearchData } from '../../src/lifecycle/revoke.ts';
import { remember } from '../../src/memories/remember.ts';
import type { Ctx } from '../../src/types.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
let ctx: Ctx; // the API's: sends through pg-boss as onebrain_app
let worker: PgBoss; // the worker's queue: sends and fetches as onebrain_worker
let deps: QueueDeps & Fixture['deps'] & { queue: WorkerQueue };
const FILES = {
  'clients/acme/overview.md': '# Acme\nRenewal is in March.',
  'clients/acme/pricing.md': '# Pricing\nGrowth tier, renewal at list price.',
  'clients/beta/notes.md': '# Beta\nKickoff call booked.',
};

beforeAll(async () => {
  fx = await setup();
  ctx = { ...fx.ctx, queue: await fx.queue('app') };
  worker = await fx.queue('worker');
  deps = { ...fx.deps, queue: worker };
  for (const [path, body] of Object.entries(FILES)) {
    await putFile(ctx, fx.asA, { path, body, baseVersion: 0 });
  }
  await remember(ctx, fx.asA, {
    text: 'Acme prefers renewal emails on Mondays',
    folder: 'clients/acme',
  });
  await remember(ctx, fx.asA, { text: 'Beta signed in April', folder: 'clients/beta' });
  await fx.drain(worker);
});
afterAll(() => fx?.close());

const count = async (workspaceId = fx.kenso) =>
  (
    await fx.admin.execute<{ n: number }>(
      sql`select count(*)::int as n from chunks where workspace_id = ${workspaceId}`,
    )
  )[0]?.n ?? 0;
// What a rebuild queues: the current version of each live file and each live memory.
const liveOwners = async () =>
  (
    await fx.admin.execute<{ n: number }>(sql`
      select (select count(*) from nodes n join file_versions fv on fv.node_id = n.id
                and fv.version = n.current_version
              where n.workspace_id = ${fx.kenso} and n.kind = 'file' and n.deleted_at is null)
           + (select count(*) from memories where workspace_id = ${fx.kenso}
                and status in ('unreviewed', 'accepted')) as n`)
  )[0]?.n ?? 0;
const chunkIds = async () =>
  (
    await fx.admin.execute<{ id: string }>(
      sql`select id from chunks where workspace_id = ${fx.kenso}`,
    )
  ).map((row) => row.id);
const jobsFor = async (key: string) =>
  (await fx.waiting()).filter((job) => job.singleton_key === key);

/** `n` chunks with a vector whose memory is gone, one chunk a memory. */
const makeOrphans = (n: number) =>
  fx.admin.execute(sql`
    with made as (
      insert into chunks (workspace_id, owner_kind, owner_id, owner_principal_id, ordinal, text_enc, search)
      select ${fx.kenso}, 'memory', gen_random_uuid(), ${fx.a}, 0, '\\x00', to_tsvector('english', 'junk')
        from generate_series(1, ${n}::int)
      returning id, workspace_id, owner_principal_id)
    insert into chunk_embeddings (workspace_id, chunk_id, owner_principal_id, model_id)
    select workspace_id, id, owner_principal_id, 'fake' from made`);
/** The chunks makeOrphans made that are left, and how many of them have their vector. */
const orphansLeft = async () =>
  (
    await fx.admin.execute<{ chunks: number; vectors: number }>(sql`
      select count(*)::int as chunks, count(e.id)::int as vectors
        from chunks c left join chunk_embeddings e on e.chunk_id = c.id
       where c.search @@ to_tsquery('english', 'junk')`)
  )[0];

describe('a write', () => {
  it('queues one job per owner, and an import behind every ordinary write', async () => {
    await putFile(ctx, fx.asA, {
      path: 'import/a.md',
      body: 'Imported',
      baseVersion: 0,
      changeKind: 'import',
    });
    await remember(ctx, fx.asA, {
      text: 'An imported renewal fact',
      folder: 'clients/acme',
      source: { kind: 'import', ref: 'notes/1' },
    });
    await putFile(ctx, fx.asA, { path: 'clients/acme/today.md', body: 'Today', baseVersion: 0 });
    const queued = await fx.waiting();
    expect(queued.map((job) => [job.data.ownerKind, job.priority, job.data.bulk ?? false])).toEqual(
      [
        ['file_version', BULK_PRIORITY, true],
        ['memory', BULK_PRIORITY, true],
        ['file_version', 0, false],
      ],
    );
    expect(queued.map((job) => job.singleton_key)).toEqual(
      queued.map((job) => `${job.data.ownerKind}:${job.data.ownerId}`),
    );
    const order: string[] = [];
    await fx.drain(worker, async (job) => {
      order.push(job.ownerId);
      await indexOwner(fx.deps, job);
    });
    expect(order[0]).toBe(queued[2]?.data.ownerId);
  });
});

describe('rebuildIndex', () => {
  it('only queues: search keeps its rows throughout, orphans go, and a current owner is not embedded again', async () => {
    await fx.admin.execute(sql`
      insert into chunks (workspace_id, owner_kind, owner_id, owner_principal_id, ordinal, text_enc, search)
      values (${fx.kenso}, 'memory', gen_random_uuid(), ${fx.a}, 0, '\\x00', to_tsvector('english', 'junk'))`);
    const before = await count();
    const owners = Number(await liveOwners());
    fx.embedded.length = 0;
    expect(await rebuildIndex(deps, fx.kenso)).toEqual({ owners, orphans: 1 });
    expect(await count()).toBe(before - 1);
    expect(fx.embedded).toEqual([]); // nothing embedded inline
    const seen: number[] = [];
    expect(await fx.drain(worker, undefined, async () => void seen.push(await count()))).toBe(
      owners,
    );
    expect(Math.min(...seen)).toBe(before - 1);
    expect(fx.embedded).toEqual([]);
  });

  it('deletes every orphan, more than one transaction takes, with its vector', async () => {
    const before = await count();
    await makeOrphans(1001);
    expect((await rebuildIndex(deps, fx.kenso)).orphans).toBe(1001);
    expect(await count()).toBe(before);
    const [left] = await fx.admin.execute<{ n: number }>(sql`
      select count(*)::int as n from chunks where search @@ to_tsquery('english', 'junk')`);
    expect(left?.n).toBe(0);
    await fx.drain(worker);
  });

  it('stops at the signal between two batches, and the next rebuild deletes the rest', async () => {
    const before = await count();
    await makeOrphans(1001);
    const stop = new AbortController();
    // The signal comes as soon as the first batch is committed.
    const db = new Proxy(deps.db, {
      get(target, prop, receiver) {
        if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
        return async (...given: Parameters<typeof target.transaction>) => {
          const answer = await target.transaction(...given);
          if ((await count()) < before + 1001) stop.abort();
          return answer;
        };
      },
    });
    const stopped = await rebuildIndex({ ...deps, db }, fx.kenso, { signal: stop.signal });
    expect(stopped.orphans).toBe(500);
    expect(await orphansLeft()).toEqual({ chunks: 501, vectors: 501 });
    expect((await rebuildIndex(deps, fx.kenso)).orphans).toBe(501);
    expect(await orphansLeft()).toEqual({ chunks: 0, vectors: 0 });
    expect(await count()).toBe(before);
    await fx.drain(worker);
  });

  // Task 37: a rebuild's jobs are bulk, so they write chunks only and the sweep's fill embeds them.
  it('with force, re-chunks every owner while search keeps answering, and the fill embeds them', async () => {
    const before = await count();
    const old = await chunkIds();
    fx.embedded.length = 0;
    await rebuildIndex(deps, fx.kenso, { force: true });
    expect(
      (await fx.waiting()).every((job) => job.data.force === true && job.data.bulk === true),
    ).toBe(true);
    const seen: number[] = [];
    await fx.drain(worker, undefined, async () => void seen.push(await count()));
    expect(Math.min(...seen)).toBeGreaterThan(0);
    expect(await count()).toBe(before);
    expect((await chunkIds()).filter((id) => old.includes(id))).toEqual([]);
    expect(fx.embedded).toEqual([]);
    await fx.settle(); // the fill leaves a chunk to its own job for two minutes
    await sweepIndex(deps);
    expect(fx.embedded).toHaveLength(before);
  });

  it('after a restore (no chunks at all), chunks every owner once and the fill embeds each chunk once', async () => {
    await fx.admin.execute(sql`delete from chunk_embeddings`);
    await fx.admin.execute(sql`delete from chunks`);
    fx.embedded.length = 0;
    const owners = Number(await liveOwners());
    expect((await rebuildIndex(deps, fx.kenso)).owners).toBe(owners);
    expect(await fx.drain(worker)).toBe(owners);
    expect(fx.embedded).toEqual([]);
    await fx.settle();
    await sweepIndex(deps);
    const texts = fx.embedded.map((call) => call.text);
    expect(new Set(texts).size).toBe(texts.length);
    expect(await count()).toBe(texts.length);
    // A second rebuild finds everything current, and a second sweep nothing to fill.
    await rebuildIndex(deps, fx.kenso);
    await fx.drain(worker);
    await fx.settle();
    await sweepIndex(deps);
    expect(fx.embedded.map((call) => call.text)).toEqual(texts);
  });
});

describe('sweepIndex', () => {
  it('queues a lost owner once, whoever else queued it, and embeds nothing itself', async () => {
    const { memory } = await remember(ctx, fx.asA, {
      text: 'A renewal fact whose job waits',
      folder: 'clients/acme',
    });
    await fx.age('memories', memory.id);
    fx.embedded.length = 0;
    expect(await sweepIndex(deps)).toEqual({ owners: 1 });
    await sweepIndex(deps);
    await rebuildIndex(deps, fx.kenso);
    expect(await jobsFor(`memory:${memory.id}`)).toHaveLength(1);
    expect(fx.embedded).toEqual([]);
    await fx.drain(worker);
    expect(await sweepIndex(deps)).toEqual({ owners: 0 });
  });

  it('indexes a blank file once: the second sweep queues nothing', async () => {
    await putFile(ctx, fx.asA, { path: 'clients/acme/empty.md', body: '', baseVersion: 0 });
    const v = await fx.versionId('clients/acme/empty.md');
    await fx.admin.execute(
      sql`delete from pgboss.job where singleton_key = ${`file_version:${v}`}`,
    );
    await fx.age('file_versions', v);
    expect(await sweepIndex(deps)).toEqual({ owners: 1 });
    await fx.drain(worker);
    expect(await sweepIndex(deps)).toEqual({ owners: 0 });
    expect(await jobsFor(`file_version:${v}`)).toEqual([]);
  });
});

describe('a force rebuild', () => {
  it('is not dropped behind an ordinary job that waits for the same owner', async () => {
    await fx.drain(worker);
    const ownerId = await fx.versionId('clients/beta/notes.md');
    const job = { workspaceId: fx.kenso, ownerKind: 'file_version' as const, ownerId };
    await enqueueChunk(ctx, job); // an ordinary job for an owner that is already current
    await rebuildIndex(deps, fx.kenso, { force: true });
    const waiting = (await fx.waiting()).filter((row) => row.data.ownerId === ownerId);
    expect(waiting.map((row) => [row.singleton_key, row.data.force ?? false])).toEqual([
      [`file_version:${ownerId}`, false],
      [`file_version:${ownerId}:force`, true],
    ]);
    const chunkOf = async () =>
      (
        await fx.admin.execute<{ id: string }>(
          sql`select id from chunks where owner_id = ${ownerId}`,
        )
      ).map((row) => row.id);
    const before = await chunkOf();
    fx.embedded.length = 0;
    await fx.drain(worker);
    // The ordinary job ran first and skipped the owner as current; the force job re-chunked it
    // (a bulk job: the fill pass embeds it).
    const after = await chunkOf();
    expect(after).toHaveLength(before.length);
    expect(after.filter((id) => before.includes(id))).toEqual([]);
    expect(fx.embedded).toEqual([]);
  });
});

describe('the sweep across workspaces', () => {
  it('takes at most 500 owners of one workspace a pass, oldest first, and the others still', async () => {
    const seed = (workspaceId: string, n: number) =>
      fx.admin.execute(sql`
        insert into memories (workspace_id, owner_principal_id, author_principal_id, text_enc, dedupe_key, created_at)
        select ${workspaceId}, ${fx.a}, ${fx.a}, '\\x00'::bytea, 'cap-' || n,
               now() - interval '1 hour' - n * interval '1 second'
          from generate_series(1, ${n}) n`);
    await seed(fx.kenso, 600);
    await seed(fx.other, 3);
    try {
      const listed = await fx.admin.execute<{ workspace_id: string; owner_id: string }>(
        sql`select workspace_id, owner_id from unchunked_owners()`,
      );
      const of = (workspaceId: string) =>
        listed.filter((row) => row.workspace_id === workspaceId).map((row) => row.owner_id);
      expect([of(fx.kenso).length, of(fx.other).length]).toEqual([500, 3]);
      const oldest = await fx.admin.execute<{ id: string }>(sql`
        select id from memories where workspace_id = ${fx.kenso} and dedupe_key like 'cap-%'
        order by created_at, id limit 500`);
      expect(new Set(of(fx.kenso))).toEqual(new Set(oldest.map((row) => row.id)));
    } finally {
      await fx.admin.execute(sql`delete from memories where dedupe_key like 'cap-%'`);
    }
  });
});

describe('a revoke during a chunk write', () => {
  it('waits for the write, so the key-revoke delete leaves no chunk behind', async () => {
    await putFile(ctx, fx.asAInOther, { path: 'race.md', body: 'Renewal race', baseVersion: 0 });
    const v = await fx.versionId('race.md', fx.other);
    const [row] = await fx.admin.execute<{ node_id: string }>(
      sql`select node_id from file_versions where id = ${v}`,
    );
    // Hold the node's write lock, which indexOwner takes after its key check and before it writes.
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = fx.admin.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${row?.node_id}, 0))`);
      locked();
      await released;
    });
    await isLocked;
    const indexing = indexOwner(fx.deps, {
      workspaceId: fx.other,
      ownerKind: 'file_version',
      ownerId: v,
    });
    for (let waited = 0; ; waited += 25) {
      const [blocked] = await fx.admin.execute<{ n: number }>(sql`
        select count(*)::int as n from pg_locks
        where locktype = 'advisory' and not granted
          and database = (select oid from pg_database where datname = current_database())`);
      if ((blocked?.n ?? 0) > 0) break;
      if (waited > 10_000) throw new Error('indexOwner never reached its write lock');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    // The revoke commits, then the key-revoke job deletes the workspace's search data.
    const revoking = fx.admin
      .execute(sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.other}`)
      .then(() => deleteSearchData(fx.deps.db, fx.other));
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await holder;
    await indexing;
    await revoking;
    expect(await count(fx.other)).toBe(0);
  });
});
