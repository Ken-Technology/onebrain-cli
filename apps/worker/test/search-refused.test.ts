// A search asks the worker for its prompt's embedding (POST /embed), and the worker reads the workspace's
// endpoint and keys in one trip before the text goes to the provider (embedderFor, DEV-35179). Here the
// whole way is real but the provider, which is an endpoint of ours that counts what arrives: a request
// that is refused leaves nothing there. From the change's security review.
import type { AddressInfo } from 'node:net';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { putEmbeddingSettings } from '../../../packages/domain/src/embeddings/settings.ts';
import { createEmbedder } from '../../../packages/domain/src/search/embed.ts';
import { search } from '../../../packages/domain/src/search/search.ts';
import type { Ctx, Embedder, WorkerDeps } from '../../../packages/domain/src/types.ts';
import {
  ALLOWED,
  addAdmin,
  type FakeEndpoint,
  fakeEndpoint,
  testEnv,
  WORKSPACE_KEY,
} from '../../../packages/domain/test/embeddings/helpers.ts';
import { type Fixture, setup } from '../../../packages/domain/test/search/fixture.ts';
import { createEmbedServer, pickEmbedder } from '../src/server.ts';

let fx: Fixture;
let endpoint: FakeEndpoint;
let admin: Caller;
let b: Caller;
let ctx: Ctx;
let deps: WorkerDeps;
let workerEnv: WorkerDeps['env'];
let server: ReturnType<typeof createEmbedServer>;
let hidden: string;
let free: string;

const local: Embedder = { modelId: 'fake', embed: async () => Array(1024).fill(0) };
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));
/** The texts the provider was sent since `from`. */
const arrived = (from = 0) => endpoint.seen.slice(from).flatMap((seen) => seen.body.input);
let prompt = 0;
const next = () => `the heron ledger ${++prompt}`;

beforeAll(async () => {
  fx = await setup();
  endpoint = await fakeEndpoint();
  admin = await addAdmin(fx);
  workerEnv = testEnv(endpoint);
  // The worker reads its env at each call here, so a test can take the endpoint off the list.
  deps = {
    db: fx.database.connect('worker'),
    keys: fx.ctx.keys,
    get env() {
      return workerEnv;
    },
  } as WorkerDeps;
  server = createEmbedServer(local, pickEmbedder(deps));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const apiEnv = {
    ...workerEnv,
    EMBEDDINGS: 'local',
    EMBED_URL: `http://127.0.0.1:${port}/embed`,
  } as Ctx['env'];
  ctx = { ...fx.ctx, env: workerEnv, embed: createEmbedder(apiEnv) };

  await fx.file('clients/acme/x.md', 'start');
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, email) values ('user', 'b@test', 'b@test') returning id`);
  const id = row?.id as string;
  await fx.admin.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${id}, 'editor')`);
  b = { ...fx.asA, principalId: id, actsAs: id, displayName: 'b@test', email: 'b@test' };
  const [rule] = await fx.admin.execute<{ id: string }>(sql`
    insert into access_rules (workspace_id, sentence_enc, created_by, state, principal_ids)
    values (${fx.kenso}, '\\x00', ${fx.a}, 'active', ${`{${fx.a}}`}::uuid[])
    returning id`);
  free = await fx.memory('The heron counts on the ledger', 'clients/acme', 'accepted');
  hidden = await fx.memory('The heron ledger behind a rule', 'clients/acme', 'accepted');
  await fx.admin.execute(
    sql`update memories set access_keys = ${`{${rule?.id}}`}::uuid[] where id = ${hidden}`,
  );
  await putEmbeddingSettings(ctx, admin, {
    provider: 'remote',
    endpoint: endpoint.url,
    apiKey: WORKSPACE_KEY,
  });
  // The re-embed this starts is not what is tested: while it runs the worker answers 409.
  await fx.admin.execute(sql`update embedding_settings set reindexing = false`);
}, 300_000);
afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  endpoint?.close();
  await fx?.close();
});

it('a search that is let through sends its prompt once, with the workspace key', async () => {
  const text = next();
  const { vector } = await search(ctx, fx.asA, { query: text, mode: 'recall' });
  await settle();
  expect(arrived()).toEqual([text]);
  expect(endpoint.seen[0]?.authorization).toBe(`Bearer ${WORKSPACE_KEY}`);
  expect(typeof vector).toBe('boolean');
});

it('a caller under a rule: the prompt goes out once, and what is hidden is not shown', async () => {
  const from = endpoint.seen.length;
  const ids = async (caller: Caller, mode: 'recall' | 'hybrid', query: string) =>
    (await search(ctx, caller, { query, mode, kinds: ['memory'] })).data.map((hit) => hit.id);
  const text = next();
  const recalled = await ids(b, 'recall', text);
  const found = await ids(b, 'hybrid', next());
  const all = await ids(fx.asA, 'hybrid', next());
  await settle();
  expect(recalled).not.toContain(hidden);
  expect(found).toContain(free);
  expect(found).not.toContain(hidden);
  expect(all).toContain(hidden);
  expect(arrived(from)).toHaveLength(3);
  expect(arrived(from)[0]).toBe(text);
});

it('refused before anything is read: nothing reaches the provider', async () => {
  const from = endpoint.seen.length;
  const refused: [string, Caller, Parameters<typeof search>[2], string][] = [
    [
      'no read scope',
      { ...fx.asA, scopes: ['write'] },
      { query: next(), mode: 'recall' },
      'insufficient_scope',
    ],
    [
      'a key limited to a folder, asked outside it',
      { ...fx.asA, kind: 'agent', pathPrefix: 'clients/acme' },
      { query: next(), mode: 'recall', folder: 'clients/secret' },
      'insufficient_scope',
    ],
    ['no query', fx.asA, { query: '  ', mode: 'recall' }, 'invalid_request'],
    ['a limit out of range', fx.asA, { query: next(), limit: 500 }, 'invalid_request'],
  ];
  for (const [name, caller, input, code] of refused) {
    await expect(search(ctx, caller, input), name).rejects.toMatchObject({ code });
  }
  // Words only asks for no embedding at all.
  await search(ctx, fx.asA, { query: next(), mode: 'words' });
  await settle();
  expect(arrived(from)).toEqual([]);
});

it('a revoked workspace key: 423 for the caller, and the worker sends nothing', async () => {
  const from = endpoint.seen.length;
  await fx.admin.execute(
    sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.kenso}`,
  );
  try {
    for (const mode of ['recall', 'hybrid'] as const) {
      await expect(search(ctx, fx.asA, { query: next(), mode })).rejects.toMatchObject({
        code: 'key_revoked',
      });
    }
    await settle();
    expect(arrived(from)).toEqual([]);
  } finally {
    await fx.admin.execute(
      sql`update workspace_keys set state = 'active' where workspace_id = ${fx.kenso}`,
    );
  }
  // Active again: the very next prompt goes out.
  const text = next();
  await search(ctx, fx.asA, { query: text, mode: 'recall' });
  await settle();
  expect(arrived(from)).toEqual([text]);
});

it('an endpoint taken off the list, and a workspace that re-embeds: nothing is sent, the search answers on words', async () => {
  const from = endpoint.seen.length;
  const kept = workerEnv;
  workerEnv = {
    ...kept,
    EMBEDDINGS_ALLOWED_ENDPOINTS: [...ALLOWED],
    EMBEDDINGS_REMOTE_URL: undefined,
  } as WorkerDeps['env'];
  try {
    const { data, vector } = await search(ctx, fx.asA, { query: next(), mode: 'recall' });
    expect(vector).toBe(false);
    expect(data.length).toBeGreaterThan(0);
  } finally {
    workerEnv = kept;
  }
  await fx.admin.execute(sql`update embedding_settings set reindexing = true`);
  try {
    expect((await search(ctx, fx.asA, { query: next(), mode: 'recall' })).vector).toBe(false);
  } finally {
    await fx.admin.execute(sql`update embedding_settings set reindexing = false`);
  }
  // The key taken away by the admin between two prompts: the next one goes out with the server's
  // key or none, never with the one that was cleared.
  await putEmbeddingSettings(ctx, admin, {
    provider: 'remote',
    endpoint: endpoint.url,
    apiKey: null,
  });
  await fx.admin.execute(sql`update embedding_settings set reindexing = false`);
  await settle();
  expect(arrived(from)).toEqual([]);
  const text = next();
  await search(ctx, fx.asA, { query: text, mode: 'recall' });
  await settle();
  expect(arrived(from)).toEqual([text]);
  expect(endpoint.seen.at(-1)?.authorization).not.toBe(`Bearer ${WORKSPACE_KEY}`);
  // Back to the local model: nothing goes to the endpoint any more.
  await putEmbeddingSettings(ctx, admin, { provider: 'local' });
  await fx.admin.execute(sql`update embedding_settings set reindexing = false`);
  await search(ctx, fx.asA, { query: next(), mode: 'recall' });
  await settle();
  expect(arrived(from)).toEqual([text]);
});
