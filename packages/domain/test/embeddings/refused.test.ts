// Task 39, fix A: a chunk the endpoint refuses as an input (400, 413 or 422 for a request of that
// one text) gets a row with a null embedding, so it never stops a workspace's fill again. Anything
// else the endpoint does wrong ends the pass and records nothing.
import type { Caller } from '@onebrain/db';
import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { indexOwner } from '../../src/chunks/index-owner.ts';
import { sweepIndex } from '../../src/chunks/sweep.ts';
import { fillEmbeddings, reembedWorkspace } from '../../src/embeddings/reembed.ts';
import { createRemoteEmbedder, EndpointError } from '../../src/embeddings/remote.ts';
import {
  embedderFor,
  getEmbeddingSettings,
  putEmbeddingSettings,
} from '../../src/embeddings/settings.ts';
import { filters, nearestQuery } from '../../src/search/query.ts';
import { search } from '../../src/search/search.ts';
import type { Ctx, WorkerDeps } from '../../src/types.ts';
import { basis, type Fixture, setup } from '../chunks/fixture.ts';
import { addAdmin, type FakeEndpoint, fakeEndpoint, testEnv } from './helpers.ts';

let fx: Fixture;
let endpoint: FakeEndpoint;
let admin: Caller;
let ctx: Ctx;
let deps: WorkerDeps;
const remote = () =>
  createRemoteEmbedder({
    endpoint: endpoint.url,
    model: 'text-embedding-3-small',
    apiKey: null,
    allowPrivate: true,
  });
const MARK = 'quokka'; // the word in the text the endpoint answers for with `status`
const refuse = (status: number) => {
  endpoint.state.statusFor = (input) => (input.some((text) => text.includes(MARK)) ? status : null);
};

beforeAll(async () => {
  fx = await setup();
  endpoint = await fakeEndpoint();
  admin = await addAdmin(fx);
  ctx = { ...fx.ctx, env: testEnv(endpoint) };
  deps = { db: fx.deps.db, keys: fx.deps.keys, env: ctx.env };
});
afterAll(async () => {
  endpoint?.close();
  await fx?.close();
});
beforeEach(async () => {
  await fx.admin.execute(sql`delete from embedding_settings`);
  await fx.admin.execute(sql`delete from chunks`);
  endpoint.reset();
});

/** The workspace on the fake endpoint, as saved before: no re-embed running. */
const useRemote = () =>
  fx.admin.execute(sql`
    insert into embedding_settings (workspace_id, provider, endpoint, model, model_id, reindexing)
    values (${fx.kenso}, 'remote', ${endpoint.url}, 'text-embedding-3-small', ${remote().modelId}, false)`);
/** Memories chunked (embedded too unless `bulk`), oldest first, then old enough for the fill. */
const memories = async (texts: string[], bulk = true) => {
  const ids: string[] = [];
  for (const text of texts) {
    const id = await fx.addMemory(text, null);
    const job = { workspaceId: fx.kenso, ownerKind: 'memory' as const, ownerId: id };
    await indexOwner(fx.deps, bulk ? { ...job, bulk: true } : job);
    ids.push(id);
  }
  await fx.settle();
  return ids;
};
const chunkOf = async (ownerId: string) =>
  (
    await fx.admin.execute<{ id: string }>(sql`select id from chunks where owner_id = ${ownerId}`)
  )[0]?.id;
/** The workspace's rows: per model, how many hold a vector and which chunks hold none. */
const rows = async () =>
  (
    await fx.admin.execute<{ model_id: string; vectors: number; refused: string[] }>(sql`
      select model_id, count(embedding)::int as vectors,
             coalesce(array_agg(chunk_id::text) filter (where embedding is null), '{}') as refused
      from chunk_embeddings where workspace_id = ${fx.kenso} group by model_id order by model_id`)
  ).map((row) => ({ ...row }));
const sizes = () => endpoint.seen.map((request) => request.body.input.length);
const logLines = () => {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => {
    lines.push(line);
  });
  return { lines, restore: () => spy.mockRestore() };
};

describe('a batch of 64 holding one text the endpoint refuses (413)', () => {
  it('gives the other 63 vectors and that one a null row, goes on to older chunks, and never sends it again', async () => {
    await useRemote();
    // 70 chunks: the newest 64 are the first batch, and the refused one is among them.
    const texts = Array.from({ length: 70 }, (_, i) =>
      i === 40 ? `A ${MARK} memory far over the endpoint's limit` : `Wallaby fact ${i}`,
    );
    const ids = await memories(texts);
    const refused = await chunkOf(ids[40] as string);
    refuse(413);
    const log = logLines();
    let result: unknown;
    try {
      result = await fillEmbeddings(deps, remote(), fx.kenso);
    } finally {
      log.restore();
    }
    expect(result).toEqual({ embedded: 69, complete: true });
    // The batch, refused; its 64 texts one at a time; then the 6 older ones.
    expect(sizes()).toEqual([64, ...Array(64).fill(1), 6]);
    expect(await rows()).toEqual([{ model_id: remote().modelId, vectors: 69, refused: [refused] }]);
    const warned = log.lines.map((line) => JSON.parse(line)).filter((l) => l.level === 'warn');
    expect(warned).toEqual([
      expect.objectContaining({
        workspaceId: fx.kenso,
        chunkId: refused,
        modelId: remote().modelId,
        status: 413,
      }),
    ]);
    expect(log.lines.join('\n')).not.toContain(MARK);

    // The next pass, the sweep's, finds nothing to do and sends nothing.
    endpoint.seen.length = 0;
    expect(
      await fx.admin.execute(sql`select * from fill_pending(${fx.deps.modelId})`),
    ).toHaveLength(0);
    const queue = { send: async () => null, insert: async () => null } as never;
    await sweepIndex({ ...fx.deps, env: ctx.env, queue });
    expect(await fillEmbeddings(deps, remote(), fx.kenso)).toEqual({
      embedded: 0,
      complete: true,
    });
    expect(endpoint.seen).toEqual([]);
  });
});

describe('endpoint trouble', () => {
  it('a 500 for everything ends the pass and records no chunk', async () => {
    await useRemote();
    await memories(['Emu fact 1', 'Emu fact 2', 'Emu fact 3']);
    endpoint.state.status = 500;
    await expect(fillEmbeddings(deps, remote(), fx.kenso)).rejects.toThrow(
      new EndpointError('The embeddings endpoint answered 500', 500),
    );
    // The batch, then the first text alone: trouble, so the pass ends there.
    expect(sizes()).toEqual([3, 1]);
    expect(await rows()).toEqual([]);
  });

  it('a 429 on one text alone records nothing for it and keeps what came before it', async () => {
    await useRemote();
    // Newest first: 'Dingo 2' and 'Dingo 1' come before the marked one.
    await memories([`A ${MARK} note`, 'Dingo fact 1', 'Dingo fact 2']);
    refuse(429);
    await expect(fillEmbeddings(deps, remote(), fx.kenso)).rejects.toThrow(
      new EndpointError('The embeddings endpoint answered 429', 429),
    );
    expect(sizes()).toEqual([3, 1, 1, 1]);
    expect(await rows()).toEqual([{ model_id: remote().modelId, vectors: 2, refused: [] }]);
  });
});

// Task 40, fix A: a refusal is recorded only once this endpoint has embedded for this workspace and
// model, in this pass or before. Until then an endpoint that refuses (a model that rejects
// `dimensions`, a wrong path) is trouble: no null row, and the pass ends as at any other error.
describe('an endpoint that has embedded nothing for this workspace and model', () => {
  const warnings = (lines: string[]) =>
    lines.map((line) => JSON.parse(line)).filter((line) => line.level === 'warn');

  it('a 400 for everything records no chunk and ends the pass with one log line', async () => {
    await useRemote();
    await memories(['Echidna fact 1', 'Echidna fact 2', 'Echidna fact 3']);
    endpoint.state.status = 400;
    const log = logLines();
    try {
      await expect(fillEmbeddings(deps, remote(), fx.kenso)).rejects.toThrow(
        new EndpointError(
          'The embeddings endpoint answered 400 and has embedded nothing for this workspace and model',
        ),
      );
    } finally {
      log.restore();
    }
    // The batch, then each text alone: a later one could have shown that the endpoint works.
    expect(sizes()).toEqual([3, 1, 1, 1]);
    expect(await rows()).toEqual([]);
    const warned = warnings(log.lines);
    expect(warned).toEqual([
      expect.objectContaining({ workspaceId: fx.kenso, modelId: remote().modelId, status: 400 }),
    ]);
    expect(warned[0]).not.toHaveProperty('chunkId');
    expect(log.lines.join('\n')).not.toContain('Echidna');
  });

  it('a re-embed onto it never ends: reindexing stays true and search says it has no vectors', async () => {
    await memories(['Numbat fact 1', 'Numbat fact 2'], false);
    await putEmbeddingSettings(ctx, admin, { provider: 'remote', endpoint: endpoint.url });
    endpoint.state.status = 400;
    await expect(reembedWorkspace(deps, remote(), fx.kenso, Date.now() + 60_000)).rejects.toThrow(
      EndpointError,
    );
    // The sweep's pass logs the failure and goes on; the next one tries again.
    const log = logLines();
    try {
      const queue = { send: async () => null, insert: async () => null } as never;
      await sweepIndex({ ...fx.deps, env: ctx.env, queue });
    } finally {
      log.restore();
    }
    expect(warnings(log.lines)).toContainEqual(
      expect.objectContaining({ message: 'Re-embed pass failed', workspaceId: fx.kenso }),
    );
    expect((await getEmbeddingSettings(ctx, admin)).reindexing).toBe(true);
    expect(await rows()).toEqual([{ model_id: 'fake', vectors: 2, refused: [] }]);
    // As the worker's /embed (pickEmbedder): no query vector while the workspace re-embeds.
    const local = { modelId: 'fake', embed: async (text: string) => basis(text.length % 1024) };
    const embed: Ctx['embed'] = async (text, kind, workspaceId) => {
      const { embedder, reindexing } = await embedderFor(deps, workspaceId as string, local);
      if (reindexing) return null;
      return { embedding: await embedder.embed(text, kind), modelId: embedder.modelId };
    };
    const found = await search({ ...fx.ctx, embed }, fx.asA, { query: 'Numbat' });
    expect(found.vector).toBe(false);
    expect(found.data).toHaveLength(2);
  });

  it('a workspace that holds a vector of the model records a batch of only refused text, and goes on', async () => {
    await useRemote();
    await memories(['Platypus fact 0']);
    expect(await fillEmbeddings(deps, remote(), fx.kenso)).toEqual({ embedded: 1, complete: true });
    const ids = await memories([
      'Platypus fact 1',
      `A ${MARK} memory far over the endpoint's limit`,
    ]);
    refuse(413);
    endpoint.seen.length = 0;
    // One text per batch: the refused one, the newest, is a batch of its own with nothing embedded.
    expect(await fillEmbeddings(deps, remote(), fx.kenso, { batch: 1 })).toEqual({
      embedded: 1,
      complete: true,
    });
    expect(sizes()).toEqual([1, 1, 1]);
    expect(await rows()).toEqual([
      { model_id: remote().modelId, vectors: 2, refused: [await chunkOf(ids[1] as string)] },
    ]);
  });

  it('a first batch whose first text is refused and a later one embedded records that refusal', async () => {
    await useRemote();
    // Newest first: the marked one is text 1 of the batch, 'Wombat fact' text 2.
    const ids = await memories(['Wombat fact', `A ${MARK} note`]);
    refuse(413);
    expect(await fillEmbeddings(deps, remote(), fx.kenso)).toEqual({ embedded: 1, complete: true });
    expect(sizes()).toEqual([2, 1, 1]);
    expect(await rows()).toEqual([
      { model_id: remote().modelId, vectors: 1, refused: [await chunkOf(ids[1] as string)] },
    ]);
  });
});

describe('a model change with one refused chunk', () => {
  it('ends the re-embed: reindexing becomes false and the old rows go', async () => {
    const ids = await memories(['Koala fact 1', `A ${MARK} note`, 'Koala fact 2'], false);
    expect(await rows()).toEqual([{ model_id: 'fake', vectors: 3, refused: [] }]);
    await putEmbeddingSettings(ctx, admin, { provider: 'remote', endpoint: endpoint.url });
    expect((await getEmbeddingSettings(ctx, admin)).reindexing).toBe(true);
    refuse(413);
    expect(await reembedWorkspace(deps, remote(), fx.kenso, Date.now() + 60_000)).toEqual({
      embedded: 2,
      done: true,
    });
    expect((await getEmbeddingSettings(ctx, admin)).reindexing).toBe(false);
    expect(await rows()).toEqual([
      { model_id: remote().modelId, vectors: 2, refused: [await chunkOf(ids[1] as string)] },
    ]);
  });
});

describe('search over a workspace with a refused chunk', () => {
  it('finds it through full text, never through vectors, and does not fail', async () => {
    await useRemote();
    const [refused, kept] = await memories([`The ${MARK} plan for April`, 'The bilby plan']);
    refuse(413);
    await fillEmbeddings(deps, remote(), fx.kenso);
    const [refusedChunk, keptChunk] = [
      await chunkOf(refused as string),
      await chunkOf(kept as string),
    ];
    expect(await rows()).toEqual([
      { model_id: remote().modelId, vectors: 1, refused: [refusedChunk] },
    ]);
    // The fake endpoint embeds a text as basis(its length): the query vector is the kept chunk's.
    const vector = basis('The bilby plan'.length);
    const run = (query: string) =>
      search(
        { ...fx.ctx, embed: async () => ({ embedding: vector, modelId: remote().modelId }) },
        fx.asA,
        { query },
      );
    const byText = await run(MARK);
    expect(byText.vector).toBe(true);
    expect(byText.data.map((hit) => hit.id)).toContain(refused);
    const byVector = await run('zzzz'); // no word matches: only the vector half answers
    expect(byVector.data.map((hit) => hit.id)).toEqual([kept]);
    // The vector query itself, read from the HNSW index and as an exact scan: never the null row,
    // whatever the query vector, since it has no distance to rank it by.
    const where = filters(['file', 'skill', 'memory'], null, null);
    for (const plan of ['index', 'exact'] as const) {
      const found = await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
        await tx.execute(
          plan === 'index'
            ? sql`select set_config('enable_seqscan', 'off', true), set_config('enable_sort', 'off', true)`
            : sql`select set_config('enable_indexscan', 'off', true)`,
        );
        const explained = JSON.stringify(
          await tx.execute(
            sql`explain (format json) ${nearestQuery(vector, remote().modelId, where)}`,
          ),
        );
        const ids = async (query: number[]) =>
          (await tx.execute<{ id: string }>(nearestQuery(query, remote().modelId, where))).map(
            (row) => row.id,
          );
        return { explained, same: await ids(vector), other: await ids(basis(7)) };
      });
      expect(found.explained.includes('chunk_embeddings_embedding_hnsw_idx')).toBe(
        plan === 'index',
      );
      expect(found).toMatchObject({ same: [keptChunk], other: [] });
    }
  });
});

// Task 38 (DEV-20381): EMBED_FILL_CONCURRENCY, for the hours after a restore. A read takes that
// many batches, they go to the endpoint at once, and the pass writes what one at a time would.
describe('a fill that sends several requests at once', () => {
  /** Each memory's text, by its id: the endpoint embeds a text as basis(its length). */
  const textOf = new Map<string, string>();
  /** The memories whose stored vector is not the one the endpoint gives their own text. */
  const misplaced = async () =>
    (
      await fx.admin.execute<{ owner_id: string; embedding: string }>(sql`
        select c.owner_id, e.embedding::text as embedding
        from chunk_embeddings e join chunks c on c.id = e.chunk_id
        where e.workspace_id = ${fx.kenso} and e.model_id = ${remote().modelId}
          and e.embedding is not null`)
    )
      .filter((row) => JSON.parse(row.embedding).indexOf(1) !== textOf.get(row.owner_id)?.length)
      .map((row) => row.owner_id);
  /**
   * From no vectors, fills the workspace with `requests` requests of 2 texts at once: what it
   * answers (or throws), the requests' sizes, how many were out at once at most, the rows, and
   * the memories holding another text's vector. The first request answers last: each comes back
   * 20 ms sooner than the one sent before it. With `deadline`, the deadline passes while the
   * requests are out: `now` reads past it once one has come back.
   */
  const fill = async (requests: number, deadline?: number) => {
    await fx.admin.execute(sql`delete from chunk_embeddings where workspace_id = ${fx.kenso}`);
    endpoint.seen.length = 0;
    const embedder = remote();
    const many = embedder.embedMany as NonNullable<typeof embedder.embedMany>;
    let out = 0;
    let peak = 0;
    let sent = 0;
    let answered = 0;
    const counted = {
      ...embedder,
      embedMany: async (texts: string[], kind: 'query' | 'document') => {
        const order = sent++;
        out += 1;
        peak = Math.max(peak, out);
        try {
          return await many(texts, kind);
        } finally {
          await new Promise((resolve) => setTimeout(resolve, Math.max(0, requests - order) * 20));
          answered += 1;
          out -= 1;
        }
      },
    };
    const env = { ...deps.env, EMBED_FILL_CONCURRENCY: requests };
    const timing =
      deadline === undefined ? {} : { deadline, now: () => (answered > 0 ? deadline : 0) };
    const result = await fillEmbeddings({ ...deps, env }, counted, fx.kenso, {
      batch: 2,
      ...timing,
    }).catch((error: unknown) => error);
    return {
      result,
      sizes: sizes().sort((a, b) => a - b),
      peak,
      rows: await rows(),
      misplaced: await misplaced(),
    };
  };
  // Newest first, the first read of three requests is [6, 5], [4, 3] and [2, 1]; the next is [0].
  // Each text is as long as no other, so each has a vector of its own.
  const seven = async (marked?: number) => {
    const texts = Array.from({ length: 7 }, (_, i) =>
      i === marked ? `A ${MARK} note on the platypus` : `Platypus fact ${i}${'.'.repeat(i)}`,
    );
    const ids = await memories(texts);
    for (const [i, id] of ids.entries()) textOf.set(id, texts[i] as string);
    return ids;
  };

  it('sends three batches at once and embeds every chunk, as one at a time does', async () => {
    await useRemote();
    await seven();
    endpoint.state.delayMs = 50;
    const many = await fill(3);
    expect(many).toEqual({
      result: { embedded: 7, complete: true },
      sizes: [1, 2, 2, 2],
      peak: 3,
      rows: [{ model_id: remote().modelId, vectors: 7, refused: [] }],
      // The answers came back last request first, and each vector is still on its own chunk.
      misplaced: [],
    });
    expect(await fill(1)).toEqual({ ...many, peak: 1 });
  });

  it('stops at a request whose one-at-a-time fallback met the deadline, and puts no later answer on its chunks', async () => {
    await useRemote();
    const ids = await seven();
    // The middle request (texts 4 and 3) fails as a batch, and the deadline has passed by then,
    // so its fallback sends nothing. The third request answers in full, for texts 2 and 1.
    endpoint.state.statusFor = (input) =>
      input.length === 2 && input.includes(textOf.get(ids[4] as string) as string) ? 503 : null;
    const many = await fill(3, 1);
    expect(many).toEqual({
      result: { embedded: 2, complete: false },
      sizes: [2, 2, 2],
      peak: 3,
      rows: [{ model_id: remote().modelId, vectors: 2, refused: [] }],
      misplaced: [],
    });
    const kept = await Promise.all([6, 5].map((i) => chunkOf(ids[i] as string)));
    const vectors = await fx.admin.execute<{ chunk_id: string }>(sql`
      select chunk_id from chunk_embeddings where workspace_id = ${fx.kenso} order by chunk_id`);
    expect(vectors.map((row) => row.chunk_id)).toEqual(kept.sort());
  });

  it('records a text refused in the middle request, and writes the rest, as one at a time does', async () => {
    await useRemote();
    const ids = await seven(3);
    refuse(413);
    const many = await fill(3);
    expect(many).toEqual({
      result: { embedded: 6, complete: true },
      // The three batches, the refused one's two texts alone, then the last batch.
      sizes: [1, 1, 1, 2, 2, 2],
      peak: 3,
      rows: [
        { model_id: remote().modelId, vectors: 6, refused: [await chunkOf(ids[3] as string)] },
      ],
      misplaced: [],
    });
    expect((await fill(1)).rows).toEqual(many.rows);
  });

  it('keeps what came before trouble in the middle request, and drops what came after', async () => {
    await useRemote();
    const ids = await seven(3);
    refuse(500);
    const many = await fill(3);
    expect(many.result).toBeInstanceOf(EndpointError);
    expect(many.result).toMatchObject({ message: 'The embeddings endpoint answered 500' });
    // 6 and 5 in the first request, and 4 before the marked text in the second; the third
    // request's vectors, sent at the same time, wait for the next pass.
    const kept = await Promise.all([6, 5, 4].map((i) => chunkOf(ids[i] as string)));
    const vectors = await fx.admin.execute<{ chunk_id: string }>(sql`
      select chunk_id from chunk_embeddings where workspace_id = ${fx.kenso} order by chunk_id`);
    expect(vectors.map((row) => row.chunk_id)).toEqual(kept.sort());
    expect(many.rows).toEqual([{ model_id: remote().modelId, vectors: 3, refused: [] }]);
    // The three batches went out together, then the second's two texts alone.
    expect(many).toMatchObject({ sizes: [1, 1, 2, 2, 2], peak: 3, misplaced: [] });
    const one = await fill(1);
    expect(one.result).toMatchObject({ message: 'The embeddings endpoint answered 500' });
    expect(one.rows).toEqual(many.rows);
    // One at a time, the third batch is never sent.
    expect(one).toMatchObject({ sizes: [1, 1, 2, 2], peak: 1 });
  });
});
