import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type Caller, withLoop, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { saveLoopMemory } from '../../src/loop/save.ts';
import { createSource } from '../../src/sources/create.ts';
import { deleteSource } from '../../src/sources/delete.ts';
import { type Fixture, lifecycleFixture, pgCode } from './lifecycle-fixture.ts';

let f: Fixture;
let acme = '';
beforeAll(async () => {
  f = await lifecycleFixture();
  acme = await f.nodeId('clients/acme');
}, 60_000);
afterAll(() => f?.close());

let n = 0;
/** A session posted through core, into clients/acme or private. Each one's content differs. */
const session = async (
  caller: Caller = f.asA,
  where: { folder?: string; visibility?: 'private' } = { folder: 'clients/acme' },
): Promise<string> => {
  n += 1;
  const content = `user: item ${n}\nassistant: noted, item ${n}.`;
  return (await createSource(f.ctx, caller, { kind: 'session', ...where, content })).id;
};
const exists = async (id: string) =>
  (await f.seed`select 1 from source_items where id = ${id}`).length === 1;
/** A source row of another kind or in another workspace, written straight into the table. */
const rawSource = async (kind: string, ws: string, folder: string | null): Promise<string> =>
  (
    await f.seed`insert into source_items (workspace_id, kind, folder_node_id, content_enc, content_hash)
                 values (${ws}, ${kind}, ${folder}, ${Buffer.from([0])}, ${randomUUID()}) returning id`
  )[0]?.id;
/** delete_source called straight, as the API role in the caller's transaction. Null: it answered no row. */
const callSql = (caller: Caller, id: string) =>
  withPrincipal(f.app, caller, async (tx) => {
    const rows = await tx.execute<{ quotes: number; memories: number }>(
      sql`select quote_count as quotes, memory_count as memories from delete_source(${id}::uuid)`,
    );
    return rows[0] ?? null;
  });

describe('deleteSource', () => {
  it('deletes a session the caller may write, and its quotes, its extraction rows and the memory learned only from it go with it at once', async () => {
    const id = await session();
    const { memoryId } = await withLoop(f.loop, f.ws, (tx, agentId) =>
      saveLoopMemory(tx, f.deps, agentId, {
        text: 'Acme renews in April.',
        kind: 'fact',
        folderNodeId: acme,
        ownerPrincipalId: null,
        sourceItemId: id,
        quote: 'the renewal is in April now',
      }),
    );
    await f.seed`insert into extractions (workspace_id, source_item_id, state) values (${f.ws}, ${id}, 'extracted')`;

    await deleteSource(f.ctx, f.asA, { id });

    expect(await exists(id)).toBe(false);
    expect((await f.seed`select 1 from memory_evidence where source_item_id = ${id}`).length).toBe(
      0,
    );
    expect((await f.seed`select 1 from extractions where source_item_id = ${id}`).length).toBe(0);
    // Task 40: the memory only this session supported goes in the same transaction.
    expect((await f.seed`select 1 from memories where id = ${memoryId}`).length).toBe(0);
    const events = await f.seed`
      select actor_principal_id, detail from audit_events
       where workspace_id = ${f.ws} and action = 'source.delete' and resource_id = ${id}`;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actor_principal_id: f.asA.principalId,
      detail: { kind: 'session', quotes: 1, memories: 1 },
    });
    expect(events[0]?.detail).toEqual({ kind: 'session', quotes: 1, memories: 1 });
  });

  it('deletes a private session for its owner and nobody else', async () => {
    const id = await session(f.asA, { visibility: 'private' });
    for (const caller of [f.asAdmin, f.asB]) {
      await expect(deleteSource(f.ctx, caller, { id })).rejects.toMatchObject({
        code: 'not_found',
      });
    }
    expect(await exists(id)).toBe(true);
    await deleteSource(f.ctx, f.asA, { id });
    expect(await exists(id)).toBe(false);
  });

  it('answers 404 to someone who cannot read its folder, and for an id that is no source here', async () => {
    const id = await session();
    await expect(deleteSource(f.ctx, f.asB, { id })).rejects.toMatchObject({
      code: 'not_found',
      message: 'No such source',
    });
    const theirs = await rawSource('session', f.otherWs, null);
    for (const other of [randomUUID(), 'not-an-id', theirs]) {
      await expect(deleteSource(f.ctx, f.asA, { id: other })).rejects.toMatchObject({
        code: 'not_found',
      });
    }
    expect(await exists(id)).toBe(true);
    expect(await exists(theirs)).toBe(true);
  });

  it('answers 404 to a key limited to another path, as for a missing source', async () => {
    const shared = await session();
    const mine = await session(f.asA, { visibility: 'private' });
    const limited: Caller = { ...f.asA, pathPrefix: 'notes' };
    for (const id of [shared, mine, randomUUID()]) {
      await expect(deleteSource(f.ctx, limited, { id })).rejects.toMatchObject({
        code: 'not_found',
        message: 'No such source',
      });
    }
    expect(await exists(shared)).toBe(true);
    expect(await exists(mine)).toBe(true);
  });

  it('answers 403 to a reader who may not write its folder', async () => {
    const id = await session();
    await expect(deleteSource(f.ctx, f.asC, { id })).rejects.toMatchObject({ code: 'forbidden' });
    expect(await exists(id)).toBe(true);
  });

  it('deletes an upload, an agent save and an import (item 30)', async () => {
    const upload = await createSource(f.ctx, f.asA, {
      kind: 'upload',
      folder: 'clients/acme',
      content: 'An uploaded note about Acme.',
    });
    await deleteSource(f.ctx, f.asA, { id: upload.id });
    expect(await exists(upload.id)).toBe(false);
    for (const kind of ['agent_save', 'import']) {
      const id = await rawSource(kind, f.ws, acme);
      await deleteSource(f.ctx, f.asA, { id });
      expect(await exists(id)).toBe(false);
    }
  });

  it('needs the write scope', async () => {
    const id = await session();
    const keyed: Caller = { ...f.asA, scopes: ['read', 'remember'] };
    await expect(deleteSource(f.ctx, keyed, { id })).rejects.toMatchObject({
      code: 'insufficient_scope',
    });
    expect(await exists(id)).toBe(true);
  });

  it("lets an agent key delete what its person may delete, with what a person's delete takes, counted; 404 and uncounted for one it cannot see and none", async () => {
    // Hardening 21: an agent key deletes a source again, and each delete counts toward its pause.
    // a-claude acts for a@test, so it reaches every session a@test may delete.
    const keyId = 'srcDelKey001';
    await f.seed`
      insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes)
      values (${f.ws}, ${f.asAgent.principalId}, ${keyId},
              ${createHash('sha256').update(randomUUID()).digest('hex')}, '{read,write,remember}')`;
    const keyed: Caller = { ...f.asAgent, keyId };
    const guard = async () =>
      (
        await f.seed`select paused_at, cardinality(guard_events)::int as events
                       from agent_keys where key_id = ${keyId}`
      ).map((row) => ({ ...row }))[0];
    const mine = await session(f.asA, { visibility: 'private' });
    const shared = await session();
    const hidden = await session(f.asB, { visibility: 'private' });
    const { memoryId } = await withLoop(f.loop, f.ws, (tx, agentId) =>
      saveLoopMemory(tx, f.deps, agentId, {
        text: 'Acme pays by card.',
        kind: 'fact',
        folderNodeId: null,
        ownerPrincipalId: f.asA.principalId,
        sourceItemId: mine,
        quote: 'Acme pays by card',
      }),
    );
    const before =
      await f.seed`select count(*)::int as n from audit_events where workspace_id = ${f.ws}`;
    for (const id of [hidden, randomUUID(), 'not-an-id']) {
      await expect(deleteSource(f.ctx, keyed, { id })).rejects.toMatchObject({
        code: 'not_found',
        message: 'No such source',
      });
    }
    expect(await exists(hidden)).toBe(true);
    // Refused before the count, and its transaction rolled back: no event, nothing counted.
    const after =
      await f.seed`select count(*)::int as n from audit_events where workspace_id = ${f.ws}`;
    expect(after[0]?.n).toBe(before[0]?.n);
    expect(await guard()).toEqual({ paused_at: null, events: 0 });

    await deleteSource(f.ctx, keyed, { id: mine });
    await deleteSource(f.ctx, keyed, { id: shared });
    for (const id of [mine, shared]) expect(await exists(id)).toBe(false);
    expect((await f.seed`select 1 from memories where id = ${memoryId}`).length).toBe(0);
    const [event] = await f.seed`
      select actor_principal_id, detail from audit_events
       where workspace_id = ${f.ws} and action = 'source.delete' and resource_id = ${mine}`;
    expect(event?.actor_principal_id).toBe(f.asAgent.principalId);
    expect(event?.detail).toEqual({
      kind: 'session',
      quotes: 1,
      memories: 1,
      guard: 'delete',
      keyId,
    });
    expect(await guard()).toEqual({ paused_at: null, events: 2 });
  });
});

describe('delete_source', () => {
  it('is a wall of its own behind deleteSource', async () => {
    const id = await session();
    const mine = await session(f.asA, { visibility: 'private' });
    const kept = await rawSource('connector', f.ws, acme); // a kind delete_source does not know
    const theirs = await rawSource('session', f.otherWs, null);
    expect(await pgCode(callSql(f.asC, id))).toBe('OB403'); // reads the folder, may not write it
    expect(await pgCode(callSql(f.asAdmin, mine))).toBe('OB403'); // someone else's private session
    expect(await pgCode(callSql(f.asA, kept))).toBe('OB403'); // not a kind that can be deleted
    expect(await callSql(f.asA, theirs)).toBeNull(); // another workspace's: not here
    expect(await pgCode(f.loop.execute(sql`select delete_source(${id}::uuid)`))).toBe('42501');
    expect(await pgCode(f.worker.execute(sql`select delete_source(${id}::uuid)`))).toBe('42501');
    for (const left of [id, mine, kept, theirs]) expect(await exists(left)).toBe(true);
    expect(await callSql(f.asA, id)).toEqual({ quotes: 0, memories: 0 }); // its writer: deleted, no quotes
    expect(await callSql(f.asA, id)).toBeNull(); // and gone: no row
    expect(await exists(id)).toBe(false);
  });

  it("replaces task 31's function, which answered an integer, and runs again", async () => {
    // 83's file, then 236's, which replaces its delete_source (task 36), as migrate.ts runs them.
    const file = ['83-loop-orphans.sql', '236-stier-source-delete.sql']
      .map((name) => readFileSync(new URL(`../../../db/sql/${name}`, import.meta.url), 'utf8'))
      .join('\n');
    type Run = (query: string) => Promise<unknown>;
    const shape = async (run: Run) =>
      [
        ...((await run(`
          select pg_get_function_result(p.oid) as result,
                 has_function_privilege('onebrain_app', p.oid, 'execute') as app,
                 has_function_privilege('onebrain_loop', p.oid, 'execute') as loop,
                 has_function_privilege('public', p.oid, 'execute') as anyone
            from pg_proc p
           where p.pronamespace = 'public'::regnamespace and p.proname = 'delete_source'`)) as object[]),
      ].map((row) => ({ ...row }));
    const now = {
      result: 'TABLE(quote_count integer, memory_count integer)',
      app: true,
      loop: false,
      anyone: false,
    };
    expect(await shape((query) => f.seed.unsafe(query))).toEqual([now]);
    await f.seed.begin(async (tx) => {
      await tx.unsafe('set local role onebrain_owner'); // as migrate.ts runs every file
      await tx.unsafe(`drop function delete_source(uuid);
        create function delete_source(p_source uuid) returns integer language sql as 'select 0'`);
      await tx.unsafe(file);
      expect(await shape((query) => tx.unsafe(query))).toEqual([now]);
      await tx.unsafe(file);
      expect(await shape((query) => tx.unsafe(query))).toEqual([now]);
    });
    const id = await session();
    expect(await callSql(f.asA, id)).toEqual({ quotes: 0, memories: 0 });
  });
});
