// D4 (S-tier task 08): a private memory changes only its owner's private files, through the
// gate, and nothing waits for the owner.
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { gateImprovement } from '../../src/loop/gate.ts';
import { loadGated } from '../../src/loop/gate-write.ts';
import { gatePrivate, privateStatus } from '../../src/loop/gates/private.ts';
import { mayApplyPrivate } from '../../src/loop/gates/private-apply.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';
import { addFile, addMemory } from './propose-helpers.ts';

const BODY = '# Acme\nRenewal is in March.\n';
const NEW_BODY = '# Acme\nRenewal is in April.\n';
const yes = { answer: { supported: true, confidence: 0.9, reason: 'quoted' } };

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
});
afterAll(() => fx?.close());

let serial = 0;
/** A's private file me/acme-N.md at version 1. */
const privateFile = async () => {
  const path = `me/acme-${++serial}.md`;
  await putFile(fx.ctx, fx.asA, { path, body: BODY, baseVersion: 0 });
  const { id } = await fx.one<{ id: string }>(sql`
    select id from nodes where path = ${path} and owner_principal_id = ${fx.a} and deleted_at is null`);
  return { path, nodeId: id };
};
/** A loop proposal from one of A's private memories. */
const propose = async (nodeId: string) => {
  const memoryId = await addMemory(fx, `Acme renews in April (${++serial}).`, {
    folderId: null,
    owner: fx.a,
  });
  return withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
    createLoopImprovement(tx, fx.deps, agent, {
      nodeId,
      baseVersion: 1,
      title: 'Change the renewal month to April',
      why: '1 note says April',
      newBody: NEW_BODY,
      memoryIds: [memoryId],
      privateTo: fx.a,
      edits: [
        {
          op: 'replace',
          find: 'Renewal is in March.',
          with: 'Renewal is in April.',
          memories: [memoryId],
        },
      ],
      detail: { kind: 'edit', editsApplied: 1 },
    }),
  );
};
const row = (id: string) =>
  fx.one<{
    status: string;
    deferred_reason: string | null;
    drop_reason: string | null;
    applied_version: number | null;
  }>(sql`
    select status, deferred_reason, drop_reason, applied_version from improvements where id = ${id}`);

describe('privateStatus', () => {
  it('creates a private proposal deferred, for the gate', async () => {
    expect(privateStatus()).toBe('deferred');
    const file = await privateFile();
    const made = await propose(file.nodeId);
    expect(made.status).toBe('deferred');
    expect(await row(made.improvementId)).toMatchObject({
      status: 'deferred',
      deferred_reason: 'gate',
    });
    // Leave nothing deferred for a later test's gate call to meet.
    fx.provider.script([yes]);
    expect(await gateImprovement(fx.deps, fx.kenso, made.improvementId)).toBe('applied');
  });
});

describe('gatePrivate', () => {
  it("applies a private change to its owner's private file after one verifier call", async () => {
    const file = await privateFile();
    const made = await propose(file.nodeId);
    const calls = fx.provider.calls.length;
    fx.provider.script([yes]);
    expect(await gateImprovement(fx.deps, fx.kenso, made.improvementId)).toBe('applied');
    expect(fx.provider.calls).toHaveLength(calls + 1);
    expect(await row(made.improvementId)).toMatchObject({
      status: 'accepted',
      applied_version: 2,
    });
    const read = await getFile(fx.ctx, fx.asA, { path: file.path });
    expect({ version: read.version, body: read.body }).toEqual({ version: 2, body: NEW_BODY });
  });

  it('drops a private change to a shared file as writers, with no model call', async () => {
    const path = `notes/acme-${++serial}.md`; // notes/: no policy, A reads it
    const nodeId = await addFile(fx, path, BODY);
    const made = await propose(nodeId);
    const calls = fx.provider.calls.length;
    expect(await gateImprovement(fx.deps, fx.kenso, made.improvementId)).toBe('dropped');
    expect(fx.provider.calls).toHaveLength(calls);
    expect(await row(made.improvementId)).toMatchObject({
      status: 'dropped',
      drop_reason: 'writers',
    });
    expect((await getFile(fx.ctx, fx.asA, { path })).version).toBe(1);
  });

  it("drops an old pending private proposal on a shared file, and applies one on the owner's file", async () => {
    const shared = await addFile(fx, `notes/old-${++serial}.md`, BODY);
    const own = await privateFile();
    const onShared = (await propose(shared)).improvementId;
    const onOwn = (await propose(own.nodeId)).improvementId;
    // As they were made before this task: pending.
    await fx.sql`update improvements set status = 'pending', deferred_reason = null where id in (${onShared}, ${onOwn})`;
    expect(await gateImprovement(fx.deps, fx.kenso, onShared)).toBe('dropped');
    expect(await row(onShared)).toMatchObject({ status: 'dropped', drop_reason: 'writers' });
    fx.provider.script([yes]);
    expect(await gateImprovement(fx.deps, fx.kenso, onOwn)).toBe('applied');
  });

  it('leaves alone a row shared or closed after the tick read it open', async () => {
    // Task 98: the gate locks the row, then decides. Two old pending rows on shared files, read
    // open as gateImprovement reads them; then their owner shares one and dismisses the other.
    const onFile = async () =>
      (await propose(await addFile(fx, `notes/race-${++serial}.md`, BODY))).improvementId;
    const [shared, closed] = [await onFile(), await onFile()];
    await fx.sql`update improvements set status = 'pending', deferred_reason = null where id in (${shared}, ${closed})`;
    const read = (id: string) =>
      withLoop(fx.deps.db, fx.kenso, async (tx) => {
        const loaded = await loadGated(tx, fx.deps, id);
        if (!loaded) throw new Error('not open');
        return loaded;
      });
    const [sharedSeen, closedSeen] = [await read(shared), await read(closed)];
    // As share_private_improvement and dismiss_private_improvement write them.
    await fx.sql`update improvements set private_to = null, shared_by = ${fx.a} where id = ${shared}`;
    await fx.sql`update improvements set status = 'dismissed', decided_by = ${fx.a}, decided_at = now() where id = ${closed}`;
    expect(await gatePrivate(fx.deps, fx.kenso, sharedSeen)).toBe('skipped');
    expect(await gatePrivate(fx.deps, fx.kenso, closedSeen)).toBe('skipped');
    expect(await row(shared)).toMatchObject({ status: 'pending', drop_reason: null });
    expect(await row(closed)).toMatchObject({ status: 'dismissed', drop_reason: null });
    await fx.sql`update improvements set status = 'superseded' where id = ${shared}`;
  });
});

describe('mayApplyPrivate', () => {
  it("answers true only for an open private proposal on its owner's own file", async () => {
    const hook = (id: string) =>
      withLoop(fx.deps.db, fx.kenso, (tx) => mayApplyPrivate(tx, fx.deps, id));
    const own = await privateFile();
    const onOwn = (await propose(own.nodeId)).improvementId;
    expect(await hook(onOwn)).toBe(true);
    const onShared = (await propose(await addFile(fx, `notes/hook-${++serial}.md`, BODY)))
      .improvementId;
    expect(await hook(onShared)).toBe(false);
    // B's private file is not A's space.
    const bPath = `me/b-${++serial}.md`;
    await putFile(fx.ctx, fx.asB, { path: bPath, body: BODY, baseVersion: 0 });
    const { id: bFile } = await fx.one<{ id: string }>(sql`
      select id from nodes where path = ${bPath} and owner_principal_id = ${fx.b} and deleted_at is null`);
    await fx.sql`update improvements set node_id = ${bFile} where id = ${onShared}`;
    expect(await hook(onShared)).toBe(false);
    // Shared for review by its owner: a person's ask, never this hook's.
    await fx.sql`update improvements set shared_by = ${fx.a} where id = ${onOwn}`;
    expect(await hook(onOwn)).toBe(false);
    expect(await hook('not-an-id')).toBe(false);
    // Leave nothing open for a later gate call.
    await fx.sql`update improvements set status = 'superseded' where id in (${onOwn}, ${onShared})`;
  });
});
