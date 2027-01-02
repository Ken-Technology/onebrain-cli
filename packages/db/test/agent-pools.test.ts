// DEV-34831: a pool of agents behind one address, as the database holds it (sql/438-agent-pools.sql).
// Who makes a pool and who fits into one, which member is handed a message and that a sender never
// reaches one it could not write to directly, what a member that cannot take a task does to what
// waits with it, the use that is kept as tasks begin and end, and what each role may do.
// The sends, the calls and the notices are in apps/api/test/acceptance/98-agent-pool.test.ts.

import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Caller, type Db, type Tx, withPrincipal, withWorkspaceWorker } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const DENIED = '42501';
const FORBIDDEN = 'OB403';
const NO_ADDRESS = '23503';
const NO_FIT = '22023';
const TAKEN = '23505';
const WAS_ANOTHERS = '42939';

let database: TestDatabase;
let admin: Db;
let app: Db;
let worker: Db;
let alice: Caller; // the admin of workspace a
let bob: Caller; // an editor of a, the owner of g1, g2 and g3
let dave: Caller; // another editor of a, the owner of d1
let carol: Caller; // the admin of another workspace
let g1: Caller;
let g2: Caller;
let g3: Caller;
let d1: Caller;
let t1: Caller; // an agent of the workspace
let asker: string; // a session of bob's
let other: string; // a session of dave's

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
/** As the owner of the tables, in the workspace: for a function no role is granted. */
const inside = <T>(run: (tx: Tx) => Promise<T>) =>
  admin.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.workspace_id', ${alice.workspaceId}, true)`);
    return run(tx as unknown as Tx);
  });

const member = async (of: Caller, name: string): Promise<Caller> => {
  const [user] = await admin.$client`
    insert into principals (kind, display_name, email)
    values ('user', ${name}, ${`${name}@pools-a.test`}) returning id`;
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${of.workspaceId}, ${user?.id}, 'editor')`;
  return { ...of, principalId: user?.id, actsAs: user?.id, role: 'editor', displayName: name };
};

let made = 0;
/** An agent of `owner`, or of the workspace, with a key (for one folder with `folder`) and an address. */
const agent = async (owner: Caller | null, address: string | null, folder = false) => {
  made += 1;
  const [row] = await admin.$client`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', ${`agent-${made}`}, ${alice.workspaceId}, ${owner ? 'user' : 'workspace'},
            ${owner?.principalId ?? null}) returning id`;
  const caller = {
    ...alice,
    kind: 'agent' as const,
    principalId: row?.id as string,
    displayName: `agent-${made}`,
    role: owner ? ('editor' as const) : null,
    ownerPrincipalId: owner?.principalId ?? null,
    actsAs: owner?.principalId ?? (row?.id as string),
  } satisfies Caller;
  await admin.$client`
    insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes, path_prefix)
    values (${alice.workspaceId}, ${caller.principalId}, ${`pool-key-${made}`}, 'x',
            array['read', 'remember'], ${folder ? '/grok' : null})`;
  if (address) {
    await as(owner ?? alice, (tx) =>
      tx.execute(sql`select set_agent_address(${caller.principalId}::uuid, ${address})`),
    );
  }
  return caller;
};
const address = async (of: Caller) =>
  (
    await admin.$client<{ id: string; session: string; name: string }[]>`
      select id, session_id as session, address as name from agent_addresses
       where principal_id = ${of.principalId}`
  )[0] as { id: string; session: string; name: string };
const session = async (of: Caller, name: string, o: { private?: boolean } = {}) => {
  const id = randomUUID();
  await admin.$client`
    insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id,
                                harness, client_session, private)
    values (${id}, ${alice.workspaceId}, ${name}, ${of.principalId}, ${of.principalId}, ${id}, ${id},
            'claude-code', ${id}, ${o.private ?? false})`;
  return id;
};
const hook = (by: Caller, of: Caller, on = true) =>
  as(by, (tx) =>
    tx.execute(sql`
      select set_agent_webhook(${of.principalId}::uuid,
               coalesce((select h.id from agent_webhooks h join agent_addresses a on a.id = h.address_id
                          where a.principal_id = ${of.principalId}), ${randomUUID()}::uuid),
               'url'::bytea, 'key'::bytea, ${on}::boolean, null, null, null)`),
  );

const add = (by: Caller, pool: string, of: Caller, paused: boolean | null = null) =>
  as(by, (tx) =>
    tx.execute<{ id: string }>(
      sql`select set_agent_pool_member(${pool}, ${of.principalId}::uuid, ${paused}::boolean) as id`,
    ),
  ).then(([row]) => row?.id as string);
const remove = (by: Caller, pool: string, of: Caller) =>
  as(by, (tx) =>
    tx.execute<{ removed: string | null }>(
      sql`select remove_agent_pool_member(${pool}, ${of.principalId}::uuid) as removed`,
    ),
  ).then(([row]) => row?.removed ?? null);
const members = async (pool: string) =>
  (
    await admin.$client<{ name: string }[]>`
      select a.address as name from agent_pool_members m
        join agent_addresses a on a.id = m.member_id
        join agent_addresses p on p.id = m.pool_id
       where p.address = ${pool} order by m.created_at, m.id`
  ).map(({ name }) => name);
const poolId = async (pool: string) =>
  (await admin.$client`select id from agent_addresses where address = ${pool}`)[0]?.id as string;

type Picked = { member: string; session: string; skip: string | null };
/** agent_pool_pick as the caller whose session `from` is: the member's address, or nothing. */
const pick = async (
  by: Caller,
  pool: string,
  from: string,
  o: { task?: boolean; free?: boolean; not?: string[] } = {},
): Promise<Picked | undefined> => {
  const id = await poolId(pool);
  const [row] = await as(by, (tx) =>
    tx.execute<Picked>(sql`
      select a.address as member, k.session_id as session, k.skip
        from agent_pool_pick(${id}::uuid, ${from}::uuid, ${o.task ?? true}, ${o.free ?? false},
                             ${`{${(o.not ?? []).join(',')}}`}::uuid[]) k
        join agent_addresses a on a.id = k.member_id`),
  );
  return row;
};

let sent = 0;
/** A question as a send leaves it: written to the member that was picked, and noted as the pool's. */
const ask = async (by: Caller, pool: string, from: string): Promise<{ id: string; to: string }> => {
  const id = randomUUID();
  sent += 1;
  const poolIs = await poolId(pool);
  await as(by, async (tx) => {
    const [to] = await tx.execute<{ session: string; person: string }>(sql`
      select k.session_id as session, s.person_id as person
        from agent_pool_pick(${poolIs}::uuid, ${from}::uuid, true, false, '{}') k
        join agent_sessions s on s.id = k.session_id`);
    if (!to) throw new Error('no member');
    await tx.execute(sql`
      insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, ref, text_enc, ready_at)
      values (${id}, ${alice.workspaceId}, 'question', 'ready', ${from}, ${by.principalId},
              ${to.session}, ${to.person}, ${`q${sent}`}, '\\x01', now())`);
    await tx.execute(sql`select agent_pool_assign(${id}::uuid, ${poolIs}::uuid)`);
  });
  const [row] = await admin.$client`
    select a.address as to from agent_messages m join agent_addresses a on a.session_id = m.to_id
     where m.id = ${id}`;
  return { id, to: row?.to as string };
};
const task = async (id: string) =>
  (
    await admin.$client<{ state: string; why: string | null; member: string | null }[]>`
      select t.state, t.why, a.address as member from agent_pool_tasks t
        left join agent_addresses a on a.id = t.member_id where t.message_id = ${id}`
  )[0];
const wake = async (id: string) =>
  (
    await admin.$client<{ id: string; state: string; why: string | null; tell: string | null }[]>`
      select id, state, closed_why as why, tell from agent_wakes where message_id = ${id}`
  )[0];
const settle = () =>
  inWorker(async (tx) => {
    await tx.execute(sql`select agent_pool_settle()`);
    await tx.execute(sql`select agent_wakes_settle()`);
  });
const result = async (id: string, status: number | null, fault: string | null) => {
  const row = await wake(id);
  const [answer] = await inWorker((tx) =>
    tx.execute<{ state: string | null }>(sql`
      select agent_wake_result(${row?.id}::uuid, ${status}::integer, ${fault}::text, 5) as state`),
  );
  return answer?.state ?? null;
};
const line = async (of: Caller) => {
  const { id } = await address(of);
  const [row] = await as(bob, (tx) =>
    tx.execute<{ open: number; waiting: number }>(
      sql`select open, waiting from agent_pool_line(${id}::uuid)`,
    ),
  );
  return row;
};

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  worker = database.connect('worker');
  alice = await seed(admin, 'pools-a');
  carol = await seed(admin, 'pools-c');
  bob = await member(alice, 'bob');
  dave = await member(alice, 'dave');
  await admin.$client`update workspaces set agent_messages = true
                       where id in (${alice.workspaceId}, ${carol.workspaceId})`;
  g1 = await agent(bob, 'help-bot-1');
  g2 = await agent(bob, 'help-bot-2');
  g3 = await agent(bob, 'help-bot-3');
  d1 = await agent(dave, 'dave-bot');
  t1 = await agent(null, 'team-bot');
  asker = await session(bob, 'ask1');
  other = await session(dave, 'ask2');
});
afterAll(() => database?.drop());

/** Every test starts with no pool, no webhook and no message. */
beforeEach(async () => {
  await admin.$client`delete from agent_pool_tasks`;
  await admin.$client`delete from agent_pool_use`;
  await admin.$client`delete from agent_addresses where principal_id is null`;
  await admin.$client`delete from agent_address_past`;
  await admin.$client`delete from agent_wakes`;
  await admin.$client`delete from agent_webhooks`;
  await admin.$client`delete from agent_messages`;
  await admin.$client`update agent_keys set paused_at = null`;
});

describe('who makes a pool, and who fits into one', () => {
  it('is the owner of every agent involved, or a workspace admin, and never a key', async () => {
    const id = await add(bob, 'help-bot', g1);
    expect(await add(bob, 'help-bot', g2)).toBe(id);
    expect(await add(alice, 'help-bot', g3)).toBe(id);
    expect(await members('help-bot')).toEqual(['help-bot-1', 'help-bot-2', 'help-bot-3']);
    const [row] = await admin.$client`
      select a.principal_id as principal, a.session_id as session, p.owner_id as owner
        from agent_addresses a join agent_pools p on p.id = a.id where a.id = ${id}`;
    // A pool is an address with nobody behind it, and it is its members' owner's.
    expect(row).toEqual({ principal: null, session: null, owner: bob.principalId });

    // Another member, with an agent that is not theirs, or with their own for a pool that is not.
    expect(await outcome(add(dave, 'help-bot', g1))).toBe(FORBIDDEN);
    // Their own agent into Bob's pool: the name is taken, as an agent's address is, and nothing says
    // that it is a pool.
    expect(await outcome(add(dave, 'help-bot', d1))).toBe(TAKEN);
    expect(await outcome(add(dave, 'new-pool', g1))).toBe(FORBIDDEN);
    // An agent with its own key, and an admin of another workspace.
    expect(await outcome(add(g1, 'help-bot', g1))).toBe(FORBIDDEN);
    expect(await outcome(add(carol, 'help-bot', g1))).toBe(FORBIDDEN);
    for (const by of [dave, g1, carol]) {
      expect(await outcome(remove(by, 'help-bot', g1))).toBe(FORBIDDEN);
      // The same answer for a pool that is not there.
      expect(await outcome(remove(by, 'no-such-pool', g1))).toBe(FORBIDDEN);
    }
    expect(await members('help-bot')).toHaveLength(3);
  });

  it('holds one person’s own agents, or agents of the workspace, and no other mix', async () => {
    await add(bob, 'help-bot', g1);
    // An admin may name both, and still cannot mix them.
    expect(await outcome(add(alice, 'help-bot', d1))).toBe(NO_FIT);
    expect(await outcome(add(alice, 'help-bot', t1))).toBe(NO_FIT);
    await add(alice, 'team-pool', t1);
    expect(await outcome(add(alice, 'team-pool', g1))).toBe(NO_FIT);
    // A pool of the workspace's agents is an admin's alone.
    expect(await outcome(remove(bob, 'team-pool', t1))).toBe(FORBIDDEN);
    expect(await members('help-bot')).toEqual(['help-bot-1']);
    expect(await members('team-pool')).toEqual(['team-bot']);

    // One agent is in two pools of its owner.
    await add(bob, 'grok-two', g1);
    expect(await members('grok-two')).toEqual(['help-bot-1']);

    // An agent whose owner changes leaves the pools it does not fit any more.
    await add(bob, 'help-bot', g3);
    await admin.$client`update principals set owner_principal_id = ${dave.principalId}
                         where id = ${g3.principalId}`;
    expect(await members('help-bot')).toEqual(['help-bot-1']);
    await admin.$client`update principals set owner_principal_id = ${bob.principalId}
                         where id = ${g3.principalId}`;
  });

  it('needs a member with a fixed address, and a name that no agent has', async () => {
    const bare = await agent(bob, null);
    expect(await outcome(add(bob, 'help-bot', bare))).toBe(NO_ADDRESS);
    expect(await outcome(add(bob, 'x', g1))).toBe(NO_FIT);
    expect(await outcome(add(bob, 'orchestrator-pool', g1))).toBe(NO_FIT);
    expect(await outcome(add(bob, 'help-bot-2', g1))).toBe(TAKEN);
    // And an agent cannot be named as a pool is.
    await add(bob, 'help-bot', g1);
    expect(
      await outcome(
        as(bob, (tx) =>
          tx.execute(sql`select set_agent_address(${bare.principalId}::uuid, 'help-bot')`),
        ),
      ),
    ).toBe(TAKEN);
  });

  it('goes with its last member, and its name stays its owner’s', async () => {
    await add(bob, 'help-bot', g1);
    await add(bob, 'help-bot', g2);
    expect(await remove(bob, 'help-bot', g3)).toBeNull();
    expect(await remove(bob, 'help-bot', g2)).toBe('member');
    expect(await remove(alice, 'help-bot', g1)).toBe('pool');
    expect(await poolId('help-bot')).toBeUndefined();
    // Somebody else does not take the name by themselves: a message to it would land with them.
    expect(await outcome(add(dave, 'help-bot', d1))).toBe(WAS_ANOTHERS);
    expect(await outcome(add(alice, 'help-bot', t1))).toBe('ok');
    expect(await remove(alice, 'help-bot', t1)).toBe('pool');
    expect(await outcome(add(bob, 'help-bot', g1))).toBe(WAS_ANOTHERS);
    expect(await outcome(add(alice, 'help-bot', g1))).toBe('ok');

    // A pool also goes when its last member loses its address.
    await as(bob, (tx) => tx.execute(sql`select set_agent_address(${g1.principalId}::uuid, null)`));
    expect(await poolId('help-bot')).toBeUndefined();
    await as(bob, (tx) =>
      tx.execute(sql`select set_agent_address(${g1.principalId}::uuid, 'help-bot-1')`),
    );
    expect(await outcome(add(bob, 'help-bot', g1))).toBe('ok');
  });
});

describe('which member is handed a message', () => {
  beforeEach(async () => {
    for (const one of [g1, g2, g3]) {
      await hook(bob, one);
      await add(bob, 'help-bot', one);
    }
  });

  it('spreads nine questions over three members, three each, and each takes one at a time', async () => {
    const went: string[] = [];
    for (let i = 0; i < 9; i += 1) went.push((await ask(bob, 'help-bot', asker)).to);
    expect(went.slice(0, 3)).toEqual(['help-bot-1', 'help-bot-2', 'help-bot-3']);
    for (const name of ['help-bot-1', 'help-bot-2', 'help-bot-3']) {
      expect(went.filter((to) => to === name)).toHaveLength(3);
    }
    await settle();
    for (const one of [g1, g2, g3]) expect(await line(one)).toEqual({ open: 1, waiting: 2 });
  });

  it('prefers the shortest line, then the least use in the last 24 hours', async () => {
    const first = await ask(bob, 'help-bot', asker);
    expect(first.to).toBe('help-bot-1');
    await settle();
    // Its turn began: one task of help-bot-1 in this hour.
    const used = async (of: Caller) =>
      (
        await admin.$client`
          select coalesce(sum(tasks), 0)::int as tasks, coalesce(sum(seconds), 0)::int as seconds
            from agent_pool_use where member_id = ${(await address(of)).id}`
      )[0];
    expect(await used(g1)).toEqual({ tasks: 1, seconds: 0 });
    await admin.$client`update agent_wakes set opened_at = now() - interval '90 seconds'
                         where message_id = ${first.id}`;
    await admin.$client`update agent_messages set answered_at = now(), state = 'delivered'
                         where id = ${first.id}`;
    expect((await used(g1))?.seconds).toBeGreaterThanOrEqual(90);
    await settle();
    expect((await task(first.id))?.state).toBe('done');
    // All three lines are empty again: the two that were not used come first.
    expect((await ask(bob, 'help-bot', asker)).to).toBe('help-bot-2');
    expect((await ask(bob, 'help-bot', asker)).to).toBe('help-bot-3');
    expect((await ask(bob, 'help-bot', asker)).to).toBe('help-bot-1');
    // A question to a member's own address is in its line too, and the pool counts it.
    const own = randomUUID();
    const { session: to } = await address(g2);
    await admin.$client`
      insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, ref, text_enc, ready_at)
      values (${own}, ${alice.workspaceId}, 'question', 'ready', ${asker}, ${bob.principalId}, ${to},
              ${bob.principalId}, 'own1', '\\x01', now())`;
    expect(await task(own)).toBeUndefined();
    expect((await ask(bob, 'help-bot', asker)).to).toBe('help-bot-3');
  });

  it('sends a note to the member that holds the sender’s open question', async () => {
    await ask(bob, 'help-bot', asker);
    const second = await ask(bob, 'help-bot', asker);
    expect(second.to).toBe('help-bot-2');
    // The newest open question of this sender is with help-bot-2: a note follows it.
    expect((await pick(bob, 'help-bot', asker, { task: false }))?.member).toBe('help-bot-2');
    // A new question is spread as any other.
    expect((await pick(bob, 'help-bot', asker))?.member).toBe('help-bot-3');
    // Another sender has no question open: its note goes by load.
    expect((await pick(dave, 'help-bot', other, { task: false }))?.member).toBe('help-bot-3');
    await admin.$client`update agent_messages set answered_at = now() where id = ${second.id}`;
    expect((await pick(bob, 'help-bot', asker, { task: false }))?.member).toBe('help-bot-1');
  });

  it('sends a note to the member that took the question also once its turn is over, until it is answered', async () => {
    const first = await ask(bob, 'help-bot', asker);
    expect(first.to).toBe('help-bot-1');
    await settle();
    await admin.$client`update agent_messages set state = 'delivered' where id = ${first.id}`;
    // The minutes of its turn are over and nobody answered: it holds no place in the line any more.
    await admin.$client`update agent_wakes set opened_at = now() - interval '3 hours'
                         where message_id = ${first.id}`;
    await settle();
    expect(await wake(first.id)).toMatchObject({ why: 'time' });
    await settle();
    expect((await task(first.id))?.state).toBe('done');
    expect(await line(g1)).toEqual({ open: 0, waiting: 0 });
    // By use the next would be another one, as a new question is.
    expect((await pick(bob, 'help-bot', asker))?.member).toBe('help-bot-2');
    expect((await pick(bob, 'help-bot', asker, { task: false }))?.member).toBe('help-bot-1');
    // Nobody else's note, and none once it has its answer.
    expect((await pick(dave, 'help-bot', other, { task: false }))?.member).toBe('help-bot-2');
    await admin.$client`update agent_messages set answered_at = now() where id = ${first.id}`;
    expect((await pick(bob, 'help-bot', asker, { task: false }))?.member).toBe('help-bot-2');
  });

  it('never hands a member what it sends to its own pool itself', async () => {
    const { session: own } = await address(g1);
    // It joined first and has the shortest line, and its message goes to the next all the same.
    expect((await pick(bob, 'help-bot', asker))?.member).toBe('help-bot-1');
    expect((await pick(g1, 'help-bot', own))?.member).toBe('help-bot-2');
    expect((await pick(g1, 'help-bot', own, { task: false }))?.member).toBe('help-bot-2');
    // Also when no other member can take it now: the question waits, and does not go to who asks.
    await add(bob, 'help-bot', g2, true);
    await add(bob, 'help-bot', g3, true);
    expect(await pick(g1, 'help-bot', own)).toMatchObject({ member: 'help-bot-2', skip: 'paused' });
    expect(await pick(g1, 'help-bot', own, { free: true })).toBeUndefined();
    // Alone in the pool there is nobody to ask.
    await remove(bob, 'help-bot', g2);
    await remove(bob, 'help-bot', g3);
    expect(await pick(g1, 'help-bot', own)).toBeUndefined();
    expect((await pick(bob, 'help-bot', asker))?.member).toBe('help-bot-1');
  });

  it('skips a member that cannot take a task, and says why', async () => {
    const skip = async (of: Caller) => {
      const [row] = await as(bob, async (tx) =>
        tx.execute<{ skip: string | null }>(sql`
          select agent_pool_skip(${await poolId('help-bot')}::uuid, ${(await address(of)).id}::uuid)
                 as skip`),
      );
      return row?.skip ?? null;
    };
    expect(await skip(g1)).toBeNull();
    await add(bob, 'help-bot', g1, true);
    expect(await skip(g1)).toBe('paused');
    await hook(bob, g2, false);
    expect(await skip(g2)).toBe('webhook_off');
    expect((await pick(bob, 'help-bot', asker))?.member).toBe('help-bot-3');
    await admin.$client`update agent_keys set paused_at = now()
                         where agent_principal_id = ${g3.principalId}`;
    expect(await skip(g3)).toBe('key_paused');
    // None can: the first is named with why, for the send to park the question, and none is free.
    expect(await pick(bob, 'help-bot', asker)).toMatchObject({ skip: expect.any(String) });
    expect(await pick(bob, 'help-bot', asker, { free: true })).toBeUndefined();
    await add(bob, 'help-bot', g1, false);
    expect(await skip(g1)).toBeNull();
    expect(await pick(bob, 'help-bot', asker, { free: true })).toMatchObject({
      member: 'help-bot-1',
      skip: null,
    });
    const { id } = await address(g1);
    expect(await pick(bob, 'help-bot', asker, { free: true, not: [id] })).toBeUndefined();
    await admin.$client`delete from agent_webhooks
                         where address_id = ${(await address(g1)).id}`;
    expect(await skip(g1)).toBe('no_webhook');
  });
});

describe('a pool never reaches an agent its sender could not message', () => {
  let narrow: Caller; // bob's agent with a key for one folder alone: its session is his agents' only

  beforeAll(async () => {
    narrow = await agent(bob, 'grok-narrow', true);
  });
  beforeEach(async () => {
    for (const one of [g1, narrow]) {
      await hook(bob, one);
      await add(bob, 'help-bot', one);
    }
  });

  it('says what a direct send says, for every pair of sessions', async () => {
    const hidden = await session(bob, 'priv1', { private: true });
    const ended = await session(dave, 'gone1');
    await admin.$client`update agent_sessions set state = 'ended' where id = ${ended}`;
    const open = (await address(g1)).session;
    const closed = (await address(narrow)).session;
    const theirs = (await address(d1)).session;
    const may = (from: string, to: string) =>
      inside((tx) =>
        tx.execute<{ may: boolean }>(
          sql`select agent_may_write(${from}::uuid, ${to}::uuid) as may`,
        ),
      ).then(([row]) => row?.may);
    // Its own person's agent reaches both, a teammate's only the one that is open to the workspace.
    expect(await may(asker, open)).toBe(true);
    expect(await may(asker, closed)).toBe(true);
    expect(await may(other, open)).toBe(true);
    expect(await may(other, closed)).toBe(false);
    // A session in a private folder writes to its person's own agents alone.
    expect(await may(hidden, open)).toBe(true);
    expect(await may(hidden, theirs)).toBe(false);
    expect(await may(other, hidden)).toBe(false);
    expect(await may(asker, ended)).toBe(false);
    // The row policy of agent_sessions says the same of what each caller sees.
    const sees = (by: Caller, id: string) =>
      as(by, (tx) => tx.execute(sql`select 1 from agent_sessions where id = ${id}`)).then(
        (rows) => rows.length === 1,
      );
    expect([await sees(dave, open), await sees(dave, closed), await sees(dave, hidden)]).toEqual([
      true,
      false,
      false,
    ]);
    expect([await sees(bob, open), await sees(bob, closed), await sees(bob, hidden)]).toEqual([
      true,
      true,
      true,
    ]);
    // In another workspace nothing is asked about these sessions.
    const [elsewhere] = await admin.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${carol.workspaceId}, true)`);
      return tx.execute<{ may: boolean }>(
        sql`select agent_may_write(${asker}::uuid, ${open}::uuid) as may`,
      );
    });
    expect(elsewhere?.may).toBe(false);
  });

  it('hands a teammate’s message to the open member only, whatever that one’s line is', async () => {
    // bob's own session is spread over both.
    expect((await ask(bob, 'help-bot', asker)).to).toBe('help-bot-1');
    expect((await ask(bob, 'help-bot', asker)).to).toBe('grok-narrow');
    // dave's session: always the open one, also with a longer line, paused, or failing.
    for (let i = 0; i < 4; i += 1)
      expect((await ask(dave, 'help-bot', other)).to).toBe('help-bot-1');
    await add(bob, 'help-bot', g1, true);
    expect(await pick(dave, 'help-bot', other)).toMatchObject({
      member: 'help-bot-1',
      skip: 'paused',
    });
    expect(await pick(dave, 'help-bot', other, { free: true })).toBeUndefined();
    expect((await pick(bob, 'help-bot', asker, { free: true }))?.member).toBe('grok-narrow');
    // A session in a private folder of dave's reaches neither: to it the pool is not there.
    const hidden = await session(dave, 'priv2', { private: true });
    expect(await pick(dave, 'help-bot', hidden)).toBeUndefined();
  });

  it('shows a caller no member that is hidden from it, and no pool of only such members', async () => {
    const shown = (by: Caller) =>
      as(by, (tx) =>
        tx.execute<{ pool: string; member: string }>(sql`
          select pa.address as pool, a.address as member
            from agent_pools p join agent_addresses pa on pa.id = p.id
            join agent_pool_members m on m.pool_id = p.id
            join agent_addresses a on a.id = m.member_id
           order by 1, 2`),
      ).then((rows) => rows.map(({ pool, member }) => `${pool}:${member}`));
    await add(bob, 'grok-closed', narrow);
    expect(await shown(bob)).toEqual([
      'grok-closed:grok-narrow',
      'help-bot:grok-narrow',
      'help-bot:help-bot-1',
    ]);
    expect(await shown(dave)).toEqual(['help-bot:help-bot-1']);
    expect(
      await as(dave, (tx) => tx.execute(sql`select 1 from agent_pools`)).then((r) => r.length),
    ).toBe(1);
    expect(await pick(dave, 'grok-closed', other)).toBeUndefined();
    // The rows for who may change a pool: an admin and its owner, and nobody else gets one.
    const rows = (by: Caller) =>
      as(by, (tx) => tx.execute(sql`select pool, address from agent_pool_rows(null)`)).then(
        (r) => r.length,
      );
    expect([await rows(bob), await rows(alice), await rows(dave), await rows(g1)]).toEqual([
      3, 3, 0, 0,
    ]);
    expect(await rows(carol)).toBe(0);
  });

  it('notes a question as the pool’s only for the caller’s own, to a member of that pool', async () => {
    const { id } = await ask(bob, 'help-bot', asker);
    const pool = await poolId('help-bot');
    const assign = (by: Caller, message: string, of = pool) =>
      outcome(
        as(by, (tx) => tx.execute(sql`select agent_pool_assign(${message}::uuid, ${of}::uuid)`)),
      );
    // Somebody else's question, and one that went to an agent that is no member.
    expect(await assign(dave, id)).toBe(FORBIDDEN);
    const stray = randomUUID();
    const { session: to } = await address(d1);
    await admin.$client`
      insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, ref, text_enc, ready_at)
      values (${stray}, ${alice.workspaceId}, 'question', 'ready', ${asker}, ${bob.principalId},
              ${to}, ${dave.principalId}, 'stray1', '\\x01', now())`;
    expect(await assign(bob, stray)).toBe(FORBIDDEN);
    expect(await task(stray)).toBeUndefined();
  });
});

describe('a member that cannot take a task', () => {
  beforeEach(async () => {
    for (const one of [g1, g2]) {
      await hook(bob, one);
      await add(bob, 'help-bot', one);
    }
  });

  it('parks what waits with it when it is paused, and gets it back when it is resumed', async () => {
    const first = await ask(bob, 'help-bot', asker);
    await ask(bob, 'help-bot', asker);
    const third = await ask(bob, 'help-bot', asker);
    expect([first.to, third.to]).toEqual(['help-bot-1', 'help-bot-1']);
    await settle();
    // The first has its turn and was handed out: it is its member's, whatever comes.
    await admin.$client`update agent_messages set state = 'delivered' where id = ${first.id}`;
    await add(bob, 'help-bot', g1, true);
    expect(await task(first.id)).toMatchObject({ state: 'at', member: 'help-bot-1' });
    expect(await task(third.id)).toMatchObject({ state: 'move', why: 'paused' });
    // Nothing is called for a parked question, and nobody is told that the agent could not be woken.
    expect(await wake(third.id)).toMatchObject({ state: 'dropped', why: 'off', tell: null });
    // Its own address is not paused: the pool alone gives it nothing.
    expect(await line(g1)).toEqual({ open: 1, waiting: 0 });

    // The worker writes it to the other member, as a new question with the same name.
    const copy = randomUUID();
    const { session: to } = await address(g2);
    await inWorker(async (tx) => {
      await tx.execute(sql`
        insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                    to_person_id, ref, text_enc, ready_at)
        select ${copy}, q.workspace_id, 'question', 'ready', q.from_id, q.from_person_id, ${to},
               q.to_person_id, q.ref, '\\x02', now()
          from agent_messages q where q.id = ${third.id}`);
      await tx.execute(sql`select agent_pool_moved(${third.id}::uuid, ${copy}::uuid)`);
    });
    expect(await task(third.id)).toMatchObject({ state: 'moved' });
    expect(await task(copy)).toMatchObject({ state: 'at', member: 'help-bot-2' });
    const [old] = await admin.$client`
      select state, text_enc is null as empty, answered_at is not null as answered
        from agent_messages where id = ${third.id}`;
    expect(old).toEqual({ state: 'delivered', empty: true, answered: true });
    expect((await wake(copy))?.state).toBe('new');
    // Only a parked question moves, and only to a member of its pool.
    expect(
      await outcome(
        inWorker((tx) =>
          tx.execute(sql`select agent_pool_moved(${first.id}::uuid, ${copy}::uuid)`),
        ),
      ),
    ).toBe(FORBIDDEN);

    // With every member paused a question is parked as it is asked, and goes back on resume.
    await add(bob, 'help-bot', g2, true);
    const late = await ask(bob, 'help-bot', asker);
    expect(await task(late.id)).toMatchObject({ state: 'move', why: 'paused' });
    await add(bob, 'help-bot', g1, false);
    await inWorker((tx) => tx.execute(sql`select agent_pool_back(${late.id}::uuid)`));
    expect(await task(late.id)).toMatchObject({ state: 'at', why: null });
    expect((await wake(late.id))?.state).toBe('new');
  });

  it('gets no task while its webhook fails, and tasks again after a call that was taken', async () => {
    const first = await ask(bob, 'help-bot', asker);
    const second = await ask(bob, 'help-bot', asker);
    const third = await ask(bob, 'help-bot', asker);
    expect([first.to, second.to, third.to]).toEqual(['help-bot-1', 'help-bot-2', 'help-bot-1']);
    await settle();
    // The call for the first fails: it is not tried again there, and moves on with what waited behind.
    expect(await result(first.id, 500, 'status')).toBe('moved');
    expect(await wake(first.id)).toMatchObject({ state: 'failed', why: 'failed', tell: null });
    expect(await task(first.id)).toMatchObject({ state: 'move', why: 'failing' });
    expect(await task(third.id)).toMatchObject({ state: 'move', why: 'failing' });
    expect(await task(second.id)).toMatchObject({ state: 'at' });
    const state = async () =>
      (
        await admin.$client`
          select fails, retry_at > now() as waits, retry_at <= now() + interval '6 seconds' as soon
            from agent_pool_members where member_id = ${(await address(g1)).id}`
      )[0];
    expect(await state()).toEqual({ fails: 1, waits: true, soon: true });
    for (let i = 0; i < 4; i += 1) {
      expect(await pick(bob, 'help-bot', asker, { free: true })).toMatchObject({
        member: 'help-bot-2',
      });
    }
    // A question to its own address is still called for. That call is taken: the pool has it back.
    const own = randomUUID();
    const { session: to } = await address(g1);
    await admin.$client`
      insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, ref, text_enc, ready_at)
      values (${own}, ${alice.workspaceId}, 'question', 'ready', ${asker}, ${bob.principalId}, ${to},
              ${bob.principalId}, 'own2', '\\x01', now())`;
    await settle();
    expect((await wake(own))?.state).toBe('due');
    // A call for a question that is not a pool's fails as it did before: tried again, there.
    expect(await result(own, 500, 'status')).toBe('due');
    expect((await state())?.fails).toBe(2);
    await admin.$client`update agent_wakes set next_at = now() where message_id = ${own}`;
    expect(await result(own, 200, null)).toBe('called');
    expect(
      await admin.$client`
      select fails, retry_at from agent_pool_members where member_id = ${(await address(g1)).id}`,
    ).toEqual([{ fails: 0, retry_at: null }]);
  });

  it('keeps a question it took, though the call for it failed: nothing moves on, the member is not failing, and the next question stays in its line', async () => {
    const first = await ask(bob, 'help-bot', asker);
    const second = await ask(bob, 'help-bot', asker);
    const third = await ask(bob, 'help-bot', asker);
    expect([first.to, second.to, third.to]).toEqual(['help-bot-1', 'help-bot-2', 'help-bot-1']);
    await settle();
    const { id } = await address(g1);
    const pool = await poolId('help-bot');
    const failing = async () =>
      (
        await admin.$client`select fails, retry_at from agent_pool_members where member_id = ${id}`
      )[0];
    const takes = async () =>
      (
        await inWorker((tx) =>
          tx.execute<{ skip: string | null }>(
            sql`select agent_pool_skip(${pool}::uuid, ${id}::uuid) as skip`,
          ),
        )
      )[0]?.skip ?? null;
    /** The agent took a question: it was handed out, as `take` leaves it. */
    const handOut = (messageId: string) =>
      admin.$client`
        update agent_messages set state = 'delivered', delivered_at = now() where id = ${messageId}`;

    // The receiver started the agent, which took the question, and then answered 500: the question
    // has reached its member (agent_wake_result, the code review of pull request 1049). The pool is
    // not asked about the call: the question is not parked, and neither is what waits behind it.
    await handOut(first.id);
    expect(await result(first.id, 500, 'status')).toBe('reached');
    expect(await wake(first.id)).toMatchObject({ state: 'called', why: null, tell: null });
    expect(await task(first.id)).toMatchObject({ state: 'at', why: null, member: 'help-bot-1' });
    expect(await task(third.id)).toMatchObject({ state: 'at', why: null, member: 'help-bot-1' });
    // The try says nothing about the member: it takes tasks of its pool as before.
    expect(await failing()).toEqual({ fails: 0, retry_at: null });
    expect(await takes()).toBeNull();
    // The question keeps its turn, so the next one of its line waits there, and is called for by
    // no other member.
    await settle();
    expect(await task(first.id)).toMatchObject({ state: 'at', member: 'help-bot-1' });
    expect(await wake(third.id)).toMatchObject({ state: 'waiting', tell: 'place' });
    expect(await task(third.id)).toMatchObject({ state: 'at', member: 'help-bot-1' });
    expect(await line(g1)).toEqual({ open: 1, waiting: 1 });
    expect(
      (await admin.$client`select count(*)::int as n from agent_pool_tasks where state = 'move'`)[0]
        ?.n,
    ).toBe(0);

    // Answered, its turn is over and the next one is due. The agent takes that one by itself before
    // the worker calls for it: no call is made (`gone`), and it is its member's as well.
    await admin.$client`update agent_messages set answered_at = now() where id = ${first.id}`;
    await settle();
    expect((await task(first.id))?.state).toBe('done');
    expect((await wake(third.id))?.state).toBe('due');
    await handOut(third.id);
    expect(await result(third.id, null, 'gone')).toBe('reached');
    expect(await wake(third.id)).toMatchObject({ state: 'called', why: null, tell: null });
    expect(await task(third.id)).toMatchObject({ state: 'at', member: 'help-bot-1' });
    expect(await failing()).toEqual({ fails: 0, retry_at: null });

    // A call that fails for a question it did not take moves that one on, and leaves the one it
    // took with it. Its webhook takes every question at once here, so one is due beside the other.
    await admin.$client`update agent_webhooks set one_at_a_time = false where address_id = ${id}`;
    const fourth = await ask(bob, 'help-bot', asker);
    const fifth = await ask(bob, 'help-bot', asker);
    expect([fourth.to, fifth.to]).toEqual(['help-bot-2', 'help-bot-1']);
    await settle();
    expect((await wake(fifth.id))?.state).toBe('due');
    expect(await result(fifth.id, 500, 'status')).toBe('moved');
    expect(await task(fifth.id)).toMatchObject({ state: 'move', why: 'failing' });
    expect(await task(third.id)).toMatchObject({ state: 'at', why: null, member: 'help-bot-1' });
    expect(await wake(third.id)).toMatchObject({ state: 'called', why: null, tell: null });
    expect((await failing())?.fails).toBe(1);
    expect(await takes()).toBe('failing');
  });

  it('gets no task once whoever gave its webhook could not give it now, and what it did not take moves on in the pool’s own settle', async () => {
    const first = await ask(bob, 'help-bot', asker);
    const second = await ask(bob, 'help-bot', asker);
    const third = await ask(bob, 'help-bot', asker);
    expect([first.to, second.to, third.to]).toEqual(['help-bot-1', 'help-bot-2', 'help-bot-1']);
    await settle();
    // The first has its turn and was handed out: it is its member's, whatever comes.
    await admin.$client`update agent_messages set state = 'delivered' where id = ${first.id}`;
    // Whoever gave where it calls may not name this agent: the one rule of 435 says no for them.
    const { id } = await address(g1);
    const pool = await poolId('help-bot');
    await admin.$client`
      update agent_webhooks set set_by = ${dave.principalId} where address_id = ${id}`;
    const [rule] = await inWorker((tx) =>
      tx.execute<{ gives: boolean; skip: string | null }>(sql`
        select agent_webhook_gives(${dave.principalId}::uuid, ${id}::uuid) as gives,
               agent_pool_skip(${pool}::uuid, ${id}::uuid) as skip`),
    );
    // To the pool it has no webhook, before the worker removed it. The worker may ask that too.
    expect(rule).toEqual({ gives: false, skip: 'no_webhook' });
    // No send picks it, and no move does: the other member is the only one that takes.
    const { id: two } = await address(g2);
    expect(await pick(bob, 'help-bot', asker, { free: true })).toMatchObject({
      member: 'help-bot-2',
    });
    expect(await pick(bob, 'help-bot', asker, { free: true, not: [two] })).toBeUndefined();
    expect(await pick(bob, 'help-bot', asker, { not: [two] })).toMatchObject({
      member: 'help-bot-1',
      skip: 'no_webhook',
    });
    // The pool's settle parks what it did not take, so the same pass moves it on: nobody is told
    // that an agent could not be woken.
    await inWorker((tx) => tx.execute(sql`select agent_pool_settle()`));
    expect(await task(third.id)).toMatchObject({ state: 'move', why: 'no_webhook' });
    expect(await wake(third.id)).toMatchObject({ state: 'dropped', why: 'off', tell: null });
    expect(await task(first.id)).toMatchObject({ state: 'at', member: 'help-bot-1' });
    // The worker removes the webhook, as the question it took still has its turn there. That turn
    // ends with it, and the question stays the member's own.
    await inWorker((tx) => tx.execute(sql`select agent_wakes_settle()`));
    expect(await admin.$client`select 1 from agent_webhooks where address_id = ${id}`).toEqual([]);
    expect(await wake(first.id)).toMatchObject({ why: 'off' });
    await settle();
    expect(await task(first.id)).toMatchObject({ state: 'done', member: 'help-bot-1' });
    expect(await task(second.id)).toMatchObject({ state: 'at', member: 'help-bot-2' });
  });

  it('has what its pool gave it parked when the worker removes its webhook, and only the asker at its own address is told', async () => {
    const first = await ask(bob, 'help-bot', asker);
    expect(first.to).toBe('help-bot-1');
    const own = randomUUID();
    const { id, session: to } = await address(g1);
    await admin.$client`
      insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, ref, text_enc, ready_at)
      values (${own}, ${alice.workspaceId}, 'question', 'ready', ${asker}, ${bob.principalId}, ${to},
              ${bob.principalId}, 'own3', '\\x01', now())`;
    // The giver lost the right after the pool's settle of a pass: agent_wakes_settle finds it.
    await inWorker((tx) => tx.execute(sql`select agent_pool_settle()`));
    await admin.$client`
      update agent_webhooks set set_by = ${dave.principalId} where address_id = ${id}`;
    await inWorker((tx) => tx.execute(sql`select agent_wakes_settle()`));
    expect(await admin.$client`select 1 from agent_webhooks where address_id = ${id}`).toEqual([]);
    // The pool's question moves on, with nobody told. The one to its own address stays there, and
    // its asker is told that the agent could not be woken.
    expect(await task(first.id)).toMatchObject({ state: 'move', why: 'webhook_off' });
    expect(await wake(first.id)).toMatchObject({ state: 'dropped', why: 'off', tell: null });
    expect(await wake(own)).toMatchObject({ state: 'dropped', why: 'off', tell: 'failed' });
    expect(await pick(bob, 'help-bot', asker, { free: true })).toMatchObject({
      member: 'help-bot-2',
    });
  });

  it('says it is busy for a day at most, and what it did not take moves on', async () => {
    const first = await ask(bob, 'help-bot', asker);
    expect(first.to).toBe('help-bot-1');
    const busy = (by: Caller, until: string) =>
      as(by, (tx) =>
        tx.execute<{ until: string | null; hours: number | null }>(sql`
          select b.until, round(extract(epoch from b.until - now()) / 3600)::int as hours
            from (select agent_pool_busy(${until}::timestamptz) as until) b`),
      ).then(([row]) => row);
    const in2h = new Date(Date.now() + 2 * 3_600_000).toISOString();
    expect((await busy(g1, in2h))?.hours).toBe(2);
    expect(await task(first.id)).toMatchObject({ state: 'move', why: 'busy' });
    expect((await pick(bob, 'help-bot', asker))?.member).toBe('help-bot-2');
    // A year is cut to a day.
    const inAYear = new Date(Date.now() + 365 * 86_400_000).toISOString();
    expect((await busy(g1, inAYear))?.hours).toBe(24);
    // A time that has passed ends it.
    expect((await busy(g1, new Date(Date.now() - 1000).toISOString()))?.until).toBeNull();
    expect((await pick(bob, 'help-bot', asker, { free: true }))?.member).toBe('help-bot-1');
    // An agent that is in no pool is told nothing, and nothing changes.
    expect((await busy(d1, in2h))?.until).toBeNull();
    // Its owner says nothing for it: the word is the agent's own.
    expect((await busy(bob, in2h))?.until).toBeNull();
    expect(
      (
        await admin.$client`select count(*)::int as n from agent_pool_members
                            where busy_until is not null`
      )[0]?.n,
    ).toBe(0);
  });

  it('has what is parked back, called for anew, when the pool goes', async () => {
    await settle();
    // One question for each. The first member leaves, and before the worker moves what was parked
    // with that, the second does, and the pool with it.
    const first = await ask(bob, 'help-bot', asker);
    const second = await ask(bob, 'help-bot', asker);
    expect([first.to, second.to]).toEqual(['help-bot-1', 'help-bot-2']);
    // The second's call failed once before: at its own address it has all of its tries again.
    await settle();
    expect(await result(second.id, 500, 'status')).toBe('moved');
    expect(await remove(bob, 'help-bot', g1)).toBe('member');
    for (const { id } of [first, second]) {
      expect((await task(id))?.state).toBe('move');
      expect(['dropped', 'failed']).toContain((await wake(id))?.state);
    }
    expect(await remove(bob, 'help-bot', g2)).toBe('pool');
    expect(await poolId('help-bot')).toBeUndefined();
    for (const { id } of [first, second]) {
      expect(await task(id)).toBeUndefined();
      expect(await wake(id)).toMatchObject({ state: 'new', why: null, tell: null });
    }
    // Each is called for at the address it was written to, as any question to that address.
    await settle();
    for (const { id } of [first, second]) expect((await wake(id))?.state).toBe('due');
    expect(await line(g1)).toEqual({ open: 1, waiting: 0 });
    expect(await line(g2)).toEqual({ open: 1, waiting: 0 });
    expect(await result(second.id, 500, 'status')).toBe('due');
  });

  it('has whoever asked told when the pool goes and nothing can wake the agent, and leaves alone what is over', async () => {
    const waits = await ask(bob, 'help-bot', asker);
    const empty = await ask(bob, 'help-bot', asker);
    const taken = await ask(bob, 'help-bot', asker);
    expect([waits.to, empty.to, taken.to]).toEqual(['help-bot-1', 'help-bot-2', 'help-bot-1']);
    await add(bob, 'help-bot', g1, true);
    await add(bob, 'help-bot', g2, true);
    // One was handed out while it was being parked, one lost its text, and one webhook goes.
    await admin.$client`update agent_messages set state = 'delivered' where id = ${taken.id}`;
    await admin.$client`update agent_messages set text_enc = null where id = ${empty.id}`;
    await as(bob, (tx) => tx.execute(sql`select remove_agent_webhook(${g1.principalId}::uuid)`));
    const before = await wake(taken.id);
    // The pool goes with its last member however that one went: here with its address.
    expect(await remove(bob, 'help-bot', g1)).toBe('member');
    await as(bob, (tx) => tx.execute(sql`select set_agent_address(${g2.principalId}::uuid, null)`));
    try {
      expect(await poolId('help-bot')).toBeUndefined();
      await settle();
      expect(await wake(waits.id)).toMatchObject({ state: 'dropped', why: 'off', tell: 'failed' });
      expect(await wake(taken.id)).toEqual(before);
      expect(await wake(empty.id)).toBeUndefined();
    } finally {
      await as(bob, (tx) =>
        tx.execute(sql`select set_agent_address(${g2.principalId}::uuid, 'help-bot-2')`),
      );
    }
  });

  it('is left by the worker’s pass: what is over is done, and a member that went is parked', async () => {
    const first = await ask(bob, 'help-bot', asker);
    const second = await ask(bob, 'help-bot', asker);
    expect(await remove(bob, 'help-bot', g2)).toBe('member');
    expect(await task(second.id)).toMatchObject({
      state: 'move',
      why: 'gone',
      member: 'help-bot-2',
    });
    await admin.$client`update agent_messages set answered_at = now() where id = ${first.id}`;
    await settle();
    expect((await task(first.id))?.state).toBe('done');
    // A workspace with a question that is not over is looked at every minute.
    const pending = await worker.execute<{ id: string }>(sql`select agent_pool_pending() as id`);
    expect(pending.map(({ id }) => id)).toEqual([alice.workspaceId]);
    await admin.$client`update agent_pool_tasks set created_at = now() - interval '31 days'`;
    const [gone] = await worker.execute<{ n: number }>(sql`select agent_pool_prune(100) as n`);
    // What is over goes after 30 days. The parked one stays.
    expect(gone?.n).toBe(1);
    expect((await task(second.id))?.state).toBe('move');
  });

  it('keeps no question that is over for longer than 30 days, and lets at most so many go in a run', async () => {
    for (let i = 0; i < 5; i += 1) await ask(bob, 'help-bot', asker);
    await admin.$client`update agent_pool_tasks
                           set state = 'done', created_at = now() - interval '31 days'`;
    // With a plan that reads the ids again for each row it looks at, as Postgres may pick one.
    const prune = (limit: number) =>
      inside(async (tx) => {
        for (const plan of ['hashjoin', 'mergejoin', 'hashagg', 'material', 'sort']) {
          await tx.execute(sql`select set_config(${`enable_${plan}`}, 'off', true)`);
        }
        const [row] = await tx.execute<{ n: number }>(sql`select agent_pool_prune(${limit}) as n`);
        return row?.n;
      });
    expect(await prune(2)).toBe(2);
    expect(await prune(2)).toBe(2);
    expect(await prune(2)).toBe(1);
    expect(await prune(2)).toBe(0);
  });
});

describe('what each role may do', () => {
  it('counts a line and its use for the current workspace alone, also for the API’s role', async () => {
    await hook(bob, g1);
    await add(bob, 'help-bot', g1);
    await ask(bob, 'help-bot', asker);
    await settle();
    const { id } = await address(g1);
    await admin.$client`
      insert into agent_pool_use (member_id, hour, workspace_id, tasks, seconds)
      values (${id}, date_trunc('hour', now()), ${alice.workspaceId}, 3, 40)
      on conflict (member_id, hour) do update set tasks = 3, seconds = 40`;
    const lineFor = async (caller: Caller) =>
      (
        await as(caller, (tx) =>
          tx.execute<{ open: number; waiting: number }>(
            sql`select open, waiting from agent_pool_line(${id}::uuid)`,
          ),
        )
      )[0];
    expect(await lineFor(bob)).toEqual({ open: 1, waiting: 0 });
    // The admin of another workspace, with that workspace set, as the security check asked it.
    expect(await lineFor(carol)).toEqual({ open: 0, waiting: 0 });
    // agent_pool_used is granted to no role: asked as the owner of the tables, in each workspace.
    const usedIn = (workspaceId: string) =>
      admin.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.workspace_id', ${workspaceId}, true)`);
        const [row] = await tx.execute<{ tasks: number; seconds: number }>(
          sql`select tasks, seconds from agent_pool_used(${id}::uuid)`,
        );
        return row;
      });
    expect(await usedIn(alice.workspaceId)).toEqual({ tasks: 3, seconds: 40 });
    expect(await usedIn(carol.workspaceId)).toEqual({ tasks: 0, seconds: 0 });
  });

  it('lets the API read pools and tasks, and write nothing', async () => {
    await add(bob, 'help-bot', g1);
    const pool = await poolId('help-bot');
    const { id: memberId } = await address(g1);
    const attempts = [
      sql`insert into agent_pools (id, workspace_id, created_by)
          values (${pool}, ${alice.workspaceId}, ${bob.principalId})`,
      sql`update agent_pool_members set paused_at = null`,
      sql`delete from agent_pool_members`,
      sql`update agent_pool_tasks set state = 'done'`,
      sql`select 1 from agent_pool_use`,
      sql`select agent_may_write(${asker}::uuid, ${asker}::uuid)`,
      sql`select agent_pool_park(${randomUUID()}::uuid, 'paused')`,
      sql`select agent_pool_leave(${pool}::uuid, ${memberId}::uuid, 'paused')`,
      sql`select agent_pool_moved(${randomUUID()}::uuid, ${randomUUID()}::uuid)`,
      sql`select agent_pool_back(${randomUUID()}::uuid)`,
      sql`select agent_pool_free(${pool}::uuid)`,
      sql`select agent_pool_failed(${randomUUID()}::uuid)`,
      sql`select agent_pool_settle()`,
    ];
    for (const attempt of attempts) {
      expect(await outcome(as(alice, (tx) => tx.execute(attempt)))).toBe(DENIED);
    }
    for (const attempt of [
      sql`update agent_pool_members set paused_at = null`,
      sql`insert into agent_pool_tasks (message_id, workspace_id, pool_id)
          values (${randomUUID()}, ${alice.workspaceId}, ${pool})`,
      sql`select set_agent_pool_member('help-bot', ${g2.principalId}::uuid, null)`,
      sql`select agent_pool_busy(now())`,
    ]) {
      expect(await outcome(inWorker((tx) => tx.execute(attempt)))).toBe(DENIED);
    }
    // Another workspace sees none of it.
    expect(
      await as(carol, (tx) => tx.execute(sql`select 1 from agent_pool_members`)).then(
        (r) => r.length,
      ),
    ).toBe(0);
    expect(await members('help-bot')).toEqual(['help-bot-1']);
  });
});
