// S-tier task 71: in a folder an admin set to review, the loop's own proposal is gated like any
// other, and no cap holds a draft back. A person's or an agent's write there still waits.
import { loadEnv } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { gateImprovement } from '../../src/loop/gate.ts';
import { reviewFolderStatus } from '../../src/loop/gates/review.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { thresholds } from '../../src/loop/thresholds.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';
import { addFile, addMemory } from './propose-helpers.ts';

const BODY = '# Plan\nGrowth costs 30 dollars.\n';
const NEW_BODY = '# Plan\nGrowth costs 25 dollars.\n';

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true }); // clients is pinned to review
});
afterAll(() => fx?.close());

describe('review folders', () => {
  it("creates the loop's proposal deferred in a review folder, and the gate applies it", async () => {
    expect(reviewFolderStatus()).toBe('deferred');
    const nodeId = await addFile(fx, 'clients/acme/plan.md', BODY);
    const memoryId = await addMemory(fx, 'Growth now costs 25 dollars.');
    const made = await withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
      createLoopImprovement(tx, fx.deps, agent, {
        nodeId,
        baseVersion: 1,
        title: 'Change the price',
        why: '1 memory',
        newBody: NEW_BODY,
        memoryIds: [memoryId],
        privateTo: null,
        edits: [
          {
            op: 'replace',
            find: 'Growth costs 30 dollars.',
            with: 'Growth costs 25 dollars.',
            memories: [memoryId],
          },
        ],
      }),
    );
    expect(made.status).toBe('deferred');
    fx.provider.script([{ answer: { supported: true, confidence: 0.9, reason: 'quoted' } }]);
    expect(
      await gateImprovement(fx.deps, fx.kenso, made.improvementId, { offered: [memoryId] }),
    ).toBe('applied');
  });

  it("takes no agent's write in a review folder: the admin's choice, which the loop's own changes do not follow", async () => {
    await addFile(fx, 'clients/acme/terms.md', BODY);
    await expect(
      putFile(
        fx.ctx,
        { ...fx.asAdmin, via: 'mcp' },
        { path: 'clients/acme/terms.md', body: NEW_BODY, baseVersion: 1 },
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('has no pendingPerFolder threshold, and accepts the retired name from an old setting', () => {
    expect(thresholds(loadEnv({}))).not.toHaveProperty('pendingPerFolder');
    expect(thresholds(loadEnv({ LOOP_THRESHOLDS: '{"pendingPerFolder":20}' }))).not.toHaveProperty(
      'pendingPerFolder',
    );
    expect(() => thresholds(loadEnv({ LOOP_THRESHOLDS: '{"notAThreshold":1}' }))).toThrow(
      /not a threshold/,
    );
  });
});
