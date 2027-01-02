// DEV-32614: a memory retires another only when everyone who saw the other one sees it. Alice is in
// the rule about pay, Carol in the one about Acme (access-rules/audience.ts).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { settleContradictions } from '../../src/dream/steps/contradictions.ts';
import type { LoopDeps } from '../../src/types.ts';
import { twoAudiences } from '../access-rules/audience.ts';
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
  await fx.sql`update memories set source_tier = 3 where id = ${id}`;
  await who.cameFrom(id, who.alice);
  await who.decide(id, text, rules);
  return id;
};
/** The step reads the older memory of a pair first, so it is the newer one the model names. */
const corrects = (memoryId: string) => ({ answer: { decision: 'corrects', memoryId } });
const different = { answer: { decision: 'different', memoryId: null } };
const supported = { answer: { supported: true, confidence: 0.9, reason: 'quoted' } };
const links = (a: string, b: string) => fx.sql`
  select type from memory_links
   where memory_id = least(${a}::uuid, ${b}::uuid) and other_id = greatest(${a}::uuid, ${b}::uuid)`;

describe('settleContradictions and the access rules', () => {
  it('keeps the memory everyone sees beside a newer one only Alice sees, linked as contradicting', async () => {
    const open = await memory('Dana earns 50k.', axisVector(200), []);
    const hidden = await memory('Dana earns 60k.', axisVector(200, 0.2), [who.pay]);
    const carolBefore = await who.read(who.carol, open);
    fx.provider.script([corrects(hidden), supported]);

    // Nothing was settled, so the count a pass shows says nothing about the hidden one.
    expect(await settleContradictions(fx.deps, await who.dreamRun())).toBe(0);

    for (const id of [open, hidden]) expect(await who.stored(id)).toMatchObject({ live: true });
    expect(await links(open, hidden)).toEqual([{ type: 'contradicts' }]);
    // Alice sees the two disagree. Carol's memory looks as it did, link and confidence too.
    const alices = await who.read(who.alice, open);
    expect(alices?.why?.links).toMatchObject([{ id: hidden, type: 'contradicts' }]);
    const carols = await who.read(who.carol, open);
    expect(carols?.why?.links).toEqual([]);
    expect(carols?.why?.confidence).toBe(carolBefore?.why?.confidence);
  });

  it('keeps both when each is hidden from somebody who sees the other', async () => {
    const alices = await memory('Acme pays Omar 70k.', axisVector(210), [who.pay]);
    const carols = await memory('Acme pays Omar 80k.', axisVector(210, 0.2), [who.acme]);
    fx.provider.script([corrects(carols), supported]);
    expect(await settleContradictions(fx.deps, await who.dreamRun())).toBe(0);
    for (const id of [alices, carols]) expect(await who.stored(id)).toMatchObject({ live: true });
    expect(await links(alices, carols)).toEqual([{ type: 'contradicts' }]);
  });

  it('lets a newer one everyone sees retire the one only Alice sees, unnamed to Carol', async () => {
    const hidden = await memory('Lena earns 40k.', axisVector(220), [who.pay]);
    const open = await memory('Lena earns 45k.', axisVector(220, 0.2), []);
    fx.provider.script([corrects(open), supported]);
    expect(await settleContradictions(fx.deps, await who.dreamRun())).toBe(1);
    expect(await who.stored(hidden)).toMatchObject({ status: 'retired' });
    expect((await who.read(who.alice, open))?.supersedesId).toBe(hidden);
    expect((await who.read(who.carol, open))?.supersedesId).toBeNull();
  });

  it('settles what everyone sees, however near a hidden memory is', async () => {
    const deps: LoopDeps = {
      ...fx.deps,
      env: { ...fx.deps.env, LOOP_THRESHOLDS: { mergeNeighbours: 1 } },
    };
    const open = await memory('Ines starts in May.', axisVector(230), []);
    const hidden = await memory('Ines starts in July.', axisVector(230, 0.3), [who.pay]);
    fx.provider.script([different]);
    expect(await settleContradictions(deps, await who.dreamRun())).toBe(0);
    await who.passDone();
    fx.provider.calls.length = 0;

    // Nearer to the hidden one, and the step looks at one neighbour at a time. Read alone.
    const newer = await memory('Ines starts in June.', axisVector(230, 0.25), []);
    fx.provider.script([corrects(open), supported, different]);
    expect(await settleContradictions(deps, await who.dreamRun())).toBe(1);

    expect(await who.stored(open)).toMatchObject({ status: 'retired' });
    expect(await who.stored(newer)).toMatchObject({ live: true, supersedes_id: open });
    expect(await who.stored(hidden)).toMatchObject({ live: true });
    // The model never weighs the two audiences against each other in one answer.
    const asked = fx.provider.calls.map((call) => String(call.messages[0]?.content));
    expect(asked[0]).not.toContain('July');
    expect(asked[2]).toContain('July');
  });

  it('reads a memory that waits for its check once it is decided, and settles it then', async () => {
    const open = await memory('Kai starts in May.', axisVector(240), []);
    await who.passDone();
    const text = 'Kai starts in June.';
    const waits = await memory(text, axisVector(240, 0.2), 'unsure');
    await fx.sql`update memory_access set state = 'pending', attempts = 0 where memory_id = ${waits}`;
    expect(await settleContradictions(fx.deps, await who.dreamRun())).toBe(0);
    expect(fx.provider.calls).toHaveLength(0);
    expect(await links(open, waits)).toEqual([]);

    await who.decide(waits, text, []);
    fx.provider.script([corrects(open), supported]);
    expect(await settleContradictions(fx.deps, await who.dreamRun())).toBe(1);
    expect(await who.stored(open)).toMatchObject({ status: 'retired' });
    expect(await who.stored(waits)).toMatchObject({ live: true, supersedes_id: open });
  });
});
