// Task 81: confidence counts the readers who marked a memory wrong, not their events, so one
// reader marking it wrong again and again cannot push it to the floor. End to end: feedback
// recorded, the usage-rollup job, loadFactors and confidenceOf.
import { randomUUID } from 'node:crypto';
import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { confidenceOf } from '../../src/salience/confidence.ts';
import { loadFactors } from '../../src/salience/factors.ts';
import { giveFeedback } from '../../src/usage/feedback.ts';
import { rollupUsage } from '../../src/usage/rollup.ts';
import { type Fixture, setup } from '../chunks/fixture.ts';

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.admin.execute(sql`delete from usage_events`);
  await fx.admin.execute(sql`delete from item_usage`);
});

/** A memory of a@test's own words: tier 1, so it starts at 0.75 and its use part never decays. */
const memory = async () => {
  const id = await fx.addMemory(`A fact ${randomUUID()}`, null);
  await fx.admin.execute(sql`update memories set source_tier = 1 where id = ${id}`);
  return id;
};
/** a@test marks it wrong through POST feedback. */
const markWrong = (id: string) =>
  giveFeedback(fx.ctx, fx.asA, { kind: 'memory', id, verdict: 'wrong' });
/** Another reader's event, as recordUse writes it. */
const plant = (id: string, who: string) =>
  fx.admin.execute(sql`
    insert into usage_events (workspace_id, item_kind, item_id, principal_id, event)
    values (${fx.kenso}, 'memory', ${id}, ${who}, 'feedback_wrong')`);
const rollup = () => rollupUsage({ db: fx.deps.db, keys: fx.deps.keys, env: fx.deps.env });
const confidence = async (id: string) => {
  const found = await withPrincipal(fx.ctx.db, fx.asA, (tx) =>
    loadFactors(tx, [{ kind: 'memory', id }]),
  );
  const factors = found.get(`memory:${id}`);
  if (!factors) throw new Error('memory not found');
  return { wrong: factors.wrong, ...confidenceOf(factors, new Date()) };
};

describe('wrong feedback counts once per reader', () => {
  it('moves confidence as much for one reader marking it wrong 5 times as for once', async () => {
    const [once, five] = [await memory(), await memory()];
    expect((await confidence(once)).value).toBe(0.75);
    await markWrong(once);
    for (let i = 0; i < 5; i += 1) await markWrong(five);
    await rollup();
    expect(await confidence(once)).toMatchObject({ wrong: 1, value: 0.6 });
    expect(await confidence(five)).toEqual(await confidence(once));
    // The events are still counted, on their own counter.
    const [row] = await fx.admin.execute<{ wrong: number }>(
      sql`select wrong from item_usage where item_id = ${five}`,
    );
    expect(row?.wrong).toBe(5);

    // The same reader again in a later run: still once.
    for (let i = 0; i < 4; i += 1) await markWrong(once);
    await rollup();
    expect(await confidence(once)).toMatchObject({ wrong: 1, value: 0.6 });
  });

  it('counts three readers as three', async () => {
    const id = await memory();
    const [r1, r2, r3] = [randomUUID(), randomUUID(), randomUUID()];
    await plant(id, r1);
    await plant(id, r2);
    await plant(id, r2);
    await rollup();
    expect(await confidence(id)).toMatchObject({ wrong: 2, value: 0.45 });
    await plant(id, r3);
    await plant(id, r1);
    await rollup();
    expect(await confidence(id)).toMatchObject({ wrong: 3, value: 0.3 });
  });

  it('keeps the cap: five readers take 0.45, as three readers do', async () => {
    const id = await memory();
    for (let i = 0; i < 5; i += 1) await plant(id, randomUUID());
    await rollup();
    const found = await confidence(id);
    expect(found.wrong).toBe(5);
    expect(found.parts.outcomes).toBe(-0.45);
    expect(found.value).toBe(0.3);
  });
});
