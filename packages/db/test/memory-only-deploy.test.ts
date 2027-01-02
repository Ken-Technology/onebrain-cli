// The deploys of the memory-only migrations while requests run (DEV-32571): 0036 and 0037, then
// 0038 to 0043, then 0044 to 0048, and 0049 to 0058 for the talks between agents (DEV-33588). Drizzle
// runs every waiting migration in one transaction. Taken
// one by one, the first deploy held memories while it waited for principals, and the second held
// chunks while it waited for loop_settings. Every loop transaction starts with loop_agent_id(), which
// reads loop_settings and principals, and then reads memories and chunks: the two waited for each
// other, and Postgres ended the loop's side (40P01) while every reader of the table stood still. The
// third holds loop_settings (0044) when it comes to the rules' tables (0045) and to memories (0046), so
// both try once and otherwise start the whole step over. 0047 changes only what sign-in reads. A server
// that has 0042 and not 0043 runs that one with them. It changes workspaces, which every save comes to
// after it wrote to memories, so 0043 takes the tables of all five together, as 0038 does for the ten.
// 0048 changes workspaces too, and tries once when the deploy began before it (DEV-34294). 0049 does as
// 0043 for the nine from there on, and tries once when 0048 or 0044 ran in the same deploy.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations, type Sql } from '../src/index.ts';
import { LOCK_SCHEDULE } from '../src/migrate.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

let database: TestDatabase;
let admin: Sql;

/** What each table lock that is waited for is on. */
const waitedFor = async (): Promise<string[]> =>
  (
    await admin`
      select relation::regclass::text as name, pid from pg_locks
       where not granted and relation is not null
         and database = (select oid from pg_database where datname = current_database())`
  ).map((row) => `${row.pid} ${row.name}`);

async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('waited 20 seconds for a lock wait');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Takes the migrations from `tag` on back out: what `undo` drops, and their place in the journal. */
async function backToBefore(tag: string, undo: string): Promise<void> {
  const journal = JSON.parse(
    readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'),
  ) as { entries: { tag: string; when: number }[] };
  const first = journal.entries.find((entry) => entry.tag === tag);
  if (!first) throw new Error(`${tag} is not in the journal`);
  await admin.unsafe(`${undo}
    delete from drizzle.__drizzle_migrations where created_at >= ${first.when};
    delete from onebrain_deploy.sql_files;`);
}

// What 0060 made, the fixed address of an agent (DEV-34828), and the three triggers that
// 434-agent-addresses.sql puts on tables from before it: one names principals.person_principal_id,
// which the undo of 0037 drops, and each reads the tables that go here. The deploy puts them back
// with the other sql/ files.
// Before them, what 0062 made, the wake webhook of a fixed address (DEV-34829), and the triggers that
// 435-agent-webhooks.sql puts on agent_messages and on principals: the second names
// principals.person_principal_id too.
// And before those, what 0065 made, a pool of agents behind one address (DEV-34831), with the two
// triggers that 438-agent-pools.sql puts on tables from before it.
// And first what 0067 made, the 11 minutes a session was last seen in (DEV-38286), with the trigger
// of 424-agent-find.sql that writes it. The column takes the three indexes that are in its order
// with it, which the deploy builds again as its last step but one (buildBeside).
// And what 0070 made, the further sign-ins of a person (DEV-38976), which nothing else hangs on.
// And 0072's columns, the team agents an address also hears (DEV-34826).
// And 0071's column, the address a member acts on the board with (DEV-32584): its index, which
// 444-board-people.sql builds, goes with it.
// And 0073's two tables and its column, how people sign in (DEV-39849), with the three triggers that
// 10-sign-in.sql and 447-github-accounts.sql put on tables from before it.
const UNDO_0065 = `
    alter table if exists agent_addresses drop column if exists hears, drop column if exists hears_for;
    alter table workspace_members drop column if exists board_github;
    drop trigger if exists workspace_members_github_link_ends on workspace_members;
    drop trigger if exists organization_members_github_link_ends on organization_members;
    drop trigger if exists principals_first_sign_in on principals;
    drop table if exists ways_in_asked;
    alter table principals drop column if exists signed_in_at;
    drop table if exists github_accounts;
    drop table if exists principal_subjects;
    alter table principals drop column if exists added_again_at;
    do $$ begin
      if to_regclass('agent_sessions') is not null then
        drop trigger if exists agent_sessions_seen_slot on agent_sessions;
        alter table agent_sessions drop column seen_slot;
      end if;
    end $$;
    do $$ begin
      if to_regclass('agent_wakes') is not null then
        drop trigger if exists agent_wakes_pool_use on agent_wakes;
      end if;
    end $$;
    drop trigger if exists principals_agent_pool on principals;
    drop table if exists agent_pool_use, agent_pool_tasks, agent_pool_members, agent_pools cascade;`;

const UNDO_0062 = `${UNDO_0065}
    alter table extractions drop column cut; -- 0063, the cut a source's rows are read with (DEV-35567)
    do $$ begin
      if to_regclass('agent_messages') is not null then
        drop trigger if exists agent_messages_wake_answered on agent_messages;
      end if;
    end $$;
    drop trigger if exists principals_agent_webhook on principals;
    drop table if exists agent_wakes, agent_webhooks cascade;`;

const UNDO_0060 = `${UNDO_0062}
    drop table board_tokens, board_sign_ins, board_codes; -- 0061, a board's sign-in (DEV-32584)
    drop trigger if exists workspace_members_board_sign_ins on workspace_members; -- reads them
    drop trigger if exists principals_agent_address on principals;
    drop trigger if exists workspace_members_agent_address on workspace_members;
    drop trigger if exists agent_keys_agent_address on agent_keys;
    drop table agent_addresses, agent_address_past cascade;
    do $$ begin
      if to_regclass('agent_sessions') is not null then
        alter table agent_sessions drop column fixed cascade;
      end if;
    end $$;`;

// What 0049 to 0058 made, the talks between agents (DEV-33588). Some tests take 0043's tables out
// before it, so it asks which are there. The cascades take what the sql/ files made on them.
const UNDO_0049 = `${UNDO_0060}
    drop table agent_talk_jobs, agent_talk_marks, agent_board_visits, agent_message_words, agent_jobs,
      agent_talks cascade;
    alter table workspaces drop column agent_messages_at;
    do $$ begin
      if to_regclass('agent_messages') is null then return; end if;
      alter table agent_files drop column branch cascade;
      alter table agent_sessions drop column job_id cascade;
      alter table agent_messages drop constraint agent_messages_from_check;
      drop index agent_messages_from_idx, agent_messages_to_idx, agent_sessions_live_idx,
        agent_messages_checking_idx, agent_messages_text_idx;
      alter table agent_messages drop column talk_id cascade, drop column job_id cascade,
        drop column audience_id cascade, drop column access_keys cascade,
        drop column access_checked_at cascade, drop column by_person cascade,
        drop column answers cascade, drop column refused_why cascade, drop column by_terminal cascade,
        drop column answer_id cascade, drop column access_unsure_at cascade;
      alter table agent_messages add constraint agent_messages_from_check
        check ((kind = 'notice') = (from_id is null));
      create index agent_messages_from_idx on agent_messages (from_id);
    end $$;`;

// What 0048 and every migration after it made.
const UNDO_0048 = `${UNDO_0049}
    alter table workspaces drop column capture_sessions, drop column capture_quiet_minutes;`;

// What 0047 and every migration after it made. 0047 runs again as it is on the check it widens.
const UNDO_0047 = `${UNDO_0048}
    alter table invites drop column agent_key;
    alter table web_sessions drop column agent_key;`;

// What 0043 made. The cascade takes the functions of the sql/ files that are given a row.
const UNDO_0043 = `
    drop table agent_overlaps, agent_files, agent_messages, agent_sessions cascade;
    alter table workspaces drop column agent_messages;`;

// What 0038 and every migration after it made. A migration that comes later undoes its own change
// here too. The cascades take the policies and triggers of 371-access-keys.sql, which the deploy
// puts back with the other sql/ files. 0041 only widens a check, and runs again as it is.
const UNDO_0038 = `${UNDO_0047}${UNDO_0043}
    alter table chunks drop column access_keys cascade;
    drop table oauth_refresh_tokens, oauth_codes, oauth_clients;
    alter table agent_keys drop column last_captured_at cascade;
    alter table loop_settings drop column endpoint_failed_at cascade;
    alter table loop_settings drop column access_down_since;`;

// What 0044 and every migration after it made.
const UNDO_0044 = `${UNDO_0047}
    alter table loop_settings drop column access_down_since;
    alter table memories drop column shared_at;
    alter table access_rules drop column preview_started_at, drop column preview_distance,
      drop column walk_after, drop column sampled_from, drop column embedder_failed_at,
      drop column walked_at;
    alter table access_rule_hits drop column unsure, drop column model, drop column distance,
      drop column quick, drop column again;`;

// What 0038 and every migration after it made, on a server that keeps 0036 and 0037.
const UNDO_FROM_0038 = `${UNDO_0038}
    alter table access_rules drop column replaces_id cascade, drop column preview_started_at,
      drop column preview_distance, drop column walk_after, drop column sampled_from,
      drop column embedder_failed_at, drop column walked_at;
    alter table access_rule_hits drop column unsure, drop column model, drop column distance,
      drop column quick, drop column again;
    alter table memories drop column shared_at;`;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin').$client;
}, 120_000);
afterAll(async () => {
  await database?.drop();
});

// DEV-33811: a rollback deploys an older image, and its migrate step runs that image's own sql/ files
// over this database, all in one transaction. `create or replace` fails when the function there answers
// other columns, and the older image then never starts.
describe('going back to the release before', () => {
  const answers = async (name: string) => {
    const [row] = await admin`
      select pg_get_function_result(oid) as columns from pg_proc where proname = ${name}`;
    return row?.columns as string | undefined;
  };
  const before = `create or replace function list_invites()
    returns table (id uuid, principal_id uuid, name text, created_at timestamptz,
                   expires_at timestamptz)
    language sql stable security definer set search_path = public, pg_temp as $$
    select i.id, i.principal_id, null::text, i.created_at, i.expires_at from invites i $$;`;
  const withMadeBy = before
    .replace('expires_at timestamptz)', 'expires_at timestamptz, made_by text)')
    .replace('i.expires_at from', "i.expires_at, ''::text from");

  it("runs that release's list_invites() over this one, and this one over every shape it had", async () => {
    const now = [await answers('list_invites'), await answers('list_invites_v2')];
    expect([now[0]?.includes('made_by'), now[1]?.includes('made_by')]).toEqual([false, true]);
    await admin.unsafe(`set role onebrain_owner; ${before} reset role;`);
    // A server that ran 380-invites.sql while list_invites() itself had made_by.
    await admin.unsafe(`set role onebrain_owner; drop function list_invites(); ${withMadeBy}
      reset role; delete from onebrain_deploy.sql_files;`);
    expect(await answers('list_invites')).toContain('made_by');
    await runMigrations(database.url);
    expect([await answers('list_invites'), await answers('list_invites_v2')]).toEqual(now);
  }, 60_000);
});

describe('the memory-only migrations on a server that is in use', () => {
  it.each([
    {
      name: '0036 and everything after it end no transaction that reads principals and then memories',
      from: '0036_memory_only',
      undo: `${UNDO_0038}
    drop table access_rule_hits, memory_access, access_rules, invites;
    alter table memories drop column access_keys cascade, drop column shared_at;
    alter table principals drop column person_principal_id;`,
      table: 'memories',
    },
    {
      name: '0038 and everything after it end no transaction that reads loop_settings and then chunks',
      from: '0038_chunk_access_keys',
      undo: UNDO_FROM_0038,
      table: 'chunks',
    },
    {
      name: '0044 and everything after it end no transaction that reads loop_settings and then the rules',
      from: '0044_access_down',
      undo: UNDO_0044,
      table: 'access_rule_hits',
    },
    {
      name: '0044 and everything after it end no transaction that reads loop_settings and then memories',
      from: '0044_access_down',
      undo: UNDO_0044,
      table: 'memories',
    },
    {
      name: '0043 and everything after it end no transaction that reads loop_settings and then workspaces',
      from: '0043_agent_messages',
      undo: `${UNDO_0043}${UNDO_0044}`,
      table: 'workspaces',
    },
    {
      // As open_invite() and use_invite() do for whoever opens a link (sql/380-invites.sql).
      name: '0043 and everything after it end no transaction that reads invites and then workspaces',
      from: '0043_agent_messages',
      undo: `${UNDO_0043}${UNDO_0044}`,
      first: 'select count(*) from invites',
      table: 'workspaces',
    },
  ])(
    '$name',
    async ({ from, undo, first = 'select loop_agent_id()', table }) => {
      await backToBefore(from, undo);
      const requests = database.connect('admin').$client;
      const loop = await requests.reserve();
      const writer = await requests.reserve();
      try {
        // `first` is what withLoop runs first: it holds loop_settings and principals from here to its
        // commit.
        await loop`begin`;
        await loop`select set_config('app.workspace_id', gen_random_uuid()::text, true)`;
        await loop.unsafe(first);
        const [me] = await loop`select pg_backend_pid() as pid`;
        // Holds the deploy at workspaces, so that the loop asks for the table before the deploy asks
        // for what the loop holds: the side that waited longer looks for a deadlock first, and is the
        // one ended.
        await writer`begin`;
        await writer`update workspaces set name = name where false`;

        const deploy = runMigrations(database.url);
        deploy.catch(() => {}); // awaited below
        await until(async () => (await waitedFor()).length > 0);
        const read = loop.unsafe(`select count(*)::int as n from ${table}`).then(
          (rows) => rows[0]?.n,
          (error) => error.code,
        );
        await Promise.race([
          read,
          until(async () => (await waitedFor()).includes(`${me?.pid} ${table}`)),
        ]);
        await writer`commit`;

        expect(await read).toBe(0);
        await loop`commit`;
        await deploy;
      } finally {
        loop.release();
        writer.release();
      }
      const added = await admin`
      select table_name || '.' || column_name as name from information_schema.columns
       where (table_name, column_name) in (('memories', 'access_keys'), ('chunks', 'access_keys'),
                                           ('principals', 'person_principal_id'),
                                           ('loop_settings', 'endpoint_failed_at'))
       order by 1`;
      expect(added.map((row) => row.name)).toEqual([
        'chunks.access_keys',
        'loop_settings.endpoint_failed_at',
        'memories.access_keys',
        'principals.person_principal_id',
      ]);
    },
    60_000,
  );

  // Ending no request is half of it. While people save all the time, one of them always holds memories
  // and comes to workspaces next. A deploy that already held workspaces when it came to memories gave up
  // every try, and never finished. So this one gets a single try, and the saves go on until the
  // migrations are in.
  it.each([
    { from: '0049_agent_talks', undo: UNDO_0049 },
    { from: '0048_capture_settings', undo: UNDO_0048 },
    { from: '0044_access_down', undo: UNDO_0044 },
    { from: '0043_agent_messages', undo: `${UNDO_0043}${UNDO_0044}` },
    { from: '0038_chunk_access_keys', undo: UNDO_FROM_0038 },
  ])(
    '$from and everything after it get their tables between saves that never stop',
    async ({ from, undo }) => {
      const applied = async () => {
        const [row] = await admin`select count(*)::int as n from drizzle.__drizzle_migrations`;
        return row?.n as number;
      };
      const all = await applied();
      await backToBefore(from, undo);
      const requests = database.connect('admin').$client;
      let stop = false;
      const ended: string[] = [];
      const saves = Array.from({ length: 4 }, async () => {
        while (!stop) {
          await requests
            .begin(async (tx) => {
              await tx`update memories set status = status where false`;
              await tx`select pg_sleep(0.01)`;
              await tx`select count(*) from workspaces`;
            })
            .catch((error) => ended.push(error.code));
        }
      });
      try {
        let over = false;
        const deploy = runMigrations(database.url, { ...LOCK_SCHEDULE, attempts: 1 }).finally(
          () => {
            over = true;
          },
        );
        deploy.catch(() => {}); // awaited below
        await until(async () => over || (await applied()) === all);
        stop = true;
        await deploy;
      } finally {
        stop = true;
        await Promise.all(saves);
      }
      expect(ended).toEqual([]);
      expect(await applied()).toBe(all);
    },
    60_000,
  );

  // The other way round: a request that holds the rules' verdicts and then asks for loop_settings,
  // which 0044 took. Had 0045 waited for access_rule_hits as long as lock_timeout, or tried again
  // while it held loop_settings, the request would wait past the 1 s after which Postgres looks for
  // a deadlock, and be the one ended.
  it('0045 gives up the step at once when the rules are in use, and ends no transaction', async () => {
    await backToBefore('0044_access_down', UNDO_0044);
    const requests = database.connect('admin').$client;
    const holder = await requests.reserve();
    const request = await requests.reserve();
    try {
      // Holds the deploy at loop_settings, so that the request asks for it while the deploy waits.
      await holder`begin`;
      await holder`select count(*) from loop_settings`;
      await request`begin`;
      await request`select count(*) from access_rule_hits`;
      const [me] = await request`select pg_backend_pid() as pid`;

      const deploy = runMigrations(database.url);
      deploy.catch(() => {}); // awaited below
      await until(async () => (await waitedFor()).some((lock) => lock.endsWith(' loop_settings')));
      const read = request.unsafe('select count(*)::int as n from loop_settings').then(
        (rows) => rows[0]?.n,
        (error) => error.code,
      );
      await Promise.race([
        read,
        until(async () => (await waitedFor()).includes(`${me?.pid} loop_settings`)),
      ]);
      await holder`commit`;

      expect(await read).toBe(0);
      await request`commit`;
      await deploy;
    } finally {
      holder.release();
      request.release();
    }
    const added = await admin`
      select table_name || '.' || column_name as name from information_schema.columns
       where (table_name, column_name) in (('loop_settings', 'access_down_since'),
                                           ('access_rule_hits', 'unsure'),
                                           ('access_rules', 'walked_at'))
       order by 1`;
    expect(added.map((row) => row.name)).toEqual([
      'access_rule_hits.unsure',
      'access_rules.walked_at',
      'loop_settings.access_down_since',
    ]);
  }, 60_000);

  // 0043 adds a column to workspaces, which needs the table to itself. With a weaker lock on it from
  // 0038's block, the deploy held chunks while it waited there for this request to end. 0048 and the
  // migrations of the talks between agents (DEV-33588) change workspaces as well: with 0044 to 0047
  // before them in one deploy, that held memories. Those of the talks come to the sessions after the
  // messages, and with 0048 before them they hold workspaces by then, which every request reads.
  it.each([
    { from: '0038_chunk_access_keys', undo: UNDO_FROM_0038, reads: 'workspaces', asks: 'chunks' },
    { from: '0044_access_down', undo: UNDO_0044, reads: 'workspaces', asks: 'memories' },
    {
      from: '0048_capture_settings',
      undo: UNDO_0048,
      reads: 'agent_sessions',
      asks: 'workspaces',
    },
    { from: '0049_agent_talks', undo: UNDO_0049, reads: 'agent_sessions', asks: 'agent_messages' },
    { from: '0049_agent_talks', undo: UNDO_0049, reads: 'workspaces', asks: 'agent_messages' },
    { from: '0049_agent_talks', undo: UNDO_0049, reads: 'agent_files', asks: 'workspaces' },
    { from: '0060_agent_addresses', undo: UNDO_0060, reads: 'agent_sessions', asks: 'workspaces' },
  ])(
    '$from and everything after it end no transaction that reads $reads and then $asks',
    async ({ from, undo, reads, asks }) => {
      await backToBefore(from, undo);
      const request = await database.connect('admin').$client.reserve();
      try {
        await request`begin`;
        await request.unsafe(`select count(*) from ${reads}`);
        const deploy = runMigrations(database.url);
        deploy.catch(() => {}); // awaited below
        await until(async () => (await waitedFor()).some((lock) => lock.endsWith(` ${reads}`)));
        // Past the second after which the deploy looks for a deadlock: from here on it is the request
        // that finds one, and is ended.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        const read = await request.unsafe(`select count(*)::int as n from ${asks}`).then(
          (rows) => rows[0]?.n,
          (error) => error.code,
        );
        expect(read).toBe(0);
        await request`commit`;
        await deploy;
      } finally {
        request.release();
      }
      const columns = await admin`
        select column_name as name from information_schema.columns
         where table_name = 'workspaces'
           and (column_name like 'agent_messages%' or column_name like 'capture_%s') order by 1`;
      expect(columns.map((row) => row.name)).toEqual([
        'agent_messages',
        'agent_messages_at',
        'capture_quiet_minutes',
        'capture_sessions',
      ]);
    },
    60_000,
  );
  // 0060 (DEV-34828) adds a column to agent_sessions, and its new table has foreign keys to workspaces
  // and principals, which keep writers out of those two. A request that wrote one of them and then
  // comes to agent_sessions meets the deploy the other way round.
  it.each(['principals', 'workspaces'])(
    '0060 ends no transaction that wrote %s and then reads agent_sessions',
    async (wrote) => {
      await backToBefore('0060_agent_addresses', UNDO_0060);
      const request = await database.connect('admin').$client.reserve();
      try {
        await request`begin`;
        await request.unsafe(`update ${wrote} set id = id where false`);
        const deploy = runMigrations(database.url);
        deploy.catch(() => {}); // awaited below
        await until(async () => (await waitedFor()).some((lock) => lock.endsWith(` ${wrote}`)));
        // Past the second after which the deploy looks for a deadlock.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        const read = await request`select count(*)::int as n from agent_sessions`.then(
          (rows) => rows[0]?.n,
          (error) => error.code,
        );
        expect(read).toBe(0);
        await request`commit`;
        await deploy;
      } finally {
        request.release();
      }
      const [made] = await admin`
        select to_regclass('agent_addresses') is not null as "table",
               exists (select 1 from information_schema.columns
                        where table_name = 'agent_sessions' and column_name = 'fixed') as "column",
               exists (select 1 from pg_trigger where tgname = 'principals_agent_address') as "trigger"`;
      expect(made).toEqual({ table: true, column: true, trigger: true });
    },
    60_000,
  );
  // 0062 (DEV-34829) makes two tables whose foreign keys keep writers out of workspaces and
  // agent_addresses for the moment it takes, and changes no table that is in use. It waits for the
  // first while it holds nothing a request can ask for, and no request writes an address and then
  // the workspace. A request that wrote one of the two and then reads the other is not ended.
  it.each([
    { wrote: 'workspaces', reads: 'agent_addresses' },
    { wrote: 'agent_addresses', reads: 'workspaces' },
    { wrote: 'agent_addresses', reads: 'agent_messages' },
  ])(
    '0062 ends no transaction that wrote $wrote and then reads $reads',
    async ({ wrote, reads }) => {
      await backToBefore('0062_agent_webhooks', UNDO_0062);
      const request = await database.connect('admin').$client.reserve();
      try {
        await request`begin`;
        await request.unsafe(`update ${wrote} set id = id where false`);
        const deploy = runMigrations(database.url);
        deploy.catch(() => {}); // awaited below
        await until(async () => (await waitedFor()).some((lock) => lock.endsWith(` ${wrote}`)));
        // Past the second after which the deploy looks for a deadlock.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        const read = await request.unsafe(`select count(*)::int as n from ${reads}`).then(
          (rows) => rows[0]?.n,
          (error) => error.code,
        );
        expect(read).toBe(0);
        await request`commit`;
        await deploy;
      } finally {
        request.release();
      }
      const [made] = await admin`
        select to_regclass('agent_webhooks') is not null and to_regclass('agent_wakes') is not null
                 as tables,
               exists (select 1 from pg_trigger where tgname = 'agent_messages_wake_answered')
                 as "trigger"`;
      expect(made).toEqual({ tables: true, trigger: true });
    },
    60_000,
  );
  // 0065 (DEV-34831) makes four tables whose foreign keys keep writers out of workspaces and
  // agent_addresses for the moment it takes, as 0062 does, and changes no table that is in use.
  it.each([
    { wrote: 'workspaces', reads: 'agent_addresses' },
    { wrote: 'agent_addresses', reads: 'workspaces' },
    { wrote: 'agent_addresses', reads: 'agent_wakes' },
  ])(
    '0065 ends no transaction that wrote $wrote and then reads $reads',
    async ({ wrote, reads }) => {
      await backToBefore('0065_agent_pools', UNDO_0065);
      const request = await database.connect('admin').$client.reserve();
      try {
        await request`begin`;
        await request.unsafe(`update ${wrote} set id = id where false`);
        const deploy = runMigrations(database.url);
        deploy.catch(() => {}); // awaited below
        await until(async () => (await waitedFor()).some((lock) => lock.endsWith(` ${wrote}`)));
        // Past the second after which the deploy looks for a deadlock.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        const read = await request.unsafe(`select count(*)::int as n from ${reads}`).then(
          (rows) => rows[0]?.n,
          (error) => error.code,
        );
        expect(read).toBe(0);
        await request`commit`;
        await deploy;
      } finally {
        request.release();
      }
      const [made] = await admin`
        select to_regclass('agent_pools') is not null and to_regclass('agent_pool_members') is not null
               and to_regclass('agent_pool_tasks') is not null
               and to_regclass('agent_pool_use') is not null as tables,
               exists (select 1 from pg_trigger where tgname = 'agent_wakes_pool_use')
               and exists (select 1 from pg_trigger where tgname = 'principals_agent_pool')
                 as triggers`;
      expect(made).toEqual({ tables: true, triggers: true });
    },
    60_000,
  );
});
