// DEV-32615: the job that decides who may see a memory that waits, with the model scripted.
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { checkMemoryAccess, overruleMemory } from '../../src/access-rules/index.ts';
import { accessPrompt } from '../../src/loop/prompts/access.ts';
import { reportOutcome } from '../../src/models/chain.ts';
import { answer, type CheckFixture, checkFixture, entry } from './check-fixture.ts';

let fx: CheckFixture;
let provider: CheckFixture['deps']['provider'];
let db: CheckFixture['deps']['db'];
beforeAll(async () => {
  fx = await checkFixture();
  ({ provider, db } = fx.deps);
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.sql`delete from memories`;
  await fx.sql`delete from access_rules`;
  await fx.sql`delete from model_usage`;
  await fx.sql`update loop_settings set enabled = true, paused_reason = null, endpoint = 'fake'`;
  Object.assign(fx.deps, { provider, db });
  fx.provider.script([]);
  fx.provider.calls.length = 0;
  fx.sent.length = 0;
});

const check = (id: string) => checkMemoryAccess(fx.deps, fx.kenso, id);
const waits = { state: 'pending', status: 'unreviewed' };
/** Until a transaction of the check waits for a row another one holds. */
const somebodyWaits = () =>
  expect
    .poll(
      async () =>
        (
          await fx.sql`
            select 1 from pg_stat_activity
             where datname = current_database() and wait_event = 'transactionid'`
        ).length,
      { timeout: 10_000 },
    )
    .toBe(1);

describe('a decision', () => {
  it('covered, not covered, two rules and unsure, from one metered call for each half of the rules', async () => {
    const pay = await fx.rule('What people are paid');
    const acme = await fx.rule('Anything about Acme');
    const texts = ['Bo earns 90k', 'Lunch is at noon', 'Acme pays Bo 90k', 'Bo and money'];
    const ids: string[] = [];
    for (const text of texts) ids.push(await fx.memory(text));
    fx.provider.script([
      answer(entry(1, [1]), entry(2, []), entry(3, [1]), entry(4, [], true)), // what people are paid
      answer(entry(1, []), entry(2, []), entry(3, [1]), entry(4, [])), // Acme
    ]);

    expect(await check(ids[0] as string)).toEqual({ decided: 4, waiting: false });
    const expected = [[pay], [], [pay, acme], [fx.a]];
    const states = ['ruled', null, 'ruled', 'unsure'];
    for (const [i, id] of ids.entries()) {
      const row = await fx.read(id);
      expect([...(row.keys ?? [])].sort()).toEqual([...(expected[i] as string[])].sort());
      expect(row.state).toBe(states[i]);
      // The dedupe key names the new readers, so the same words for others are another memory.
      expect(row.key).toBe(await fx.keyOf(texts[i] as string, expected[i] as string[]));
      expect(await fx.events('memory.access', id)).toHaveLength(1);
    }
    expect(await fx.events('memory.access', ids[2] as string)).toEqual([
      { state: 'ruled', ruleIds: [pay, acme] },
    ]);
    expect(fx.calls()).toHaveLength(2);
    expect(await fx.sql`select job_kind, count(*)::int as n from model_usage group by 1`).toEqual([
      { job_kind: 'access', n: 2 },
    ]);
  });

  it('takes the 19 that wait next along, and no memory from before the one it names', async () => {
    await fx.rule('What people are paid');
    const ids: string[] = [];
    for (let i = 0; i < 23; i += 1) ids.push(await fx.memory(`Fact ${i}`));
    fx.provider.script([answer(...ids.slice(1, 21).map((_, i) => entry(i + 1, [])))]);
    expect(await check(ids[1] as string)).toEqual({ decided: 20, waiting: false });
    const left = await fx.sql`select memory_id as id from memory_access order by created_at`;
    expect(left.map((row) => row.id)).toEqual([ids[0], ids[21], ids[22]]);
  });

  it('reads long memories in more than one call', async () => {
    await fx.rule('What people are paid');
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) ids.push(await fx.memory(`${i}${'x'.repeat(19_000)}`));
    fx.provider.script([answer(entry(1, []), entry(2, []))]);
    expect(await check(ids[0] as string)).toEqual({ decided: 2, waiting: true });
    expect(await fx.read(ids[2] as string)).toMatchObject({ ...waits, attempts: 0 });
  });

  it('asks nothing about a memory that is decided, private, or not there', async () => {
    const pay = await fx.rule('What people are paid');
    const ruled = await fx.memory('Bo earns 90k', { keys: [pay] });
    const own = await fx.memory('My own note', { private: true, keys: null });
    const before = await fx.memory('From before the rules', { keys: null });
    for (const id of [ruled, own, before, fx.a]) {
      expect(await check(id)).toEqual({ decided: 0, waiting: false });
    }
    expect(fx.calls()).toHaveLength(0);
    expect((await fx.read(before)).keys).toBeNull();
  });
});

describe('a wait costs no try', () => {
  it('at the cap, with no endpoint, with the loop off, and with the model down', async () => {
    await fx.rule('What people are paid');
    const id = await fx.memory('Bo earns 90k');
    const still = async () => {
      expect(await check(id)).toEqual({ decided: 0, waiting: true });
      expect(await fx.read(id)).toMatchObject({ ...waits, keys: [fx.a], attempts: 0 });
    };
    await fx.spend(500);
    await still();
    await fx.sql`delete from model_usage`;
    const key = process.env.FAKE_MODEL_KEY;
    process.env.FAKE_MODEL_KEY = '';
    await still();
    process.env.FAKE_MODEL_KEY = key;
    await fx.sql`update loop_settings set enabled = false`;
    await still();
    await fx.sql`update loop_settings set enabled = true, paused_reason = null`;
    expect(fx.calls()).toHaveLength(0);
    fx.provider.script([{ fail: 'server' }]);
    await still();
    expect(fx.calls()).toHaveLength(1);
    expect(fx.sent).toEqual([]); // nothing queues itself again: the tick does
  });
});

describe('an endpoint the server keeps for the rules (MODEL_ACCESS_RULES)', () => {
  const asked: string[] = [];
  let env: CheckFixture['deps']['env'];
  beforeEach(() => {
    ({ env } = fx.deps);
    asked.length = 0;
    fx.deps.env = { ...env, MODEL_ACCESS_RULES: ['fake-two'] };
    fx.deps.provider = (endpoint, key) => {
      asked.push(endpoint.name);
      return provider(endpoint, key);
    };
  });
  afterEach(() => {
    fx.deps.env = env;
    for (const name of ['fake', 'fake-two']) reportOutcome(name, fx.kenso, true); // none rests on
  });
  const paused = async () =>
    (await fx.sql`select paused_reason from loop_settings`).map((row) => row.paused_reason);

  it('is asked for a workspace on the default chain, and for one that chose an entry on the server key', async () => {
    const pay = await fx.rule('What people are paid');
    const [one, two] = [await fx.memory('Bo earns 90k'), await fx.memory('Al earns 80k')];
    fx.provider.script([answer(entry(1, [1]), entry(2, [1]))]);
    await fx.sql`update loop_settings set endpoint = null`;
    expect(await check(one)).toEqual({ decided: 2, waiting: false });
    expect((await fx.read(two)).keys).toEqual([pay]);
    expect(asked).toEqual(['fake-two']);
    expect(await fx.sql`select endpoint from model_usage`).toEqual([{ endpoint: 'fake-two' }]);

    await fx.sql`update loop_settings set endpoint = 'fake'`;
    fx.provider.script([answer(entry(1, []))]);
    await check(await fx.memory('Lunch is at noon'));
    expect(asked).toEqual(['fake-two', 'fake-two']); // with a key of its own: call.test.ts
  });

  it('is asked also while the default chain has no key', async () => {
    await fx.rule('What people are paid');
    const id = await fx.memory('Lunch is at noon');
    await fx.sql`update loop_settings set endpoint = null`;
    fx.deps.env = {
      ...fx.deps.env,
      MODEL_ENDPOINTS: env.MODEL_ENDPOINTS.map((one) =>
        one.name === 'fake' ? { ...one, keyEnv: 'ONEBRAIN_TEST_NO_KEY' } : one,
      ),
    };
    fx.provider.script([answer(entry(1, []))]);
    expect(await check(id)).toEqual({ decided: 1, waiting: false });
    expect(asked).toEqual(['fake-two']);
    expect(await paused()).toEqual([null]);
  });

  it('is waited for while it is down: no other is asked, no try is spent, the loop goes on', async () => {
    await fx.rule('What people are paid');
    const id = await fx.memory('Bo earns 90k');
    await fx.sql`update loop_settings set endpoint = null`;
    // Four failures: after three it rests, and then nothing is asked at all.
    fx.provider.script(Array(4).fill({ fail: 'server' }));
    for (let i = 0; i < 4; i += 1) {
      expect(await check(id)).toEqual({ decided: 0, waiting: true });
    }
    expect(asked).toEqual(['fake-two', 'fake-two', 'fake-two']);
    expect(await fx.read(id)).toMatchObject({ ...waits, keys: [fx.a], attempts: 0 });
    expect(await paused()).toEqual([null]);
  });

  it('with two names both are asked about every rule, and a rule counts when either names it', async () => {
    fx.deps.env = { ...env, MODEL_ACCESS_RULES: ['fake-two', 'fake'] };
    const [pay, acme] = [await fx.rule('What people are paid'), await fx.rule('About Acme')];
    const id = await fx.memory('Acme pays Bo 90k');
    fx.provider.script([answer(entry(1, [2])), answer(entry(1, [1]))]);
    expect(await check(id)).toEqual({ decided: 1, waiting: false });
    expect([...((await fx.read(id)).keys ?? [])].sort()).toEqual([pay, acme].sort());
    expect(asked).toEqual(['fake-two', 'fake']);
  });

  it('with two names the check waits while one of them is down, whatever the other says', async () => {
    fx.deps.env = { ...env, MODEL_ACCESS_RULES: ['fake-two', 'fake'] };
    await fx.rule('What people are paid');
    const id = await fx.memory('Bo earns 90k');
    fx.provider.script(
      Array(3)
        .fill([answer(entry(1, [])), { fail: 'server' }])
        .flat(),
    );
    for (let i = 0; i < 4; i += 1) {
      expect(await check(id)).toEqual({ decided: 0, waiting: true });
    }
    // The fourth time the second rests: then the first is not paid for an answer that decides nothing.
    expect(asked).toEqual(Array(3).fill(['fake-two', 'fake']).flat());
    expect(await fx.read(id)).toMatchObject({ ...waits, keys: [fx.a], attempts: 0 });
  });
});

describe('the rules change while the model is asked', () => {
  it('judges again with the new wording, and writes what that says', async () => {
    const pay = await fx.rule('What people are paid');
    const id = await fx.memory('Bo earns 90k');
    let changed = false;
    fx.whileAsked(async () => {
      if (changed) return;
      changed = true;
      await fx.sql`update access_rules set version = version + 1 where id = ${pay}`;
    });
    fx.provider.script([answer(entry(1, [])), answer(entry(1, [1]))]);
    expect(await check(id)).toEqual({ decided: 1, waiting: false });
    expect(await fx.read(id)).toMatchObject({ keys: [pay], state: 'ruled' });
    expect(fx.calls()).toHaveLength(2);
  });

  it('leaves it pending after it asked three times when they never hold still', async () => {
    await fx.rule('What people are paid');
    const id = await fx.memory('Bo earns 90k');
    let n = 0;
    fx.whileAsked(() => fx.laterRule(`One rule more, ${n++}`)); // another set of rules each time
    fx.provider.script(Array.from({ length: 5 }, () => answer(entry(1, []))));
    expect(await check(id)).toEqual({ decided: 0, waiting: true });
    expect(await fx.read(id)).toMatchObject({ ...waits, keys: [fx.a], attempts: 0 });
    expect(fx.calls()).toHaveLength(5); // one rule, and two times both halves of more
  });

  it('never opens a memory by an answer that did not see the first rule', async () => {
    await fx.rule('What people are paid');
    const id = await fx.memory('Bo earns 90k');
    await fx.removeRules();
    // No rule, so no call: the rule comes after the state, the ids and the texts were read.
    fx.beforeTransaction(4, () => fx.laterRule('Pay, once more'));
    fx.provider.script([answer(entry(1, [1]))]);
    expect(await check(id)).toEqual({ decided: 1, waiting: false });
    expect((await fx.read(id)).state).toBe('ruled');
  });
});

describe('somebody else decides about a memory of the batch before its text is read', () => {
  const texts = ['Bo earns 90k at Acme', 'Al earns 80k'] as const;

  it.each([0, 1])('a person, about number %i: the other is asked about every rule', async (at) => {
    const pay = await fx.rule('What people are paid');
    const acme = await fx.rule('Anything about Acme');
    const ids = [await fx.memory(texts[0]), await fx.memory(texts[1])] as const;
    const [chosen, other] = [ids[at] as string, ids[1 - at] as string];
    fx.beforeTransaction(3, () => fx.overrule(chosen, [pay])); // after the state and the ids
    const { key } = await fx.read(chosen);
    fx.provider.script([answer(entry(1, [1])), answer(entry(1, []))]);

    expect(await check(ids[0])).toEqual({ decided: 1, waiting: true });
    expect(await fx.read(other)).toMatchObject({ keys: [pay], state: 'ruled' });
    expect(await fx.read(chosen)).toMatchObject({ keys: [], state: 'overruled', key });
    const rules = [
      { id: pay, version: 1, sentence: 'What people are paid' },
      { id: acme, version: 1, sentence: 'Anything about Acme' },
    ];
    const asked = rules.map((rule) => accessPrompt([rule], [texts[1 - at] as string]));
    expect(fx.calls()).toMatchObject(
      asked.map(({ system, user }) => ({ system, messages: [{ role: 'user', content: user }] })),
    );
  });

  it('another job: it is not asked about once more', async () => {
    const pay = await fx.rule('What people are paid');
    const id = await fx.memory(texts[0]);
    fx.beforeTransaction(3, async () => {
      await fx.sql`update memories set access_keys = ${[pay]}::uuid[] where id = ${id}`;
      await fx.sql`update memory_access set state = 'ruled' where memory_id = ${id}`;
    });
    fx.provider.script([answer(entry(1, []))]);
    await check(id);
    expect(fx.calls()).toHaveLength(0);
    expect(await fx.read(id)).toMatchObject({ keys: [pay], state: 'ruled' });
  });
});

it.each([
  ['folder', sql`folder_node_id = (select id from nodes where path = 'clients')`],
  ['readers', sql`access_keys = array[author_principal_id]`],
  ['dedupe key', sql`dedupe_key = 'another'`],
])('writes nothing when its %s changed while it waited for the lock', async (_what, change) => {
  await fx.rule('What people are paid');
  const id = await fx.memory('Lunch is at noon');
  fx.provider.script([answer(entry(1, []))]);
  let running: ReturnType<typeof check> | undefined;
  await fx.admin.transaction(async (tx) => {
    await tx.execute(sql`update memories set ${change} where id = ${id}`);
    running = check(id);
    await somebodyWaits();
  });
  const changed = await fx.read(id);
  expect(await running).toEqual({ decided: 0, waiting: true });
  expect(await fx.read(id)).toEqual(changed);
  expect(changed).toMatchObject({ ...waits, attempts: 0 });
  expect(await fx.events('memory.access', id)).toEqual([]);
});

describe('an answer that cannot be used', () => {
  it('costs one of five tries, then the memory is unsure and left alone', async () => {
    await fx.rule('What people are paid');
    const id = await fx.memory('Bo earns 90k');
    const useless = [{ text: 'no' }, answer(), answer(entry(1, [9])), { text: '{' }, answer()];
    fx.provider.script(useless);
    for (let tried = 1; tried < 5; tried += 1) {
      expect(await check(id)).toEqual({ decided: 0, waiting: true });
      expect(await fx.read(id)).toMatchObject({ ...waits, keys: [fx.a], attempts: tried });
    }
    expect(await check(id)).toEqual({ decided: 1, waiting: false });
    expect(await fx.read(id)).toMatchObject({ state: 'unsure', keys: [fx.a], attempts: 5 });
    expect(await check(id)).toEqual({ decided: 0, waiting: false });
    expect(fx.calls()).toHaveLength(5);

    // A rule changed: it gets five more, and this time an answer.
    const bonus = await fx.laterRule('Bonuses');
    const [no, yes] = [answer(entry(1, [])), answer(entry(1, [1]))];
    fx.provider.script([no, answer(), no, yes]);
    expect(await check(id)).toEqual({ decided: 0, waiting: true });
    expect(await check(id)).toEqual({ decided: 1, waiting: false });
    expect(await fx.read(id)).toMatchObject({ state: 'ruled', keys: [bonus] });
  });

  it('is not asked about again when a draft goes that was never on', async () => {
    await fx.rule('What people are paid');
    const id = await fx.memory('Bo and money');
    await fx.sql`update memory_access set state = 'unsure', attempts = 5 where memory_id = ${id}`;
    // Dropped, or written anew in other words, which drops the draft before it.
    const draft = await fx.laterRule('Bonuses', 'draft');
    await fx.sql`update access_rules set state = 'removed', removed_at = now() where id = ${draft}`;
    expect(await check(id)).toEqual({ decided: 0, waiting: false });
    expect(await fx.read(id)).toMatchObject({ state: 'unsure', keys: [fx.a], attempts: 5 });
    expect(fx.calls()).toHaveLength(0);
  });

  it('is asked about alone the next time, so one text does not take the others along', async () => {
    await fx.rule('What people are paid');
    const [odd, fine] = [await fx.memory('Odd'), await fx.memory('Fine')];
    fx.provider.script([answer(entry(2, []))]);
    expect(await check(odd)).toEqual({ decided: 1, waiting: true });
    expect((await fx.read(fine)).state).toBeNull();
    const later = await fx.memory('Later');
    fx.provider.script([answer(entry(1, []))]);
    expect(await check(odd)).toEqual({ decided: 1, waiting: false });
    expect(await fx.read(later)).toMatchObject(waits);
  });
});

describe('a memory a person overruled', () => {
  it('is not asked about the rules they overruled, nor about those it has', async () => {
    const pay = await fx.rule('What people are paid');
    const id = await fx.memory('Bo earns 90k');
    await fx.overrule(id, [pay]);
    expect(await check(id)).toEqual({ decided: 0, waiting: false });
    expect(fx.calls()).toHaveLength(0);
  });

  it('is left alone once the person decided, and judged for a rule that comes after it', async () => {
    const text = 'Bo earns 90k at Acme';
    await fx.rule('What people are paid');
    const id = await fx.memory(text);
    // By the function of PUT memories/{id}/access, while the job of the save is still in the queue.
    await overruleMemory(fx.ctx, fx.asA, id, { open: true });
    const chosen = await fx.read(id);
    expect(chosen).toMatchObject({ state: 'overruled', keys: [], key: await fx.keyOf(text, []) });
    expect(await check(id)).toEqual({ decided: 0, waiting: false });
    expect(fx.calls()).toHaveLength(0);
    expect(await fx.read(id)).toEqual(chosen);

    const acme = await fx.laterRule('Anything about Acme');
    fx.provider.script([answer(entry(1, [1]))]);
    expect(await check(id)).toEqual({ decided: 1, waiting: false });
    const left = { id: acme, version: 1, sentence: 'Anything about Acme' };
    expect(fx.calls().map((call) => call.system)).toEqual([accessPrompt([left], []).system]);
    expect(await fx.read(id)).toMatchObject({
      state: 'overruled',
      keys: [acme],
      key: await fx.keyOf(text, [acme]),
    });
  });

  it('is asked about a rule that came later, that one alone', async () => {
    const pay = await fx.rule('What people are paid');
    const id = await fx.memory('Bo earns 90k at Acme');
    const other = await fx.memory('Lunch is at noon');
    await fx.overrule(id, [pay]);
    const acme = await fx.laterRule('Anything about Acme');
    const left = { id: acme, version: 1, sentence: 'Anything about Acme' };

    // Covered by none, it stays as the person left it.
    fx.provider.script([answer(entry(1, []))]);
    await check(id);
    expect(await fx.read(id)).toMatchObject({ state: 'overruled', keys: [] });
    fx.provider.script([answer(entry(1, [1]))]);
    expect(await check(id)).toEqual({ decided: 1, waiting: false });
    expect(await fx.read(id)).toMatchObject({
      state: 'overruled',
      keys: [acme],
      key: await fx.keyOf('Bo earns 90k at Acme', [acme]),
    });
    expect(fx.calls().at(-1)?.system).toBe(accessPrompt([left], []).system);
    expect(await check(id)).toEqual({ decided: 0, waiting: false });
    expect(await fx.read(other)).toMatchObject(waits);
  });

  it('goes back to its person when unsure, and keeps the rule the person put it under', async () => {
    const text = 'Bo earns 90k at Acme';
    const pay = await fx.rule('What people are paid');
    const id = await fx.memory(text);
    await fx.overrule(id, [pay], [pay]);
    const holds = async (keys: string[]) => {
      const row = await fx.read(id);
      expect(row).toMatchObject({ state: 'overruled', key: await fx.keyOf(text, keys) });
      expect([...(row.keys ?? [])].sort()).toEqual([...keys].sort());
    };
    const acme = await fx.laterRule('Anything about Acme');
    fx.provider.script([answer(entry(1, [], true))]);
    expect(await check(id)).toEqual({ decided: 1, waiting: false });
    await holds([pay, fx.a]);
    // It has used its tries, as any unsure memory, and unsure once more changes no key.
    expect(await check(id)).toEqual({ decided: 0, waiting: false });
    const bonus = await fx.laterRule('Bonuses');
    fx.provider.script([answer(entry(1, [], true)), answer(entry(1, []))]);
    expect(await check(id)).toEqual({ decided: 1, waiting: false });
    await holds([pay, fx.a]);
    expect(await check(id)).toEqual({ decided: 0, waiting: false });
    const left = [
      { id: acme, version: 1, sentence: 'Anything about Acme' },
      { id: bonus, version: 1, sentence: 'Bonuses' },
    ];
    expect(fx.calls().map(({ system }) => system)).toEqual(
      [left[0], left[0], left[1]].map((rule) => accessPrompt(rule ? [rule] : [], []).system),
    );

    // A clear answer takes the person's key away and nothing else.
    await fx.laterRule('Holidays');
    fx.provider.script([answer(entry(1, [])), answer(entry(1, []))]);
    expect(await check(id)).toEqual({ decided: 1, waiting: false });
    await holds([pay]);
  });

  it('is unsure after five answers that cannot be used', async () => {
    const pay = await fx.rule('What people are paid');
    const id = await fx.memory('Bo earns 90k at Acme');
    await fx.sql`update memory_access set attempts = 5 where memory_id = ${id}`;
    await fx.overrule(id, [pay]);
    await fx.laterRule('Anything about Acme');
    fx.provider.script(Array.from({ length: 5 }, () => answer()));
    for (let tried = 1; tried < 5; tried += 1) {
      expect(await check(id)).toEqual({ decided: 0, waiting: true });
      expect(await fx.read(id)).toMatchObject({ keys: [], attempts: 5 + tried });
    }
    expect(await check(id)).toEqual({ decided: 1, waiting: false });
    expect(await fx.read(id)).toMatchObject({ state: 'overruled', keys: [fx.a], attempts: 10 });
  });

  it('stays as the person left it when they decide again while the model is asked', async () => {
    const pay = await fx.rule('What people are paid');
    const id = await fx.memory('Bo earns 90k at Acme');
    await fx.overrule(id, [pay]);
    const acme = await fx.laterRule('Anything about Acme');
    const twin = await fx.memory('Bo earns 90k at Acme', { keys: [acme] });
    fx.whileAsked(() => fx.overrule(id, [pay, acme]));
    fx.provider.script([answer(entry(1, [1]))]);
    expect(await check(id)).toEqual({ decided: 0, waiting: false });
    expect(await fx.read(id)).toMatchObject({ status: 'unreviewed', state: 'overruled', keys: [] });
    expect(await fx.read(twin)).toMatchObject({ status: 'unreviewed', keys: [acme] });
  });
});

describe('the last rule goes away', () => {
  it('opens what waited and what was unsure, with no call, also at the cap', async () => {
    await fx.rule('What people are paid');
    const pending = await fx.memory('Bo earns 90k');
    const unsure = await fx.memory('Bo and money');
    await fx.sql`update memory_access set state = 'unsure', attempts = 5 where memory_id = ${unsure}`;
    await fx.removeRules();
    await fx.spend(500);
    expect(await check(pending)).toEqual({ decided: 2, waiting: false });
    for (const id of [pending, unsure]) {
      expect(await fx.read(id)).toMatchObject({ keys: [], state: null, status: 'unreviewed' });
    }
    expect(fx.calls()).toHaveLength(0);
  });

  it.each([
    ['the loop off', sql`enabled = false`],
    ['its endpoint off the list', sql`endpoint = 'gone'`],
  ])('opens them with %s too, and none while a rule is active', async (_what, change) => {
    await fx.rule('What people are paid');
    const id = await fx.memory('Bo earns 90k');
    await fx.admin.execute(sql`update loop_settings set ${change}`);
    expect(await check(id)).toEqual({ decided: 0, waiting: true });
    expect(await fx.read(id)).toMatchObject({ ...waits, keys: [fx.a], attempts: 0 });
    await fx.removeRules();
    expect(await check(id)).toEqual({ decided: 1, waiting: false });
    expect(await fx.read(id)).toMatchObject({ keys: [], state: null });
    expect(fx.calls()).toHaveLength(0);
  });

  it('leaves them where the loop has no agent to act as, and fails no job', async () => {
    const id = await fx.memory('Bo earns 90k');
    const agent = await fx.agentId();
    await fx.sql`update loop_settings set agent_id = null`;
    try {
      expect(await check(id)).toEqual({ decided: 0, waiting: true });
    } finally {
      await fx.sql`update loop_settings set agent_id = ${agent}`;
    }
  });

  it('gives an overruled memory it was unsure about back as the person left it', async () => {
    const pay = await fx.rule('What people are paid');
    const id = await fx.memory('Bo earns 90k at Acme');
    await fx.overrule(id, [pay]);
    const acme = await fx.laterRule('Anything about Acme');
    fx.provider.script([answer(entry(1, [], true))]);
    await check(id);
    expect(await fx.read(id)).toMatchObject({ state: 'overruled', keys: [fx.a] });
    // The rule it was unsure about goes. The one the person decided about is still there.
    await fx.sql`update access_rules set state = 'removed', removed_at = now() where id = ${acme}`;
    expect(await check(id)).toEqual({ decided: 1, waiting: false });
    expect(await fx.read(id)).toMatchObject({ state: 'overruled', keys: [] });
    expect(fx.calls()).toHaveLength(1);
  });
});

describe('the same words twice', () => {
  const text = 'Lunch is at noon';
  const quotes = (id: string) =>
    fx.sql`select source_item_id as source from memory_evidence where memory_id = ${id}`;

  it('goes into the live memory with the same readers, with its quote and its tier', async () => {
    await fx.rule('What people are paid');
    const source = await fx.addSource(text);
    const open = await fx.memory(text, { keys: null, tier: 4 });
    const id = await fx.memory(' lunch  is at NOON', { sourceId: source, tier: 2 });
    fx.provider.script([answer(entry(1, []))]);
    expect(await check(id)).toEqual({ decided: 1, waiting: false });

    expect((await fx.read(id)).status).toBe('retired');
    expect(await fx.read(open)).toMatchObject({ status: 'unreviewed', keys: null });
    expect(await quotes(open)).toEqual([{ source }]);
    const kept = sql`select source_tier as tier, supersedes_id as old from memories where id = ${open}`;
    expect(await fx.one(kept)).toEqual({ tier: 2, old: id });
    expect(await fx.events('memory.merge', id)).toEqual([{ into: open, access: true }]);
    expect(fx.sent).toMatchObject([{ name: 'chunk', data: { ownerId: id }, committed: true }]);
  });

  it('two that wait become one, in one job', async () => {
    const pay = await fx.rule('What people are paid');
    const one = await fx.memory('Bo earns 90k', { keys: [fx.a] });
    const two = await fx.memory('Bo earns 90k', { keys: [fx.b] });
    fx.provider.script([answer(entry(1, [1]), entry(2, [1]))]);
    expect(await check(one)).toEqual({ decided: 2, waiting: false });
    expect(await fx.read(one)).toMatchObject({ status: 'unreviewed', keys: [pay] });
    expect((await fx.read(two)).status).toBe('retired');
  });

  it('never folds trusted words into a quarantined memory, nor its words into a trusted one', async () => {
    await fx.rule('What people are paid');
    const quarantined = await fx.memory(text, {
      keys: null,
      tier: 6,
      sourceId: await fx.addSource('a web page'),
    });
    const id = await fx.memory(text, { tier: 3 });
    fx.provider.script([answer(entry(1, []))]);
    expect(await check(id)).toEqual({ decided: 1, waiting: false });
    expect((await fx.read(quarantined)).status).toBe('retired');
    expect(await fx.read(id)).toMatchObject({ status: 'unreviewed', keys: [], state: null });
    expect(await quotes(id)).toEqual([]);
  });

  it('waits while a memory with other readers holds the key, and never fails the job', async () => {
    await fx.rule('What people are paid');
    // As the loop saves one today: hidden to its person, under the key of an open memory.
    const id = await fx.memory(text, { keys: [fx.a] });
    const holder = await fx.memory(text, { keys: [fx.b], scopeKeys: [] });
    fx.provider.script([answer(entry(1, []), entry(2, []))]);
    expect(await check(id)).toEqual({ decided: 1, waiting: true });
    expect(await fx.read(id)).toMatchObject({ ...waits, keys: [fx.a], attempts: 1 });
    expect(await fx.read(holder)).toMatchObject({ keys: [], state: null });

    fx.provider.script([answer(entry(1, []))]);
    expect(await check(id)).toEqual({ decided: 1, waiting: false });
    expect((await fx.read(id)).status).toBe('retired');
  });

  it('takes a key somebody took without its lock as a wait too', async () => {
    await fx.rule('What people are paid');
    const id = await fx.memory(text);
    const key = await fx.keyOf(text, []);
    fx.provider.script([answer(entry(1, []))]);
    let running: ReturnType<typeof check> | undefined;
    await fx.admin.transaction(async (tx) => {
      // Not committed yet, so the check finds no holder, and its write waits for this one.
      await tx.execute(sql`
        insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key)
        values (${fx.kenso}, ${fx.folderId}, '\\x00', ${fx.a}, ${key})`);
      running = check(id);
      await somebodyWaits();
    });
    expect(await running).toEqual({ decided: 0, waiting: true });
    expect(await fx.read(id)).toMatchObject({ ...waits, keys: [fx.a], attempts: 1 });
  });
});

it('two jobs for one memory at once decide it once, and the late one opens nothing', async () => {
  await fx.rule('What people are paid');
  const id = await fx.memory('Bo earns 90k');
  // Both are asked before either writes, and the second is answered once the first is done.
  const jobs: ReturnType<typeof check>[] = [];
  let asked = 0;
  let bothAsked = () => {};
  const both = new Promise<void>((resolve) => {
    bothAsked = resolve;
  });
  fx.whileAsked(async () => {
    asked += 1;
    if (asked === 1) return both;
    bothAsked();
    return Promise.race(jobs);
  });
  // Unsure leaves the keys as they were, so only the state tells the second that it is late.
  fx.provider.script([answer(entry(1, [], true)), answer(entry(1, []))]);
  jobs.push(check(id), check(id));
  const done = await Promise.all(jobs);
  expect(done.map((one) => one.decided).sort()).toEqual([0, 1]);
  expect(await fx.read(id)).toMatchObject({ state: 'unsure', keys: [fx.a] });
  expect(await fx.events('memory.access', id)).toEqual([{ state: 'unsure', ruleIds: [] }]);
});
