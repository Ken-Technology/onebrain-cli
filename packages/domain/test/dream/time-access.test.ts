// DEV-32614: a rewrite of the dream pass's time step is seen by exactly who saw the memory it
// replaces, and says nothing that one of them may not know. Alice is in the rule about pay, Carol in
// the one about Acme (access-rules/audience.ts).

import { withLoop } from '@onebrain/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitingMemories } from '../../src/access-rules/waiting.ts';
import { rewriteTimeBound } from '../../src/dream/steps/time.ts';
import { dedupeKey, memoryScope } from '../../src/memories/keys.ts';
import { twoAudiences } from '../access-rules/audience.ts';
import { addRule } from '../access-rules/helpers.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from '../loop/helpers.ts';
import { addMemory } from '../loop/propose-helpers.ts';

let fx: LoopFixture;
let who: Awaited<ReturnType<typeof twoAudiences>>;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  who = await twoAudiences(fx);
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.sql`update memories set status = 'retired', valid_to = now() where valid_to is null`;
  fx.provider.calls.length = 0;
  fx.provider.script([]);
});

const setDay = (day: string) => {
  fx.clock.now = new Date(`${day}T10:00:00Z`);
};
const PLAN = 'Dana gets her raise on Friday 14 Nov 2025.';
const WAS = 'Dana was to get her raise on 14 Nov 2025.';
/** A memory said before the date it states, which the step then finds passed. */
const planned = async (rules: string[] | 'unsure', text = PLAN) => {
  setDay('2025-11-10');
  const id = await addMemory(fx, text);
  await who.cameFrom(id, who.alice);
  await who.decide(id, text, rules);
  setDay('2025-11-20');
  return id;
};
const rewrite = (text = WAS, confirmedBy: string | null = null) => ({
  answer: { rewrite: true, confirmedBy, text },
});
const nothing = { answer: { rewrite: false, confirmedBy: null, text: '' } };
const run = async () => rewriteTimeBound(fx.deps, await who.dreamRun());
const rewriteOf = async (id: string) =>
  (await fx.sql`select id from memories where supersedes_id = ${id}`)[0]?.id as string;
/** Whether the tick queues the memory's access check. */
const isQueued = async (id: string) =>
  (await withLoop(fx.deps.db, fx.kenso, (tx) => waitingMemories(tx, fx.kenso, 100))).some(
    (memory) => memory.id === id,
  );
const near = async (id: string, tilt: number) => {
  await fx.index({ kind: 'memory', id });
  await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id }, axisVector(7, tilt));
};

describe('rewriteTimeBound and the access rules', () => {
  it('gives the rewrite the keys and the memory_access row of the memory it replaces', async () => {
    const hidden = await planned([who.pay]);
    fx.provider.script([rewrite()]);
    expect(await run()).toBe(1);
    const fresh = await rewriteOf(hidden);
    expect(await who.stored(fresh)).toMatchObject({
      live: true,
      keys: [who.pay],
      state: 'ruled',
      rules: [who.pay],
    });
    expect((await who.read(who.alice, fresh))?.text).toBe(WAS);
    expect(await who.read(who.carol, fresh)).toBeNull();
  });

  it('keeps an open memory open, and leaves out a rule that was removed since', async () => {
    const gone = await addRule(
      { db: fx.admin, keys: fx.keys },
      { workspaceId: fx.kenso, sentence: 'Not hidden for long', principalIds: [fx.a] },
    );
    const texts = ['The Acme kickoff', 'The Acme review', 'The Acme party'].map(
      (what) => `${what} is on 14 Nov 2025.`,
    );
    const plans = [
      await planned([], texts[0]),
      await planned([gone], texts[1]),
      await planned([gone, who.pay], texts[2]),
    ];
    await fx.sql`update access_rules set state = 'removed', removed_at = now() where id = ${gone}`;
    fx.provider.script(texts.map((text) => rewrite(text.replace('is on', 'was planned for'))));
    expect(await run()).toBe(3);
    const keys = [];
    for (const plan of plans) keys.push((await who.stored(await rewriteOf(plan)))?.keys);
    expect(keys).toEqual([[], [], [who.pay]]);
  });

  it("leaves an unsure memory's rewrite with the same person, still unsure", async () => {
    const unsure = await planned('unsure');
    fx.provider.script([rewrite()]);
    expect(await run()).toBe(1);
    const fresh = await rewriteOf(unsure);
    expect(await who.stored(fresh)).toMatchObject({ keys: [fx.a], state: 'unsure', person: fx.a });
    expect(await who.read(who.carol, fresh)).toBeNull();
    // The check is not asked again about new words alone, only when a rule changes.
    expect(await isQueued(unsure)).toBe(false);
    expect(await isQueued(fresh)).toBe(false);
  });

  it('leaves the rewrite of an unsure memory that a new rule sent back to its check waiting too', async () => {
    const unsure = await planned('unsure');
    const later = await addRule(
      { db: fx.admin, keys: fx.keys },
      { workspaceId: fx.kenso, sentence: 'Raises', principalIds: [fx.a] },
    );
    fx.provider.script([rewrite()]);
    try {
      expect(await isQueued(unsure)).toBe(true);
      expect(await run()).toBe(1);
      const fresh = await rewriteOf(unsure);
      expect(await who.stored(fresh)).toMatchObject({ keys: [fx.a], state: 'pending' });
      expect(await isQueued(fresh)).toBe(true);
    } finally {
      await fx.sql`update access_rules set state = 'draft' where id = ${later}`;
    }
  });

  it('shows the model no newer memory that one of the readers may not see', async () => {
    const open = await planned([]);
    setDay('2025-11-15');
    const text = 'Dana got her raise on 14 Nov 2025, to 90k.';
    const hidden = await addMemory(fx, text);
    await who.decide(hidden, text, [who.pay]);
    await near(open, 0);
    await near(hidden, 0.2);
    setDay('2025-11-20');
    // The model names it all the same: an id it was not shown confirms nothing.
    fx.provider.script([rewrite('Dana got her raise on 14 Nov 2025.', hidden), nothing]);
    expect(await run()).toBe(0);
    const asked = fx.provider.calls.map((call) => String(call.messages[0]?.content));
    expect(asked.find((prompt) => prompt.includes(PLAN))).not.toContain('90k');
    expect(await who.stored(open)).toMatchObject({ live: true });
  });

  it("compares a memory that waits for its check with none of its person's hidden ones", async () => {
    const waiting = await planned('unsure');
    await fx.sql`update memory_access set state = 'pending', attempts = 0 where memory_id = ${waiting}`;
    setDay('2025-11-15');
    const text = 'Dana got her raise on 14 Nov 2025, to 90k.';
    const hidden = await addMemory(fx, text);
    await who.cameFrom(hidden, who.alice);
    await who.decide(hidden, text, 'unsure');
    await near(waiting, 0);
    await near(hidden, 0.2);
    setDay('2025-11-20');
    fx.provider.script([rewrite(), nothing]);
    expect(await run()).toBe(1);
    const asked = fx.provider.calls.map((call) => String(call.messages[0]?.content));
    expect(asked.find((prompt) => prompt.includes(PLAN))).not.toContain('90k');
    expect(await who.stored(await rewriteOf(waiting))).toMatchObject({
      keys: [fx.a],
      state: 'pending',
    });
  });

  it('never gives an open memory up for a twin that waits for its check', async () => {
    const open = await planned([]);
    setDay('2025-11-15');
    const twin = await addMemory(fx, WAS); // no decision: it has a person's key, and an open one's words
    // And an open one's dedupe key, as a save has that ran while the first rule was switched on.
    const plain = await withLoop(fx.deps.db, fx.kenso, (tx) =>
      dedupeKey(tx, fx.deps, fx.kenso, memoryScope(fx.folderId, null), WAS),
    );
    await fx.sql`
      update memories set time_checked_at = now(), dedupe_key = ${plain} where id = ${twin}`;
    setDay('2025-11-20');
    fx.provider.script([rewrite()]);
    expect(await run()).toBe(0);
    expect(await who.stored(open)).toMatchObject({ live: true });
    expect((await who.read(who.carol, open))?.text).toBe(PLAN);
  });

  it('writes an open rewrite beside a memory of its words that waits for its check', async () => {
    const open = await planned([]);
    setDay('2025-11-15');
    const waiting = await addMemory(fx, WAS); // its dedupe key holds the key of its person (DEV-32613)
    await fx.sql`update memories set time_checked_at = now() where id = ${waiting}`;
    const before = await who.stored(waiting);
    expect(before?.keys).toHaveLength(1);
    setDay('2025-11-20');
    fx.provider.script([rewrite()]);
    expect(await run()).toBe(1);
    const fresh = await rewriteOf(open);
    expect(fresh).not.toBe(waiting);
    expect((await who.read(who.carol, fresh))?.text).toBe(WAS);
    expect(await who.stored(waiting)).toEqual(before);
  });

  it('writes nothing when a rule covered the memory while the model answered', async () => {
    const open = await planned([]);
    const complete = fx.provider.complete.bind(fx.provider);
    const spy = vi.spyOn(fx.provider, 'complete').mockImplementationOnce(async (...args) => {
      await who.decide(open, PLAN, [who.pay]);
      return complete(...args);
    });
    fx.provider.script([rewrite()]);
    try {
      expect(await run()).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(await who.stored(open)).toMatchObject({ live: true, keys: [who.pay] });
    expect(await rewriteOf(open)).toBeUndefined();
  });

  it('writes nothing when a rule covered the memory that confirms it while the model answered', async () => {
    const open = await planned([]);
    setDay('2025-11-15');
    const text = 'Dana got her raise on 14 Nov 2025, to 90k.';
    const confirms = await addMemory(fx, text);
    await who.decide(confirms, text, []);
    await fx.sql`update memories set time_checked_at = now() where id = ${confirms}`;
    await near(open, 0);
    await near(confirms, 0.2);
    setDay('2025-11-20');
    const said = rewrite('Dana got her raise on 14 Nov 2025, to 90k.', confirms);
    const supported = { answer: { supported: true, confidence: 0.9, reason: 'quoted' } };
    const complete = fx.provider.complete.bind(fx.provider);
    const spy = vi.spyOn(fx.provider, 'complete').mockImplementationOnce(async (...args) => {
      await who.decide(confirms, text, [who.pay]);
      return complete(...args);
    });
    fx.provider.script([said, supported]);
    try {
      expect(await run()).toBe(0);
    } finally {
      spy.mockRestore();
    }
    // The model saw the confirming memory, which Carol may not see any more, nor its quote.
    expect(String(fx.provider.calls[0]?.messages[0]?.content)).toContain('90k');
    expect(await rewriteOf(open)).toBeUndefined();
    expect((await who.read(who.carol, open))?.text).toBe(PLAN);
    // Not checked either: the next pass looks at it again.
    const [row] = await fx.sql`select time_checked_at from memories where id = ${open}`;
    expect(row?.time_checked_at).toBeNull();
  });

  it("leaves a person's own memory as it is once no rule is active: its rewrite would be open", async () => {
    const unsure = await planned('unsure');
    await fx.sql`update access_rules set state = 'draft' where id in (${who.pay}, ${who.acme})`;
    fx.provider.script([rewrite()]);
    try {
      expect(await run()).toBe(0);
    } finally {
      await fx.sql`update access_rules set state = 'active' where id in (${who.pay}, ${who.acme})`;
    }
    expect(await who.stored(unsure)).toMatchObject({ live: true, keys: [fx.a] });
  });

  it('waits for a rule that is being switched on, and goes by it', async () => {
    const plan = await planned([]);
    fx.provider.script([rewrite()]);
    const held = await fx.sql.reserve();
    try {
      await held`begin`;
      await held`select pg_advisory_xact_lock(hashtextextended(${`access-rules:${fx.kenso}`}, 0))`;
      const passes = run();
      const waits = () => held`
        select 1 from pg_locks where locktype = 'advisory' and not granted
           and database = (select oid from pg_database where datname = current_database())`;
      while ((await waits()).length === 0) await new Promise((done) => setTimeout(done, 5));
      expect(await rewriteOf(plan)).toBeUndefined();
      await held`commit`;
      expect(await passes).toBe(1);
    } finally {
      await held`rollback`; // nothing to undo after the commit
      held.release();
    }
    expect(await who.stored(await rewriteOf(plan))).toMatchObject({ live: true, keys: [] });
  });

  it('leaves a memory alone when a person overruled a rule for it', async () => {
    const overruled = await planned([who.pay]);
    await fx.sql`
      update memory_access set state = 'overruled', rule_ids = '{}',
             overruled_rules = array[${who.pay}]::uuid[] where memory_id = ${overruled}`;
    await fx.sql`update memories set access_keys = '{}' where id = ${overruled}`;
    fx.provider.script([rewrite()]);
    expect(await run()).toBe(0);
    expect(fx.provider.calls).toHaveLength(0);
    expect(await who.stored(overruled)).toMatchObject({ live: true, state: 'overruled' });
  });
});
