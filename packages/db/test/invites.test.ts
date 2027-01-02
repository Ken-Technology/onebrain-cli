// DEV-32631: the one-time links at the database level (sql/380-invites.sql). Who may run which
// function, how long a link lives, that two uses at once give one winner, and what a removed
// person loses.
import { randomUUID } from 'node:crypto';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Caller, type Db, withPrincipal } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

let database: TestDatabase;
let admin: Db;
let app: Db;
let a: Caller; // the admin of workspace a
let ed: Caller; // an editor of a
let agent: Caller; // an agent of a's admin
let b: Caller; // the admin of another workspace

/** The rows, or the SQLSTATE the database refused with. */
async function run(caller: Caller, query: SQL): Promise<Record<string, unknown>[] | string> {
  try {
    return [...(await withPrincipal(app, caller, (tx) => tx.execute(query)))];
  } catch (error) {
    return (error as { cause?: { code?: string } }).cause?.code ?? String(error);
  }
}
const create = (caller: Caller, who: Caller, kind = 'connect', hash: string = randomUUID()) =>
  run(caller, sql`select * from create_invite(${who.principalId}::uuid, ${kind}, ${hash})`);
const use = (caller: Caller, hash: string, kind = 'connect') =>
  run(caller, sql`select * from use_invite(${hash}, ${kind})`);
const open = async (hash: string, kind = 'connect') => [
  ...(await app.execute(sql`select * from open_invite(${hash}, ${kind})`)),
];
/** A link for `who` in workspace a: its hash. */
async function link(who: Caller, kind = 'connect'): Promise<string> {
  const hash = randomUUID();
  expect(await create(a, who, kind, hash)).toHaveLength(1);
  return hash;
}
const subjectOf = async (who: Caller) => {
  const [row] = await admin.$client`select subject from principals where id = ${who.principalId}`;
  return row?.subject as string | null;
};
async function person(name: string, role: 'admin' | 'editor' = 'editor'): Promise<Caller> {
  const [row] = await admin.$client`
    insert into principals (kind, display_name, email) values ('user', ${name}, ${`${name}@test`})
    returning id`;
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${a.workspaceId}, ${row?.id}, ${role})`;
  return { ...a, principalId: row?.id, actsAs: row?.id, role, displayName: name };
}

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  a = await seed(admin, 'a');
  b = await seed(admin, 'b');
  ed = await person('ed');
  const [key] = await admin.$client`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'bot', ${a.workspaceId}, 'user', ${a.principalId}) returning id`;
  agent = { ...a, kind: 'agent', principalId: key?.id, ownerPrincipalId: a.principalId };
});
afterAll(() => database?.drop());

describe('who may run what', () => {
  it('gives onebrain_app the functions a caller needs, and nobody else any', async () => {
    const rows = await admin.$client`
      select p.proname as name, has_function_privilege('public', p.oid, 'execute') as open,
             has_function_privilege('onebrain_app', p.oid, 'execute') as app,
             has_function_privilege('onebrain_worker', p.oid, 'execute') as worker,
             has_function_privilege('onebrain_loop', p.oid, 'execute') as loop
        from pg_proc p
       where p.proname in ('add_invite', 'create_invite', 'list_invites', 'list_invites_v2',
                           'revoke_invite', 'open_invite', 'use_invite', 'create_device_agent', 'revoke_own_key',
                           'create_decide_link', 'person_machine', 'decide_session_start',
                           'decide_session')
       order by 1`;
    const only = (name: string, forApp = true) => ({
      name,
      open: false,
      app: forApp,
      worker: false,
      loop: false,
    });
    expect(rows.map((row) => ({ ...row }))).toEqual([
      only('add_invite', false), // it checks no caller: for the server's own command
      only('create_decide_link'),
      only('create_device_agent'),
      only('create_invite'),
      only('decide_session'),
      only('decide_session_start'),
      only('list_invites'),
      only('list_invites_v2'),
      only('open_invite'),
      only('person_machine', false), // it checks no caller: for the functions here
      only('revoke_invite'),
      only('revoke_own_key'),
      only('use_invite'),
    ]);
  });

  it('lets an admin make a connect link for a member, a person one for themselves, an agent none', async () => {
    expect(await create(a, ed)).toHaveLength(1);
    expect(await create(ed, ed)).toHaveLength(1);
    expect(await create(ed, a)).toBe('OB403');
    expect(await create(agent, ed)).toBe('OB403');
    expect(await create(agent, a)).toBe('OB403');
    expect(await create(agent, agent)).toBe('P0002'); // an agent is no member
    expect(await create(a, b)).toBe('P0002'); // nor is a person of another workspace
  });

  it('lets an admin make a page link for themselves only', async () => {
    expect(await create(a, a, 'page')).toHaveLength(1);
    expect(await create(a, ed, 'page')).toBe('OB403');
    expect(await create(ed, ed, 'page')).toBe('P0002');
    expect(await create(agent, a, 'page')).toBe('OB403');
  });

  it('shows and revokes links for an admin of the workspace only', async () => {
    const hash = await link(ed);
    const [row] = await admin.$client`select id from invites where secret_hash = ${hash}`;
    const list = sql`select id from list_invites_v2()`;
    const before = sql`select id from list_invites()`; // the release before's
    const revoke = sql`select revoke_invite(${row?.id}::uuid) as ok`;
    expect(await run(a, list)).toContainEqual({ id: row?.id });
    expect(await run(a, before)).toEqual(await run(a, list));
    for (const either of [list, before]) expect(await run(b, either)).toEqual([]);
    expect(await run(b, revoke)).toEqual([{ ok: false }]);
    for (const caller of [ed, agent]) {
      for (const either of [list, before]) expect(await run(caller, either)).toEqual([]);
      expect(await run(caller, revoke)).toBe('OB403');
    }
    expect(await run(a, revoke)).toEqual([{ ok: true }]);
    expect(await run(a, revoke)).toEqual([{ ok: false }]); // it is not open any more
    expect(await open(hash)).toEqual([]);
  });
});

describe('a link', () => {
  it('lives 7 days to connect and 15 minutes for the page', async () => {
    for (const [who, kind, seconds] of [
      [ed, 'connect', 7 * 86_400],
      [a, 'page', 15 * 60],
    ] as const) {
      const hash = await link(who, kind);
      const [row] = await admin.$client`
        select extract(epoch from expires_at - created_at)::int as life
          from invites where secret_hash = ${hash}`;
      expect(row?.life).toBe(seconds);
    }
  });

  it('works once, for its own person and kind, also when two use it at once', async () => {
    const hash = await link(ed);
    expect(await open(hash)).toEqual([{ principal_id: ed.principalId, workspace_slug: 'a' }]);
    expect(await open(hash, 'page')).toEqual([]);
    expect(await use(ed, hash, 'page')).toEqual([]);
    expect(await use(a, hash)).toEqual([]);
    const both = await Promise.all([use(ed, hash), use(ed, hash)]);
    expect(both.map((rows) => rows.length).sort()).toEqual([0, 1]);
    expect(await open(hash)).toEqual([]);
    expect(await use(ed, hash)).toEqual([]);
  });

  it('is over once it ended, its person left, or an admin it signs in is one no more', async () => {
    const ended = await link(ed);
    await admin.$client`update invites set expires_at = now() where secret_hash = ${ended}`;
    const gone = await person('gone');
    const left = await link(gone);
    await admin.$client`delete from workspace_members where principal_id = ${gone.principalId}`;
    const boss = await person('boss', 'admin');
    const hash = randomUUID();
    expect(await create(boss, boss, 'page', hash)).toHaveLength(1);
    await admin.$client`
      update workspace_members set role = 'editor' where principal_id = ${boss.principalId}`;
    for (const [who, dead, kind] of [
      [ed, ended, 'connect'],
      [gone, left, 'connect'],
      [boss, hash, 'page'],
    ] as const) {
      expect(await open(dead, kind)).toEqual([]);
      expect(await use(who, dead, kind)).toEqual([]);
    }
  });

  // The press holds its transaction open while the demotion asks for the row, so the order is
  // fixed: without the lock the demotion goes through at once.
  it('makes a demotion wait for a press under way', async () => {
    const boss = await person('pressing', 'admin');
    const hash = randomUUID();
    expect(await create(boss, boss, 'page', hash)).toHaveLength(1);
    const demote = (wait: string) =>
      admin.$client
        .begin(async (tx) => {
          await tx`select set_config('lock_timeout', ${wait}, true)`;
          await tx`
            update workspace_members set role = 'editor' where principal_id = ${boss.principalId}`;
        })
        .then(
          () => 'demoted',
          (error) => error.code,
        );
    await withPrincipal(app, boss, async (tx) => {
      expect(await tx.execute(sql`select id from use_invite(${hash}, 'page')`)).toHaveLength(1);
      expect(await demote('100ms')).toBe('55P03'); // lock_not_available
    });
    expect(await demote('0')).toBe('demoted');
  });

  it('binds a person with no subject to local:<uuid>, which a verified email may claim later', async () => {
    const claim = async (email: string, subject: string) =>
      (
        await app.execute<{ id: string | null }>(
          sql`select claim_principal(${email}, ${subject}) as id`,
        )
      )[0]?.id;
    const kim = await person('kim');
    await use(kim, await link(kim));
    const local = await subjectOf(kim);
    expect(local).toMatch(/^local:[0-9a-f-]{36}$/);
    await use(kim, await link(kim));
    expect(await subjectOf(kim)).toBe(local); // the first use only
    // An issuer is switched on: the same email moves the person over, once.
    expect(await claim('other@test', 'issuer|kim')).toBeNull();
    expect(await claim('kim@test', 'issuer|kim')).toBe(kim.principalId);
    expect(await claim('kim@test', 'issuer|second')).toBeNull();
    expect(await subjectOf(kim)).toBe('issuer|kim');
    await use(kim, await link(kim));
    expect(await subjectOf(kim)).toBe('issuer|kim');
  });
});

describe('the link of onebrain page', () => {
  /** A machine of `who` with a live key, and a decide link made with it: the key's id and its hash. */
  async function machine(who: Caller) {
    const [made] = await admin.$client`
      with bot as (
        insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
        values ('agent', ${`pc-${randomUUID()}`}, ${a.workspaceId}, 'user', ${who.principalId})
        returning id)
      insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes)
      select ${a.workspaceId}, id, ${randomUUID()}, 'x', '{read,write}' from bot
      returning id, key_id, agent_principal_id as agent`;
    const { id, key_id, agent: bot } = made as Record<'id' | 'key_id' | 'agent', string>;
    const caller = { ...who, kind: 'agent', principalId: bot, ownerPrincipalId: who.principalId };
    const hash = randomUUID();
    const link = sql`select id from create_decide_link(${key_id}, ${hash})`;
    expect(await run(caller as Caller, link)).toHaveLength(1);
    return { key: id, hash };
  }

  // Removing a member ends their keys too, so this is the second lock: the key here stays live.
  it('is for no key whose person is not in the workspace', async () => {
    const sam = await person('sam');
    const { key } = await machine(sam);
    const opens = () => admin.$client`
      select m.principal_id as person from agent_keys k cross join lateral person_machine(k.id) m
       where k.id = ${key} and k.revoked_at is null`;
    expect([...(await opens())]).toEqual([{ person: sam.principalId }]);
    await admin.$client`delete from workspace_members where principal_id = ${sam.principalId}`;
    const [row] = await admin.$client`select revoked_at from agent_keys where id = ${key}`;
    expect(row?.revoked_at).toBeNull();
    expect([...(await opens())]).toEqual([]);
  });

  // use_invite takes no link of anybody else either, and comes first: this is the second lock.
  it('starts a session for its own person alone', async () => {
    const [kit, ada] = [await person('kit'), await person('ada')];
    for (const who of [kit, ada]) {
      await admin.$client`
        update principals set subject = ${`s-${who.displayName}`} where id = ${who.principalId}`;
    }
    const { hash } = await machine(kit);
    const start = (who: Caller) =>
      run(
        who,
        sql`select ends is not null as started
              from decide_session_start(${`s-${who.displayName}`}, ${randomUUID()}, null, ${hash})`,
      );
    expect(await start(ada)).toEqual([]);
    expect(await start(kit)).toEqual([{ started: true }]);
  });
});

describe('a device', () => {
  it('takes the first free name, and only a member gets one, for themselves', async () => {
    const add = (caller: Caller) =>
      run(caller, sql`select name from create_device_agent('ed@mac')`);
    expect(await add(ed)).toEqual([{ name: 'ed@mac' }]);
    expect(await Promise.all([add(ed), add(ed)])).toEqual(
      expect.arrayContaining([[{ name: 'ed@mac-2' }], [{ name: 'ed@mac-3' }]]),
    );
    expect(await add(agent)).toBe('22023');
    const [row] = await admin.$client`
      select owner_kind, owner_principal_id as owner from principals where display_name = 'ed@mac'`;
    expect({ ...row }).toEqual({ owner_kind: 'user', owner: ed.principalId });
  });

  it('revokes its own key and no other', async () => {
    await admin.$client`
      insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes)
      values (${a.workspaceId}, ${agent.principalId}, 'ownKey000001', 'x', '{read}')`;
    const revoke = sql`select revoke_own_key('ownKey000001') is not null as ok`;
    expect(await run(ed, revoke)).toEqual([{ ok: false }]);
    expect(await run(a, revoke)).toEqual([{ ok: false }]);
    expect(await run(agent, revoke)).toEqual([{ ok: true }]);
    expect(await run(agent, revoke)).toEqual([{ ok: false }]);
  });
});

describe('a person removed from the workspace', () => {
  const session = async (who: Caller) => {
    const [row] = await admin.$client`
      insert into web_sessions (principal_id, subject, token_hash, start_hash, expires_at)
      values (${who.principalId}, 's', ${randomUUID()}, ${randomUUID()}, now() + interval '1 day')
      returning id`;
    await admin.$client`
      insert into web_session_credentials (session_id, secret_hash, expires_at)
      values (${row?.id}, ${randomUUID()}, now() + interval '5 minutes')`;
  };
  const live = async (who: Caller) => {
    const [row] = await admin.$client`
      select (select count(*)::int from invites
               where principal_id = ${who.principalId} and revoked_at is null) as links,
             (select count(*)::int from web_sessions
               where principal_id = ${who.principalId} and revoked_at is null) as sessions,
             (select count(*)::int from web_session_credentials c
                join web_sessions s on s.id = c.session_id
               where s.principal_id = ${who.principalId}) as bearers`;
    return { ...row };
  };

  it('loses the open links and the web sessions, and an admin reaches only their own members', async () => {
    const lee = await person('lee');
    await link(lee);
    await session(lee);
    await session(b);
    const forget = (who: Caller) => sql`select forget_member_access(${who.principalId}::uuid)`;
    expect(await run(ed, forget(lee))).toBe('OB403');
    expect(await run(a, forget(b))).toHaveLength(1); // no member of a: nothing of theirs ends
    expect(await live(b)).toEqual({ links: 0, sessions: 1, bearers: 1 });
    expect(await live(lee)).toEqual({ links: 1, sessions: 1, bearers: 1 });
    expect(await run(a, forget(lee))).toHaveLength(1);
    expect(await live(lee)).toEqual({ links: 0, sessions: 0, bearers: 0 });
  });

  it('loses the open links on leaving too', async () => {
    const max = await person('max');
    await link(max);
    expect(await run(max, sql`select outcome from leave_workspace()`)).toEqual([
      { outcome: 'left' },
    ]);
    expect(await live(max)).toMatchObject({ links: 0 });
  });
});
