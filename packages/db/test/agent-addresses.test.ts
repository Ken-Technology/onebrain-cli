// DEV-34828: the fixed address of an agent or a person, as the database holds it
// (sql/434-agent-addresses.sql). The rule for a name, who may give one, the session behind it, and
// what happens to it when its agent's person changes, when the agent is deleted and when its owner or
// the person leaves. And from a security review: the session is closed by the
// keys of its agent and by no call, the address goes with the last key, and a name that was somebody's
// goes to another owner by a workspace admin alone.
// The SDK's own copy of the rule, by its file: this package does not depend on the SDK.

import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FIXED_ADDRESS_RULE,
  isFixedAddress,
  RANDOM_ADDRESS,
  RESERVED_NAMES,
  RESERVED_STARTS,
} from '../../sdk/src/address.ts';
import { type Caller, type Db, type Tx, withPrincipal } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const DENIED = '42501';
const FORBIDDEN = 'OB403';
const TAKEN = '23505';
const NO_NAME = '22023';
const WAS_ANOTHERS = '42939'; // reserved_name

let database: TestDatabase;
let admin: Db;
let app: Db;
let alice: Caller; // the admin of workspace a, a person
let bob: Caller; // an editor of a
let carol: Caller; // the admin of another workspace

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  alice = await seed(admin, 'addr-a');
  carol = await seed(admin, 'addr-c');
  const [user] = await admin.$client`
    insert into principals (kind, display_name, email) values ('user', 'Bob', 'bob@addr-a.test')
    returning id`;
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${alice.workspaceId}, ${user?.id}, 'editor')`;
  bob = { ...alice, principalId: user?.id, actsAs: user?.id, role: 'editor', displayName: 'Bob' };
  await admin.$client`update workspaces set agent_messages = true
                       where id in (${alice.workspaceId}, ${carol.workspaceId})`;
});
afterAll(() => database?.drop());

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
/**
 * Waits until that many statements of this database wait for a lock. By pg_locks alone, which every
 * role reads: an admin that is no superuser sees no wait in pg_stat_activity. A wait for a row has no
 * database of its own, so it counts by a backend that holds something in this one.
 */
const lockWaits = (many: number) =>
  expect
    .poll(
      async () =>
        (
          await admin.$client`
            with here as (select oid from pg_database where datname = current_database())
            select count(*)::int as n from pg_locks w
             where not w.granted
               and w.pid in (select l.pid from pg_locks l where l.database = (select oid from here))`
        )[0]?.n,
      { timeout: 10_000, interval: 20 },
    )
    .toBe(many);

let keys = 0;
/** One more key of an agent: for one folder with `prefix`, else one that opens everything. Its id. */
const keyFor = async (of: Caller, prefix: string | null = null): Promise<string> => {
  keys += 1;
  const [row] = await admin.$client`
    insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes, path_prefix)
    values (${of.workspaceId}, ${of.principalId}, ${`key-${keys}`}, 'x', array['read', 'remember'],
            ${prefix})
    returning id`;
  return row?.id as string;
};
const revoke = (id: string) =>
  admin.$client`update agent_keys set revoked_at = now() where id = ${id}`;

let agents = 0;
/**
 * An agent of the workspace of `of`: `owner`'s own, or the workspace's with `person` to answer for it.
 * With a key that opens everything, as an agent that calls has, unless `key` says another or none.
 */
const agent = async (
  of: Caller,
  owner: Caller | null,
  person: Caller | null = null,
  key: 'all' | 'folder' | 'none' = 'all',
) => {
  agents += 1;
  const name = `agent-${agents}`;
  const [row] = await admin.$client`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id,
                            person_principal_id)
    values ('agent', ${name}, ${of.workspaceId}, ${owner ? 'user' : 'workspace'},
            ${owner?.principalId ?? null}, ${person?.principalId ?? null})
    returning id`;
  const principalId = row?.id as string;
  if (key !== 'none') await keyFor({ ...of, principalId }, key === 'folder' ? '/help' : null);
  return {
    ...of,
    kind: 'agent' as const,
    principalId,
    displayName: name,
    role: owner ? of.role : null,
    ownerPrincipalId: owner?.principalId ?? null,
    actsAs: owner?.principalId ?? principalId,
  } satisfies Caller;
};
const setAddress = (by: Caller, of: Caller, address: string | null) =>
  as(by, (tx) =>
    tx.execute<{ address: string | null }>(
      sql`select set_agent_address(${of.principalId}::uuid, ${address}::text) as address`,
    ),
  ).then(([row]) => row?.address ?? null);

type Session = {
  id: string;
  address: string;
  personId: string;
  principalId: string;
  harness: string;
  state: string;
  fixed: boolean;
  limited: boolean;
  never: boolean;
};
/** The session an address names now, and every session of a workspace, read as the superuser. */
const sessions = async (workspaceId: string) => [
  ...(await admin.$client<Session[]>`
      select id, address, person_id as "personId", principal_id as "principalId", harness, state,
             fixed, limited, seen_at = started_at as never
        from agent_sessions where workspace_id = ${workspaceId} order by started_at, id`),
];
const sessionOf = async (of: Caller): Promise<Session | undefined> => {
  const [row] = await admin.$client<Session[]>`
    select s.id, s.address, s.person_id as "personId", s.principal_id as "principalId", s.harness,
           s.state, s.fixed, s.limited, s.seen_at = s.started_at as never
      from agent_addresses a join agent_sessions s on s.id = a.session_id
     where a.principal_id = ${of.principalId} and a.workspace_id = ${of.workspaceId}`;
  return row;
};

const NAMES: [string, boolean][] = [
  ['help-bot', true],
  ['help-bot-2', true],
  ['a-b', true],
  ['reviewer', true],
  ['abcdefghabcdefghabcdefghabcdefgh', true], // 32
  ['abcdefghabcdefghabcdefghabcdefghi', false], // 33
  ['ab', false],
  ['k7f2', false], // a random address
  ['kenso', false], // 5 without a dash: shaped like one
  ['abcdef', false],
  ['abcdefg', true],
  ['k7f2.1', false],
  ['Help-Bot', false],
  ['help_bot', false],
  ['help--bot', false],
  ['-help', false],
  ['help-', false],
  ['9-lives', false],
  ['orchestrator', false],
  ['sub-agents', false],
  ['log', false],
  ['one-brain', false],
  ['onebrain', false],
  ['your-orchestrator', false],
  ['agent-of-yours', false],
  ['you-know', false],
  ['yourself', true], // a word of its own
  ['', false],
  // What reads as One Brain's own words, as everybody, as the user or as the log.
  ['orchestrator-1', false],
  ['orchestrators', false],
  ['sub-agents-2', false],
  ['sub-agent-x', false],
  ['one-brain-system', false],
  ['onebrain-notice', false],
  ['system-notice', false],
  ['systems', false],
  ['everyone', false],
  ['all', false],
  ['all-agents', false],
  ['user', false],
  ['my-user', false],
  ['the-user', false],
  ['log-1', false],
  ['log-2026', false],
  ['log-book', true],
  ['logbook', true],
  ['user-research', true],
  ['all-hands', true],
  ['the-orchestrator', true], // only what a name starts with is refused
  // A random address with more behind it.
  ['k7f2abc', false],
  ['k7f2abcdef', false],
  ['agent47', false],
  ['backend', true], // a word: no digit where a random address would have one
  ['backend2', true], // the digit comes after what a random address is long
  ['k7f2-abc', true], // with a dash it is a name
  ['help-b0t', true],
];

describe('the rule for a fixed address', () => {
  it('is the same in the database and in the SDK, which the command line reads', async () => {
    for (const [name, ok] of NAMES) {
      const [row] = await admin.execute<{ ok: boolean }>(
        sql`select agent_address_ok(${name}) as ok`,
      );
      expect([name, row?.ok], name).toEqual([name, ok]);
      expect([name, isFixedAddress(name)], name).toEqual([name, ok]);
    }
    const [nothing] = await admin.execute<{ ok: boolean }>(
      sql`select agent_address_ok(null) as ok`,
    );
    expect(nothing?.ok).toBe(false);
    expect(FIXED_ADDRESS_RULE).toContain('3 to 32');
  });

  it('has one list of what a name does not start with and may not be, in the database and in the SDK', () => {
    const file = readFileSync(new URL('../sql/434-agent-addresses.sql', import.meta.url), 'utf8');
    const listed = (before: string): string[] => {
      const at = file.indexOf(before);
      expect(at, before).toBeGreaterThan(-1);
      const list = /array\[([^\]]*)\]/.exec(file.slice(at))?.[1] ?? '';
      return [...list.matchAll(/'([^']*)'/g)].map(([, word]) => word as string);
    };
    expect(listed('starts_with(p_address, s)')).toEqual(RESERVED_STARTS);
    expect(listed('p_address <> all')).toEqual(RESERVED_NAMES);
    // Every one of them, and each start with more behind it, is refused by both.
    for (const name of [...RESERVED_STARTS, ...RESERVED_NAMES]) {
      expect([name, isFixedAddress(name)]).toEqual([name, false]);
    }
    for (const start of RESERVED_STARTS) {
      for (const name of [`${start}-bot`, `${start}s`, `${start}2`]) {
        expect([name, isFixedAddress(name)]).toEqual([name, false]);
      }
    }
  });

  it('admits no random address, whatever its letters, nor one with more behind it', () => {
    const letters = 'abcdefghjkmnpqrstuvwxyz23456789';
    for (let i = 0; i < 2000; i += 1) {
      const length = 4 + (i % 3);
      const address = Array.from(
        { length },
        (_, at) => letters[(i * 7 + at * 13 + i * at) % letters.length],
      ).join('');
      expect(RANDOM_ADDRESS.test(address), address).toBe(true);
      expect(isFixedAddress(address), address).toBe(false);
      // With a digit in it, it reads as a random address however much comes after it.
      if (/[2-9]/.test(address)) {
        expect(isFixedAddress(`${address}abc`), `${address}abc`).toBe(false);
      }
    }
  });
});

describe('giving an agent its address', () => {
  it('makes the session that holds its mail, before the agent ever called', async () => {
    const aide = await agent(alice, alice);
    expect(await setAddress(alice, aide, 'help-bot')).toBe('help-bot');
    const session = await sessionOf(aide);
    expect(session).toMatchObject({
      address: 'help-bot',
      personId: alice.principalId, // message_person() of an agent with an owner
      principalId: aide.principalId,
      harness: 'other',
      state: 'idle',
      fixed: true,
      limited: false,
      never: true,
    });
    // The same name again changes nothing.
    expect(await setAddress(alice, aide, 'help-bot')).toBe('help-bot');
    expect((await sessionOf(aide))?.id).toBe(session?.id);
  });

  it('is for its owner and for an admin, and for nobody else', async () => {
    const bobs = await agent(bob, bob);
    const team = await agent(alice, null);
    expect(await outcome(setAddress(bob, bobs, 'bobs-agent'))).toBe('ok'); // its owner
    expect(await outcome(setAddress(alice, bobs, 'bobs-helper'))).toBe('ok'); // an admin
    expect(await outcome(setAddress(bob, team, 'team-agent'))).toBe(FORBIDDEN); // no admin
    expect(await outcome(setAddress(alice, team, 'team-agent'))).toBe('ok');
    // An agent's own key gives no address, its own included.
    expect(await outcome(setAddress(bobs, bobs, 'by-itself'))).toBe(FORBIDDEN);
    // Nor somebody of another workspace: the agent is not there for them.
    expect(await outcome(setAddress(carol, bobs, 'from-outside'))).toBe(FORBIDDEN);
    expect((await sessionOf(bobs))?.address).toBe('bobs-helper');
  });

  it('refuses a name the rule refuses, and one that is taken', async () => {
    const one = await agent(alice, alice);
    const two = await agent(alice, alice);
    for (const name of ['k7f2', 'orchestrator', 'sub-agents', 'log', 'your-user', 'Help']) {
      expect([name, await outcome(setAddress(alice, one, name))]).toEqual([name, NO_NAME]);
    }
    expect(await setAddress(alice, one, 'reviewer-1')).toBe('reviewer-1');
    expect(await outcome(setAddress(alice, two, 'reviewer-1'))).toBe(TAKEN);
    // In another workspace the same name is free.
    const far = await agent(carol, carol);
    expect(await setAddress(carol, far, 'reviewer-1')).toBe('reviewer-1');
  });

  it('keeps the session and its mail under another name', async () => {
    const one = await agent(alice, alice);
    await setAddress(alice, one, 'first-name');
    const before = await sessionOf(one);
    expect(await setAddress(alice, one, 'second-name')).toBe('second-name');
    expect(await sessionOf(one)).toMatchObject({ id: before?.id, address: 'second-name' });
    // The old name is free at once.
    const two = await agent(alice, alice);
    expect(await setAddress(alice, two, 'first-name')).toBe('first-name');
  });

  it('takes it away: the session ends under a random address, and the name is free', async () => {
    const one = await agent(alice, alice);
    await setAddress(alice, one, 'short-lived');
    const before = await sessionOf(one);
    expect(await setAddress(alice, one, null)).toBeNull();
    expect(await sessionOf(one)).toBeUndefined();
    const [left] = (await sessions(alice.workspaceId)).filter(({ id }) => id === before?.id);
    expect(left).toMatchObject({ state: 'ended', fixed: false });
    expect(RANDOM_ADDRESS.test(left?.address ?? '')).toBe(true);
    expect(left?.address).toHaveLength(6);
    const two = await agent(alice, alice);
    expect(await setAddress(alice, two, 'short-lived')).toBe('short-lived');
    // Taking away what is not there is no error.
    expect(await setAddress(alice, one, null)).toBeNull();
  });

  it('starts closed for an agent that has a key for one folder', async () => {
    const one = await agent(alice, alice, null, 'folder');
    await setAddress(alice, one, 'one-folder');
    expect(await sessionOf(one)).toMatchObject({ limited: true });
    // Such a session is its own person's alone (agent_sessions_app).
    const read = (caller: Caller) =>
      as(caller, (tx) =>
        tx.execute(sql`select 1 from agent_sessions where address = 'one-folder'`),
      ).then((rows) => rows.length);
    expect(await read(alice)).toBe(1);
    expect(await read(bob)).toBe(0);
  });

  it('is refused while the workspace has messages off', async () => {
    const one = await agent(alice, alice);
    await admin.$client`update workspaces set agent_messages = false where id = ${alice.workspaceId}`;
    try {
      expect(await outcome(setAddress(alice, one, 'while-off'))).toBe(FORBIDDEN);
    } finally {
      await admin.$client`update workspaces set agent_messages = true where id = ${alice.workspaceId}`;
    }
  });
});

describe('giving a person their address', () => {
  it('makes a session of the person, for the clients that sign in as them', async () => {
    expect(await setAddress(bob, bob, 'bobs-claude')).toBe('bobs-claude');
    expect(await sessionOf(bob)).toMatchObject({
      address: 'bobs-claude',
      personId: bob.principalId,
      principalId: bob.principalId,
      harness: 'other',
      state: 'idle',
      fixed: true,
      limited: false,
      never: true,
    });
    // An agent of theirs has its own beside it.
    const bobs = await agent(bob, bob);
    expect(await setAddress(bob, bobs, 'bobs-codex')).toBe('bobs-codex');
    expect((await sessionOf(bob))?.address).toBe('bobs-claude');
    // A name is one in the workspace, whether an agent or a person has it.
    expect(await outcome(setAddress(bob, bobs, 'bobs-claude'))).toBe(TAKEN);
    expect(await outcome(setAddress(alice, alice, 'bobs-codex'))).toBe(TAKEN);
  });

  it('is for the person themselves and for an admin, and for nobody else', async () => {
    expect(await outcome(setAddress(bob, alice, 'alice-by-bob'))).toBe(FORBIDDEN); // no admin
    expect(await outcome(setAddress(alice, bob, 'bob-by-admin'))).toBe('ok');
    expect((await sessionOf(bob))?.address).toBe('bob-by-admin');
    // No agent's key names its owner, nor anybody.
    const bobs = await agent(bob, bob);
    expect(await outcome(setAddress(bobs, bob, 'bob-by-agent'))).toBe(FORBIDDEN);
    // Somebody of another workspace is no member here, and names nobody here: their admin neither.
    expect(await outcome(setAddress(carol, bob, 'bob-from-outside'))).toBe(FORBIDDEN);
    expect(
      await outcome(setAddress({ ...alice, workspaceId: carol.workspaceId }, alice, 'far-away')),
    ).toBe(FORBIDDEN);
    expect((await sessionOf(bob))?.address).toBe('bob-by-admin');
    // In their own workspace the same name is free, and it is another address.
    expect(await setAddress(carol, carol, 'bob-by-admin')).toBe('bob-by-admin');
    expect((await sessionOf(carol))?.personId).toBe(carol.principalId);
  });

  it('goes when the person leaves the workspace', async () => {
    const [user] = await admin.$client`
      insert into principals (kind, display_name, email) values ('user', 'Eve', 'eve@addr-a.test')
      returning id`;
    await admin.$client`
      insert into workspace_members (workspace_id, principal_id, role)
      values (${alice.workspaceId}, ${user?.id}, 'viewer')`;
    const eve: Caller = { ...bob, principalId: user?.id, actsAs: user?.id, role: 'viewer' };
    await setAddress(eve, eve, 'eves-claude');
    const before = await sessionOf(eve);
    await admin.$client`
      delete from workspace_members
       where workspace_id = ${alice.workspaceId} and principal_id = ${eve.principalId}`;
    expect(await sessionOf(eve)).toBeUndefined();
    const [left] = (await sessions(alice.workspaceId)).filter(({ id }) => id === before?.id);
    expect(left).toMatchObject({ state: 'ended', fixed: false });
    expect(await setAddress(alice, alice, 'eves-claude')).toBe('eves-claude');
  });
});

describe('the keys of an agent that has an address', () => {
  const closed = async (of: Caller) => (await sessionOf(of))?.limited;
  /** As the caller's own agents see it, and as everybody else's: how many sessions answer to the name. */
  const read = (caller: Caller, address: string) =>
    as(caller, (tx) =>
      tx.execute(sql`select 1 from agent_sessions where address = ${address}`),
    ).then((rows) => rows.length);

  it('close its session exactly while none of them opens everything, and no call does', async () => {
    const one = await agent(alice, alice, null, 'none');
    await setAddress(alice, one, 'by-its-keys');
    // No key yet: nothing could take what a teammate writes.
    expect(await closed(one)).toBe(true);
    const wide = await keyFor(one);
    expect(await closed(one)).toBe(false);
    const narrow = await keyFor(one, '/help');
    expect(await closed(one)).toBe(false);
    expect(await read(bob, 'by-its-keys')).toBe(1);
    // The agent's own call, with whichever key, is no way to change it: the API's role may write the
    // column of an ordinary session, and the domain writes it for none that is fixed (hookless.ts).
    await revoke(wide);
    expect(await closed(one)).toBe(true);
    expect(await read(bob, 'by-its-keys')).toBe(0);
    expect(await read(alice, 'by-its-keys')).toBe(1);
    await keyFor(one);
    expect(await closed(one)).toBe(false);
    // A key that turns into one for a folder, or back, counts as it is then.
    await admin.$client`update agent_keys set path_prefix = '/all' where agent_principal_id = ${one.principalId}`;
    expect(await closed(one)).toBe(true);
    await admin.$client`update agent_keys set path_prefix = null where id = ${narrow}`;
    expect(await closed(one)).toBe(false);
    // A person has no key for one folder.
    await setAddress(bob, bob, 'bob-by-keys');
    expect(await closed(bob)).toBe(false);
    await setAddress(bob, bob, null);
  });

  it('take the address with them when the last one is revoked', async () => {
    const one = await agent(bob, bob, null, 'none');
    const [first, second] = [await keyFor(one), await keyFor(one, '/help')];
    await setAddress(bob, one, 'last-key');
    const before = await sessionOf(one);
    await revoke(first);
    expect(await sessionOf(one)).toMatchObject({ id: before?.id, limited: true });
    await revoke(second);
    expect(await sessionOf(one)).toBeUndefined();
    const [left] = (await sessions(alice.workspaceId)).filter(({ id }) => id === before?.id);
    expect(left).toMatchObject({ state: 'ended', fixed: false });
    // A key made later has no address, and the name is its owner's to give again.
    await keyFor(one);
    expect(await sessionOf(one)).toBeUndefined();
    expect(await setAddress(bob, one, 'last-key')).toBe('last-key');
    expect((await sessionOf(one))?.id).not.toBe(before?.id);
  });
});

describe('a name that was somebody’s', () => {
  let dana: Caller; // another editor of a
  beforeAll(async () => {
    const [user] = await admin.$client`
      insert into principals (kind, display_name, email) values ('user', 'Dana', 'dana@addr-a.test')
      returning id`;
    await admin.$client`
      insert into workspace_members (workspace_id, principal_id, role)
      values (${alice.workspaceId}, ${user?.id}, 'editor')`;
    dana = { ...bob, principalId: user?.id, actsAs: user?.id, displayName: 'Dana' };
  });

  it('is its owner’s to take again, an admin’s to give, and nobody else’s', async () => {
    const [bobs, other, danas] = [
      await agent(bob, bob),
      await agent(bob, bob),
      await agent(dana, dana),
    ];
    await setAddress(bob, bobs, 'was-bobs');
    await setAddress(bob, bobs, null);
    // Dana takes it neither for her agent nor for herself.
    expect(await outcome(setAddress(dana, danas, 'was-bobs'))).toBe(WAS_ANOTHERS);
    expect(await outcome(setAddress(dana, dana, 'was-bobs'))).toBe(WAS_ANOTHERS);
    expect(await sessionOf(danas)).toBeUndefined();
    // Bob does, for another agent of his and for himself.
    expect(await setAddress(bob, other, 'was-bobs')).toBe('was-bobs');
    await setAddress(bob, other, null);
    expect(await setAddress(bob, bob, 'was-bobs')).toBe('was-bobs');
    await setAddress(bob, bob, null);
    // An admin gives it to Dana's agent. From then on it was Dana's.
    expect(await setAddress(alice, danas, 'was-bobs')).toBe('was-bobs');
    await setAddress(dana, danas, null);
    expect(await outcome(setAddress(bob, bobs, 'was-bobs'))).toBe(WAS_ANOTHERS);
    expect(await setAddress(dana, danas, 'was-bobs')).toBe('was-bobs');
  });

  it('is remembered however it became free: by another name, with its agent, with its last key', async () => {
    const danas = await agent(dana, dana);
    const renamed = await agent(bob, bob);
    await setAddress(bob, renamed, 'old-name');
    await setAddress(bob, renamed, 'new-name');
    expect(await outcome(setAddress(dana, danas, 'old-name'))).toBe(WAS_ANOTHERS);

    const deleted = await agent(bob, bob);
    await setAddress(bob, deleted, 'of-deleted');
    await as(bob, (tx) => tx.execute(sql`select delete_agent(${deleted.principalId}::uuid)`));
    expect(await outcome(setAddress(dana, danas, 'of-deleted'))).toBe(WAS_ANOTHERS);

    const keyless = await agent(bob, bob, null, 'none');
    const only = await keyFor(keyless);
    await setAddress(bob, keyless, 'of-keyless');
    await revoke(only);
    expect(await outcome(setAddress(dana, danas, 'of-keyless'))).toBe(WAS_ANOTHERS);
    // A name nobody had is anybody's, and a workspace agent's name is an admin's to give in any case.
    expect(await setAddress(dana, danas, 'never-held')).toBe('never-held');
    for (const name of ['old-name', 'of-deleted', 'of-keyless']) {
      expect(await setAddress(bob, renamed, name)).toBe(name);
    }
  });

  it('is not taken by somebody whose request waits while it is being freed', async () => {
    const danas = await agent(dana, dana);
    // Freed three ways: taken away, given up for another name, and gone with its agent.
    const ways: [string, (tx: Tx, of: Caller) => Promise<unknown>][] = [
      [
        'waits-freed',
        (tx, of) => tx.execute(sql`select set_agent_address(${of.principalId}, null)`),
      ],
      [
        'waits-renamed',
        (tx, of) => tx.execute(sql`select set_agent_address(${of.principalId}, 'waits-other')`),
      ],
      ['waits-deleted', (tx, of) => tx.execute(sql`select delete_agent(${of.principalId})`)],
    ];
    for (const [name, free] of ways) {
      const bobs = await agent(bob, bob);
      await setAddress(bob, bobs, name);
      let asked: Promise<string | undefined> = Promise.resolve('never asked');
      // Bob's transaction has freed the name and not committed yet when Dana asks for it.
      await as(bob, async (tx) => {
        await free(tx, bobs);
        asked = outcome(setAddress(dana, danas, name));
        await lockWaits(1);
      });
      expect([name, await asked]).toEqual([name, WAS_ANOTHERS]);
      expect((await sessionOf(danas))?.address).not.toBe(name);
    }
  });

  it('is in a table that no role reads or writes itself', async () => {
    const read = as(bob, (tx) => tx.execute(sql`select 1 from agent_address_past`));
    expect(await outcome(read)).toBe(DENIED);
    const write = as(alice, (tx) =>
      tx.execute(sql`delete from agent_address_past where workspace_id = ${alice.workspaceId}`),
    );
    expect(await outcome(write)).toBe(DENIED);
  });
});

describe('the locks of an address', () => {
  /** Whether another transaction could lock this row now. */
  const free = (table: 'agent_sessions' | 'agent_addresses', id: string) =>
    outcome(
      admin.$client.begin(
        (tx) => tx`select 1 from ${admin.$client(table)} where id = ${id} for update nowait`,
      ),
    );
  /** Runs `during` while a transaction of its own holds a row. */
  const holding = async (
    table: 'agent_addresses' | 'agent_keys',
    id: string,
    during: () => Promise<void>,
  ) =>
    admin.$client.begin(async (tx) => {
      await tx`select 1 from ${admin.$client(table)} where id = ${id} for update`;
      await during();
    });
  const addressOf = async (of: Caller) => {
    const [row] = await admin.$client`
      select a.id, a.session_id as session from agent_addresses a
       where a.principal_id = ${of.principalId}`;
    return row as unknown as { id: string; session: string };
  };

  // One order for all of them: the keys of the agent, its address, then its session. A delete that
  // took the session first and a key that took the address first could each wait for the other.
  it('are taken in one order by the delete of an agent: its address before its session', async () => {
    const one = await agent(alice, alice);
    await setAddress(alice, one, 'order-bot');
    const { id, session } = await addressOf(one);
    let deleted: Promise<unknown> = Promise.resolve();
    let sessionWas: string | undefined;
    await holding('agent_addresses', id, async () => {
      deleted = as(alice, (tx) => tx.execute(sql`select delete_agent(${one.principalId})`));
      await lockWaits(1);
      // It waits for the address, and holds nothing of the session yet.
      sessionWas = await free('agent_sessions', session);
    });
    await deleted;
    expect(sessionWas).toBe('ok');
    expect(await sessionOf(one)).toBeUndefined();
  });

  it('are taken in one order by the delete of an agent: its keys before its address', async () => {
    const one = await agent(alice, alice, null, 'none');
    const key = await keyFor(one);
    await setAddress(alice, one, 'order-bot-2');
    const { id } = await addressOf(one);
    let deleted: Promise<unknown> = Promise.resolve();
    let addressWas: string | undefined;
    // As a key that is being revoked holds its row, and then asks for the address.
    await holding('agent_keys', key, async () => {
      deleted = as(alice, (tx) => tx.execute(sql`select delete_agent(${one.principalId})`));
      await lockWaits(1);
      addressWas = await free('agent_addresses', id);
    });
    await deleted;
    expect(addressWas).toBe('ok');
    expect(await sessionOf(one)).toBeUndefined();
  });

  it('let an agent be deleted while its keys are revoked, many times, and neither is ended', async () => {
    const outcomes = new Set<string | undefined>();
    for (let round = 0; round < 15; round += 1) {
      const one = await agent(alice, alice, null, 'none');
      const keys = [await keyFor(one), await keyFor(one, '/help')];
      await setAddress(alice, one, `both-ways-${round}`);
      const ran = await Promise.all([
        outcome(as(alice, (tx) => tx.execute(sql`select delete_agent(${one.principalId})`))),
        ...keys.map((key) => outcome(revoke(key))),
      ]);
      for (const result of ran) outcomes.add(result);
      expect(await sessionOf(one)).toBeUndefined();
    }
    expect([...outcomes]).toEqual(['ok']); // no 40P01
  });
});

describe('what the API may do with the tables itself', () => {
  it('reads the addresses of its workspace, and writes none', async () => {
    const one = await agent(alice, alice);
    await setAddress(alice, one, 'read-only');
    const read = (caller: Caller) =>
      as(caller, (tx) => tx.execute(sql`select address from agent_addresses`)).then((rows) =>
        rows.map(({ address }) => address),
      );
    expect(await read(bob)).toContain('read-only');
    expect(await read(carol)).not.toContain('read-only');
    const write = (statement: string) => outcome(as(alice, (tx) => tx.execute(sql.raw(statement))));
    expect(
      await write(`insert into agent_addresses (workspace_id, address, principal_id)
                   values ('${alice.workspaceId}', 'by-hand-1', '${one.principalId}')`),
    ).toBe(DENIED);
    expect(await write(`update agent_addresses set address = 'by-hand-2'`)).toBe(DENIED);
    expect(await write(`delete from agent_addresses`)).toBe(DENIED);
  });

  it('makes no session of a fixed address, and marks none as one', async () => {
    const one = await agent(alice, alice);
    const insert = (fixed: boolean) =>
      outcome(
        as(one, (tx) =>
          tx.execute(sql`
            insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                        harness, client_session, fixed)
            select v.id, ${alice.workspaceId}::uuid, 's' || left(v.id::text, 7), ${one.principalId}::uuid,
                   ${alice.principalId}::uuid, v.id, 'other', v.id::text, ${fixed}
              from (select gen_random_uuid() as id) v`),
        ),
      );
    expect(await insert(false)).toBe('ok');
    expect(await insert(true)).toBe(DENIED);
    expect(
      await outcome(as(one, (tx) => tx.execute(sql`update agent_sessions set fixed = true`))),
    ).toBe(DENIED);
  });
});

describe('an agent that changes', () => {
  it('gets a new session when its person changes, and the old one keeps nothing of the name', async () => {
    const team = await agent(alice, null, bob);
    await setAddress(alice, team, 'team-helper');
    const first = await sessionOf(team);
    expect(first?.personId).toBe(bob.principalId);
    await as(alice, (tx) =>
      tx.execute(
        sql`select set_agent_person(${team.principalId}::uuid, ${alice.principalId}::uuid)`,
      ),
    );
    const second = await sessionOf(team);
    expect(second).toMatchObject({ address: 'team-helper', personId: alice.principalId });
    expect(second?.id).not.toBe(first?.id);
    const [old] = (await sessions(alice.workspaceId)).filter(({ id }) => id === first?.id);
    expect(old).toMatchObject({ state: 'ended', fixed: false, personId: bob.principalId });
    expect(RANDOM_ADDRESS.test(old?.address ?? '')).toBe(true);
    // With nobody to answer for it, it counts as itself.
    await as(alice, (tx) =>
      tx.execute(sql`select set_agent_person(${team.principalId}::uuid, null)`),
    );
    expect(await sessionOf(team)).toMatchObject({
      address: 'team-helper',
      personId: team.principalId,
    });
  });

  it('gives its address back when it is deleted', async () => {
    const one = await agent(alice, alice);
    await setAddress(alice, one, 'soon-deleted');
    const before = await sessionOf(one);
    await as(alice, (tx) => tx.execute(sql`select delete_agent(${one.principalId}::uuid)`));
    expect(await sessionOf(one)).toBeUndefined();
    const [left] = (await sessions(alice.workspaceId)).filter(({ id }) => id === before?.id);
    expect(left).toMatchObject({ state: 'ended', fixed: false });
    const two = await agent(alice, alice);
    expect(await setAddress(alice, two, 'soon-deleted')).toBe('soon-deleted');
  });

  it('gives its address back when its owner leaves the workspace', async () => {
    const [user] = await admin.$client`
      insert into principals (kind, display_name, email) values ('user', 'Dan', 'dan@addr-a.test')
      returning id`;
    await admin.$client`
      insert into workspace_members (workspace_id, principal_id, role)
      values (${alice.workspaceId}, ${user?.id}, 'editor')`;
    const dan: Caller = { ...bob, principalId: user?.id, actsAs: user?.id, displayName: 'Dan' };
    const dans = await agent(dan, dan);
    await setAddress(dan, dans, 'dans-agent');
    await admin.$client`
      delete from workspace_members
       where workspace_id = ${alice.workspaceId} and principal_id = ${dan.principalId}`;
    expect(await sessionOf(dans)).toBeUndefined();
    const left = (await sessions(alice.workspaceId)).filter(
      ({ principalId }) => principalId === dans.principalId,
    );
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ state: 'ended', fixed: false });
  });
});

describe('a session of a fixed address', () => {
  it('has not ended however long ago it was seen, and any other has', async () => {
    const one = await agent(alice, alice);
    await setAddress(alice, one, 'long-asleep');
    const fixed = await sessionOf(one);
    await admin.$client`
      insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, harness,
                                  client_session, seen_at)
      select v.id, ${alice.workspaceId}, 'q' || left(replace(v.id::text, '-', ''), 5), ${one.principalId},
             ${alice.principalId}, v.id, 'other', 'ob-old', now() - interval '40 days'
        from (select gen_random_uuid() as id) v`;
    await admin.$client`update agent_sessions set seen_at = now() - interval '40 days', started_at = now() - interval '41 days'
                         where id = ${fixed?.id as string}`;
    const rows = await admin.$client<{ fixed: boolean; ended: boolean }[]>`
      select s.fixed, agent_ended_at(s, s) is not null as ended
        from agent_sessions s
       where s.principal_id = ${one.principalId} order by s.fixed`;
    expect([...rows]).toEqual([
      { fixed: false, ended: true },
      { fixed: true, ended: false },
    ]);
  });
});
