// Task 37: chunks first, vectors after. Full text finds an owner from its chunk write on; an
// ordinary job embeds it right after, a bulk job never, and the fill pass embeds what has no row.
import { type PgBoss, QUEUES } from '@onebrain/core';
import { withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { enqueueChunk } from '../../src/chunks/enqueue.ts';
import { type IndexDeps, indexOwner } from '../../src/chunks/index-owner.ts';
import { splitMarkdown } from '../../src/chunks/split.ts';
import { sweepIndex } from '../../src/chunks/sweep.ts';
import { fillEmbeddings, missingChunks } from '../../src/embeddings/reembed.ts';
import { putFile } from '../../src/files/put.ts';
import { deleteSearchData } from '../../src/lifecycle/revoke.ts';
import { search } from '../../src/search/search.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import type { Ctx, Embedder } from '../../src/types.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
let fake: Embedder; // the fixture's recording embedder, as the fill pass takes it
beforeAll(async () => {
  fx = await setup();
  fake = { modelId: 'fake', embed: fx.deps.embed };
});
afterAll(() => fx?.close());

const fileJob = (ownerId: string, workspaceId = fx.kenso) => ({
  workspaceId,
  ownerKind: 'file_version' as const,
  ownerId,
});
const memoryJob = (ownerId: string) => ({
  workspaceId: fx.kenso,
  ownerKind: 'memory' as const,
  ownerId,
});
const write = async (path: string, body: string, baseVersion = 0) => {
  await putFile(fx.ctx, fx.asA, { path, body, baseVersion });
  return fx.versionId(path);
};
/** What full text finds for a, with no query vector: paths for files, ids for memories. */
const found = async (query: string) =>
  (await search(fx.ctx, fx.asA, { query })).data.map((hit) => hit.path ?? hit.id);
const counts = async (ownerId: string) =>
  (
    await fx.admin.execute<{ chunks: number; vectors: number }>(sql`
      select count(distinct c.id)::int as chunks, count(e.id)::int as vectors
      from chunks c left join chunk_embeddings e on e.chunk_id = c.id
      where c.owner_id = ${ownerId}`)
  )[0];
/** The workspace's chunks without a 'fake' row, newest first, as the fill pass should take them. */
const missing = async () =>
  (
    await fx.admin.execute<{ id: string }>(sql`
      select c.id from chunks c
      where c.workspace_id = ${fx.kenso} and octet_length(c.text_enc) > 31
        and not exists (select 1 from chunk_embeddings e where e.chunk_id = c.id and e.model_id = 'fake')
      order by c.created_at desc, c.id desc`)
  ).map((row) => row.id);
const chunkIdOf = async (ownerId: string) =>
  (
    await fx.admin.execute<{ id: string }>(sql`select id from chunks where owner_id = ${ownerId}`)
  ).map((row) => row.id);
/** fx.deps with an embedder that runs `between` after the chunks commit and before the vectors' write. */
const pausing = (between: () => Promise<unknown>): IndexDeps => ({
  ...fx.deps,
  embed: async (text, kind) => {
    await between();
    return fx.deps.embed(text, kind);
  },
});
const logLines = () => {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => {
    lines.push(line);
  });
  return { lines, restore: () => spy.mockRestore() };
};

describe('an ordinary chunk job', () => {
  it('commits the chunks first, so full text finds them while they embed, then writes their vectors', async () => {
    const v = await write('notes/ordinary.md', '# Ordinary\nThe quarterly zephyr review.');
    let during: string[] = [];
    await indexOwner(
      pausing(async () => {
        during = await found('zephyr');
      }),
      fileJob(v),
    );
    expect(during).toEqual(['notes/ordinary.md']);
    expect(await counts(v)).toEqual({ chunks: 1, vectors: 1 });
    expect(await found('zephyr')).toEqual(['notes/ordinary.md']);
  });

  it('keeps its chunks when the embedder throws, succeeds, logs one line without content, and a fill pass adds the vectors', async () => {
    const v = await write('notes/down.md', '# Down\nThe xylophone budget.');
    const failing: IndexDeps = {
      ...fx.deps,
      embed: async () => {
        throw new Error('endpoint refused: The xylophone budget.');
      },
    };
    const log = logLines();
    try {
      await expect(indexOwner(failing, fileJob(v))).resolves.toEqual({ chunks: 1 });
    } finally {
      log.restore();
    }
    expect(log.lines).toHaveLength(1);
    expect(JSON.parse(log.lines[0] as string)).toMatchObject({
      level: 'warn',
      message: 'Chunks written without vectors; the fill pass embeds them',
      workspaceId: fx.kenso,
      ownerId: v,
    });
    expect(log.lines[0]).not.toContain('xylophone');
    expect(await counts(v)).toEqual({ chunks: 1, vectors: 0 });
    expect(await found('xylophone')).toEqual(['notes/down.md']);
    // Missing vectors alone do not re-chunk: the next ordinary job skips the owner.
    const ids = await chunkIdOf(v);
    fx.embedded.length = 0;
    await indexOwner(fx.deps, fileJob(v));
    expect(fx.embedded).toEqual([]);
    expect(await chunkIdOf(v)).toEqual(ids);

    const fill = await fillEmbeddings(fx.deps, fake, fx.kenso, { settleMs: 0 });
    expect(fill).toEqual({ embedded: 1, complete: true });
    expect(await counts(v)).toEqual({ chunks: 1, vectors: 1 });
    expect(await chunkIdOf(v)).toEqual(ids);
  });
});

describe('a file of more than 1,000 pieces', () => {
  it('is written in batches, each piece with its own vector at its own ordinal', async () => {
    const body = Array.from({ length: 1_050 }, (_, i) => `# H${i}\nText ${i}.`).join('\n');
    const pieces = splitMarkdown(body);
    expect(pieces).toHaveLength(1_050);
    const v = await write('notes/long.md', body);
    expect(await indexOwner(fx.deps, fileJob(v))).toEqual({ chunks: 1_050 });
    expect(await counts(v)).toEqual({ chunks: 1_050, vectors: 1_050 });
    const rows = await fx.admin.execute<{ ordinal: number; embedding: string }>(sql`
      select c.ordinal, e.embedding::text as embedding from chunks c
      join chunk_embeddings e on e.chunk_id = c.id
      where c.owner_id = ${v} and c.ordinal in (0, 999, 1000, 1049) order by c.ordinal`);
    // Each piece is embedded after its context line (chunks/context.ts).
    const line = 'Context: long in notes\n\n';
    for (const row of rows) {
      const hot = (JSON.parse(row.embedding) as number[]).indexOf(1);
      expect([row.ordinal, hot]).toEqual([
        row.ordinal,
        `${line}${pieces[row.ordinal] as string}`.length % 1024,
      ]);
    }
    expect(rows).toHaveLength(4);
  });
});

describe('a bulk chunk job', () => {
  it('writes chunks only; the fill pass embeds them newest first, stops at its limit, and the next pass goes on', async () => {
    const memories: string[] = [];
    for (let i = 0; i < 7; i++) memories.push(await fx.addMemory(`Walrus fact number ${i}`, null));
    fx.embedded.length = 0;
    for (const id of memories) await indexOwner(fx.deps, { ...memoryJob(id), bulk: true });
    expect(fx.embedded).toEqual([]);
    expect(new Set(await found('walrus'))).toEqual(new Set(memories));
    const order = await missing();
    // The newest owner's chunk first.
    expect(order).toEqual((await Promise.all(memories.map(chunkIdOf))).flat().reverse());

    let left = order;
    const pass = async (deadline: number, embedder = fake) => {
      const result = await fillEmbeddings(fx.deps, embedder, fx.kenso, {
        deadline,
        batch: 3,
        settleMs: 0,
      });
      left = await missing();
      return result;
    };
    const filled = () => order.filter((id) => !left.includes(id));
    // A deadline already past. A batch in one request (a remote embedder's embedMany): one batch
    // of 3, then it stops. One text at a time (the local model): one text. The next pass goes on.
    const batched: Embedder = {
      ...fake,
      embedMany: (texts, kind) => Promise.all(texts.map((text) => fake.embed(text, kind))),
    };
    expect(await pass(0, batched)).toEqual({ embedded: 3, complete: false });
    expect(filled()).toEqual(order.slice(0, 3));
    expect(await pass(0)).toEqual({ embedded: 1, complete: false });
    expect(filled()).toEqual(order.slice(0, 4));
    expect(await pass(Number.POSITIVE_INFINITY)).toEqual({ embedded: 3, complete: true });
    expect(left).toEqual([]);
    expect(fx.embedded).toHaveLength(7);
  });

  it('is filled by the sweep, which sets no re-embed', async () => {
    const id = await fx.addMemory('A narwhal fact from an import', null);
    await indexOwner(fx.deps, { ...memoryJob(id), bulk: true });
    expect(await counts(id)).toEqual({ chunks: 1, vectors: 0 });
    const listed = async () =>
      (
        await fx.admin.execute<{ workspace_id: string }>(sql`select * from fill_pending('fake')`)
      ).map((row) => row.workspace_id);
    // Left to its own job for two minutes (task 39), then listed.
    expect(await listed()).toEqual([]);
    await fx.settle();
    expect(await listed()).toEqual([fx.kenso]);
    const queue = { send: async () => null, insert: async () => null };
    await sweepIndex({ ...fx.deps, queue: queue as never });
    expect(await counts(id)).toEqual({ chunks: 1, vectors: 1 });
    expect(await listed()).toEqual([]);
    expect(await fx.admin.execute(sql`select 1 from embedding_settings`)).toHaveLength(0);
    // A blank file's marker chunk is 31 bytes in v1 and never gets a vector: it must not list
    // the workspace (90-envelope-v1.sql).
    const blank = await write('notes/blank-fill.md', '');
    await indexOwner(fx.deps, fileJob(blank));
    await fx.settle();
    expect(await listed()).toEqual([]);
  });

  it('finds its work through chunks_fill_idx, newest first, with no sort and no sequential scan', async () => {
    const plan = async (after: { createdAt: string; id: string } | null) => {
      const rows = await withWorkspaceWorker(fx.deps.db, fx.kenso, async (tx) => {
        await tx.execute(
          sql`select set_config('enable_seqscan', 'off', true), set_config('enable_sort', 'off', true)`,
        );
        return tx.execute(sql`explain (format json) ${missingChunks(fx.kenso, 'fake', after, 64)}`);
      });
      const nodes: { type: string; index?: string; direction?: string }[] = [];
      const walk = (node: Record<string, unknown>) => {
        nodes.push({
          type: node['Node Type'] as string,
          ...(node['Index Name'] ? { index: node['Index Name'] as string } : {}),
          ...(node['Scan Direction'] ? { direction: node['Scan Direction'] as string } : {}),
        });
        for (const child of (node.Plans as Record<string, unknown>[] | undefined) ?? [])
          walk(child);
      };
      const cell = Object.values(rows[0] as Record<string, unknown>)[0];
      const json = (typeof cell === 'string' ? JSON.parse(cell) : cell) as {
        Plan: Record<string, unknown>;
      }[];
      walk((json[0] as { Plan: Record<string, unknown> }).Plan);
      return nodes;
    };
    const [newest] = await fx.admin.execute<{ created_at: string; id: string }>(
      sql`select created_at::text, id from chunks order by created_at desc limit 1`,
    );
    for (const after of [null, { createdAt: newest?.created_at ?? '', id: newest?.id ?? '' }]) {
      const nodes = await plan(after);
      expect(nodes).toContainEqual({
        type: 'Index Scan',
        index: 'chunks_fill_idx',
        direction: 'Backward',
      });
      expect(nodes.map((node) => node.index)).toContain('chunk_embeddings_unique');
      // No read of every chunk or every row of the workspace: no scan in bulk, no sort, no hash.
      for (const type of ['Seq Scan', 'Sort', 'Materialize', 'Bitmap Heap Scan', 'Hash']) {
        expect(nodes.map((node) => node.type)).not.toContain(type);
      }
    }
  });
});

describe('50 bulk owners and then one ordinary write', () => {
  let ctx: Ctx;
  let worker: PgBoss;
  beforeAll(async () => {
    ctx = { ...fx.ctx, queue: await fx.queue('app') };
    worker = await fx.queue('worker');
  });

  it('the ordinary write has its vectors after its own job, before any bulk job runs', async () => {
    const bulk: string[] = [];
    for (let i = 0; i < 50; i++) {
      const id = await fx.addMemory(`Imported otter fact ${i}`, null);
      await enqueueChunk(ctx, memoryJob(id), { bulk: true });
      bulk.push(id);
    }
    await putFile(ctx, fx.asA, { path: 'notes/today.md', body: 'Today: pelican.', baseVersion: 0 });
    const today = await fx.versionId('notes/today.md');
    const queued = await fx.waiting();
    expect(queued.filter((job) => job.data.bulk === true)).toHaveLength(50);
    expect(queued.find((job) => job.data.ownerId === today)?.data.bulk).toBeUndefined();

    fx.embedded.length = 0;
    const ran: string[] = [];
    let afterFirst: { chunks: number; vectors: number } | undefined;
    await fx.drain(
      worker,
      async (job) => {
        ran.push(job.ownerId);
        await indexOwner(fx.deps, job);
      },
      async () => {
        if (ran.length === 1) afterFirst = await counts(today);
      },
    );
    expect(ran[0]).toBe(today);
    expect(afterFirst).toEqual({ chunks: 1, vectors: 1 });
    expect(fx.embedded).toEqual([
      { text: 'Context: today in notes\n\nToday: pelican.', kind: 'document' },
    ]);
    for (const id of bulk) expect(await counts(id)).toEqual({ chunks: 1, vectors: 0 });
    // Full text finds them (search answers a page of them).
    const otters = await found('otter');
    expect(otters.length).toBeGreaterThan(0);
    expect(otters.every((id) => bulk.includes(id))).toBe(true);
    const [job] = await fx.admin.execute<{ n: number }>(
      sql`select count(*)::int as n from pgboss.job where name = ${QUEUES.chunk} and state <> 'completed'`,
    );
    expect(job?.n).toBe(0);
  });
});

describe('between the chunks and the vectors', () => {
  it('a re-chunk of the same owner: the stale chunks get no vector, and the job does not fail on the foreign key', async () => {
    const v = await write('notes/rechunk.md', 'A heron plan.');
    await expect(
      indexOwner(
        pausing(() => indexOwner(fx.deps, { ...fileJob(v), force: true })),
        fileJob(v),
      ),
    ).resolves.toEqual({ chunks: 1 });
    expect(await counts(v)).toEqual({ chunks: 1, vectors: 1 });
  });

  it('a file replaced: no stale vector is written and the job does not fail', async () => {
    const v1 = await write('notes/replaced.md', 'The old ibis plan.');
    let v2 = '';
    await expect(
      indexOwner(
        pausing(async () => {
          v2 = await write('notes/replaced.md', 'The new ibis plan.', 1);
        }),
        fileJob(v1),
      ),
    ).resolves.toEqual({ chunks: 1 });
    // The new version's job has not run yet: v1's chunks still answer full text, with no vector.
    expect(await counts(v1)).toEqual({ chunks: 1, vectors: 0 });
    await indexOwner(fx.deps, fileJob(v2));
    expect(await counts(v1)).toEqual({ chunks: 0, vectors: 0 });
    expect(await counts(v2)).toEqual({ chunks: 1, vectors: 1 });
  });

  it('a file deleted: no vector is written, and the delete job removes the chunks', async () => {
    const v = await write('notes/deleted.md', 'A doomed egret plan.');
    await indexOwner(
      pausing(() => deleteNode(fx.ctx, fx.asA, { path: 'notes/deleted.md' })),
      fileJob(v),
    );
    expect(await counts(v)).toEqual({ chunks: 1, vectors: 0 });
    await indexOwner(fx.deps, fileJob(v)); // the job the delete queued
    expect(await counts(v)).toEqual({ chunks: 0, vectors: 0 });
  });

  it('a model change: nothing is written for the old model, and the job does not fail', async () => {
    const v = await write('notes/model.md', 'A crane plan.');
    try {
      await expect(
        indexOwner(
          pausing(() =>
            fx.admin.execute(sql`
              insert into embedding_settings (workspace_id, provider, endpoint, model, model_id, reindexing)
              values (${fx.kenso}, 'remote', 'https://203.0.113.10/v1', 'm', 'm@203.0.113.10/v1', true)`),
          ),
          fileJob(v),
        ),
      ).resolves.toEqual({ chunks: 1 });
      expect(await counts(v)).toEqual({ chunks: 1, vectors: 0 });
      expect(await found('crane')).toEqual(['notes/model.md']);
    } finally {
      await fx.admin.execute(sql`delete from embedding_settings`);
    }
  });

  it('a revoke: no vector is written, and the revoke job leaves no chunks and no vectors', async () => {
    await putFile(fx.ctx, fx.asAInOther, {
      path: 'race.md',
      body: 'A stork plan.',
      baseVersion: 0,
    });
    const v = await fx.versionId('race.md', fx.other);
    await expect(
      indexOwner(
        pausing(() =>
          fx.admin.execute(
            sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.other}`,
          ),
        ),
        fileJob(v, fx.other),
      ),
    ).resolves.toEqual({ chunks: 1 });
    expect(await counts(v)).toEqual({ chunks: 1, vectors: 0 });
    await deleteSearchData(fx.deps.db, fx.other);
    const [left] = await fx.admin.execute<{ chunks: number; vectors: number }>(sql`
      select (select count(*)::int from chunks where workspace_id = ${fx.other}) as chunks,
             (select count(*)::int from chunk_embeddings where workspace_id = ${fx.other}) as vectors`);
    expect(left).toEqual({ chunks: 0, vectors: 0 });
  });
});
