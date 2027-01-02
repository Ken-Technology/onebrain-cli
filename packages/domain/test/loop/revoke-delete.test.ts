// The key-revoke job also deletes the loop's rows that hold text drawn from content, switches the
// loop off and fails its submitted batches (sql/76-loop-lifecycle.sql), and since hardening 27
// empties loop_orphans, which no source delete fills once the key is revoked. Since hardening 36 a
// source delete after the revoke answers 423, the purge reads the key's state under its lock, and
// a source delete lists nothing where the workspace has no live loop agent. A workspace delete is
// task 01's test (packages/db/test/loop-role.test.ts). Rows are seeded as the superuser with
// placeholder bytes: nothing here is decrypted.
import { randomUUID } from 'node:crypto';
import { type Db, withPrincipal, withWorkspaceWorker } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { purgeDeleted } from '../../src/lifecycle/purge.ts';
import { deleteSearchData } from '../../src/lifecycle/revoke.ts';
import { deleteSource } from '../../src/sources/delete.ts';
import type { Ctx } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';

let database: TestDatabase;
let admin: Db;
let worker: Db;
let app: Db;
let loop: Db;

beforeAll(async () => {
  database = await createTestDatabase();
  // Small pools (at most 3 connections each); database.drop() closes them.
  admin = database.connect('admin');
  worker = database.connect('worker');
  app = database.connect('app');
  loop = database.connect('loop');
});
afterAll(() => database?.drop());

/** The SQLSTATE of a failed statement: Drizzle wraps the Postgres error in `cause`. */
const code = (error: unknown) =>
  (error as { cause?: { code?: string } }).cause?.code ?? (error as { code?: string }).code;

/** A workspace with one row in every loop table, a person admin and the one-brain agent. */
async function seedLoopRows(keyState: 'active' | 'revoked') {
  const q = admin.$client;
  const tag = randomUUID().slice(0, 8);
  const [org] = await q`insert into organizations (name) values (${`Org ${tag}`}) returning id`;
  const [person] = await q`insert into principals (kind, display_name, email)
    values ('user', 'Admin', ${`admin-${tag}@test`}) returning id`;
  const [ws] = await q`insert into workspaces (organization_id, name, slug)
    values (${org?.id}, 'W', ${`w-${tag}`}) returning id`;
  const id: string = ws?.id;
  await q`insert into workspace_members (workspace_id, principal_id, role)
    values (${id}, ${person?.id}, 'admin')`;
  await q`insert into workspace_keys (workspace_id, wrapped_key, key_ref, state)
    values (${id}, decode('00', 'hex'), 'test', ${keyState})`;
  const [agent] = await q`insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', 'one-brain', ${id}, 'workspace') returning id`;
  await q`insert into loop_settings
      (workspace_id, enabled, mode, endpoint, key_enc, monthly_cap_cents, agent_id, enabled_at)
    values (${id}, true, 'batch', 'fake', decode('00', 'hex'), 500, ${agent?.id}, now())`;
  const [folder] =
    await q`insert into nodes (workspace_id, kind, name, path, owner_principal_id, access)
    values (${id}, 'folder', 'notes', 'notes', ${person?.id}, 'open') returning id`;
  const [source] =
    await q`insert into source_items (workspace_id, kind, folder_node_id, content_enc, content_hash)
    values (${id}, 'session', ${folder?.id}, decode('00', 'hex'), ${tag}) returning id`;
  const [memory] = await q`insert into memories
      (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key, kind)
    values (${id}, ${folder?.id}, decode('00', 'hex'), ${agent?.id}, ${tag}, 'fact') returning id`;
  await q`insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
    values (${id}, ${memory?.id}, ${source?.id}, decode('00', 'hex'))`;
  const [batch] =
    await q`insert into loop_batches (workspace_id, provider_batch_id, endpoint, kind, items)
    values (${id}, ${`batch-${tag}`}, 'fake', 'extract', '[]'::jsonb) returning id`;
  await q`insert into extractions (workspace_id, source_item_id, state, batch_id, candidates_enc)
    values (${id}, ${source?.id}, 'submitted', ${batch?.id}, decode('00', 'hex'))`;
  const [improvement] = await q`insert into improvements
      (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, proposed_by, private_to)
    values (${id}, ${folder?.id}, 0, decode('00', 'hex'), decode('00', 'hex'), decode('00', 'hex'),
            ${agent?.id}, ${person?.id}) returning id`;
  await q`insert into memory_targets (workspace_id, memory_id, node_id, state, improvement_id, score)
    values (${id}, ${memory?.id}, ${folder?.id}, 'cited', ${improvement?.id}, 0.9)`;
  await q`insert into model_usage
      (workspace_id, job_kind, endpoint, model, chars_read, input_tokens, output_tokens, cost_microusd)
    values (${id}, 'extract', 'fake', 'fake-model', 120, 30, 8, 12)`;
  // A folder map whose one folder has a profile (DEV-20545): vectors derived from its line and
  // its memories, deleted with the search index.
  await q`insert into folder_maps (workspace_id, landing_node_id, updated_by)
    values (${id}, ${folder?.id}, ${person?.id})`;
  const [entry] =
    await q`insert into folder_map_entries (workspace_id, folder_node_id, description_enc)
    values (${id}, ${folder?.id}, decode('00', 'hex')) returning id`;
  await q`insert into folder_profiles (entry_id, workspace_id, model_id, description_vec)
    values (${entry?.id}, ${id}, 'fake', array_fill(0.1::real, array[1024])::halfvec(1024))`;
  // The words of a message between two agents (DEV-33731).
  await q`insert into agent_message_words
      (id, workspace_id, finds, found_id, at, audience_id, person_ids, stems)
    values (gen_random_uuid(), ${id}, 'note', gen_random_uuid(), now(), ${id}, '{}', 'rate')`;
  return {
    workspaceId: id,
    agentId: agent?.id as string,
    folderId: folder?.id as string,
    personId: person?.id as string,
    sourceId: source?.id as string,
    memoryId: memory?.id as string,
  };
}

/** Rows of one workspace in each loop table and in memories, and its batches' states. */
async function loopRows(id: string) {
  const [row] = await admin.$client`select
    (select count(*)::int from loop_settings where workspace_id = ${id}) as settings,
    (select count(*)::int from extractions where workspace_id = ${id}) as extractions,
    (select count(*)::int from memory_evidence where workspace_id = ${id}) as evidence,
    (select count(*)::int from memory_targets where workspace_id = ${id}) as targets,
    (select count(*)::int from loop_batches where workspace_id = ${id}) as batches,
    (select count(*)::int from model_usage where workspace_id = ${id}) as usage,
    (select count(*)::int from memories where workspace_id = ${id}) as memories,
    (select count(*)::int from folder_profiles where workspace_id = ${id}) as profiles,
    (select count(*)::int from agent_message_words where workspace_id = ${id}) as words,
    (select string_agg(state, ',' order by created_at) from loop_batches
      where workspace_id = ${id}) as "batchStates"`;
  return row;
}

const ONE_EACH = {
  settings: 1,
  extractions: 1,
  evidence: 1,
  targets: 1,
  batches: 1,
  usage: 1,
  memories: 1,
  profiles: 1,
  words: 1,
  batchStates: 'submitted',
};

describe('the key-revoke job and the loop', () => {
  it('deletes the evidence, the extractions and the saved model key, switches the loop off and fails the submitted batch', async () => {
    const revoked = await seedLoopRows('revoked');
    // What the key-revoke job runs, as onebrain_worker.
    expect(await deleteSearchData(worker, revoked.workspaceId)).toEqual({
      chunks: 0,
      embeddings: 0,
      evidence: 1,
      extractions: 1,
      batches: 1,
    });
    // Targets and usage hold ids and numbers; memories stay, unreadable without the key, as in core.
    expect(await loopRows(revoked.workspaceId)).toEqual({
      ...ONE_EACH,
      evidence: 0,
      extractions: 0,
      profiles: 0,
      words: 0,
      batchStates: 'failed',
    });
    const [settings] = await admin.$client`select enabled, key_enc is null as no_key
      from loop_settings where workspace_id = ${revoked.workspaceId}`;
    expect(settings).toEqual({ enabled: false, no_key: true });
    const [batch] = await admin.$client`select finished_at is not null as finished
      from loop_batches where workspace_id = ${revoked.workspaceId}`;
    expect(batch?.finished).toBe(true);
    // A second run finds nothing left.
    expect(await deleteSearchData(worker, revoked.workspaceId)).toMatchObject({
      evidence: 0,
      extractions: 0,
      batches: 0,
    });
  });

  it('leaves every loop row of a workspace whose key is active, and lets only the worker call delete_loop_data', async () => {
    const active = await seedLoopRows('active');
    const revoked = await seedLoopRows('revoked');
    expect(await deleteSearchData(worker, active.workspaceId)).toEqual({
      chunks: 0,
      embeddings: 0,
      evidence: 0,
      extractions: 0,
      batches: 0,
    });
    const call = (target: string) => sql`select * from delete_loop_data(${target}::uuid)`;
    const asWorker = (scope: string, target: string) =>
      withWorkspaceWorker(worker, scope, (tx) => tx.execute(call(target))).then(() => 'ok', code);
    expect(await asWorker(active.workspaceId, active.workspaceId)).toBe('OB403'); // the key is active
    expect(await asWorker(active.workspaceId, revoked.workspaceId)).toBe('OB403'); // not this transaction's workspace
    expect(await app.execute(call(revoked.workspaceId)).then(() => 'ok', code)).toBe('42501');
    expect(await loop.execute(call(revoked.workspaceId)).then(() => 'ok', code)).toBe('42501');
    expect(await loopRows(active.workspaceId)).toEqual(ONE_EACH);
    expect(await loopRows(revoked.workspaceId)).toEqual(ONE_EACH);
  });
});

type Seeded = Awaited<ReturnType<typeof seedLoopRows>>;
/** The workspace's admin as the API hands a person to a domain function. */
const adminOf = (w: Seeded) => testCaller({ principalId: w.personId, workspaceId: w.workspaceId });
/** deleteSource reads nothing of the context but the database for a person's delete. */
const ctx = () => ({ db: app }) as unknown as Ctx;
/** revoke_workspace_key (41-lifecycle.sql) as revokeWorkspaceKey calls it, in the admin's tx. */
const revoke = (w: Seeded, tx: Pick<Db, 'execute'>) =>
  tx.execute(sql`select revoke_workspace_key(${w.workspaceId}::uuid)`);
const listed = async (workspaceId: string): Promise<string[]> =>
  (
    await admin.$client`select memory_id from loop_orphans where workspace_id = ${workspaceId}
                         order by memory_id`
  ).map((row) => row.memory_id);
/** Whether a `fn` call of this database waits for a lock before `pending` settles. */
async function waitsForLock(pending: Promise<unknown>, fn = 'delete_source'): Promise<boolean> {
  let settled = false;
  void pending.finally(() => {
    settled = true;
  });
  for (let i = 0; i < 400 && !settled; i++) {
    const [row] = await admin.$client`select count(*)::int as n from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid()
        and wait_event_type = 'Lock' and query like ${`%${fn}(%`}`;
    if (row?.n) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

describe('the key revoke and loop_orphans', () => {
  it('empties the list of the revoked workspace and leaves the list of another workspace', async () => {
    const revoked = await seedLoopRows('active');
    const other = await seedLoopRows('active');
    // With the key active, a source delete lists the memory learned only from it.
    for (const w of [revoked, other]) {
      await deleteSource(ctx(), adminOf(w), { id: w.sourceId });
      expect(await listed(w.workspaceId)).toEqual([w.memoryId]);
    }
    await withPrincipal(app, adminOf(revoked), (tx) => revoke(revoked, tx));
    // What the key-revoke job runs, as onebrain_worker: it found the key revoked and acted.
    expect(await deleteSearchData(worker, revoked.workspaceId)).toMatchObject({ batches: 1 });
    expect(await listed(revoked.workspaceId)).toEqual([]);
    expect(await listed(other.workspaceId)).toEqual([other.memoryId]);
  });

  it('refuses a source delete after the revoke with 423, as a node delete, and deletes nothing', async () => {
    const revoked = await seedLoopRows('revoked');
    await expect(
      deleteSource(ctx(), adminOf(revoked), { id: revoked.sourceId }),
    ).rejects.toMatchObject({ code: 'key_revoked' });
    expect(await loopRows(revoked.workspaceId)).toEqual(ONE_EACH);
    expect(await listed(revoked.workspaceId)).toEqual([]);
    const events = await admin.$client`select 1 from audit_events
      where workspace_id = ${revoked.workspaceId} and action = 'source.delete'`;
    expect(events.length).toBe(0);
  });

  it('lists nothing for a source delete that ran while a revoke was in flight', async () => {
    const w = await seedLoopRows('active');
    let deleting: Promise<unknown> = Promise.resolve();
    await withPrincipal(app, adminOf(w), async (tx) => {
      await revoke(w, tx);
      deleting = deleteSource(ctx(), adminOf(w), { id: w.sourceId }).then(
        () => 'deleted',
        (error: unknown) => error,
      );
      // The delete waits on the key row the revoke holds (lock_workspace_key,
      // 47-worker-policies.sql), so it sees the key revoked once the revoke commits.
      expect(await waitsForLock(deleting)).toBe(true);
    });
    expect(await deleting).toBe('deleted');
    expect(await loopRows(w.workspaceId)).toMatchObject({ memories: 0 });
    expect(await listed(w.workspaceId)).toEqual([]);
  });

  it('lists nothing for a folder purged while a revoke was in flight', async () => {
    const w = await seedLoopRows('active');
    // Deleted 31 days ago, as deleteNode marks it: the purge-deleted job takes it.
    await admin.$client`update nodes set deleted_at = now() - interval '31 days'
                         where id = ${w.folderId}`;
    let purging: Promise<unknown> = Promise.resolve();
    await withPrincipal(app, adminOf(w), async (tx) => {
      await revoke(w, tx);
      // What the purge-deleted job runs, as onebrain_worker. purge_deleted takes the key row
      // first, so it waits for the revoke and then sees the key revoked (hardening 36).
      purging = purgeDeleted({ db: worker });
      purging.catch(() => {});
      expect(await waitsForLock(purging, 'purge_deleted')).toBe(true);
    });
    expect(await purging).toMatchObject({ failed: 0, nodes: 1, memories: 1, sources: 1 });
    expect(await loopRows(w.workspaceId)).toMatchObject({ memories: 0 });
    expect(await listed(w.workspaceId)).toEqual([]);
  });
});

describe('a source delete where the workspace has no live loop agent', () => {
  it('lists nothing, since no tick would ever take the ids, and still deletes', async () => {
    const w = await seedLoopRows('active');
    // As if the one-brain agent were gone: loop_agent_id() finds none.
    await admin.$client`update principals set deleted_at = now() where id = ${w.agentId}`;
    await deleteSource(ctx(), adminOf(w), { id: w.sourceId });
    expect(await loopRows(w.workspaceId)).toMatchObject({ memories: 0, evidence: 0 });
    expect(await listed(w.workspaceId)).toEqual([]);
  });
});
