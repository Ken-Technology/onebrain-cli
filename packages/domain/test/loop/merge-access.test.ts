// DEV-32616: a memory the loop learned has its audience from the moment it is written, and the merge
// compares it with what is there by who sees both.
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeRule, runAccessApply } from '../../src/access-rules/index.ts';
import { RulesChanged } from '../../src/loop/audience.ts';
import { runExtraction } from '../../src/loop/extract.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { saveLoopMemory } from '../../src/loop/save.ts';
import { forget } from '../../src/memories/forget.ts';
import { remember } from '../../src/memories/remember.ts';
import { type AccessFixture, accessFixture } from './access-fixture.ts';
import { axisVector } from './helpers.ts';

// The real audit event, with a step a test can put before the first one of a transaction: the last
// moment at which somebody can still switch a rule on under it.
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
const ACME = 'Anything about Acme';
const DANA = 'Dana from Acme joins us in March at 95,000 EUR.';
const EUR = 'Contractors are paid in EUR.';
const USD = 'Contractors are paid in USD.';
const EUROS = 'We pay every contractor in EUR.';
const DEPLOY = 'We deploy on Tuesdays only.';

let fx: AccessFixture;
beforeAll(async () => {
  fx = await accessFixture();
});
afterAll(() => fx?.close());
beforeEach(async () => {
  hook.beforeAudit = null;
  await fx.reset();
});

/** The statements of one topic: near each other for the neighbour search, not the same vector. */
const near = (axis: number, ...texts: string[]) => {
  for (const [i, text] of texts.entries()) fx.vectors.set(text, axisVector(axis, i * 0.1));
};
const pending = (person: string) => ({ keys: [person], state: 'pending', person, live: true });

describe('from a stored session to what three people read', () => {
  it('shows a statement under two rules only to who is in both', async () => {
    const pay = await fx.rule(PAY, [fx.alice, fx.bob]);
    const acme = await fx.rule(ACME, [fx.alice, fx.carol]);
    fx.model.covers.set(DANA, [PAY, ACME]);
    await fx.learn([DANA, DEPLOY], { who: fx.bob });
    expect(await fx.readers(DANA)).toEqual(['alice']);
    expect(await fx.readers(DEPLOY)).toEqual(['alice', 'bob', 'carol']);
    const dana = await fx.only(DANA);
    expect([...(dana.keys ?? [])].sort()).toEqual([pay, acme].sort());
    expect(dana).toMatchObject({ state: 'ruled', person: fx.b });
    expect(dana.dedupe).toBe(await fx.keyOf(DANA, [pay, acme]));
    // Asked, and no rule covers it: no row is left of the check, and its key is what it always was.
    expect(await fx.only(DEPLOY)).toMatchObject({
      keys: [],
      state: null,
      dedupe: await fx.keyOf(DEPLOY, null),
    });
    expect(fx.checks()).toEqual([]);
  });

  it('retires EUR for USD under one rule, for all who saw it', async () => {
    const pay = await fx.rule(PAY, [fx.alice, fx.bob]);
    near(10, EUR, USD);
    fx.model.covers.set(EUR, [PAY]).set(USD, [PAY]);
    fx.model.relates.set(USD, { decision: 'corrects', of: EUR });
    await fx.learn([EUR]);
    expect(await fx.readers(EUR)).toEqual(['alice', 'bob']);
    await fx.learn([USD], { who: fx.bob });
    expect(await fx.readers(EUR)).toEqual([]);
    expect(await fx.readers(USD)).toEqual(['alice', 'bob']);
    const old = await fx.only(EUR);
    expect(old).toMatchObject({ status: 'retired', live: false });
    expect(await fx.only(USD)).toMatchObject({ keys: [pay], supersedes: old.id });
  });

  it('without a rule changes nothing, and asks nothing', async () => {
    near(20, DEPLOY, 'We only deploy on Tuesdays.');
    fx.model.relates.set('We only deploy on Tuesdays.', { decision: 'same', of: DEPLOY });
    await fx.learn([DEPLOY]);
    await fx.learn(['We only deploy on Tuesdays.'], { who: fx.bob });
    expect(await fx.only(DEPLOY)).toMatchObject({ keys: null, state: null, quotes: 2 });
    expect(await fx.stored('We only deploy on Tuesdays.')).toEqual([]);
    expect(await fx.readers(DEPLOY)).toEqual(['alice', 'bob', 'carol']);
    expect(fx.calls('access')).toEqual([]);
    expect(fx.checks()).toEqual([]);
  });
});

describe('a statement nobody decided', () => {
  it('waits with its person, sends one check, and opens by it', async () => {
    await fx.rule(PAY, [fx.bob]);
    fx.model.instead.access = { fail: 'server' };
    await fx.learn([DEPLOY]);
    const waits = await fx.only(DEPLOY);
    expect(waits).toMatchObject(pending(fx.a));
    expect(waits.dedupe).toBe(await fx.keyOf(DEPLOY, [fx.a]));
    expect(fx.checks()).toEqual([waits.id]);
    expect(await fx.readers(DEPLOY)).toEqual(['alice']);
    fx.model.instead = {};
    expect(await fx.check(waits.id)).toEqual({ decided: 1, waiting: false });
    expect(await fx.readers(DEPLOY)).toEqual(['alice', 'bob', 'carol']);
  });

  it('shows to no one when nobody is known to have said it', async () => {
    await fx.rule(PAY, [fx.bob]);
    fx.model.instead.access = { fail: 'server' };
    const job = await fx.session([DEPLOY]);
    await fx.sql`update source_items set captured_by = null where id = ${job.sourceId}`;
    await runExtraction(fx.deps, job);
    await mergeExtraction(fx.deps, job);
    expect(await fx.readers(DEPLOY)).toEqual([]);
    expect(await fx.only(DEPLOY)).toMatchObject({ state: 'pending', person: null });
  });

  it('is unsure when the model was, and is not asked about again', async () => {
    await fx.rule(PAY, [fx.bob]);
    fx.model.covers.set(DEPLOY, 'unsure');
    await fx.learn([DEPLOY]);
    const memory = await fx.only(DEPLOY);
    expect(memory).toMatchObject({ keys: [fx.a], state: 'unsure', person: fx.a });
    expect(fx.checks()).toEqual([]);
    expect(await fx.check(memory.id)).toEqual({ decided: 0, waiting: false });
    expect(fx.calls('access')).toHaveLength(1);
  });

  it('is one stored before there were judgements, once a rule is active', async () => {
    const job = await fx.session([DEPLOY]);
    await runExtraction(fx.deps, job);
    await fx.rule(PAY, [fx.bob]);
    await mergeExtraction(fx.deps, job);
    const memory = await fx.only(DEPLOY);
    expect(memory).toMatchObject(pending(fx.a));
    expect(fx.checks()).toEqual([memory.id]);
    expect(fx.calls('access')).toEqual([]);
  });
});

describe('the rules changed since the statement was judged', () => {
  /** A session of Alice's that says `text`, judged; `change`; then merged. */
  const judged = async (text: string, change: () => Promise<unknown>) => {
    const job = await fx.session([text]);
    await runExtraction(fx.deps, job);
    await change();
    await mergeExtraction(fx.deps, job);
    return fx.only(text);
  };

  it('leaves out a rule that is gone', async () => {
    const pay = await fx.rule(PAY, [fx.bob]);
    const acme = await fx.rule(ACME, [fx.bob]);
    fx.model.covers.set(DANA, [PAY, ACME]).set(EUR, [PAY]);
    const dana = await judged(DANA, () => fx.removeRule(pay));
    expect(dana).toMatchObject({ keys: [acme], state: 'ruled', rules: [acme] });
    expect(dana.dedupe).toBe(await fx.keyOf(DANA, [acme]));
    const last = await judged(EUR, () => fx.removeRule(acme));
    expect(last).toMatchObject({ keys: null, state: null });
    expect(await fx.readers(EUR)).toEqual(['alice', 'bob', 'carol']);
    expect(fx.checks()).toEqual([]);
  });

  it.each(['new', 'reworded', 'unsure under one that is gone'])(
    'waits for one check: %s',
    async (what) => {
      const pay = await fx.rule(PAY, [fx.bob]);
      const acme = await fx.rule(ACME, [fx.bob]);
      if (what.startsWith('unsure')) fx.model.covers.set(DEPLOY, 'unsure');
      const memory = await judged(DEPLOY, () => {
        if (what === 'new') return fx.rule('Anything about deploys', [fx.bob]);
        return what === 'reworded' ? fx.reword(pay) : fx.removeRule(acme);
      });
      expect(memory).toMatchObject(pending(fx.a));
      expect(fx.checks()).toEqual([memory.id]);
      expect(await fx.readers(DEPLOY)).toEqual(['alice']);
    },
  );

  it.each([
    ['the check of its statement', 'access'],
    ['the comparison with what is there', 'merge'],
  ])('waits for a rule that was switched on during %s', async (_when, call) => {
    await fx.rule(PAY, [fx.bob]);
    near(30, EUROS, DEPLOY);
    await fx.learn([EUROS]);
    fx.sent.length = 0;
    fx.model.before[call] = async () => {
      fx.model.before = {};
      await fx.rule('Anything about deploys', [fx.bob]);
    };
    await fx.learn([DEPLOY]);
    const memory = await fx.only(DEPLOY);
    expect(memory).toMatchObject(pending(fx.a));
    expect(fx.checks()).toEqual([memory.id]);
  });

  it.each([true, false])(
    'waits for a rule that was switched on while the merge wrote (another one before: %s)',
    async (ruled) => {
      if (ruled) await fx.rule(PAY, [fx.bob]);
      const memory = await judged(DEPLOY, async () => {
        hook.beforeAudit = () => fx.rule('Anything about deploys', [fx.bob]);
      });
      expect(hook.beforeAudit).toBeNull();
      expect(memory).toMatchObject({ ...pending(fx.a), dedupe: await fx.keyOf(DEPLOY, [fx.a]) });
      expect(await fx.readers(DEPLOY)).toEqual(['alice']);
      expect(fx.checks()).toEqual([memory.id]);
      const events = await fx.sql`
        select 1 from audit_events where action = 'loop.merge' and resource_id = ${memory.id}`;
      expect(events).toHaveLength(1);
    },
  );

  /** Removes the rule while the merge writes: the removal waits for it, so the merge's rules stand. */
  const removedUnder = async (text: string, ruleId: string) => {
    let removal: Promise<unknown> | undefined;
    let early = false;
    const memory = await judged(text, async () => {
      hook.beforeAudit = async () => {
        removal = removeRule(fx.ctx, fx.carol, ruleId).then(() => {
          early = true;
        });
        const waits = () => fx.sql`
          select 1 from pg_locks where locktype = 'advisory' and not granted
             and database = (select oid from pg_database where datname = current_database())`;
        while (!early && (await waits()).length === 0) {
          await new Promise((done) => setTimeout(done, 5));
        }
        expect(early).toBe(false);
      };
    });
    expect(hook.beforeAudit).toBeNull();
    await removal;
    return memory;
  };

  it('holds up the removal of a rule until it has written, and the key that is left keeps nobody out', async () => {
    const pay = await fx.rule(PAY, [fx.alice]);
    const acme = await fx.rule(ACME, [fx.bob]);
    fx.model.covers.set(DANA, [PAY, ACME]);
    const dana = await removedUnder(DANA, pay);
    expect(dana).toMatchObject({ state: 'ruled' });
    expect([...(dana.keys ?? [])].sort()).toEqual([pay, acme].sort());
    expect(await fx.readers(DANA)).toEqual(['bob']);
  });

  it('is asked about again when a rule was removed while it wrote', async () => {
    await fx.rule(PAY, [fx.bob]);
    const acme = await fx.rule(ACME, [fx.bob]);
    fx.model.covers.set(DEPLOY, 'unsure');
    // The merge went by both rules: neither was gone when it committed.
    const memory = await removedUnder(DEPLOY, acme);
    expect(memory).toMatchObject({ keys: [fx.a], state: 'unsure' });
    // The removal's own job sends it to the check.
    expect(await runAccessApply(fx.deps, fx.kenso, acme)).toBe('done');
    expect(fx.checks()).toEqual([memory.id]);
    fx.model.covers.clear();
    expect(await fx.check(memory.id)).toEqual({ decided: 1, waiting: false });
    expect(await fx.readers(DEPLOY)).toEqual(['alice', 'bob', 'carol']);
  });
});

describe('merging with what is there', () => {
  /** EUR for `first`, then USD or the same fact for `second`, as the table of the brief has them. */
  const pair = async (
    decision: 'same' | 'corrects',
    first: string[],
    second: string[],
    options: { olderBy?: number } = {},
  ) => {
    const text = decision === 'same' ? EUROS : USD;
    near(40, EUR, text);
    fx.model.covers.set(EUR, first).set(text, second);
    fx.model.relates.set(text, { decision, of: EUR });
    await fx.learn([EUR]);
    await fx.learn([text], { who: fx.bob, ...options });
    return { old: await fx.only(EUR), fresh: (await fx.stored(text))[0], links: await fx.links() };
  };
  beforeEach(async () => {
    await fx.rule(PAY, [fx.alice, fx.bob]);
    await fx.rule(ACME, [fx.alice, fx.carol]);
  });

  it('the same fact for the same people: one memory, one quote more', async () => {
    const { old, fresh } = await pair('same', [PAY], [PAY]);
    expect(fresh).toBeUndefined();
    expect(old).toMatchObject({ live: true, quotes: 2 });
  });

  it.each([
    ['fewer', [], [PAY]],
    ['more', [PAY], []],
    ['other', [PAY], [ACME]],
  ])('the same fact for %s people: both stay, each with its own quote', async (_who, a, b) => {
    const { old, fresh, links } = await pair('same', a, b);
    expect(old).toMatchObject({ live: true, quotes: 1 });
    expect(fresh).toMatchObject({ live: true, quotes: 1, supersedes: null });
    expect(links).toEqual([]);
  });

  it.each([
    ['the same', [PAY], [PAY]],
    ['more', [PAY], []],
    ['more, of two rules', [PAY, ACME], [ACME]],
  ])('a correction for %s people retires the old one', async (_who, a, b) => {
    const { old, fresh, links } = await pair('corrects', a, b);
    expect(old).toMatchObject({ status: 'retired', live: false });
    expect(fresh).toMatchObject({ live: true, supersedes: old.id });
    expect(links).toEqual([]);
  });

  it.each([
    ['fewer', [], [PAY]],
    ['other', [PAY], [ACME]],
  ])('a correction for %s people leaves both, linked', async (_who, a, b) => {
    const { old, fresh, links } = await pair('corrects', a, b);
    expect(old).toMatchObject({ status: 'unreviewed', live: true });
    expect(fresh).toMatchObject({ status: 'unreviewed', live: true, supersedes: null });
    expect(links).toEqual([{ type: 'contradicts', ids: [old.id, fresh?.id].sort() }]);
  });

  it('an older statement ends for a newer one only when its own readers see that one', async () => {
    const same = await pair('corrects', [PAY], [PAY], { olderBy: 600 });
    expect(same.old).toMatchObject({ live: true });
    expect(same.fresh).toMatchObject({ status: 'retired', live: false });
    await fx.sql`delete from memories`;
    const more = await pair('corrects', [PAY], [], { olderBy: 600 });
    expect(more.old).toMatchObject({ live: true });
    expect(more.fresh).toMatchObject({ live: true });
    expect(more.links).toHaveLength(1);
  });

  it('five hidden neighbours do not take the place of the one its readers see', async () => {
    const hidden = Array.from({ length: 5 }, (_, i) => `Contractor ${i} is paid in EUR.`);
    near(50, EUROS, ...hidden, EUR);
    for (const text of hidden) fx.model.covers.set(text, [PAY]);
    for (const text of [...hidden, EUR]) await fx.learn([text]);
    fx.model.relates.set(EUROS, { decision: 'same', of: EUR });
    await fx.learn([EUROS]);
    expect(await fx.stored(EUROS)).toEqual([]);
    expect(await fx.only(EUR)).toMatchObject({ quotes: 2 });
  });

  // Both have Alice's key alone. The check may open the one that waits, with what was put into it.
  it.each([
    ['a waiting memory', 'server', 'unsure'],
    ['an unsure memory', 'unsure', 'server'],
  ])('keeps the same fact apart from %s when it does not wait like it', async (_what, ...how) => {
    near(65, EUR, EUROS);
    fx.model.relates.set(EUROS, { decision: 'same', of: EUR });
    for (const [i, text] of [EUR, EUROS].entries()) {
      fx.model.instead.access = how[i] === 'server' ? { fail: 'server' } : undefined;
      fx.model.covers.set(text, 'unsure');
      await fx.learn([text]);
    }
    const states = { server: 'pending', unsure: 'unsure' };
    const [first, second] = how.map((one) => states[one as keyof typeof states]);
    expect(await fx.only(EUR)).toMatchObject({ keys: [fx.a], state: first, quotes: 1 });
    expect(await fx.only(EUROS)).toMatchObject({ keys: [fx.a], state: second, quotes: 1 });
  });

  it('adds a quote to a memory that waits when the statement waits too', async () => {
    near(67, EUR, EUROS);
    fx.model.relates.set(EUROS, { decision: 'same', of: EUR });
    fx.model.instead.access = { fail: 'server' };
    await fx.learn([EUR]);
    await fx.learn([EUROS]);
    expect(await fx.stored(EUROS)).toEqual([]);
    expect(await fx.only(EUR)).toMatchObject({ state: 'pending', quotes: 2 });
  });

  it('takes a memory of a rule that is gone for the open one it is', async () => {
    near(60, EUR, EUROS);
    const old = await fx.rule('Money', [fx.bob]);
    fx.model.covers.set(EUR, ['Money']);
    await fx.learn([EUR]);
    await fx.removeRule(old);
    fx.model.relates.set(EUROS, { decision: 'same', of: EUR });
    await fx.learn([EUROS]);
    expect(await fx.stored(EUROS)).toEqual([]);
    expect(await fx.only(EUR)).toMatchObject({ keys: [old], quotes: 2 });
  });

  it('opens beside a save in the same words that still waits, and the check joins them', async () => {
    const { memory } = await remember(fx.ctx, fx.bob, { text: DEPLOY, folder: 'clients/acme' });
    expect(await fx.only(DEPLOY)).toMatchObject(pending(fx.b));
    expect(fx.checks()).toEqual([memory.id]);
    await fx.learn([DEPLOY]);
    const [saved, learned] = await fx.stored(DEPLOY);
    expect(saved).toMatchObject({ ...pending(fx.b), id: memory.id, quotes: 0 });
    expect(learned).toMatchObject({ keys: [], state: null, live: true });
    expect(await fx.readers(DEPLOY)).toEqual(['alice', 'bob', 'carol']);
    expect(await fx.check(memory.id)).toEqual({ decided: 1, waiting: false });
    const live = (await fx.stored(DEPLOY)).filter((one) => one.live);
    expect(live).toMatchObject([{ id: learned?.id, keys: [], quotes: 2 }]);
  });

  it('waits while a save that waits holds the key of an open one, and the check joins them', async () => {
    const { memory } = await remember(fx.ctx, fx.bob, { text: DEPLOY, folder: 'clients/acme' });
    // As a save has it that ran while the first rule was switched on.
    const open = await fx.keyOf(DEPLOY, null);
    await fx.sql`update memories set dedupe_key = ${open} where id = ${memory.id}`;
    fx.sent.length = 0;
    await fx.learn([DEPLOY]);
    const [saved, learned] = await fx.stored(DEPLOY);
    expect(saved).toMatchObject({ ...pending(fx.b), id: memory.id, quotes: 0 });
    expect(learned).toMatchObject(pending(fx.a));
    expect(fx.checks()).toEqual([learned?.id]);
    expect(await fx.check(memory.id)).toEqual({ decided: 2, waiting: false });
    const live = (await fx.stored(DEPLOY)).filter((one) => one.live);
    expect(live).toMatchObject([{ id: memory.id, keys: [], quotes: 1 }]);
  });

  it('says the same words once for the same people, and again for others', async () => {
    fx.model.covers.set(EUR, [PAY]);
    await fx.learn([EUR]);
    await fx.learn([EUR], { who: fx.bob });
    expect(await fx.only(EUR)).toMatchObject({ quotes: 2 });
    fx.model.covers.set(EUR, [ACME]);
    await fx.learn([EUR]);
    expect((await fx.stored(EUR)).map((one) => one.quotes)).toEqual([2, 1]);
  });

  it('leaves a private session as it was: no keys, no check, one place', async () => {
    near(70, EUR, EUROS);
    fx.model.covers.set(EUR, [PAY]);
    fx.model.relates.set(EUROS, { decision: 'same', of: EUR });
    await fx.learn([EUR], { private: true });
    await fx.learn([EUROS], { private: true });
    expect(await fx.only(EUR)).toMatchObject({ keys: null, state: null, quotes: 2 });
    expect(fx.calls('access')).toEqual([]);
    expect(fx.checks()).toEqual([]);
  });
});

describe('a forgotten memory does not come back', () => {
  const again = [
    ['in other words', EUROS],
    ['in the same words', EUR],
  ] as const;

  it.each(again)('one its person forgot while it waited, %s', async (_how, text) => {
    await fx.rule(PAY, [fx.bob]);
    near(80, EUR, EUROS);
    fx.model.instead.access = { fail: 'server' };
    await fx.learn([EUR]);
    const waits = await fx.only(EUR);
    await forget(fx.ctx, fx.alice, { id: waits.id, reason: 'Not true' });
    const { sourceId } = await fx.learn([text]);
    // Nor once the model answers: covered by a rule, or by none.
    fx.model.instead = {};
    await fx.learn([text]);
    fx.model.covers.set(text, [PAY]);
    await fx.learn([text]);
    const all = [...(await fx.stored(EUR)), ...(await fx.stored(EUROS))];
    expect(all.filter((one) => one.live)).toEqual([]);
    const [dropped] = await fx.sql`
      select detail->>'droppedForgotten' as n from audit_events
       where action = 'loop.merge.drop' and resource_id = ${sourceId}`;
    expect(dropped?.n).toBe('1');
  });

  it.each(again)('one forgotten under a rule, judged before the merge, %s', async (_how, text) => {
    await fx.rule(PAY, [fx.bob]);
    near(90, EUR, EUROS);
    fx.model.covers.set(EUR, [PAY]).set(EUROS, [PAY]);
    await fx.learn([EUR]);
    await forget(fx.ctx, fx.bob, { id: (await fx.only(EUR)).id, reason: 'Not true' });
    await fx.learn([text]);
    const all = [...(await fx.stored(EUR)), ...(await fx.stored(EUROS))];
    expect(all.filter((one) => one.live)).toEqual([]);
  });

  it.each([
    ['before', true],
    ['after', false],
  ])('one forgotten under a rule, chunked %s the check that decides', async (_when, first) => {
    const pay = await fx.rule(PAY, [fx.bob]);
    near(100, EUR, EUROS);
    fx.model.covers.set(EUR, [PAY]).set(EUROS, [PAY]);
    await fx.learn([EUR]);
    await forget(fx.ctx, fx.bob, { id: (await fx.only(EUR)).id, reason: 'Not true' });
    fx.model.instead.access = { fail: 'server' };
    const job = await fx.session([EUROS]);
    await runExtraction(fx.deps, job);
    await mergeExtraction(fx.deps, job);
    // Alice is not told of the forget: what she said waits with her until the rule is known to cover it.
    const waits = await fx.only(EUROS);
    expect(waits).toMatchObject(pending(fx.a));
    if (first) await fx.chunk();
    fx.model.instead = {};
    await fx.check(waits.id);
    if (!first) await fx.chunk();
    expect(await fx.only(EUROS)).toMatchObject({ keys: [pay], status: 'retired', live: false });
  });

  it('but one whose readers a person chose stays, whatever a later rule adds', async () => {
    const pay = await fx.rule(PAY, [fx.bob]);
    near(105, EUR, EUROS);
    fx.model.covers.set(EUR, [PAY]).set(EUROS, [ACME]);
    await fx.learn([EUR]);
    await forget(fx.ctx, fx.bob, { id: (await fx.only(EUR)).id, reason: 'Not true' });
    fx.model.instead.access = { fail: 'server' };
    await fx.learn([EUROS]);
    const { id } = await fx.only(EUROS);
    await fx.sql`update memories set access_keys = array[${pay}]::uuid[] where id = ${id}`;
    await fx.sql`update memory_access set state = 'overruled', rule_ids = array[${pay}]::uuid[],
                   overruled_rules = array[${pay}]::uuid[] where memory_id = ${id}`;
    const acme = await fx.rule(ACME, [fx.bob]);
    fx.model.instead = {};
    expect(await fx.check(id)).toEqual({ decided: 1, waiting: false });
    expect(await fx.only(EUROS)).toMatchObject({ keys: [pay, acme], live: true });
  });

  it('one forgotten under a rule that is gone since', async () => {
    const pay = await fx.rule(PAY, [fx.bob]);
    near(110, EUR, EUROS);
    fx.model.covers.set(EUR, [PAY]);
    await fx.learn([EUR]);
    await forget(fx.ctx, fx.bob, { id: (await fx.only(EUR)).id, reason: 'Not true' });
    await fx.removeRule(pay);
    await fx.learn([EUROS]);
    expect(await fx.stored(EUROS)).toEqual([]);
  });

  it("not one somebody else forgot that this person's words cannot tell of", async () => {
    await fx.rule(PAY, [fx.bob]);
    near(120, EUR, EUROS);
    fx.model.instead.access = { fail: 'server' };
    await fx.learn([EUR], { who: fx.bob });
    await forget(fx.ctx, fx.bob, { id: (await fx.only(EUR)).id, reason: 'Not true' });
    await fx.learn([EUROS]);
    expect(await fx.only(EUROS)).toMatchObject(pending(fx.a));
  });

  // On purpose: dropping what Bob says himself would tell him of a forget he may not know of.
  it('but one its person forgot while it waited stays when somebody else says it', async () => {
    await fx.rule(PAY, [fx.bob]);
    fx.model.instead.access = { fail: 'server' };
    await fx.learn([EUR]);
    await forget(fx.ctx, fx.alice, { id: (await fx.only(EUR)).id, reason: 'Not true' });
    fx.model.instead = {};
    await fx.learn([EUR], { who: fx.bob });
    expect(await fx.stored(EUR)).toMatchObject([
      { keys: [fx.a], status: 'retired', live: false },
      { keys: [], live: true },
    ]);
    expect(await fx.readers(EUR)).toEqual(['alice', 'bob', 'carol']);
  });
});

it('writes keys, dedupe key and memory_access row in the transaction of the memory', async () => {
  const pay = await fx.rule(PAY, [fx.bob]);
  fx.model.covers.set(EUR, [PAY]);
  // Before its audit event the memory is written and not committed: nobody else sees any of it.
  const seen: unknown[] = [];
  hook.beforeAudit = async () => {
    seen.push(await fx.stored(EUR));
  };
  await fx.learn([EUR]);
  expect(seen).toEqual([[]]);
  const memory = await fx.only(EUR);
  expect(memory).toMatchObject({ keys: [pay], state: 'ruled', rules: [pay], person: fx.a });
  const rows = await withLoop(fx.deps.db, fx.kenso, (tx) =>
    tx.execute(sql`
      select m.xmin::text = a.xmin::text as same from memories m
        join memory_access a on a.memory_id = m.id where m.id = ${memory.id}`),
  );
  expect(rows).toEqual([{ same: true }]);
});

it('writes nothing when the trigger gives the memory other keys than the rules it was judged by', async () => {
  const { sourceId } = await fx.session([EUR]);
  // Judged with no rule active: open. One is by the time of the insert, so the memory would wait.
  await fx.rule(PAY, [fx.bob]);
  const save = withLoop(fx.deps.db, fx.kenso, (tx, agentId) =>
    saveLoopMemory(tx, fx.deps, agentId, {
      text: EUR,
      kind: 'fact',
      folderNodeId: fx.folderId,
      ownerPrincipalId: null,
      sourceItemId: sourceId,
      quote: EUR,
      access: { keys: null, state: 'decided', person: fx.a },
    }),
  );
  await expect(save).rejects.toThrow(RulesChanged);
  expect(await fx.stored(EUR)).toEqual([]);
});
