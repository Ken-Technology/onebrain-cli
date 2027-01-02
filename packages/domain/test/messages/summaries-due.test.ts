// DEV-36092: where the minute's job looks for a job that is due. It reads only where one can be, by its
// time and by its end (428-agent-summaries.sql, dueJobs in summaries.ts): here that this finds the jobs
// that asking every waiting job found, at each time that decides, and what it reads while 20,000 old
// jobs of a team agent wait their half hour after a new access rule.
import { readFileSync } from 'node:fs';
import type { Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { dueJobs } from '../../src/messages/summaries.ts';
import { costOf } from '../helpers.ts';
import { alice, fx, rule, useSummaries } from './summaries-fixture.ts';

useSummaries();

/** In a transaction that is undone: no other test has these jobs in its workspace. */
async function undone<T>(run: (tx: Tx) => Promise<T>): Promise<T> {
  class Undone extends Error {
    readonly value: T;
    constructor(value: T) {
      super('undone');
      this.value = value;
    }
  }
  return fx.admin
    .transaction(async (tx) => {
      throw new Undone(await run(tx as unknown as Tx));
    })
    .catch((error: unknown) => {
      if (error instanceof Undone) return error.value;
      throw error;
    });
}
/** From here on as the worker in the workspace of these tests, which is how the minute's job asks. */
const asWorker = async (tx: Tx) => {
  await tx.execute(sql`select set_config('app.workspace_id', ${fx.kenso}, true)`);
  await tx.execute(sql`set local role onebrain_worker`);
};
const text = (query: SQL) => new PgDialect().sqlToQuery(query).sql;

/**
 * What the pick asked until DEV-36092, word for word: every waiting job of the workspace, from the one
 * with the newest message down.
 */
const WALK = `
  select j.id as "jobId" from agent_jobs j join agent_sessions s on s.id = j.id
   where j.workspace_id = app_workspace_id() and j.unsummarized > 0 and agent_job_due(j, s)
     and not (j.now_enc is not null and j.summarized_at > '2000-01-01' and j.unsummarized < 20 and exists (
       select 1 from agent_talk_jobs l join agent_talks k on k.id = l.talk_id
        where l.workspace_id = app_workspace_id() and l.job_id = j.id
          and (not l.shut or j.open_messages = 0)
          and k.unsummarized > 0 and k.tries = 0 and k.state_at > now() - interval '10 minutes'))
   order by j.last_at desc limit 100`;
/** And the look: whether any waiting job is due. */
const ANY = `
  select exists (select 1 from agent_jobs j join agent_sessions s on s.id = j.id
                  where j.workspace_id = app_workspace_id() and j.unsummarized > 0 and agent_job_due(j, s)) as due`;

describe('where a job can be due', () => {
  // Every way a session can stand at this moment, each at the times that decide: the 11 minutes and the
  // day after which a quiet one counts as gone, and half an hour more. And of a job the time it is due
  // by, its tries and its last message, at the half hour and the 2 minutes. A transaction has one
  // `now()`, so a time that is written as exactly half an hour ago is that for every statement in it.
  it('finds each job that asking every waiting job found, and no other', async () => {
    const found = await undone(async (tx) => {
      await tx.execute(sql`
        create temp table kinds on commit drop as
        select row_number() over () as k, v.* from (values
          ('claude-code', 'working', interval '0', null::interval),
          ('claude-code', 'working', interval '11 minutes', null),
          ('claude-code', 'working', interval '11 minutes 1 second', null),
          ('claude-code', 'working', interval '40 minutes', null),
          ('claude-code', 'working', interval '41 minutes', null),
          ('claude-code', 'working', interval '42 minutes', null),
          ('claude-code', 'idle', interval '25 minutes', null),
          ('other', 'working', interval '12 minutes', null),
          ('other', 'working', interval '1 day', null),
          ('other', 'working', interval '1 day 10 minutes', null),
          ('other', 'working', interval '1 day 30 minutes', null),
          ('other', 'working', interval '1 day 31 minutes', null),
          ('claude-code', 'ended', interval '5 minutes', interval '5 minutes'),
          ('claude-code', 'ended', interval '29 minutes', interval '29 minutes'),
          ('claude-code', 'ended', interval '30 minutes', interval '30 minutes'),
          ('claude-code', 'ended', interval '31 minutes', interval '31 minutes'),
          ('claude-code', 'ended', interval '5 minutes', null),
          ('claude-code', 'ended', interval '50 minutes', interval '5 minutes'),
          ('other', 'ended', interval '5 minutes', interval '50 minutes')
        ) v (harness, state, seen, ended)`);
      await tx.execute(sql`
        create temp table made on commit drop as
        select md5('due' || k.k || '-' || u || '-' || coalesce(z::text, 'never') || '-' || t || '-' || l)::uuid as id,
               k.k, k.harness, k.state, k.seen, k.ended, u, z, t, l,
               row_number() over () as n
          from kinds k
               cross join unnest(array[0, 1, 25]) u
               cross join unnest(array[null, interval '29 minutes', interval '30 minutes', interval '31 minutes',
                                       interval '1000 years']) z
               cross join unnest(array[0, 1]) t
               cross join unnest(array[interval '1 minute', interval '2 minutes', interval '3 minutes']) l`);
      await tx.execute(sql`
        insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id, harness,
                                    client_session, state, seen_at, ended_at)
        select id, ${fx.kenso}, 'due' || n, ${alice.principalId}, ${fx.a}, id, id, harness, 'due' || n, state,
               now() - seen, now() - ended from made`);
      // A name and how it stands for every second one: the pick leaves such a job to a talk of the last
      // 10 minutes, and none is here.
      await tx.execute(sql`
        insert into agent_jobs (id, workspace_id, person_id, unsummarized, summarized_at, tries, last_at, now_enc)
        select id, ${fx.kenso}, ${fx.a}, u, now() - z, t, now() - l - n * interval '1 microsecond',
               case when n % 2 = 0 then '\\x00'::bytea end from made`);
      await asWorker(tx);

      // Both parts together are all of agent_job_due: no due job is outside of them.
      const [outside] = await tx.execute<{ due: number; byEnd: number; outside: number }>(sql`
        with due as (
          select j.id, s.id in (select e.id from agent_jobs_ended(app_workspace_id()) e (id)) as ended,
                 j.id in (select t.id from agent_jobs_timely(app_workspace_id(), 100000) t (id)) as timely
            from agent_jobs j join agent_sessions s on s.id = j.id
           where j.workspace_id = app_workspace_id() and j.unsummarized > 0 and agent_job_due(j, s))
        select count(*)::int as due, (count(*) filter (where not timely))::int as "byEnd",
               (count(*) filter (where not timely and not ended))::int as outside from due`);

      /** The jobs that both ways pick, with only the sessions of `kinds` having something new. */
      const picked = async (kinds: number[]) => {
        await tx.execute(sql`savepoint part`);
        await tx.execute(sql`reset role`);
        await tx.execute(sql`
          update agent_jobs j set unsummarized = 0 from made m
           where m.id = j.id and m.k <> all (${`{${kinds.join(',')}}`}::int[])`);
        await asWorker(tx);
        const [timely] = await tx.execute<{ n: number }>(
          sql`select count(*)::int as n from agent_jobs_timely(app_workspace_id(), 100000)`,
        );
        const now = (await tx.execute<{ jobId: string }>(dueJobs())).map(({ jobId }) => jobId);
        const was = (await tx.execute<{ jobId: string }>(sql.raw(WALK))).map(({ jobId }) => jobId);
        const [any] = await tx.execute<{ due: boolean }>(sql.raw(ANY));
        const look = await tx.execute<{ due: boolean }>(
          sql`select due from message_summaries_waiting() where id = ${fx.kenso}`,
        );
        await tx.execute(sql`rollback to savepoint part`);
        return { timely: timely?.n ?? 0, now, was, any: any?.due, look: look[0]?.due ?? false };
      };
      const each = [];
      for (let kind = 1; kind <= 19; kind += 1) each.push(await picked([kind]));
      const all = await picked(Array.from({ length: 19 }, (_, i) => i + 1));
      return { outside, each, all };
    });

    expect(found.outside?.outside).toBe(0);
    // Jobs that only the end of their session makes due are among them, or this would prove nothing.
    expect(found.outside?.byEnd).toBeGreaterThan(20);
    expect(found.outside?.due).toBeGreaterThan(400);
    // One kind of session at a time: fewer than 100 due jobs, so the pick names every one, and few
    // enough by their time that it reads them from their index and not by the walk.
    for (const [index, part] of found.each.entries()) {
      expect(part.timely, `kind ${index + 1}`).toBeLessThanOrEqual(200);
      expect(part.was.length, `kind ${index + 1}`).toBeLessThan(100);
      expect(part.was.length, `kind ${index + 1}`).toBeGreaterThan(0);
      expect(part.now, `kind ${index + 1}`).toEqual(part.was);
      expect(part.look, `kind ${index + 1}`).toBe(part.any);
    }
    // All at once: more than 200 are due by their time, so it is the walk, and the same 100 in the same order.
    expect(found.all.timely).toBeGreaterThan(200);
    expect(found.all.was).toHaveLength(100);
    expect(found.all.now).toEqual(found.all.was);
    expect(found.all.look).toBe(true);
  }, 120_000);

  it('answers that none is due while jobs wait their half hour, and that one is once its session ended', async () => {
    const said = await undone(async (tx) => {
      await tx.execute(sql`
        with s as (
          insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id, harness,
                                      client_session, seen_at)
          select md5('wait' || i)::uuid, ${fx.kenso}, 'wait' || i, ${alice.principalId}, ${fx.a}, md5('wait' || i)::uuid,
                 md5('wait' || i)::uuid, 'claude-code', 'wait' || i, now()
            from generate_series(1, 5) i returning id)
        insert into agent_jobs (id, workspace_id, person_id, unsummarized, summarized_at, last_at)
        select id, ${fx.kenso}, ${fx.a}, 1, now() - interval '10 minutes', now() - interval '5 minutes' from s`);
      const look = async () => {
        const rows = await tx.execute<{ due: boolean }>(
          sql`select due from message_summaries_waiting() where id = ${fx.kenso}`,
        );
        return rows[0]?.due ?? false;
      };
      const waiting = await look();
      await tx.execute(
        sql`update agent_sessions set state = 'ended', ended_at = now() where id = md5('wait3')::uuid`,
      );
      const ended = await look();
      await asWorker(tx);
      const picked = await tx.execute<{ jobId: string; is: string }>(
        sql`select d."jobId", md5('wait3')::uuid::text as is from (${dueJobs()}) d`,
      );
      return { waiting, ended, picked };
    });
    expect(said.waiting).toBe(false);
    expect(said.ended).toBe(true);
    expect(said.picked.map(({ jobId }) => jobId)).toEqual([said.picked[0]?.is]);
  });
});

describe('the indexes it reads', () => {
  it('are named in the header of their file with the statement that builds each on a large table', () => {
    const file = readFileSync(
      new URL('../../../db/sql/428-agent-summaries.sql', import.meta.url),
      'utf8',
    );
    const flat = (statement: string) => statement.replace(/\s+/g, ' ').trim();
    const ddl = [
      ...file.matchAll(/select onebrain_deploy\.index\(\$ddl\$\n([\s\S]*?)\n\$ddl\$\);/g),
    ].map(([, statement]) => flat(statement as string));
    const added = ddl.filter((statement) =>
      /agent_jobs_timely_idx|agent_jobs_old_idx|agent_sessions_ended_idx/.test(statement),
    );
    expect(added).toHaveLength(3);
    // The header: each line of a statement begins with `--   `.
    const byHand = file
      .slice(0, file.indexOf('select onebrain_deploy.index'))
      .split('\n')
      .flatMap((line) => (line.startsWith('--   ') ? [line.slice(5)] : []))
      .join('\n')
      .split(';')
      .map(flat)
      .filter((statement) => statement.startsWith('create index'));
    expect(byHand.sort()).toEqual(
      added
        .map((statement) => statement.replace('create index', 'create index concurrently'))
        .sort(),
    );
  });
});

describe('what it reads at 20,000 old jobs of a team agent', () => {
  // A new rule makes each of them due once, when the rule is half an hour old (renew_agent_job_words):
  // until then 20,000 jobs wait with something new in them, and none is due. Counted in pages of our
  // own tables and indexes (costOf), beside what the walk reads in the same run.
  //
  // The 20,000 are written as that renewal leaves a job, and five more go through it here, which shows
  // that this is the state. Renewed in this one transaction, each would leave its entry from before in
  // front of the list's index, and Postgres clears those only at the first read after the commit: the
  // list would count 20,000 rows that are gone, once, which no run after a deploy reads again.
  it('a few pages for the look, the pick and the list of old jobs while none is due and none waits', async () => {
    await rule('Wages');
    const cost = await undone(async (tx) => {
      const [team] = await tx.execute<{ id: string }>(sql`
        insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
        values ('agent', 'night desk', ${fx.kenso}, 'workspace', ${fx.b}) returning id`);
      await tx.execute(sql`select set_config('app.workspace_id', ${fx.kenso}, true)`);
      await tx.execute(sql`
        with s as (
          insert into agent_sessions (workspace_id, address, principal_id, person_id, id, root_id, job_id, harness,
                                      client_session, state, seen_at, ended_at)
          select ${fx.kenso}, 'old' || i, ${team?.id}::uuid, ${fx.b}::uuid, md5('old' || i)::uuid, md5('old' || i)::uuid,
                 md5('old' || i)::uuid, 'codex', 'old' || i, case when i % 2 = 0 then 'ended' else 'working' end,
                 now() - interval '1 year', case when i % 2 = 0 then now() - interval '1 year' end
            from generate_series(1, 20005) i returning id, person_id, address)
        insert into agent_jobs (id, workspace_id, person_id, label_enc, title_enc, unsummarized, summarized_at,
                                written_at, last_at)
        select s.id, ${fx.kenso}, s.person_id, '\\x00', '\\x00', case when o.renewed then 1 else 0 end,
               case when o.renewed then agent_rules_since() else now() - interval '1 year' end,
               now() - interval '1 year', now() - interval '1 year'
          from s, lateral (select substr(s.address, 4)::int <= 20000 as renewed) o`);
      await asWorker(tx);
      const list = 'select t.id from agent_jobs_to_renew(agent_rules_since()) t (id)';
      const before = await tx.execute(sql.raw(list));
      const [renewed] = await tx.execute<{ due: number }>(sql`
        select renew_agent_job_words(agent_rules_since(), array(${sql.raw(list)})) as due`);
      await tx.execute(sql`reset role`);
      for (const table of ['agent_sessions', 'agent_jobs', 'principals']) {
        await tx.execute(sql.raw(`analyze ${table}`));
      }
      await asWorker(tx);
      const [waiting] = await tx.execute<{ n: number; states: number }>(sql`
        select count(*)::int as n, count(distinct (unsummarized, summarized_at, written_at))::int as states
          from agent_jobs where unsummarized > 0 and workspace_id = app_workspace_id()`);
      const look = await costOf(tx, 'select id, asks, due from message_summaries_waiting()');
      const pick = await costOf(tx, text(dueJobs()));
      const walk = await costOf(tx, WALK);
      const renew = await costOf(tx, list);
      return {
        before: before.length,
        renewed: renewed?.due,
        waiting: waiting?.n,
        states: waiting?.states,
        look: { pages: look.pages, rows: look.plan['Actual Rows'] },
        pick: { pages: pick.pages, rows: pick.plan['Actual Rows'] },
        walk: walk.pages,
        renew: { pages: renew.pages, rows: renew.plan['Actual Rows'] },
      };
    });
    // The five were renewed, and stand as the 20,000 do.
    expect([cost.before, cost.renewed, cost.waiting, cost.states]).toEqual([5, 5, 20_005, 1]);
    // Nothing is due, and no job waits for its words any more.
    expect([cost.look.rows, cost.pick.rows, cost.renew.rows]).toEqual([0, 0, 0]);
    // 8 pages for the pick and 10 for the list on a quiet Postgres, where the walk read 120,937 and the
    // list 3,547 to 23,743, by the plan of the moment. The look reads 12 of its own and some 300 to plan
    // its statement, which Postgres does at each call of such a function, a page of every index of the
    // tables it names: before, it read 24,252. Each bound is far below a page for each waiting job.
    expect(cost.look.pages).toBeLessThan(1000);
    expect(cost.pick.pages).toBeLessThan(200);
    expect(cost.renew.pages).toBeLessThan(200);
    // The walk in the same run, as it was asked before: over two pages for each waiting job.
    expect(cost.walk).toBeGreaterThan(40_000);
  }, 180_000);
});
