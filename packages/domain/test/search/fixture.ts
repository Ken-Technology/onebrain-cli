import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import type { Caller, Db } from '@onebrain/db';
import { createTestDatabase } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { createWorkspaceKey, encryptField, LocalKeyStore } from '../../src/crypto/index.ts';
import { putFile } from '../../src/files/put.ts';
import type { Ctx } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';

/** A unit vector along axis i: cosine similarity 1 with itself, 0 with every other axis. */
export const basis = (i: number) => Array.from({ length: 1024 }, (_, j) => (j === i ? 1 : 0));
export type Fixture = Awaited<ReturnType<typeof setup>>;

/**
 * Two workspaces, kenso and other, each with its key, and a@test an editor in both. Files go
 * through putFile; their chunks and embeddings are written directly, the way task 12's job would.
 */
export async function setup() {
  const database = await createTestDatabase();
  const admin = database.connect('admin'); // small pools (TEST_POOL_MAX); database.drop() closes them
  const app = database.connect('app');
  const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  // Tests replace ctx.embed per call: { ...fx.ctx, embed: async () => basis(0) }.
  const ctx: Ctx = {
    db: app,
    queue: { send: async () => 'job-id', insert: async () => null } as unknown as Ctx['queue'],
    keys: new LocalKeyStore(kekFile),
    identity: {} as Ctx['identity'],
    embed: async () => null,
    env: loadEnv({ EMBEDDINGS: 'fake' }),
  };
  const one = async <T>(query: SQL) => (await admin.execute(query))[0] as T;
  const { id: orgId } = await one<{ id: string }>(
    sql`insert into organizations (name, region) values ('Test', 'eu') returning id`,
  );
  const workspace = async (slug: string) => {
    const { id } = await one<{ id: string }>(
      sql`insert into workspaces (organization_id, name, slug) values (${orgId}, ${slug}, ${slug}) returning id`,
    );
    await admin.transaction((tx) => createWorkspaceKey(tx, ctx, id));
    return id;
  };
  const kenso = await workspace('kenso');
  const other = await workspace('other');
  const { id: a } = await one<{ id: string }>(sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', 'a@test', 'a@test', ${kenso}) returning id`);
  for (const ws of [kenso, other]) {
    await admin.execute(
      sql`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${a}, 'editor')`,
    );
  }
  const asA: Caller = testCaller({
    principalId: a,
    actsAs: a,
    kind: 'user',
    displayName: 'a@test',
    email: 'a@test',
    workspaceId: kenso,
    workspaceSlug: 'kenso',
    role: 'editor',
    ownerPrincipalId: null,
    scopes: ['read', 'write', 'remember'],
    pathPrefix: null,
    via: 'rest',
  });
  const asAInOther: Caller = { ...asA, workspaceId: other, workspaceSlug: 'other' };

  type ChunkSeed = {
    workspaceId: string;
    ownerKind: 'file_version' | 'memory';
    ownerId: string;
    nodeId: string | null;
    ownerPrincipalId?: string | null;
    text: string;
    embedding?: number[];
    modelId?: string;
  };
  const addChunk = (c: ChunkSeed) =>
    admin.transaction(async (tx) => {
      const id = randomUUID();
      const textEnc = Buffer.from(
        await encryptField(tx, ctx, c.workspaceId, 'chunks.text_enc', id, c.text),
      );
      const [chunk] = await tx.execute<{ id: string }>(sql`
        insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, owner_principal_id, ordinal, text_enc, search)
        values (${id}, ${c.workspaceId}, ${c.ownerKind}, ${c.ownerId}, ${c.nodeId}, ${c.ownerPrincipalId ?? null}, 0,
                ${textEnc}, to_tsvector('english', ${c.text}))
        returning id`);
      if (c.embedding) {
        await tx.execute(sql`
          insert into chunk_embeddings (workspace_id, chunk_id, node_id, owner_principal_id, model_id, embedding)
          values (${c.workspaceId}, ${(chunk as { id: string }).id}, ${c.nodeId}, ${c.ownerPrincipalId ?? null},
                  ${c.modelId ?? 'fake'}, ${`[${c.embedding.join(',')}]`}::halfvec(1024))`);
      }
    });

  /** Writes the next version of a file as `caller` and adds one chunk for it; older chunks stay. */
  const file = async (
    path: string,
    body: string,
    opts: { embedding?: number[]; modelId?: string; caller?: Caller } = {},
  ) => {
    const caller = opts.caller ?? asA;
    const [current] = await admin.execute<{ v: number | null }>(
      sql`select current_version as v from nodes where path = ${path} and workspace_id = ${caller.workspaceId} and deleted_at is null`,
    );
    await putFile(ctx, caller, { path, body, baseVersion: Number(current?.v ?? 0) });
    const { id, node_id } = await one<{ id: string; node_id: string }>(sql`
      select fv.id, fv.node_id from file_versions fv
      join nodes n on n.id = fv.node_id and fv.version = n.current_version
      where n.path = ${path} and n.workspace_id = ${caller.workspaceId} and n.deleted_at is null`);
    await addChunk({
      workspaceId: caller.workspaceId,
      ownerKind: 'file_version',
      ownerId: id,
      nodeId: node_id,
      text: body,
      ...(opts.embedding ? { embedding: opts.embedding } : {}),
      ...(opts.modelId ? { modelId: opts.modelId } : {}),
    });
  };

  /** A memory in kenso, in `folder` or private to a@test when folder is null, with its chunk. */
  const memory = async (
    text: string,
    folder: string | null,
    status: 'unreviewed' | 'accepted' | 'retired',
    opts: { sourceItemId?: string } = {},
  ) => {
    const folderId = folder
      ? (
          await one<{ id: string }>(
            sql`select id from nodes where path = ${folder} and workspace_id = ${kenso} and deleted_at is null`,
          )
        ).id
      : null;
    const id = await admin.transaction(async (tx) => {
      const memoryId = randomUUID();
      const textEnc = Buffer.from(
        await encryptField(tx, ctx, kenso, 'memories.text_enc', memoryId, text),
      );
      const [row] = await tx.execute<{ id: string }>(sql`
        insert into memories (id, workspace_id, folder_node_id, owner_principal_id, text_enc, status, valid_from,
                              source_item_id, author_principal_id, dedupe_key)
        values (${memoryId}, ${kenso}, ${folderId}, ${folderId ? null : a}, ${textEnc}, ${status}, now(),
                ${opts.sourceItemId ?? null}, ${a}, ${randomUUID()})
        returning id`);
      return (row as { id: string }).id;
    });
    await addChunk({
      workspaceId: kenso,
      ownerKind: 'memory',
      ownerId: id,
      nodeId: folderId,
      ownerPrincipalId: folderId ? null : a,
      text,
    });
    return id;
  };

  /** A source item in kenso, private to a@test, for a memory to cite. */
  const sourceItem = async (kind: string, externalRef: string | null) =>
    admin.transaction(async (tx) => {
      const id = randomUUID();
      const contentEnc = Buffer.from(
        await encryptField(tx, ctx, kenso, 'source_items.content_enc', id, 'source text'),
      );
      const [row] = await tx.execute<{ id: string }>(sql`
        insert into source_items (id, workspace_id, kind, owner_principal_id, external_ref, content_enc, content_hash)
        values (${id}, ${kenso}, ${kind}, ${a}, ${externalRef}, ${contentEnc}, ${randomUUID()})
        returning id`);
      return (row as { id: string }).id;
    });

  const close = () => database.drop();
  return {
    database,
    admin,
    ctx,
    kenso,
    other,
    a,
    asA,
    asAInOther,
    file,
    memory,
    sourceItem,
    close,
  };
}

/**
 * The small indexes a recall says in which stems are common (packages/db/sql/443-recall-stems-over.sql). No
 * migration makes them: the server's builder does, on a big table (deploy/selfhost/onebrain-search-index).
 */
export async function stemIndexes(admin: Db): Promise<void> {
  await admin.execute(sql`create index chunks_search_sample_idx on chunks using gin (search)
    where id < '10000000-0000-0000-0000-000000000000'`);
  await admin.execute(sql`create index chunks_search_fine_idx on chunks using gin (search)
    with (fastupdate = off) where id < '01000000-0000-0000-0000-000000000000'`);
  await admin.execute(sql`create index memories_not_live_idx on memories (id)
    where status not in ('unreviewed', 'accepted') or valid_to is not null`);
}
