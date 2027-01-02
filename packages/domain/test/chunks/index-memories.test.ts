// DEV-35560: the bulk memory jobs one fetch brings are indexed as a set (indexMemories). What it
// writes is what indexOwner writes for the same memory, and every job it cannot add a chunk for
// without replacing, waiting or embedding is handed back for indexOwner.
import { randomUUID } from 'node:crypto';
import type { ChunkJob } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { indexMemories, indexOwner } from '../../src/chunks/index-owner.ts';
import { IntegrityError } from '../../src/crypto/fields.ts';
import { createFolder } from '../../src/tree/folders.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
let folder: string;
let deep: string;
beforeAll(async () => {
  fx = await setup();
  await createFolder(fx.ctx, fx.asA, { path: 'clients/acme/renewals' });
  folder = await fx.nodeId('clients/acme');
  deep = await fx.nodeId('clients/acme/renewals');
});
afterAll(() => fx?.close());

const job = (ownerId: string, more: Partial<ChunkJob> = {}): ChunkJob => ({
  workspaceId: fx.kenso,
  ownerKind: 'memory',
  ownerId,
  ...more,
});
const bulk = (ownerId: string, more: Partial<ChunkJob> = {}) =>
  job(ownerId, { bulk: true, ...more });

/** Everything of a memory's chunks and vectors but ids, times and the ciphertext's bytes. */
async function indexed(ownerId: string) {
  const rows = await fx.admin.execute<{
    id: string;
    text_enc: Buffer;
    node_id: string | null;
    owner_principal_id: string | null;
    ordinal: number;
    context_version: number;
    access_keys: string[] | null;
    search: string;
    vectors: { model: string; node: string | null; owner: string | null; embedding: string }[];
  }>(sql`
    select c.id, c.text_enc, c.node_id, c.owner_principal_id, c.ordinal, c.context_version,
           c.access_keys, c.search::text as search,
           coalesce((select jsonb_agg(jsonb_build_object('model', e.model_id, 'node', e.node_id,
                       'owner', e.owner_principal_id, 'embedding', e.embedding::text) order by e.model_id)
                       from chunk_embeddings e where e.chunk_id = c.id), '[]'::jsonb) as vectors
    from chunks c where c.owner_id = ${ownerId} order by c.ordinal, c.id`);
  return Promise.all(
    rows.map(async ({ id, text_enc, ...row }) => ({
      ...row,
      bytes: text_enc.length,
      text: await fx.plain(id, text_enc),
    })),
  );
}

/** Resolves when `n` backends of this test's database wait for a lock; fails after 20 seconds. */
async function untilWaiting(n: number): Promise<void> {
  for (let tries = 0; tries < 800; tries++) {
    const [row] = await fx.admin.execute<{ n: number }>(sql`
      select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock'`);
    if ((row?.n ?? 0) >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Fewer than ${n} backends waited for a lock`);
}

const gate = () => {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
};

describe('memories indexed as a set', () => {
  it('get the rows indexOwner writes: in a folder, private, archived, blank or long', async () => {
    const kinds: [string, string | null, string][] = [
      ['Acme moved its renewal to April', folder, 'unreviewed'],
      ['The renewal call is on the first Monday', deep, 'accepted'],
      ['I prefer short renewal emails', null, 'accepted'],
      ['An archived note on the renewal of 2024', folder, 'archived'],
      ['   \n\t ', folder, 'accepted'],
      ['', null, 'unreviewed'],
      [`A long one. ${'Renewal comes round twice a year. '.repeat(60)}`, deep, 'unreviewed'],
    ];
    const alone: string[] = [];
    const set: string[] = [];
    for (const [text, at, status] of kinds) {
      alone.push(await fx.addMemory(text, at, status));
      set.push(await fx.addMemory(text, at, status));
    }
    for (const id of alone) await indexOwner(fx.deps, bulk(id));
    fx.embedded.length = 0;
    expect(
      await indexMemories(
        fx.deps,
        fx.kenso,
        set.map((id) => bulk(id)),
      ),
    ).toEqual([]);
    expect(fx.embedded).toEqual([]);
    for (const [i, id] of set.entries()) {
      const rows = await indexed(id);
      expect(rows).toHaveLength(1);
      expect(rows).toEqual(await indexed(alone[i] as string));
      expect(rows[0]?.vectors).toEqual([]);
    }
  });

  // A job that embeds reads the key and the workspace's embedder for itself, right before it
  // sends the text out: a set opens every text first, so it takes no such job.
  it('hand back every job that embeds, with nothing opened, written or sent', async () => {
    const ids = [
      await fx.addMemory('An ordinary renewal', folder),
      await fx.addMemory('Another ordinary renewal', null),
    ];
    const jobs = ids.map((id) => job(id));
    fx.embedded.length = 0;
    const transactions = vi.spyOn(fx.deps.db, 'transaction');
    try {
      expect(await indexMemories(fx.deps, fx.kenso, jobs)).toEqual(jobs);
      expect(transactions).not.toHaveBeenCalled();
    } finally {
      transactions.mockRestore();
    }
    expect(fx.embedded).toEqual([]);
    for (const id of ids) expect(await fx.chunksOf(id)).toEqual([]);
  });

  it('skip a memory that is current, and hand back each one whose chunks indexOwner replaces or drops', async () => {
    const current = await fx.addMemory('The renewal is current', folder);
    const forced = await fx.addMemory('The renewal is forced', folder);
    const moved = await fx.addMemory('The renewal moved', folder);
    const retired = await fx.addMemory('The renewal is retired', folder);
    const fresh = await fx.addMemory('The renewal is new', null);
    const theirs = await fx.addMemory('The renewal a job of another workspace names', null);
    for (const id of [current, forced, moved, retired]) await indexOwner(fx.deps, job(id));
    await fx.admin.execute(sql`update memories set folder_node_id = ${deep} where id = ${moved}`);
    await fx.admin.execute(
      sql`update memories set status = 'retired', valid_to = now() where id = ${retired}`,
    );
    const before = await indexed(current);
    const [chunk] = await fx.chunksOf(current);
    const gone = bulk(randomUUID());
    const twice = bulk(fresh, { force: true });
    const file: ChunkJob = {
      workspaceId: fx.kenso,
      ownerKind: 'file_version',
      ownerId: randomUUID(),
      bulk: true,
    };
    // A job of another workspace that names a memory of this one: only its workspace keeps it out.
    const elsewhere: ChunkJob = { ...bulk(theirs), workspaceId: fx.other };
    const jobs = [
      bulk(current),
      bulk(forced, { force: true }),
      bulk(moved),
      bulk(retired),
      gone,
      bulk(fresh),
      twice,
      file,
      elsewhere,
    ];
    const left = await indexMemories(fx.deps, fx.kenso, jobs);
    expect(new Set(left)).toEqual(
      new Set([jobs[1], jobs[2], jobs[3], gone, twice, file, elsewhere]),
    );
    expect(await indexed(current)).toEqual(before);
    expect((await fx.chunksOf(current))[0]?.id).toBe(chunk?.id);
    expect(await fx.chunksOf(fresh)).toMatchObject([{ owner_principal_id: fx.a, model_id: null }]);
    expect(await fx.chunksOf(theirs)).toEqual([]);
    // Nothing of the others was touched: indexOwner still has all of it to do.
    expect(await fx.chunksOf(moved)).toMatchObject([{ node_id: folder }]);
    expect(await fx.chunksOf(retired)).toHaveLength(1);
    for (const one of left.filter((j) => j.ownerKind === 'memory' && j.workspaceId === fx.kenso)) {
      await indexOwner(fx.deps, one);
    }
    expect(await fx.chunksOf(moved)).toMatchObject([{ node_id: deep }]);
    expect(await fx.chunksOf(retired)).toEqual([]);
  });

  it('write nothing for a memory that changed between the read and the write, and hand back one that got a chunk', async () => {
    const stays = await fx.addMemory('The renewal stays', folder);
    const retires = await fx.addMemory('The renewal retires', folder);
    const moves = await fx.addMemory('The renewal moves', folder);
    const raced = await fx.addMemory('The renewal was raced', folder);
    // The write waits for the key row; the read before it does not.
    const held = gate();
    const release = gate();
    const holder = fx.admin.transaction(async (tx) => {
      await tx.execute(
        sql`select 1 from workspace_keys where workspace_id = ${fx.kenso} for update`,
      );
      held.open();
      await release.opened;
    });
    await held.opened;
    const jobs = [stays, retires, moves, raced].map((id) => bulk(id));
    const run = indexMemories(fx.deps, fx.kenso, jobs);
    await untilWaiting(1);
    await fx.admin.execute(
      sql`update memories set status = 'retired', valid_to = now() where id = ${retires}`,
    );
    await fx.admin.execute(sql`update memories set folder_node_id = ${deep} where id = ${moves}`);
    await fx.admin.execute(sql`
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      values (${fx.kenso}, 'memory', ${raced}, ${folder}, 0, '\\x00'::bytea, ''::tsvector)`);
    release.open();
    await holder;
    expect(await run).toEqual([jobs[3]]);
    expect(await fx.chunksOf(stays)).toMatchObject([{ node_id: folder, model_id: null }]);
    expect(await fx.chunksOf(retires)).toEqual([]);
    expect(await fx.chunksOf(moves)).toEqual([]);
    expect(await fx.chunksOf(raced)).toHaveLength(1);
  });

  it('do not wait for a memory whose lock another writer holds: that one is handed back', async () => {
    const busy = await fx.addMemory('The renewal is being moved', folder);
    const free = await fx.addMemory('The renewal is free', folder);
    const held = gate();
    const release = gate();
    const holder = fx.admin.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${busy}, 0))`);
      held.open();
      await release.opened;
    });
    await held.opened;
    try {
      const jobs = [bulk(busy), bulk(free)];
      expect(await indexMemories(fx.deps, fx.kenso, jobs)).toEqual([jobs[0]]);
      expect(await fx.chunksOf(busy)).toEqual([]);
      expect(await fx.chunksOf(free)).toHaveLength(1);
    } finally {
      release.open();
      await holder;
    }
  });

  it('hand back a memory that does not open, which then fails alone, and index the rest', async () => {
    const good = await fx.addMemory('The renewal opens', folder);
    const bad = await fx.addMemory('The renewal does not open', folder);
    await fx.admin.execute(
      sql`update memories set text_enc = set_byte(text_enc, 20, get_byte(text_enc, 20) # 1) where id = ${bad}`,
    );
    const jobs = [bulk(bad), bulk(good)];
    expect(await indexMemories(fx.deps, fx.kenso, jobs)).toEqual([jobs[0]]);
    expect(await fx.chunksOf(good)).toHaveLength(1);
    await expect(indexOwner(fx.deps, bulk(bad))).rejects.toBeInstanceOf(IntegrityError);
    expect(await fx.chunksOf(bad)).toEqual([]);
  });

  // The purge takes a deleted folder's row and its chunks' rows; lock_chunk_nodes takes every folder
  // of the set first, lowest id first. The insert's own foreign key takes them in the rows' order.
  it('take the folders of a set in id order before the first row is written', async () => {
    const [low, high] = [folder, deep].sort() as [string, string];
    const first = await fx.addMemory('The renewal in the folder of the higher id', high);
    const second = await fx.addMemory('The renewal in the folder of the lower id', low);
    const held = gate();
    const release = gate();
    const holder = fx.admin.transaction(async (tx) => {
      await tx.execute(sql`select 1 from nodes where id = ${low} for update`);
      held.open();
      await release.opened;
    });
    await held.opened;
    const run = indexMemories(fx.deps, fx.kenso, [bulk(first), bulk(second)]);
    try {
      await untilWaiting(1);
      // The set waits for the lower folder with nothing of the higher one held.
      await fx.admin.transaction((tx) =>
        tx.execute(sql`select 1 from nodes where id = ${high} for update nowait`),
      );
    } finally {
      release.open();
      await holder;
    }
    expect(await run).toEqual([]);
    expect(await fx.chunksOf(first)).toMatchObject([{ node_id: high }]);
    expect(await fx.chunksOf(second)).toMatchObject([{ node_id: low }]);
  });

  it('write nothing once the batch is told to stop, and hand back what it had to write', async () => {
    const current = await fx.addMemory('The renewal was indexed before the stop', folder);
    const waiting = await fx.addMemory('The renewal waits for the next run', folder);
    await indexOwner(fx.deps, bulk(current));
    const jobs = [bulk(current), bulk(waiting)];
    const transactions = vi.spyOn(fx.deps.db, 'transaction');
    try {
      expect(await indexMemories(fx.deps, fx.kenso, jobs, AbortSignal.abort())).toEqual([jobs[1]]);
      expect(transactions).toHaveBeenCalledTimes(1); // the read; no write is opened after a stop
    } finally {
      transactions.mockRestore();
    }
    expect(await fx.chunksOf(waiting)).toEqual([]);
  });

  // The write waits for the key row (a revoke under way) or a folder's row (the purge): a stop that
  // comes while it waits is seen before the insert.
  it('write nothing when told to stop while the write waited, and hand back what it had to write', async () => {
    const ids = [
      await fx.addMemory('The renewal waits behind the key row', folder),
      await fx.addMemory('The renewal waits there too', null),
    ];
    const held = gate();
    const release = gate();
    const holder = fx.admin.transaction(async (tx) => {
      await tx.execute(
        sql`select 1 from workspace_keys where workspace_id = ${fx.kenso} for update`,
      );
      held.open();
      await release.opened;
    });
    await held.opened;
    const stop = new AbortController();
    const jobs = ids.map((id) => bulk(id));
    const run = indexMemories(fx.deps, fx.kenso, jobs, stop.signal);
    try {
      await untilWaiting(1);
      stop.abort();
    } finally {
      release.open();
      await holder;
    }
    expect(await run).toEqual(jobs);
    for (const id of ids) expect(await fx.chunksOf(id)).toEqual([]);
    // Not told to stop, the same set is written.
    expect(await indexMemories(fx.deps, fx.kenso, jobs)).toEqual([]);
    for (const id of ids) expect(await fx.chunksOf(id)).toHaveLength(1);
  });

  // The insert's foreign key takes each private memory's owner row for key share, row by row.
  // Lowest id first, as the folders: a set never holds a higher row while it waits for a lower one.
  it('take the owners of a set in id order', async () => {
    const [{ id: b } = { id: '' }] = await fx.admin.execute<{ id: string }>(sql`
      insert into principals (kind, display_name, email, current_workspace_id)
      values ('user', 'b@test', ${`b-${randomUUID()}@test`}, ${fx.kenso}) returning id`);
    const [low, high] = [fx.a, b].sort() as [string, string];
    const memoryOf = async (owner: string, text: string) => {
      const id = await fx.addMemory(text, null);
      await fx.admin.execute(
        sql`update memories set owner_principal_id = ${owner} where id = ${id}`,
      );
      return id;
    };
    const first = await memoryOf(high, 'The renewal of the person with the higher id');
    const second = await memoryOf(low, 'The renewal of the person with the lower id');
    const held = gate();
    const release = gate();
    const holder = fx.admin.transaction(async (tx) => {
      await tx.execute(sql`select 1 from principals where id = ${low} for update`);
      held.open();
      await release.opened;
    });
    await held.opened;
    const run = indexMemories(fx.deps, fx.kenso, [bulk(first), bulk(second)]);
    try {
      await untilWaiting(1);
      // The set waits for the lower owner with nothing of the higher one held.
      await fx.admin.transaction((tx) =>
        tx.execute(sql`select 1 from principals where id = ${high} for update nowait`),
      );
    } finally {
      release.open();
      await holder;
    }
    expect(await run).toEqual([]);
    expect(await fx.chunksOf(first)).toMatchObject([{ owner_principal_id: high }]);
    expect(await fx.chunksOf(second)).toMatchObject([{ owner_principal_id: low }]);
  });

  it('write nothing while the workspace key is revoked', async () => {
    const id = await fx.addMemory('The renewal of a revoked workspace', folder);
    await fx.admin.execute(
      sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.kenso}`,
    );
    try {
      expect(await indexMemories(fx.deps, fx.kenso, [bulk(id)])).toEqual([]);
      expect(await fx.chunksOf(id)).toEqual([]);
    } finally {
      await fx.admin.execute(
        sql`update workspace_keys set state = 'active' where workspace_id = ${fx.kenso}`,
      );
    }
  });

  // 18 round trips a memory against a handful for the set: measured 11 to 19 times faster at 20 a set
  // (DEV-35560). Each round times both, in turns, on the same connection, so a slow machine slows both.
  it('take less than a third of the time indexOwner takes for the same 60 memories, 20 a set', async () => {
    const make = async (round: number, tag: string) => {
      const ids: string[] = [];
      for (let i = 0; i < 60; i++) {
        ids.push(await fx.addMemory(`Renewal ${tag} ${round} number ${i}`, i % 2 ? folder : null));
      }
      return ids.map((id) => bulk(id));
    };
    const ratios: number[] = [];
    for (let round = 0; round < 3; round++) {
      const alone = await make(round, 'alone');
      const set = await make(round, 'set');
      let at = performance.now();
      for (const one of alone) await indexOwner(fx.deps, one);
      const slow = performance.now() - at;
      at = performance.now();
      for (let i = 0; i < set.length; i += 20) {
        expect(await indexMemories(fx.deps, fx.kenso, set.slice(i, i + 20))).toEqual([]);
      }
      ratios.push(slow / (performance.now() - at));
      const [count] = await fx.admin.execute<{ n: number }>(sql`
        select count(*)::int as n from chunks
         where owner_id = any (${`{${set.map((j) => j.ownerId).join(',')}}`}::uuid[])`);
      expect(count?.n).toBe(60);
      // One round that shows it is enough: on a machine with no time to spare, three rounds ran
      // past the test's 30 seconds.
      if (ratios.some((ratio) => ratio > 3)) break;
    }
    expect(Math.max(...ratios)).toBeGreaterThan(3);
  });
});
