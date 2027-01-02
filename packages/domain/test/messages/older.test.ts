// DEV-34665: the messages from before an access rule are judged by it. A rule is switched on as an admin does
// it and applied by its own job; then the job of the older messages runs. Which of them it finds is read from
// the database (sql/433-agent-older-messages.sql; the plans are in older-plans.test.ts).
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { QUEUES } from '@onebrain/core';
import type { Caller, Db } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { removeRule } from '../../src/access-rules/index.ts';
import {
  checkForBoard,
  checkMessages,
  getBoard,
  judgeOlderMessages,
  lateCalls,
  listMessages,
  markTalk,
  OLDER_CALLS,
  putSession,
  queueOlderChecks,
  receivedMessages,
  sendMessage,
} from '../../src/messages/index.ts';
import type { LoopDeps, WorkerDeps } from '../../src/types.ts';
import { type ApplyFixture, applyFixture } from '../access-rules/apply-fixture.ts';

// The model of this fixture covers a text that holds the last word of a rule's sentence, and is unsure about
// one that says "perhaps" before it. A text with what its receiver read before it is one text to it.
const PAY = 'Only Ana may know what people earn, their salary';
const FALCON = 'Only Ana knows the project Falcon';
const TEA = 'Only Ana may know about tea, the kettle';
const LOOKING = 'Still looking at old messages: more may follow.';

let fx: ApplyFixture; // its rules admit a alone
let deps: WorkerDeps & { queue: LoopDeps['queue'] };
beforeAll(async () => {
  fx = await applyFixture();
  deps = { db: fx.worker, keys: fx.keys, env: fx.deps.env, queue: fx.deps.queue };
}, 120_000);
afterAll(() => fx?.close());
beforeAll(() => fx.sql`update workspaces set agent_messages = true`);
afterEach(async () => {
  await lateCalls();
  await fx.sql`delete from agent_messages`;
  await fx.sql`delete from agent_talks`;
  await fx.sql`delete from agent_sessions`;
  await fx.sql`update workspaces set agent_messages = true`;
  await fx.reset();
});

type Agent = { id: string; address: string; by: Caller };
let sessions = 0;
const agent = async (by: Caller): Promise<Agent> => {
  const session = `session-${++sessions}`;
  const input = { harness: 'claude-code', session, state: 'working' } as const;
  const { address } = await putSession(fx.ctx, by, input);
  const { id } = await fx.one<{ id: string }>(
    sql`select id from agent_sessions where address = ${address}`,
  );
  return { id, address, by };
};
type Sent = { id: string; state: string; ref: string | null };
const send = async (
  from: Agent,
  to: Agent | { ref: string | null },
  text: string,
  needsReply = false,
) => {
  const where = 'ref' in to ? { replyTo: to.ref as string } : { to: to.address, needsReply };
  const [sent] = await sendMessage(fx.ctx, from.by, { from: from.address, text, ...where });
  return sent as Sent;
};
/** Each text from a new agent of b to a new one of a: a talk of its own. */
const said = async (...texts: string[]) => {
  const all: Sent[] = [];
  for (const text of texts) all.push(await send(await agent(fx.asB), await agent(fx.asA), text));
  return all;
};
const stored = ({ id }: { id: string }) =>
  fx.one<{ keys: string[] | null; checked: string | null; unsure: string | null }>(sql`
    select access_keys as keys, access_checked_at::text as checked, access_unsure_at::text as unsure
      from agent_messages where id = ${id}`);
const keysOf = async (one: { id: string }) => (await stored(one)).keys;
const older = (
  options: { signal?: AbortSignal; workMs?: number } = {},
  loop: LoopDeps | null = fx.deps,
) => judgeOlderMessages(deps, loop, fx.kenso, options);
/** The workspaces whose job was sent since the last look, one job waiting for each at most. */
const jobs = () =>
  fx.sent
    .splice(0)
    .filter(({ name }) => name === QUEUES.messageCheckOlder)
    .map(({ data, options }) => {
      const { workspaceId } = data as { workspaceId: string };
      expect(data).toEqual({ workspaceId });
      expect(options).toEqual({ singletonKey: workspaceId });
      return workspaceId;
    });
/** What the minute's job would send now. */
const found = async () => {
  fx.sent.length = 0;
  const n = await queueOlderChecks(deps);
  expect(jobs()).toEqual(Array.from({ length: n }, () => fx.kenso));
  return n;
};
/** What this member reads in the log, the oldest first. The admin is in no talk. */
const reads = async (who: Caller) =>
  (await listMessages(fx.ctx, who, { limit: 200 })).map(({ text }) => text).reverse();
/** The texts the model was asked about since the last look at it, each once for each call it was in. */
const asked = () => fx.calls.splice(0).flatMap(({ texts }) => texts);
const looking = async (who = fx.asAdmin) => (await getBoard(fx.ctx, who, {})).olderMessages;
/** The worker's database, with `before` run once right before its first statement whose text holds `mark`. */
const hooked = (db: Db, mark: string, before: () => Promise<unknown>): Db => {
  const dialect = new PgDialect();
  let done = false;
  type Run = (tx: unknown) => Promise<unknown>;
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
      return (run: Run, ...rest: unknown[]) =>
        (target.transaction as unknown as (run: Run, ...rest: unknown[]) => Promise<unknown>)(
          (tx) =>
            run(
              new Proxy(tx as object, {
                get(inner, name, self) {
                  if (name !== 'execute') return Reflect.get(inner, name, self);
                  return async (query: never) => {
                    if (!done && dialect.sqlToQuery(query).sql.includes(mark)) {
                      done = true;
                      await before();
                    }
                    return (inner as { execute: (q: never) => Promise<unknown> }).execute(query);
                  };
                },
              }),
            ),
          ...rest,
        );
    },
  }) as Db;
};
/**
 * The job on a database where `before` runs between the two reads of the first group: the times of the rules are
 * read, and then the messages, whose statement alone names "toReader" (toJudge, allowed.ts), and the rules.
 */
const olderBetweenReads = (before: () => Promise<unknown>) =>
  judgeOlderMessages({ ...deps, db: hooked(deps.db, '"toReader"', before) }, fx.deps, fx.kenso);

describe('the messages from before a rule', () => {
  it('open to everybody whom the rule does not keep out, and what it covers stays with those it names', async () => {
    const [plain, paid] = await said('Lunch is at noon', 'Dana gets a higher salary');
    expect(await reads(fx.asAdmin)).toHaveLength(2);
    const rule = await fx.applied(PAY);
    fx.calls.length = 0;
    expect(await reads(fx.asAdmin)).toEqual([]);
    expect(await found()).toBe(1);

    expect(await older()).toEqual({ judged: 2, outcome: 'done' });
    expect(await reads(fx.asAdmin)).toEqual(['Lunch is at noon']);
    expect(await reads(fx.asA)).toEqual(['Lunch is at noon', 'Dana gets a higher salary']);
    expect(await reads(fx.asB)).toEqual(['Lunch is at noon', 'Dana gets a higher salary']);
    expect([await keysOf(plain as Sent), await keysOf(paid as Sent)]).toEqual([null, [rule.id]]);
    expect(asked()).toHaveLength(2);

    // Nothing is left, for the minute's job neither, and nobody is asked again.
    expect(await found()).toBe(0);
    expect(await older()).toEqual({ judged: 0, outcome: 'done' });
    expect(asked()).toEqual([]);
  });

  it('are sent on by the job of the rule once that is applied, and wait until then', async () => {
    await said('Lunch is at noon');
    const { id } = await fx.draft(PAY);
    await fx.preview(id);
    await fx.activate(id);
    fx.sent.length = 0;
    fx.calls.length = 0;
    // Hidden from the moment it is on. Old memories go first, so neither the minute's job nor one that runs asks.
    expect(await reads(fx.asAdmin)).toEqual([]);
    expect(await found()).toBe(0);
    expect(await older()).toEqual({ judged: 0, outcome: 'waiting' });
    expect(asked()).toEqual([]);
    await fx.run(id);
    expect(jobs()).toEqual([fx.kenso]);
    expect(await older()).toEqual({ judged: 1, outcome: 'done' });
    expect(await reads(fx.asAdmin)).toEqual(['Lunch is at noon']);
  });

  it('are asked about newest first, 20 to a call and 8 calls at once, also those that were refused', async () => {
    const [from, to] = [await agent(fx.asB), await agent(fx.asB)];
    const texts = Array.from({ length: 200 }, (_, i) => `Step ${String(i).padStart(3, '0')} done`);
    // Written as the send leaves them. A sender's 200 messages would take most of this test's time.
    const first = await send(from, to, texts[0] as string);
    await fx.sql`update agent_messages set state = 'refused', ready_at = null where id = ${first.id}`;
    for (let i = 1; i < 200; i += 1) await send(from, to, texts[i] as string);
    await fx.applied(PAY);
    fx.calls.length = 0;
    fx.model.most = 0;
    // No call is answered before eight are out: on a busy runner the eighth came later than half a second after
    // the first (DEV-35565). A job that sends fewer gets its answers after a while, and fails below. The half
    // second after that is for a ninth.
    let meet = () => {};
    const met = new Promise<void>((resolve) => {
      meet = resolve;
    });
    fx.model.before = async () => {
      if (fx.model.most === OLDER_CALLS) meet();
      await Promise.race([met, sleep(20_000, undefined, { ref: false })]);
    };
    fx.model.delay = 500;
    expect(await older()).toEqual({ judged: 200, outcome: 'done' });
    expect(fx.model.most).toBe(OLDER_CALLS);
    const steps = fx.calls.map((call) =>
      call.texts.map((text) => Number(/Step (\d+) done$/.exec(text)?.[1])),
    );
    expect(steps.every((call) => call.length <= 20)).toBe(true);
    expect(steps.flat()).toHaveLength(200);
    expect(new Set(steps.flat()).size).toBe(200);
    // The first eight calls hold the newest 160, whichever of them comes first, and the last two the rest:
    // the refused one is the oldest of all.
    const [early, late] = [steps.slice(0, OLDER_CALLS).flat(), steps.slice(OLDER_CALLS).flat()];
    expect(Math.min(...early)).toBe(40);
    expect(late).toContain(0);
    expect((await stored(first)).checked).not.toBeNull();
  }, 60_000);

  it('are asked about by every rule once, and by the newest alone where the others judged them', async () => {
    const [both, plain] = await said('The falcon project has a salary', 'Lunch is at noon');
    const pay = await fx.applied(PAY);
    await older();
    fx.calls.length = 0;
    const falcon = await fx.applied(FALCON);
    // One that nobody judged so far: it was sent while the first rule was on, but that was before this job.
    const never = (await said('A salary for the falcon'))[0] as Sent;
    await fx.sql`update agent_messages set state = 'ready', access_keys = null, access_checked_at = null,
                        ready_at = now(), audience_id = workspace_id where id = ${never.id}`;
    fx.calls.length = 0;
    expect(await older()).toEqual({ judged: 3, outcome: 'done' });
    const rulesFor = (text: string) =>
      fx.calls
        .filter(({ texts }) => texts.some((one) => one.includes(text)))
        .flatMap(({ rules }) => rules)
        .sort();
    expect(rulesFor('Lunch')).toEqual([FALCON]);
    expect(rulesFor('The falcon project')).toEqual([FALCON]);
    expect(rulesFor('A salary for')).toEqual([PAY, FALCON].sort());
    // The new key joins the one it has.
    expect(new Set(await keysOf(both as Sent))).toEqual(new Set([pay.id, falcon.id]));
    expect(await keysOf(plain as Sent)).toBeNull();
    expect(new Set(await keysOf(never))).toEqual(new Set([pay.id, falcon.id]));
  });

  it('are judged with what their receiver read before them, also in a talk that ended long ago', async () => {
    const [from, to] = [await agent(fx.asB), await agent(fx.asA)];
    const question = await send(from, to, 'Is it above 90,000 for Dana?', true);
    const answer = await send(to, { ref: question.ref }, 'Yes.');
    await fx.sql`update agent_messages set created_at = created_at - interval '5 days'`;
    await fx.sql`update agent_talks set last_at = last_at - interval '5 days'`;
    const rule = await fx.applied('Nobody else may know it is above 90,000');
    fx.calls.length = 0;
    await older();
    const texts = asked();
    expect(texts).toHaveLength(2);
    const yes = texts.find((text) => text.endsWith('Yes.'));
    expect(yes).toContain('<known>');
    expect(yes).toContain('Is it above 90,000 for Dana?');
    expect(await keysOf(answer)).toEqual([rule.id]);
  });

  it('stay hidden when their text does not open, and nobody waits for them', async () => {
    const [broken, plain] = await said('Lunch is at noon', 'Tea is at four');
    await fx.sql`update agent_messages set text_enc = '\\x01' where id = ${(broken as Sent).id}`;
    await fx.applied(PAY);
    fx.calls.length = 0;
    expect(await older()).toEqual({ judged: 1, outcome: 'done' });
    expect(asked()).toEqual(['Tea is at four']);
    expect(await stored(broken as Sent)).toMatchObject({
      keys: [fx.b],
      checked: expect.any(String),
    });
    expect(await keysOf(plain as Sent)).toBeNull();
    expect(await reads(fx.asAdmin)).toEqual(['Tea is at four']);
    expect(await found()).toBe(0);
  });

  it('leave those to the minute that were sent under a rule', async () => {
    await fx.applied(PAY);
    const own = await send(await agent(fx.asB), await agent(fx.asB), 'Lunch is at noon');
    expect(await found()).toBe(0);
    fx.calls.length = 0;
    expect(await older()).toMatchObject({ judged: 0 });
    expect(asked()).toEqual([]);
    expect(await checkForBoard(deps, fx.deps)).toMatchObject({ judged: 1 });
    expect(await keysOf(own)).toBeNull();
  });

  it('are left alone while agent messages are off, and found when they are on again', async () => {
    await said('Lunch is at noon');
    await fx.applied(PAY);
    await fx.sql`update workspaces set agent_messages = false`;
    expect(await found()).toBe(0);
    expect(await older()).toEqual({ judged: 0, outcome: 'waiting' });
    await fx.sql`update workspaces set agent_messages = true`;
    expect(await found()).toBe(1);
    expect(await older()).toEqual({ judged: 1, outcome: 'done' });
  });
});

describe('a job that stops', () => {
  const many = () => said(...Array.from({ length: 45 }, (_, i) => `Step ${i} done`));

  it('writes what it asked about, and the next one asks about the others alone', async () => {
    await many();
    await fx.applied(PAY);
    fx.calls.length = 0;
    const stop = new AbortController();
    // Told to stop while its calls are out: three of them hold all 45.
    fx.model.before = async () => {
      if (fx.calls.length === 1) stop.abort();
    };
    const first = await older({ signal: stop.signal });
    expect(first.outcome).toBe('more');
    const once = asked();
    expect(first.judged).toBe(once.length);
    expect(once.length).toBeGreaterThan(0);
    expect(await reads(fx.asAdmin)).toHaveLength(once.length);
    fx.model.before = async () => {};
    expect(await found()).toBe(1);
    expect(await older()).toEqual({ judged: 45 - once.length, outcome: 'done' });
    expect(new Set([...once, ...asked()]).size).toBe(45);
    expect(await reads(fx.asAdmin)).toHaveLength(45);
  });

  it('goes on after the model was down, at the cap, and with the loop off', async () => {
    await said('Lunch is at noon');
    await fx.applied(PAY);
    fx.calls.length = 0;
    expect(await older({}, null)).toEqual({ judged: 0, outcome: 'waiting' });
    await fx.sql`update loop_settings set enabled = false`;
    expect(await older()).toEqual({ judged: 0, outcome: 'waiting' });
    await fx.sql`update loop_settings set enabled = true, monthly_cap_cents = 0`;
    expect(await older()).toEqual({ judged: 0, outcome: 'waiting' });
    expect(asked()).toEqual([]);
    expect(await reads(fx.asAdmin)).toEqual([]);
    expect(await looking()).toBe(LOOKING);
    await fx.sql`update loop_settings set monthly_cap_cents = 5000`;
    expect(await found()).toBe(1);
    expect(await older()).toEqual({ judged: 1, outcome: 'done' });
  });

  it('that ended before it showed the names again is found by the minute, with no message left', async () => {
    await said('Lunch is at noon');
    await fx.applied(PAY);
    // As a worker that died right after its last write leaves it.
    const job = (await fx.sql`select id, access_checked_at from agent_jobs`) as unknown as {
      id: string;
      access_checked_at: Date | null;
    }[];
    await older();
    for (const { id, access_checked_at: before } of job) {
      await fx.sql`update agent_jobs set access_checked_at = ${before} where id = ${id}`;
    }
    fx.calls.length = 0;
    expect(await found()).toBe(1);
    expect(await older()).toEqual({ judged: 0, outcome: 'done' });
    expect(asked()).toEqual([]);
    expect(await found()).toBe(0);
  });

  it('keeps its claim to itself: a second one asks about nothing, and goes on once the first is gone', async () => {
    await many();
    await fx.applied(PAY);
    fx.calls.length = 0;
    // The model answers the first only once the second is back, however long either takes on a busy runner
    // (DEV-35565).
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let first: ReturnType<typeof older> | undefined;
    try {
      await new Promise<void>((asks, fails) => {
        fx.model.before = () => {
          asks();
          return answered;
        };
        first = older();
        first.then(() => fails(new Error('it asked nothing')), fails);
      });
      expect(await older()).toEqual({ judged: 0, outcome: 'taken' });
    } finally {
      answer();
      await Promise.allSettled([first]);
    }
    expect(await first).toEqual({ judged: 45, outcome: 'done' });
    expect(asked()).toHaveLength(45);
    expect(await older()).toEqual({ judged: 0, outcome: 'done' });
  });
});

describe('beside others', () => {
  it('writes a verdict once whoever holds the message is done, and does not ask for it again', async () => {
    const [one, two] = await said('Lunch is at noon', 'Tea is at four');
    await fx.applied(PAY);
    fx.calls.length = 0;
    let free = () => {};
    const held = new Promise<void>((resolve) => {
      free = resolve;
    });
    const holds = fx.sql.begin(async (tx) => {
      await tx`select 1 from agent_messages where id = ${(one as Sent).id} for update`;
      await held;
    });
    const job = older();
    try {
      // Until the job wrote the other one: that is what this test is about, so it waits as long as the job
      // tries to write the held one (WRITE_MS, older.ts). The second that a poll waits by itself was too
      // short on a busy runner, where this whole test takes up to 1.5 (DEV-35565).
      await expect
        .poll(async () => (await stored(two as Sent)).checked, { timeout: 10_000 })
        .not.toBeNull();
      expect((await stored(one as Sent)).checked).toBeNull();
    } finally {
      // Also when that fails: a message still held stops the clean-up after every test that follows.
      free();
      await Promise.allSettled([holds, job]);
    }
    expect(await job).toEqual({ judged: 2, outcome: 'done' });
    expect(asked()).toHaveLength(2);
  });

  it('lets a new message go first', async () => {
    await said('Lunch is at noon');
    await fx.applied(PAY);
    const [{ id }] = (await said('Tea is at four')) as [Sent];
    fx.calls.length = 0;
    const job = older();
    await sleep(400);
    expect(asked()).toEqual([]);
    await checkMessages(deps, fx.deps, fx.kenso);
    expect(await job).toMatchObject({ judged: 1 });
    expect(asked()).toEqual(['Tea is at four', 'Lunch is at noon']);
    expect(await keysOf({ id })).toBeNull();
  });

  it('asks again by the rules of now when they changed while it asked', async () => {
    const [falcon] = await said('The falcon flies on Monday');
    await fx.applied(PAY);
    const second = await fx.draft(FALCON);
    await fx.preview(second.id);
    fx.calls.length = 0;
    fx.model.before = async () => {
      fx.model.before = async () => {};
      await fx.activate(second.id);
    };
    // The new rule's job is not done, so this one ends, and that one sends the next.
    expect(await older()).toEqual({ judged: 0, outcome: 'waiting' });
    expect((await stored(falcon as Sent)).checked).toBeNull();
    fx.sent.length = 0;
    await fx.run(second.id);
    expect(jobs()).toEqual([fx.kenso]);
    expect(await older()).toEqual({ judged: 1, outcome: 'done' });
    expect(await keysOf(falcon as Sent)).toEqual([second.id]);
    expect(await reads(fx.asAdmin)).toEqual([]);
  });

  it('ends when the rule is removed while it asks, and what it had hidden opens', async () => {
    const texts = ['A salary is a secret', 'It is perhaps salary', 'Lunch is at noon'];
    await said(...texts);
    const rule = await fx.applied(PAY);
    await older();
    expect(await reads(fx.asAdmin)).toEqual(['Lunch is at noon']);
    const more = await said('Tea is at four'); // judged by nobody: the rule goes before that
    await fx.sql`update agent_messages set state = 'ready', access_keys = null, ready_at = now(),
                        audience_id = workspace_id where id = ${(more[0] as Sent).id}`;
    fx.calls.length = 0;
    fx.model.before = async () => {
      fx.model.before = async () => {};
      await removeRule(fx.ctx, fx.asAdmin, rule.id);
    };
    // Its verdict is by a rule that is gone, and with none left there is nothing to ask: all of them open.
    expect(await older()).toEqual({ judged: 0, outcome: 'done' });
    expect(asked()).toHaveLength(1);
    expect(await reads(fx.asAdmin)).toEqual(expect.arrayContaining(texts));
    expect(await found()).toBe(0);
  });

  it('asks the rules that are left about what nobody could tell about, once one is removed', async () => {
    const [doubted] = await said('It is perhaps salary');
    const pay = await fx.applied(PAY);
    await fx.applied(FALCON);
    await older();
    expect((await stored(doubted as Sent)).unsure).not.toBeNull();
    expect(await reads(fx.asAdmin)).toEqual([]);
    expect(await found()).toBe(0);
    await removeRule(fx.ctx, fx.asAdmin, pay.id);
    fx.sent.length = 0;
    fx.calls.length = 0;
    await fx.run(pay.id);
    expect(jobs()).toEqual([fx.kenso]);
    expect(await found()).toBe(1);
    expect(await older()).toEqual({ judged: 1, outcome: 'done' });
    expect(fx.calls.map(({ rules }) => rules)).toEqual([[FALCON]]);
    expect(await reads(fx.asAdmin)).toEqual(['It is perhaps salary']);
    expect((await stored(doubted as Sent)).unsure).toBeNull();
  });

  it('leaves one that nobody can tell about to its two people, who read it before, and pays for it once', async () => {
    // From b to a, whom the rule does not name: no rule covers it, so neither of them loses it.
    const nobodys = await fx.draft('Only the founders may know what people earn, their salary');
    await fx.sql`update access_rules set principal_ids = array[${fx.adminId}::uuid] where id = ${nobodys.id}`;
    const [doubted] = await said('It is perhaps salary');
    await said('Lunch is at noon');
    await fx.preview(nobodys.id);
    await fx.activate(nobodys.id);
    await fx.run(nobodys.id);
    const before = await stored(doubted as Sent);
    fx.calls.length = 0;
    expect(await older()).toEqual({ judged: 2, outcome: 'done' });
    for (const who of [fx.asA, fx.asB]) {
      expect(await reads(who)).toEqual(['It is perhaps salary', 'Lunch is at noon']);
    }
    // Not even whom the rule names, as nobody knows whether it covers it.
    expect(await reads(fx.asAdmin)).toEqual(['Lunch is at noon']);
    const { unsure, ...now } = await stored(doubted as Sent);
    expect([now.keys, now.checked, unsure === null]).toEqual([before.keys, before.checked, false]);
    // Nothing waits for it: not the minute's job, not the board, and not the names of its job.
    expect([await found(), await looking()]).toEqual([0, null]);
    expect(asked()).toHaveLength(2);
    expect(await older()).toEqual({ judged: 0, outcome: 'done' });
    expect(asked()).toEqual([]);

    // The next rule asks about it again, and about both.
    await fx.applied(FALCON);
    expect([await found(), await looking()]).toEqual([1, LOOKING]);
    await older();
    // One call for each rule it is asked about: both for this one, the new one alone for the other.
    const calls = fx.calls.splice(0).map(({ rules, texts }) => [rules, texts]);
    expect(calls).toHaveLength(3);
    expect(calls).toEqual(
      expect.arrayContaining([
        [['Only the founders may know what people earn, their salary'], ['It is perhaps salary']],
        [[FALCON], ['It is perhaps salary']],
        [[FALCON], ['Lunch is at noon']],
      ]),
    );
    // With no rule on everybody reads it at once, and nobody is asked.
    await fx.sql`update access_rules set state = 'removed', removed_at = clock_timestamp()`;
    expect(await reads(fx.asAdmin)).toEqual(['It is perhaps salary', 'Lunch is at noon']);
    // What is left is to count their jobs again.
    expect(await found()).toBe(1);
    expect(await older()).toEqual({ judged: 0, outcome: 'done' });
    expect([await found(), asked()]).toEqual([0, []]);
  });

  // What everybody else reads of the jobs (agent_jobs.open_*) is counted without what a rule hides.
  const numbers = () => fx.sql`
    select j.id, j.open_messages, j.open_notes, j.open_last_at::text, j.open_last_note_at::text, j.messages
      from agent_jobs j order by j.id`;
  const three = ['Lunch is at noon', 'A salary is a secret', 'It is perhaps salary'];
  /** The three in one talk of two jobs, and each once more to a helper in one of the two. */
  const inOneJob = async () => {
    const [from, to] = [await agent(fx.asB), await agent(fx.asA)];
    const input = {
      harness: 'claude-code',
      session: `session-${++sessions}`,
      parent: from.address,
    };
    const { address } = await putSession(fx.ctx, fx.asB, { ...input, state: 'working' } as never);
    const helper: Agent = { id: '', address, by: fx.asB };
    for (const text of three) for (const one of [to, helper]) await send(from, one, text);
    return { from, helper };
  };

  it('counts the jobs again once the rule is gone: what everybody reads of them is what it was', async () => {
    const { from, helper } = await inOneJob();
    const before = await numbers();
    expect(before.map((job) => job.open_messages)).toEqual(before.map((job) => job.messages));
    const pay = await fx.applied(PAY);
    await older();
    const under = await numbers();
    expect(under.map((job) => job.open_messages).sort()).toEqual([1, 2]);
    const [of] = await fx.sql`
      select count(access_keys)::int as covered, count(access_unsure_at)::int as unsure from agent_messages`;
    expect(of).toEqual({ covered: 2, unsure: 2 });
    expect(await found()).toBe(0);
    // Also of what was sent while it was on: nobody could tell, so it has the key of its sender.
    await send(from, helper, 'Her salary is a secret');
    await checkForBoard(deps, fx.deps);
    await removeRule(fx.ctx, fx.asAdmin, pay.id);
    fx.calls.length = 0;
    expect(await found()).toBe(1);
    // With no model. A worker that stops before it leaves them to the next one.
    expect(await older({ signal: AbortSignal.abort() }, null)).toEqual({
      judged: 0,
      outcome: 'more',
    });
    expect(await found()).toBe(1);
    expect(await older({}, null)).toEqual({ judged: 1, outcome: 'done' });
    expect([await found(), asked()]).toEqual([0, []]);
    const after = await numbers();
    const sum = (jobs: typeof after) => jobs.reduce((all, job) => all + job.open_messages, 0);
    expect(after.map((job) => job.open_messages)).toEqual(after.map((job) => job.messages));
    expect(sum(after)).toBe(sum(before) + 1);
    expect(after.map((job) => job.open_notes).sort()).toEqual([0, 4]);
  });

  // DEV-35522: until the count, the page of a job that the rule had counted to nothing answers 404 to everybody
  // but its own person. The rule's own job sent the count, and the minute's job: neither on a server that lost
  // its model endpoint, and both a job or a minute later.
  it('are counted again by a job that the removal sends itself, with no model and no job of the rule', async () => {
    await inOneJob();
    const before = await numbers();
    const pay = await fx.applied(PAY);
    await older();
    expect((await numbers()).map((job) => job.open_messages).sort()).toEqual([1, 2]);
    // A draft hid nothing: it is dropped, and nothing is counted for it.
    const draft = await fx.draft(FALCON);
    fx.sent.length = 0;
    await removeRule(fx.ctx, fx.asAdmin, draft.id);
    expect(jobs()).toEqual([]);
    await removeRule(fx.ctx, fx.asAdmin, pay.id);
    expect(jobs()).toEqual([fx.kenso]);
    // The job as a worker with no model endpoint runs it (getLoopDeps in apps/worker/src/loop.ts): it asks nobody.
    fx.calls.length = 0;
    expect(await older({}, null)).toEqual({ judged: 0, outcome: 'done' });
    expect(await numbers()).toEqual(before);
    expect([await found(), asked()]).toEqual([0, []]);
  });

  it('counts them right as well when the rule goes in the middle, and when another one stays', async () => {
    await inOneJob();
    const before = await numbers();
    // One call is written, and the job is still from before the rule: then the rule goes.
    const pay = await fx.applied(PAY);
    await fx.sql`
      update agent_messages set access_keys = array[${pay.id}::uuid], access_checked_at = clock_timestamp()
       where id = (select id from agent_messages order by created_at limit 1)`;
    await removeRule(fx.ctx, fx.asAdmin, pay.id);
    await older();
    expect(await numbers()).toEqual(before);

    // Two rules, and the one that covered them goes: the other one covers none of them.
    const again = await fx.applied(PAY);
    await fx.applied(FALCON);
    await older();
    expect((await numbers()).map((job) => job.open_messages).sort()).toEqual([1, 2]);
    await removeRule(fx.ctx, fx.asAdmin, again.id);
    await older();
    expect(await numbers()).toEqual(before);
    expect(await found()).toBe(0);
  });
});

// The minute looks at the jobs by the first row of an index (message_checks_older, 433-agent-older-messages.sql):
// that holds only while a job with nothing to count has a time no older than the last removal.
describe('a job that begins once the last rule is gone', () => {
  const times = async () =>
    (await fx.sql`select distinct access_checked_at::text as at from agent_jobs order by 1`).map(
      ({ at }) => at as string | null,
    );
  const gone = async () =>
    (await fx.one<{ at: string }>(sql`select max(removed_at)::text as at from access_rules`)).at;

  it('has the time of that removal, so nothing is counted again for it', async () => {
    // With no rule ever, none: nobody looks at such a workspace.
    await said('Lunch is at noon');
    expect(await times()).toEqual([null]);
    const pay = await fx.applied(PAY);
    await older();
    await removeRule(fx.ctx, fx.asAdmin, pay.id);
    expect(await found()).toBe(1);
    expect(await older({}, null)).toEqual({ judged: 0, outcome: 'done' });
    expect([await found(), await times()]).toEqual([0, [await gone()]]);
    await said('Tea is at four');
    expect([await found(), await times()]).toEqual([0, [await gone()]]);
    expect(await fx.sql`select 1 from agent_jobs where open_messages <> messages`).toEqual([]);
    // To a rule that comes later they are from before it, as one with no time is.
    await fx.applied(FALCON);
    expect(await found()).toBe(1);
    expect(await older()).toMatchObject({ outcome: 'done' });
    expect(await found()).toBe(0);
    expect(await reads(fx.asAdmin)).toEqual(['Lunch is at noon', 'Tea is at four']);
  });

  it('with no time, as one from before a send wrote it, is left alone by the count and gets it with a deploy', async () => {
    const pay = await fx.applied(PAY);
    await removeRule(fx.ctx, fx.asAdmin, pay.id);
    await said('Tea is at four');
    await fx.sql`update agent_jobs set access_checked_at = null`;
    // It began after the removal: nothing is to count, and the minute does not send its workspace.
    expect(await found()).toBe(0);
    const file = readFileSync(
      new URL('../../../db/sql/433-agent-older-messages.sql', import.meta.url),
      'utf8',
    );
    const [once] = /\nupdate agent_jobs j set access_checked_at = t\.gone[^;]+;/.exec(file) ?? [];
    expect((await fx.sql.unsafe(once as string)).count).toBe(2);
    expect([await found(), await times()]).toEqual([0, [await gone()]]);
    // One that began before the removal keeps no time there: the job counts it.
    await fx.sql`update agent_jobs set access_checked_at = null`;
    await fx.sql`update agent_sessions set started_at = now() - interval '1 day'`;
    expect((await fx.sql.unsafe(once as string)).count).toBe(0);
    expect(await found()).toBe(1);
    expect(await older({}, null)).toEqual({ judged: 0, outcome: 'done' });
    expect([await found(), await times()]).toEqual([0, [await gone()]]);
    // Nor while a rule is on: then it is from before that rule, and settled with the others.
    await fx.sql`update agent_jobs set access_checked_at = null`;
    await fx.sql`update agent_sessions set started_at = now()`;
    await fx.applied(FALCON);
    expect((await fx.sql.unsafe(once as string)).count).toBe(0);
    expect(await found()).toBe(1);
  });

  it('gets that time with a deploy and nothing else: no model is asked for a summary it went without', async () => {
    const pay = await fx.applied(PAY);
    await removeRule(fx.ctx, fx.asAdmin, pay.id);
    await said('Tea is at four', 'Lunch is at noon');
    // Everybody reads them, and there is no summary: the model gave three bad answers in a row for two of them,
    // and one for the others, which wait their half hour (jobSummary in summaries.ts).
    await fx.sql`update agent_jobs set access_checked_at = null`;
    await fx.sql`
      update agent_jobs set summarized_at = now(),
             unsummarized = case when n <= 2 then 0 else 1 end, tries = case when n <= 2 then 0 else 1 end
        from (select id as job, row_number() over (order by id) as n from agent_jobs) numbered where id = job`;
    const rest = async () =>
      (
        await fx.sql`select (to_jsonb(j) - 'access_checked_at')::text as job from agent_jobs j order by id`
      ).map(({ job }) => job as string);
    const before = await rest();
    expect(before).toHaveLength(4);
    const [open] = await fx.sql`
      select bool_and(open_messages = 1 and not summary_open) as all from agent_jobs`;
    expect(open?.all).toBe(true);
    const file = readFileSync(
      new URL('../../../db/sql/433-agent-older-messages.sql', import.meta.url),
      'utf8',
    );
    const [once] = /\nupdate agent_jobs j set access_checked_at = t\.gone[^;]+;/.exec(file) ?? [];
    expect((await fx.sql.unsafe(once as string)).count).toBe(4);
    expect(await times()).toEqual([await gone()]);
    expect(await rest()).toEqual(before);
    // One that lived under the rule is due once it is counted again: everybody may read its messages now.
    await fx.sql`update agent_jobs set access_checked_at = null`;
    await fx.sql`update agent_sessions set started_at = now() - interval '1 day'`;
    expect(await older({}, null)).toEqual({ judged: 0, outcome: 'done' });
    const [due] = await fx.sql`
      select count(*)::int as n from agent_jobs where unsummarized > 0 and summarized_at < '2000-01-01'`;
    expect(due?.n).toBe(2);
  });
});

// What an independent check of this job attacked (DEV-34665): its own tests, with what has to hold in them.
describe('a rule that is switched on or removed between the two reads of one group', () => {
  it('is asked about what the newest rule alone was asked for, and nobody it keeps out reads that', async () => {
    const [falcon, plain] = await said('The falcon flies on Monday', 'Lunch is at noon');
    await fx.applied(PAY);
    expect(await older()).toEqual({ judged: 2, outcome: 'done' });
    await fx.applied(TEA);
    // Both were judged since the first rule: the newest alone is asked about them now.
    const third = await fx.draft(FALCON);
    await fx.preview(third.id);
    const judgedAt = (await stored(falcon as Sent)).checked;
    fx.calls.length = 0;
    // The third rule's own job is not done, so this one ends, and writes nothing by the rules it read.
    expect(await olderBetweenReads(() => fx.activate(third.id))).toEqual({
      judged: 0,
      outcome: 'waiting',
    });
    expect(await stored(falcon as Sent)).toMatchObject({ keys: null, checked: judgedAt });
    expect(await reads(fx.asAdmin)).toEqual([]);
    fx.sent.length = 0;
    await fx.run(third.id);
    expect(jobs()).toEqual([fx.kenso]);
    expect(await older()).toEqual({ judged: 2, outcome: 'done' });
    expect(await keysOf(falcon as Sent)).toEqual([third.id]);
    expect(await keysOf(plain as Sent)).toBeNull();
    // The admin is none of those the third rule names.
    expect(await reads(fx.asAdmin)).toEqual(['Lunch is at noon']);
    expect(await reads(fx.asA)).toEqual(['The falcon flies on Monday', 'Lunch is at noon']);
    expect(await found()).toBe(0);
    expect(await older()).toEqual({ judged: 0, outcome: 'done' });
  });

  it('is asked about it as well where every rule is asked', async () => {
    const [falcon] = await said('The falcon flies on Monday', 'Lunch is at noon');
    await fx.applied(PAY);
    const second = await fx.draft(FALCON);
    await fx.preview(second.id);
    await olderBetweenReads(() => fx.activate(second.id));
    expect(await reads(fx.asAdmin)).not.toContain('The falcon flies on Monday');
    await fx.run(second.id);
    await older();
    expect(await keysOf(falcon as Sent)).toEqual([second.id]);
    expect(await reads(fx.asAdmin)).toEqual(['Lunch is at noon']);
    expect(await found()).toBe(0);
  });

  it('closes no text that does not open by a rule that went meanwhile', async () => {
    const [broken, plain] = await said('Lunch is at noon', 'Tea is at four');
    await fx.sql`update agent_messages set text_enc = '\\x01' where id = ${(broken as Sent).id}`;
    const rule = await fx.applied(PAY);
    await olderBetweenReads(() => removeRule(fx.ctx, fx.asAdmin, rule.id));
    // With no rule on it is as it was before one: nobody's, and no check stands on it.
    expect(await stored(broken as Sent)).toMatchObject({ keys: null, checked: null });
    expect(await stored(plain as Sent)).toMatchObject({ keys: null, unsure: null });
    expect(await found()).toBe(0);
  });
});

describe('one that its sender holds, because nobody could tell', () => {
  it('opens once every rule is gone, also when a second rule could not tell either', async () => {
    await fx.applied(PAY);
    // Doubted by both rules: "perhaps salary" and "perhaps kettle". The plain one is in a talk of its own.
    const own = await send(
      await agent(fx.asB),
      await agent(fx.asB),
      'It is perhaps salary and perhaps kettle',
    );
    await send(await agent(fx.asB), await agent(fx.asB), 'Lunch is at noon');
    await checkForBoard(deps, fx.deps);
    expect(await stored(own)).toMatchObject({ keys: [fx.b], checked: expect.any(String) });
    await fx.applied(TEA);
    fx.calls.length = 0;
    expect(await older()).toEqual({ judged: 2, outcome: 'done' });
    // The newest rule alone was asked, and its doubt leaves the message with its sender.
    expect(fx.calls.map(({ rules }) => rules)).toEqual([[TEA]]);
    expect(await keysOf(own)).toEqual([fx.b]);
    expect(await reads(fx.asAdmin)).toEqual(['Lunch is at noon']);
    // Nothing waits for it, and nobody pays for it again while the rules stay.
    expect([await found(), await looking()]).toEqual([0, null]);
    expect(await older()).toEqual({ judged: 0, outcome: 'done' });
    expect(asked()).toHaveLength(2);

    for (const { id } of await fx.sql`select id from access_rules where state = 'active'`) {
      await removeRule(fx.ctx, fx.asAdmin, id as string);
      await fx.run(id as string);
    }
    expect(await found()).toBe(1);
    // With no rule on there is nobody to ask, and nothing a rule hid stays hidden.
    expect(await older({}, null)).toEqual({ judged: 1, outcome: 'done' });
    expect(await stored(own)).toMatchObject({ keys: null, unsure: null });
    const all = ['It is perhaps salary and perhaps kettle', 'Lunch is at noon'];
    for (const who of [fx.asAdmin, fx.asA, fx.asB]) expect(await reads(who)).toEqual(all);
    expect([await found(), asked()]).toEqual([0, []]);
  });

  it('opens when it was doubted once, by the minute’s check, and the rule goes', async () => {
    const pay = await fx.applied(PAY);
    const own = await send(await agent(fx.asB), await agent(fx.asB), 'It is perhaps salary');
    await checkForBoard(deps, fx.deps);
    expect(await keysOf(own)).toEqual([fx.b]);
    expect(await reads(fx.asAdmin)).toEqual([]);
    await removeRule(fx.ctx, fx.asAdmin, pay.id);
    await fx.run(pay.id);
    expect(await older({}, null)).toEqual({ judged: 1, outcome: 'done' });
    expect(await keysOf(own)).toBeNull();
    expect(await reads(fx.asAdmin)).toEqual(['It is perhaps salary']);
  });

  it('keeps its sender’s key through a later rule, and loses it once the rules that doubted are gone', async () => {
    const pay = await fx.applied(PAY);
    const text = 'It is perhaps salary and perhaps kettle';
    const own = await send(await agent(fx.asB), await agent(fx.asB), text);
    await checkForBoard(deps, fx.deps);
    const tea = await fx.applied(TEA);
    await older();
    expect(await stored(own)).toMatchObject({ keys: [fx.b], unsure: null });
    // A third rule covers it, and is asked alone: its key joins the sender's.
    const IS = 'Only Ana knows what it is';
    const third = await fx.applied(IS);
    fx.calls.length = 0;
    expect(await older()).toEqual({ judged: 1, outcome: 'done' });
    expect(fx.calls.map(({ rules }) => rules)).toEqual([[IS]]);
    expect(new Set(await keysOf(own))).toEqual(new Set([fx.b, third.id]));
    // One of the two that doubted goes: those that are left are asked, and the other still cannot tell.
    await removeRule(fx.ctx, fx.asAdmin, tea.id);
    await fx.run(tea.id);
    fx.calls.length = 0;
    expect(await found()).toBe(1);
    expect(await older()).toEqual({ judged: 1, outcome: 'done' });
    // One call for each rule.
    expect(fx.calls.flatMap(({ rules }) => rules).sort()).toEqual([PAY, IS].sort());
    expect(new Set(await keysOf(own))).toEqual(new Set([fx.b, third.id]));
    expect([await reads(fx.asA), await found()]).toEqual([[], 0]);
    // The other one goes too: the rule that is left covers it, and whom that one names reads it.
    await removeRule(fx.ctx, fx.asAdmin, pay.id);
    await fx.run(pay.id);
    expect(await older()).toEqual({ judged: 1, outcome: 'done' });
    expect(await keysOf(own)).toEqual([third.id]);
    expect(await reads(fx.asA)).toEqual([text]);
    expect(await reads(fx.asAdmin)).toEqual([]);
    expect(await found()).toBe(0);
  });
});

describe('the message board', () => {
  it('says to every person that older messages are still looked at, and stops when they are', async () => {
    await said('Lunch is at noon', 'Dana gets a higher salary');
    expect(await looking()).toBeNull();
    const { id } = await fx.draft(PAY);
    await fx.preview(id);
    expect(await looking()).toBeNull();
    await fx.activate(id);
    for (const who of [fx.asAdmin, fx.asA, fx.asB]) expect(await looking(who)).toBe(LOOKING);
    // An agent that may read nothing is not told that there is something.
    expect(await looking({ ...fx.asA, kind: 'agent', ownerPrincipalId: fx.a })).toBeNull();
    await fx.run(id);
    expect(await looking()).toBe(LOOKING);
    await older();
    // Not a word of the one that stays hidden.
    for (const who of [fx.asAdmin, fx.asA, fx.asB]) expect(await looking(who)).toBeNull();
  });

  it('keeps for the receiver what the rule admits them to: the rights of the moment count', async () => {
    const [from, to] = [await agent(fx.asA), await agent(fx.asB)];
    await send(from, to, 'Dana gets a higher salary');
    await send(from, to, 'Lunch is at noon');
    await fx.applied('Only Ana may know about lunch, at noon'); // admits a alone
    expect(await reads(fx.asB)).toHaveLength(2);
    await older();
    expect(await reads(fx.asB)).toEqual(['Dana gets a higher salary']);
    expect(await reads(fx.asA)).toHaveLength(2);
  });

  // OLDER_RACE_SECONDS=60 for a longer look.
  const SECONDS = Number(process.env.OLDER_RACE_SECONDS ?? 5);
  it('are judged by two jobs beside sends, receipts and the minute’s job: no ring, and none is asked about twice', async () => {
    const mine = await Promise.all([1, 2, 3, 4].map(() => agent(fx.asA)));
    const theirs = await Promise.all([1, 2, 3, 4].map(() => agent(fx.asB)));
    const [m, t] = [(i: number) => mine[i % 4] as Agent, (i: number) => theirs[i % 4] as Agent];
    const old = Array.from({ length: 240 + 24 * SECONDS }, (_, i) => `Old step ${i} is done`);
    const agents = [...mine, ...theirs];
    // Each of the eight writes to the others, one message after the other.
    await Promise.all(
      agents.map(async (from, k) => {
        for (let i = k; i < old.length; i += agents.length) {
          const to = agents[(k + 1 + (i % 7)) % agents.length] as Agent;
          await send(from, to, old[i] as string, i % 6 === 0);
        }
      }),
    );
    await fx.applied(PAY);
    fx.calls.length = 0;
    fx.model.delay = 100 + 15 * SECONDS;
    const deadlocks = async () => {
      // A backend tells its count when it is idle, a second later at most.
      await sleep(1_100);
      const [row] = await fx.sql`
        select deadlocks::int as n from pg_stat_database where datname = current_database()`;
      return row?.n as number;
    };
    const before = await deadlocks();
    const until = Date.now() + SECONDS * 1_000;
    const wrong: string[] = [];
    let n = 0;
    const again = async (name: string, every: number, act: () => Promise<unknown>) => {
      while (Date.now() < until) {
        try {
          await act();
          n += 1;
        } catch (error) {
          wrong.push(
            `${name}: ${(error as Error).message} ${(error as { cause?: Error }).cause?.message}`,
          );
        }
        await sleep(every);
      }
    };
    let news = 0;
    const word = () => `New step ${++news} is done`;
    const receipt = (session: Agent) => async () => {
      const rows = await fx.sql`
        select id from agent_messages where to_id = ${session.id} and state = 'ready' limit 50`;
      const ids = rows.map(({ id }) => id as string);
      if (ids.length > 0) {
        await receivedMessages(fx.ctx, session.by, { session: session.address, ids });
      }
    };
    await Promise.all([
      again('a job', 50, () => older()),
      again('the other job', 50, () => older()),
      again('a send to one’s own', 20, () => send(m(news), m(news + 1), word())),
      again('a send to a teammate', 900, () => send(m(news), t(news), word())),
      ...[0, 1, 2, 3].flatMap((i) => [
        again('a receipt', 30, receipt(m(i))),
        again('a receipt of theirs', 30, receipt(t(i))),
      ]),
      again('a new message’s check', 100, () => checkMessages(deps, fx.deps, fx.kenso)),
      again('the board’s check', 500, () => checkForBoard(deps, fx.deps)),
      again('the minute’s look', 500, () => queueOlderChecks(deps)),
      again('a mark', 200, async () => {
        const { between } = await getBoard(fx.ctx, fx.asA, {});
        for (const { id } of between.data.slice(0, 3)) {
          await markTalk(fx.ctx, fx.asA, { talk: id, done: true });
        }
      }),
    ]);
    const during = fx.calls.length;
    // What was left when the time was over, as the next minutes do it.
    fx.model.delay = 0;
    await lateCalls();
    for (let i = 0; i < 100 && (await older()).outcome !== 'done'; i += 1) {
      await checkMessages(deps, fx.deps, fx.kenso);
      await checkForBoard(deps, fx.deps);
    }
    expect(wrong).toEqual([]);
    expect(await deadlocks()).toBe(before);
    // In how many calls each was, without what its receiver read before it.
    const times = new Map<string, number>();
    for (const { texts } of fx.calls.splice(0)) {
      for (const text of new Set(texts.map((one) => one.split('</known>\n').at(-1) as string))) {
        times.set(text, (times.get(text) ?? 0) + 1);
      }
    }
    expect(old.filter((text) => times.get(text) !== 1)).toEqual([]);
    const { left } = await fx.one<{ left: boolean }>(
      sql`select agent_messages_older(${fx.kenso}) as left`,
    );
    expect([left, n > SECONDS * 10, during > 0]).toEqual([false, true, true]);
  }, 200_000);
});
