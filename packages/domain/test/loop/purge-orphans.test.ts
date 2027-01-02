// Hardening 24: the purge of a deleted folder (purge_deleted, packages/db/sql/100-purge-deleted.sql)
// lists every memory it removes in loop_orphans, as a source delete does, so the tick's orphan
// step (src/loop/tick/orphans.ts) erases the text of every loop proposal nobody accepted that
// cited one. Deletes are aged with plain SQL as the owner role: nothing here waits.
import { withLoop } from '@onebrain/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decryptField } from '../../src/crypto/index.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { purgeDeleted } from '../../src/lifecycle/purge.ts';
import { forgetOrphans } from '../../src/loop/tick/orphans.ts';
import { loopTick } from '../../src/loop/tick.ts';
import type { LoopDeps } from '../../src/types.ts';
import { type Fixture, lifecycleFixture } from './lifecycle-fixture.ts';

let f: Fixture;
let deps: LoopDeps;

beforeAll(async () => {
  f = await lifecycleFixture();
  deps = f.deps;
}, 60_000);
afterAll(() => f?.close());

/** The purge-deleted job as the worker runs it. */
const purge = () => purgeDeleted({ db: f.worker });
/** The whole tick with the orphan step alone, as the worker runs it, the loop on or off. */
const wholeTick = () => loopTick(deps, [['forgetOrphans', forgetOrphans]]);
const loopSwitch = (enabled: boolean) =>
  f.seed`update loop_settings set enabled = ${enabled} where workspace_id = ${f.ws}`;
/** Marks the node and every live node under it deleted `days` ago, as deleteNode marks them. */
const deleteAgo = (id: string, days: number, workspaceId = f.ws) => f.seed`
  update nodes set deleted_at = now() - make_interval(days => ${days})
   where workspace_id = ${workspaceId} and deleted_at is null
     and (id = ${id} or ${id}::uuid = any (ancestors))`;
const waiting = async (workspaceId = f.ws): Promise<string[]> =>
  (
    await f.seed`select memory_id from loop_orphans where workspace_id = ${workspaceId} order by memory_id`
  ).map((row) => row.memory_id);
const memoryLeft = async (id: string) =>
  (await f.seed`select 1 from memories where id = ${id}`).length;
/** The proposal's whole stored row, every column as the database holds it. */
const stored = async (id: string) => (await f.seed`select * from improvements where id = ${id}`)[0];
const TEXT = ['title_enc', 'why_enc', 'new_body_enc', 'edits_enc'] as const;
/** The four text columns of a proposal in the clear, read as the loop role. */
const texts = async (id: string): Promise<(string | null)[]> => {
  const row = await stored(id);
  return withLoop(deps.db, f.ws, async (tx) => {
    const out: (string | null)[] = [];
    for (const column of TEXT) {
      const bytes = row?.[column] as Buffer | null;
      out.push(
        bytes ? await decryptField(tx, deps, f.ws, `improvements.${column}`, id, bytes) : null,
      );
    }
    return out;
  });
};
const events = async (action: string, resourceId: string) => [
  ...(await f.seed`
    select actor_principal_id, on_behalf_of, detail from audit_events
     where workspace_id = ${f.ws} and action = ${action} and resource_id = ${resourceId}`),
];
const readable = async (id: string): Promise<boolean> => {
  try {
    await getImprovement(f.ctx, f.asA, { id });
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === 'not_found') return false;
    throw error;
  }
};

describe('a loop proposal that cited a memory of a purged folder', () => {
  it('nobody accepted: its text is erased by one run of the orphan step after the purge; one citing only a live folder and an accepted one stay as they were', async () => {
    await f.file('notes/purge-live.md');
    await f.file('notes/purge-accepted.md');
    await f.file('purged/readme.md');
    const folder = await f.nodeId('purged');
    const [gone] = await f.memories(1, { folder: 'purged' });
    const kept = await f.memories(2, { folder: 'notes' });
    if (!gone) throw new Error('no memory');

    // On one live file, which holds one pending loop proposal at a time: one from a memory of the
    // live folder alone, which a person dismissed (the step reads every status but accepted), then
    // the pending one, from the memory of the folder that will be purged and two of a live folder.
    const untouched = await f.propose('notes/purge-live.md', [kept[0] as string]);
    await f.seed`update improvements set status = 'dismissed' where id = ${untouched}`;
    const erased = await f.propose('notes/purge-live.md', [gone, ...kept]);
    expect(erased).not.toBe(untouched);
    expect(await f.statusOf(erased)).toBe('pending');
    // One a person accepted before the delete: the file's text stays.
    const accepted = await f.propose('notes/purge-accepted.md', [gone]);
    await acceptImprovement(f.ctx, f.asA, { id: accepted });
    expect(await f.version('notes/purge-accepted.md')).toBe(2);
    const versions = async () => [
      ...(await f.seed`select id, version, body_enc from file_versions
                        where node_id = ${await f.nodeId('notes/purge-accepted.md')}
                        order by version`),
    ];
    const before = {
      untouched: await stored(untouched),
      accepted: await stored(accepted),
      versions: await versions(),
    };
    expect(await texts(erased)).toEqual([
      'Change the renewal month to April',
      '3 sessions say April',
      '# Acme\nRenewal is in April.',
      null,
    ]);

    await deleteAgo(folder, 31);
    // Hidden from the delete on: a cited memory of a deleted folder opens for nobody.
    expect(await readable(erased)).toBe(false);
    expect(await readable(untouched)).toBe(true);

    expect(await purge()).toMatchObject({ workspaces: 1, failed: 0, nodes: 2, memories: 1 });
    expect(await memoryLeft(gone)).toBe(0);
    expect(await waiting()).toEqual([gone]);
    // Stored as it was until the step runs.
    expect((await texts(erased))[0]).toBe('Change the renewal month to April');

    expect(await forgetOrphans(deps, f.state)).toBe(1);

    expect(await texts(erased)).toEqual(['', '', '', '']);
    expect(await f.statusOf(erased)).toBe('superseded');
    expect(await waiting()).toEqual([]);
    expect(await events('loop.orphan', gone)).toEqual([
      { actor_principal_id: f.agentId, on_behalf_of: null, detail: { proposals: 1, erased: 1 } },
    ]);
    expect([...(await f.audits(erased, 'loop.supersede'))]).toEqual([
      { actor_principal_id: f.agentId, detail: { reason: 'orphaned' } },
    ]);
    // Byte for byte as they were, the file a person accepted included.
    expect(await stored(untouched)).toEqual(before.untouched);
    expect(await readable(untouched)).toBe(true);
    expect(await stored(accepted)).toEqual(before.accepted);
    expect(await versions()).toEqual(before.versions);
    expect((await texts(accepted)).slice(0, 3)).toEqual([
      'Change the renewal month to April',
      '3 sessions say April',
      '# Acme\nRenewal is in April.',
    ]);

    // The node.purge event keeps its counts, and nothing more.
    const [purged] = await f.seed`
      select detail from audit_events where workspace_id = ${f.ws} and action = 'node.purge'`;
    expect(Object.keys(purged?.detail ?? {}).sort()).toEqual([
      'cutoff',
      'fileVersions',
      'memories',
      'nodes',
      'sources',
    ]);
    expect(purged?.detail).toMatchObject({ nodes: 2, fileVersions: 1, memories: 1, sources: 0 });

    // A second step finds nothing.
    expect(await forgetOrphans(deps, f.state)).toBe(0);
  });

  it('with the loop off: the next tick serves the purge, and an id a source delete listed already does not stop it', async () => {
    await f.file('notes/purge-off.md');
    await f.file('purged-off/readme.md');
    const folder = await f.nodeId('purged-off');
    const [cited, listed] = await f.memories(2, { folder: 'purged-off' });
    if (!cited || !listed) throw new Error('no memory');
    const proposal = await f.propose('notes/purge-off.md', [cited]);
    // As if a source delete had listed it already: the purge lists it again and must not fail.
    await f.seed`insert into loop_orphans (workspace_id, memory_id) values (${f.ws}, ${listed})`;
    // The step leaves an id alone while its memory is still there.
    expect(await forgetOrphans(deps, f.state)).toBe(0);
    expect(await waiting()).toEqual([listed]);

    await loopSwitch(false);
    try {
      await deleteAgo(folder, 31);
      expect(await purge()).toMatchObject({ workspaces: 1, failed: 0, nodes: 2, memories: 2 });
      expect(await waiting()).toEqual([cited, listed].sort());
      expect(await wholeTick()).toEqual({
        workspaces: 0,
        failed: 0,
        counts: { forgetOrphans: 2 },
      });
    } finally {
      await loopSwitch(true);
    }
    expect(await texts(proposal)).toEqual(['', '', '', '']);
    expect(await f.statusOf(proposal)).toBe('superseded');
    expect(await waiting()).toEqual([]);
    expect((await events('loop.orphan', cited))[0]?.detail).toEqual({ proposals: 1, erased: 1 });
    expect((await events('loop.orphan', listed))[0]?.detail).toEqual({ proposals: 0, erased: 0 });
  });

  it('lists nothing in a workspace where the loop was never on: no step would ever take the ids', async () => {
    // other: an active key and no one-brain agent. Rows only: the purge decrypts nothing.
    const ws = f.otherWs;
    await f.seed`insert into workspace_keys (workspace_id, wrapped_key, key_ref)
                 values (${ws}, ${Buffer.from([1])}, 'test')`;
    const [node] = await f.seed`
      insert into nodes (workspace_id, kind, name, path, owner_principal_id, access)
      values (${ws}, 'folder', 'old', 'old', ${f.asA.principalId}, 'open') returning id`;
    const [memory] = await f.seed`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key)
      values (${ws}, ${node?.id}, ${Buffer.from([0])}, ${f.asA.principalId}, 'other-old')
      returning id`;
    await deleteAgo(node?.id, 31, ws);

    expect(await purge()).toMatchObject({ workspaces: 1, failed: 0, nodes: 1, memories: 1 });
    expect(await memoryLeft(memory?.id)).toBe(0);
    expect(await waiting(ws)).toEqual([]);
    expect(await wholeTick()).toEqual({ workspaces: 1, failed: 0, counts: { forgetOrphans: 0 } });
  });

  it('lists nothing in a workspace whose key is revoked, and the tick does not fail there', async () => {
    await f.file('notes/purge-revoked.md');
    await f.file('purged-revoked/readme.md');
    const folder = await f.nodeId('purged-revoked');
    const [cited] = await f.memories(1, { folder: 'purged-revoked' });
    if (!cited) throw new Error('no memory');
    const proposal = await f.propose('notes/purge-revoked.md', [cited]);
    // What revoke_workspace_key (41-lifecycle.sql) does, without an admin caller: from here on no
    // text of the workspace is readable, and the step never runs there.
    await f.seed`update workspace_keys set state = 'revoked', wrapped_key = '\\x'::bytea
                  where workspace_id = ${f.ws}`;
    await deleteAgo(folder, 31);

    expect(await purge()).toMatchObject({ workspaces: 1, failed: 0, nodes: 2, memories: 1 });
    expect(await memoryLeft(cited)).toBe(0);
    expect(await waiting()).toEqual([]);
    expect(await wholeTick()).toEqual({ workspaces: 0, failed: 0, counts: { forgetOrphans: 0 } });
    expect(await f.statusOf(proposal)).toBe('pending');
  });
});
