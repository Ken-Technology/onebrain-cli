// DEV-32584: a board is an editor at most, in the database too. A person who signed in from the
// board of a self-hosted server is the same principal as on the admin page, so the database cannot
// tell the two by who they are: withPrincipal and withUser say it (Caller.board, app.board), and
// every function that reads the caller's role answers for it (app_board and board_role,
// sql/01-settings.sql). Here: what an admin's, an editor's and a viewer's board get of a
// restricted folder, that nothing changes for any other caller, and that a board makes nothing
// which would act as its person without the limit.
import { randomUUID } from 'node:crypto';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  askAsPrincipal,
  type Caller,
  type Db,
  withPrincipal,
  withPrincipalReading,
  withUser,
} from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

type Role = 'admin' | 'editor' | 'viewer';
let database: TestDatabase;
let admin: Db; // the superuser: policies do not apply
let app: Db;
const people = {} as Record<Role, Caller>;
let vault: string; // a restricted folder
let open: string; // a folder everyone reads

const board = (caller: Caller): Caller => ({ ...caller, board: true });

/** The first row, or the SQLSTATE the database refused with. */
async function ask(caller: Caller, query: SQL): Promise<Record<string, unknown> | string> {
  try {
    return (await withPrincipal(app, caller, (tx) => tx.execute(query)))[0] ?? {};
  } catch (error) {
    return (error as { cause?: { code?: string } }).cause?.code ?? String(error);
  }
}

/** What the database itself says of the caller: its level at the root and on the two folders. */
const answers = (caller: Caller) =>
  ask(
    caller,
    sql`select node_access(null) as root, node_access(${open}::uuid) as open,
               node_access(${vault}::uuid) as vault, can_write(${vault}::uuid) as writes,
               can_manage(${vault}::uuid) as manages,
               ${vault}::uuid = any (readable_node_ids()) as listed,
               (select array_agg(path order by path) from nodes) as sees,
               (select level from node_facts(array[${vault}::uuid])) as facts,
               is_workspace_admin() as admin, is_admin_person() as person,
               access_rules_admin() as rules, folder_map_admin() as map`,
  );

const NO_ADMIN = { admin: false, person: false, rules: false, map: false };
const ALL = ['open', 'open/a.md', 'vault', 'vault/x.md'];
const SHUT = { vault: null, writes: false, manages: false, listed: false, facts: null };

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  people.admin = await seed(admin, 'team');
  const ws = people.admin.workspaceId;
  for (const role of ['editor', 'viewer'] as const) {
    const [person] = await admin.$client`
      insert into principals (kind, display_name, email)
      values ('user', ${role}, ${`${role}@test`}) returning id`;
    await admin.$client`
      insert into workspace_members (workspace_id, principal_id, role)
      values (${ws}, ${person?.id}, ${role})`;
    people[role] = { ...people.admin, principalId: person?.id, actsAs: person?.id, role };
  }
  const node = async (path: string, parent: string | null, access: string | null) => {
    const [row] = await admin.$client`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                         visibility, access, write_policy)
      values (${ws}, ${parent}, ${access ? 'folder' : 'file'}, ${path.split('/').at(-1) ?? path},
              ${path}, ${parent ? `{${parent}}` : '{}'}::uuid[], ${people.admin.principalId},
              'workspace', ${access}, ${access ? 'inherit' : null})
      returning id`;
    return row?.id as string;
  };
  open = await node('open', null, 'open');
  await node('open/a.md', open, null);
  vault = await node('vault', null, 'restricted');
  await node('vault/x.md', vault, null);
});
afterAll(() => database?.drop());

describe('a restricted folder', () => {
  it("is an admin's on the admin page, and shut to the same admin's board", async () => {
    expect(await answers(people.admin)).toEqual({
      root: 'manage',
      open: 'manage',
      vault: 'manage',
      writes: true,
      manages: true,
      listed: true,
      sees: ALL,
      facts: 'manage',
      admin: true,
      person: true,
      rules: true,
      map: true,
    });
    // An editor's answers, one for one: the next test's.
    expect(await answers(board(people.admin))).toEqual({
      root: 'edit',
      open: 'edit',
      ...SHUT,
      sees: ['open', 'open/a.md'],
      ...NO_ADMIN,
    });
    expect(await answers(board(people.admin))).toEqual(await answers(people.editor));
  });

  it("is shut to an editor's and a viewer's board as it is to them, and a viewer's board writes nothing", async () => {
    const editor = {
      root: 'edit',
      open: 'edit',
      ...SHUT,
      sees: ['open', 'open/a.md'],
      ...NO_ADMIN,
    };
    const viewer = { ...editor, root: 'view', open: 'view' };
    expect(await answers(people.editor)).toEqual(editor);
    expect(await answers(board(people.editor))).toEqual(editor);
    expect(await answers(people.viewer)).toEqual(viewer);
    expect(await answers(board(people.viewer))).toEqual(viewer);
  });

  it('opens to a board by a grant its person holds, as to any editor, and no further', async () => {
    const grant = (who: Caller, role: string) => admin.$client`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role, created_by)
      values (${who.workspaceId}, ${vault}, 'principal', ${who.principalId}, ${role},
              ${people.admin.principalId})`;
    await grant(people.viewer, 'view');
    await grant(people.admin, 'edit');
    try {
      expect(await answers(board(people.viewer))).toMatchObject({ vault: 'view', writes: false });
      // The admin's own grant counts for their board, their role does not.
      expect(await answers(board(people.admin))).toMatchObject({
        root: 'edit',
        vault: 'edit',
        manages: false,
        sees: ALL,
        ...NO_ADMIN,
      });
    } finally {
      await admin.$client`delete from grants where node_id = ${vault}`;
    }
  });

  it("stays shut to an admin's board that tries to open or change it", async () => {
    const mine = board(people.admin);
    const tries = {
      open: sql`update nodes set access = 'open' where id = ${vault}::uuid returning id`,
      gone: sql`delete from nodes where id = ${vault}::uuid returning id`,
      grant: sql`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role, created_by)
                 values (${mine.workspaceId}, ${vault}::uuid, 'principal', ${mine.principalId}, 'manage',
                         ${mine.principalId}) returning id`,
      inside: sql`select path from nodes where path = 'vault/x.md'`,
    };
    // The folder is no row for it: nothing to change, and a grant on it is refused.
    expect(await ask(mine, tries.open)).toEqual({});
    expect(await ask(mine, tries.gone)).toEqual({});
    expect(await ask(mine, tries.grant)).toBe('42501');
    expect(await ask(mine, tries.inside)).toEqual({});
    // A folder it does read is an editor's too: its settings are a manager's.
    const shut = sql`update nodes set access = 'restricted' where id = ${open}::uuid returning id`;
    expect(await ask(mine, shut)).toBe('OB403');
    expect(await ask(board(people.editor), shut)).toBe('OB403');
    const [row] = await admin.$client`select access from nodes where id = ${vault}`;
    expect(row?.access).toBe('restricted');
  });
});

describe('what an admin does', () => {
  it("is refused to an admin's board: members, the team's delete, the map, a link for someone", async () => {
    const mine = board(people.admin);
    const member = sql`insert into workspace_members (workspace_id, principal_id, role)
                       values (${mine.workspaceId}, ${randomUUID()}::uuid, 'admin')`;
    expect(await ask(mine, member)).toBe('42501');
    expect(await ask(mine, sql`select invite_member('new@test', 'admin', null)`)).toBe('OB403');
    expect(
      await ask(
        mine,
        sql`update workspace_members set role = 'viewer'
             where principal_id = ${people.editor.principalId}::uuid returning role`,
      ),
    ).toBe('42501');
    expect(
      await ask(
        mine,
        sql`delete from workspace_members where principal_id = ${people.viewer.principalId}::uuid`,
      ),
    ).toBe('OB403');
    expect(
      await ask(mine, sql`select forget_member_access(${people.viewer.principalId}::uuid)`),
    ).toBe('OB403');
    expect(await ask(mine, sql`select request_workspace_delete(${mine.workspaceId}::uuid)`)).toBe(
      'OB403',
    );
    expect(await ask(mine, sql`select revoke_workspace_key(${mine.workspaceId}::uuid)`)).toBe(
      'OB403',
    );
    // Nothing happened: the three members are who they were.
    const roles = await admin.$client`
      select role from workspace_members where workspace_id = ${mine.workspaceId} order by role`;
    expect(roles.map((row) => row.role)).toEqual(['admin', 'editor', 'viewer']);
  });

  it('makes no agent, no key, no link and no yes to an app as a board, of any role', async () => {
    const ws = people.admin.workspaceId;
    await admin.$client`
      insert into oauth_clients (client_id, name, redirect_uris)
      values ('https://app.test/client', 'An app', array['https://app.test/back'])
      on conflict do nothing`;
    for (const role of ['admin', 'editor', 'viewer'] as const) {
      const me = people[role];
      const [own] = await admin.$client`
        insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
        values ('agent', ${`${role}-machine`}, ${ws}, 'user', ${me.principalId}) returning id`;
      const right = sql`select agent_key_right(${own?.id}::uuid) as r`;
      const key = sql`insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes)
                      values (${ws}, ${own?.id}::uuid, ${randomUUID().slice(0, 12)}, 'hash', array['read'])`;
      const link = (kind: string) =>
        sql`select id from create_invite(${me.principalId}::uuid, ${kind}, ${randomUUID()})`;
      const yes = sql`select add_oauth_code('https://app.test/client', ${randomUUID()},
                        'https://app.test/back', 'challenge', array['read']) as id`;

      // As a board: nothing of it.
      expect(await ask(board(me), right), role).toEqual({ r: null });
      expect(await ask(board(me), key), role).toBe('OB403');
      expect(
        await ask(board(me), sql`select create_agent('by-a-board', ${me.principalId}::uuid)`),
      ).toBe('OB403');
      expect(await ask(board(me), link('connect')), role).toBe('OB403');
      expect(await ask(board(me), link('admin')), role).toBe('OB403');
      expect(await ask(board(me), yes), role).toEqual({ id: null });

      // As the person on any other way in: as it was.
      expect(await ask(me, right), role).toEqual({ r: 'create' });
      expect(await ask(me, link('connect')), role).toMatchObject({ id: expect.any(String) });
      expect(await ask(me, yes), role).toMatchObject({ id: expect.any(String) });
    }
    const made = await admin.$client`
      select count(*)::int as n from principals where display_name = 'by-a-board'`;
    expect(made[0]?.n).toBe(0);
  });

  it('makes no organization and no team as a board, and leaves none', async () => {
    const me = people.admin;
    const organization = (name: string) => sql`select create_organization(${name}) as id`;
    const team = (org: unknown, name: string) =>
      sql`select create_workspace(gen_random_uuid(), ${org}::uuid, ${name}, ${name}) as id`;
    const leave = sql`select outcome from leave_workspace()`;
    // The person owns this organization, so their role in it is not what refuses their board.
    const { id: mine } = (await ask(me, organization('by-a-person'))) as { id: string };
    expect(mine).toEqual(expect.any(String));
    const counted = async () =>
      (
        await admin.$client`
          select (select count(*) from organizations)::int as organizations,
                 (select count(*) from workspaces)::int as teams,
                 (select count(*) from workspace_members)::int as members`
      )[0];
    const before = await counted();
    for (const role of ['admin', 'editor'] as const) {
      const mark = board(people[role]);
      expect(await ask(mark, organization(`by-a-board-${role}`)), role).toBe('OB403');
      expect(await ask(mark, team(mine, `by-a-board-${role}`)), role).toBe('OB403');
      expect(await ask(mark, leave), role).toBe('OB403');
    }
    expect(await counted()).toEqual(before);
    // As the person on any other way in: as it was.
    const made = (await ask(me, team(mine, 'by-a-person'))) as { id: string };
    expect(made.id).toEqual(expect.any(String));
    expect(await ask(me, leave)).toEqual({ outcome: 'last_admin' });
    await admin.execute(sql`select delete_workspace_rows(${made.id}::uuid)`); // one team again
  });

  it("opens and decides no code of a board's sign-in as a board", async () => {
    const [device, user] = [randomUUID(), randomUUID()];
    await admin.execute(sql`select add_board_code(${device}, ${user})`);
    const opens = sql`select board_code_waits(${user}) as ok`;
    const says = (allow: boolean) => sql`select decide_board_code(${user}, ${allow}) as ok`;
    for (const role of ['admin', 'editor', 'viewer'] as const) {
      const mark = board(people[role]);
      for (const asked of [opens, says(true), says(false)]) {
        expect(await ask(mark, asked), role).toEqual({ ok: false });
      }
      // With no team named, as the page asks.
      const who = { principalId: mark.principalId, requestId: 'test', board: true as const };
      expect([...(await withUser(app, who, (tx) => tx.execute(says(true))))], role).toEqual([
        { ok: false },
      ]);
    }
    const code = sql`select principal_id as opened, decided_at as decided from board_codes
                      where user_hash = ${user}`;
    expect([...(await admin.execute(code))]).toEqual([{ opened: null, decided: null }]);
    // As the person on any other way in: as it was.
    expect(await ask(people.viewer, opens)).toEqual({ ok: true });
    expect(await ask(people.viewer, says(true))).toEqual({ ok: true });
    expect([...(await admin.execute(code))]).toEqual([
      { opened: people.viewer.principalId, decided: expect.any(String) },
    ]);
  });

  it('sets, reads and removes no wake webhook as a board, of any role, for its person’s own address neither', async () => {
    // A webhook goes on after the board's sign-in, and may carry the text of messages, which is
    // what the whole person may read (agent_webhook_right in sql/435-agent-webhooks.sql).
    const ws = people.admin.workspaceId;
    await admin.$client`update workspaces set agent_messages = true where id = ${ws}`;
    for (const role of ['admin', 'editor', 'viewer'] as const) {
      const me = people[role];
      const mine = sql`${me.principalId}::uuid`;
      const right = sql`select agent_webhook_right(${mine}) as r`;
      const id = randomUUID();
      const set = sql`select set_agent_webhook(${mine}, ${id}::uuid, '\\x01'::bytea, '\\x02'::bytea,
                                               true, null, null, true) as id`;
      const remove = sql`select remove_agent_webhook(${mine}) as gone`;
      await ask(me, sql`select set_agent_address(${mine}, ${`${role}-desk`})`);

      expect(await ask(board(me), right), role).toEqual({ r: null });
      expect(await ask(board(me), set), role).toBe('OB403');
      // As the person on any other way in, and then as their board again: it stays.
      expect(await ask(me, right), role).toEqual({ r: 'own' });
      expect(await ask(me, set), role).toEqual({ id });
      expect(await ask(board(me), set), role).toBe('OB403');
      expect(await ask(board(me), remove), role).toBe('OB403');
      expect(await ask(me, remove), role).toEqual({ gone: true });
    }
  });

  it('uses no link as a board, also one its person made before', async () => {
    const me = people.admin;
    const secret = randomUUID();
    await ask(me, sql`select id from create_invite(${me.principalId}::uuid, 'connect', ${secret})`);
    const use = sql`select id from use_invite(${secret}, 'connect')`;
    expect(await ask(board(me), use)).toEqual({});
    expect(await ask(me, use)).toMatchObject({ id: expect.any(String) });
  });

  it('makes, changes, pauses, removes and reads no pool of agents as a board, of any role, its person’s own neither', async () => {
    // A pool says who gets the work of an address, long after the board's sign-in is over
    // (agent_pool_right in sql/438-agent-pools.sql). A person may stand in a pool themselves, so
    // who may name the address (agent_address_right) lets their board through: each asks the mark.
    const ws = people.admin.workspaceId;
    await admin.$client`update workspaces set agent_messages = true where id = ${ws}`;
    for (const role of ['admin', 'editor', 'viewer'] as const) {
      const me = people[role];
      const mine = sql`${me.principalId}::uuid`;
      const pool = `${role}-pool`;
      const put = (name: string, paused: boolean | null) =>
        sql`select set_agent_pool_member(${name}, ${mine}, ${paused}::boolean) is not null as put`;
      const remove = sql`select remove_agent_pool_member(${pool}, ${mine}) as gone`;
      const busy = (until: SQL) => sql`select agent_pool_busy(${until}) is not null as busy`;
      const hour = sql`now() + interval '1 hour'`;
      const reads = sql`
        select (select count(*)::int from agent_pool_rows(null)) as rows,
               (select count(*)::int from agent_pools) as pools,
               (select count(*)::int from agent_pool_members) as members`;
      const NONE = { rows: 0, pools: 0, members: 0 };
      await ask(me, sql`select set_agent_address(${mine}, ${`${role}-mail`})`);

      expect(await ask(board(me), put(pool, null)), role).toBe('OB403');
      // As the person on any other way in, and then as their board again.
      expect(await ask(me, put(pool, null)), role).toEqual({ put: true });
      expect(await ask(me, reads), role).not.toMatchObject({ rows: 0 });
      expect(await ask(me, reads), role).not.toMatchObject({ pools: 0 });
      expect(await ask(board(me), reads), role).toEqual(NONE);
      const ids = sql`
        select p.id as pool, a.id as member
          from agent_pools p join agent_addresses n on n.id = p.id
          join agent_pool_members m on m.pool_id = p.id join agent_addresses a on a.id = m.member_id
         where n.address = ${pool}`;
      const [at] = await admin.execute<{ pool: string; member: string }>(ids);
      const right = sql`select agent_pool_right(${at?.pool}::uuid) as r`;
      expect(await ask(me, right), role).toEqual({ r: true });
      expect(await ask(board(me), right), role).toEqual({ r: false });
      // Nor by an id it has from elsewhere: which member is handed a message, and why one takes none.
      // Asked from another session of theirs, as nobody is handed what they send themselves.
      const asker = randomUUID();
      await admin.$client`
        insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                    job_id, harness, client_session)
        values (${asker}, ${ws}, ${asker.slice(0, 4)}, ${me.principalId}, ${me.principalId}, ${asker},
                ${asker}, 'claude-code', ${asker})`;
      const picked = sql`
        select count(*)::int as n
          from agent_pool_pick(${at?.pool}::uuid, ${asker}::uuid, true, false, '{}')`;
      const skip = sql`select agent_pool_skip(${at?.pool}::uuid, ${at?.member}::uuid) as why`;
      expect(await ask(me, picked), role).toEqual({ n: 1 });
      expect(await ask(board(me), picked), role).toEqual({ n: 0 });
      expect(await ask(me, skip), role).toEqual({ why: 'no_webhook' });
      expect(await ask(board(me), skip), role).toEqual({ why: 'gone' });

      for (const query of [put(pool, null), put(pool, true), put(`${pool}-2`, null), remove]) {
        expect(await ask(board(me), query), role).toBe('OB403');
      }
      expect(await ask(board(me), busy(hour)), role).toBe('OB403');
      // Nothing of that was done: the member is there, not paused and not busy.
      const [left] = await admin.execute(sql`
        select count(*)::int as n, count(m.paused_at)::int as paused, count(m.busy_until)::int as busy
          from agent_pool_members m where m.member_id = ${at?.member}::uuid`);
      expect(left, role).toEqual({ n: 1, paused: 0, busy: 0 });
      // Paused by its person, it stays paused for the board.
      expect(await ask(me, put(pool, true)), role).toEqual({ put: true });
      expect(await ask(board(me), put(pool, false)), role).toBe('OB403');
      expect(await ask(me, skip), role).toEqual({ why: 'paused' });
      expect(await ask(me, busy(hour)), role).toEqual({ busy: true });
      expect(await ask(board(me), busy(sql`null`)), role).toBe('OB403');
      expect(await ask(me, remove), role).toEqual({ gone: 'pool' });
    }
  });
});

it('changes how nobody signs in as a board, its person an admin or not', async () => {
  const editor = sql`${people.editor.principalId}::uuid`;
  const [email] = await admin.$client`
    select email from principals where id = ${people.editor.principalId}`;
  for (const statement of [
    sql`select link_github_account(${editor}, 7007, 'ed')::text as done`,
    sql`select set_member_email(${editor}, 'other@test')::text as done`,
    sql`select unlink_github_account(${editor})::text as done`,
    sql`select person_of_github_account(7007) as done`,
    sql`select answer_way_in('github', '7007', true)::text as done`,
    sql`select drop_my_way_in('github')::text as done`,
  ]) {
    expect(await ask(board(people.admin), statement)).toBe('OB403');
  }
  expect(
    await ask(board(people.admin), sql`select count(*)::int as n from member_github_accounts()`),
  ).toEqual({ n: 0 });
  // As the same admin on any other way in, and back as it was.
  expect(
    await ask(people.admin, sql`select link_github_account(${editor}, 7007, 'ed')::text as done`),
  ).toEqual({ done: 'false' });
  expect(
    await ask(people.admin, sql`select unlink_github_account(${editor})::text as done`),
  ).toEqual({ done: '' });
  const [after] = await admin.$client`
    select email from principals where id = ${people.editor.principalId}`;
  expect(after).toEqual(email);
});

describe('the mark', () => {
  const marked = sql`select app_board() as board, current_setting('app.board', true) as setting`;

  it('is set by every way a caller is scoped, for a board alone, and ends with its transaction', async () => {
    const mine = board(people.admin);
    const on = { board: true, setting: 'on' };
    expect(await ask(mine, marked)).toEqual(on);
    expect((await askAsPrincipal(app, mine, [marked]))[0]?.[0]).toEqual(on);
    expect(
      await withPrincipalReading(
        app,
        mine,
        (tx) => tx.execute(marked),
        async (_tx, found) => found[0],
      ),
    ).toEqual(on);
    const session = { principalId: mine.principalId, requestId: 'test' };
    const outside = (who: typeof session & { board?: true }) =>
      withUser(app, who, async (tx) => (await tx.execute(marked))[0]);
    expect(await outside({ ...session, board: true })).toEqual(on);

    // Nothing of it is left on a connection: after a board's transaction on each of the pool's,
    // any other caller is no board on any of them.
    const each = <T>(run: () => Promise<T>) => Promise.all(Array.from({ length: 12 }, run));
    expect(
      new Set((await each(() => ask(mine, marked))).map((row) => JSON.stringify(row))),
    ).toEqual(new Set([JSON.stringify(on)]));
    for (const row of await each(() => ask(people.admin, marked))) {
      expect(row).toMatchObject({ board: false });
      expect(row).not.toMatchObject({ setting: 'on' });
    }
    for (const row of await each(() => askAsPrincipal(app, people.admin, [marked]))) {
      expect(row[0]?.[0]).toMatchObject({ board: false });
    }
    for (const row of await each(() => outside(session))) {
      expect(row).toMatchObject({ board: false });
    }
  });

  it("shows a board its teams with an editor's role at most", async () => {
    const roles = (who: { principalId: string; requestId: string; board?: true }) =>
      withUser(app, who, async (tx) =>
        (await tx.execute<{ role: string }>(sql`select role from my_workspaces()`)).map(
          (row) => row.role,
        ),
      );
    for (const [role, shown] of [
      ['admin', 'editor'],
      ['editor', 'editor'],
      ['viewer', 'viewer'],
    ] as const) {
      const who = { principalId: people[role].principalId, requestId: 'test' };
      expect(await roles(who)).toEqual([role]);
      expect(await roles({ ...who, board: true })).toEqual([shown]);
    }
  });

  it('is asked by every function that names the admin role, or the function is listed here with why not', async () => {
    const rows = await admin.$client<{ name: string; knows: boolean }[]>`
      select p.proname as name, p.prosrc ~ '\\m(app_board|board_role)\\(' as knows
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.prosrc like '%''admin''%'
       order by 1`;
    const names = (knows: boolean) => rows.filter((row) => row.knows === knows).map((r) => r.name);
    // Each reads the caller's role, or asks whether the caller is an admin. board_role is the rule.
    expect(names(true)).toEqual([
      'access_level',
      'access_rules_admin',
      'agent_webhook_right',
      'board_role',
      'create_workspace',
      'folder_map_admin',
      'is_admin_person',
      'is_workspace_admin',
      'leave_workspace',
      'lifecycle_check_admin',
      'node_access',
      'node_facts',
      'readable_node_ids', // how long to look for an admin's new files, never what they read (442)
      'readable_node_ids_now',
      'use_invite',
    ]);
    // A new name here is a function that gives an admin something: take the caller's role through
    // board_role, or refuse a board, unless it is one of these kinds.
    expect(names(false)).toEqual(Object.keys(NOT_THE_CALLER).sort());
  });

  it('is asked by every function of the API that changes who belongs to what, or the function is listed here with why not', async () => {
    const rows = await admin.$client<{ name: string; knows: boolean }[]>`
      select p.proname as name,
             p.prosrc ~ '\\m(app_board|is_workspace_admin)\\(' as knows
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and has_function_privilege('onebrain_app', p.oid, 'execute')
         and p.prosrc ~* '(insert\\s+into|update|delete\\s+from)\\s+(organization_members|workspace_members|group_members)\\M'
       order by 1`;
    const names = (knows: boolean) => rows.filter((row) => row.knows === knows).map((r) => r.name);
    // Each refuses a board, by itself or as no admin (is_workspace_admin).
    expect(names(true)).toEqual([
      'create_organization',
      'create_workspace',
      'forget_member_access',
      'invite_member',
      'leave_workspace',
    ]);
    expect(names(false)).toEqual(Object.keys(NO_MEMBER_OF_ITS_OWN).sort());
  });
});

/** The functions that change a membership and need not know a board, with why. */
const NO_MEMBER_OF_ITS_OWN = {
  delete_agent: "an agent's groups, which go with it; agent_key_right gives a board no agent",
};

/** The functions that name the admin role and need not know a board, with why. */
const NOT_THE_CALLER = {
  add_invite:
    'the role of the person a link is for; no role may run it, and create_invite refuses a board',
  agent_webhook_gives:
    'the role of whoever gave a wake webhook its address, asked by the worker and by triggers',
  digest_recipients: 'the admins a digest goes to, for the worker',
  explain_access: 'the role of the person an admin asks about, behind can_manage',
  github_link_ends: 'whether the admin who made a GitHub link runs the team a person is added to',
  may_change_ways_in: 'the teams of a person, behind is_workspace_admin, which refuses a board',
  open_invite: 'the role of the person a link is for, before anyone is known',
  readers_explained: 'the roles of the people who read a folder, behind can_manage',
  readers_of: 'the roles of the people who read a folder',
  set_agent_webhook: 'the word agent_webhook_right answers for the caller, which refuses a board',
  writers_of: 'the roles of the people who write a folder',
};
