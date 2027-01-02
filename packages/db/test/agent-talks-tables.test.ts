// DEV-33731: the tables under the message board, at the database level (sql/421-agent-talks.sql): who
// reads and writes each one, whatever the query, who the two definers answer, and that the words of a
// message go with its text. What a send puts in them is in packages/domain/test/messages/talks.test.ts.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Db,
  runMigrations,
  type Tx,
  withLoop,
  withPrincipal,
  withWorkspaceWorker,
} from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const DENIED = '42501';
const FORBIDDEN = 'OB403';
const TABLES = [
  'agent_talks',
  'agent_talk_jobs',
  'agent_jobs',
  'agent_message_words',
  'agent_talk_marks',
  'agent_board_visits',
] as const;
type Session = { id: string; personId: string };
type Placed = { talk_id: string | null; job_id: string | null; audience_id: string };

let database: TestDatabase;
let admin: Db;
let app: Db;
let worker: Db;
let alice: Caller; // the admin of workspace a, a person
let bob: Caller; // an editor of a
let a1: Caller; // Alice's agent
let b1: Caller; // Bob's agent
let carol: Caller; // the admin of another workspace
let sa1: Session; // two sessions of a1
let sa2: Session;
let sb1: Session; // two of b1
let sb2: Session;
let sc1: Session; // Carol's

const outcome = async (run: Promise<unknown>) => {
  try {
    await run;
    return 'ok';
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause ?? (error as { code?: string });
    return cause.code;
  }
};
const as = <T>(caller: Caller, run: (tx: Tx) => Promise<T>) => withPrincipal(app, caller, run);
const inWorker = <T>(run: (tx: Tx) => Promise<T>) =>
  withWorkspaceWorker(worker, alice.workspaceId, run);
/** What one statement of the caller comes to. */
const run = (caller: Caller, statement: string) =>
  outcome(as(caller, (tx) => tx.execute(sql.raw(statement))));

const agent = async (of: Caller, name: string, owner: Caller): Promise<Caller> => {
  const [row] = await admin.$client`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', ${name}, ${of.workspaceId}, 'user', ${owner.principalId}) returning id`;
  return {
    ...of,
    kind: 'agent',
    principalId: row?.id,
    displayName: name,
    ownerPrincipalId: owner.principalId,
    actsAs: owner.principalId,
  };
};
const session = async (caller: Caller, personId: string): Promise<Session> => {
  const id = randomUUID();
  await admin.$client`
    insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id,
                                harness, client_session)
    values (${id}, ${caller.workspaceId}, ${`s${id.slice(0, 8)}`}, ${caller.principalId},
            ${personId}, ${id}, ${id}, 'claude-code', ${id})`;
  return { id, personId };
};

const place = async (
  tx: Pick<Tx, 'execute'>,
  from: Session,
  to: Session,
  kind = 'note',
  hash: string | null = null,
) => {
  const [placed] = await tx.execute<Placed>(sql`
    select talk_id, job_id, audience_id
      from place_agent_message(${from.id}::uuid, ${to.id}::uuid, ${kind}, null, ${hash})`);
  return placed as Placed;
};
const insert = async (
  tx: Pick<Tx, 'execute'>,
  from: Session,
  to: Session,
  placed: Placed | null,
) => {
  const id = randomUUID();
  await tx.execute(sql`
    insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                to_person_id, text_enc, talk_id, job_id, audience_id)
    values (${id}::uuid, ${alice.workspaceId}::uuid, 'note', 'ready', ${from.id}::uuid,
            ${from.personId}::uuid, ${to.id}::uuid, ${to.personId}::uuid, '\\x00',
            ${placed?.talk_id ?? null}::uuid, ${placed?.job_id ?? null}::uuid,
            ${placed?.audience_id ?? null}::uuid)`);
  return id;
};
const count = (tx: Pick<Tx, 'execute'>, id: string) =>
  tx.execute(sql`select count_agent_message(${id}::uuid, 'the words of it', '{}'::text[])`);
/** A message as a send makes it, by an agent of Alice. */
const send = (from: Session, to: Session, hash?: string) =>
  as(a1, async (tx) => {
    const placed = await place(tx, from, to, 'note', hash);
    const id = await insert(tx, from, to, placed);
    await count(tx, id);
    return { id, ...placed };
  });
const words = async (id: string) =>
  (await admin.$client`select 1 from agent_message_words where id = ${id}`).length;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  worker = database.connect('worker');
  alice = await seed(admin, 'a');
  carol = await seed(admin, 'b');
  const [user] = await admin.$client`
    insert into principals (kind, display_name, email)
    values ('user', 'bob', 'bob@test') returning id`;
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${alice.workspaceId}, ${user?.id}, 'editor')`;
  bob = { ...alice, principalId: user?.id, actsAs: user?.id, role: 'editor', displayName: 'bob' };
  a1 = await agent(alice, 'a1', alice);
  b1 = await agent(alice, 'b1', bob);
  sa1 = await session(a1, alice.principalId);
  sa2 = await session(a1, alice.principalId);
  sb1 = await session(b1, bob.principalId);
  sb2 = await session(b1, bob.principalId);
  sc1 = await session(carol, carol.principalId);
}, 120_000);
afterAll(async () => {
  await database?.drop();
});

describe('the talks, the jobs and the words', () => {
  it('are written by no caller, and the words are read by none', async () => {
    const { id, talk_id: talk } = await send(sa1, sa2);
    const ws = alice.workspaceId;
    for (const who of [a1, alice, bob]) {
      const name = who.displayName;
      for (const statement of [
        `insert into agent_talks (workspace_id, audience_id, crosses, job_ids, person_ids)
           values ('${ws}', '${ws}', true, '{}', '{}')`,
        `update agent_talks set messages = 9 where id = '${talk}'`,
        `delete from agent_talks where id = '${talk}'`,
        `insert into agent_talk_jobs (workspace_id, job_id, talk_id)
           values ('${ws}', '${sb2.id}', '${talk}')`,
        `update agent_talk_jobs set job_id = '${sb2.id}' where talk_id = '${talk}'`,
        `delete from agent_talk_jobs where talk_id = '${talk}'`,
        `insert into agent_jobs (id, workspace_id, person_id)
           values ('${sb2.id}', '${ws}', '${bob.principalId}')`,
        `update agent_jobs set messages = 9 where id = '${sa1.id}'`,
        `delete from agent_jobs where id = '${sa1.id}'`,
        `select 1 from agent_message_words`,
        `select count(*) from agent_message_words where id = '${id}'`,
        `insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids, stems)
           values (gen_random_uuid(), '${ws}', 'note', gen_random_uuid(), now(), '${ws}', '{}', '')`,
        `update agent_message_words set stems = '' where id = '${id}'`,
        `delete from agent_message_words where id = '${id}'`,
      ]) {
        expect(await run(who, statement), `${name}: ${statement}`).toBe(DENIED);
      }
      expect(await run(who, 'select 1 from agent_talks'), name).toBe('ok');
      expect(await run(who, 'select 1 from agent_jobs'), name).toBe('ok');
    }
  });

  it('show nothing to another workspace, and everything of its own to its worker', async () => {
    const seen = (tx: Pick<Tx, 'execute'>, table: string) =>
      tx.execute(sql.raw(`select 1 from ${table}`)).then((rows) => rows.length);
    for (const table of ['agent_talks', 'agent_talk_jobs', 'agent_jobs']) {
      expect(await as(alice, (tx) => seen(tx, table)), table).toBeGreaterThan(0);
      expect(await as(carol, (tx) => seen(tx, table)), table).toBe(0);
    }
    for (const table of ['agent_talks', 'agent_talk_jobs', 'agent_jobs', 'agent_message_words']) {
      expect(await inWorker((tx) => seen(tx, table)), table).toBeGreaterThan(0);
      const others = withWorkspaceWorker(worker, carol.workspaceId, (tx) => seen(tx, table));
      expect(await others, table).toBe(0);
    }
  });

  it('take each privilege only where the board needs it, and none for the loop', async () => {
    const rows = await admin.$client`
      select r.rolname || ' ' || t.name as who,
             (select coalesce(string_agg(x.p, ',' order by x.at), 'none')
                from unnest(array['select', 'insert', 'update', 'delete', 'truncate'])
                     with ordinality x(p, at)
               where has_table_privilege(r.oid, t.name, x.p)
                  or x.p <> 'delete' and x.p <> 'truncate'
                     and has_any_column_privilege(r.oid, t.name, x.p)) as may
        from pg_roles r cross join unnest(${[...TABLES]}::text[]) t(name)
       where r.rolname in ('onebrain_app', 'onebrain_loop', 'onebrain_worker')`;
    const all = 'select,insert,update,delete';
    expect(Object.fromEntries(rows.map((row) => [row.who, row.may]))).toEqual({
      'onebrain_app agent_talks': 'select',
      'onebrain_app agent_talk_jobs': 'select',
      'onebrain_app agent_jobs': 'select',
      'onebrain_app agent_message_words': 'none',
      'onebrain_app agent_talk_marks': all,
      'onebrain_app agent_board_visits': all,
      ...Object.fromEntries(TABLES.map((table) => [`onebrain_worker ${table}`, all])),
      ...Object.fromEntries(TABLES.map((table) => [`onebrain_loop ${table}`, 'none'])),
    });
    await as(alice, (tx) => tx.execute(sql`select ensure_loop_agent()`));
    await admin.$client`
      insert into workspace_keys (workspace_id, wrapped_key, key_ref)
      values (${alice.workspaceId}, '\\x00', 'test')`;
    const loop = database.connect('loop');
    for (const table of TABLES) {
      const read = withLoop(loop, alice.workspaceId, (tx) =>
        tx.execute(sql.raw(`select 1 from ${table}`)),
      );
      expect(await outcome(read), table).toBe(DENIED);
    }
  });
});

describe('which talks a job is in', () => {
  const links = async (talk: string | null) => {
    const found = await admin.$client`
      select job_id from agent_talk_jobs where talk_id = ${talk} and job_id is not null order by job_id`;
    return found.map((row) => row.job_id);
  };

  it('is written with the jobs of a talk, whoever writes them, and goes with the talk', async () => {
    const { talk_id: talk } = await send(sa1, sa2);
    expect(await links(talk)).toEqual([sa1.id, sa2.id].sort());
    await inWorker((tx) =>
      tx.execute(sql`
        update agent_talks set job_ids = job_ids || ${sb1.id}::uuid where id = ${talk}::uuid`),
    );
    expect(await links(talk)).toEqual([sa1.id, sa2.id, sb1.id].sort());
    await admin.$client`delete from agent_talks where id = ${talk}`;
    expect(await links(talk)).toEqual([]);
  });

  it('says for each job how its talk stands, and what its person knows of it', async () => {
    const order = [sa1.id, sa2.id, sb1.id, sb2.id];
    const rows = async (talk: string | null) => {
      const found = await admin.$client`
        select l.job_id as job, l.person_id as person, l.shelf, l.needs_person_id as needs, l.shut,
               l.last_at = t.last_at as last, l.access_checked_at is not distinct from t.access_checked_at as checked,
               (select m.id from agent_messages m where m.talk_id = l.talk_id and m.created_at = l.seen_at) as seen,
               l.seen_own as own, l.seen_state as state, l.seen_shelf as on
          from agent_talk_jobs l join agent_talks t on t.id = l.talk_id where l.talk_id = ${talk}`;
      return [...found].sort((x, y) => order.indexOf(x.job) - order.indexOf(y.job));
    };
    const { id: first, talk_id: talk } = await send(sa1, sb1, 'the same words');
    const row = { shelf: 'between', needs: null, shut: false, last: true, checked: true };
    const hers = { ...row, job: sa1.id, person: alice.principalId };
    const his = { ...row, job: sb1.id, person: bob.principalId };
    const open = { state: 'open', on: 'between' };
    expect(await rows(talk)).toEqual([
      { ...hers, ...open, seen: first, own: true },
      { ...his, ...open, seen: first, own: true },
    ]);
    // The same words to another job of hers: he may read them too, while no rule is on.
    const { id: copy, talk_id: same } = await send(sa1, sa2, 'the same words');
    expect(same).toBe(talk);
    expect(await rows(talk)).toEqual([
      { ...hers, ...open, seen: copy, own: true },
      { ...hers, job: sa2.id, ...open, seen: copy, own: true },
      { ...his, ...open, seen: copy, own: false },
    ]);
    // With one that nobody asked about these messages he knows the talk by what he got himself.
    const [rule] = await admin.$client`
      insert into access_rules (workspace_id, sentence_enc, state, created_by, activated_at)
      values (${alice.workspaceId}, '\\x00', 'active', ${alice.principalId}, now()) returning id`;
    expect((await rows(talk)).map(({ seen }) => seen)).toEqual([copy, copy, first]);
    // What the worker finds out later is in every row too.
    const set = (values: SQL) =>
      inWorker((tx) => tx.execute(sql`update agent_talks set ${values} where id = ${talk}::uuid`));
    const every = async () =>
      (await rows(talk)).map(({ shelf, needs, shut, last, checked }) => ({
        shelf,
        needs,
        shut,
        last,
        checked,
      }));
    await set(
      sql`state = 'needs', needs_why = 'approval', needs_person_id = ${bob.principalId}::uuid`,
    );
    expect(await every()).toEqual(Array(3).fill({ ...row, needs: bob.principalId }));
    // It is asked of him, so it reaches him. Then it waits, for a reason that he does not know.
    expect((await rows(talk)).map(({ state }) => state)).toEqual(['needs', 'needs', 'needs']);
    await set(sql`state = 'waiting', needs_why = null, needs_person_id = null`);
    expect(await every()).toEqual(Array(3).fill({ ...row, shelf: 'waiting' }));
    expect((await rows(talk)).map(({ state, on }) => [state, on])).toEqual([
      ['waiting', 'waiting'],
      ['waiting', 'waiting'],
      ['open', 'between'],
    ]);
    await set(
      sql`state = 'open', access_keys = array[${randomUUID()}::uuid], access_checked_at = now()`,
    );
    expect(await every()).toEqual(Array(3).fill({ ...row, shut: true }));
    // Of a talk that he may read nothing in he knows no time.
    await admin.$client`delete from agent_messages where id = ${first}`;
    await set(sql`job_ids = job_ids || ${sb2.id}::uuid`);
    expect((await rows(talk)).map(({ seen }) => seen)).toEqual([copy, copy, null, null]);
    await admin.$client`
      update access_rules set state = 'removed', removed_at = now() where id = ${rule?.id}`;
  });

  it('has a row for somebody who wrote in it themselves, until an agent of theirs comes into it', async () => {
    const { talk_id: talk } = await send(sa1, sa2);
    const people = async () => [
      ...(await admin.$client`
        select job_id as job, person_id as person from agent_talk_jobs
         where talk_id = ${talk} and person_id <> ${alice.principalId} order by job_id nulls first`),
    ];
    const come = (values: SQL) =>
      inWorker((tx) => tx.execute(sql`update agent_talks set ${values} where id = ${talk}::uuid`));
    await come(sql`person_ids = person_ids || ${bob.principalId}::uuid`);
    expect(await people()).toEqual([{ job: null, person: bob.principalId }]);
    await come(sql`job_ids = job_ids || ${sb1.id}::uuid`);
    expect(await people()).toEqual([
      { job: null, person: bob.principalId },
      { job: sb1.id, person: bob.principalId },
    ]);
    await admin.$client`delete from agent_talks where id = ${talk}`;
  });

  // Messages were on nowhere before these files, so there is no row from before them to fill in.
  it('is left as it is by a deploy, which fills nothing in and drops nothing', async () => {
    const { talk_id: talk } = await send(sa1, sa2);
    const { talk_id: other } = await send(sa1, sb1);
    await admin.$client`delete from agent_talk_jobs where talk_id = ${talk}`;
    await admin.$client`update agent_sessions set job_id = null where id = ${sb2.id}`;
    await admin.$client`
      create function agent_message_query(text[], text, text[]) returns int language sql as 'select 1'`;
    await admin.$client`delete from onebrain_deploy.sql_files`;
    await runMigrations(database.url);
    expect(await links(talk)).toEqual([]);
    expect(await links(other)).toEqual([sa1.id, sb1.id].sort());
    const [left] = await admin.$client`
      select job_id as job, to_regprocedure('agent_message_query(text[], text, text[])') is not null as old
        from agent_sessions where id = ${sb2.id}`;
    expect(left).toEqual({ job: null, old: true });
    await admin.$client`drop function agent_message_query(text[], text, text[])`;
    await admin.$client`update agent_sessions set job_id = root_id where id = ${sb2.id}`;
  }, 180_000);

  it("is filled by the load of the board's bench, whose rows no trigger sees, as by the triggers", async () => {
    const { talk_id: talk } = await send(sa1, sa2);
    const { talk_id: other } = await send(sa1, sb1);
    expect(other).not.toBe(talk);
    await admin.$client`delete from agent_talk_jobs`;
    const file = new URL('../../../scripts/messages/board-bench.sql', import.meta.url);
    const [, fill] = /^-- part talk jobs\n([\s\S]*?);$/m.exec(readFileSync(file, 'utf8')) ?? [];
    for (let s = 0; s < 8; s += 1) {
      await admin.$client.unsafe((fill as string).replace(/:s\b/g, String(s)));
    }
    const [all] = await admin.$client`
      select count(job_id)::int as n, (select sum(cardinality(job_ids))::int from agent_talks) as jobs
        from agent_talk_jobs`;
    expect(all?.n).toBeGreaterThan(0);
    expect(all?.n).toBe(all?.jobs);
    expect(await links(talk)).toEqual([sa1.id, sa2.id].sort());
    expect(await links(other)).toEqual([sa1.id, sb1.id].sort());
  });
});

describe('a rule is removed', () => {
  // DEV-36092: the removal settles every talk in which somebody's place moves in one statement
  // (agent_talk_jobs_ruled), where it called settle_agent_talk_jobs for each. Here that it leaves each
  // row as that did, word for word as it was: over talks whose newest messages hold the rule's key,
  // another rule's, both or none, were judged before, between and after the two rules or never, in
  // each state a talk has, with rows that knew its state and rows that did not, and a row without a
  // person. With the other rule older, newer and absent: the time from which a judgement counts goes
  // back, stays, or ends.
  const before = (ws: string) => `
    do $$
    declare
      v_ws uuid := '${ws}'; v_since timestamptz; v_ids uuid[]; k agent_talks;
    begin
      v_since := (select max(r.activated_at) from access_rules r where r.workspace_id = v_ws and r.state = 'active');
      v_ids := array(
        select t.id from agent_talks t
         where t.workspace_id = v_ws
           and (agent_talk_shut(t) or not coalesce(t.access_checked_at >= v_since, v_since is null))
           and exists (select 1 from agent_talk_jobs l cross join lateral agent_talk_seen(t.id, t.workspace_id, l.person_id, v_since) s
                        where l.talk_id = t.id and l.seen_at is distinct from l.last_at and s.at is distinct from l.seen_at));
      for k in select t.* from agent_talks t where t.id = any (v_ids) order by t.id for no key update loop
        perform settle_agent_talk_jobs(k);
      end loop;
    end $$`;
  class Undone extends Error {}

  it.each([
    ['the newest rule, and an older one stays', '3 days', '2 days 12 hours'],
    ['the older rule, and a newer one stays', '1 day', '1 day 12 hours'],
    ['the only rule', null, '1 day 12 hours'],
  ])(
    'leaves every row as settling each talk did: %s',
    async (_name, other, between) => {
      const ws = alice.workspaceId;
      const [rule, stays, dave, sd, stray] = [1, 2, 3, 4, 5].map(() => randomUUID());
      const found = {
        rows: 0,
        moved: 0,
        talks: 0,
        same: false,
        differs: [] as unknown[],
        asked: -1,
      };
      await admin
        .transaction(async (tx) => {
          const run = (text: string) => tx.execute(sql.raw(text));
          const rows = async () =>
            (
              await tx.execute<{ row: string }>(sql`
              select l::text as row from agent_talk_jobs l
               where l.talk_id in (select md5(${rule} || i)::uuid from generate_series(0, 539) i)
               order by l.talk_id, l.job_id, l.person_id`)
            ).map(({ row }) => row);
          await run(
            `insert into principals (id, kind, display_name) values ('${dave}', 'user', 'dave')`,
          );
          await run(`
          insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id, harness, client_session)
          values ('${sd}', '${ws}', 'dave', '${dave}', '${dave}', '${sd}', '${sd}', 'claude-code', 'dave')`);
          // The rule that goes admits Alice, the one that stays Bob, and neither admits Dave.
          await run(`
          insert into access_rules (id, workspace_id, sentence_enc, state, principal_ids, created_by, activated_at, applied_at)
          select v.id::uuid, '${ws}', '\\x00', 'active', array[v.admits::uuid], '${alice.principalId}', now() - v.since::interval,
                 now() - v.since::interval
            from (values ('${rule}', '${alice.principalId}', '2 days'), ('${stays}', '${bob.principalId}', ${other ? `'${other}'` : 'null'})) v (id, admits, since)
           where v.since is not null`);
          await run('set constraints all immediate');
          await run('set constraints all deferred');
          // 540 talks of four jobs and three people. Number i says which two messages come after the first.
          await run(`
          insert into agent_talks (id, workspace_id, state, state_at, needs_person_id, needs_why, audience_id, crosses, job_ids,
                                   person_ids, first_at, last_at, messages)
          select md5('${rule}' || i)::uuid, '${ws}', (array['open', 'needs', 'needs', 'waiting', 'settled'])[1 + i / 36 % 5],
                 now() - interval '50 minutes',
                 case i / 36 % 5 when 1 then '${bob.principalId}'::uuid when 2 then '${dave}'::uuid end,
                 case when i / 36 % 5 in (1, 2) then 'approval' end, '${ws}', true,
                 array['${sa1.id}', '${sa2.id}', '${sb1.id}', '${sd}']::uuid[],
                 array['${alice.principalId}', '${bob.principalId}', '${dave}']::uuid[],
                 now() - interval '1 hour', now() - interval '1 hour', 0
            from generate_series(0, 539) i`);
          await run(`
          insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id, to_person_id, text_enc, created_at,
                                      ready_at, talk_id, audience_id, access_keys, access_checked_at)
          select '${ws}', 'note', 'ready', '${sa1.id}', '${alice.principalId}', m.to_id, m.to_person, '\\x00',
                 now() - interval '1 hour' + k * interval '1 second', now(), md5('${rule}' || i)::uuid, '${ws}', m.keys, m.checked
            from generate_series(0, 539) i, generate_series(1, 3) k,
                 lateral (select case k when 1 then 6 + i / 180 % 3 when 2 then i / 6 % 6 else i % 6 end as kind) v,
                 lateral (select case v.kind when 5 then '${sb1.id}'::uuid when 6 then '${sd}'::uuid when 7 then '${sd}'::uuid
                                             when 8 then '${sd}'::uuid else '${sa2.id}'::uuid end as to_id,
                                 case when v.kind = 5 then '${bob.principalId}'::uuid when v.kind >= 6 then '${dave}'::uuid
                                      else '${alice.principalId}'::uuid end as to_person,
                                 case v.kind when 0 then array['${rule}'::uuid] when 1 then array['${stays}'::uuid]
                                             when 2 then array['${rule}', '${stays}']::uuid[] when 5 then array['${rule}'::uuid] end as keys,
                                 case when v.kind in (4, 7) then now() - interval '${between}' when v.kind = 8 then null
                                      else now() - interval '10 minutes' end as checked) m`);
          // As the count and the check of its messages leave a talk: this writes its rows (agent_talks_jobs).
          await run(`
          update agent_talks k
             set messages = 3, last_at = m.last, access_keys = m.keys,
                 access_checked_at = case i.i / 180 % 3 when 0 then now() - interval '10 minutes' when 1 then now() - interval '${between}' end
            from (select n.talk_id, max(n.created_at) as last,
                         (select array_agg(distinct key order by key) from agent_messages o, unnest(o.access_keys) key
                           where o.talk_id = n.talk_id) as keys
                    from agent_messages n group by n.talk_id) m,
                 generate_series(0, 539) i (i)
           where m.talk_id = k.id and k.id = md5('${rule}' || i.i)::uuid`);
          // Then its state changes in a third of them, which who does not know the newest message is not told.
          await run(`
          update agent_talks k
             set state = case when i.i % 5 = 0 then 'settled' else 'needs' end, state_at = now() - interval '5 minutes',
                 needs_person_id = case when i.i % 5 = 1 then '${bob.principalId}'::uuid end,
                 needs_why = case when i.i % 5 = 1 then 'approval' end
            from generate_series(0, 539) i (i) where k.id = md5('${rule}' || i.i)::uuid and i.i % 5 < 2`);
          // And a row whose job has no person any more, in every seventh.
          await run(`
          insert into agent_talk_jobs (talk_id, job_id, workspace_id, person_id, shelf, last_at, shut, seen_at, seen_shelf)
          select k.id, '${stray}', '${ws}', null, 'between', k.last_at, agent_talk_shut(k), null, 'between'
            from agent_talks k, generate_series(0, 539, 7) i where k.id = md5('${rule}' || i)::uuid`);
          // And rows that say their talk asks their person, which it does not: written by hand, as no statement
          // of ours leaves one, for the one line of settle_agent_talk_jobs that nothing else reaches.
          await run(`
          update agent_talk_jobs l set seen_state = 'needs', needs_person_id = l.person_id
            from agent_talks k, generate_series(0, 539, 11) i
           where k.id = md5('${rule}' || i)::uuid and l.talk_id = k.id and k.state <> 'needs'
             and l.person_id in ('${bob.principalId}', '${dave}')`);
          const was = await rows();
          const remove = `update access_rules set state = 'removed', removed_at = now() where id = '${rule}'`;
          await run('savepoint each');
          await run(remove);
          await run(before(ws));
          const each = await rows();
          await run('rollback to savepoint each');
          expect(await rows()).toEqual(was);
          // How often the removal itself asks the rules, counted by Postgres in this transaction, as any
          // role may read it. settle_agent_talk_jobs asks them once for each talk it settles, and
          // agent_person_keys each time a person's keys are read: the loop above did both for each talk.
          const asked = async () => {
            const [counted] = await tx.execute<{ scans: number }>(sql`
              select (coalesce(seq_scan, 0) + coalesce(idx_scan, 0))::int as scans
                from pg_stat_xact_user_tables where relname = 'access_rules'`);
            return counted?.scans ?? 0;
          };
          const until = await asked();
          await run(remove);
          await run('set constraints all immediate');
          found.asked = (await asked()) - until;
          const now = await rows();
          found.rows = was.length;
          found.moved = now.filter((row, at) => row !== was[at]).length;
          found.talks = new Set(
            now.filter((row, at) => row !== was[at]).map((row) => row.slice(1, 37)),
          ).size;
          found.differs = now
            .flatMap((row, at) => (row === each[at] ? [] : [[each[at], row]]))
            .slice(0, 5);
          found.same = now.length === each.length && found.differs.length === 0;
          throw new Undone();
        })
        .catch((error: unknown) => {
          if (!(error instanceof Undone)) throw error;
        });
      expect(found.differs).toEqual([]);
      expect(found.same).toBe(true);
      // Four rows a talk, and 78 of a job without a person. The removal moves many of them, and leaves others.
      expect(found.rows).toBe(540 * 4 + 78);
      expect(found.moved).toBeGreaterThan(300);
      expect(found.moved).toBeLessThan(found.rows);
      expect(found.talks).toBeGreaterThan(100);
      expect(found.talks).toBeLessThan(540);
      // And it is one statement over all of them: no talk is settled by itself, and the keys of each of
      // the four (Alice, Bob, Dave and nobody) are read once to find the talks and once to write their
      // rows. So it asks the rules 10 times, however many talks there are. Until DEV-36092 that was
      // once for each talk, and again for each of its rows, 2,843 to 3,460 times here: this is what
      // fails on the loop, which left the same rows.
      expect(found.asked).toBeGreaterThan(0);
      expect(found.asked).toBeLessThanOrEqual(20);
    },
    120_000,
  );
});

describe('marks and visits', () => {
  it('are a person’s own, also through their agent, and nobody writes one for another', async () => {
    const { talk_id: talk } = await send(sa1, sa2);
    const ws = alice.workspaceId;
    const mark = (person: Caller) =>
      `insert into agent_talk_marks (workspace_id, person_id, talk_id, done_at)
         values ('${ws}', '${person.principalId}', '${talk}', now())`;
    const visit = (person: Caller) =>
      `insert into agent_board_visits (workspace_id, person_id, since)
         values ('${ws}', '${person.principalId}', now())`;
    for (const of of [mark, visit]) {
      expect(await run(bob, of(bob))).toBe('ok');
      expect(await run(alice, of(bob))).toBe(DENIED);
      expect(await run(carol, of(carol))).toBe(DENIED);
    }
    const touched = (caller: Caller, statement: string) =>
      as(caller, async (tx) => (await tx.execute(sql.raw(statement))).length);
    for (const table of ['agent_talk_marks', 'agent_board_visits']) {
      const column = table === 'agent_talk_marks' ? 'read_at' : 'seen_at';
      for (const statement of [
        `select 1 from ${table}`,
        `update ${table} set ${column} = now() returning 1`,
        `delete from ${table} returning 1`,
      ]) {
        expect(await touched(alice, statement), statement).toBe(0);
        expect(await touched(carol, statement), statement).toBe(0);
        // Last, since the delete takes the row.
        expect(await touched(b1, statement), statement).toBe(1);
      }
    }
  });
});

describe('by_person', () => {
  it('is written by the person alone, never by a key of theirs, and with no session as its sender', async () => {
    // Into a talk: what else a person's words are held to is in agent-person-answer.test.ts.
    const talk = await as(a1, (tx) => place(tx, sa1, sa2, 'question'));
    const answer = (byPerson: boolean, from: Session | null) => {
      const id = randomUUID();
      return `insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                          to_person_id, talk_id, audience_id, by_person)
        values ('${id}', '${alice.workspaceId}', 'note', 'ready', ${from ? `'${from.id}'` : 'null'},
                '${alice.principalId}', '${sa1.id}', '${alice.principalId}', '${talk.talk_id}',
                '${talk.audience_id}', ${byPerson})`;
    };
    expect(await run(a1, answer(true, null))).toBe(DENIED);
    expect(await run(alice, answer(true, null))).toBe('ok');
    expect(await run(alice, answer(true, sa2))).toBe('23514');
    expect(await run(alice, answer(false, null))).toBe('23514');
    expect(await run(a1, answer(false, sa2))).toBe('ok');
  });
});

describe('place_agent_message and count_agent_message', () => {
  it('refuse a caller whose agent is in neither end, and sessions of another workspace', async () => {
    const placing = (caller: Caller, from: Session, to: Session) =>
      outcome(as(caller, (tx) => place(tx, from, to)));
    for (const who of [a1, alice]) {
      expect(await placing(who, sb1, sb2)).toBe(FORBIDDEN);
      expect(await placing(who, sa1, sb1)).toBe('ok');
      expect(await placing(who, sb1, sa1)).toBe('ok');
      expect(await placing(who, sa1, sc1)).toBe(FORBIDDEN);
      expect(await placing(who, sc1, sa1)).toBe(FORBIDDEN);
    }
    expect(await placing(carol, sa1, sa2)).toBe(FORBIDDEN);

    const bobs = await insert(admin, sb1, sb2, await as(b1, (tx) => place(tx, sb1, sb2)));
    expect(await outcome(as(a1, (tx) => count(tx, bobs)))).toBe(FORBIDDEN);
    expect(await outcome(as(carol, (tx) => count(tx, bobs)))).toBe(FORBIDDEN);
    expect(await words(bobs)).toBe(0);
    expect(await outcome(as(b1, (tx) => count(tx, bobs)))).toBe('ok');
    expect(await words(bobs)).toBe(1);
  });

  it('count a message only once it is placed and ready', async () => {
    const unplaced = await insert(admin, sa1, sa2, null);
    expect(await outcome(as(a1, (tx) => count(tx, unplaced)))).toBe(FORBIDDEN);
    const placed = await as(a1, (tx) => place(tx, sa1, sa2));
    const id = await insert(admin, sa1, sa2, placed);
    for (const state of ['checking', 'refused']) {
      await admin.$client`update agent_messages set state = ${state} where id = ${id}`;
      expect(await outcome(as(a1, (tx) => count(tx, id))), state).toBe(FORBIDDEN);
    }
    expect(await outcome(as(a1, (tx) => count(tx, randomUUID())))).toBe(FORBIDDEN);
  });

  it('serve the worker, which places a checked message and then counts it', async () => {
    const id = await insert(admin, sa1, sb1, null);
    await admin.$client`update agent_messages set state = 'checking' where id = ${id}`;
    await inWorker(async (tx) => {
      const placed = await place(tx, sa1, sb1);
      await tx.execute(sql`
        update agent_messages
           set state = 'ready', ready_at = now(), talk_id = ${placed.talk_id}::uuid,
               job_id = ${placed.job_id}::uuid, audience_id = ${placed.audience_id}::uuid,
               access_keys = null, access_checked_at = now()
         where id = ${id}::uuid`);
      await count(tx, id);
    });
    expect(await words(id)).toBe(1);
  });
});

describe('who may read a message, as words in its stems', () => {
  /** An access rule that holds from now on, admits `people`, and goes with the test's end. */
  const rule = async (people: Caller[]) => {
    const [row] = await admin.$client`
      insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by, activated_at)
      values (${alice.workspaceId}, '\\x00', 'active', ${people.map((p) => p.principalId)}::uuid[],
              ${alice.principalId}, now()) returning id`;
    return row?.id as string;
  };
  afterEach(
    () => admin.$client`delete from access_rules where workspace_id = ${alice.workspaceId}`,
  );

  const some = (...ids: string[]) => ids.map((id) => ` to ${id}`).sort();
  const readers = async (id: string) => {
    const [row] = await admin.$client`
      select array(select w.lexeme from unnest(stems) w where w.lexeme like '% %' order by 1) as words
        from agent_message_words where id = ${id}`;
    return row?.words as string[];
  };
  /** Which of these a caller finds by the words alone, through the index and by reading each row. */
  const finds = async (caller: Caller, query: string, ids: string[]) => {
    const [mine] = await as(caller, (tx) =>
      tx.execute<{ q: string | null }>(sql`
        select agent_message_reader_query(message_person(), readable_access_keys())::text as q`),
    );
    const found = await Promise.all(
      ['enable_seqscan', 'enable_bitmapscan'].map((off) =>
        admin.transaction(async (tx) => {
          await tx.execute(sql.raw(`set local ${off} = off`));
          const rows = await tx.execute<{ id: string }>(sql`
            select id from agent_message_words
             where stems @@ (${query}::tsquery && ${mine?.q ?? null}::tsquery)`);
          return rows.map(({ id }) => ids.indexOf(id)).filter((at) => at >= 0);
        }),
      ),
    );
    expect(found[0]?.sort()).toEqual(found[1]?.sort());
    return found[0];
  };
  /** What the job that judges a message will do, with the words left to the database. */
  const judge = (id: string, keys: string[] | null) =>
    inWorker((tx) =>
      tx.execute(sql`
        update agent_message_words
           set access_keys = ${keys && `{${keys.join(',')}}`}::uuid[], access_checked_at = now()
         where id = ${id}::uuid`),
    );

  it('are the workspace when everybody may, else its people and one key', async () => {
    const [ws, a, b] = [alice.workspaceId, alice.principalId, bob.principalId];
    const everybody = some(ws);
    const key = randomUUID();
    const of = async (audience: string | null, keys: string[] | null, checked: string | null) => {
      const [row] = await inWorker((tx) =>
        tx.execute<{ words: string[] }>(sql`
          select tsvector_to_array(agent_message_readers(${ws}::uuid, ${audience}::uuid,
            ${`{${a},${b},${a}}`}::uuid[], ${keys && `{${keys.join(',')}}`}::uuid[],
            ${checked}::timestamptz)) as words`),
      );
      return row?.words;
    };
    expect(await of(ws, null, null)).toEqual(everybody);
    expect(await of(ws, [], null)).toEqual(everybody);
    expect(await of(ws, [key, randomUUID()], null)).toEqual(some(a, b, key));
    // Of a private session: no key opens it.
    expect(await of(a, null, null)).toEqual(some(a, b));
    expect(await of(a, [key], null)).toEqual(some(a, b));
    expect(await of(null, null, null)).toEqual(some(a, b));
    // A key that is null is held by nobody.
    expect(await of(ws, ['null'], null)).toEqual(some(a, b));

    await rule([]);
    for (const old of [null, '2026-01-01T00:00:00Z']) {
      expect(await of(ws, null, old), String(old)).toEqual(some(a, b));
      expect(await of(ws, [key], old), String(old)).toEqual(some(a, b));
    }
    expect(await of(ws, null, 'infinity')).toEqual(everybody);
    expect(await of(ws, [key], 'infinity')).toEqual(some(a, b, key));
  });

  it('let a person without the right find nothing, by the words alone', async () => {
    const open = await send(sa1, sa2);
    const hidden = await session(a1, alice.principalId);
    await admin.$client`update agent_sessions set private = true where id = ${hidden.id}`;
    const shut = await send(sa1, hidden);
    const ids = [open.id, shut.id];
    expect(await readers(open.id)).toEqual(some(alice.workspaceId));
    expect(await readers(shut.id)).toEqual(some(alice.principalId));
    for (const who of [alice, a1]) expect(await finds(who, 'word', ids)).toEqual([0, 1]);
    for (const who of [bob, b1]) expect(await finds(who, 'word', ids)).toEqual([0]);
    expect(await finds(alice, 'nobodywrotethis', ids)).toEqual([]);
    // Without a caller there is nothing to ask the index for.
    const nobody = { ...alice, principalId: randomUUID(), actsAs: randomUUID() };
    expect(await finds(nobody, 'word', ids)).toEqual([]);
    // Nor does another workspace's word give away how many it has: the index leaves them out.
    expect(await finds(carol, 'word', ids)).toEqual([]);
  });

  it('follow the columns when a message is judged, whoever writes them', async () => {
    const bobs = await rule([bob]);
    const nobodys = await rule([]);
    const { id } = await send(sa1, sa2);
    const people = some(alice.principalId);
    // Sent while a rule holds: nobody else finds it until it is judged.
    expect(await readers(id)).toEqual(people);
    expect(await finds(bob, 'word', [id])).toEqual([]);
    expect(await finds(alice, 'word', [id])).toEqual([0]);

    await judge(id, null);
    expect(await readers(id)).toEqual(some(alice.workspaceId));
    expect(await finds(bob, 'word', [id])).toEqual([0]);
    await judge(id, [nobodys]);
    expect(await readers(id)).toEqual(some(alice.principalId, nobodys));
    expect(await finds(bob, 'word', [id])).toEqual([]);
    expect(await finds(alice, 'word', [id])).toEqual([0]);
    await judge(id, [bobs]);
    expect(await finds(bob, 'word', [id])).toEqual([0]);

    // A summary, whose row is written again with new words.
    const talk = randomUUID();
    const summary = (text: string, keys: string | null) =>
      inWorker((tx) =>
        tx.execute(sql`
          insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids,
                                           access_keys, access_checked_at, stems)
          values (${talk}::uuid, ${alice.workspaceId}::uuid, 'talk', ${talk}::uuid, now(),
                  ${alice.workspaceId}::uuid, ${`{${alice.principalId}}`}::uuid[],
                  ${keys && `{${keys}}`}::uuid[], now(), strip(to_tsvector('english', ${text})))
          on conflict (id) do update set stems = excluded.stems, access_keys = excluded.access_keys,
                                         access_checked_at = excluded.access_checked_at`),
      );
    await summary('billing', nobodys);
    expect(await finds(bob, 'bill', [talk])).toEqual([]);
    await summary('rounding', null);
    expect(await readers(talk)).toEqual(some(alice.workspaceId));
    expect(await finds(bob, 'round', [talk])).toEqual([0]);
    expect(await finds(bob, 'bill', [talk])).toEqual([]);
  });

  it('are never made by a text, nor found by the start of a word', async () => {
    const hidden = await session(a1, alice.principalId);
    await admin.$client`update agent_sessions set private = true where id = ${hidden.id}`;
    const [open, shut] = [await send(sa1, sa2), await send(sa1, hidden)];
    const text = `to some " to some" ' to ${bob.principalId}' <a to some> to\u00a0some x@to.some/ to some`;
    const id = await as(a1, async (tx) => {
      const placed = await place(tx, sa1, hidden);
      const made = await insert(tx, sa1, hidden, placed);
      await tx.execute(sql`select count_agent_message(${made}::uuid, ${text}, '{}'::text[])`);
      return made;
    });
    expect(await readers(id)).toEqual(some(alice.principalId));
    expect(await finds(bob, "'to':*", [id])).toEqual([]);
    // Somebody types "to": of the two, neither has a word that starts with it.
    expect(await finds(alice, "'to':*", [open.id, shut.id])).toEqual([]);
    expect(await finds(alice, "'some'", [open.id, shut.id])).toEqual([]);
  });
});

describe('the words of a message', () => {
  it('are written by one of its two people, and before it is counted', async () => {
    const write = (caller: Caller, id: string) =>
      as(caller, (tx) =>
        tx.execute(sql`select write_agent_message_words(${id}::uuid, 'the words', '{}'::text[])`),
      );
    const only = (id: string) =>
      as(a1, (tx) => tx.execute(sql`select count_agent_message(${id}::uuid)`));
    const id = await insert(admin, sa1, sa2, await as(a1, (tx) => place(tx, sa1, sa2)));
    expect(await outcome(write(b1, id))).toBe(FORBIDDEN);
    expect(await outcome(write(carol, id))).toBe(FORBIDDEN);
    expect(await outcome(only(id))).toBe('P0001');
    expect(await words(id)).toBe(0);
    const messages = async () => {
      const [job] = await admin.$client`select messages from agent_jobs where id = ${sa1.id}`;
      return (job?.messages ?? 0) as number;
    };
    const before = await messages();
    await as(a1, async (tx) => {
      for (const _ of [1, 2]) {
        await tx.execute(
          sql`select write_agent_message_words(${id}::uuid, 'the words', '{}'::text[])`,
        );
        await tx.execute(sql`select count_agent_message(${id}::uuid)`);
      }
    });
    expect(await outcome(only(id))).toBe('ok');
    expect(await messages()).toBe(before + 1);
  });

  it('go when it is deleted and when its text is, and stay when it only changes its state', async () => {
    const [kept, emptied, deleted] = [
      await send(sa1, sa2),
      await send(sa1, sa2),
      await send(sa1, sa2),
    ];
    await admin.$client`
      update agent_messages set state = 'delivered' where id = ${kept.id}`;
    await inWorker((tx) =>
      tx.execute(sql`update agent_messages set text_enc = null where id = ${emptied.id}::uuid`),
    );
    await inWorker((tx) =>
      tx.execute(sql`delete from agent_messages where id = ${deleted.id}::uuid`),
    );
    expect(await Promise.all([kept, emptied, deleted].map(({ id }) => words(id)))).toEqual([
      1, 0, 0,
    ]);
  });

  it('go with their workspace, as every row of the board does', async () => {
    const rows = async () =>
      Promise.all(
        TABLES.map(async (table) => {
          const [row] = await admin.$client`
            select count(*)::int as n from ${admin.$client(table)}
             where workspace_id = ${alice.workspaceId}`;
          return row?.n as number;
        }),
      );
    const { talk_id: talk } = await send(sa1, sa2);
    await admin.$client`
      insert into agent_talk_marks (workspace_id, person_id, talk_id)
      values (${alice.workspaceId}, ${alice.principalId}, ${talk})`;
    await admin.$client`
      insert into agent_board_visits (workspace_id, person_id, since)
      values (${alice.workspaceId}, ${alice.principalId}, now())`;
    for (const n of await rows()) expect(n).toBeGreaterThan(0);
    await as(alice, (tx) => tx.execute(sql`select delete_workspace(${alice.workspaceId}::uuid)`));
    expect(await rows()).toEqual(TABLES.map(() => 0));
  });
});
