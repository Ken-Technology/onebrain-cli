// DEV-33588: an access rule is switched on and removed as an admin does it (activateRule, removeRule),
// while agents write to each other: what was written before shows to nobody outside of its talk until it
// is judged by that rule, also what was being judged in that very moment, and of all that takes a lock
// for a message or a rule no two wait for each other in a ring.
import type { Caller, Db, Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { activateRule, removeRule } from '../../src/access-rules/index.ts';
import { queueMessageSummaries, settleBoardNames, writeMessageSummary } from '../../src/index.ts';
import {
  checkForBoard,
  checkMessages,
  getBoard,
  getJob,
  judgeOlderMessages,
  lateCalls,
  listMessages,
  markTalk,
  putSession,
  receivedMessages,
  searchMessages,
  sendMessage,
} from '../../src/messages/index.ts';
import type { LoopDeps, WorkerDeps } from '../../src/types.ts';
import { type ApplyFixture, applyFixture } from '../access-rules/apply-fixture.ts';
import { jobAnswer, talkAnswer } from './summaries-fixture.ts';

// The model of this fixture covers a text that holds the last word of a rule's sentence.
const PAY = 'Only Ana may know what people earn, their salary';
const FALCON = 'Only Ana knows the project Falcon';

let fx: ApplyFixture; // its rules admit a alone
let deps: WorkerDeps & { queue: LoopDeps['queue'] };
beforeAll(async () => {
  fx = await applyFixture();
  deps = { db: fx.worker, keys: fx.keys, env: fx.deps.env, queue: fx.deps.queue };
  await fx.sql`update workspaces set agent_messages = true`;
}, 120_000);
afterAll(() => fx?.close());
afterEach(async () => {
  await lateCalls();
  await fx.sql`delete from agent_messages`;
  await fx.sql`delete from agent_talks`;
  await fx.sql`delete from agent_sessions`;
  await fx.reset();
});

type Agent = { id: string; address: string; by: Caller; session: string };
let sessions = 0;
const agent = async (by: Caller): Promise<Agent> => {
  const session = `session-${++sessions}`;
  const input = { harness: 'claude-code', session, state: 'working' } as const;
  const { address } = await putSession(fx.ctx, by, input);
  const { id } = await fx.one<{ id: string }>(
    sql`select id from agent_sessions where address = ${address}`,
  );
  return { id, address, by, session };
};
const send = async (from: Agent, to: Agent, text: string, needsReply = false) => {
  const input = { from: from.address, to: to.address, text, needsReply };
  const [sent] = await sendMessage(fx.ctx, from.by, input);
  return sent as { id: string; state: string };
};
/** What this member reads in the log, the oldest first. */
const reads = async (who: Caller) =>
  (await listMessages(fx.ctx, who, { limit: 50 })).map(({ text }) => text).reverse();
const previewed = async (sentence: string) => {
  const rule = await fx.draft(sentence);
  await fx.preview(rule.id);
  return rule.id;
};
const check = () => checkMessages(deps, fx.deps, fx.kenso);
const board = () => checkForBoard(deps, fx.deps);
/** `db`, where each transaction that is done waits for `hook` before it commits. */
const beforeCommit = (db: Db, hook: () => Promise<unknown>): Db =>
  new Proxy(db, {
    get: (target, prop, receiver) =>
      prop !== 'transaction'
        ? Reflect.get(target, prop, receiver)
        : (fn: (tx: Tx) => Promise<unknown>, config?: Parameters<Db['transaction']>[1]) =>
            target.transaction(async (tx) => {
              const done = await fn(tx);
              await hook();
              return done;
            }, config),
  });
/**
 * Resolves once somebody waits for a lock in this database. `who` is what must wait for one: it fails when that
 * is done without. No count of tries ends it, as on a busy runner `who` took longer than any to get to the lock
 * (DEV-35565); before the test's own time is up it ends, so that the transaction around it does too.
 */
const somebodyWaits = async (who: Promise<unknown>) => {
  let done = false;
  const ends = () => {
    done = true;
  };
  who.then(ends, ends);
  const enough = Date.now() + 20_000;
  while (!done && Date.now() < enough) {
    const [row] = await fx.sql`
      select exists (select 1 from pg_stat_activity
                      where datname = current_database() and wait_event_type = 'Lock') as waits`;
    if (row?.waits) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('nobody waited for a lock');
};
/** Switches the rule on, and commits only once `beside`, begun when all was written, waits for it. */
const activateBeside = async <T>(rule: string, beside: () => Promise<T>): Promise<T> => {
  let begun: Promise<T> | undefined;
  const db = beforeCommit(fx.ctx.db, async () => {
    begun ??= beside();
    begun.catch(() => {});
    await somebodyWaits(begun);
  });
  await activateRule({ ...fx.ctx, db }, fx.asAdmin, rule);
  return begun as Promise<T>;
};

describe('a rule that is switched on while a message is judged by the ones before it', () => {
  const TEXT = 'The falcon flies on Monday';

  it('judges one that waits: whom it does not admit reads nothing of it', async () => {
    await fx.applied(PAY);
    const [from, to] = [await agent(fx.asB), await agent(fx.asA)];
    const { id, state } = await send(from, to, TEXT);
    expect(state).toBe('checking');
    const falcon = await previewed(FALCON);
    expect(await activateBeside(falcon, check)).toMatchObject({ delivered: 1, refused: 0 });
    const { keys } = await fx.one<{ keys: string[] }>(
      sql`select access_keys as keys from agent_messages where id = ${id}`,
    );
    expect(keys).toEqual([falcon]);
    expect(await reads(fx.asAdmin)).toEqual([]);
    expect(await reads(fx.asA)).toEqual([TEXT]);
  });

  it('judges one for the board, too', async () => {
    await fx.applied(PAY);
    const { id, state } = await send(await agent(fx.asB), await agent(fx.asB), TEXT);
    expect(state).toBe('sent');
    const falcon = await previewed(FALCON);
    expect(await activateBeside(falcon, board)).toMatchObject({ judged: 1, failed: 0 });
    const { keys } = await fx.one<{ keys: string[] }>(
      sql`select access_keys as keys from agent_messages where id = ${id}`,
    );
    expect(keys).toEqual([falcon]);
    expect(await reads(fx.asAdmin)).toEqual([]);
  });

  it('keeps no words of a model that read a talk without that rule', async () => {
    const { id } = await send(await agent(fx.asB), await agent(fx.asA), TEXT, true);
    const { talk } = await fx.one<{ talk: string }>(
      sql`select talk_id as talk from agent_messages where id = ${id}`,
    );
    // It is due once nobody wrote for two minutes.
    await fx.sql`update agent_talks set last_at = now() - interval '1 hour' where id = ${talk}`;
    const falcon = await previewed(FALCON);
    const { provider } = fx.deps;
    fx.provider.script([talkAnswer({ title: TEXT })]);
    fx.deps.provider = () => fx.provider;
    try {
      const job = { workspaceId: fx.kenso, talkId: talk };
      await activateBeside(falcon, () => writeMessageSummary(deps, fx.deps, job));
    } finally {
      fx.deps.provider = provider;
    }
    expect(fx.provider.calls).toHaveLength(1);
    expect(
      await fx.one(sql`
        select title_enc is not null as titled, summarized_at is not null as written from agent_talks where id = ${talk}`),
    ).toEqual({ titled: false, written: false });
  });
});

// DEV-36091 (finding 1 of a review): a team agent is told the words about a job of its
// own key by the time they were written at, so words that a model wrote without a rule must never get a time
// since it. The check held a transaction open that had inserted the next rule by hand, without the lock of
// the rules. An admin's switch holds that lock to its commit (activateRule), and the write takes it shared
// (summarize in summaries.ts): so the two are one after the other, whichever comes first.
describe('a rule that is switched on while a model writes about a team agent’s job', () => {
  const GATE = 'The gate is shut';
  /** A job of a team agent's own key with one note in it, due, and how the agent is shown it. */
  const made = async (name: string) => {
    const [team] = await fx.sql`
      insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
      values ('agent', ${name}, ${fx.kenso}, 'workspace', ${fx.b}) returning id`;
    const id = team?.id as string;
    const desk = { ...fx.asB, kind: 'agent', principalId: id, ownerPrincipalId: null, actsAs: id };
    const lead = await agent(desk as Caller);
    const input = { harness: 'claude-code', session: lead.session, state: 'working' } as const;
    const { address } = await putSession(fx.ctx, lead.by, { ...input, agent: 'one' });
    await sendMessage(fx.ctx, lead.by, { from: address, to: lead.address, text: GATE });
    const shown = async () => {
      const { job } = await getJob(fx.ctx, lead.by, lead.id);
      const { found } = await searchMessages(fx.ctx, lead.by, { q: 'Gate', limit: 9 });
      return {
        named: job.label === 'Gate' && job.now !== null,
        found: found.jobs.data.some(({ job: one }) => one === lead.id),
      };
    };
    const stored = () =>
      fx.one<{ named: boolean; since: boolean | null; left: number }>(sql`
        select label_enc is not null as named, unsummarized as left,
               written_at >= (select max(activated_at) from access_rules
                               where workspace_id = ${fx.kenso} and state = 'active') as since
          from agent_jobs where id = ${lead.id}`);
    /** One run of the job that writes about it, with a model that names it "Gate". */
    const write = async (on = deps) => {
      const { provider } = fx.deps;
      fx.provider.script([jobAnswer({ label: 'Gate' })]);
      fx.deps.provider = () => fx.provider;
      try {
        await writeMessageSummary(on, fx.deps, { workspaceId: fx.kenso, jobId: lead.id });
      } finally {
        fx.deps.provider = provider;
      }
    };
    return { lead, shown, stored, write };
  };
  const [told, untold] = [
    { named: true, found: true },
    { named: false, found: false },
  ];

  it('keeps no words of a model that read the job without that rule, and writes them under it next', async () => {
    const { shown, stored, write } = await made('gate desk');
    const falcon = await previewed(FALCON);
    const calls = fx.provider.calls.length;
    // The model has answered and the write waits for the switch, which has its time and is not there yet.
    await activateBeside(falcon, write);
    expect(fx.provider.calls).toHaveLength(calls + 1);
    expect(await stored()).toEqual({ named: false, since: null, left: 1 });
    expect(await shown()).toEqual(untold);
    // Still due: the next run reads it under the rule, and its words have a time since.
    await write();
    expect(fx.provider.calls).toHaveLength(calls + 2);
    expect(await stored()).toEqual({ named: true, since: true, left: 0 });
    expect(await shown()).toEqual(told);
  });

  it('gives words that were written first a time before the rule, which waits for them', async () => {
    const { shown, stored, write } = await made('mill desk');
    const falcon = await previewed(FALCON);
    const calls = fx.provider.calls.length;
    // The write holds the lock, and commits only once the switch waits for it.
    let switching: Promise<unknown> | undefined;
    const db = beforeCommit(deps.db, async () => {
      if (fx.provider.calls.length === calls || switching) return;
      switching = fx.activate(falcon);
      switching.catch(() => {});
      await somebodyWaits(switching);
    });
    await write({ ...deps, db });
    expect(switching).toBeDefined();
    await switching;
    expect(await stored()).toEqual({ named: true, since: false, left: 0 });
    expect(await shown()).toEqual(untold);
  });

  it('waits for no other write and no save: the lock is shared', async () => {
    const { stored, write } = await made('weir desk');
    // As a save, a check or another summary's write holds it (holdRules), open until this one is done.
    await fx.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock_shared(hashtextextended(${`access-rules:${fx.kenso}`}, 0))`;
      await write();
    });
    expect(await stored()).toMatchObject({ named: true, left: 0 });
  });
});

describe('what the board says of a talk that somebody reads in part', () => {
  /** The newest of a talk that this person knows of, as their rows have it, and that of the talk. */
  const knows = (person: string) =>
    fx.sql`
      select distinct extract(epoch from l.seen_at)::float8 as seen, extract(epoch from l.last_at)::float8 as last,
                      l.seen_own as own, l.seen_state as state
        from agent_talk_jobs l where l.person_id = ${person}`.then((rows) =>
      rows.map(
        (row) => ({ ...row }) as { seen: number; last: number; own: boolean; state: string },
      ),
    );

  it('goes back when a rule is switched on, once, and comes forward again when it is removed', async () => {
    // The admin's agent, Ana's and b's in one talk: the same words to each, then one that a rule keeps from b.
    const pay = await fx.applied(PAY);
    const [a, own, b] = [await agent(fx.asA), await agent(fx.asA), await agent(fx.asB)];
    await send(a, b, 'The build is green');
    await send(a, own, 'The build is green');
    await check();
    await board();
    await fx.sql`
      insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id, to_person_id, text_enc,
                                  talk_id, audience_id, access_keys, access_checked_at, created_at, ready_at)
      select workspace_id, 'note', 'ready', from_id, from_person_id, to_id, to_person_id, text_enc, talk_id,
             audience_id, ${[pay.id]}::uuid[], now(), now() + interval '1 minute', now()
        from agent_messages where to_id = ${own.id}`;
    // As the count and the check of that one leave the talk.
    const settle = () => fx.sql`
      update agent_talks k set last_at = m.at, access_keys = ${[pay.id]}::uuid[], state = 'settled', state_at = now()
        from (select talk_id, max(created_at) as at from agent_messages group by talk_id) m where m.talk_id = k.id`;
    await settle();
    const [before] = await knows(fx.b);
    expect(before).toMatchObject({ own: false, state: 'open' });
    expect(before?.seen).toBeLessThan(before?.last as number);

    const falcon = await previewed(FALCON);
    await fx.activate(falcon);
    const [on] = await knows(fx.b);
    expect(on).toMatchObject({ own: true, state: 'open' });
    expect(on?.seen).toBeLessThan(before?.seen as number);
    await removeRule(fx.ctx, fx.asAdmin, falcon);
    expect(await knows(fx.b)).toEqual([before]);

    // Without the one that hides the newest message b knows the talk as everybody does.
    await fx.activate(await previewed(FALCON));
    await removeRule(fx.ctx, fx.asAdmin, pay.id);
    expect(await knows(fx.b)).toEqual([on]);
  });

  it('is written once for a rule, however often its row changes before the commit', async () => {
    const [a, b] = [await agent(fx.asA), await agent(fx.asB)];
    await send(a, b, 'The build is green');
    await fx.sql`
      create table ruled_log (at timestamptz default clock_timestamp());
      create function ruled_note() returns trigger language plpgsql security definer as $$
        begin insert into ruled_log default values; return null; end $$;
      create trigger ruled_note after update on agent_talk_jobs for each statement execute function ruled_note()`.simple();
    try {
      const rule = await previewed(FALCON);
      await fx.sql`delete from ruled_log`;
      await fx.activate(rule);
      const [{ n } = { n: 0 }] = await fx.sql`select count(*)::int as n from ruled_log`;
      expect(n).toBe(1);
    } finally {
      await fx.sql`drop trigger ruled_note on agent_talk_jobs; drop function ruled_note(); drop table ruled_log`.simple();
    }
  });
});

describe('at the same moment', () => {
  const TALKS = 24;
  const ROUNDS = 6;
  const OLDER = 'the job of the older messages';

  /** Everything that takes a lock for a rule or a message, each as its caller runs it. */
  const scene = async () => {
    const pay = await fx.applied(PAY);
    const mine: Agent[] = [];
    const theirs: Agent[] = [];
    for (let i = 0; i < 4; i += 1) {
      mine.push(await agent(fx.asA));
      theirs.push(await agent(fx.asB));
    }
    const [m, t] = [(i: number) => mine[i % 4] as Agent, (i: number) => theirs[i % 4] as Agent];
    // Talks between each two of them, with questions that nobody answers.
    for (let i = 0; i < TALKS; i += 1) {
      const [from, to] =
        i % 2 ? [m(i), t(i >> 2)] : [t(i >> 1), i % 4 ? m(i >> 2) : t((i >> 1) + 1)];
      await send(from, to, `Is step ${i} done?`, true);
    }
    for (let left = true; left; ) ({ left } = await check());
    await board();
    /** Each round finds the same: open questions from an hour ago, which nobody was told of. */
    const again = async () => {
      await fx.sql`update agent_messages set created_at = now() - interval '1 hour' where kind = 'question'`;
      await fx.sql`
        update agent_talks set state = 'open', needs_why = null, needs_person_id = null, decided_at = null,
                               asked_at = now() - interval '1 hour'`;
      await fx.sql`delete from agent_talk_marks`;
      // As if each of them knew their talk by a message to others: those are the rows a new rule writes.
      await fx.sql`update agent_talk_jobs set seen_own = false`;
    };
    /** As if every third message was from before the rule that is on. */
    const unjudged = async () => {
      await fx.sql`
        update agent_messages set access_keys = null, access_checked_at = null
         where state <> 'checking' and id in (
           select id from (select id, row_number() over (order by id) as n from agent_messages) m where n % 3 = 0)`;
    };
    let n = 0;
    const word = () => `Step ${++n} is done`;
    const covered = async () => {
      await fx.seed([`The falcon ${++n}`, `A falcon ${++n}`], { near: true });
    };
    const page = async (who: Caller) => {
      const { needs, waiting, between, inside } = await getBoard(fx.ctx, who, {});
      return [needs, waiting, between, inside].flatMap(({ data }) => data.map(({ id }) => id));
    };
    const acts: Record<string, () => Promise<unknown>> = {
      'a send to one’s own agent': () => send(m(n), m(n + 1), word()),
      'a send to a teammate': () => send(m(n), t(n), word()),
      'a question back': () => send(t(n), m(n), word(), true),
      'a receipt': async () => {
        const rows = await fx.sql`
          select id from agent_messages where to_id = ${m(n).id} and state = 'ready' order by random()`;
        const ids = rows.map(({ id }) => id as string);
        await receivedMessages(fx.ctx, fx.asA, { session: m(n).address, ids });
      },
      'a check': check,
      'the board’s check': async () => {
        const { failed } = await board();
        if (failed > 0) throw new Error('the board’s check failed');
      },
      'the minute’s look for unanswered questions': async () => {
        const { failed } = await queueMessageSummaries(deps, null);
        if (failed > 0) throw new Error('the minute’s job failed');
      },
      'the names of the board': () => settleBoardNames(deps, fx.kenso),
      [OLDER]: () => judgeOlderMessages(deps, fx.deps, fx.kenso),
      'a person marks talks as done': async () => {
        for (const talk of (await page(fx.asA)).slice(0, 5)) {
          await markTalk(fx.ctx, fx.asA, { talk, done: true });
        }
      },
      'a session turns private': async () => {
        const extra = await agent(fx.asB);
        await send(extra, m(n), word());
        const input = { harness: 'claude-code', session: extra.session, state: 'working' } as const;
        await putSession(fx.ctx, fx.asB, { ...input, private: true });
      },
    };
    return { pay, again, unjudged, covered, acts };
  };
  /** Runs them all, and names each that Postgres ended because two waited for each other. */
  const together = async (all: [string, Promise<unknown>][]) => {
    const ended = await Promise.allSettled(all.map(([, act]) => act));
    return ended.flatMap((one, i) => {
      if (one.status === 'fulfilled') return [];
      const { code, message, cause } = one.reason as Error & { code?: string; cause?: Error };
      const why = [code, message, cause?.message].join(' ');
      // The rules may change under a send, and a page be gone: its caller is told, and nothing hangs.
      return /rules just changed|No such talk/.test(why) ? [] : [`${all[i]?.[0]}: ${why}`];
    });
  };
  const deadlocks = async () => {
    // A backend tells its count when it is idle, a second later at most.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const [row] = await fx.sql`
      select deadlocks::int as n from pg_stat_database where datname = current_database()`;
    return row?.n as number;
  };

  it('a rule is switched on, applied and removed beside each of the others, and none waits in a ring', async () => {
    const { again, unjudged, covered, acts } = await scene();
    const before = await deadlocks();
    const wrong: string[] = [];
    for (const [name, act] of Object.entries(acts)) {
      await again();
      // For this one alone: a talk that waits already has nothing to write when a rule is switched on.
      if (name === OLDER) await unjudged();
      await covered();
      const rule = await previewed(FALCON);
      const beside = (what: string, change: () => Promise<unknown>) =>
        together([
          [`${what} beside ${name}`, change()],
          [`${name} beside ${what}`, act()],
          [`${name} again beside ${what}`, act()],
        ]).then((found) => wrong.push(...found));
      await beside('switching a rule on', () => fx.activate(rule));
      await again();
      await beside('the job that hides memories', () => fx.run(rule));
      await again();
      await beside('removing a rule', () => removeRule(fx.ctx, fx.asAdmin, rule));
    }
    expect(wrong).toEqual([]);
    expect(await deadlocks()).toBe(before);
  }, 120_000);

  it('nor do all of them at once', async () => {
    const { again, unjudged, covered, acts } = await scene();
    const before = await deadlocks();
    const wrong: string[] = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      await again();
      if (round % 2 === 1) await unjudged();
      await covered();
      const rule = await previewed(FALCON);
      const switched = fx.activate(rule).then(async () => {
        await fx.run(rule);
        await removeRule(fx.ctx, fx.asAdmin, rule);
      });
      const rest = Object.entries(acts).map(([name, act]): [string, Promise<unknown>] => [
        name,
        act(),
      ]);
      wrong.push(...(await together([['the rule', switched], ...rest])));
    }
    expect(wrong).toEqual([]);
    expect(await deadlocks()).toBe(before);
  }, 120_000);

  it('switching a rule on waits for a talk that somebody writes, and holds no row they write next', async () => {
    const { again } = await scene();
    const talks = await fx.sql`select id from agent_talks order by id`;
    const ends = [talks[0]?.id, talks.at(-1)?.id] as string[];
    // Whichever of the two a new rule comes to first.
    for (const [one, other] of [ends, [...ends].reverse()]) {
      await again();
      const rule = await previewed(FALCON);
      const writer = await fx.sql.reserve();
      try {
        // As the minute's job, which locks its talks in the order of their ids, and then writes them in any.
        await writer`begin`;
        await writer`select 1 from agent_talks where id = any (${ends}) order by id for no key update`;
        await writer`update agent_talks set state = 'waiting' where id = ${one as string}`;
        const on = fx.activate(rule);
        on.catch(() => {});
        await somebodyWaits(on);
        await writer`update agent_talks set state = 'waiting' where id = ${other as string}`;
        await writer`commit`;
        expect(await on).toMatchObject({ state: 'active' });
      } finally {
        await writer`rollback`.catch(() => {});
        writer.release();
      }
      await removeRule(fx.ctx, fx.asAdmin, rule);
    }
  });

  it('the board’s check waits for a talk that somebody writes, and holds none they write next', async () => {
    await fx.applied(PAY);
    const own = await Promise.all(Array.from({ length: 8 }, () => agent(fx.asB)));
    for (const [i, from] of own.entries()) await send(from, own[(i + 1) % 8] as Agent, `Step ${i}`);
    // The messages come in the order of their talks, and then in the opposite one.
    for (const order of [sql`asc`, sql`desc`]) {
      await fx.admin.execute(sql`
        update agent_messages m set access_keys = array[m.from_person_id], access_checked_at = null,
                                    created_at = now() - interval '1 hour' + n.at * interval '1 second'
          from (select id, row_number() over (order by talk_id ${order}) as at from agent_messages) n
         where n.id = m.id`);
      const talks = (await fx.sql`select id from agent_talks order by id`).map(({ id }) => id);
      expect(talks).toHaveLength(8);
      const writer = await fx.sql.reserve();
      try {
        // As the minute's job, which locks its talks one after the other in the order of their ids.
        await writer`begin`;
        await writer`select 1 from agent_talks where id = ${talks[0]} for no key update`;
        const checked = board();
        checked.catch(() => {});
        await somebodyWaits(checked);
        await writer`select 1 from agent_talks where id = any (${talks}) order by id for no key update`;
        await writer`commit`;
        expect(await checked).toMatchObject({ judged: 8, failed: 0 });
      } finally {
        await writer`rollback`.catch(() => {});
        writer.release();
      }
    }
  });
});
