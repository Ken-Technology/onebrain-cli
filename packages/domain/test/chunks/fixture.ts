import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ChunkJob, createQueue, loadEnv, type PgBoss, QUEUES } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { createTestDatabase } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { type IndexDeps, indexOwner } from '../../src/chunks/index-owner.ts';
import {
  createWorkspaceKey,
  decryptField,
  encryptField,
  LocalKeyStore,
} from '../../src/crypto/index.ts';
import type { Ctx } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';

export const basis = (i: number) => Array.from({ length: 1024 }, (_, j) => (j === i ? 1 : 0));
export type Fixture = Awaited<ReturnType<typeof setup>>;

/** One organization, workspaces kenso and other with keys, user a@test, the worker connection and a recording fake embedder. */
export async function setup() {
  const database = await createTestDatabase();
  const admin = database.connect('admin');
  const app = database.connect('app');
  const worker = database.connect('worker');
  const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  const keys = new LocalKeyStore(kekFile);
  const env = loadEnv({ EMBEDDINGS: 'fake' });
  const ctx: Ctx = {
    db: app,
    queue: { send: async () => 'job-id', insert: async () => null } as unknown as Ctx['queue'],
    keys,
    identity: {} as Ctx['identity'],
    embed: async () => null,
    env,
  };
  const embedded: { text: string; kind: string }[] = [];
  const deps: IndexDeps = {
    db: worker,
    keys,
    env,
    modelId: 'fake',
    embed: async (text, kind) => {
      embedded.push({ text, kind });
      return basis(text.length % 1024);
    },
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
  const { id: a } = await one<{ id: string }>(
    sql`insert into principals (kind, display_name, email, current_workspace_id) values ('user', 'a@test', 'a@test', ${kenso}) returning id`,
  );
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
  const asAInOther = { ...asA, workspaceId: other, workspaceSlug: 'other' };

  const versionId = async (path: string, workspaceId = kenso) =>
    (
      await one<{ id: string }>(
        sql`select fv.id from file_versions fv join nodes n on n.id = fv.node_id and fv.version = n.current_version where n.path = ${path} and n.workspace_id = ${workspaceId}`,
      )
    ).id;
  const nodeId = async (path: string) =>
    (
      await one<{ id: string }>(
        sql`select id from nodes where path = ${path} and workspace_id = ${kenso}`,
      )
    ).id;
  const addMemory = async (text: string, folderId: string | null, status = 'unreviewed') =>
    admin.transaction(async (tx) => {
      const id = randomUUID();
      const textEnc = Buffer.from(
        await encryptField(tx, ctx, kenso, 'memories.text_enc', id, text),
      );
      const [row] = await tx.execute<{ id: string }>(sql`
        insert into memories (id, workspace_id, folder_node_id, owner_principal_id, text_enc, status, valid_from, author_principal_id, dedupe_key)
        values (${id}, ${kenso}, ${folderId}, ${folderId ? null : a}, ${textEnc}, ${status}, now(), ${a}, ${randomUUID()}) returning id`);
      return (row as { id: string }).id;
    });
  const chunksOf = (ownerId: string) =>
    admin.execute<{
      id: string;
      text_enc: Buffer;
      node_id: string | null;
      owner_principal_id: string | null;
      ordinal: number;
      model_id: string | null;
      dims: number | null;
      e_node_id: string | null;
      e_owner: string | null;
      hit: boolean;
    }>(sql`
    select c.id, c.text_enc, c.node_id, c.owner_principal_id, c.ordinal, e.model_id, vector_dims(e.embedding::vector) as dims,
           e.node_id as e_node_id, e.owner_principal_id as e_owner, c.search @@ to_tsquery('english', 'renewal') as hit
    from chunks c left join chunk_embeddings e on e.chunk_id = c.id
    where c.owner_id = ${ownerId} order by c.ordinal`);
  const plain = (rowId: string, bytes: Uint8Array) =>
    admin.transaction((tx) => decryptField(tx, ctx, kenso, 'chunks.text_enc', rowId, bytes));
  // The sweep only picks owners older than 10 minutes (rule 11): age one as an admin.
  const age = (table: 'file_versions' | 'memories', id: string) =>
    admin.execute(
      sql`update ${sql.identifier(table)} set created_at = now() - interval '1 hour' where id = ${id}`,
    );
  // A fill leaves a chunk younger than two minutes to its own job (FILL_SETTLE_MS, fill_pending()):
  // every chunk an hour older, as if it had waited, in the same order.
  const settle = () =>
    admin.execute(sql`update chunks set created_at = created_at - interval '1 hour'`);
  // A real pg-boss on this database, for the tests that read what was queued: as the API sends
  // ('app') or as the worker sends and fetches ('worker').
  const queues: PgBoss[] = [];
  const queue = async (role: 'app' | 'worker') => {
    const boss = createQueue(role === 'app' ? database.appUrl : database.workerUrl, 'sender');
    boss.on('error', () => {});
    await boss.start();
    queues.push(boss);
    return boss;
  };
  /** The chunk jobs waiting, oldest first, as the admin reads pgboss.job. */
  const waiting = async () =>
    (
      await admin.execute<{ data: ChunkJob; priority: number; singleton_key: string }>(sql`
        select data, priority, singleton_key from pgboss.job
        where name = ${QUEUES.chunk} and state = 'created' order by created_on, id`)
    ).map((row) => ({ ...row }));
  /** Fetches the chunk jobs the way the worker does, best first, runs each with `run`, until none wait. */
  const drain = async (
    boss: PgBoss,
    run: (job: ChunkJob) => Promise<unknown> = (job) => indexOwner(deps, job),
    afterEach: () => Promise<void> = async () => {},
  ) => {
    let done = 0;
    for (;;) {
      const [job] = await boss.fetch<ChunkJob>(QUEUES.chunk);
      if (!job) return done;
      await run(job.data);
      await boss.complete(QUEUES.chunk, job.id);
      done += 1;
      await afterEach();
    }
  };
  const close = async () => {
    for (const boss of queues.splice(0)) await boss.stop({ graceful: false });
    await database.drop(); // closes admin, app and worker too
  };
  return {
    admin,
    workerUrl: database.workerUrl,
    ctx,
    deps,
    embedded,
    kenso,
    other,
    a,
    asA,
    asAInOther,
    versionId,
    nodeId,
    addMemory,
    chunksOf,
    plain,
    age,
    settle,
    queue,
    waiting,
    drain,
    close,
  };
}
