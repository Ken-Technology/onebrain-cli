import type { WorkerQueue } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { indexOwner } from '../../src/chunks/index-owner.ts';
import { sweepIndex } from '../../src/chunks/sweep.ts';
import { fillEmbeddings, reembedWorkspace } from '../../src/embeddings/reembed.ts';
import { createRemoteEmbedder } from '../../src/embeddings/remote.ts';
import { getEmbeddingSettings, putEmbeddingSettings } from '../../src/embeddings/settings.ts';
import { putFile } from '../../src/files/index.ts';
import { search } from '../../src/search/search.ts';
import type { Ctx, WorkerDeps } from '../../src/types.ts';
import { basis, type Fixture, setup } from '../chunks/fixture.ts';
import { addAdmin, type FakeEndpoint, fakeEndpoint, testEnv } from './helpers.ts';

let fx: Fixture;
let endpoint: FakeEndpoint;
let admin: Caller;
let ctx: Ctx;
let deps: WorkerDeps;
const FILES = { 'notes/a.md': 'Acme renewal terms.', 'notes/b.md': 'Board deck draft for March.' };
const remote = () =>
  createRemoteEmbedder({
    endpoint: endpoint.url,
    model: 'text-embedding-3-small',
    apiKey: null,
    allowPrivate: true,
  });
const soon = () => Date.now() + 60_000;

beforeAll(async () => {
  fx = await setup();
  endpoint = await fakeEndpoint();
  admin = await addAdmin(fx);
  ctx = { ...fx.ctx, env: testEnv(endpoint) };
  deps = { db: fx.deps.db, keys: fx.deps.keys, env: ctx.env };
  for (const [path, body] of Object.entries(FILES)) {
    await putFile(fx.ctx, fx.asA, { path, body, baseVersion: 0 });
  }
});
afterAll(async () => {
  endpoint?.close();
  await fx?.close();
});
// Each test starts local, with every chunk embedded by the fixture's 'fake' embedder. `force`:
// missing vectors alone no longer re-chunk an owner (task 37), and a test may leave none of 'fake'.
// Settled: a re-embed leaves a chunk younger than two minutes to its own job (task 39).
beforeEach(async () => {
  await fx.admin.execute(sql`delete from embedding_settings`);
  for (const path of Object.keys(FILES)) {
    await indexOwner(fx.deps, {
      workspaceId: fx.kenso,
      ownerKind: 'file_version',
      ownerId: await fx.versionId(path),
      force: true,
    });
  }
  await fx.settle();
});
const chunkIds = async () =>
  (
    await fx.admin.execute<{ id: string }>(
      sql`select id from chunks where workspace_id = ${fx.kenso} order by id`,
    )
  ).map((r) => r.id);
const models = async () =>
  (
    await fx.admin.execute<{ chunk_id: string; model_id: string }>(sql`
      select chunk_id, model_id from chunk_embeddings where workspace_id = ${fx.kenso}
      order by chunk_id, model_id`)
  ).map((r) => ({ ...r }));
const reindexing = async () => (await getEmbeddingSettings(ctx, admin)).reindexing;

it('re-embeds every chunk with the new model without re-chunking, then drops the old rows', async () => {
  const before = await chunkIds();
  await putEmbeddingSettings(ctx, admin, { provider: 'remote', endpoint: endpoint.url });
  expect(await reembedWorkspace(deps, remote(), fx.kenso, soon())).toEqual({
    embedded: before.length,
    done: true,
  });
  expect(await chunkIds()).toEqual(before);
  expect(await models()).toEqual(
    before.map((id) => ({ chunk_id: id, model_id: remote().modelId })),
  );
  expect(await reindexing()).toBe(false);
});

it('stops at its deadline with the old rows kept, and the next pass ends it', async () => {
  const before = await chunkIds();
  await putEmbeddingSettings(ctx, admin, { provider: 'remote', endpoint: endpoint.url });
  expect(await reembedWorkspace(deps, remote(), fx.kenso, 0)).toEqual({
    embedded: before.length,
    done: false,
  });
  expect((await models()).filter((row) => row.model_id === 'fake')).toHaveLength(before.length);
  expect(await reindexing()).toBe(true);
  expect(await reembedWorkspace(deps, remote(), fx.kenso, soon())).toEqual({
    embedded: 0,
    done: true,
  });
});

it('sends no single text after a failed batch request once the deadline has passed', async () => {
  await putEmbeddingSettings(ctx, admin, { provider: 'remote', endpoint: endpoint.url });
  endpoint.reset();
  endpoint.state.delayMs = 1_000; // a hanging endpoint: the batch request times out
  const slow = createRemoteEmbedder({
    endpoint: endpoint.url,
    model: 'text-embedding-3-small',
    apiKey: null,
    allowPrivate: true,
    timeoutMs: 200,
  });
  try {
    await expect(
      fillEmbeddings(deps, slow, fx.kenso, { deadline: Date.now() + 100 }),
    ).resolves.toEqual({ embedded: 0, complete: false });
    expect(endpoint.seen).toHaveLength(1);
    expect(endpoint.seen[0]?.body.input.length).toBeGreaterThan(1);
  } finally {
    endpoint.reset();
  }
});

it('does not end a re-embed whose model changed meanwhile', async () => {
  await putEmbeddingSettings(ctx, admin, { provider: 'remote', endpoint: endpoint.url });
  await putEmbeddingSettings(ctx, admin, { provider: 'local' });
  expect((await reembedWorkspace(deps, remote(), fx.kenso, soon())).done).toBe(false);
  expect((await models()).some((row) => row.model_id === 'fake')).toBe(true);
  expect(await reindexing()).toBe(true);
});

it('continues a pending re-embed from the sweep', async () => {
  await putEmbeddingSettings(ctx, admin, { provider: 'remote', endpoint: endpoint.url });
  const queue = { send: async () => null, insert: async () => null } as unknown as WorkerQueue;
  await sweepIndex({ ...fx.deps, env: ctx.env, queue });
  expect(await reindexing()).toBe(false);
  expect(new Set((await models()).map((row) => row.model_id))).toEqual(new Set([remote().modelId]));
});

it("leaves a blank file's marker chunk out, so it never holds a re-embed open", async () => {
  await putFile(fx.ctx, fx.asA, { path: 'notes/blank.md', body: '', baseVersion: 0 });
  const blank = await fx.versionId('notes/blank.md');
  await indexOwner(fx.deps, { workspaceId: fx.kenso, ownerKind: 'file_version', ownerId: blank });
  await fx.settle(); // older than two minutes, so the re-embed reaches the marker chunk
  await putEmbeddingSettings(ctx, admin, { provider: 'remote', endpoint: endpoint.url });
  endpoint.reset();
  expect(await reembedWorkspace(deps, remote(), fx.kenso, soon())).toEqual({
    embedded: (await chunkIds()).length - 1,
    done: true,
  });
  expect(endpoint.seen.flatMap((call) => call.body.input)).not.toContain('');
});

// Task 37: the job no longer fails and runs again. Its chunks are written for full text; no row of
// the old model is, and the re-embed fills the new model's.
it('writes no row of a model the workspace no longer uses, keeps the chunks, and the re-embed fills them', async () => {
  await putEmbeddingSettings(ctx, admin, { provider: 'remote', endpoint: endpoint.url });
  const ownerId = await fx.versionId('notes/a.md');
  await expect(
    indexOwner(fx.deps, { workspaceId: fx.kenso, ownerKind: 'file_version', ownerId, force: true }),
  ).resolves.toEqual({ chunks: 1 });
  const [chunk] = await fx.admin.execute<{ id: string }>(
    sql`select id from chunks where owner_id = ${ownerId}`,
  );
  expect((await models()).filter((row) => row.chunk_id === chunk?.id)).toEqual([]);
  await fx.settle();
  expect(await reembedWorkspace(deps, remote(), fx.kenso, soon())).toMatchObject({ done: true });
  expect((await models()).filter((row) => row.chunk_id === chunk?.id)).toEqual([
    { chunk_id: chunk?.id, model_id: remote().modelId },
  ]);
});

it('compares the query only with rows of the model that embedded it', async () => {
  // The fixture embeds 'Context: a in notes\n\nAcme renewal terms.' (40 characters) as basis(40);
  // 'zzzz' matches no word.
  const run = (modelId: string) =>
    search({ ...fx.ctx, embed: async () => ({ embedding: basis(40), modelId }) }, fx.asA, {
      query: 'zzzz',
    });
  expect((await run('fake')).data.map((result) => result.path)).toEqual(['notes/a.md']);
  expect((await run('another-model')).data).toEqual([]);
});
