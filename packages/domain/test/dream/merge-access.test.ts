// DEV-32614: the dream merge never joins two memories that different people may see. Alice is in the
// rule about pay, Carol in the one about Acme (access-rules/audience.ts).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDigest } from '../../src/digest/digest.ts';
import { runDream } from '../../src/dream/run.ts';
import { mergeDuplicates } from '../../src/dream/steps/merge.ts';
import type { LoopDeps } from '../../src/types.ts';
import { twoAudiences } from '../access-rules/audience.ts';
import { addRule } from '../access-rules/helpers.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { memoryAt } from '../loop/vectors.ts';

let fx: LoopFixture;
let who: Awaited<ReturnType<typeof twoAudiences>>;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  who = await twoAudiences(fx);
});
afterAll(() => fx?.close());
beforeEach(async () => {
  fx.provider.calls.length = 0;
  fx.provider.script([]);
  await who.passDone();
});

const memory = async (text: string, vector: number[], rules: string[] | 'unsure') => {
  const id = await memoryAt(fx, { folderNodeId: fx.folderId }, text, vector);
  await who.cameFrom(id, who.alice);
  await who.decide(id, text, rules);
  return id;
};
/** One that waits for its check: as the loop saves it while a rule is active, with Alice's key. */
const waiting = async (text: string, vector: number[]) => {
  const id = await memory(text, vector, 'unsure');
  await fx.sql`update memory_access set state = 'pending', attempts = 0 where memory_id = ${id}`;
  return id;
};
const same = (memoryId: string) => ({ answer: { decision: 'same', memoryId } });
const supported = { answer: { supported: true, confidence: 0.9, reason: 'quoted' } };

describe('mergeDuplicates and the access rules', () => {
  it('keeps the memory everyone sees beside a newer one only Alice sees, and asks no model', async () => {
    const open = await memory('Dana gets a raise in March.', axisVector(100), []);
    const hidden = await memory('Dana has a raise coming in March.', axisVector(100, 0.2), [
      who.pay,
    ]);
    const other = await memory('In March Dana gets a raise.', axisVector(100, 0.1), [who.acme]);
    fx.provider.script([same(open), supported, same(open), supported]);

    expect(await mergeDuplicates(fx.deps, await who.dreamRun())).toBe(0);

    expect(fx.provider.calls).toHaveLength(0);
    for (const id of [open, hidden, other])
      expect(await who.stored(id)).toMatchObject({ live: true });
    expect((await who.read(who.carol, open))?.status).toBe('unreviewed');
    expect(await who.read(who.carol, hidden)).toBeNull();
  });

  it('merges two that the same people see, however near a memory of others is', async () => {
    const deps: LoopDeps = {
      ...fx.deps,
      env: { ...fx.deps.env, LOOP_THRESHOLDS: { mergeNeighbours: 1 } },
    };
    const older = await memory('Omar is paid monthly.', axisVector(110), [who.pay, who.acme]);
    // Nearer to the newest than the older one, and the step looks at one neighbour.
    const open = await memory('Omar gets paid monthly.', axisVector(110, 0.2), []);
    const newer = await memory('Omar gets his pay monthly.', axisVector(110, 0.25), [
      who.acme,
      who.pay,
    ]);
    fx.provider.script([same(older), supported]);

    // Merged, and not counted: the digest shows the count to everyone who reads the folder.
    expect(await mergeDuplicates(deps, await who.dreamRun())).toBe(0);

    const asked = fx.provider.calls.map((call) => String(call.messages[0]?.content)).join();
    expect(asked).not.toContain('Omar gets paid monthly.');
    expect(await who.stored(older)).toMatchObject({ status: 'retired' });
    expect(await who.stored(newer)).toMatchObject({ live: true, supersedes_id: older });
    expect(await who.stored(open)).toMatchObject({ live: true });
  });

  it('merges nothing when a rule covered one of the two while the model answered', async () => {
    const first = 'Lena works from Porto.';
    const open = await memory(first, axisVector(120), []);
    const later = await memory('Lena is working from Porto.', axisVector(120, 0.2), []);
    const complete = fx.provider.complete.bind(fx.provider);
    const spy = vi.spyOn(fx.provider, 'complete').mockImplementationOnce(async (...args) => {
      await who.decide(open, first, [who.pay]);
      return complete(...args);
    });
    fx.provider.script([same(open), supported]);
    try {
      expect(await mergeDuplicates(fx.deps, await who.dreamRun())).toBe(0);
    } finally {
      spy.mockRestore();
    }
    for (const id of [open, later]) expect(await who.stored(id)).toMatchObject({ live: true });
  });

  it("never joins an unsure memory with one of the same person's that waits for its check", async () => {
    // Moved here after the place was read, so the step meets it only as a neighbour.
    const waits = await waiting('Mia gets a raise in May.', axisVector(130));
    await who.passDone();
    const unsure = await memory('In May Mia gets a raise.', axisVector(130, 0.2), 'unsure');
    fx.provider.script([same(waits), supported]);
    expect(await mergeDuplicates(fx.deps, await who.dreamRun())).toBe(0);
    expect(fx.provider.calls).toHaveLength(0);
    for (const id of [waits, unsure]) expect(await who.stored(id)).toMatchObject({ live: true });
  });

  it('merges nothing when one of two unsure ones waits for its check again by the time it locks them', async () => {
    const first = 'Kai has his review in June.';
    const older = await waiting(first, axisVector(140));
    await who.passDone();
    const newer = await memory('In June Kai has his review.', axisVector(140, 0.2), 'unsure');
    await who.decide(older, first, 'unsure');
    const complete = fx.provider.complete.bind(fx.provider);
    const spy = vi.spyOn(fx.provider, 'complete').mockImplementationOnce(async (...args) => {
      // As a move out of the folder and back leaves it.
      await fx.sql`update memory_access set state = 'pending', attempts = 0 where memory_id = ${older}`;
      return complete(...args);
    });
    fx.provider.script([same(older), supported]);
    try {
      expect(await mergeDuplicates(fx.deps, await who.dreamRun())).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(fx.provider.calls).toHaveLength(1);
    for (const id of [older, newer]) expect(await who.stored(id)).toMatchObject({ live: true });
  });

  it('reads a memory that waits for its check, and what was saved after it, once it is decided', async () => {
    const open = await memory('Bo is on leave in July.', axisVector(150), []);
    const text = 'Bo has his leave in July.';
    const waits = await waiting(text, axisVector(150, 0.2));
    const later = await memory('In July Bo is on leave.', axisVector(150, 0.1), []);
    expect(await mergeDuplicates(fx.deps, await who.dreamRun())).toBe(0);
    expect(fx.provider.calls).toHaveLength(0);

    await who.decide(waits, text, []);
    fx.provider.script([same(open), supported, same(waits), supported]);
    expect(await mergeDuplicates(fx.deps, await who.dreamRun())).toBe(2);
    expect(await who.stored(open)).toMatchObject({ status: 'retired' });
    expect(await who.stored(waits)).toMatchObject({ status: 'retired' });
    expect(await who.stored(later)).toMatchObject({ live: true });
  });

  it("counts in Carol's digest only the merges of memories everyone sees", async () => {
    const pass = async () => {
      const [row] = await fx.sql`
        insert into dream_runs (workspace_id, folder_node_id)
        values (${fx.kenso}, ${fx.folderId}) returning id`;
      const runId = String(row?.id);
      await runDream(fx.deps, { workspaceId: fx.kenso, runId }, [
        ['mergeDuplicates', mergeDuplicates],
      ]);
      return (await fx.sql`select state, merged from dream_runs where id = ${runId}`)[0];
    };
    const merges = async () => (await getDigest(fx.ctx, who.carol, {})).merges;
    const hidden = await memory('Ines earns a bonus in May.', axisVector(160), [who.pay]);
    await memory('In May Ines earns a bonus.', axisVector(160, 0.2), [who.pay]);
    fx.provider.script([same(hidden), supported]);
    expect(await pass()).toEqual({ state: 'done', merged: 0 });
    expect(await who.stored(hidden)).toMatchObject({ status: 'retired' });
    expect(await merges()).toEqual({ count: 0 });

    const open = await memory('Ines works from Rome.', axisVector(170), []);
    await memory('Ines is working from Rome.', axisVector(170, 0.2), []);
    fx.provider.script([same(open), supported]);
    expect(await pass()).toEqual({ state: 'done', merged: 1 });
    expect(await merges()).toEqual({ count: 1 });
  });

  // Last: the new rule sends every unsure memory above back to its check too.
  it('never joins an unsure memory with one that a new rule sends back to its check', async () => {
    const again = await memory('Noa gets a raise in August.', axisVector(180), 'unsure');
    const ctx = { db: fx.admin, keys: fx.keys };
    await addRule(ctx, { workspaceId: fx.kenso, sentence: 'Raises', principalIds: [fx.a] });
    await who.passDone();
    const unsure = await memory('In August Noa gets a raise.', axisVector(180, 0.2), 'unsure');
    fx.provider.script([same(again), supported]);
    expect(await mergeDuplicates(fx.deps, await who.dreamRun())).toBe(0);
    expect(fx.provider.calls).toHaveLength(0);
    for (const id of [again, unsure]) expect(await who.stored(id)).toMatchObject({ live: true });
  });
});
