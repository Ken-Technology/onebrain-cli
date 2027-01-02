// 47-worker-policies.sql: onebrain_worker writes chunks and their embeddings, and reads the rest.
import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  agentKeys,
  type Caller,
  chunkEmbeddings,
  chunks,
  type Db,
  grants,
  memories,
  nodes,
  type Tx,
  withWorkspaceWorker,
  workspaceMembers,
} from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

let database: TestDatabase;
let admin: Db;
let worker: Db;
let a: Caller;
let folderId: string;
let agentId: string;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  worker = database.connect('worker');
  a = await seed(admin, 'a');
  const [folder] = await admin.$client`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id, access)
    values (${a.workspaceId}, 'folder', 'clients', 'clients', ${a.principalId}, 'open') returning id`;
  folderId = folder?.id;
  const [agent] = await admin.$client`
    insert into principals (kind, display_name, workspace_id)
    values ('agent', 'bot', ${a.workspaceId}) returning id`;
  agentId = agent?.id;
});
afterAll(() => database?.drop());

/** The SQLSTATE the worker's statement fails with, or 'ok'. */
const asWorker = async (statement: (tx: Tx) => Promise<unknown>) => {
  try {
    await withWorkspaceWorker(worker, a.workspaceId, statement);
    return 'ok';
  } catch (error) {
    return ((error as { cause?: { code?: string } }).cause ?? (error as { code?: string })).code;
  }
};

it('refuses the worker an insert into members, grants and agent keys', async () => {
  expect(
    await asWorker((tx) =>
      tx.insert(workspaceMembers).values({
        workspaceId: a.workspaceId,
        principalId: agentId,
        role: 'admin',
      }),
    ),
  ).toBe('42501');
  expect(
    await asWorker((tx) =>
      tx.insert(grants).values({
        workspaceId: a.workspaceId,
        nodeId: folderId,
        granteeKind: 'principal',
        granteeId: agentId,
        role: 'manage',
      }),
    ),
  ).toBe('42501');
  expect(
    await asWorker((tx) =>
      tx.insert(agentKeys).values({
        workspaceId: a.workspaceId,
        agentPrincipalId: agentId,
        keyId: randomBytes(8).toString('hex'),
        secretHash: randomBytes(32).toString('hex'),
        scopes: ['read', 'write'],
      }),
    ),
  ).toBe('42501');
  expect(await asWorker((tx) => tx.update(nodes).set({ access: 'open' }))).toBe('42501');
  expect(await asWorker((tx) => tx.delete(memories))).toBe('42501');
});

it('lets the worker read the workspace and write chunks and their embeddings', async () => {
  expect(await asWorker((tx) => tx.select().from(nodes))).toBe('ok');
  const seen = await withWorkspaceWorker(worker, a.workspaceId, (tx) => tx.select().from(nodes));
  expect(seen.map((row) => row.path)).toEqual(['clients']);
  const written = await asWorker(async (tx) => {
    const [chunk] = await tx
      .insert(chunks)
      .values({
        workspaceId: a.workspaceId,
        ownerKind: 'memory',
        ownerId: randomUUID(),
        nodeId: folderId,
        ordinal: 0,
        textEnc: Buffer.from([0]),
        search: sql`to_tsvector('english', 'renewal')`,
      })
      .returning({ id: chunks.id });
    await tx.insert(chunkEmbeddings).values({
      workspaceId: a.workspaceId,
      chunkId: chunk?.id as string,
      nodeId: folderId,
      modelId: 'fake',
      embedding: Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0)),
    });
    await tx.delete(chunkEmbeddings);
    await tx.delete(chunks);
  });
  expect(written).toBe('ok');
});

it('lets the worker lock its own workspace key row, through lock_workspace_key() only', async () => {
  await admin.$client`
    insert into workspace_keys (workspace_id, wrapped_key, key_ref)
    values (${a.workspaceId}, '\\x00', 'test')`;
  const [row] = await withWorkspaceWorker(worker, a.workspaceId, (tx) =>
    tx.execute<{ state: string }>(sql`select lock_workspace_key() as state`),
  );
  expect(row?.state).toBe('active');
  expect(await asWorker((tx) => tx.execute(sql`select state from workspace_keys for share`))).toBe(
    '42501',
  );
});
