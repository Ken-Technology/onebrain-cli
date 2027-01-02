// DEV-34938: the time the words about a job were written at (agent_jobs.written_at), for the rows from
// before that column. Until it was there a team agent was told the words of a job of its own key by
// `summarized_at`: all of them with no rule, and under a rule those with a time since it. The deploy
// gives each row with words that time as its written-at one (JOB_WRITTEN_AT in src/migrate.ts), so a
// team agent is told after the deploy what it was told before it, and the statements that move
// `summarized_at` keep the same time for a row the deploy has not reached (agent_job_words_at).
// DEV-35522: a row the deploy has not reached is told by that same time (agent_job_told takes the row),
// so a fill that stops half way changes nothing for anybody. And with no rule on every word is told.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Db,
  runMigrations,
  withPrincipal,
  withWorkspaceWorker,
} from '../src/index.ts';
import * as migrate from '../src/migrate.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

let database: TestDatabase;
let admin: Db;
let worker: Db;
let app: Db;
let alice: Caller;
let bot: string; // a team agent of Alice

const LOCKS = { timeoutMs: 200, attempts: 2, retryWaitMs: 20, maxRetryWaitMs: 20 };
/** When the rule of these tests began to hold: two hours ago. */
const RULE = sql`now() - interval '2 hours'`;

type Row = {
  id: string;
  written: string | null;
  summarized: string | null;
  /** What agent_job_told says under the rule, and with none. */
  told: boolean;
  free: boolean;
  /** What said so before the column: the time the job is due by, and with no rule everything. */
  was: boolean;
};

/**
 * A job a team agent started, as a database from before the column has it: no written-at time.
 * `words`: something is written about it. `summarized`: an SQL time, null for never.
 */
const job = async (
  summarized: string | null,
  words = true,
  written: string | null = null,
  id: string = randomUUID(),
) => {
  await admin.$client`
    insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id,
                                harness, client_session)
    values (${id}, ${alice.workspaceId}, ${`s${id.slice(0, 8)}`}, ${bot}, ${alice.principalId}, ${id},
            ${id}, 'claude-code', ${id})`;
  await admin.$client.unsafe(
    `insert into agent_jobs (id, workspace_id, person_id, label_enc, title_enc, summarized_at, written_at)
     values ($1, $2, $3, $4, $4, ${summarized ?? 'null'}, ${written ?? 'null'})`,
    [id, alice.workspaceId, alice.principalId, words ? Buffer.from([0]) : null],
  );
  return id;
};
const rows = async (ids: string[]): Promise<Row[]> => {
  const found = await admin.execute<Row>(sql`
    select j.id, j.written_at::text as written, j.summarized_at::text as summarized,
           agent_job_told(j, r.since) as told, agent_job_told(j, null) as free,
           coalesce(j.summarized_at >= r.since, false) as was
      from agent_jobs j
           cross join (select max(activated_at) as since from access_rules where state = 'active') r
     where j.id = any (${`{${ids.join(',')}}`}::uuid[])`);
  return ids.map((id) => found.find((row) => row.id === id) as Row);
};
/** A database the fill has not reached: the next deploy walks the jobs again. */
const unfilled = () => admin.$client.unsafe('drop table if exists onebrain_deploy.fills');
const inWorker = <T>(run: Parameters<typeof withWorkspaceWorker<T>>[2]) =>
  withWorkspaceWorker(worker, alice.workspaceId, run);

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  worker = database.connect('worker');
  app = database.connect('app');
  alice = await seed(admin, 'a');
  const [row] = await admin.$client`
    insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
    values ('agent', 'support bot', ${alice.workspaceId}, 'workspace', ${alice.principalId})
    returning id`;
  bot = row?.id;
}, 120_000);
beforeEach(async () => {
  await admin.$client`delete from agent_jobs`;
  await admin.$client`delete from agent_sessions`;
  await admin.$client`delete from access_rules`;
  await admin.execute(sql`
    insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by, activated_at)
    values (${alice.workspaceId}, '\\x00', 'active', '{}', ${alice.principalId}, ${RULE})`);
  await unfilled();
});
afterAll(() => database?.drop());

describe('the deploy that adds agent_jobs.written_at', () => {
  it('tells a team agent after it what it was told before it, under a rule and with none', async () => {
    const since = await job("now() - interval '1 hour'");
    const before = await job("now() - interval '3 hours'");
    // Made due again under the rule, a moment before its old time (agent_job_again, as it was).
    const again = await job(
      "(select max(activated_at) - interval '1 microsecond' from access_rules)",
    );
    // Closed when its session turned private: a thousand years ago.
    const closed = await job("now() - interval '1000 years'");
    // Nothing written about them: no words, no time.
    const bare = await job("now() - interval '1 hour'", false);
    const never = await job(null, false);
    // Written since the column is there, and closed under a rule: the deploy leaves it alone.
    const shut = await job("now() - interval '1 hour'", true, "now() - interval '1000 years'");
    const all = [since, before, again, closed, bare, never, shut];
    const old = await rows(all);

    await runMigrations(database.url);
    const now = await rows(all);
    // Under the rule: by the time the job was due by, as before. With none: every word.
    expect(now.slice(0, 4).map(({ told, free }) => ({ told, free }))).toEqual(
      old.slice(0, 4).map(({ was }) => ({ told: was, free: true })),
    );
    expect(old.slice(0, 4).map(({ was }) => was)).toEqual([true, false, false, false]);
    expect(now[0]?.written).toBe(old[0]?.summarized);
    expect(now[1]?.written).toBe(old[1]?.summarized);
    // No row gets a time without words, and what a write of the words closed stays closed while a
    // rule is on. With none it is told (DEV-35522).
    expect(now.slice(4).map(({ written }) => written)).toEqual([null, null, old[6]?.written]);
    expect(now[6]).toMatchObject({ told: false, free: true });
    // Nothing else of a row moved.
    expect(now.map(({ summarized }) => summarized)).toEqual(
      old.map(({ summarized }) => summarized),
    );

    // Once for a database: a second deploy does not walk the jobs, and with the mark gone it walks
    // them and writes no row that has its time.
    const late = await job("now() - interval '1 hour'");
    const versions = () =>
      admin.execute<{ id: string; xmin: string }>(
        sql`select id, xmin::text as xmin from agent_jobs order by id`,
      );
    const [filled] = [await versions()];
    await runMigrations(database.url);
    expect((await rows([late]))[0]?.written).toBeNull();
    expect([...(await versions())]).toEqual([...filled]);
    await unfilled();
    await runMigrations(database.url);
    expect((await rows([late]))[0]?.written).toBe((await rows([late]))[0]?.summarized);
    const kept = (list: { id: string; xmin: string }[]) => list.filter(({ id }) => id !== late);
    expect(kept([...(await versions())])).toEqual(kept([...filled]));
  }, 180_000);

  it('walks the jobs a page at a time, and a page that cannot have a row gives up and is run again', async () => {
    const ids = (
      await Promise.all(Array.from({ length: 5 }, () => job("now() - interval '1 hour'")))
    ).sort();
    const client = database.connect('admin').$client;
    const fill = { ...migrate.JOB_WRITTEN_AT, rows: 2 };
    const written = async () => (await rows(ids)).map(({ written: at }) => at !== null);
    const marked = async () =>
      (await admin.$client`select 1 from onebrain_deploy.fills where name = ${fill.name}`).length;

    // A request holds the last job, as a send does while it counts.
    const request = await client.reserve();
    await request`begin`;
    await request`select 1 from agent_jobs where id = ${ids[4] as string} for no key update`;
    try {
      // It waits for that row as long as any step of a deploy waits for a lock, and then gives up:
      // the pages before it are done, and nothing says the fill is.
      await expect(migrate.fillOnce(client, LOCKS, fill)).rejects.toMatchObject({ code: '55P03' });
      expect(await written()).toEqual([true, true, true, true, false]);
      expect(await marked()).toBe(0);
    } finally {
      await request`rollback`;
      request.release();
    }
    await migrate.fillOnce(client, LOCKS, fill);
    expect(await written()).toEqual([true, true, true, true, true]);
    expect(await marked()).toBe(1);
  }, 60_000);

  // DEV-35522: the fill gives up when a request holds a row longer than a deploy waits for a lock, and
  // only the next deploy runs it again. agent_job_told(null, rule) said no, so until then a team agent
  // under a rule lost the name of every job the fill had not reached.
  it('tells and finds the same of a job the fill has not reached, when it stops half way', async () => {
    // Told under the rule, from before it, and closed: two of each, in the order the fill walks them.
    const times = [
      "now() - interval '1 hour'",
      "now() - interval '3 hours'",
      "now() - interval '1000 years'",
    ];
    const ids: string[] = [];
    for (const [i, at] of [...times, ...times].entries()) {
      ids.push(await job(at, true, null, `0000000${i}-0000-4000-8000-000000000000`));
    }
    // Each is found by a word, and something in it is for everybody.
    await admin.$client`update agent_jobs set open_messages = 1`;
    await admin.$client`
      insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids, stems)
      select id, workspace_id, 'job', id, last_at, person_id, array[person_id], 'heron' from agent_jobs`;
    const asBot: Caller = {
      ...alice,
      principalId: bot,
      actsAs: bot,
      kind: 'agent',
      email: null,
      role: null,
    };
    /** Which of them the team agent finds by that word. */
    const found = () =>
      withPrincipal(app, asBot, async (tx) => {
        const hits = await tx.execute<{ id: string }>(sql`
          select found_id as id from agent_words_matching('job', 'heron'::tsquery, null, 200)`);
        return ids.map((id) => hits.some((hit) => hit.id === id));
      });
    const told = async () =>
      (await rows(ids)).map(({ told: under, free }) => ({ told: under, free }));
    const written = async () => (await rows(ids)).map(({ written: at }) => at !== null);
    // What said so before there was a time of the words: the time the job was due by.
    const was = (await rows(ids)).map(({ was: under }) => ({ told: under, free: true }));
    const each = [true, false, false];
    expect(was.map(({ told: under }) => under)).toEqual([...each, ...each]);

    // A request holds the fourth job, and the fill gives up there: three have their time, three not.
    const client = database.connect('admin').$client;
    const fill = { ...migrate.JOB_WRITTEN_AT, rows: 3 };
    const request = await client.reserve();
    await request`begin`;
    await request`select 1 from agent_jobs where id = ${ids[3] as string} for no key update`;
    try {
      await expect(migrate.fillOnce(client, LOCKS, fill)).rejects.toMatchObject({ code: '55P03' });
    } finally {
      await request`rollback`;
      request.release();
    }
    expect(await written()).toEqual([true, true, true, false, false, false]);
    // The same for the three it reached and the three it did not: told, and found.
    expect(await told()).toEqual(was);
    expect(await found()).toEqual([...each, ...each]);
    // With no rule on every one, as ever. Then a rule of the same time again.
    await admin.$client`update access_rules set state = 'removed', removed_at = now()`;
    expect(await found()).toEqual(ids.map(() => true));
    await admin.execute(sql`
      insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by, activated_at)
      values (${alice.workspaceId}, '\\x00', 'active', '{}', ${alice.principalId}, ${RULE})`);

    // The next deploy runs it to its end, and nothing is different for anybody.
    await migrate.fillOnce(client, LOCKS, fill);
    expect(await written()).toEqual(ids.map(() => true));
    expect(await told()).toEqual(was);
    expect(await found()).toEqual([...each, ...each]);
  }, 60_000);

  it('gives a row the time that a statement gave one it moved before the deploy reached it', async () => {
    // Told under the rule, from before it, and closed.
    const times = [
      "now() - interval '1 hour'",
      "now() - interval '3 hours'",
      "now() - interval '1000 years'",
    ];
    const three = () => Promise.all(times.map((at) => job(at)));
    const [judged, renewed] = [await three(), await three()];
    const bare = await job("now() - interval '1 hour'", false);
    const first = await rows([...judged, ...renewed]);
    // A message of each of the first three is judged (open_agent_jobs), and then the worker looks for
    // words from before the rule (renew_agent_job_words), which finds the other three without a time.
    const list = (ids: string[]) => sql`${`{${ids.join(',')}}`}::uuid[]`;
    await inWorker(async (tx) => {
      await tx.execute(sql`
        select open_agent_jobs(agent_rules_since(), ${list([...judged, bare])}, '{}'::uuid[])`);
      await tx.execute(sql`select renew_agent_job_words(agent_rules_since(), 100)`);
    });
    // The deploy comes after them, and fills three more.
    const filled = await three();
    await runMigrations(database.url);

    const [bared] = await rows([bare]);
    expect(bared?.written).toBeNull();
    const told = (list: Row[]) => list.map(({ told: under, free }) => ({ told: under, free }));
    const now = [await rows(judged), await rows(renewed), await rows(filled)];
    for (const [i, some] of now.entries()) {
      expect(told(some), String(i)).toEqual([
        { told: true, free: true },
        { told: false, free: true },
        { told: false, free: true },
      ]);
      // What was closed has the oldest time that is told with no rule, and no rule is older than.
      expect(some[2]?.written?.slice(0, 10), String(i)).toBe('1999-01-01');
    }
    // The time each was due by before anything moved it.
    for (const [i, row] of now.slice(0, 2).flat().entries()) {
      if (i % 3 < 2) expect(row.written, String(i)).toBe(first[i]?.summarized);
    }
    // Due once, each that is not told: the one that is told was given its time and nothing else.
    const due = await admin.execute<{ id: string; n: number }>(sql`
      select id, unsummarized as n from agent_jobs where id = any (${list([...judged, ...renewed])})`);
    const dueOf = (ids: string[]) => ids.map((id) => due.find((row) => row.id === id)?.n);
    expect([dueOf(judged), dueOf(renewed)]).toEqual([
      [0, 1, 1],
      [0, 1, 1],
    ]);
  }, 120_000);
});

// With no rule a team agent is told what it was told before there was this time, also of a job whose
// top session turned private: its words are closed only while a rule is on.
describe('the words of a job whose session turns private', () => {
  const hide = (id: string) => admin.execute(sql`select hide_agent_names(${id}::uuid)`);

  // `free`: what it is told once no rule is on. DEV-35522: every word, also one that was closed under
  // a rule: with none nothing is closed, as for a job whose session turned private with no rule on.
  it('are closed to a team agent under a rule, and stay told with none', async () => {
    const [under, legacy] = [
      await job("now() - interval '1 hour'", true, "now() - interval '1 hour'"),
      await job("now() - interval '1 hour'"),
    ];
    await hide(under);
    await hide(legacy);
    expect((await rows([under, legacy])).map(({ told, free }) => ({ told, free }))).toEqual([
      { told: false, free: true },
      { told: false, free: true },
    ]);

    await admin.$client`delete from access_rules`;
    const [free, old] = [
      await job("now() - interval '1 hour'", true, "now() - interval '1 hour'"),
      await job("now() - interval '1 hour'"),
    ];
    const [before, legacy0] = await rows([free, old]);
    await hide(free);
    await hide(old);
    const [kept, filled] = await rows([free, old]);
    expect(kept).toMatchObject({ written: before?.written, free: true });
    expect(filled).toMatchObject({ written: legacy0?.summarized, free: true });
    // Nothing is due for the agent with no rule: the job is asked about as it ever was.
    const [row] = await admin.$client`select unsummarized from agent_jobs where id = ${free}`;
    expect(row?.unsummarized).toBe(0);
  });
});
