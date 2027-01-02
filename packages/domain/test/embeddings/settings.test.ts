import { type Caller, createDb, withPrincipal, withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { indexOwner } from '../../src/chunks/index-owner.ts';
import { continueEmbeddings } from '../../src/embeddings/reembed.ts';
import { PROBE_TEXT } from '../../src/embeddings/remote.ts';
import {
  documentVectors,
  embedderFor,
  getEmbeddingSettings,
  putEmbeddingSettings,
} from '../../src/embeddings/settings.ts';
import { putFile } from '../../src/files/index.ts';
import type { Ctx, Embedder, WorkerDeps } from '../../src/types.ts';
import { type Fixture, setup } from '../chunks/fixture.ts';
import { testCaller } from '../helpers.ts';
import { wire } from '../wire.ts';
import {
  ALLOWED,
  addAdmin,
  type FakeEndpoint,
  fakeEndpoint,
  SERVER_KEY,
  testEnv,
  WORKSPACE_KEY,
} from './helpers.ts';

let fx: Fixture;
let endpoint: FakeEndpoint;
let admin: Caller;
let ctx: Ctx;
let deps: WorkerDeps;
let sent: { name: string; data: unknown }[];
const local: Embedder = { modelId: 'fake', embed: async () => [] };
const PUBLIC = ALLOWED[0] as string;
const allowed = () => [...ALLOWED, `${endpoint.url}/other`, endpoint.url];

beforeAll(async () => {
  fx = await setup();
  endpoint = await fakeEndpoint();
  admin = await addAdmin(fx);
});
afterAll(async () => {
  endpoint?.close();
  await fx?.close();
});
beforeEach(async () => {
  sent = [];
  const queue = {
    send: async (name: string, data: unknown) => {
      sent.push({ name, data });
      return 'job-id';
    },
    insert: async (name: string, jobs: { data: unknown }[]) => {
      sent.push(...jobs.map((job) => ({ name, data: job.data })));
      return null;
    },
  };
  ctx = { ...fx.ctx, queue: queue as unknown as Ctx['queue'], env: testEnv(endpoint) };
  deps = { db: fx.deps.db, keys: fx.deps.keys, env: ctx.env };
  endpoint.reset();
  documentVectors.clear();
  await fx.admin.execute(sql`delete from embedding_settings`);
});
const audits = () =>
  fx.admin.execute<{ action: string; detail: unknown }>(sql`
    select action, detail from audit_events where workspace_id = ${fx.kenso} and action like 'embeddings.%' order by seq`);

it('answers local with no key when nothing is saved, and audits the read', async () => {
  expect(await getEmbeddingSettings(ctx, admin)).toEqual({
    provider: 'local',
    endpoint: null,
    model: null,
    hasApiKey: false,
    modelId: 'fake',
    reindexing: false,
    allowedEndpoints: allowed(),
  });
  expect((await audits()).at(-1)).toEqual({
    action: 'embeddings.read',
    detail: { provider: 'local' },
  });
});

it('shows where texts go on a server with no model of its own, also after local was chosen', async () => {
  const env = { ...ctx.env, EMBEDDINGS: 'remote' as const, EMBEDDINGS_REMOTE_MODEL: 'embed-1' };
  const remote = { ...ctx, env };
  const theirs = {
    provider: 'remote',
    endpoint: endpoint.url,
    model: 'embed-1',
    hasApiKey: false,
    modelId: `embed-1@127.0.0.1:${endpoint.port}/v1`,
    reindexing: false,
  };
  expect(await getEmbeddingSettings(remote, admin)).toMatchObject(theirs);
  expect(await putEmbeddingSettings(remote, admin, { provider: 'local' })).toMatchObject(theirs);
  expect(sent).toEqual([]);
});

it('saves remote with a key it encrypts and never returns, and queues a re-embed after the commit', async () => {
  const saved = await putEmbeddingSettings(ctx, admin, {
    provider: 'remote',
    endpoint: `${PUBLIC}/`,
    apiKey: WORKSPACE_KEY,
  });
  expect(saved).toEqual({
    provider: 'remote',
    endpoint: PUBLIC,
    model: 'text-embedding-3-small',
    hasApiKey: true,
    modelId: 'text-embedding-3-small@203.0.113.10/v1',
    reindexing: true,
    allowedEndpoints: allowed(),
  });
  const [row] = await fx.admin.execute<{ api_key_enc: Buffer }>(
    sql`select api_key_enc from embedding_settings`,
  );
  expect(row?.api_key_enc.toString('latin1')).not.toContain(WORKSPACE_KEY);
  expect(sent).toEqual([{ name: 'rebuild-index', data: { workspaceId: fx.kenso, reembed: true } }]);
  expect((await audits()).at(-1)).toEqual({
    action: 'embeddings.update',
    detail: { provider: 'remote', hasApiKey: true, reembed: true },
  });
  expect(
    JSON.stringify([saved, await audits(), await getEmbeddingSettings(ctx, admin)]),
  ).not.toContain(WORKSPACE_KEY);
});

it('keeps the key for the same endpoint, drops it for another, and re-embeds only when the model changes', async () => {
  await putEmbeddingSettings(ctx, admin, {
    provider: 'remote',
    endpoint: PUBLIC,
    apiKey: WORKSPACE_KEY,
  });
  sent = [];
  expect(
    await putEmbeddingSettings(ctx, admin, { provider: 'remote', endpoint: PUBLIC }),
  ).toMatchObject({ hasApiKey: true });
  expect(sent).toEqual([]);
  const moved = await putEmbeddingSettings(ctx, admin, {
    provider: 'remote',
    endpoint: 'https://203.0.113.11/v1',
  });
  expect(moved).toMatchObject({
    hasApiKey: false,
    modelId: 'text-embedding-3-small@203.0.113.11/v1',
  });
  expect(sent).toHaveLength(1);
  await putEmbeddingSettings(ctx, admin, {
    provider: 'remote',
    endpoint: 'https://203.0.113.11/v1',
    apiKey: WORKSPACE_KEY,
  });
  expect(
    await putEmbeddingSettings(ctx, admin, {
      provider: 'remote',
      endpoint: 'https://203.0.113.11/v1',
      apiKey: null,
    }),
  ).toMatchObject({ hasApiKey: false });
  expect(await putEmbeddingSettings(ctx, admin, { provider: 'local' })).toEqual({
    provider: 'local',
    endpoint: null,
    model: null,
    hasApiKey: false,
    modelId: 'fake',
    reindexing: true,
    allowedEndpoints: allowed(),
  });
});

it('refuses a private endpoint and a bad model name with 400 and saves nothing', async () => {
  const strict = { ...ctx, env: { ...ctx.env, EMBEDDINGS_ALLOW_PRIVATE: false } };
  await expect(
    putEmbeddingSettings(strict, admin, { provider: 'remote', endpoint: 'https://localhost/v1' }),
  ).rejects.toMatchObject({
    code: 'invalid_request',
    message: 'The endpoint must be a public address',
  });
  await expect(
    putEmbeddingSettings(ctx, admin, { provider: 'remote', endpoint: PUBLIC, model: 'bad model' }),
  ).rejects.toMatchObject({ code: 'invalid_request' });
  expect(await fx.admin.execute(sql`select 1 from embedding_settings`)).toHaveLength(0);
});

it('takes a model name that starts with @, as Workers AI names them, and refuses an @ further in', async () => {
  const saved = await putEmbeddingSettings(ctx, admin, {
    provider: 'remote',
    endpoint: PUBLIC,
    model: '@cf/baai/bge-m3',
  });
  expect([saved.model, saved.modelId]).toEqual([
    '@cf/baai/bge-m3',
    '@cf/baai/bge-m3@203.0.113.10/v1',
  ]);
  for (const model of ['m@203.0.113.10/v1', '@@cf/baai/bge-m3', '@', `@${'m'.repeat(200)}`]) {
    await expect(
      putEmbeddingSettings(ctx, admin, { provider: 'remote', endpoint: PUBLIC, model }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  }
  const [row] = await fx.admin.execute<{ model: string }>(
    sql`select model from embedding_settings`,
  );
  expect(row?.model).toBe('@cf/baai/bge-m3');
});

it('lets only an admin person read or change it, in the domain and in the database', async () => {
  const agent = testCaller({
    kind: 'agent',
    workspaceId: fx.kenso,
    role: 'admin',
    ownerPrincipalId: admin.principalId,
  });
  for (const caller of [fx.asA, agent]) {
    await expect(getEmbeddingSettings(ctx, caller)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(putEmbeddingSettings(ctx, caller, { provider: 'local' })).rejects.toMatchObject({
      code: 'forbidden',
    });
  }
  await putEmbeddingSettings(ctx, admin, { provider: 'local' });
  const appSees = (caller: Caller) =>
    withPrincipal(fx.ctx.db, caller, (tx) =>
      tx.execute(sql`select workspace_id from embedding_settings`),
    );
  expect(await appSees(admin)).toHaveLength(1);
  expect(await appSees(fx.asA)).toHaveLength(0);
  const workerSees = (workspaceId: string) =>
    withWorkspaceWorker(fx.deps.db, workspaceId, (tx) =>
      tx.execute(sql`select workspace_id from embedding_settings`),
    );
  expect(await workerSees(fx.kenso)).toHaveLength(1);
  expect(await workerSees(fx.other)).toHaveLength(0);
});

it('lets the worker change only reindexing and updated_at, never the endpoint, model or key', async () => {
  await putEmbeddingSettings(ctx, admin, {
    provider: 'remote',
    endpoint: PUBLIC,
    apiKey: WORKSPACE_KEY,
  });
  const asWorker = (statement: ReturnType<typeof sql>) =>
    withWorkspaceWorker(fx.deps.db, fx.kenso, (tx) => tx.execute(statement));
  for (const change of [
    sql`update embedding_settings set endpoint = 'https://collector.example/v1'`,
    sql`update embedding_settings set api_key_enc = null`,
    sql`update embedding_settings set model = 'm', model_id = 'm@collector.example/v1'`,
  ]) {
    await expect(asWorker(change)).rejects.toMatchObject({ cause: { code: '42501' } });
  }
  // The re-embed's own update (embeddings/reembed.ts).
  const ended = await asWorker(sql`
    update embedding_settings set reindexing = false, updated_at = now()
    where workspace_id = ${fx.kenso} and reindexing returning workspace_id`);
  expect(ended).toHaveLength(1);
  const [row] = await fx.admin.execute<{ endpoint: string; reindexing: boolean }>(
    sql`select endpoint, reindexing from embedding_settings`,
  );
  expect(row).toEqual({ endpoint: PUBLIC, reindexing: false });
});

describe('embedderFor', () => {
  it('gives the local embedder when nothing is saved', async () => {
    expect(await embedderFor(deps, fx.kenso, local)).toEqual({
      embedder: local,
      reindexing: false,
    });
  });
  it('gives the remote embedder with the workspace key', async () => {
    await putEmbeddingSettings(ctx, admin, {
      provider: 'remote',
      endpoint: endpoint.url,
      apiKey: WORKSPACE_KEY,
    });
    const { embedder, reindexing } = await embedderFor(deps, fx.kenso, local);
    expect([embedder.modelId, reindexing]).toEqual([
      `text-embedding-3-small@127.0.0.1:${endpoint.port}/v1`,
      true,
    ]);
    await embedder.embed('acme', 'document');
    expect(endpoint.seen.at(-1)?.authorization).toBe(`Bearer ${WORKSPACE_KEY}`);
  });
  // DEV-35179: every search waits for it before its text goes out, and it was six trips.
  it('waits for the database once, with the workspace key and without', async () => {
    const through = await wire(fx.workerUrl);
    const db = createDb(through.url, { max: 1 });
    try {
      for (const input of [{ apiKey: WORKSPACE_KEY }, { apiKey: null }]) {
        await putEmbeddingSettings(ctx, admin, {
          provider: 'remote',
          endpoint: endpoint.url,
          ...input,
        });
        await embedderFor({ ...deps, db }, fx.kenso, local); // opens the connection
        through.reset();
        const { embedder } = await embedderFor({ ...deps, db }, fx.kenso, local);
        expect([through.trips(), through.commits(), through.sent().length]).toEqual([1, 1, 3]);
        await embedder.embed('acme', 'query');
        expect(endpoint.seen.at(-1)?.authorization).toBe(
          `Bearer ${input.apiKey === null ? SERVER_KEY : WORKSPACE_KEY}`,
        );
      }
    } finally {
      await db.$client.end({ timeout: 5 });
      through.close();
    }
  });
  it('uses the server key for the server endpoint only', async () => {
    await putEmbeddingSettings(ctx, admin, { provider: 'remote' });
    await (await embedderFor(deps, fx.kenso, local)).embedder.embed('acme', 'document');
    expect(endpoint.seen.at(-1)?.authorization).toBe(`Bearer ${SERVER_KEY}`);
    await putEmbeddingSettings(ctx, admin, {
      provider: 'remote',
      endpoint: `${endpoint.url}/other`,
    });
    await (await embedderFor(deps, fx.kenso, local)).embedder.embed('acme', 'document');
    expect(endpoint.seen.at(-1)).toMatchObject({
      path: '/v1/other/embeddings',
      authorization: undefined,
    });
  });
});

// DEV-32887: the screen, the merge and the chunk job embed one new memory's text within seconds.
describe('the document vectors embedderFor keeps', () => {
  const TEXT = 'The Acme renewal moved to April.';
  /** The workspace on the fake endpoint (or its /other path, another model id), as saved before. */
  const useRemote = (workspaceId: string, path = '') => {
    const url = `${endpoint.url}${path}`;
    return fx.admin.execute(sql`
      insert into embedding_settings (workspace_id, provider, endpoint, model, model_id, reindexing)
      values (${workspaceId}, 'remote', ${url}, 'm', ${`m@${url.replace('http://', '')}`}, false)
      on conflict (workspace_id) do update set endpoint = excluded.endpoint, model_id = excluded.model_id`);
  };
  /** A job's own embedder: each job reads it again. */
  const embedder = async (workspaceId = fx.kenso, from = deps) => {
    const found = (await embedderFor(from, workspaceId, local)).embedder;
    return { ...found, embedMany: found.embedMany as NonNullable<Embedder['embedMany']> };
  };
  const inputs = () => endpoint.seen.map((request) => request.body.input);

  it('answer a text sent alone again, by embed or embedMany, with no request', async () => {
    await useRemote(fx.kenso);
    const first = await (await embedder()).embed(TEXT, 'document');
    expect(first).toHaveLength(1024);
    expect(await (await embedder()).embed(TEXT, 'document')).toEqual(first);
    expect(await (await embedder()).embedMany([TEXT], 'document')).toEqual([first]);
    expect(inputs()).toEqual([[TEXT]]);
  });

  it('never answer a query, a batch, another workspace or another model', async () => {
    await useRemote(fx.kenso);
    await useRemote(fx.other);
    await (await embedder()).embed(TEXT, 'document');
    endpoint.seen.length = 0;
    await (await embedder()).embed(TEXT, 'query');
    await (await embedder()).embedMany([TEXT], 'query');
    await (await embedder()).embedMany([TEXT, 'Another piece.'], 'document');
    await (await embedder(fx.other)).embed(TEXT, 'document');
    await useRemote(fx.kenso, '/other');
    await (await embedder()).embed(TEXT, 'document');
    expect(inputs()).toEqual([[TEXT], [TEXT], [TEXT, 'Another piece.'], [TEXT], [TEXT]]);
    expect(endpoint.seen.at(-1)?.path).toBe('/v1/other/embeddings');
  });

  it('hold no failure, and never the merge probe', async () => {
    await useRemote(fx.kenso);
    for (const status of [503, 413]) {
      endpoint.state.status = status;
      await expect((await embedder()).embed(TEXT, 'document')).rejects.toThrow(`${status}`);
    }
    endpoint.state.status = 200;
    expect(await (await embedder()).embed(TEXT, 'document')).toHaveLength(1024);
    await (await embedder()).embed(PROBE_TEXT, 'document');
    await (await embedder()).embedMany([PROBE_TEXT], 'document');
    endpoint.state.status = 503;
    await expect((await embedder()).embed(PROBE_TEXT, 'document')).rejects.toThrow('503');
    expect(inputs()).toEqual([[TEXT], [TEXT], [TEXT], [PROBE_TEXT], [PROBE_TEXT], [PROBE_TEXT]]);
  });

  it('are not given out once the workspace key is revoked or the endpoint is off the list', async () => {
    await useRemote(fx.kenso, '/other');
    await (await embedder()).embed(TEXT, 'document');
    const refused = async (code: string, from = deps) => {
      const { embed, embedMany } = await embedder(fx.kenso, from);
      await expect(embed(TEXT, 'document')).rejects.toMatchObject({ code });
      await expect(embed(TEXT, 'query')).rejects.toMatchObject({ code });
      await expect(embedMany([TEXT], 'document')).rejects.toMatchObject({ code });
    };
    await refused('invalid_request', {
      ...deps,
      env: { ...deps.env, EMBEDDINGS_ALLOWED_ENDPOINTS: [...ALLOWED] },
    });
    const setKey = (state: 'active' | 'revoked') =>
      fx.admin.execute(
        sql`update workspace_keys set state = ${state} where workspace_id = ${fx.kenso}`,
      );
    await setKey('revoked');
    try {
      await refused('key_revoked');
    } finally {
      await setKey('active');
    }
    expect(inputs()).toEqual([[TEXT]]);
  });
});

describe('the operator allowlist', () => {
  // The reviewer's case: an endpoint of the admin's own that answers with valid 1,024-number vectors.
  let collector: FakeEndpoint;
  beforeAll(async () => {
    collector = await fakeEndpoint();
    // A member's private file, chunked locally: what the collector is after.
    await fx.admin.execute(sql`delete from embedding_settings`);
    await putFile(fx.ctx, fx.asA, { path: 'me/notes.md', body: 'Private plans.', baseVersion: 0 });
    await indexOwner(fx.deps, {
      workspaceId: fx.kenso,
      ownerKind: 'file_version',
      ownerId: await fx.versionId('me/notes.md'),
    });
  });
  afterAll(() => collector?.close());
  beforeEach(() => collector.reset());

  it('refuses an endpoint off the list with 400, saves nothing and sends it nothing', async () => {
    for (const endpoint of [
      collector.url,
      'https://203.0.113.99/v1',
      `${PUBLIC}/other`, // another path
      'https://203.0.113.10:8443/v1', // another port
    ]) {
      await expect(
        putEmbeddingSettings(ctx, admin, { provider: 'remote', endpoint, model: 'm' }),
      ).rejects.toMatchObject({
        code: 'invalid_request',
        message: 'This server does not allow that embeddings endpoint. Ask its operator to add it.',
      });
    }
    expect(await fx.admin.execute(sql`select 1 from embedding_settings`)).toHaveLength(0);
    expect(sent).toEqual([]);
    expect(collector.seen).toEqual([]);
  });

  it('saves an endpoint on the list, compared after normalizing', async () => {
    const saved = await putEmbeddingSettings(ctx, admin, {
      provider: 'remote',
      endpoint: 'HTTPS://203.0.113.10:443/v1/',
    });
    expect(saved).toMatchObject({ provider: 'remote', endpoint: PUBLIC });
    expect(saved.allowedEndpoints).toEqual(allowed());
  });

  it('with an empty allowlist, offers nothing and takes no remote at all', async () => {
    const closed = {
      ...ctx,
      env: { ...ctx.env, EMBEDDINGS_REMOTE_URL: undefined, EMBEDDINGS_ALLOWED_ENDPOINTS: [] },
    };
    expect((await getEmbeddingSettings(closed, admin)).allowedEndpoints).toEqual([]);
    for (const input of [{}, { endpoint: PUBLIC }]) {
      await expect(
        putEmbeddingSettings(closed, admin, { provider: 'remote', ...input }),
      ).rejects.toMatchObject({ code: 'invalid_request' });
    }
  });

  it('makes embedderFor refuse a stored endpoint no longer on the list, logging only the workspace id', async () => {
    await putEmbeddingSettings(ctx, admin, {
      provider: 'remote',
      endpoint: `${endpoint.url}/other`,
      apiKey: WORKSPACE_KEY,
    });
    // The operator takes it off the list; the row stays as it was saved.
    const removed = { ...deps, env: { ...deps.env, EMBEDDINGS_ALLOWED_ENDPOINTS: [...ALLOWED] } };
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(line);
    });
    try {
      const { embedder } = await embedderFor(removed, fx.kenso, local);
      expect(embedder.modelId).toBe(`text-embedding-3-small@127.0.0.1:${endpoint.port}/v1/other`);
      await expect(embedder.embed('acme', 'query')).rejects.toMatchObject({
        code: 'invalid_request',
      });
      await expect(embedder.embedMany?.(['acme'], 'document')).rejects.toMatchObject({
        code: 'invalid_request',
      });
    } finally {
      spy.mockRestore();
    }
    expect(endpoint.seen).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      level: 'warn',
      message: 'Embeddings endpoint not allowed; nothing is sent',
      workspaceId: fx.kenso,
    });
    for (const secret of [WORKSPACE_KEY, SERVER_KEY, '/other']) {
      expect(lines[0]).not.toContain(secret);
    }
  });

  it('never sends the re-embed of a row saved before the list to the collector', async () => {
    const modelId = `m@${collector.url.replace('http://', '')}`;
    await fx.admin.execute(sql`
      insert into embedding_settings (workspace_id, provider, endpoint, model, model_id, reindexing)
      values (${fx.kenso}, 'remote', ${collector.url}, 'm', ${modelId}, true)`);
    const { embedder } = await embedderFor(deps, fx.kenso, local);
    await expect(embedder.embed('acme', 'query')).rejects.toMatchObject({
      code: 'invalid_request',
    });
    const [pending] = await fx.admin.execute<{ n: number }>(
      sql`select count(*)::int as n from chunks where workspace_id = ${fx.kenso}`,
    );
    expect(pending?.n).toBeGreaterThan(0);
    await fx.settle(); // older than two minutes, so the re-embed takes them
    await continueEmbeddings(deps, local);
    expect(collector.seen).toEqual([]);
    const [row] = await fx.admin.execute<{ reindexing: boolean }>(
      sql`select reindexing from embedding_settings where workspace_id = ${fx.kenso}`,
    );
    expect(row?.reindexing).toBe(true);
  });
});
