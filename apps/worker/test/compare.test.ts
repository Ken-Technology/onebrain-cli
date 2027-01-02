import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Caller } from '@onebrain/db';
import {
  createRemoteEmbedder,
  putFile,
  remember,
  remoteModelId,
  type WorkerDeps,
} from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { basis, type Fixture, setup } from '../../../packages/domain/test/chunks/fixture.ts';
import {
  addAdmin,
  type FakeEndpoint,
  fakeEndpoint,
  SERVER_KEY,
  testEnv,
} from '../../../packages/domain/test/embeddings/helpers.ts';
import {
  compare,
  formatTable,
  type Provider,
  readQuestions,
  remoteProvider,
} from '../src/compare.ts';
import { getEmbedder } from '../src/embed.ts';
import { handle as chunk } from '../src/jobs/chunk.ts';

const FIXTURE = fileURLToPath(new URL('./fixtures/compare-questions.jsonl', import.meta.url));
const FILES: Record<string, string> = {
  'notes/pricing.md': 'Acme pays for the enterprise tier at 40 dollars per seat.',
  'notes/renewal.md': 'The Acme contract renews in April with a two year term.',
  'notes/security.md': 'Production database passwords rotate every ninety days.',
  'notes/onboarding.md': 'New hires get laptop access on day one and meet their buddy.',
  'notes/holidays.md': 'The office closes between Christmas and New Year.',
};
// The fake remote model puts each topic's words on one axis: it finds what the hash vectors cannot.
const TOPICS = [
  ['tier', 'pays'],
  ['renew'],
  ['hires', 'newcomer'],
  ['password'],
  ['office', 'winter'],
];
const topicVector = (text: string) => {
  const lower = text.toLowerCase();
  const axis = TOPICS.findIndex((words) => words.some((word) => lower.includes(word)));
  return axis === -1 ? basis(1023) : basis(axis);
};
let fx: Fixture;
let endpoint: FakeEndpoint;
let admin: Caller;
let deps: WorkerDeps;
let remote: Provider;
let local: Provider;
const remoteId = () => remoteModelId('test-model', endpoint.url);
const rowsOf = async (modelId: string) =>
  fx.admin.execute<{ chunk_id: string }>(
    sql`select chunk_id from chunk_embeddings where model_id = ${modelId}`,
  );

beforeAll(async () => {
  fx = await setup();
  admin = await addAdmin(fx); // the search runs as the workspace's first admin
  endpoint = await fakeEndpoint(topicVector);
  const env = testEnv(endpoint);
  deps = { db: fx.admin, keys: fx.deps.keys, env };
  const workerDeps = { ...deps, db: fx.deps.db };
  for (const [path, body] of Object.entries(FILES)) {
    await putFile(fx.ctx, fx.asA, { path, body, baseVersion: 0 });
    await chunk(workerDeps, {
      workspaceId: fx.kenso,
      ownerKind: 'file_version',
      ownerId: await fx.versionId(path),
    });
  }
  local = { name: 'local', embedder: getEmbedder(env) };
  remote = {
    name: 'remote',
    embedder: createRemoteEmbedder({
      endpoint: endpoint.url,
      model: 'test-model',
      apiKey: null,
      allowPrivate: true,
    }),
  };
});
afterAll(async () => {
  endpoint?.close();
  await fx?.close();
});

describe('readQuestions', () => {
  it('reads the fixture, and refuses a line without expected items', async () => {
    const questions = await readQuestions(FIXTURE);
    expect(questions).toHaveLength(5);
    expect(questions[0]).toEqual({
      question: 'What tier does Acme pay for?',
      expected: ['notes/pricing.md'],
    });
    const bad = join(mkdtempSync(join(tmpdir(), 'onebrain-compare-')), 'bad.jsonl');
    writeFileSync(bad, '{"question":"Why?","expected":[]}\n');
    await expect(readQuestions(bad)).rejects.toThrow('line 1');
  });
});

describe('compare', () => {
  it('prints local 60.0% and remote 100.0%, and leaves no remote rows', async () => {
    const own = (await rowsOf('fake')).length;
    expect(own).toBe(5);
    const result = await compare(deps, {
      workspaceId: fx.kenso,
      questions: await readQuestions(FIXTURE),
      providers: [local, remote],
    });
    expect(
      result.rows.map(({ provider, recall5, recall10 }) => [provider, recall5, recall10]),
    ).toEqual([
      ['local', 0.6, 0.6],
      ['remote', 1, 1],
    ]);
    const table = formatTable(result);
    expect(table).toContain('| local | 60.0% | 60.0% |');
    expect(table).toContain('| remote | 100.0% | 100.0% |');
    // The hash vectors of the local model never reach the floor; the remote model's always do.
    expect(table).toContain(
      'Similarity floor: 0.3. Questions where the vector half returned nothing: local 100.0%, remote 0.0%.',
    );
    expect(await rowsOf(remoteId())).toEqual([]);
    expect((await rowsOf('fake')).length).toBe(own);
    expect(await fx.admin.execute(sql`select 1 from embedding_settings`)).toHaveLength(0);
  });

  it('deletes the rows it added even when the run fails halfway, and keeps the ones that were there', async () => {
    const [first] = await fx.admin.execute<{ id: string; node_id: string | null }>(
      sql`select id, node_id from chunks where workspace_id = ${fx.kenso} order by id limit 1`,
    );
    await fx.admin.execute(sql`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
      values (${fx.kenso}, ${first?.id}, ${first?.node_id}, ${remoteId()}, ${`[${basis(0).join(',')}]`}::halfvec(1024))`);
    // The run breaks at the embedder, after fillShared has added its rows.
    const broken: Provider = {
      name: 'remote',
      embedder: {
        ...remote.embedder,
        embed: async (text, kind) => {
          if (kind === 'query') throw new Error('The embedder broke');
          return remote.embedder.embed(text, kind);
        },
      },
    };
    await expect(
      compare(deps, {
        workspaceId: fx.kenso,
        questions: await readQuestions(FIXTURE),
        providers: [broken],
      }),
    ).rejects.toThrow('The embedder broke');
    expect((await rowsOf(remoteId())).map((row) => row.chunk_id)).toEqual([first?.id]);
  });
});

describe('private content and the remote key', () => {
  // The admin's own private file and folder-less memory: their search sees both, by full text.
  const SECRET = 'zebra';
  beforeAll(async () => {
    const workerDeps = { ...deps, db: fx.deps.db };
    const body = `Secret diary entry about the ${SECRET}.`;
    await putFile(fx.ctx, admin, { path: 'me/diary.md', body, baseVersion: 0 });
    const ownerId = await fx.versionId('me/diary.md');
    await chunk(workerDeps, { workspaceId: fx.kenso, ownerKind: 'file_version', ownerId });
    const { memory } = await remember(fx.ctx, admin, { text: `A diary memo on the ${SECRET}.` });
    await chunk(workerDeps, { workspaceId: fx.kenso, ownerKind: 'memory', ownerId: memory.id });
  });

  it('leaves private chunks out of what it fills and measures for a model that is not the own one', async () => {
    endpoint.reset();
    const questions = [{ question: 'diary', expected: ['me/diary.md'] }];
    const result = await compare(deps, {
      workspaceId: fx.kenso,
      questions,
      providers: [local, remote],
    });
    // The workspace's own model counts the private file; the remote one never had it.
    expect(result.rows.map((row) => [row.provider, row.recall5])).toEqual([
      ['local', 1],
      ['remote', 0],
    ]);
    expect(formatTable(result)).toContain(
      'remote: 2 private chunks (files under me/, memories with no folder) were left out; private results do not count for it',
    );
    // It did fill the shared chunks (and sent the question); nothing private went with them.
    const sent = endpoint.seen.flatMap((call) => call.body.input);
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.filter((text) => text.includes(SECRET))).toEqual([]);
  });

  it('refuses an --endpoint off the allowlist, and sends the server key only to EMBEDDINGS_REMOTE_URL', async () => {
    const provider = (url: string) =>
      remoteProvider(deps, fx.kenso, local.embedder, url, 'test-model');
    await expect(provider('https://203.0.113.99/v1')).rejects.toThrow(
      'This server does not allow that embeddings endpoint. Ask its operator to add it.',
    );
    endpoint.reset();
    await (await provider(`${endpoint.url}/other`)).embedder.embed('acme', 'query');
    await (await provider(endpoint.url)).embedder.embed('acme', 'query');
    expect(endpoint.seen.map(({ path, authorization }) => [path, authorization])).toEqual([
      ['/v1/other/embeddings', undefined],
      ['/v1/embeddings', `Bearer ${SERVER_KEY}`],
    ]);
  });
});
