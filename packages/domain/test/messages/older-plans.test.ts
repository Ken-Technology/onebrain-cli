// DEV-34665: what finding the messages from before an access rule reads, at 150,000 messages and 20,000 jobs of one
// workspace: the next page of the job of the older messages (olderPage), the minute's look for workspaces that
// have any, and the board's. Counted in pages of 8 KB, of which the messages have 18,750; the planner is left alone.
import { existsSync, readFileSync } from 'node:fs';
import { type Tx, withWorkspaceWorker } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { olderPage } from '../../src/messages/older.ts';
import { type ApplyFixture, applyFixture } from '../access-rules/apply-fixture.ts';
import { PAGES_READ } from '../helpers.ts';

const MESSAGES = 150_000; // one every 10 seconds back from now
const JOBS = 20_000;

let fx: ApplyFixture;

beforeAll(async () => {
  fx = await applyFixture();
  await fx.sql`update workspaces set agent_messages = true`;
  await fx.sql`
    insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, harness, client_session)
    select id, ${fx.kenso}, 's' || n, ${fx.a}, ${fx.a}, id, 'claude-code', 'session-' || n
      from (select n, gen_random_uuid() as id from generate_series(1, ${JOBS}::int) n) made`;
  await fx.sql`
    insert into agent_jobs (id, workspace_id, person_id, messages, label_enc, title_enc, now_enc, summary_enc)
    select id, workspace_id, person_id, 8, decode(repeat('00', 60), 'hex'), decode(repeat('00', 90), 'hex'),
           decode(repeat('00', 120), 'hex'), decode(repeat('00', 700), 'hex')
      from agent_sessions where workspace_id = ${fx.kenso}`;
  // The text is as long as a short message's, and nobody opens it.
  await fx.sql`alter table agent_messages disable trigger user`;
  await fx.sql`
    insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id, to_person_id, text_enc,
                                created_at, audience_id)
    select ${fx.kenso}, 'note', 'delivered', f.id, ${fx.a}, t.id, ${fx.a}, decode(repeat('00', 300), 'hex'),
           now() - g * interval '10 seconds', ${fx.kenso}
      from generate_series(1, ${MESSAGES}::int) g
      join (select id, row_number() over () as n from agent_sessions) f on f.n = 1 + g % ${JOBS}::int
      join (select id, row_number() over () as n from agent_sessions) t on t.n = 1 + (g * 7 + 3) % ${JOBS}::int`;
  await fx.sql`analyze agent_messages, agent_jobs, access_rules, workspaces`;
}, 120_000);
afterAll(() => fx?.close());

/** A rule as it is once it was switched on and applied. */
const rule = async () => {
  await fx.sql`
    insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by, activated_at, applied_at)
    values (${fx.kenso}, '\\x00', 'active', array[${fx.a}::uuid], ${fx.a}, clock_timestamp(), clock_timestamp())`;
};

type Cost = { pages: number; rows: number };
/**
 * What a statement reads of our own tables and indexes, also inside the functions it calls, and how many rows it
 * answers. Not what EXPLAIN counts, which has Postgres's own tables too: a connection reads those again whenever
 * another database of the server is migrated (PAGES_READ), 1,909 pages for a look that reads under 100
 * (DEV-37924). It is asked twice: on a new connection the first time also reads what it needs to plan.
 */
async function cost(tx: Tx, query: SQL): Promise<Cost> {
  const explained = sql`explain (analyze, format json) ${query}`;
  const read = async () => {
    const [now] = await tx.execute<{ pages: number }>(sql`select ${PAGES_READ} as pages`);
    return now?.pages as number;
  };
  await tx.execute(explained);
  const before = await read();
  const [row] = await tx.execute<{ 'QUERY PLAN': unknown }>(explained);
  const pages = (await read()) - before;
  const raw = row?.['QUERY PLAN'];
  const [{ Plan: plan }] = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return { pages, rows: plan['Actual Rows'] };
}
const worker = <T>(run: (tx: Tx) => Promise<T>) => withWorkspaceWorker(fx.worker, fx.kenso, run);
type Times = Parameters<typeof olderPage>[1];
/** The next page of the job, as it asks for it. */
const page = (taken: string[] = []) =>
  worker(async (tx) => {
    const [times] = await tx.execute<Times>(sql`
      select since::text as since, newest, earlier::text as earlier, gone::text as gone
        from agent_rule_times(app_workspace_id())`);
    let read: Cost = { pages: 0, rows: 0 };
    const execute = async (query: SQL) => {
      read = await cost(tx, query);
      return [];
    };
    await olderPage({ execute } as unknown as Tx, times as Times, taken);
    return read;
  });
/** Every minute: which workspaces have any. It reads their jobs too, so it is asked for the workspaces here. */
const minute = () => worker((tx) => cost(tx, sql`select message_checks_older()`));
/** With every look at the message board while a rule is on. */
const board = () =>
  fx.ctx.db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.workspace_id', ${fx.kenso}, true)`);
    return cost(tx, sql`select agent_older_wait()`);
  });

/**
 * Vacuum, until no old row of these tables is left. Until then each look goes through them (DEV-35565: 832 and
 * 10,640 pages, where fewer than 100 are read). One vacuum leaves the rows that a snapshot of this database may
 * still read, for example that of an analyze which autovacuum began, so it is asked how many it left. A
 * transaction in another database keeps none of them: waiting for those too, as this did, was waiting for
 * whatever the other test files ran on the same server, and on a busy one that took longer than the 40 seconds
 * (DEV-37924).
 */
const vacuum = async (...tables: string[]) => {
  const left = async () => {
    await fx.sql.unsafe(`vacuum ${tables.join(', ')}`);
    const [row] = await fx.sql`
      select sum(n_dead_tup)::int as dead from pg_stat_user_tables where relname = any(${tables})`;
    return row?.dead;
  };
  await expect.poll(left, { timeout: 40_000, interval: 100 }).toBe(0);
};
/** The same, and then new statistics. */
const vacuumAnalyze = async (...tables: string[]) => {
  await vacuum(...tables);
  await fx.sql.unsafe(`analyze ${tables.join(', ')}`);
};

/** Also for the minute's look at the jobs of a workspace: the first row of their index, however many there are. */
const FEW = 100;

it('while all wait, a page of 2,000 reads those, also with the ones that are out', async () => {
  expect(await minute()).toMatchObject({ rows: 0 });
  await rule();
  const newest = await fx.sql`select id from agent_messages order by created_at desc limit 160`;
  for (const taken of [[], newest.map(({ id }) => id as string)]) {
    const { rows, pages } = await page(taken);
    expect(rows).toBe(2_000);
    expect(pages).toBeLessThan(6 * 2_000);
  }
  expect((await minute()).rows).toBe(1);
  expect((await board()).pages).toBeLessThan(FEW);
}, 60_000);

it('while none waits, no look goes through the messages, whatever the statistics say', async () => {
  await fx.sql`update agent_messages set access_checked_at = clock_timestamp()`;
  await fx.sql`update agent_jobs set access_checked_at = clock_timestamp()`;
  // Without the entries of the old rows, as autovacuum leaves it. The statistics still say that nobody judged one.
  for (const change of ['vacuum', 'analyze']) {
    if (change === 'vacuum') await vacuum('agent_messages', 'agent_jobs');
    else await fx.sql`analyze agent_messages, agent_jobs`;
    const looks = { minute: await minute(), board: await board(), page: await page() };
    expect([change, looks.minute.rows, looks.page.rows]).toEqual([change, 0, 0]);
    expect(looks.board.pages).toBeLessThan(FEW);
    expect(looks.page.pages).toBeLessThan(FEW);
    // It was 299 with 20,000 jobs: it went through them all.
    expect(looks.minute.pages).toBeLessThan(FEW);
  }
}, 60_000);

it('under a second rule a page reads the times of those that wait, and not their texts', async () => {
  await rule();
  const { rows, pages } = await page();
  expect(rows).toBe(2_000);
  expect(pages).toBeLessThan(MESSAGES / 5);
  expect((await board()).pages).toBeLessThan(FEW);
}, 60_000);

it('the few that nobody could tell about are found alone, and only once the rules changed', async () => {
  // Of the 160 newest: the first half from before a rule, the others sent under one, so with a person's key.
  await fx.sql`update agent_messages set access_checked_at = clock_timestamp()`;
  await fx.sql`
    update agent_messages m
       set access_unsure_at = case when n <= 80 then clock_timestamp() end,
           access_checked_at = case when n > 80 then m.access_checked_at end,
           access_keys = case when n > 80 then array[m.from_person_id] end
      from (select id, row_number() over (order by created_at desc) as n from agent_messages
             order by created_at desc limit 160) newest
     where newest.id = m.id`;
  await fx.sql`update agent_jobs set access_checked_at = clock_timestamp()`;
  await vacuumAnalyze('agent_messages');
  expect(await page()).toMatchObject({ rows: 0 });
  expect(await minute()).toMatchObject({ rows: 0 });
  expect((await board()).pages).toBeLessThan(FEW);
  // One of the two rules goes.
  await fx.sql`
    update access_rules set state = 'removed', removed_at = clock_timestamp()
     where id = (select id from access_rules order by activated_at limit 1)`;
  const left = await page();
  expect(left.rows).toBe(160);
  expect(left.pages).toBeLessThan(10 * 160);
  expect((await minute()).rows).toBe(1);
  expect((await board()).pages).toBeLessThan(FEW);
}, 60_000);

it('once the rules are gone the jobs are counted again a few at a time, and then the minute finds none', async () => {
  await fx.sql`
    update agent_messages set access_keys = null, access_unsure_at = null, access_checked_at = clock_timestamp()
     where access_keys is not null or access_unsure_at is not null`;
  await fx.sql`update access_rules set state = 'removed', removed_at = clock_timestamp()`;
  await vacuumAnalyze('agent_messages', 'agent_jobs');
  expect((await minute()).rows).toBe(1);
  // DEV-36092: a count of 20 reads the ids of 20 jobs. It read the id of every job that waits, for each 20
  // it counted: the function that names them is a definer, so a `limit` behind it only throws rows away.
  const ids = (limit = '') => `
    select id from agent_rule_times('${fx.kenso}') t
           cross join lateral agent_jobs_uncounted('${fx.kenso}', t.since, t.gone${limit}) id`;
  const reads = async (statement: string): Promise<number> =>
    (await fx.admin.transaction((tx) => cost(tx as unknown as Tx, sql.raw(statement)))).pages;
  const named = async (statement: string) =>
    (await fx.sql.unsafe(statement)).map(({ id }) => id as string).sort();
  const [all, some] = [await named(ids()), await named(ids(', 20'))];
  expect(all.length).toBeGreaterThan(10_000);
  expect(some).toHaveLength(20);
  expect(all).toEqual(expect.arrayContaining(some));
  // Asked for more than there are, it names the same jobs as the function that names them all.
  expect(await named(ids(', 1000000'))).toEqual(all);
  const [page, every] = [await reads(ids(', 20')), await reads(`${ids()} limit 20`)];
  // 12 pages, where the old way reads 5,739 here.
  expect(page).toBeLessThan(FEW);
  expect(every).toBeGreaterThan(5 * page);
  const recount = (some: number) => sql`select recount_agent_jobs(${some}) as n`;
  expect((await worker((tx) => cost(tx, recount(20)))).pages).toBeLessThan(10_000);
  const [left] = await worker((tx) => tx.execute<{ n: number }>(recount(100_000)));
  expect(left?.n).toBeGreaterThan(10_000);
  await vacuum('agent_jobs');
  const counted = await minute();
  // The same with all of them made since, with no rule on, before a send wrote the time of the removal on a new
  // job (count_agent_message, 421-agent-talks.sql): those have no time, and it asks when they began.
  await fx.sql`update agent_sessions set started_at = clock_timestamp()`;
  await fx.sql`update agent_jobs set access_checked_at = null`;
  await vacuumAnalyze('agent_jobs', 'agent_sessions');
  const made = await minute();
  expect([counted.rows, made.rows]).toEqual([0, 0]);
  // It goes through the jobs twice at most, and once through their sessions.
  const [size] = await fx.sql`
    select (2 * pg_relation_size('agent_jobs') + pg_relation_size('agent_sessions'))::int / 8192 as pages`;
  expect(Math.max(counted.pages, made.pages)).toBeLessThan((size?.pages as number) + 2 * FEW);
  // Counted, nothing is left to count: it was 5,830 pages each minute, for good.
  expect(counted.pages).toBeLessThan(FEW);

  // A deploy gives those without a time the time of the removal, once: the last statement of the file.
  const file = readFileSync(
    new URL('../../../db/sql/433-agent-older-messages.sql', import.meta.url),
    'utf8',
  );
  const [once] = /\nupdate agent_jobs j set access_checked_at = t\.gone[^;]+;/.exec(file) ?? [];
  expect((await fx.sql.unsafe(once as string)).count).toBe(JOBS);
  expect((await fx.sql.unsafe(once as string)).count).toBe(0);
  await vacuumAnalyze('agent_jobs');
  const [gone] = await fx.sql`select max(removed_at) as at from access_rules`;
  expect(await fx.sql`select distinct access_checked_at as at from agent_jobs`).toEqual([gone]);
  // That is how a send makes a job since: no job is without a time, which one row of the index says. It was
  // 9,287 pages each minute.
  const since = await minute();
  expect(since.rows).toBe(0);
  expect(since.pages).toBeLessThan(FEW);
  // A few from before the removal that nobody counted: found, counted once, and then the minute finds none again.
  await fx.sql`
    update agent_sessions set started_at = now() - interval '1 day' where id in (select id from agent_jobs limit 300)`;
  await fx.sql`
    update agent_jobs set access_checked_at = null
     where id in (select id from agent_sessions where started_at < now() - interval '1 hour')`;
  // Not those: the deploy leaves them to the count.
  expect((await fx.sql.unsafe(once as string)).count).toBe(0);
  await vacuumAnalyze('agent_jobs', 'agent_sessions');
  expect((await minute()).rows).toBe(1);
  const [again] = await worker((tx) => tx.execute<{ n: number }>(recount(100_000)));
  expect(again?.n).toBe(300);
  await vacuum('agent_jobs');
  const none = await minute();
  expect(none.rows).toBe(0);
  expect(none.pages).toBeLessThan(FEW);
}, 120_000);

it('a deploy that gives 20,000 jobs that time makes none of them due for a summary', async () => {
  // Each has messages that everybody reads and no summary, and none is due: the model gave up on them.
  await fx.sql`update agent_sessions set started_at = clock_timestamp()`;
  await fx.sql`update agent_jobs set access_checked_at = null, open_messages = messages`;
  await fx.sql`update agent_jobs set unsummarized = 0, summarized_at = now(), tries = 0`;
  const file = readFileSync(
    new URL('../../../db/sql/433-agent-older-messages.sql', import.meta.url),
    'utf8',
  );
  const [once] = /\nupdate agent_jobs j set access_checked_at = t\.gone[^;]+;/.exec(file) ?? [];
  expect((await fx.sql.unsafe(once as string)).count).toBe(JOBS);
  const [due] = await fx.sql`
    select count(*)::int as n from agent_jobs j join agent_sessions s on s.id = j.id where agent_job_due(j, s)`;
  // Each would be a call to the model.
  expect(due?.n).toBe(0);
}, 60_000);

// What an operator has to do before a deploy, and where it is written (deploy/README.md, section 7).
it('a deploy stops for the four indexes on a table of this size, and the file names what to run before it', async () => {
  const folder = new URL('../../../db/', import.meta.url);
  const file = readFileSync(new URL('sql/433-agent-older-messages.sql', folder), 'utf8');
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
  const ddl = [
    ...file.matchAll(/select onebrain_deploy\.index\(\$ddl\$\n([\s\S]*?)\n\$ddl\$\);/g),
  ].map(([, statement]) => statement as string);
  const names = ddl.map((statement) => /if not exists (\w+)/.exec(statement)?.[1] as string);
  expect(names).toEqual([
    'agent_messages_unjudged_idx',
    'agent_messages_judged_idx',
    'agent_messages_unsure_idx',
    'agent_messages_held_idx',
    'agent_jobs_checked_idx',
  ]);
  // As on a database that never had this file: the fixture built them while the tables were empty.
  await fx.sql`analyze agent_messages, agent_jobs`;
  for (const name of names) await fx.sql.unsafe(`drop index ${name}`);
  const asked: string[] = [];
  for (const statement of ddl.slice(0, 4)) {
    const error = await fx.sql`select onebrain_deploy.index(${statement})`.then(
      () => null,
      (refused: Error) => refused,
    );
    expect(error?.message).toContain('must be built by hand before this deploy');
    asked.push(flat(error?.message.split('outside a transaction: ')[1] as string));
  }
  // The header of the file: each line of a statement begins with `--   `.
  const byHand = file
    .slice(0, file.indexOf('grant update'))
    .split('\n')
    .flatMap((line) => (line.startsWith('--   ') ? [line.slice(5)] : []))
    .join('\n')
    .split(';')
    .map(flat)
    .filter(Boolean);
  expect(byHand).toHaveLength(7);
  const [column, ...rest] = byHand as [string, ...string[]];
  expect(column).toBe(
    'alter table agent_messages add column if not exists access_unsure_at timestamptz',
  );
  expect(rest.slice(0, 4).map((statement) => `${statement};`)).toEqual(asked);
  // The jobs are far below 100,000 here, so a deploy builds theirs itself. The header has it for where they are not.
  expect(rest[4]).toBe(
    flat((ddl[4] as string).replace('create index', 'create index concurrently')),
  );
  for (const statement of [column, ...rest.slice(0, 5)]) await fx.sql.unsafe(statement);
  const valid = await fx.sql.unsafe(rest[5] as string);
  expect(valid.map(({ relname }) => relname).sort()).toEqual([...names].sort());
  expect(valid.every(({ indisvalid }) => indisvalid)).toBe(true);
  // Then the deploy passes each of them, and its migration the column that is there.
  for (const statement of ddl) await fx.sql`select onebrain_deploy.index(${statement})`;
  await fx.sql.unsafe(
    readFileSync(new URL('drizzle/0058_agent_message_unsure.sql', folder), 'utf8'),
  );
  // The deploy's notes name every index, and this file for the statements. The public copy has none.
  const runbook = new URL('../../deploy/README.md', folder);
  if (existsSync(runbook)) {
    const notes = readFileSync(runbook, 'utf8');
    for (const name of names) expect(notes).toContain(`\`${name}\``);
    expect(notes).toContain('433-agent-older-messages.sql');
  }
}, 120_000);
