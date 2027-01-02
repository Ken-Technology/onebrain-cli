// The key-revoke job: it deletes search data only where the database says the key is revoked.
import { randomUUID } from 'node:crypto';
import { loadEnv, QUEUES } from '@onebrain/core';
import type { Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { documentVectors, LocalKeyStore, type WorkerDeps } from '@onebrain/domain';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { jobs } from '../src/jobs/index.ts';

const handle = jobs[QUEUES.keyRevoke];

let database: TestDatabase;
let admin: Db;
let deps: WorkerDeps;

beforeAll(async () => {
  database = await createTestDatabase();
  // Small pools (at most 3 connections each); database.drop() closes them.
  admin = database.connect('admin');
  deps = { db: database.connect('worker'), keys: new LocalKeyStore('/unused'), env: loadEnv({}) };
});

afterAll(() => database?.drop());

// A workspace whose key is in `state`, with one chunk and its embedding. Seeded as the admin.
async function seed(state: 'active' | 'revoked'): Promise<string> {
  const sql = admin.$client;
  const [org] = await sql`insert into organizations (name) values ('Org') returning id`;
  const [workspace] = await sql`
    insert into workspaces (organization_id, name, slug)
    values (${org?.id}, 'W', ${`w-${randomUUID().slice(0, 8)}`}) returning id`;
  await sql`
    insert into workspace_keys (workspace_id, wrapped_key, key_ref, state)
    values (${workspace?.id}, decode('00', 'hex'), 'test', ${state})`;
  const [chunk] = await sql`
    insert into chunks (workspace_id, owner_kind, owner_id, ordinal, text_enc, search)
    values (${workspace?.id}, 'memory', ${randomUUID()}, 0, decode('00', 'hex'), to_tsvector('english', 'seed'))
    returning id`;
  await sql`
    insert into chunk_embeddings (workspace_id, chunk_id, model_id, embedding)
    values (${workspace?.id}, ${chunk?.id}, 'fake', array_fill(0.1::real, array[1024])::halfvec)`;
  return workspace?.id;
}

const left = async (workspaceId: string) =>
  (
    await admin.$client`
      select (select count(*)::int from chunks where workspace_id = ${workspaceId}) as chunks,
             (select count(*)::int from chunk_embeddings where workspace_id = ${workspaceId}) as embeddings`
  )[0];

it('deletes the chunks and embeddings of a workspace whose key is revoked', async () => {
  const id = await seed('revoked');
  await handle(deps, { workspaceId: id });
  expect(await left(id)).toEqual({ chunks: 0, embeddings: 0 });
});

it('empties the document vectors this process keeps in memory', async () => {
  documentVectors.set('digest', { embedding: [0.1], modelId: 'fake' });
  await handle(deps, { workspaceId: await seed('revoked') });
  expect(documentVectors.size()).toBe(0);
});

it('deletes nothing while the key is active, whatever the payload names', async () => {
  const id = await seed('active');
  await handle(deps, { workspaceId: id });
  expect(await left(id)).toEqual({ chunks: 1, embeddings: 1 });
});

it('refuses a payload that is not one workspace id', async () => {
  await expect(handle(deps, {})).rejects.toThrow();
  await expect(handle(deps, { workspaceId: 'nope' })).rejects.toThrow();
  await expect(handle(deps, { workspaceId: randomUUID(), text: 'x' })).rejects.toThrow();
});
