// DEV-33779: the minute's job: what is due and what it costs. What it does for a question that nobody answers is
// in overdue.test.ts.
import type { Db } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { costOf, type Plan } from '../helpers.ts';
import { recordingDb } from '../loop/helpers.ts';
import {
  alice,
  ask,
  bob,
  describeJob,
  fx,
  inKenso,
  jobAnswer,
  jobAt,
  lastRequest,
  logged,
  pass,
  rows,
  say,
  sentJobs,
  sentTalks,
  session,
  summarize,
  talkAnswer,
  talkAt,
  talkOf,
  tick,
  useSummaries,
  worker,
} from './summaries-fixture.ts';

useSummaries();

describe('what is due', () => {
  it('a talk that was quiet for 2 minutes, later after bad answers', async () => {
    const a = await session(alice);
    const b = await session(bob);
    const talk = await talkOf(await say(a, b, 'Port 8080', { minutesAgo: 1 }));
    await tick();
    expect(sentTalks()).toEqual([]);
    await pass(talk, 2);
    expect((await tick()).sent).toBe(3); // and both jobs, at their start
    expect(sentTalks()).toEqual([talk]);
    expect(fx.sent.map(({ data }) => Object.keys(data)[1])).toEqual(['jobId', 'jobId', 'talkId']);
    expect(fx.sent.at(-1)?.options).toEqual({ singletonKey: talk });
    await tick();
    expect(sentTalks()).toEqual([talk]);
    await rows(sql`update agent_talks set tries = 2 where id = ${talk}`);
    await tick();
    expect(sentTalks()).toEqual([]);
    await pass(talk, 6);
    await tick();
    expect(sentTalks()).toEqual([talk]);
  });

  it('a job at its start, every 30 minutes and at its end', async () => {
    const lead = await session(alice);
    const helper = await session(alice, { inside: lead.client, agent: 'one' });
    const due = async () => {
      await tick();
      return sentJobs().filter((id) => id === lead.jobId).length;
    };
    for (let i = 0; i < 5; i += 1) await say(helper, lead, `Test ${i} is green`, { minutesAgo: 0 });
    expect(await due()).toBe(1);
    expect(fx.sent).toHaveLength(1); // no call for a note
    await describeJob(lead, jobAnswer());
    expect(await due()).toBe(0);
    for (let i = 0; i < 10; i += 1) await say(helper, lead, `More ${i}`, { minutesAgo: 0 });
    expect(await due()).toBe(0);
    const summarized = (minutes: number) =>
      rows(sql`
      update agent_jobs set summarized_at = now() - make_interval(mins => ${minutes}) where id = ${lead.jobId}`);
    await summarized(29);
    expect(await due()).toBe(0);
    await summarized(31);
    expect(await due()).toBe(1);
    await summarized(5);
    await session(alice, { inside: lead.client, state: 'ended' });
    expect(await due()).toBe(0);
    await rows(
      sql`update agent_jobs set last_at = now() - interval '3 minutes' where id = ${lead.jobId}`,
    );
    expect(await due()).toBe(1);
    // A bad answer waits 30 minutes, at the end too.
    await describeJob(lead, { text: 'no' });
    expect(await jobAt(lead)).toMatchObject({
      tries: 1,
      unsummarized: 10,
      now: 'Fixing the last red test',
    });
    expect(await due()).toBe(0);
    await summarized(31);
    expect(await due()).toBe(1);
  });

  it('a job that has its name once a new talk of it has its sentence, so it tells how that one ended', async () => {
    const a = await session(alice, { task: 'Mock server' });
    const b = await session(bob, { task: 'Browser tests' });
    await say(b, a, 'I start with the tests', { minutesAgo: 0 });
    await describeJob(a, jobAnswer());
    await rows(sql`update agent_talks set unsummarized = 0 where ${b.jobId} = any(job_ids)`);
    const summarized = (minutes: number) =>
      rows(sql`
        update agent_jobs set summarized_at = now() - make_interval(mins => ${minutes}) where id = ${a.jobId}`);
    await summarized(120);
    const due = async () => {
      await tick();
      return sentJobs().includes(a.jobId);
    };
    expect(await due()).toBe(false);
    const c = await session(bob, { task: 'Call panel' });
    const question = await ask(c, a, 'Which port do I take?', { minutesAgo: 1 });
    const talk = await talkOf(question);
    expect(await due()).toBe(false);
    await say(a, c, 'Take 8080', { to: question, minutesAgo: 1 });
    await pass(talk, 2);
    expect(await due()).toBe(false);
    expect(sentTalks()).toContain(talk);
    await summarize(talk, talkAnswer({ title: 'The mock server is on 8080' }));
    expect(await due()).toBe(true);
    await describeJob(a, jobAnswer({ now: 'Done' }));
    expect(lastRequest()).toMatch(/state="settled">The mock server is on 8080/);
    // It does not wait for one that goes on for 10 minutes, for one with a bad answer, nor when it is busy.
    await say(a, c, 'And the host is localhost', { minutesAgo: 0 });
    await summarized(31);
    expect(await due()).toBe(false);
    for (const [now, back] of [
      [
        sql`agent_talks set state_at = now() - interval '11 minutes'`,
        sql`agent_talks set state_at = now()`,
      ],
      [sql`agent_talks set tries = 1`, sql`agent_talks set tries = 0`],
      [sql`agent_jobs set unsummarized = 20`, sql`agent_jobs set unsummarized = 1`],
    ] as const) {
      await rows(sql`update ${now}`);
      expect(await due()).toBe(true);
      await rows(sql`update ${back}`);
      expect(await due()).toBe(false);
    }
  });

  it('a job once at its end, and then every 30 minutes for what goes on in it', async () => {
    const lead = await session(alice);
    const started = await session(alice, { parent: lead.address });
    const helper = await session(alice, { inside: started.client, agent: 'one' });
    await session(alice, { inside: lead.client, state: 'ended' });
    let calls = 0;
    // A note every 3 minutes for half an hour.
    for (let i = 0; i < 10; i += 1) {
      await rows(sql`
        update agent_jobs set last_at = last_at - interval '3 minutes',
                              summarized_at = summarized_at - interval '3 minutes' where id = ${lead.jobId}`);
      await rows(sql`
        update agent_sessions set ended_at = ended_at - interval '3 minutes' where id = ${lead.id}`);
      await say(helper, started, `Test ${i} is green`, { minutesAgo: 3 });
      await tick();
      if (!sentJobs().includes(lead.jobId)) continue;
      calls += 1;
      await describeJob(lead, jobAnswer());
    }
    expect(calls).toBe(1);
  });

  it('nothing while messages are off', async () => {
    const talk = await talkOf(
      await ask(await session(bob), await session(alice), 'Port?', { minutesAgo: 40 }),
    );
    await rows(sql`update workspaces set agent_messages = false where id = ${fx.kenso}`);
    expect(await tick()).toEqual({ unanswered: 0, sent: 0, failed: 0 });
    expect((await talkAt(talk)).state).toBe('open');
    // Nor a job that waited in the queue, nor a workspace nothing opens any more.
    await summarize(talk, talkAnswer());
    expect(fx.provider.calls).toHaveLength(0);
    await rows(sql`update workspaces set agent_messages = true where id = ${fx.kenso}`);
    const key = (state: string) =>
      rows(sql`update workspace_keys set state = ${state} where workspace_id = ${fx.kenso}`);
    await key('revoked');
    const report = await tick();
    await key('active');
    expect(report).toEqual({ unanswered: 0, sent: 0, failed: 0 });
    expect((await tick()).unanswered).toBe(1);
  });

  it('a workspace that fails does not stop the next, and an aborted run ends', async () => {
    await say(await session(alice), await session(bob), 'Port 8080');
    await rows(sql`update workspaces set agent_messages = true where id = ${fx.other}`);
    // The other workspace has a question of its own that nobody answered.
    await rows(sql`
      with s as (select gen_random_uuid() as id), made as (
        insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id, harness, client_session)
        select id, ${fx.other}, 'zz99', ${fx.a}, ${fx.a}, id, id, 'codex', 'x' from s returning id),
      talk as (
        insert into agent_talks (workspace_id, audience_id, crosses, job_ids, person_ids, asked_at)
        select ${fx.other}, ${fx.other}, false, array[id], array[${fx.a}::uuid], now() - interval '40 minutes' from made
        returning id)
      insert into agent_messages (workspace_id, kind, ref, state, from_id, from_person_id, to_id, to_person_id, text_enc,
                                  created_at, talk_id, audience_id)
      select ${fx.other}, 'question', 'q1', 'ready', made.id, ${fx.a}, made.id, ${fx.a}, '\\x00',
             now() - interval '40 minutes', talk.id, ${fx.other} from made, talk`);
    const db = new Proxy(fx.worker, {
      get: (target, prop, receiver) =>
        prop !== 'transaction'
          ? Reflect.get(target, prop, receiver)
          : (run: Parameters<Db['transaction']>[0]) =>
              target.transaction(async (tx) => {
                const result = await run(tx);
                const [at] = await tx.execute<{ id: string }>(sql`select app_workspace_id() as id`);
                if (at?.id === failing) throw new Error('Port 8080');
                return result;
              }),
    });
    let failing = fx.other;
    expect(await tick(fx.deps, { ...worker, db })).toMatchObject({ failed: 1, sent: 3 });
    failing = fx.kenso;
    expect(await tick(fx.deps, { ...worker, db })).toMatchObject({ failed: 1 });
    expect(logged.join()).toContain(fx.kenso);
    expect(logged.join()).not.toContain('8080');
    const ended = new AbortController();
    ended.abort();
    expect(await tick(fx.deps, worker, ended.signal)).toEqual({
      unanswered: 0,
      sent: 0,
      failed: 0,
    });
    await rows(sql`update workspaces set agent_messages = false where id = ${fx.other}`);
  });

  it('costs one statement with nothing to do, and six for a busy workspace, each on its index', async () => {
    const counted = async () => {
      const { db, statements } = recordingDb(fx.worker, { selects: true });
      let single = 0;
      const all = new Proxy(db, {
        get: (target, prop, receiver) => {
          if (prop !== 'execute') return Reflect.get(target, prop, receiver);
          return (query: SQL) => {
            single += 1;
            return fx.worker.execute(query);
          };
        },
      });
      await tick(fx.deps, { ...worker, db: all });
      return { all: single + statements.length, statements };
    };
    expect((await counted()).all).toBe(1);

    const template = await session(alice);
    await say(template, await session(bob), 'One');
    const [talk] = await rows<{ id: string }>(sql`
      select id from agent_talks where unsummarized > 0 and workspace_id = ${fx.kenso}`);
    // 3,000 talks in all, so that reading the whole table would cost more than the index.
    await rows(sql`
      insert into agent_talks (workspace_id, audience_id, crosses, job_ids, person_ids, messages, last_at, unsummarized, summarized_at, state)
      select workspace_id, audience_id, true, job_ids, person_ids, 3, now() - make_interval(mins => i),
             case when i % 300 = 3 then 1 else 0 end, now(), 'settled'
        from agent_talks, generate_series(1, 3000) i where id = ${talk?.id}`);
    await rows(sql`
      with s as (
        insert into agent_sessions (workspace_id, address, principal_id, person_id, id, root_id, job_id, harness, client_session)
        select ${fx.kenso}, 'job' || i, ${alice.principalId}, ${fx.a}, md5(i::text)::uuid, md5(i::text)::uuid, md5(i::text)::uuid, 'codex', 'many' || i
          from generate_series(1, 3000) i returning id)
      insert into agent_jobs (id, workspace_id, person_id, summarized_at) select id, ${fx.kenso}, ${fx.a}, now() from s`);
    await rows(sql`analyze agent_talks`);
    await rows(sql`analyze agent_jobs`);
    await rows(sql`analyze agent_sessions`);
    // The 3,000 talks filled this one through their trigger, so autovacuum analyzes it, at a time of its
    // own. With its statistics a job's wait for its talks goes through agent_talks_due_idx, and without them
    // not: the plans below changed with the moment it came (DEV-35565). So they always have them.
    await rows(sql`analyze agent_talk_jobs`);
    const busy = await counted();
    expect(sentTalks()).toHaveLength(11);
    expect(busy.all).toBeLessThanOrEqual(6);
    // The third looks for questions, and only runs when one is due.
    await ask(await session(bob), template, 'Port?', { minutesAgo: 40 });
    busy.statements.push(
      ...(await counted()).statements.filter(({ sql: text }) => /agent_overdue/.test(text)),
    );

    // What a statement takes its rows from, without what a condition of it asks beside: a job's wait for
    // its talks may go through the index of the due talks too, which makes it no look for due talks.
    const own = (node: Plan): Plan => ({
      ...node,
      Plans: node.Plans?.filter((part) => part['Parent Relationship'] !== 'SubPlan').map(own),
    });
    const plans = await fx.worker.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${fx.kenso}, true)`);
      const found: string[] = [];
      for (const { sql: text, params } of busy.statements) {
        // The pick of due jobs starts with the ones that are due by their time (dueJobs in summaries.ts).
        if (!/^(select [jk]\.|with timely |select id from agent_overdue)/.test(text.trim()))
          continue;
        expect(params).toEqual([]);
        const plan = await tx.execute(sql.raw(`explain (analyze, format json) ${text}`));
        const [ran] = (plan[0]?.['QUERY PLAN'] ?? []) as { Plan: Plan }[];
        found.push(JSON.stringify(own(ran?.Plan as Plan)));
      }
      return found;
    });
    expect(plans).toHaveLength(3);
    for (const name of [
      'agent_talks_unanswered_idx',
      'agent_jobs_due_idx',
      'agent_talks_due_idx',
      // DEV-36092: where a job can be due, by its time and by its end.
      'agent_jobs_timely_idx',
      'agent_sessions_ended_idx',
      'agent_sessions_live_idx',
    ]) {
      expect(
        plans.filter((plan) => plan.includes(name)),
        name,
      ).toHaveLength(1);
    }
  }, 60_000);

  it('takes less than a second, and a few rows of each, with 1,000 workspaces that have nothing due', async () => {
    // Each has a job, a talk and an open question, and none of them is due yet.
    await inKenso(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`create temp table many on commit drop as
        select gen_random_uuid() as ws, gen_random_uuid() as job, gen_random_uuid() as talk, i from generate_series(1, 1000) i`);
      const copied = async (table: string, from: string, set: Record<string, string>) => {
        const columns = await tx.execute<{ name: string }>(sql`
          select column_name as name from information_schema.columns
           where table_schema = 'public' and table_name = ${table} and is_generated = 'NEVER'`);
        const names = columns.map(({ name }) => name);
        await tx.execute(
          sql.raw(`insert into ${table} (${names.map((name) => `"${name}"`).join(', ')})
            select ${names.map((name) => set[name] ?? `t."${name}"`).join(', ')} from many cross join (${from}) t`),
        );
      };
      const mine = `workspace_id = '${fx.kenso}'`;
      await copied('workspaces', `select * from workspaces where id = '${fx.kenso}'`, {
        id: 'many.ws',
        name: `'many ' || many.i`,
        slug: `'many-' || many.i`,
        agent_messages: 'true',
      });
      await copied('workspace_keys', `select * from workspace_keys where ${mine} limit 1`, {
        id: 'gen_random_uuid()',
        workspace_id: 'many.ws',
      });
      await copied('loop_settings', `select * from loop_settings where ${mine}`, {
        workspace_id: 'many.ws',
        enabled: 'true',
      });
      await tx.execute(sql`
        insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id, harness, client_session)
        select job, ws, 'k7f2', ${alice.principalId}, ${fx.a}, job, job, 'codex', 'one' from many`);
      await tx.execute(sql`
        insert into agent_jobs (id, workspace_id, person_id, messages, unsummarized, last_at, summarized_at)
        select job, ws, ${fx.a}, 5, 3, now(), now() - interval '10 minutes' from many`);
      await tx.execute(sql`
        insert into agent_talks (id, workspace_id, audience_id, crosses, job_ids, person_ids, messages, unsummarized, asked_at)
        select talk, ws, ws, false, array[job], array[${fx.a}::uuid], 1, 1, now() from many`);
      await tx.execute(sql`
        insert into agent_messages (workspace_id, kind, ref, state, from_id, from_person_id, to_id, to_person_id,
                                    text_enc, talk_id, audience_id)
        select ws, 'question', 'q1', 'ready', job, ${fx.a}, job, ${fx.a}, '\\x00', talk, ws from many`);
    });
    for (const table of ['agent_sessions', 'agent_jobs', 'agent_talks', 'agent_messages']) {
      await rows(sql.raw(`analyze ${table}`));
    }
    // As a server plans the look and runs it (DEV-35565). Autovacuum analyzes the tables the workspaces
    // were copied into at a time of its own, and with the statistics of workspaces and workspace_keys the
    // planner prices the look at 135,600. Over 100,000 Postgres compiles a statement first, which took 200 ms
    // for this one of 50: the test server has that default, and a server of ours has jit off.
    for (const table of ['workspaces', 'workspace_keys', 'loop_settings']) {
      await rows(sql.raw(`analyze ${table}`));
    }
    await rows(sql`alter function message_summaries_waiting() set jit = off`);
    const times: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const start = performance.now();
      expect(await tick()).toEqual({ unanswered: 0, sent: 0, failed: 0 });
      times.push(performance.now() - start);
    }
    // The fastest of five: other work on this machine only makes one slower. It takes 60 ms, so a bound of
    // 100 was one for a quiet machine (DEV-35565). A second has room for a runner 16 times slower, and the
    // minute it guards against still fails it: one that visits each workspace to ask what is due, as it did
    // before the one look, took 16 seconds for these.
    expect(Math.min(...times)).toBeLessThan(1_000);
    // What a second does not tell: the look reads 19 rows of each workspace, through their indexes. One that
    // read a table for each would read its 1,000 rows for each.
    const look = await fx.worker.transaction((tx) =>
      costOf(tx, 'select id, asks, due from message_summaries_waiting()'),
    );
    expect(look.rows).toBeLessThan(100 * 1_000);
  }, 60_000);
});
