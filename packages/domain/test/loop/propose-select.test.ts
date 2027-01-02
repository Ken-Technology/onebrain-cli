import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { dueDrafts } from '../../src/loop/propose/draft.ts';
import { dueTargets } from '../../src/loop/propose/select.ts';
import { putLoopSettings } from '../../src/loop/settings.ts';
import { queueDrafts } from '../../src/loop/tick/draft.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';
import { addFile, addMemory, addRestrictedFolder, addTarget } from './propose-helpers.ts';

let fx: LoopFixture;
let agentId = '';
let serial = 0;
beforeAll(async () => {
  fx = await loopFixture();
  agentId = await fx.agentId();
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.admin.execute(sql`delete from memory_targets`);
  await fx.admin.execute(sql`delete from improvements`);
  await fx.admin.execute(sql`delete from loop_batches`);
  fx.sent.length = 0;
});

const due = async () => {
  const state = await fx.state();
  return withLoop(fx.deps.db, fx.kenso, (tx) => dueTargets(tx, fx.deps, state));
};
const nodes = async () => (await due()).map((job) => job.nodeId);
type RowOpts = Parameters<typeof addTarget>[3];
/** `count` new shared memories in clients/acme, each with a row on the node. */
const seed = async (count: number, nodeId: string, opts: RowOpts = {}) => {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = await addMemory(fx, `fact ${++serial}`);
    await addTarget(fx, id, nodeId, opts);
    ids.push(id);
  }
  return ids;
};
/** A pending improvement on the node, as the loop's (or `by` another principal), never decrypted here. */
const pendingOn = (nodeId: string, opts: { by?: string; privateTo?: string } = {}) =>
  fx.admin.execute(sql`
    insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, proposed_by, private_to)
    values (${fx.kenso}, ${nodeId}, 1, '\\x00'::bytea, '\\x00'::bytea, '\\x00'::bytea, ${opts.by ?? agentId}, ${opts.privateTo ?? null})`);
const inBatch = (nodeId: string, state = 'submitted') =>
  fx.admin.execute(sql`
    insert into loop_batches (workspace_id, provider_batch_id, endpoint, kind, state, items)
    values (${fx.kenso}, ${`batch-${++serial}`}, 'fake', 'draft', ${state},
            ${JSON.stringify([{ customId: `draft-${nodeId}`, kind: 'draft', draft: { workspaceId: fx.kenso, kind: 'edit', nodeId, privateTo: null, memoryIds: [] } }])}::jsonb)`);
const sorted = (ids: string[]) => [...ids].sort();
/** The loop-propose jobs sent so far. The fixture's queue also records the chunk jobs putFile sends. */
const proposals = () => fx.sent.filter((job) => job.name === 'loop-propose');

describe('dueTargets', () => {
  it('drafts a target with three waiting memories, not one with two', async () => {
    const three = await addFile(fx, 'sel1/three.md', 'Three.');
    const two = await addFile(fx, 'sel1/two.md', 'Two.');
    const ids = await seed(3, three);
    await seed(2, two);
    const jobs = await due();
    expect(jobs).toEqual([
      {
        workspaceId: fx.kenso,
        kind: 'edit',
        nodeId: three,
        privateTo: null,
        memoryIds: expect.any(Array),
      },
    ]);
    expect(sorted(jobs[0]?.memoryIds ?? [])).toEqual(sorted(ids));
  });

  it("drafts one memory that has waited seven days, by the row's created_at and by the clock", async () => {
    const old = await addFile(fx, 'sel2/old.md', 'Old.');
    const young = await addFile(fx, 'sel2/young.md', 'Young.');
    await seed(1, old, { daysAgo: 8 });
    await seed(1, young, { daysAgo: 6 });
    expect(await nodes()).toEqual([old]);
    const real = fx.clock.now;
    fx.clock.now = new Date(real.getTime() + 2 * 86_400_000); // two days later the second one has waited eight
    try {
      expect(sorted(await nodes())).toEqual(sorted([old, young]));
    } finally {
      fx.clock.now = real;
    }
  });

  it('measures the seven days from created_at: a row set back to waiting is due at once, a fresh one is not', async () => {
    const reset = await addFile(fx, 'sel2b/reset.md', 'Reset.');
    const fresh = await addFile(fx, 'sel2c/fresh.md', 'Fresh.');
    const [old] = await seed(1, reset, { daysAgo: 8 });
    await seed(1, fresh);
    // What task 19 does when a proposal is dismissed: the row waits again, and only updated_at moves.
    await fx.admin.execute(sql`
      update memory_targets set state = 'waiting', improvement_id = null, considered_version = null, updated_at = now()
      where node_id = ${reset}`);
    await fx.admin.execute(
      sql`update memory_targets set updated_at = now() - interval '30 days' where node_id = ${fresh}`,
    );
    const jobs = await due();
    expect(jobs.map((job) => job.nodeId)).toEqual([reset]);
    expect(jobs[0]?.memoryIds).toEqual([old]);
  });

  it('leaves out a target with a pending loop proposal or in a submitted batch', async () => {
    // One target per top-level folder, so the limit (2 in this fixture) stays out of this test.
    const a = await addFile(fx, 'sel3a/a.md', 'A.');
    const b = await addFile(fx, 'sel3b/b.md', 'B.');
    const c = await addFile(fx, 'sel3c/c.md', 'C.');
    const d = await addFile(fx, 'sel3d/d.md', 'D.');
    const e = await addFile(fx, 'sel3e/e.md', 'E.');
    const f = await addFile(fx, 'sel3f/f.md', 'F.');
    for (const node of [a, b, c, d, e, f]) await seed(3, node);
    await pendingOn(a); // the loop's own pending proposal: task 19's
    await inBatch(b); // a draft in flight
    await pendingOn(c, { by: fx.a }); // somebody else's proposal does not block the loop
    await inBatch(d, 'finished'); // a closed batch does not either
    await pendingOn(e, { privateTo: fx.a }); // nor does a private proposal of the loop
    await pendingOn(f);
    await fx.admin.execute(sql`update improvements set status = 'superseded' where node_id = ${f}`); // nor a replaced one
    expect(sorted(await nodes())).toEqual(sorted([c, d, e, f]));
  });

  it('never offers a memory that may not feed the target', async () => {
    const node = await addFile(fx, 'sel4/open.md', 'Open.');
    const secret = await addRestrictedFolder(fx, 'sel4-secret');
    const good = await seed(3, node);
    const offer = async (text: string, opts: Parameters<typeof addMemory>[2] = {}) => {
      const id = await addMemory(fx, text, opts);
      await addTarget(fx, id, node);
      return id;
    };
    await offer('private to a', { folderId: null, owner: fx.a }); // a private memory feeds nothing shared
    await offer('in a folder fewer people read', { folderId: secret }); // readers_of(target) is not a subset
    const retired = await offer('retired');
    const rejected = await offer('rejected');
    const early = await offer('from before the loop was on');
    await fx.admin.execute(sql`update memories set valid_to = now() where id = ${retired}`);
    await fx.admin.execute(sql`update memories set status = 'rejected' where id = ${rejected}`);
    await fx.admin.execute(sql`
      update memories set created_at = (select enabled_at - interval '1 day' from loop_settings where workspace_id = ${fx.kenso})
      where id = ${early}`);
    const jobs = await due();
    expect(jobs).toHaveLength(1);
    expect(sorted(jobs[0]?.memoryIds ?? [])).toEqual(sorted(good));
  });

  it('three memories that may not feed the target make nothing due', async () => {
    const node = await addFile(fx, 'sel5/open.md', 'Open.');
    const secret = await addRestrictedFolder(fx, 'sel5-secret');
    for (let i = 0; i < 3; i++)
      await addTarget(fx, await addMemory(fx, `secret ${i}`, { folderId: secret }), node);
    for (let i = 0; i < 3; i++)
      await addTarget(
        fx,
        await addMemory(fx, `private ${i}`, { folderId: null, owner: fx.a }),
        node,
      );
    expect(await due()).toEqual([]);
  });

  it('holds considered memories back until redraftAfter new ones arrive', async () => {
    const node = await addFile(fx, 'sel6/held.md', 'Held.');
    const held = await seed(3, node, { state: 'considered', consideredVersion: 1 });
    expect(await due()).toEqual([]); // looked at, at this version of the file
    const two = await seed(2, node);
    expect(await due()).toEqual([]); // two new ones are not enough
    const third = await seed(1, node);
    const jobs = await due();
    expect(sorted(jobs[0]?.memoryIds ?? [])).toEqual(sorted([...held, ...two, ...third])); // the new and the held together
  });

  it('a new file version alone makes nothing due; considered memories join the next due draft, cited ones never', async () => {
    const path = 'sel7/moved.md';
    const node = await addFile(fx, path, 'One.');
    const held = await seed(3, node, { state: 'considered', consideredVersion: 1 });
    await seed(3, node, { state: 'cited' });
    expect(await due()).toEqual([]);
    await putFile(fx.ctx, fx.asA, { path, body: 'Two.', baseVersion: 1 });
    expect(await due()).toEqual([]); // only waiting rows make a target due
    const [waited] = await seed(1, node, { daysAgo: 8 });
    const jobs = await due();
    // Looked at before the file changed: sent again with the draft the waiting row makes due.
    expect(sorted(jobs[0]?.memoryIds ?? [])).toEqual(sorted([...held, waited as string]));
  });

  it('takes the strongest evidence first: most memories, then the higher score sum', async () => {
    const weak = await addFile(fx, 'sel8a/weak.md', 'W.');
    const strong = await addFile(fx, 'sel8b/strong.md', 'S.');
    const most = await addFile(fx, 'sel8c/most.md', 'M.');
    await seed(3, weak, { score: 0.6 });
    await seed(3, strong, { score: 0.9 });
    await seed(4, most, { score: 0.6 });
    expect(await nodes()).toEqual([most, strong, weak]);
  });

  it("holds no draft back for its folder: only the node's own open proposal or draft in flight keeps it out (S-tier D1)", async () => {
    // More open loop proposals under lim than the old cap of 10 let through.
    for (let i = 0; i < 11; i++) await pendingOn(await addFile(fx, `lim/open-${i}.md`, `${i}.`));
    const first = await addFile(fx, 'lim/a/first.md', '1.');
    const second = await addFile(fx, 'lim/b/second.md', '2.');
    const third = await addFile(fx, 'lim/third.md', '3.');
    const flying = await addFile(fx, 'lim/flying.md', 'F.');
    const open = await addFile(fx, 'lim/open.md', 'O.');
    await seed(5, first);
    await seed(4, second);
    await seed(3, third);
    await seed(3, flying);
    await seed(3, open);
    await inBatch(flying);
    await pendingOn(open);
    expect(await nodes()).toEqual([first, second, third]);
    expect(await queueDrafts(fx.deps, await fx.state())).toBe(3);
    expect(proposals().map((job) => job.data.nodeId)).toEqual([first, second, third]);
  });

  it('caps a job at 60 memories, the highest scores first', async () => {
    const node = await addFile(fx, 'sel9/many.md', 'Many.');
    const lowest = (await seed(1, node, { score: 0.1 }))[0];
    await seed(60, node, { score: 0.9 });
    const jobs = await due();
    expect(jobs[0]?.memoryIds).toHaveLength(60);
    expect(jobs[0]?.memoryIds).not.toContain(lowest);
  });

  it('lets considered memories ride only with redraftAfter waiting rows made after they were last looked at', async () => {
    const node = await addFile(fx, 'sel10/leftover.md', 'Leftover.');
    // Rows that waited while a draft ran, or that the limit of 60 left out: older than the dismiss.
    const leftOver = await seed(3, node, { daysAgo: 1 });
    const dismissed = await seed(3, node, { state: 'considered', consideredVersion: 1 });
    // Three waiting rows make the target due, and the memories a reviewer just dismissed stay out.
    expect(sorted((await due())[0]?.memoryIds ?? [])).toEqual(sorted(leftOver));
    const two = await seed(2, node);
    expect(sorted((await due())[0]?.memoryIds ?? [])).toEqual(sorted([...leftOver, ...two]));
    const third = await seed(1, node);
    expect(sorted((await due())[0]?.memoryIds ?? [])).toEqual(
      sorted([...leftOver, ...two, ...third, ...dismissed]),
    );
  });

  it('after the loop is switched off and on again, rows that waited from before are due', async () => {
    const node = await addFile(fx, 'sel11/before.md', 'Before.');
    const ids = await seed(3, node);
    expect(await nodes()).toEqual([node]);
    await putLoopSettings(fx.ctx, fx.asAdmin, { enabled: false });
    await putLoopSettings(fx.ctx, fx.asAdmin, { enabled: true });
    const [settings] = await fx.admin.execute<{ moved: boolean }>(sql`
      select enabled_at > first_enabled_at as moved from loop_settings where workspace_id = ${fx.kenso}`);
    expect(settings?.moved).toBe(true);
    const jobs = await due();
    expect(jobs.map((job) => job.nodeId)).toEqual([node]);
    expect(sorted(jobs[0]?.memoryIds ?? [])).toEqual(sorted(ids));
  });
});

describe('queueDrafts and dueDrafts', () => {
  it('in direct mode sends one loop-propose job per due target, under its singleton key', async () => {
    const node = await addFile(fx, 'q1/file.md', 'F.');
    const ids = await seed(3, node);
    expect(await queueDrafts(fx.deps, await fx.state())).toBe(1);
    expect(proposals()).toHaveLength(1);
    expect(proposals()[0]).toMatchObject({
      name: 'loop-propose',
      options: { singletonKey: `edit:${node}:-` },
    });
    expect(proposals()[0]?.data).toMatchObject({
      workspaceId: fx.kenso,
      kind: 'edit',
      nodeId: node,
      privateTo: null,
    });
    expect(sorted(proposals()[0]?.data.memoryIds as unknown as string[])).toEqual(sorted(ids));
  });

  it('in batch mode sends nothing: the batch job gets the same targets from dueDrafts', async () => {
    const node = await addFile(fx, 'q2/file.md', 'F.');
    await seed(3, node);
    const state = { ...(await fx.state()), mode: 'batch' as const };
    expect(await queueDrafts(fx.deps, state)).toBe(0);
    expect(proposals()).toEqual([]);
    const items = await dueDrafts(fx.deps, state);
    expect(items).toEqual([
      {
        customId: `draft-${node}`,
        kind: 'draft',
        draft: expect.objectContaining({ kind: 'edit', nodeId: node, privateTo: null }),
      },
    ]);
    expect(items[0]?.customId).toMatch(/^[a-zA-Z0-9_-]{1,64}$/); // what a batch endpoint takes as a custom id
  });

  it('a batch workspace on an endpoint without a batch route gets direct jobs at low priority', async () => {
    const node = await addFile(fx, 'q3/file.md', 'F.');
    await seed(3, node);
    const env = {
      ...fx.deps.env,
      MODEL_ENDPOINTS: fx.deps.env.MODEL_ENDPOINTS.map((entry) => ({
        ...entry,
        batch: 'none' as const,
      })),
    };
    const state = { ...(await fx.state()), mode: 'batch' as const };
    expect(await queueDrafts({ ...fx.deps, env }, state)).toBe(1);
    expect(proposals()[0]).toMatchObject({
      name: 'loop-propose',
      options: { singletonKey: `edit:${node}:-`, priority: -10 },
    });
  });
});
