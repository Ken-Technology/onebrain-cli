// DEV-32614: a statement is taken for a forgotten one only when everyone who will see it may know of
// the forget. Alice is in the rule about pay, Carol in the one about Acme (access-rules/audience.ts).
import { withLoop } from '@onebrain/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccessKeys } from '../../src/index.ts';
import { isForgotten } from '../../src/loop/forgotten.ts';
import { forget } from '../../src/memories/forget.ts';
import { remember } from '../../src/memories/remember.ts';
import { twoAudiences } from '../access-rules/audience.ts';
import { axisVector, type LoopFixture, loopFixture } from './helpers.ts';

let fx: LoopFixture;
let who: Awaited<ReturnType<typeof twoAudiences>>;
beforeAll(async () => {
  fx = await loopFixture();
  who = await twoAudiences(fx);
});
afterAll(() => fx?.close());

/** `text`, saved by Alice, decided by the check, and forgotten by her. */
const forgotten = async (text: string, vector: number[], rules: string[]) => {
  const { memory } = await remember(fx.ctx, who.alice, { text, folder: 'clients/acme' });
  await who.decide(memory.id, text, rules);
  await fx.index({ kind: 'memory', id: memory.id }, vector);
  await forget(fx.ctx, who.alice, { id: memory.id, reason: 'Not true any more' });
};
/** Whether a new memory of the loop with `accessKeys` restates a forget, by its vector or its words. */
const restates = (text: string, vector: number[] | null, accessKeys?: AccessKeys) =>
  withLoop(fx.deps.db, fx.kenso, (tx) =>
    isForgotten(
      tx,
      fx.deps,
      fx.kenso,
      { folderNodeId: fx.folderId, ownerPrincipalId: null, accessKeys },
      vector && { vector, modelId: 'fake' },
      text,
    ),
  );

describe('isForgotten and the access rules', () => {
  it("counts a forget under Alice's rule only for a memory nobody else sees", async () => {
    const said = 'Dana is paid 90k a year.';
    await forgotten(said, axisVector(300), [who.pay]);
    // In other words by the vector, then the same words with no vector: the embedder is down.
    for (const [text, vector] of [
      ['Dana gets 90k a year.', axisVector(300, 0.1)],
      [said, null],
    ] as const) {
      const answers = [];
      for (const keys of [undefined, null, [], [who.acme], [fx.b], [who.pay]]) {
        answers.push(await restates(text, vector, keys));
      }
      expect(answers, text).toEqual([false, false, false, false, false, true]);
    }
    expect(await restates('Dana gets 90k a year.', axisVector(300), [who.acme, who.pay])).toBe(
      true,
    );
  });

  it('counts a forget everyone may know of for every memory, by its vector and by its words', async () => {
    const said = 'The office moves to Porto.';
    await forgotten(said, axisVector(310), []);
    for (const keys of [undefined, [], [who.pay], [fx.b]]) {
      expect(await restates('The office is moving to Porto.', axisVector(310, 0.1), keys)).toBe(
        true,
      );
      expect(await restates(said, null, keys)).toBe(true);
    }
  });
});
