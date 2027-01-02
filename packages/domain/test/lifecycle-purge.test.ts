// Hardening 23: the text of a deleted file, and the memories of a deleted folder, are purged for
// good 30 days after the delete (purge_deleted, packages/db/sql/100-purge-deleted.sql, and
// purgeDeleted, packages/domain/src/lifecycle/purge.ts). Deletes are aged with plain SQL as the
// owner role: nothing here waits.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { indexOwner } from '../src/chunks/index-owner.ts';
import { encryptField } from '../src/crypto/index.ts';
import { pgErrorCode } from '../src/errors.ts';
import { putFile } from '../src/files/put.ts';
import { DELETED_KEEP_DAYS, purgeDeleted } from '../src/lifecycle/purge.ts';
import { remember } from '../src/memories/remember.ts';
import { type Fixture, setup } from './chunks/fixture.ts';

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
});
afterAll(() => fx?.close());

const NIL = '00000000-0000-0000-0000-000000000000';
const count = async (query: ReturnType<typeof sql>) =>
  Number((await fx.admin.execute<{ n: number }>(query))[0]?.n);
const nodeOf = async (path: string, workspaceId: string) =>
  (
    await fx.admin.execute<{ id: string }>(
      sql`select id from nodes where workspace_id = ${workspaceId} and path = ${path}`,
    )
  )[0]?.id as string;
/** Marks the node at `path` and every live node under it deleted `days` ago, as deleteNode marks them. */
const deleteAgo = async (path: string, days: number, workspaceId = fx.kenso) => {
  const id = await nodeOf(path, workspaceId);
  await fx.admin.execute(sql`
    update nodes set deleted_at = now() - make_interval(days => ${days})
     where workspace_id = ${workspaceId} and deleted_at is null
       and (id = ${id} or ${id}::uuid = any (ancestors))`);
  return id;
};
const encrypt = (workspaceId: string, column: string, id: string, text: string) =>
  fx.admin.transaction(async (tx) =>
    Buffer.from(await encryptField(tx, fx.ctx, workspaceId, column, id, text)),
  );
const addSource = async (folderId: string | null, text: string) => {
  const id = randomUUID();
  const content = await encrypt(fx.kenso, 'source_items.content_enc', id, text);
  await fx.admin.execute(sql`
    insert into source_items (id, workspace_id, kind, folder_node_id, owner_principal_id, content_enc, content_hash)
    values (${id}, ${fx.kenso}, 'session', ${folderId}, ${fx.a}, ${content}, ${randomUUID()})`);
  return id;
};
const addQuote = async (memoryId: string, sourceId: string, text: string) => {
  const id = randomUUID();
  const quote = await encrypt(fx.kenso, 'memory_evidence.quote_enc', id, text);
  await fx.admin.execute(sql`
    insert into memory_evidence (id, workspace_id, memory_id, source_item_id, quote_enc)
    values (${id}, ${fx.kenso}, ${memoryId}, ${sourceId}, ${quote})`);
};
const addProposal = async (nodeId: string, text: string) => {
  const id = randomUUID();
  const enc = (column: string) => encrypt(fx.kenso, `improvements.${column}`, id, text);
  await fx.admin.execute(sql`
    insert into improvements (id, workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, proposed_by)
    values (${id}, ${fx.kenso}, ${nodeId}, 1, ${await enc('title_enc')}, ${await enc('why_enc')},
            ${await enc('new_body_enc')}, ${fx.a})`);
  return id;
};
const write = async (path: string, body: string) => {
  await putFile(fx.ctx, fx.asA, { path, body, baseVersion: 0 });
  const versionId = await fx.versionId(path);
  await indexOwner(fx.deps, {
    workspaceId: fx.kenso,
    ownerKind: 'file_version',
    ownerId: versionId,
  });
  return versionId;
};
const memory = async (text: string, folder: string) => {
  const id = (await remember(fx.ctx, fx.asA, { text, folder })).memory.id;
  await indexOwner(fx.deps, { workspaceId: fx.kenso, ownerKind: 'memory', ownerId: id });
  return id;
};
/** One call of purge_deleted as the worker, in the given workspace's transaction. */
const callPurge = (workspaceId: string, target: string, before: string, limit: number) =>
  fx.deps.db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.workspace_id', ${workspaceId}, true)`);
    const [row] = await tx.execute<{ purged_nodes: number }>(
      sql`select * from purge_deleted(${target}::uuid, ${before}::timestamptz, ${limit}::int)`,
    );
    return row?.purged_nodes;
  });
const purgeEvents = (workspaceId: string) =>
  fx.admin.execute<{ actor_principal_id: string; detail: Record<string, unknown> }>(sql`
    select actor_principal_id, detail from audit_events
     where workspace_id = ${workspaceId} and action = 'node.purge' order by seq`);

describe('purging deleted files and folders', () => {
  const ids: Record<string, string> = {};

  it('removes for good what hangs off a file or a folder deleted 31 days ago, and nothing else', async () => {
    const oldVersion = await write('notes/old.md', '# Old\nThe old renewal plan.');
    const recentVersion = await write('notes/recent.md', '# Recent\nThe recent renewal plan.');
    const liveVersion = await write('notes/live.md', '# Live\nThe live renewal plan.');
    const goneVersion = await write('gone/readme.md', '# Gone\nThe gone renewal notes.');
    const old = await nodeOf('notes/old.md', fx.kenso);
    const live = await nodeOf('notes/live.md', fx.kenso);
    const gone = await nodeOf('gone', fx.kenso);
    const oldProposal = await addProposal(old, 'Rewrite the old renewal plan');
    const liveProposal = await addProposal(live, 'Rewrite the live renewal plan');
    const goneMemory = await memory('The gone renewal is in March', 'gone');
    const liveMemory = await memory('The live renewal is in May', 'notes');
    // A session in a live folder that both memories cite, and one in the deleted folder.
    const shared = await addSource(
      await nodeOf('notes', fx.kenso),
      'Both renewals were discussed.',
    );
    const goneSource = await addSource(gone, 'The gone folder session.');
    await addQuote(goneMemory, shared, 'gone renewal');
    await addQuote(liveMemory, shared, 'live renewal');
    await addQuote(goneMemory, goneSource, 'gone folder');
    await fx.admin.execute(sql`
      insert into extractions (workspace_id, source_item_id) values (${fx.kenso}, ${goneSource})`);
    // The live memory bears on the old file and on the live one.
    await fx.admin.execute(sql`
      insert into memory_targets (workspace_id, memory_id, node_id, score)
      values (${fx.kenso}, ${liveMemory}, ${old}, 0.9), (${fx.kenso}, ${liveMemory}, ${live}, 0.9)`);
    await fx.admin.execute(sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${fx.kenso}, ${gone}, 'principal', ${fx.a}, 'view')`);

    await deleteAgo('notes/old.md', 31);
    await deleteAgo('gone', 31);
    await deleteAgo('notes/recent.md', 29);
    Object.assign(ids, { old, live, gone, liveMemory, goneMemory, shared, goneSource });

    const report = await purgeDeleted(fx.deps);
    expect(report).toEqual({
      workspaces: 1,
      failed: 0,
      nodes: 3, // notes/old.md, gone and gone/readme.md
      fileVersions: 2,
      memories: 1,
      sources: 2, // the session, and the agent_save record remember wrote for the memory
    });

    // The file deleted 31 days ago: no node, no version, no chunk, no proposal.
    expect(await count(sql`select count(*) as n from nodes where id in (${old}, ${gone})`)).toBe(0);
    for (const version of [oldVersion, goneVersion]) {
      expect(await count(sql`select count(*) as n from file_versions where id = ${version}`)).toBe(
        0,
      );
      expect(await count(sql`select count(*) as n from chunks where owner_id = ${version}`)).toBe(
        0,
      );
    }
    expect(await count(sql`select count(*) as n from improvements where id = ${oldProposal}`)).toBe(
      0,
    );
    // The deleted folder's memory, its quotes, its chunk and its session with its extraction row.
    expect(await count(sql`select count(*) as n from memories where id = ${goneMemory}`)).toBe(0);
    expect(
      await count(sql`select count(*) as n from memory_evidence where memory_id = ${goneMemory}`),
    ).toBe(0);
    expect(await count(sql`select count(*) as n from chunks where owner_id = ${goneMemory}`)).toBe(
      0,
    );
    expect(
      await count(sql`select count(*) as n from source_items where folder_node_id = ${gone}`),
    ).toBe(0);
    expect(
      await count(sql`select count(*) as n from extractions where source_item_id = ${goneSource}`),
    ).toBe(0);
    expect(await count(sql`select count(*) as n from grants where node_id = ${gone}`)).toBe(0);

    // The memory in a live folder that cites the same session stays, with its quote and chunk;
    // only its target row on the purged file goes.
    expect(await count(sql`select count(*) as n from memories where id = ${liveMemory}`)).toBe(1);
    expect(
      await count(sql`select count(*) as n from memory_evidence where memory_id = ${liveMemory}`),
    ).toBe(1);
    expect(await count(sql`select count(*) as n from chunks where owner_id = ${liveMemory}`)).toBe(
      1,
    );
    expect(await count(sql`select count(*) as n from source_items where id = ${shared}`)).toBe(1);
    expect(
      (
        await fx.admin.execute<{ node_id: string }>(
          sql`select node_id from memory_targets where memory_id = ${liveMemory}`,
        )
      ).map((row) => row.node_id),
    ).toEqual([live]);

    // The file deleted 29 days ago and the live file are untouched.
    for (const version of [recentVersion, liveVersion]) {
      expect(await count(sql`select count(*) as n from file_versions where id = ${version}`)).toBe(
        1,
      );
      expect(await count(sql`select count(*) as n from chunks where owner_id = ${version}`)).toBe(
        1,
      );
    }
    expect(
      await count(
        sql`select count(*) as n from nodes where path = 'notes/recent.md' and deleted_at is not null`,
      ),
    ).toBe(1);
    expect(
      await count(sql`select count(*) as n from improvements where id = ${liveProposal}`),
    ).toBe(1);
  });

  it('records one node.purge event with counts and no text, and the audit log still verifies', async () => {
    const events = await purgeEvents(fx.kenso);
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event?.actor_principal_id).toBe(NIL);
    expect(Object.keys(event?.detail ?? {}).sort()).toEqual([
      'cutoff',
      'fileVersions',
      'memories',
      'nodes',
      'sources',
    ]);
    expect(event?.detail).toMatchObject({ nodes: 3, fileVersions: 2, memories: 1, sources: 2 });
    expect(JSON.stringify(event?.detail)).not.toMatch(/renewal|Old|Gone|session/i);
    const [verified] = await fx.admin.execute<{ seq: string | null }>(
      sql`select audit_verify(${fx.kenso}::uuid) as seq`,
    );
    expect(verified?.seq).toBeNull();
  });

  it('purges nothing and records no event on a second run', async () => {
    const before = await count(sql`select count(*) as n from audit_events`);
    expect(await purgeDeleted(fx.deps)).toEqual({
      workspaces: 0,
      failed: 0,
      nodes: 0,
      fileVersions: 0,
      memories: 0,
      sources: 0,
    });
    expect(await count(sql`select count(*) as n from audit_events`)).toBe(before);
  });

  it(`never takes a delete newer than ${DELETED_KEEP_DAYS} days, whatever cutoff it is given`, async () => {
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    expect(await callPurge(fx.kenso, fx.kenso, future, 500)).toBe(0);
    expect(await count(sql`select count(*) as n from nodes where path = 'notes/recent.md'`)).toBe(
      1,
    );
    // A worker whose clock runs two days ahead takes nothing more: the database's clock decides.
    const ahead = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
    expect((await purgeDeleted(fx.deps, ahead)).nodes).toBe(0);
    await fx.admin.execute(
      sql`update nodes set deleted_at = now() - interval '31 days' where path = 'notes/recent.md'`,
    );
    expect((await purgeDeleted(fx.deps)).nodes).toBe(1);
  });

  it("purges a workspace whose key is revoked, and a call for one workspace never touches another's rows", async () => {
    await putFile(fx.ctx, fx.asAInOther, {
      path: 'other/old.md',
      body: '# Other\nThe other renewal plan.',
      baseVersion: 0,
    });
    const otherVersion = await fx.versionId('other/old.md', fx.other);
    const otherNode = await deleteAgo('other/old.md', 31, fx.other);
    const cutoff = new Date(Date.now() - DELETED_KEEP_DAYS * 24 * 60 * 60 * 1000).toISOString();

    // kenso's call reaches no row of other, and naming other from kenso's transaction is refused.
    expect(await callPurge(fx.kenso, fx.kenso, cutoff, 500)).toBe(0);
    await expect(callPurge(fx.kenso, fx.other, cutoff, 500)).rejects.toSatisfy(
      (error) => pgErrorCode(error) === 'OB403',
    );
    expect(await count(sql`select count(*) as n from nodes where id = ${otherNode}`)).toBe(1);

    // What revoke_workspace_key (41-lifecycle.sql) does, without an admin caller.
    await fx.admin.execute(sql`
      update workspace_keys set state = 'revoked', wrapped_key = '\\x'::bytea
       where workspace_id = ${fx.other}`);
    expect(await purgeDeleted(fx.deps)).toMatchObject({ workspaces: 1, nodes: 1, fileVersions: 1 });
    expect(await count(sql`select count(*) as n from nodes where id = ${otherNode}`)).toBe(0);
    expect(
      await count(sql`select count(*) as n from file_versions where id = ${otherVersion}`),
    ).toBe(0);
    expect(await purgeEvents(fx.other)).toHaveLength(1);
  });

  it('takes at most the limit a call, oldest delete first', async () => {
    for (const name of ['one', 'two', 'three']) {
      await write(`batch/${name}.md`, `# ${name}\nBatch renewal notes.`);
    }
    await deleteAgo('batch/one.md', 33);
    await deleteAgo('batch/two.md', 32);
    await deleteAgo('batch/three.md', 31);
    const cutoff = new Date(Date.now() - DELETED_KEEP_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const left = async () =>
      (
        await fx.admin.execute<{ path: string }>(
          sql`select path from nodes where workspace_id = ${fx.kenso} and path like 'batch/%' order by path`,
        )
      ).map((row) => row.path);

    expect(await callPurge(fx.kenso, fx.kenso, cutoff, 2)).toBe(2);
    expect(await left()).toEqual(['batch/three.md']);
    expect(await callPurge(fx.kenso, fx.kenso, cutoff, 2)).toBe(1);
    expect(await left()).toEqual([]);
    expect(await callPurge(fx.kenso, fx.kenso, cutoff, 2)).toBe(0);
    // The live folder they sat in stays.
    expect(
      await count(
        sql`select count(*) as n from nodes where workspace_id = ${fx.kenso} and path = 'batch'`,
      ),
    ).toBe(1);
  });

  it('never takes a deleted node that still has a live node under it', async () => {
    await write('keep/inner/note.md', '# Keep\nKept renewal notes.');
    const keep = await nodeOf('keep', fx.kenso);
    // Only the folder: no route does this, so the purge must not let its cascade reach the file.
    await fx.admin.execute(
      sql`update nodes set deleted_at = now() - interval '31 days' where id = ${keep}`,
    );
    const cutoff = new Date(Date.now() - DELETED_KEEP_DAYS * 24 * 60 * 60 * 1000).toISOString();
    expect(await callPurge(fx.kenso, fx.kenso, cutoff, 500)).toBe(0);
    expect(
      await count(
        sql`select count(*) as n from nodes where path in ('keep', 'keep/inner', 'keep/inner/note.md')`,
      ),
    ).toBe(3);
  });
});
