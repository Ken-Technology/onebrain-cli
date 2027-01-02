// DEV-32618: what a person decided about a memory holds through the nightly pass. Alice put a memory
// under a rule; Bob said the same in other words, so his stays with him, held by a `duplicate` link to
// hers. The pass then rewrites, merges or retires one of them, a rule change has Bob's asked about
// again, and the model sees no rule for it.
import { log } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { overruleMemory } from '../../src/access-rules/index.ts';
import { archiveUnused, archiveWhileOff } from '../../src/dream/steps/archive.ts';
import { settleContradictions } from '../../src/dream/steps/contradictions.ts';
import { mergeDuplicates } from '../../src/dream/steps/merge.ts';
import { rewriteTimeBound } from '../../src/dream/steps/time.ts';
import type { DreamStep } from '../../src/dream/steps.ts';
import { restoreMemory } from '../../src/memories/restore.ts';
import { type AccessFixture, accessFixture } from '../loop/access-fixture.ts';
import { axisVector } from '../loop/helpers.ts';

const PAY = 'What we pay people';
const HERS = 'Dana gets a raise on 14 Nov 2025.';
const HERS_TOO = 'Dana has her raise on 14 Nov 2025.';
const HIS = 'On 14 Nov 2025 Dana gets a raise.';
const HIS_THEN = 'On 14 Nov 2025 Dana was to get a raise.';
const OTHER_DAY = 'Dana gets a raise on 21 Nov 2025.';
const OTHER_DAY_TOO = 'On 21 Nov 2025 Dana gets a raise.';
const everyone = ['alice', 'bob', 'carol'];

let fx: AccessFixture;
let pay: string; // admits Alice alone
let deploys: string;
beforeAll(async () => {
  fx = await accessFixture({ calibrated: true });
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.reset();
  await fx.sql`delete from dream_runs`;
  pay = await fx.rule(PAY, [fx.alice]);
  deploys = await fx.rule('Anything about deploys', [fx.bob]);
  for (const [i, text] of [HERS, HERS_TOO, HIS, HIS_THEN, OTHER_DAY, OTHER_DAY_TOO].entries()) {
    fx.vectors.set(text, axisVector(10, i * 0.05));
  }
  fx.model.instead.verify = { answer: { supported: true, confidence: 0.9, reason: 'quoted' } };
  fx.model.instead.time = { answer: { rewrite: true, confirmedBy: null, text: HIS_THEN } };
});

const choose = (id: string) => overruleMemory(fx.ctx, fx.alice, id, { ruleIds: [pay] });
/** A memory of its own, whatever is near it. */
const learn = async (text: string, who: Caller = fx.alice) => {
  await fx.learn([text], { who });
  return (await fx.only(text)).id;
};
const chosen = async (text: string) => {
  const id = await learn(text);
  await choose(id);
  return id;
};
/** Bob says what Alice's memory `of` says. */
const saidByBob = async (of = HERS) => {
  fx.model.relates.set(HIS, { decision: 'same', of });
  const id = await learn(HIS, fx.bob);
  fx.model.relates.clear();
  expect(await fx.only(HIS)).toMatchObject(held);
  return id;
};
const held = {
  live: true,
  get keys() {
    return [fx.b];
  },
  state: 'unsure',
};
const night = async (...steps: DreamStep[]) => {
  const [row] = await fx.sql`
    insert into dream_runs (workspace_id, folder_node_id, state, started_at)
    values (${fx.kenso}, ${fx.folderId}, 'running', now()) returning id`;
  const run = {
    id: String(row?.id),
    workspaceId: fx.kenso,
    folderNodeId: fx.folderId,
    ownerPrincipalId: null,
  };
  const counts: number[] = [];
  for (const step of steps) counts.push(await step(fx.deps, run));
  return counts;
};
/** A rule goes: what one person alone sees is asked about again, and no rule covers it. */
const staysWithBob = async (text: string) => {
  await fx.removeRule(deploys);
  const { id } = await fx.only(text);
  expect(await fx.check(id)).toEqual({ decided: 1, waiting: false });
  expect(await fx.only(text)).toMatchObject(held);
  expect(await fx.readers(text)).toEqual(['bob']);
};

describe('the time step', () => {
  it('rewrites the copy, and the new one stays with its person', async () => {
    await chosen(HERS);
    const id = await saidByBob();
    expect(await night(rewriteTimeBound)).toEqual([1]);
    expect(await fx.only(HIS_THEN)).toMatchObject({ ...held, supersedes: id });
    await staysWithBob(HIS_THEN);
  });

  it('leaves the copy its own link, for when a person brings it back', async () => {
    await chosen(HERS);
    const id = await saidByBob();
    await night(rewriteTimeBound);
    await restoreMemory(fx.ctx, fx.bob, id);
    expect(await fx.only(HIS_THEN)).toMatchObject({ live: false });
    await fx.removeRule(deploys);
    await fx.check(id);
    expect(await fx.readers(HIS)).toEqual(['bob']);
  });

  it('leaves a memory a person decided about while the model answered', async () => {
    fx.model.covers.set(HERS, [PAY]);
    const id = await learn(HERS);
    fx.model.before.time = () => choose(id); // the rule the model saw too: the same people read it
    expect(await night(rewriteTimeBound)).toEqual([0]);
    expect(await fx.only(HERS)).toMatchObject({ live: true, state: 'overruled' });
    await saidByBob();
    await staysWithBob(HIS);
  });
});

describe('the merge step', () => {
  it('keeps the memory a person decided about, not the newer one the model put under the rule', async () => {
    const id = await chosen(HERS);
    await saidByBob();
    fx.model.covers.set(HERS_TOO, [PAY]);
    await learn(HERS_TOO);
    fx.model.relates.set(HERS_TOO, { decision: 'same', of: HERS });
    await night(mergeDuplicates);
    expect(await fx.only(HERS_TOO)).toMatchObject({ live: false, status: 'retired' });
    expect(await fx.only(HERS)).toMatchObject({ id, live: true, state: 'overruled', quotes: 2 });
    await staysWithBob(HIS);
  });

  it('gives it the trust of the one that goes', async () => {
    const id = await chosen(HERS);
    await fx.sql`update memories set source_tier = 4, verify_state = 'waiting' where id = ${id}`;
    fx.model.covers.set(HERS_TOO, [PAY]);
    const newer = await learn(HERS_TOO);
    fx.model.relates.set(HERS_TOO, { decision: 'same', of: HERS });
    const tiers = () => fx.sql`
      select id, source_tier as tier, verify_state as state from memories where id in (${id}, ${newer})`;
    const before = (await tiers()).find((row) => row.id === newer)?.tier;
    expect(before).toBeLessThan(4);
    await night(mergeDuplicates);
    expect((await tiers()).find((row) => row.id === id)).toMatchObject({
      tier: before,
      state: null,
    });
  });

  it('merges two a person decided about and rewrites the copy in one night', async () => {
    await chosen(HERS);
    await saidByBob();
    const newer = await chosen(HERS_TOO);
    fx.model.relates.set(HERS_TOO, { decision: 'same', of: HERS });
    expect(await night(mergeDuplicates, settleContradictions, rewriteTimeBound)).toEqual([0, 0, 1]);
    expect(await fx.only(HERS)).toMatchObject({ live: false });
    expect(await fx.only(HERS_TOO)).toMatchObject({ id: newer, live: true, state: 'overruled' });
    await staysWithBob(HIS_THEN);
  });
});

describe('the contradictions step', () => {
  it.each([
    ['everyone reads', []],
    ['the same people read', [PAY]],
  ])('never retires what a person decided about for a memory %s', async (_who, rules) => {
    const id = await chosen(HERS);
    await saidByBob();
    fx.model.covers.set(OTHER_DAY, rules);
    const other = await learn(OTHER_DAY);
    fx.model.relates.set(HERS, { decision: 'corrects', of: OTHER_DAY });
    const info = vi.spyOn(log, 'info');
    let said: unknown[][];
    try {
      expect(await night(settleContradictions)).toEqual([0]);
      said = info.mock.calls.filter(([text]) => text.includes('a person decided'));
    } finally {
      info.mockRestore();
    }
    expect(said).toHaveLength(1);
    expect(said[0]?.[1]).toEqual({
      workspaceId: fx.kenso,
      runId: expect.any(String),
      memoryIds: [other, id],
    });
    expect(await fx.only(HERS)).toMatchObject({ live: true, state: 'overruled' });
    expect(await fx.only(OTHER_DAY)).toMatchObject({ live: true });
    expect(await fx.links()).toContainEqual({ type: 'contradicts', ids: [id, other].sort() });
    await staysWithBob(HIS);
  });

  it('retires the copy for a newer one its person alone sees, which then stays with them', async () => {
    await chosen(HERS);
    await saidByBob();
    fx.model.covers.set(OTHER_DAY, 'unsure');
    await learn(OTHER_DAY, fx.bob);
    fx.model.covers.clear();
    fx.model.relates.set(HIS, { decision: 'corrects', of: OTHER_DAY });
    expect(await night(settleContradictions)).toEqual([1]);
    expect(await fx.only(HIS)).toMatchObject({ live: false });
    await staysWithBob(OTHER_DAY);
  });

  it('holds nothing to the choice that everyone reads: what says it again still joins it', async () => {
    await chosen(HERS);
    await saidByBob();
    await learn(OTHER_DAY);
    fx.model.relates.set(HIS, { decision: 'corrects', of: OTHER_DAY });
    expect(await night(settleContradictions)).toEqual([1]);
    expect(await fx.only(HIS)).toMatchObject({ live: false });
    fx.model.relates.set(OTHER_DAY_TOO, { decision: 'same', of: OTHER_DAY });
    await fx.learn([OTHER_DAY_TOO], { who: fx.carol });
    expect(await fx.stored(OTHER_DAY_TOO)).toEqual([]);
    expect(await fx.only(OTHER_DAY)).toMatchObject({ quotes: 2 });
    expect(await fx.readers(OTHER_DAY)).toEqual(everyone);
  });
});

describe('the archive step', () => {
  const whileOff: DreamStep = (deps, run) => archiveWhileOff(deps, run);
  it.each([
    ['in the pass', archiveUnused],
    ['where the loop is off', whileOff],
  ])(
    'leaves what a person decided about, hidden or open, however long unused, %s',
    async (_where, step) => {
      const ruled = await chosen(HERS);
      await saidByBob();
      const open = await learn(OTHER_DAY);
      await overruleMemory(fx.ctx, fx.alice, open, { open: true });
      const nobodys = await learn('The deploy runs on Fridays.');
      await fx.sql`
      update memories set source_tier = 4, created_at = now() - interval '91 days'
       where id in (${ruled}, ${open}, ${nobodys})`;
      expect(await night(step)).toEqual([1]);
      expect(await fx.only('The deploy runs on Fridays.')).toMatchObject({ status: 'archived' });
      expect(await fx.only(OTHER_DAY)).toMatchObject({ status: 'unreviewed', state: 'overruled' });
      expect(await fx.only(HERS)).toMatchObject({ status: 'unreviewed', state: 'overruled' });
      await staysWithBob(HIS);
    },
  );
});
