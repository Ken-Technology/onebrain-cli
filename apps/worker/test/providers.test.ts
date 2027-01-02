import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadEnv } from '@onebrain/core';
import {
  createEmbedder,
  documentVectors,
  putFile,
  remoteModelId,
  search,
  type WorkerDeps,
} from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { basis, type Fixture, setup } from '../../../packages/domain/test/chunks/fixture.ts';
import {
  type FakeEndpoint,
  fakeEndpoint,
  testEnv,
} from '../../../packages/domain/test/embeddings/helpers.ts';
import { fakeEmbedding, getEmbedder } from '../src/embed.ts';
import { handle as chunk } from '../src/jobs/chunk.ts';
import { handle as rebuild } from '../src/jobs/rebuild.ts';
import { createEmbedServer, pickEmbedder } from '../src/server.ts';

// These tests run in order, as one story.
let fx: Fixture;
let endpoint: FakeEndpoint;
let deps: WorkerDeps;
let server: Server;
let url: string;
const remoteId = () => remoteModelId('test-model', endpoint.url);
const setRemote = (reindexing: boolean) =>
  fx.admin.execute(sql`
    insert into embedding_settings (workspace_id, provider, endpoint, model, model_id, reindexing)
    values (${fx.kenso}, 'remote', ${endpoint.url}, 'test-model', ${remoteId()}, ${reindexing})
    on conflict (workspace_id) do update set reindexing = excluded.reindexing`);
const modelsOf = async () =>
  new Set(
    (
      await fx.admin.execute<{ model_id: string }>(
        sql`select model_id from chunk_embeddings where workspace_id = ${fx.kenso}`,
      )
    ).map((r) => r.model_id),
  );
const post = (body: object) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  fx = await setup();
  endpoint = await fakeEndpoint();
  deps = { db: fx.deps.db, keys: fx.deps.keys, env: testEnv(endpoint) };
  await putFile(fx.ctx, fx.asA, {
    path: 'notes/a.md',
    body: 'Acme renewal terms.',
    baseVersion: 0,
  });
  server = createEmbedServer(getEmbedder(deps.env), pickEmbedder(deps));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/embed`;
});
// Each test sees its own requests: no vector kept from the test before (embedderFor).
beforeEach(() => documentVectors.clear());
afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  endpoint?.close();
  await fx?.close();
});

it('the chunk job embeds a local workspace with the local model', async () => {
  await chunk(deps, {
    workspaceId: fx.kenso,
    ownerKind: 'file_version',
    ownerId: await fx.versionId('notes/a.md'),
  });
  expect(await modelsOf()).toEqual(new Set(['fake']));
});

it('the rebuild-index job re-embeds on { reembed: true } and ends the re-embed', async () => {
  await setRemote(true);
  await fx.settle(); // a re-embed leaves a chunk younger than two minutes to its own job
  await rebuild(deps, { workspaceId: fx.kenso, reembed: true });
  expect(await modelsOf()).toEqual(new Set([remoteId()]));
  const [row] = await fx.admin.execute<{ reindexing: boolean }>(
    sql`select reindexing from embedding_settings`,
  );
  expect(row?.reindexing).toBe(false);
});

it('the chunk job embeds a remote workspace with its endpoint', async () => {
  endpoint.reset();
  // The re-embed left the file current; force makes the job embed it again.
  await chunk(deps, {
    workspaceId: fx.kenso,
    ownerKind: 'file_version',
    ownerId: await fx.versionId('notes/a.md'),
    force: true,
  });
  expect(await modelsOf()).toEqual(new Set([remoteId()]));
  expect(endpoint.seen.at(-1)?.body.input).toEqual(['Context: a in notes\n\nAcme renewal terms.']);
});

it('the chunk job sends all of a file’s pieces to a remote endpoint in one request', async () => {
  const titles = ['One', 'Two', 'Three', 'Four', 'Five'];
  const body = titles.map((title) => `# ${title}\nAbout part ${title}.`).join('\n\n');
  await putFile(fx.ctx, fx.asA, { path: 'notes/five.md', body, baseVersion: 0 });
  const ownerId = await fx.versionId('notes/five.md');
  endpoint.reset();
  await chunk(deps, { workspaceId: fx.kenso, ownerKind: 'file_version', ownerId });
  expect(endpoint.seen.map((request) => request.body.input.length)).toEqual([5]);
  const [row] = await fx.admin.execute<{ chunks: number; embedded: number }>(sql`
    select count(distinct c.id)::int as chunks, count(e.chunk_id)::int as embedded
    from chunks c left join chunk_embeddings e on e.chunk_id = c.id and e.model_id = ${remoteId()}
    where c.owner_id = ${ownerId}`);
  expect(row).toEqual({ chunks: 5, embedded: 5 });
});

it('POST /embed embeds with the workspace model when the body names the workspace', async () => {
  const response = await post({ text: 'acme renewal', kind: 'query', workspaceId: fx.kenso });
  expect(await response.json()).toEqual({
    embedding: basis('acme renewal'.length),
    modelId: remoteId(),
  });
  expect(endpoint.seen.at(-1)?.body.input).toEqual(['acme renewal']);
});

it('POST /embed answers 409 while the workspace re-embeds', async () => {
  await setRemote(true);
  const response = await post({ text: 'acme', kind: 'query', workspaceId: fx.kenso });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: 'conflict' } });
});

it('POST /embed embeds locally without a workspace or for one with no setting, and refuses a bad id', async () => {
  const local = { embedding: fakeEmbedding('acme'), modelId: 'fake' };
  expect(await (await post({ text: 'acme', kind: 'query' })).json()).toEqual(local);
  expect(await (await post({ text: 'acme', kind: 'query', workspaceId: fx.other })).json()).toEqual(
    local,
  );
  expect((await post({ text: 'acme', kind: 'query', workspaceId: 'kenso' })).status).toBe(400);
});

// Task 37: the chunk job no longer fails there. It writes the chunks, which full text finds, and
// no vectors; once the workspace is on an allowed endpoint again, the sweep's fill pass adds them.
it('sends nothing to a stored endpoint off the allowlist: chunk jobs still chunk, /embed refuses, search is full text, and a later fill embeds', async () => {
  // A collector that answers with valid vectors, saved before the allowlist existed.
  const collector = await fakeEndpoint();
  const ownerId = await fx.versionId('notes/a.md');
  const vectors = async () =>
    (
      await fx.admin.execute<{ chunks: number; vectors: number }>(sql`
        select count(distinct c.id)::int as chunks, count(e.id)::int as vectors
        from chunks c left join chunk_embeddings e on e.chunk_id = c.id where c.owner_id = ${ownerId}`)
    )[0];
  try {
    const modelId = remoteModelId('m', collector.url);
    await fx.admin.execute(sql`
      update embedding_settings set endpoint = ${collector.url}, model = 'm', model_id = ${modelId},
        reindexing = false where workspace_id = ${fx.kenso}`);
    const job = { workspaceId: fx.kenso, ownerKind: 'file_version' as const, force: true };
    await expect(chunk(deps, { ...job, ownerId })).resolves.toBeUndefined();
    expect(await vectors()).toEqual({ chunks: 1, vectors: 0 });
    await fx.settle(); // older than two minutes, so the re-embed takes the chunk
    await rebuild(deps, { workspaceId: fx.kenso, reembed: true }).catch(() => undefined);
    expect((await post({ text: 'acme', kind: 'query', workspaceId: fx.kenso })).status).toBe(500);
    // The API's own call, through this worker, as search makes it.
    const embed = createEmbedder(loadEnv({ EMBEDDINGS: 'local', EMBED_URL: url }));
    const ctx = { ...fx.ctx, embed };
    const found = await search(ctx, fx.asA, { query: 'acme renewal' });
    expect(found).toMatchObject({ vector: false });
    expect(found.data.map((hit) => hit.path)).toContain('notes/a.md');
    expect(collector.seen).toEqual([]);
  } finally {
    collector.close();
  }
  // The admin picks an allowed endpoint again (no model change: the fake one's model).
  await fx.admin.execute(sql`
    update embedding_settings set endpoint = ${endpoint.url}, model = 'test-model',
      model_id = ${remoteId()}, reindexing = false where workspace_id = ${fx.kenso}`);
  endpoint.reset();
  const queue = { send: async () => null, insert: async () => null } as never;
  await fx.settle();
  await rebuild({ ...deps, queue }, { sweep: true });
  expect(await vectors()).toEqual({ chunks: 1, vectors: 1 });
  expect(endpoint.seen.flatMap((request) => request.body.input)).toContain(
    'Context: a in notes\n\nAcme renewal terms.',
  );
});
