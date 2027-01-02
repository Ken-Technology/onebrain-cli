// DEV-32618: a person put a learned memory under a rule, and a later session says the same thing while
// the model sees no rule for it. The choice holds: what is said again stays with who said it.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { overruleMemory } from '../../src/access-rules/index.ts';
import { runExtraction } from '../../src/loop/extract.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { archiveMemories } from '../../src/memories/archive.ts';
import { getMemory } from '../../src/memories/get.ts';
import { type AccessFixture, accessFixture } from './access-fixture.ts';
import { axisVector } from './helpers.ts';

// The real audit event, with a step a test can put before the first one of a merge: its memory is
// written then, and not committed.
const hook = vi.hoisted(() => ({ beforeAudit: null as null | (() => Promise<unknown>) }));
vi.mock('../../src/audit/record.ts', async (original) => {
  const real = await original<typeof import('../../src/audit/record.ts')>();
  const recordAudit: typeof real.recordAudit = async (tx, caller, event) => {
    const run = event.action === 'loop.merge' ? hook.beforeAudit : null;
    hook.beforeAudit = run ? null : hook.beforeAudit;
    await run?.();
    return real.recordAudit(tx, caller, event);
  };
  return { ...real, recordAudit };
});

const PAY = 'What we pay people';
const EUR = 'Contractors are paid in EUR.';
const EUROS = 'We pay every contractor in EUR.';
const again = [
  ['in the same words', EUR],
  ['in other words', EUROS],
] as const;
const everyone = ['alice', 'bob', 'carol'];

let fx: AccessFixture;
let pay: string; // admits Alice alone
beforeAll(async () => {
  fx = await accessFixture();
});
afterAll(() => fx?.close());
beforeEach(async () => {
  hook.beforeAudit = null;
  await fx.reset();
  pay = await fx.rule(PAY, [fx.alice]);
  near(EUR, EUROS);
  fx.model.relates.set(EUROS, { decision: 'same', of: EUR });
});

/** Near each other for the neighbour search, not the same vector. */
const near = (...texts: string[]) => {
  for (const [i, text] of texts.entries()) fx.vectors.set(text, axisVector(10, i * 0.1));
};
const overrule = (id: string, input: Parameters<typeof overruleMemory>[3]) =>
  overruleMemory(fx.ctx, fx.alice, id, input);
/** Alice's session taught EUR, open to all, and she put it under the rule. */
const chosen = async () => {
  await fx.learn([EUR]);
  expect(await fx.readers(EUR)).toEqual(everyone);
  const { id } = await fx.only(EUR);
  await overrule(id, { ruleIds: [pay] });
  fx.sent.length = 0;
  return id;
};
const said = async (text: string, except: string) =>
  (await fx.stored(text)).filter((one) => one.id !== except && one.live);
const kept = (person: string) => ({ keys: [person], state: 'unsure', person, quotes: 1 });

describe('what a person put under a rule is said again, and the model sees no rule', () => {
  it.each(again)('stays with who said it, %s, also when a rule comes later', async (_how, text) => {
    const id = await chosen();
    await fx.learn([text], { who: fx.bob });
    const [mine, ...more] = await said(text, id);
    expect(more).toEqual([]);
    expect(mine).toMatchObject(kept(fx.b));
    expect(fx.checks()).toEqual([]); // it was asked about
    expect(await fx.only(EUR).catch(() => null)).toEqual(
      text === EUR ? null : expect.objectContaining({ id, keys: [pay], quotes: 1 }),
    );
    // A rule change has it asked about once more: still by no rule, and the choice is still there.
    await fx.rule('Anything about deploys', [fx.bob]);
    expect(await fx.check(mine?.id as string)).toEqual({ decided: 1, waiting: false });
    expect(await said(text, id)).toMatchObject([kept(fx.b)]);
  });

  it.each(again)('is one memory for who says it twice, %s', async (_how, text) => {
    const id = await chosen();
    await fx.learn([text], { who: fx.bob });
    await fx.learn([text], { who: fx.bob });
    expect(await said(text, id)).toMatchObject([{ ...kept(fx.b), quotes: 2 }]);
  });

  it.each(again)(
    'stays held when somebody archived the first one by hand, %s',
    async (_how, text) => {
      const id = await chosen();
      expect(await archiveMemories(fx.ctx, fx.alice, { ids: [id] })).toMatchObject({ archived: 1 });
      await fx.learn([text], { who: fx.bob });
      const [mine, ...more] = await said(text, id);
      expect(more).toEqual([]);
      expect(mine).toMatchObject(kept(fx.b));
      // The archived one takes no quote and comes back to nobody.
      const [archived] = (await fx.stored(EUR)).filter((one) => one.id === id);
      expect(archived).toMatchObject({ status: 'archived', keys: [pay], quotes: 1 });
      await fx.rule('Anything about deploys', [fx.bob]);
      expect(await fx.check(mine?.id as string)).toEqual({ decided: 1, waiting: false });
      expect(await said(text, id)).toMatchObject([kept(fx.b)]);
    },
  );

  it('tells its person nothing of the other one, and leaves the choice about theirs to them', async () => {
    const id = await chosen();
    await fx.learn([EUROS], { who: fx.bob });
    const [mine] = await said(EUROS, id);
    const own = mine?.id as string;
    const shown = await getMemory(fx.ctx, fx.bob, { id: own });
    expect(shown.access).toEqual({ state: 'pending', ruleIds: [] });
    expect(JSON.stringify(shown)).not.toContain(id);
    const events = await fx.sql`select detail from audit_events where resource_id = ${own}`;
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain(id);
    await overruleMemory(fx.ctx, fx.bob, own, { open: true });
    expect(await fx.readers(EUROS)).toEqual(everyone);
  });

  it('is found behind five hidden ones that are nearer', async () => {
    const hidden = Array.from({ length: 5 }, (_, i) => `Contractor ${i} is paid in EUR.`);
    near(EUROS, ...hidden, EUR);
    for (const text of hidden) fx.model.covers.set(text, [PAY]);
    const id = await chosen();
    await fx.learn(hidden);
    for (const text of hidden) expect(await fx.only(text)).toMatchObject({ keys: [pay] });
    await fx.learn([EUROS], { who: fx.bob });
    expect(await said(EUROS, id)).toMatchObject([kept(fx.b)]);
  });

  it('holds for one that waited for its check when it was merged', async () => {
    const id = await chosen();
    fx.model.instead.access = { fail: 'server' };
    await fx.learn([EUROS], { who: fx.bob });
    const [waits] = await said(EUROS, id);
    expect(waits).toMatchObject({ keys: [fx.b], state: 'pending' });
    fx.model.instead = {};
    expect(await fx.check(waits?.id as string)).toEqual({ decided: 1, waiting: false });
    expect(await said(EUROS, id)).toMatchObject([kept(fx.b)]);
  });
});

describe('what corrects it later', () => {
  const USD = 'We pay every contractor in USD.';
  /** A rule goes: what waits for a person is asked about again, and no rule covers it. */
  const staysWithBob = async (text: string, rule: string) => {
    fx.model.covers.clear();
    await fx.removeRule(rule);
    expect(await fx.check((await fx.only(text)).id)).toEqual({ decided: 1, waiting: false });
    expect(await fx.only(text)).toMatchObject(kept(fx.b));
  };
  beforeEach(() => near(EUR, EUROS, USD));

  it.each([
    ['everyone reads', []],
    ['the same people read', [PAY]],
  ])('never retires it for one %s, so the copy stays held', async (_who, rules) => {
    const deploys = await fx.rule('Anything about deploys', [fx.bob]);
    const id = await chosen();
    await fx.learn([EUROS], { who: fx.bob });
    fx.model.covers.set(USD, rules);
    fx.model.relates.set(USD, { decision: 'corrects', of: EUR });
    await fx.learn([USD]);
    const usd = await fx.only(USD);
    expect(usd).toMatchObject({ live: true, keys: rules.length ? [pay] : [] });
    expect(await fx.only(EUR)).toMatchObject({ id, live: true, state: 'overruled' });
    expect(await fx.links()).toContainEqual({ type: 'contradicts', ids: [id, usd.id].sort() });
    await staysWithBob(EUROS, deploys);
  });

  it('takes the place of the copy, for its person alone, and is held as the copy was', async () => {
    const deploys = await fx.rule('Anything about deploys', [fx.bob]);
    await chosen();
    await fx.learn([EUROS], { who: fx.bob });
    fx.model.covers.set(USD, 'unsure');
    fx.model.relates.set(USD, { decision: 'corrects', of: EUROS });
    await fx.learn([USD], { who: fx.bob });
    expect(await fx.only(EUROS)).toMatchObject({ live: false });
    expect(await fx.only(USD)).toMatchObject(kept(fx.b));
    await staysWithBob(USD, deploys);
  });

  it('waits for a write of the first one before it holds the audit log', async () => {
    const id = await chosen();
    await fx.learn([EUROS], { who: fx.bob });
    fx.model.covers.set(USD, 'unsure');
    fx.model.relates.set(USD, { decision: 'corrects', of: EUROS });
    const job = await fx.session([USD], { who: fx.bob });
    await runExtraction(fx.deps, job);
    // As a forget of it: the row first, then the audit log (memories/forget.ts).
    const other = await fx.sql.reserve();
    let merged: Promise<unknown> = Promise.resolve();
    try {
      await other`begin`;
      await other`select 1 from memories where id = ${id} for update`;
      merged = mergeExtraction(fx.deps, job);
      const waits = () => other`
        select 1 from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`;
      while ((await waits()).length === 0) await new Promise((next) => setTimeout(next, 5));
      const [audit] = await other`
        select pg_try_advisory_xact_lock(hashtextextended(${`audit:${fx.kenso}`}, 0)) as free`;
      expect(audit?.free).toBe(true);
    } finally {
      await other`rollback`;
      other.release();
      await merged;
    }
    expect(await fx.only(EUROS)).toMatchObject({ live: false });
  });
});

describe('the two at once', () => {
  it('the overrule comes between the answer of the model and the write', async () => {
    await fx.learn([EUR]);
    const { id } = await fx.only(EUR);
    fx.model.before.merge = async () => {
      fx.model.before = {};
      await overrule(id, { ruleIds: [pay] });
    };
    await fx.learn([EUROS], { who: fx.bob });
    expect(await fx.only(EUR)).toMatchObject({ keys: [pay], quotes: 1 });
    expect(await said(EUROS, id)).toMatchObject([kept(fx.b)]);
  });

  it.each([
    ['open', false],
    ['under another rule', true],
  ])('the overrule comes while the merge writes the same words, %s', async (_how, ruled) => {
    // Alice's own waits with her, so Bob's session finds no open memory to join.
    fx.model.instead.access = { fail: 'server' };
    await fx.learn([EUR]);
    fx.model.instead = {};
    const { id } = await fx.only(EUR);
    if (ruled) {
      await fx.rule('Anything about money', [fx.bob]);
      fx.model.covers.set(EUR, ['Anything about money']);
    }
    const job = await fx.session([EUR], { who: fx.bob });
    await runExtraction(fx.deps, job);
    let deciding: Promise<unknown> = Promise.resolve();
    let done = false;
    hook.beforeAudit = async () => {
      deciding = overrule(id, { ruleIds: [pay] }).finally(() => {
        done = true;
      });
      const waits = async () =>
        (
          await fx.sql`
            select 1 from pg_locks where locktype = 'advisory' and not granted
               and database = (select oid from pg_database where datname = current_database())`
        ).length > 0;
      while (!done && !(await waits())) await new Promise((next) => setTimeout(next, 5));
    };
    await mergeExtraction(fx.deps, job);
    await deciding;
    const [other] = await said(EUR, id);
    expect(other).toMatchObject({ keys: [fx.b], state: 'pending', quotes: 1 });
    expect(fx.checks()).toContain(other?.id);
    expect(await fx.check(other?.id as string)).toEqual({ decided: 1, waiting: false });
    expect(await said(EUR, id)).toMatchObject([kept(fx.b)]);
  });
});

describe('as before', () => {
  it.each(again)('one memory when the model sees the rule too, %s', async (_how, text) => {
    const id = await chosen();
    fx.model.covers.set(text, [PAY]);
    await fx.learn([text]);
    expect(await said(text, id)).toEqual([]);
    const [row] = await fx.sql`
      select count(*)::int as quotes from memory_evidence where memory_id = ${id}`;
    expect(row?.quotes).toBe(2);
  });

  it('a person opened it and the model hides what is said again: both stay', async () => {
    fx.model.covers.set(EUR, [PAY]).set(EUROS, [PAY]);
    await fx.learn([EUR]);
    const { id } = await fx.only(EUR);
    await overrule(id, { open: true });
    await fx.learn([EUROS], { who: fx.bob });
    expect(await fx.readers(EUR)).toEqual(everyone);
    expect(await fx.only(EUROS)).toMatchObject({ keys: [pay], state: 'ruled', live: true });
  });

  it('what corrects it and says the same as an open memory goes into the open one', async () => {
    await chosen();
    const [usd, dollars] = ['Contractors are paid in USD.', 'We pay every contractor in USD.'];
    near(EUR, usd, dollars);
    await fx.learn([usd]);
    fx.model.relates.set(dollars, { decision: 'corrects', of: EUR });
    let asked = 0;
    fx.model.before.merge = async () => {
      asked += 1;
      if (asked === 2) fx.model.relates.set(dollars, { decision: 'same', of: usd });
    };
    await fx.learn([dollars], { who: fx.bob });
    expect(asked).toBe(2);
    expect(await fx.stored(dollars)).toEqual([]);
    expect(await fx.only(usd)).toMatchObject({ state: null, quotes: 2 });
    expect(await fx.readers(usd)).toEqual(everyone);
  });

  it('it opens again with the rule: a removed one hides nothing', async () => {
    const id = await chosen();
    await fx.learn([EUROS], { who: fx.bob });
    await fx.rule('Anything about deploys', [fx.bob]);
    await fx.removeRule(pay);
    const [mine] = await said(EUROS, id);
    await fx.check(mine?.id as string);
    expect(await fx.readers(EUROS)).toEqual(everyone);
  });
});
