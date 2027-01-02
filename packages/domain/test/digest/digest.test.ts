// GET digest, the slice's part (S-tier D24): what the loop applied, with its undo, and what it
// dropped, by reason. Only what the caller may read.
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getDigest } from '../../src/digest/digest.ts';
import { putFile } from '../../src/files/put.ts';
import { gateImprovement } from '../../src/loop/gate.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { applyGated } from '../../src/loop/propose/direct.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { addFile, addMemory } from '../loop/propose-helpers.ts';

const BODY = '# Pricing\nThe plan costs 30 dollars a month.';
const NEW_BODY = '# Pricing\nThe plan costs 25 dollars a month.';

let fx: LoopFixture;
let applied = { id: '', path: '' };
let dropped = { id: '', path: '' };

/** A file in a restricted folder only a@test was granted, a loop change to it, and the gate's verdict. */
const change = async (name: string, supported: boolean) => {
  const path = `ledger/${name}.md`;
  const nodeId = await addFile(fx, path, BODY);
  const memoryId = await addMemory(fx, `The plan costs 25 dollars a month, says ${name}.`, {
    folderId: (await fx.one<{ id: string }>(sql`select id from nodes where path = 'ledger'`)).id,
  });
  const made = await withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
    createLoopImprovement(tx, fx.deps, agent, {
      nodeId,
      baseVersion: 1,
      title: `Change the price in ${name}`,
      why: '1 memory says 25 dollars',
      newBody: NEW_BODY,
      memoryIds: [memoryId],
      privateTo: null,
    }),
  );
  fx.provider.script([{ answer: { supported, confidence: 0.9, reason: 'checked' } }]);
  await gateImprovement(fx.deps, fx.kenso, made.improvementId, { offered: [memoryId] });
  return { id: made.improvementId, path };
};

beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  // ledger/: restricted, no policy (direct). a@test may edit it; b@test may not read it.
  const [folder] = await fx.admin.execute<{ id: string }>(sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
    values (${fx.kenso}, null, 'folder', 'ledger', 'ledger', '{}'::uuid[], ${fx.adminId}, 'workspace', 'restricted', 'inherit')
    returning id`);
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    values (${fx.kenso}, ${folder?.id}, 'principal', ${fx.a}, 'edit')`);
  applied = await change('applied', true);
  dropped = await change('dropped', false);
});
afterAll(() => fx?.close());

describe('getDigest', () => {
  it('lists what the loop applied this week with its undo, and counts what it dropped by reason', async () => {
    const digest = await getDigest(fx.ctx, fx.asA, {});
    expect(digest.week).toMatch(/^\d{4}-W\d{2}$/);
    expect(new Date(digest.to).getTime() - new Date(digest.from).getTime()).toBe(7 * 86_400_000);
    expect(new Date(digest.from).getUTCDay()).toBe(1); // a Monday
    expect(digest.applied).toEqual([
      {
        improvementId: applied.id,
        path: applied.path,
        title: 'Change the price in applied',
        at: expect.any(String),
        version: 2,
        undo: { path: applied.path, version: 1 },
        revertedAt: null,
        revertReason: null,
      },
    ]);
    expect(digest.dropped).toEqual({
      total: 1,
      byReason: { unsupported: 1 },
      items: [
        {
          improvementId: dropped.id,
          path: dropped.path,
          reason: 'unsupported',
          at: expect.any(String),
          proposedByKind: 'loop',
        },
      ],
    });
  });

  it("lists every change a gate dropped, an agent's and a person's too, each with who made it, and counts what waits by reason (task 132)", async () => {
    const before = await getDigest(fx.ctx, fx.asA, {});
    const nodeId = (
      await fx.one<{ id: string }>(sql`select id from nodes where path = ${dropped.path}`)
    ).id;
    const agent = (
      await fx.one<{ id: string }>(sql`
        insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
        values ('agent', 'a-claude', ${fx.kenso}, 'user', ${fx.a}) returning id`)
    ).id;
    const made: string[] = [];
    const row = async (by: string, status: string, reason: string | null) => {
      const { id } = await fx.one<{ id: string }>(sql`
          insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc,
                                    status, proposed_by, drop_reason, deferred_reason, decided_at)
          values (${fx.kenso}, ${nodeId}, 1, '\\x00', '\\x00', '\\x00', ${status}, ${by},
                  ${status === 'dropped' ? reason : null}, ${status === 'deferred' ? reason : null},
                  ${status === 'dropped' ? sql`now()` : sql`null`})
          returning id`);
      made.push(id);
      return id;
    };
    const byAgent = await row(agent, 'dropped', 'skill_check');
    const byPerson = await row(fx.a, 'dropped', 'unsupported');
    await row(fx.a, 'deferred', 'skill');
    await row(agent, 'deferred', 'uncalibrated');
    await row(agent, 'deferred', 'uncalibrated');
    await row(agent, 'deferred', null); // not checked yet: counted as gate

    const digest = await getDigest(fx.ctx, fx.asA, {});
    expect(digest.applied).toEqual(before.applied); // applied stays the loop's own
    expect(digest.dropped.total).toBe(before.dropped.total + 2);
    expect(digest.dropped.byReason).toMatchObject({ skill_check: 1, unsupported: 2 });
    const kinds = Object.fromEntries(
      digest.dropped.items.map((item) => [item.improvementId, item.proposedByKind]),
    );
    expect(kinds).toMatchObject({ [dropped.id]: 'loop', [byAgent]: 'agent', [byPerson]: 'user' });
    expect(digest.deferred).toEqual({ total: 4, byReason: { skill: 1, uncalibrated: 2, gate: 1 } });
    // Deferred is what waits now: an empty week shows it too. A member who cannot read the file sees none.
    expect((await getDigest(fx.ctx, fx.asA, { week: '2020-W01' })).deferred?.total).toBe(4);
    expect((await getDigest(fx.ctx, fx.asB, {})).deferred).toEqual({ total: 0, byReason: {} });
    await fx.admin.execute(
      sql`delete from improvements where id = any(${`{${made.join(',')}}`}::uuid[])`,
    );
  });

  it('shows a member nothing of a folder they cannot read', async () => {
    const digest = await getDigest(fx.ctx, fx.asB, {});
    expect(digest.applied).toEqual([]);
    expect(digest.dropped).toEqual({ total: 0, byReason: {}, items: [] });
  });

  it('takes a week, answers an empty one, and refuses one that is not an ISO week', async () => {
    const empty = await getDigest(fx.ctx, fx.asA, { week: '2020-W01' });
    expect(empty).toMatchObject({
      week: '2020-W01',
      from: '2019-12-30T00:00:00.000Z',
      to: '2020-01-06T00:00:00.000Z',
    });
    expect(empty.applied).toEqual([]);
    for (const week of ['2026-47', '2026-W00', '2026-W54', '2021-W53', 'last week']) {
      await expect(getDigest(fx.ctx, fx.asA, { week })).rejects.toMatchObject({
        code: 'invalid_request',
      });
    }
    expect((await getDigest(fx.ctx, fx.asA, { week: '2020-W53' })).from).toBe(
      '2020-12-28T00:00:00.000Z',
    );
  });

  it("offers the undo only while the file is still at the applied version: it never wipes a person's later edit", async () => {
    const later = await change('later', true);
    const undoOf = async () =>
      (await getDigest(fx.ctx, fx.asA, {})).applied.find((item) => item.improvementId === later.id)
        ?.undo;
    expect(await undoOf()).toEqual({ path: later.path, version: 1 });
    await putFile(fx.ctx, fx.asA, {
      path: later.path,
      body: `${NEW_BODY}\nA person added this line.`,
      baseVersion: 2,
    });
    expect(await undoOf()).toBeNull();
    // The applied change is still listed, with the version it wrote.
    const listed = (await getDigest(fx.ctx, fx.asA, {})).applied.find(
      (item) => item.improvementId === later.id,
    );
    expect(listed).toMatchObject({ version: 2, undo: null });
  });

  it('offers a delete as the undo of a file the loop created, only while it is still at version 1 (F18)', async () => {
    // A file the loop created in ledger/, as applyNewFile makes one: a node at version 0 owned by
    // one-brain, and the loop's change that wrote version 1.
    const path = 'ledger/created.md';
    const { id: ledger } = await fx.one<{ id: string }>(
      sql`select id from nodes where path = 'ledger'`,
    );
    const { id: nodeId } = await fx.one<{ id: string }>(sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version)
      select workspace_id, id, 'file', 'created.md', ${path}, ancestors || id, ${await fx.agentId()}, 'workspace', 0
        from nodes where id = ${ledger}
      returning id`);
    const memoryId = await addMemory(fx, 'The plan costs 25 dollars a month, says created.', {
      folderId: ledger,
    });
    const changeId = await withLoop(fx.deps.db, fx.kenso, async (tx, agentId) => {
      const made = await createLoopImprovement(tx, fx.deps, agentId, {
        nodeId,
        baseVersion: 0,
        title: 'Create created.md',
        why: '1 memory says 25 dollars',
        newBody: NEW_BODY,
        memoryIds: [memoryId],
        privateTo: null,
        edits: [{ op: 'insert', afterHeading: '', text: NEW_BODY, memories: [memoryId] }],
        detail: { kind: 'new-file' },
      });
      const result = await applyGated(tx, fx.deps, agentId, made.improvementId);
      if (!result.applied) throw new Error(`not applied: ${result.reason}`);
      return made.improvementId;
    });
    const undoOf = async () =>
      (await getDigest(fx.ctx, fx.asA, {})).applied.find((item) => item.improvementId === changeId)
        ?.undo;

    expect(await undoOf()).toEqual({ path, delete: true });
    // Written since: a delete would take the later edit with it.
    await putFile(fx.ctx, fx.asA, {
      path,
      body: `${NEW_BODY}\nA person added this line.`,
      baseVersion: 1,
    });
    expect(await undoOf()).toBeNull();
  });

  it("lists a person's own private changes with their undo, and never another person's (D24)", async () => {
    const path = 'me/pricing.md';
    const nodeId = await addFile(fx, path, BODY);
    const memoryId = await addMemory(fx, 'I pay 25 dollars a month now.', {
      folderId: null,
      owner: fx.a,
    });
    const made = await withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
      createLoopImprovement(tx, fx.deps, agent, {
        nodeId,
        baseVersion: 1,
        title: 'Change my price',
        why: '1 memory says 25 dollars',
        newBody: NEW_BODY,
        memoryIds: [memoryId],
        privateTo: fx.a,
      }),
    );
    fx.provider.script([{ answer: { supported: true, confidence: 0.9, reason: 'checked' } }]);
    expect(
      await gateImprovement(fx.deps, fx.kenso, made.improvementId, { offered: [memoryId] }),
    ).toBe('applied');

    const mine = await getDigest(fx.ctx, fx.asA, {});
    expect(mine.private?.items).toEqual([
      {
        improvementId: made.improvementId,
        path,
        title: 'Change my price',
        at: expect.any(String),
        version: 2,
        undo: { path, version: 1 },
        revertedAt: null,
        revertReason: null,
      },
    ]);
    expect(mine.private?.applied).toBe(1);
    // Never in the shared list, and never in another person's digest.
    expect(mine.applied.map((item) => item.improvementId)).not.toContain(made.improvementId);
    const theirs = await getDigest(fx.ctx, fx.asB, {});
    expect(theirs.private).toEqual({
      applied: 0,
      dropped: 0,
      byReason: {},
      archived: 0,
      merges: 0,
      items: [],
    });
  });

  it('records digest.read with the week only', async () => {
    const count = async () =>
      (
        await fx.one<{ n: number }>(
          sql`select count(*)::int as n from audit_events where action = 'digest.read'`,
        )
      ).n;
    const before = await count();
    const digest = await getDigest(fx.ctx, fx.asA, {});
    const [last] = await fx.admin.execute<{ detail: unknown }>(
      sql`select detail from audit_events where action = 'digest.read' order by seq desc limit 1`,
    );
    expect(last?.detail).toEqual({ week: digest.week });
    expect(await count()).toBe(before + 1);
  });

  // The digest mail read it (246-stier-digest-email.sql). The mail is gone; the function stays.
  it('lets only the worker role call digest_recipients', async () => {
    const call = sql`select * from digest_recipients()`;
    // No permission (42501), not merely an error: a dropped function would fail the call as well.
    const refused = { cause: { code: '42501' } };
    await expect(fx.ctx.db.execute(call)).rejects.toMatchObject(refused);
    await expect(fx.deps.db.execute(call)).rejects.toMatchObject(refused);
  });
});
