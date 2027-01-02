// DEV-34829: the wake webhook of a fixed address, as the database holds it
// (sql/435-agent-webhooks.sql). Who may set one and what each role may do with the two tables, which
// message gets a row, the order of the line of an agent that takes one task at a time, what the worker
// writes of a call, the day after which a webhook that only fails goes off, and how long one lives:
// while whoever gave where it calls could give it now.
// The calls themselves and the notices are in apps/api/test/acceptance/98-wake-webhook.test.ts.

import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Caller, type Db, type Tx, withPrincipal, withWorkspaceWorker } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const DENIED = '42501';
const FORBIDDEN = 'OB403';
const NO_ADDRESS = '23503';
const INCOMPLETE = '22023';
const CHANGED = '40001';

let database: TestDatabase;
let admin: Db;
let app: Db;
let worker: Db;
let alice: Caller; // the admin of workspace a, a person
let bob: Caller; // an editor of a, the owner of the agent
let dave: Caller; // another editor of a
let carol: Caller; // the admin of another workspace
let erin: Caller; // a second admin of a
let grok: Caller; // bob's agent, with the fixed address help-bot
let team: Caller; // an agent of the workspace nobody was picked for, with the fixed address team-bot
let teamAddress: string;
let addressId: string;
let fixed: string; // the session behind help-bot
let asker: string; // a session of bob's that asks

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
const inWorker = <T>(run: (tx: Tx) => Promise<T>, of = alice) =>
  withWorkspaceWorker(worker, of.workspaceId, run);

const member = async (
  of: Caller,
  name: string,
  role: 'editor' | 'admin' = 'editor',
): Promise<Caller> => {
  const [user] = await admin.$client`
    insert into principals (kind, display_name, email)
    values ('user', ${name}, ${`${name}@hooks-a.test`}) returning id`;
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${of.workspaceId}, ${user?.id}, ${role})`;
  return { ...of, principalId: user?.id, actsAs: user?.id, role, displayName: name };
};

type Key = { prefix?: string; paused?: boolean; expires?: string };
/**
 * The keys an agent has from now on, in place of the ones it had: each not revoked, and paused, for
 * one folder or with an end (an interval from now, '-1 hour' for one that is over) where it says so.
 * Answers their ids. The triggers of 434 see each, so the address is open or closed by them.
 */
const keys = async (of: Caller, ...list: Key[]): Promise<string[]> => {
  await admin.$client`delete from agent_keys where agent_principal_id = ${of.principalId}`;
  const ids: string[] = [];
  for (const key of list) {
    const [row] = await admin.$client`
      insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes,
                              path_prefix, expires_at)
      values (${of.workspaceId}, ${of.principalId}, ${randomUUID()}, 'hash', '{read,write}',
              ${key.prefix ?? null}, now() + ${key.expires ?? null}::interval)
      returning id`;
    if (key.paused) {
      await admin.$client`update agent_keys set paused_at = now() where id = ${row?.id}`;
    }
    ids.push(row?.id);
  }
  return ids;
};

type Set = {
  id?: string;
  url?: string | null;
  key?: string | null;
  on?: boolean | null;
  one?: boolean | null;
  minutes?: number | null;
  text?: boolean | null;
};
/** set_agent_webhook as `by`, for the address of `of`. A new row gets an address and a key unless told. */
const set = (by: Caller, of: Caller, o: Set = {}) =>
  as(by, (tx) =>
    tx.execute<{ id: string }>(sql`
      select set_agent_webhook(${of.principalId}::uuid, ${o.id ?? randomUUID()}::uuid,
               ${o.url === undefined ? 'url' : o.url}::bytea, ${o.key === undefined ? 'key' : o.key}::bytea,
               ${o.on ?? null}::boolean, ${o.one ?? null}::boolean, ${o.minutes ?? null}::integer,
               ${o.text ?? null}::boolean) as id`),
  ).then(([row]) => row?.id as string);
const hookOf = async (address: string) =>
  (
    await admin.$client`
      select id, enabled, one_at_a_time as one, task_minutes as minutes, send_text as text,
             failing_since is not null as failing, off_why as why, off_at is not null as "offAt",
             set_by as "setBy", convert_from(url_enc, 'utf8') as url, convert_from(key_enc, 'utf8') as key
        from agent_webhooks where address_id = ${address}`
  )[0];
const hook = () => hookOf(addressId);
const takes = async (address = addressId): Promise<boolean> =>
  (
    await worker.execute<{ takes: boolean }>(
      sql`select agent_address_takes(${address}::uuid) as takes`,
    )
  )[0]?.takes as boolean;

let sent = 0;
/** A message that is ready for the fixed session, as a send leaves it. Answers its id. */
const send = async (
  kind: 'note' | 'question' | 'answer' | 'notice',
  o: { replyTo?: string; to?: string; toPerson?: string } = {},
): Promise<string> => {
  const id = randomUUID();
  sent += 1;
  await admin.$client`
    insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                to_person_id, ref, reply_to, text_enc, ready_at, created_at)
    values (${id}, ${alice.workspaceId}, ${kind}, 'ready', ${kind === 'notice' ? null : asker},
            ${bob.principalId}, ${o.to ?? fixed}, ${o.toPerson ?? bob.principalId},
            ${kind === 'question' ? `q${sent}` : null}, ${o.replyTo ?? null},
            '\\x01', now(), now() + ${sent} * interval '1 millisecond')`;
  return id;
};
type Wake = {
  state: string;
  task: boolean;
  place: number | null;
  tell: string | null;
  tries: number;
  status: number | null;
  fault: string | null;
  why: string | null;
  open: boolean;
};
const wake = async (messageId: string): Promise<Wake | undefined> =>
  (
    await admin.$client<Wake[]>`
      select state, task, place, tell, attempts as tries, status, fault, closed_why as why,
             task and closed_at is null as open
        from agent_wakes where message_id = ${messageId}`
  )[0];
const wakeId = async (messageId: string): Promise<string> =>
  (await admin.$client`select id from agent_wakes where message_id = ${messageId}`)[0]?.id;
const settle = () =>
  inWorker((tx) => tx.execute<{ n: number }>(sql`select agent_wakes_settle() as n`)).then(
    ([row]) => row?.n,
  );
const result = (
  messageId: string,
  status: number | null,
  fault: string | null,
  retry: number | null,
) =>
  wakeId(messageId).then((id) =>
    inWorker((tx) =>
      tx.execute<{ state: string | null }>(sql`
        select agent_wake_result(${id}::uuid, ${status}::integer, ${fault}::text,
                                 ${retry}::integer) as state`),
    ).then(([row]) => row?.state ?? null),
  );
/** Picks the person the team agent answers for, as an admin does, or nobody. */
const person = (to: Caller | null) =>
  as(alice, (tx) =>
    tx.execute(
      sql`select set_agent_person(${team.principalId}::uuid, ${to?.principalId ?? null}::uuid)`,
    ),
  );
const sessionOf = async (address: string): Promise<string> =>
  (await admin.$client`select session_id as id from agent_addresses where id = ${address}`)[0]?.id;
/** A member's role from now on, as PATCH members/{id} leaves it. */
const role = (who: Caller, to: 'admin' | 'editor') =>
  admin.$client`update workspace_members set role = ${to}
                 where workspace_id = ${alice.workspaceId} and principal_id = ${who.principalId}`;
/** Whether a person could give an address where to call now, as the worker asks it. */
const gives = async (who: Caller, address: string): Promise<boolean> =>
  (
    await worker.execute<{ gives: boolean }>(
      sql`select agent_webhook_gives(${who.principalId}::uuid, ${address}::uuid) as gives`,
    )
  )[0]?.gives as boolean;
/** The agent took a message: it was handed out, as `take` leaves it. */
const handOut = (messageId: string) =>
  admin.$client`
    update agent_messages set state = 'delivered', delivered_at = now() where id = ${messageId}`;
/** The audit events of webhooks that the worker removed, oldest first. */
const lapsed = async () => [
  ...(await admin.$client`
    select actor_principal_id as actor, resource_kind as kind, resource_id as id, detail
      from audit_events
     where workspace_id = ${alice.workspaceId} and action = 'agent.webhook'
       and detail ->> 'why' = 'giver'
     order by seq`),
];
const pending = () =>
  worker
    .execute<{ id: string }>(sql`select agent_wakes_pending() as id`)
    .then((rows) => rows.map(({ id }) => id));

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  worker = database.connect('worker');
  alice = await seed(admin, 'hooks-a');
  carol = await seed(admin, 'hooks-c');
  bob = await member(alice, 'bob');
  dave = await member(alice, 'dave');
  erin = await member(alice, 'erin', 'admin');
  await admin.$client`update workspaces set agent_messages = true
                       where id in (${alice.workspaceId}, ${carol.workspaceId})`;
  const [row] = await admin.$client`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'grok', ${alice.workspaceId}, 'user', ${bob.principalId}) returning id`;
  grok = {
    ...bob,
    kind: 'agent',
    principalId: row?.id,
    displayName: 'grok',
    ownerPrincipalId: bob.principalId,
    actsAs: bob.principalId,
  };
  await as(bob, (tx) =>
    tx.execute(sql`select set_agent_address(${grok.principalId}::uuid, 'help-bot')`),
  );
  await as(bob, (tx) =>
    tx.execute(sql`select set_agent_address(${bob.principalId}::uuid, 'bobs-claude')`),
  );
  const [ours] = await admin.$client`
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', 'team', ${alice.workspaceId}, 'workspace') returning id`;
  team = {
    ...alice,
    kind: 'agent',
    principalId: ours?.id,
    displayName: 'team',
    ownerPrincipalId: null,
    actsAs: ours?.id,
  };
  await as(alice, (tx) =>
    tx.execute(sql`select set_agent_address(${team.principalId}::uuid, 'team-bot')`),
  );
  await keys(team, {});
  const [address] = await admin.$client`
    select id, session_id as session from agent_addresses where address = 'help-bot'`;
  addressId = address?.id;
  fixed = address?.session;
  teamAddress = (await admin.$client`select id from agent_addresses where address = 'team-bot'`)[0]
    ?.id;
  asker = randomUUID();
  await admin.$client`
    insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id,
                                harness, client_session)
    values (${asker}, ${alice.workspaceId}, 'ask1', ${bob.principalId}, ${bob.principalId}, ${asker},
            ${asker}, 'claude-code', ${asker})`;
});
afterAll(() => database?.drop());

/** Every test starts with no webhook and no calls, and the agent with one key that opens everything. */
beforeEach(async () => {
  await admin.$client`delete from agent_wakes`;
  await admin.$client`delete from agent_webhooks`;
  await keys(grok, {});
});

describe('who sets a webhook', () => {
  it('is the person the address answers for. An admin who is not that person only switches it off or removes it', async () => {
    const id = randomUUID();
    expect(await set(bob, grok, { id })).toBe(id);
    expect(await hook()).toEqual({
      id,
      enabled: true,
      one: true,
      minutes: 120,
      text: false,
      failing: false,
      why: null,
      offAt: false,
      setBy: bob.principalId,
      url: 'url',
      key: 'key',
    });
    const keep = { id, url: null, key: null };
    // The owner changes it: who gave the address it calls stays.
    expect(await set(bob, grok, { ...keep, minutes: 30, one: false })).toBe(id);
    const mine = { minutes: 30, one: false, enabled: true, setBy: bob.principalId, url: 'url' };
    expect(await hook()).toMatchObject(mine);
    // An admin of the workspace is not that person: no address of their own, no key, no setting.
    for (const change of [
      { id, url: 'admins-url', key: 'admins-key' },
      { id, url: 'admins-url', key: 'admins-key', on: false },
      { ...keep, minutes: 2_147_483_647 },
      { ...keep, one: true },
      { ...keep, text: false },
      { ...keep, text: true },
      { ...keep, on: false, minutes: 5 },
      { ...keep, on: true },
      keep,
    ]) {
      expect([change, await outcome(set(alice, grok, change))]).toEqual([change, FORBIDDEN]);
    }
    expect(await hook()).toMatchObject(mine);
    // They switch it off, and that is all: the address and who gave it stay.
    expect(await set(alice, grok, { ...keep, on: false })).toBe(id);
    expect(await hook()).toMatchObject({ ...mine, enabled: false, offAt: true });
    expect(await outcome(set(alice, grok, { ...keep, on: true }))).toBe(FORBIDDEN);
    expect(await set(bob, grok, { ...keep, on: true })).toBe(id);
    expect(await hook()).toMatchObject(mine);
    // Another member, the agent with its own key, and an admin of another workspace: nothing.
    const remove = (by: Caller) =>
      as(by, (tx) =>
        tx.execute<{ gone: boolean }>(
          sql`select remove_agent_webhook(${grok.principalId}::uuid) as gone`,
        ),
      ).then(([row]) => row?.gone);
    for (const other of [dave, grok, carol]) {
      expect(await outcome(set(other, grok, { id }))).toBe(FORBIDDEN);
      expect(await outcome(set(other, grok, { ...keep, on: false }))).toBe(FORBIDDEN);
      expect(await outcome(remove(other))).toBe(FORBIDDEN);
    }
    expect(await hook()).toMatchObject(mine);
    // An admin removes it.
    expect(await remove(alice)).toBe(true);
    expect(await hook()).toBeUndefined();
    // And sets none where there is none.
    expect(await outcome(set(alice, grok))).toBe(FORBIDDEN);
    expect(await hook()).toBeUndefined();
  });

  it('says what each caller is to a webhook: its person, an admin, a team agent’s admin, or nobody', async () => {
    const right = (by: Caller, of: Caller) =>
      as(by, (tx) =>
        tx.execute<{ right: string | null }>(
          sql`select agent_webhook_right(${of.principalId}::uuid) as "right"`,
        ),
      ).then(([row]) => row?.right ?? null);
    // An owned agent: its owner, and an admin who is not.
    expect(await right(bob, grok)).toBe('own');
    expect(await right(alice, grok)).toBe('admin');
    expect(await right(erin, grok)).toBe('admin');
    // A person's own address.
    expect(await right(bob, bob)).toBe('own');
    expect(await right(alice, bob)).toBe('admin');
    // A team agent nobody was picked for answers for no person: its admins, as before.
    expect(await right(alice, team)).toBe('team');
    expect(await right(erin, team)).toBe('team');
    // Nobody: another member, an agent's own key, another workspace, a principal with no address.
    for (const [by, of] of [
      [dave, grok],
      [grok, grok],
      [carol, grok],
      [dave, bob],
      [bob, team],
      [team, team],
      [dave, dave],
      [alice, dave],
    ] as const) {
      expect([by.displayName, of.displayName, await right(by, of)]).toEqual([
        by.displayName,
        of.displayName,
        null,
      ]);
    }
  });

  it('a team agent nobody was picked for is set by its admins, and never sends a text', async () => {
    const id = await set(alice, team);
    expect(await hookOf(teamAddress)).toMatchObject({ url: 'url', setBy: alice.principalId });
    const keep = { id, url: null, key: null };
    await set(erin, team, { ...keep, minutes: 15 });
    await set(erin, team, { id, url: 'erins-url', key: 'erins-key' });
    expect(await hookOf(teamAddress)).toMatchObject({
      url: 'erins-url',
      minutes: 15,
      setBy: erin.principalId,
      text: false,
    });
    // No person's messages are an admin's to send on.
    expect(await outcome(set(alice, team, { ...keep, text: true }))).toBe(FORBIDDEN);
    expect(await outcome(set(erin, team, { id, url: 'u', key: 'k', text: true }))).toBe(FORBIDDEN);
    // A row that says so all the same loses it with the next change.
    await admin.$client`update agent_webhooks set send_text = true where id = ${id}`;
    await set(alice, team, { ...keep, one: false });
    expect(await hookOf(teamAddress)).toMatchObject({ text: false, one: false });
    // Nobody else: bob, the agent's own key.
    expect(await outcome(set(bob, team, { ...keep, on: false }))).toBe(FORBIDDEN);
    expect(await outcome(set(team, team, { ...keep, on: false }))).toBe(FORBIDDEN);
  });

  it('the text of a message goes only to an address that the person it answers for gave', async () => {
    // The security check's three steps: the owner has the text on, an admin gives an address of their
    // own, and the owner switches the text on again without an address. The second is refused now, so
    // the address the text goes to is still the owner's.
    const id = await set(bob, grok, { text: true });
    const keep = { id, url: null, key: null };
    expect(await hook()).toMatchObject({ text: true, url: 'url', setBy: bob.principalId });
    expect(await outcome(set(alice, grok, { id, url: 'admins-url', key: 'admins-key' }))).toBe(
      FORBIDDEN,
    );
    await set(bob, grok, { ...keep, text: true });
    expect(await hook()).toMatchObject({ text: true, url: 'url', setBy: bob.principalId });

    // An address that somebody else gave, however it came to be there: the text is not switched on
    // for it alone, and is not kept for it.
    await admin.$client`update agent_webhooks set set_by = ${alice.principalId}, send_text = false where id = ${id}`;
    expect(await outcome(set(bob, grok, { ...keep, text: true }))).toBe(FORBIDDEN);
    expect(await hook()).toMatchObject({ text: false });
    await admin.$client`update agent_webhooks set send_text = true where id = ${id}`;
    await set(bob, grok, { ...keep, minutes: 45 });
    expect(await hook()).toMatchObject({ text: false, minutes: 45, setBy: alice.principalId });
    // With an address in the same call it is, and from then on for that address.
    await set(bob, grok, { id, url: 'bobs-url', key: 'bobs-key', text: true });
    expect(await hook()).toMatchObject({ text: true, url: 'bobs-url', setBy: bob.principalId });
    await set(bob, grok, { ...keep, text: false });
    await set(bob, grok, { ...keep, text: true });
    await set(bob, grok, { id, url: 'bobs-next', key: 'bobs-key' });
    expect(await hook()).toMatchObject({ text: true, url: 'bobs-next' });
    // An admin who switches it off changes nothing of that.
    await set(alice, grok, { ...keep, on: false });
    expect(await hook()).toMatchObject({ text: true, enabled: false, setBy: bob.principalId });
    // Never an admin, on an address without a webhook either.
    await admin.$client`delete from agent_webhooks`;
    expect(await outcome(set(alice, grok, { text: true }))).toBe(FORBIDDEN);
    expect(await hook()).toBeUndefined();
  });

  it('a webhook goes when the person its address answers for changes, to another person or to nobody, whoever gave it', async () => {
    try {
      // Nobody's: an admin gave it. The same admin is picked: it goes all the same, as the agent
      // answers for somebody it did not answer for when the address was given.
      await set(alice, team);
      await person(alice);
      expect(await hookOf(teamAddress)).toBeUndefined();
      // The person picked gives their own, with the text of their messages.
      const id = await set(alice, team, { text: true });
      expect(await hookOf(teamAddress)).toMatchObject({ setBy: alice.principalId, text: true });
      // Another admin is not that person, and reads no address.
      expect(await outcome(set(erin, team, { id, url: null, key: null, minutes: 5 }))).toBe(
        FORBIDDEN,
      );
      // Nobody's again: whoever gave it is still an admin, and it goes. Else every admin would read
      // from then on where a person said their own agent calls. Whoever waited is told.
      const waits = await send('question', {
        to: await sessionOf(teamAddress),
        toPerson: alice.principalId,
      });
      expect(await wake(waits)).toMatchObject({ state: 'new' });
      await person(null);
      expect(await hookOf(teamAddress)).toBeUndefined();
      expect(await wake(waits)).toMatchObject({ state: 'dropped', why: 'off', tell: 'failed' });
      // An admin gives one for nobody's agent. Somebody else is picked: gone.
      await set(alice, team);
      await person(erin);
      expect(await hookOf(teamAddress)).toBeUndefined();
      // The person picked sets their own, as they may name the address: an admin here.
      await set(erin, team);
      expect(await hookOf(teamAddress)).toMatchObject({ setBy: erin.principalId });
      // Picked away from them: gone again.
      await person(alice);
      expect(await hookOf(teamAddress)).toBeUndefined();
      // The person an owned agent or a person's own address answers for never changes: a name that
      // is given again, and a session that had ended, keep the webhook its person gave.
      await set(bob, grok);
      await admin.$client`update agent_sessions set state = 'ended', ended_at = now()
                           where id = ${await sessionOf(addressId)}`;
      await as(bob, (tx) =>
        tx.execute(sql`select set_agent_address(${grok.principalId}::uuid, 'help-bot')`),
      );
      expect(await sessionOf(addressId)).not.toBe(fixed);
      expect(await hook()).toMatchObject({ setBy: bob.principalId });
    } finally {
      await person(null);
      fixed = await sessionOf(addressId);
    }
  });

  it('needs a fixed address, an address with its key, and the row the caller read', async () => {
    // dave has no fixed address.
    expect(await outcome(set(dave, dave))).toBe(NO_ADDRESS);
    // A new one comes with both.
    expect(await outcome(set(bob, grok, { url: null }))).toBe(INCOMPLETE);
    expect(await outcome(set(bob, grok, { key: null }))).toBe(INCOMPLETE);
    expect(await outcome(set(bob, grok, { url: null, key: null }))).toBe(INCOMPLETE);
    const id = await set(bob, grok);
    // A new address without its key would send the stored key to that address. Nor a key alone.
    expect(await outcome(set(bob, grok, { id, url: 'elsewhere', key: null }))).toBe(INCOMPLETE);
    expect(await outcome(set(bob, grok, { id, url: null, key: 'other' }))).toBe(INCOMPLETE);
    // What was encrypted for another row's id is not written into this one.
    expect(await outcome(set(bob, grok, { id: randomUUID() }))).toBe(CHANGED);
    expect(await hook()).toMatchObject({ id, url: 'url', key: 'key' });
    expect(await set(bob, grok, { id, url: 'new-url', key: 'new-key' })).toBe(id);
    expect(await hook()).toMatchObject({ url: 'new-url', key: 'new-key' });
  });

  it('is nobody while the workspace has messages off', async () => {
    await admin.$client`update workspaces set agent_messages = false where id = ${alice.workspaceId}`;
    try {
      expect(await outcome(set(bob, grok))).toBe(FORBIDDEN);
    } finally {
      await admin.$client`update workspaces set agent_messages = true where id = ${alice.workspaceId}`;
    }
  });

  it('removes it with its key, and says whether there was one', async () => {
    const remove = () =>
      as(bob, (tx) =>
        tx.execute<{ gone: boolean }>(
          sql`select remove_agent_webhook(${grok.principalId}::uuid) as gone`,
        ),
      ).then(([row]) => row?.gone);
    expect(await remove()).toBe(false);
    await set(bob, grok);
    expect(await remove()).toBe(true);
    expect(await hook()).toBeUndefined();
  });
});

describe('what each role may do', () => {
  it('the API reads the two tables of its workspace and writes neither', async () => {
    await set(bob, grok);
    const question = await send('question');
    const read = (caller: Caller, table: string) =>
      as(caller, (tx) => tx.execute(sql.raw(`select id from ${table}`))).then(
        (rows) => rows.length,
      );
    expect([await read(dave, 'agent_webhooks'), await read(dave, 'agent_wakes')]).toEqual([1, 1]);
    expect([await read(carol, 'agent_webhooks'), await read(carol, 'agent_wakes')]).toEqual([0, 0]);
    for (const statement of [
      `insert into agent_webhooks (workspace_id, address_id, url_enc, key_enc)
       values ('${alice.workspaceId}', '${addressId}', 'u', 'k')`,
      `update agent_webhooks set url_enc = 'mine'`,
      `update agent_webhooks set enabled = false`,
      `delete from agent_webhooks`,
      `insert into agent_wakes (workspace_id, address_id, task)
       values ('${alice.workspaceId}', '${addressId}', false)`,
      `update agent_wakes set state = 'called'`,
      `delete from agent_wakes`,
    ]) {
      expect(await outcome(as(alice, (tx) => tx.execute(sql.raw(statement)))), statement).toBe(
        DENIED,
      );
    }
    // The worker's functions are not the API's, and the API's not the worker's.
    for (const call of [
      'select agent_wakes_settle()',
      `select agent_wake_result('${await wakeId(question)}', 200, null, null)`,
      'select agent_wakes_pending()',
      'select agent_wakes_prune(10)',
      `select agent_wakes_off('${addressId}')`,
      `select agent_wake_ready(m, null) from agent_messages m`,
    ]) {
      expect(await outcome(as(alice, (tx) => tx.execute(sql.raw(call)))), call).toBe(DENIED);
    }
    for (const call of [
      `select set_agent_webhook('${grok.principalId}', gen_random_uuid(), 'u', 'k', null, null, null, null)`,
      `select remove_agent_webhook('${grok.principalId}')`,
      `select agent_wakes_off('${addressId}')`,
    ]) {
      expect(await outcome(inWorker((tx) => tx.execute(sql.raw(call)))), call).toBe(DENIED);
    }
  });

  it('the worker changes what a call came to in its workspace, and no address or key', async () => {
    await set(bob, grok);
    await send('question');
    for (const statement of [
      `update agent_webhooks set url_enc = 'mine'`,
      `update agent_webhooks set key_enc = 'mine'`,
      `update agent_webhooks set enabled = true`,
      `delete from agent_webhooks`,
      `insert into agent_wakes (workspace_id, address_id, task)
       values ('${alice.workspaceId}', '${addressId}', false)`,
      `update agent_wakes set message_id = gen_random_uuid()`,
      `delete from agent_wakes`,
    ]) {
      expect(await outcome(inWorker((tx) => tx.execute(sql.raw(statement)))), statement).toBe(
        DENIED,
      );
    }
    expect(
      await outcome(inWorker((tx) => tx.execute(sql`update agent_wakes set tell = null`))),
    ).toBe('ok');
    // In another workspace it sees none of it.
    const elsewhere = await inWorker(
      (tx) => tx.execute(sql`select id from agent_wakes union all select id from agent_webhooks`),
      carol,
    );
    expect(elsewhere).toHaveLength(0);
  });
});

describe('which message gets a row', () => {
  it('a question, an answer, a person’s words and the notice that no answer comes. Never a note', async () => {
    await set(bob, grok);
    const question = await send('question');
    const reply = await send('answer', { replyTo: question });
    const noAnswer = await send('notice', { replyTo: question });
    const note = await send('note');
    const notice = await send('notice');
    expect(await wake(question)).toMatchObject({ state: 'new', task: true });
    for (const id of [reply, noAnswer]) {
      expect(await wake(id)).toMatchObject({ state: 'new', task: false });
    }
    expect(await wake(note)).toBeUndefined();
    expect(await wake(notice)).toBeUndefined();
    // Nothing for a session without a fixed address, and a row is written once.
    const other = await send('question', { to: asker });
    expect(await wake(other)).toBeUndefined();
    await admin.$client`update agent_messages set state = 'delivered' where id = ${question}`;
    const [countRow] = await admin.$client`select count(*)::int from agent_wakes`;
    expect(countRow?.count).toBe(3);
    expect(await pending()).toEqual([alice.workspaceId]);
  });

  it('as an open line hands it out: also a person’s words, and what its orchestrator wrote with the tool', async () => {
    const parent = randomUUID();
    const wakes = async (message: Record<string, unknown>, orchestrator: string | null = parent) =>
      (
        await admin.$client`
          select agent_message_wakes(
                   jsonb_populate_record(null::agent_messages, ${JSON.stringify(message)}::jsonb),
                   ${orchestrator}::uuid) as wakes`
      )[0]?.wakes;
    const note = { kind: 'note', by_person: false, by_terminal: false, from_id: randomUUID() };
    expect(await wakes(note)).toBe(false);
    expect(await wakes(note, null)).toBe(false);
    expect(await wakes({ ...note, kind: 'notice', from_id: null })).toBe(false);
    expect(await wakes({ ...note, kind: 'question' })).toBe(true);
    expect(await wakes({ ...note, kind: 'answer' })).toBe(true);
    expect(await wakes({ ...note, by_person: true })).toBe(true);
    expect(await wakes({ ...note, kind: 'notice', from_id: null, reply_to: randomUUID() })).toBe(
      true,
    );
    // From its orchestrator with the tool, and not from a terminal in the orchestrator's session.
    expect(await wakes({ ...note, from_id: parent })).toBe(true);
    expect(await wakes({ ...note, from_id: parent, by_terminal: true })).toBe(false);
  });

  it('none without a webhook, and none while it is off', async () => {
    expect(await wake(await send('question'))).toBeUndefined();
    const id = await set(bob, grok);
    await set(bob, grok, { id, url: null, key: null, on: false });
    expect(await wake(await send('question'))).toBeUndefined();
    expect(await pending()).toEqual([]);
    await set(bob, grok, { id, url: null, key: null, on: true });
    expect(await wake(await send('question'))).toMatchObject({ state: 'new' });
  });

  it('a message that waits for its check gets its row when it is ready', async () => {
    await set(bob, grok);
    const id = randomUUID();
    await admin.$client`
      insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, ref, text_enc)
      values (${id}, ${alice.workspaceId}, 'question', 'checking', ${asker}, ${bob.principalId},
              ${fixed}, ${bob.principalId}, 'qc', '\\x01')`;
    expect(await wake(id)).toBeUndefined();
    await admin.$client`update agent_messages set state = 'ready', ready_at = now() where id = ${id}`;
    expect(await wake(id)).toMatchObject({ state: 'new', task: true });
  });
});

describe('the line of an agent that takes one task at a time', () => {
  it('calls for the oldest question, and gives each other one its place', async () => {
    await set(bob, grok);
    const [one, two, three] = [
      await send('question'),
      await send('question'),
      await send('question'),
    ];
    const reply = await send('answer', { replyTo: one });
    expect(await settle()).toBe(4);
    expect(await wake(one)).toMatchObject({ state: 'due', open: true, tell: null, place: null });
    expect(await wake(two)).toMatchObject({ state: 'waiting', place: 2, tell: 'place' });
    expect(await wake(three)).toMatchObject({ state: 'waiting', place: 3, tell: 'place' });
    // What is no question never waits.
    expect(await wake(reply)).toMatchObject({ state: 'due', task: false });
    // Decided once: a second look changes nothing, and tells nobody twice.
    await inWorker((tx) => tx.execute(sql`update agent_wakes set tell = null`));
    expect(await settle()).toBe(0);
    expect(await wake(two)).toMatchObject({ state: 'waiting', place: 2, tell: null });

    // The call was taken: the turn stays the first one's until its answer.
    expect(await result(one, 200, null, null)).toBe('called');
    expect(await settle()).toBe(0);
    await admin.$client`update agent_messages set answered_at = now() where id = ${one}`;
    expect(await wake(one)).toMatchObject({ state: 'called', open: false, why: 'answered' });
    expect(await settle()).toBe(1);
    expect(await wake(two)).toMatchObject({ state: 'due', open: true, tell: null });
    expect(await wake(three)).toMatchObject({ state: 'waiting', place: 3 });
  });

  it('a question that is answered before its turn is not called for', async () => {
    await set(bob, grok);
    const [one, two] = [await send('question'), await send('question')];
    await settle();
    await admin.$client`update agent_messages set answered_at = now() where id = ${two}`;
    expect(await wake(two)).toMatchObject({ state: 'dropped', why: 'answered', tell: null });
    await admin.$client`update agent_messages set answered_at = now() where id = ${one}`;
    expect(await wake(one)).toMatchObject({ state: 'dropped', why: 'answered' });
    expect(await settle()).toBe(0);
  });

  it('a task gives its turn back when its time is up', async () => {
    const id = await set(bob, grok, { minutes: 30 });
    const [one, two] = [await send('question'), await send('question')];
    await settle();
    await result(one, 200, null, null);
    await admin.$client`update agent_wakes set opened_at = now() - interval '29 minutes'
                         where message_id = ${one}`;
    // The asker of the second was told its place.
    await inWorker((tx) => tx.execute(sql`update agent_wakes set tell = null`));
    expect(await settle()).toBe(0);
    expect(await pending()).toEqual([]);
    await admin.$client`update agent_wakes set opened_at = now() - interval '31 minutes'
                         where message_id = ${one}`;
    expect(await pending()).toEqual([alice.workspaceId]);
    expect(await settle()).toBe(2);
    expect(await wake(one)).toMatchObject({ state: 'called', open: false, why: 'time' });
    expect(await wake(two)).toMatchObject({ state: 'due', open: true });
    expect(id).toBe((await hook())?.id);
  });

  it('with one task at a time off, every question is due as it comes', async () => {
    await set(bob, grok, { one: false });
    const [one, two] = [await send('question'), await send('question')];
    expect(await settle()).toBe(2);
    expect(await wake(one)).toMatchObject({ state: 'due', open: true, tell: null });
    expect(await wake(two)).toMatchObject({ state: 'due', open: true, tell: null });
  });

  it('switched to all at once, the line goes out', async () => {
    const id = await set(bob, grok);
    const [one, two] = [await send('question'), await send('question')];
    await settle();
    expect(await wake(two)).toMatchObject({ state: 'waiting' });
    await set(bob, grok, { id, url: null, key: null, one: false });
    await settle();
    expect(await wake(one)).toMatchObject({ state: 'due' });
    expect(await wake(two)).toMatchObject({ state: 'due', tell: null });
  });

  it('switched off or removed, what waited is dropped and its asker told', async () => {
    const id = await set(bob, grok);
    const [one, two] = [await send('question'), await send('question')];
    const reply = await send('answer', { replyTo: one });
    await settle();
    await result(one, 200, null, null);
    await set(bob, grok, { id, url: null, key: null, on: false });
    expect(await hook()).toMatchObject({ enabled: false, why: null, offAt: true });
    // The one that was called keeps its state and has no turn any more.
    expect(await wake(one)).toMatchObject({ state: 'called', open: false, why: 'off', tell: null });
    expect(await wake(two)).toMatchObject({ state: 'dropped', why: 'off', tell: 'failed' });
    expect(await wake(reply)).toMatchObject({ state: 'dropped', why: 'off', tell: null });

    await set(bob, grok, { id, url: null, key: null, on: true });
    const three = await send('question');
    await as(bob, (tx) => tx.execute(sql`select remove_agent_webhook(${grok.principalId}::uuid)`));
    expect(await wake(three)).toMatchObject({ state: 'dropped', why: 'off', tell: 'failed' });
    // A row that came between the look and the removal is dropped by the worker.
    await admin.$client`
      insert into agent_wakes (workspace_id, address_id, message_id, task)
      values (${alice.workspaceId}, ${addressId}, ${randomUUID()}, true)`;
    expect(await settle()).toBe(1);
    const [leftRow] = await admin.$client`
      select count(*)::int as left from agent_wakes where state in ('new', 'waiting', 'due')`;
    expect(leftRow?.left).toBe(0);
  });
});

describe('an agent with no key that can take a message', () => {
  it('a key can take while it is not paused, over or for a folder of an open address. An app’s key that is over still can, while what renews it is good', async () => {
    expect(await takes()).toBe(true);
    await keys(grok);
    expect(await takes()).toBe(false);
    await keys(grok, { paused: true });
    expect(await takes()).toBe(false);
    await keys(grok, { expires: '-1 hour' });
    expect(await takes()).toBe(false);
    await keys(grok, { expires: '1 hour' });
    expect(await takes()).toBe(true);
    await keys(grok, { paused: true }, { expires: '-1 hour' }, {});
    expect(await takes()).toBe(true);
    // A key for one folder is the address only while no key opens everything (folderKeyHas): beside
    // a key that does, paused or not, it is refused there, so it takes nothing.
    await keys(grok, { prefix: 'projects/' });
    expect(await takes()).toBe(true);
    await keys(grok, { prefix: 'projects/' }, { paused: true });
    expect(await takes()).toBe(false);
    await keys(grok, { prefix: 'projects/', paused: true });
    expect(await takes()).toBe(false);

    // An app signed in: its key is over between two refreshes, and the call is what makes it refresh.
    const [key] = await keys(grok, { expires: '-1 hour' });
    const [client] = await admin.$client`
      insert into oauth_clients (client_id, name, redirect_uris)
      values (${randomUUID()}, 'an app', '{https://app.test/back}') returning id`;
    const [token] = await admin.$client`
      insert into oauth_refresh_tokens (agent_key, client, token_hash, expires_at)
      values (${key as string}, ${client?.id}, ${randomUUID()}, now() + interval '30 days')
      returning id`;
    expect(await takes()).toBe(true);
    await admin.$client`update oauth_refresh_tokens set used_at = now() where id = ${token?.id}`;
    expect(await takes()).toBe(false);
    await admin.$client`
      update oauth_refresh_tokens set used_at = null, expires_at = now() - interval '1 minute'
       where id = ${token?.id}`;
    expect(await takes()).toBe(false);
    // A paused key is not renewed into one that takes.
    await admin.$client`
      update oauth_refresh_tokens set expires_at = now() + interval '1 day' where id = ${token?.id}`;
    await admin.$client`update agent_keys set paused_at = now() where id = ${key as string}`;
    expect(await takes()).toBe(false);

    // A person signs in as themselves and has no key.
    const [mine] =
      await admin.$client`select id from agent_addresses where address = 'bobs-claude'`;
    expect(await takes(mine?.id)).toBe(true);
    expect(await takes(randomUUID())).toBe(false);
  });

  it('is not called for: what comes waits where it is, nobody is told, and it goes on when a key works', async () => {
    await set(bob, grok);
    const [key] = await keys(grok, { paused: true });
    const first = await send('question');
    const second = await send('question');
    const reply = await send('answer', { replyTo: first });
    for (const id of [first, second, reply]) expect(await wake(id)).toMatchObject({ state: 'new' });
    // The worker decides nothing for it, and has nothing to do in the workspace.
    expect(await settle()).toBe(0);
    for (const id of [first, second, reply]) {
      expect(await wake(id)).toMatchObject({ state: 'new', tell: null, place: null });
    }
    expect(await pending()).not.toContain(alice.workspaceId);

    // The key works again: the worker hears of it, and the line starts where it stood.
    const heard: string[] = [];
    const listening = await admin.$client.listen('agent_wakes', (workspace) => {
      heard.push(workspace);
    });
    try {
      await admin.$client`update agent_keys set paused_at = null where id = ${key as string}`;
      await expect.poll(() => heard).toEqual([alice.workspaceId]);
    } finally {
      await listening.unlisten();
    }
    expect(await pending()).toContain(alice.workspaceId);
    expect(await settle()).toBe(3);
    expect(await wake(first)).toMatchObject({ state: 'due', open: true });
    expect(await wake(second)).toMatchObject({ state: 'waiting', place: 2, tell: 'place' });
    expect(await wake(reply)).toMatchObject({ state: 'due' });
  });

  it('a line that is under way stands still too, with the time of its task', async () => {
    await set(bob, grok, { minutes: 10 });
    const first = await send('question');
    const second = await send('question');
    await settle();
    expect(await result(first, 200, null, null)).toBe('called');
    expect(await wake(second)).toMatchObject({ state: 'waiting', tell: 'place' });
    await admin.$client`update agent_wakes set tell = null`;
    const [key] = await keys(grok, { expires: '-1 minute' });
    // The task's time is up, and a try of another call is due: neither moves.
    await admin.$client`
      update agent_wakes set opened_at = now() - interval '11 minutes' where message_id = ${first}`;
    expect(await settle()).toBe(0);
    expect(await wake(first)).toMatchObject({ state: 'called', open: true });
    expect(await wake(second)).toMatchObject({ state: 'waiting' });
    expect(await pending()).not.toContain(alice.workspaceId);
    // A key that is made, or one whose end moves, is one that works.
    await admin.$client`
      update agent_keys set expires_at = now() + interval '1 hour' where id = ${key as string}`;
    expect(await pending()).toContain(alice.workspaceId);
    expect(await settle()).toBe(2);
    expect(await wake(first)).toMatchObject({ why: 'time', open: false });
    expect(await wake(second)).toMatchObject({ state: 'due', open: true });
  });

  it('a key that changes tells the worker only where the agent’s address has a webhook', async () => {
    const heard: string[] = [];
    const listening = await admin.$client.listen('agent_wakes', (workspace) => {
      heard.push(workspace);
    });
    try {
      await keys(grok, {}, { prefix: 'projects/' });
      await admin.$client`select pg_sleep(0.2)`;
      expect(heard).toEqual([]);
      await set(bob, grok);
      await admin.$client`update agent_keys set paused_at = now()
                           where agent_principal_id = ${grok.principalId}`;
      // Once for the statement: Postgres sends the same word of one transaction once.
      await expect.poll(() => heard).toEqual([alice.workspaceId]);
      // A key that was only used changes nothing a call hangs on.
      await admin.$client`update agent_keys set last_used_at = now()
                           where agent_principal_id = ${grok.principalId}`;
      await admin.$client`select pg_sleep(0.2)`;
      expect(heard).toHaveLength(1);
    } finally {
      await listening.unlisten();
    }
  });
});

describe('the minutes a task has', () => {
  it('are any whole number from 1 up: the largest stops no line and no look of the worker', async () => {
    const most = 2_147_483_647;
    const id = await set(bob, grok, { minutes: most });
    expect(await hook()).toMatchObject({ minutes: most });
    const first = await send('question');
    const second = await send('question');
    expect(await settle()).toBe(2);
    expect(await result(first, 200, null, null)).toBe('called');
    // A task that began a thousand years ago still has its time: about 4,083 years.
    await admin.$client`update agent_wakes set tell = null`;
    await admin.$client`
      update agent_wakes set opened_at = now() - interval '1000 years' where message_id = ${first}`;
    expect(await settle()).toBe(0);
    expect(await pending()).not.toContain(alice.workspaceId);
    expect(await wake(first)).toMatchObject({ state: 'called', open: true });
    expect(await wake(second)).toMatchObject({ state: 'waiting', place: 2 });
    // And one that began before that has not.
    await admin.$client`
      update agent_wakes set opened_at = now() - interval '4100 years' where message_id = ${first}`;
    expect(await pending()).toContain(alice.workspaceId);
    expect(await settle()).toBe(2);
    expect(await wake(first)).toMatchObject({ why: 'time', open: false });
    expect(await wake(second)).toMatchObject({ state: 'due' });
    // None, or less: the table refuses it.
    const keep = { id, url: null, key: null };
    expect(await outcome(set(bob, grok, { ...keep, minutes: 0 }))).toBe('23514');
    expect(await outcome(set(bob, grok, { ...keep, minutes: -5 }))).toBe('23514');
    expect(await hook()).toMatchObject({ minutes: most });
  });
});

describe('what came of a call', () => {
  it('a failure is tried again after its pause, and the last one tells the asker', async () => {
    await set(bob, grok);
    const one = await send('question');
    await settle();
    expect(await result(one, 500, 'status', 30)).toBe('due');
    expect(await wake(one)).toMatchObject({
      state: 'due',
      status: 500,
      fault: 'status',
      open: true,
    });
    const [waitRow] = await admin.$client`
      select extract(epoch from next_at - now())::int as wait from agent_wakes
       where message_id = ${one}`;
    expect(waitRow?.wait).toBeGreaterThan(25);
    expect(waitRow?.wait).toBeLessThanOrEqual(30);
    expect(await hook()).toMatchObject({ failing: true, enabled: true });
    expect(await pending()).toEqual([]);

    expect(await result(one, null, 'timeout', null)).toBe('failed');
    expect(await wake(one)).toMatchObject({
      state: 'failed',
      status: null,
      fault: 'timeout',
      tell: 'failed',
      open: false,
      why: 'failed',
    });
    // Over: a late answer of another worker changes nothing.
    expect(await result(one, 200, null, null)).toBeNull();
    expect(await wake(one)).toMatchObject({ state: 'failed' });
    // The next question has its turn.
    const two = await send('question');
    await settle();
    expect(await result(two, 204, null, null)).toBe('called');
    expect(await wake(two)).toMatchObject({ state: 'called', status: 204, fault: null });
    expect(await hook()).toMatchObject({ failing: false });
  });

  it('a call with nothing to send says nothing about the address', async () => {
    await set(bob, grok);
    const one = await send('question');
    await settle();
    expect(await result(one, null, 'gone', 30)).toBe('failed');
    expect(await wake(one)).toMatchObject({
      state: 'failed',
      fault: 'gone',
      tell: null,
      open: false,
    });
    expect(await hook()).toMatchObject({ failing: false, enabled: true });
  });

  it('a webhook whose calls failed for a day goes off, with one audit event that names no address', async () => {
    await set(bob, grok);
    const [one, two] = [await send('question'), await send('question')];
    await settle();
    await result(one, 503, 'status', 5);
    // 23 hours of failures: still on.
    await admin.$client`update agent_webhooks set failing_since = now() - interval '23 hours'`;
    expect(await result(one, 503, 'status', 5)).toBe('due');
    expect(await hook()).toMatchObject({ enabled: true });
    await admin.$client`update agent_webhooks set failing_since = now() - interval '24 hours 1 minute'`;
    expect(await result(one, null, 'connect', 5)).toBe('off');
    expect(await hook()).toMatchObject({
      enabled: false,
      why: 'failed',
      offAt: true,
      failing: true,
    });
    expect(await wake(one)).toMatchObject({ state: 'failed', fault: 'connect', tell: 'failed' });
    expect(await wake(two)).toMatchObject({ state: 'dropped', why: 'off', tell: 'failed' });
    // The owner is still to be told.
    expect(await pending()).toEqual([alice.workspaceId]);
    const events = await admin.$client`
      select actor_principal_id as actor, resource_kind as kind, resource_id as id, detail
        from audit_events where workspace_id = ${alice.workspaceId} and action = 'agent.webhook'`;
    expect([...events]).toEqual([
      {
        actor: '00000000-0000-0000-0000-000000000000',
        kind: 'agent_address',
        id: addressId,
        detail: { on: false, why: 'failed', failingSince: expect.any(String) },
      },
    ]);
    // Switched on again by its owner: it starts with no failure behind it.
    await set(bob, grok, { id: (await hook())?.id, url: null, key: null, on: true });
    expect(await hook()).toMatchObject({ enabled: true, why: null, offAt: false, failing: false });
  });

  it('one that was taken in between has no day of failures', async () => {
    await set(bob, grok, { one: false });
    const [one, two] = [await send('question'), await send('question')];
    await settle();
    await result(one, 500, 'status', 5);
    await admin.$client`update agent_webhooks set failing_since = now() - interval '2 days'`;
    expect(await result(two, 200, null, null)).toBe('called');
    expect(await result(one, 500, 'status', 5)).toBe('due');
    expect(await hook()).toMatchObject({ enabled: true, failing: true });
  });

  it('a try that failed for a message the agent took meanwhile has reached it: no next try, nobody to tell, and a question keeps its turn', async () => {
    await set(bob, grok);
    const [one, two] = [await send('question'), await send('question')];
    await settle();
    expect(await result(one, 500, 'status', 30)).toBe('due');
    // The receiver had started the agent, or it asked by itself: it took the question. The try
    // that is out is the last one, and fails too.
    await handOut(one);
    expect(await result(one, null, 'timeout', null)).toBe('reached');
    expect(await wake(one)).toMatchObject({
      state: 'called',
      status: null,
      fault: 'timeout',
      tell: null,
      open: true,
      why: null,
    });
    // Its turn is open until its answer or its time: the next question stays in line.
    await settle();
    expect(await wake(two)).toMatchObject({ state: 'waiting', place: 2 });
    expect(await pending()).toEqual([alice.workspaceId]); // the place to tell, and nothing to call
    await admin.$client`update agent_wakes set tell = null`;
    expect(await pending()).toEqual([]);
    // Over: a late answer of another worker changes nothing.
    expect(await result(one, 500, 'status', 5)).toBeNull();
    await admin.$client`update agent_messages set answered_at = now() where id = ${one}`;
    expect(await wake(one)).toMatchObject({ state: 'called', open: false, why: 'answered' });
    await settle();
    expect(await wake(two)).toMatchObject({ state: 'due' });

    // A message that is no question, taken between two tries: the worker makes no call for it and
    // says `gone`. What the try before answered stays, and the row is over.
    const answer = await send('answer', { replyTo: one });
    await settle();
    expect(await result(answer, 502, 'status', 5)).toBe('due');
    await handOut(answer);
    expect(await result(answer, null, 'gone', null)).toBe('reached');
    expect(await wake(answer)).toMatchObject({
      state: 'dropped',
      status: 502,
      fault: 'status',
      tell: null,
      open: false,
    });
  });

  it('a try for a message the agent took says nothing about the address: no day of failures ends with it, and a 2xx is still a call that was taken', async () => {
    await set(bob, grok, { one: false });
    const [one, two, three] = [
      await send('question'),
      await send('question'),
      await send('question'),
    ];
    await settle();
    await handOut(one);
    expect(await result(one, 500, 'status', 5)).toBe('reached');
    expect(await hook()).toMatchObject({ enabled: true, failing: false });
    await result(two, 500, 'status', 5);
    await admin.$client`update agent_webhooks set failing_since = now() - interval '2 days'`;
    await handOut(two);
    expect(await result(two, 500, 'status', null)).toBe('reached');
    expect(await hook()).toMatchObject({ enabled: true, failing: true });
    expect(await wake(two)).toMatchObject({ state: 'called', tell: null, open: true });
    await handOut(three);
    expect(await result(three, 200, null, null)).toBe('called');
    expect(await hook()).toMatchObject({ enabled: true, failing: false });
  });
});

describe('what the worker reads', () => {
  // The statements as sql/435-agent-webhooks.sql has them: a plan does not show inside a function.
  // With no rows a sequential scan is the cheapest for anything, so it is switched off: what is
  // left says whether an index fits the statement at all.
  const plan = (statement: string): Promise<string> =>
    admin.transaction(async (tx) => {
      await tx.execute(sql.raw('set local enable_seqscan = off'));
      const rows = await tx.execute<{ 'QUERY PLAN': string }>(
        sql.raw(`explain (costs off) ${statement}`),
      );
      return rows.map((row) => row['QUERY PLAN']).join('\n');
    });

  it('every look for what is not over yet, a question that waits too, fits the index of the work to do', async () => {
    // The first statement of agent_wakes_settle, which every pass runs.
    expect(
      await plan(`
        update agent_wakes k
           set state = 'dropped', next_at = null, closed_at = now(), closed_why = 'off',
               tell = case when k.task then 'failed' end
         where k.workspace_id = '${alice.workspaceId}' and k.state in ('new', 'waiting', 'due')
           and not exists (select 1 from agent_webhooks h
                            where h.address_id = k.address_id and h.enabled)`),
    ).toContain('agent_wakes_todo_idx');
  });

  it('the prune finds the rows that are over through an index of its own, oldest first', async () => {
    expect(
      await plan(`
        select o.id from agent_wakes o
         where o.created_at < now() - interval '30 days'
           and o.state in ('called', 'failed', 'dropped') and o.tell is null
           and (not o.task or o.closed_at is not null)
         order by o.created_at limit 5000
           for update skip locked`),
    ).toContain('agent_wakes_over_idx');
  });
});

describe('how long a webhook lives', () => {
  const right = (by: Caller, of: Caller) =>
    as(by, (tx) =>
      tx.execute<{ right: string | null }>(
        sql`select agent_webhook_right(${of.principalId}::uuid) as "right"`,
      ),
    ).then(([row]) => row?.right ?? null);
  const ONE_BRAIN = '00000000-0000-0000-0000-000000000000';

  it('while whoever gave where it calls could give it now: said of a person as agent_webhook_right says it of whoever is signed in', async () => {
    const bobs = (
      await admin.$client`select id from agent_addresses where address = 'bobs-claude'`
    )[0]?.id as string;
    const frank = await member(alice, 'frank-rights', 'admin');
    const everyone = [alice, erin, frank, bob, dave, carol, grok, team];
    /** For every person and every address: the one says yes exactly where the other says own or team. */
    const same = async (when: string) => {
      for (const who of everyone) {
        for (const [of, address] of [
          [grok, addressId],
          [bob, bobs],
          [team, teamAddress],
        ] as const) {
          const word = await right(who, of);
          expect([when, who.displayName, of.displayName, word, await gives(who, address)]).toEqual([
            when,
            who.displayName,
            of.displayName,
            word,
            word === 'own' || word === 'team',
          ]);
        }
      }
    };
    try {
      await same('nobody picked');
      expect(await gives(bob, addressId)).toBe(true);
      expect(await gives(alice, addressId)).toBe(false);
      expect(await gives(alice, teamAddress)).toBe(true);
      expect(await gives(frank, teamAddress)).toBe(true);
      // An admin is picked: they alone. Demoted, they are still its person, and may not name it.
      await person(frank);
      await same('an admin picked');
      expect(await gives(frank, teamAddress)).toBe(true);
      expect(await gives(alice, teamAddress)).toBe(false);
      await role(frank, 'editor');
      await same('the person picked is no admin');
      expect(await gives(frank, teamAddress)).toBe(false);
      // Nobody's again: an admin, and not who is none any more.
      await person(null);
      await same('a former admin');
      expect(await gives(frank, teamAddress)).toBe(false);
      await role(frank, 'admin');
      // Gone from the workspace: nothing, their own address included.
      await admin.$client`delete from workspace_members where principal_id = ${frank.principalId}`;
      await same('left');
      expect(await gives(frank, teamAddress)).toBe(false);
      // Nobody, and somebody who is no person.
      expect(await gives({ ...alice, principalId: randomUUID() }, teamAddress)).toBe(false);
      expect(await gives(alice, randomUUID())).toBe(false);
    } finally {
      await person(null);
    }
  });

  it('the worker removes one whose giver is no admin any more before anything is called, as a removal by hand does, with its audit event', async () => {
    const frank = await member(alice, 'frank-demoted', 'admin');
    const to = { to: await sessionOf(teamAddress), toPerson: team.principalId };
    await set(frank, team, { one: false });
    const before = await send('question', to);
    expect(await settle()).toBe(1);
    expect(await wake(before)).toMatchObject({ state: 'due', tries: 0 });
    const events = (await lapsed()).length;

    await role(frank, 'editor');
    // What was due, what comes now, and an answer: none is called for, and nothing is left to take.
    const [after, reply] = [
      await send('question', to),
      await send('answer', { ...to, replyTo: before }),
    ];
    expect(await pending()).toEqual([alice.workspaceId]);
    expect(await settle()).toBe(1);
    expect(await hookOf(teamAddress)).toBeUndefined();
    // As a removal by hand leaves them: whoever asked a question is told that the webhook is off.
    expect(await wake(before)).toMatchObject({
      state: 'dropped',
      why: 'off',
      tell: 'failed',
      tries: 0,
    });
    expect(await wake(after)).toMatchObject({
      state: 'dropped',
      why: 'off',
      tell: 'failed',
      tries: 0,
    });
    expect(await wake(reply)).toMatchObject({ state: 'dropped', why: 'off', tell: null });
    const [left] = await admin.$client`
      select count(*)::int as n from agent_wakes where state in ('new', 'waiting', 'due')`;
    expect(left?.n).toBe(0);
    // One event, as a removal by hand records it, from One Brain itself: no address and no key.
    expect((await lapsed()).slice(events)).toEqual([
      {
        actor: ONE_BRAIN,
        kind: 'agent',
        id: team.principalId,
        detail: { removed: true, why: 'giver' },
      },
    ]);
    // Once: the next look finds nothing.
    expect(await settle()).toBe(0);
    expect((await lapsed()).length).toBe(events + 1);
    // An admin of now gives it again.
    await set(alice, team);
    const next = await send('question', to);
    await settle();
    expect(await wake(next)).toMatchObject({ state: 'due' });
    expect(await hookOf(teamAddress)).toMatchObject({ setBy: alice.principalId });
  });

  it('and one whose giver left the workspace, also while a try waits for its next time or its agent has no key', async () => {
    const to = { to: await sessionOf(teamAddress), toPerson: team.principalId };
    const leaves = async (name: string) => {
      const frank = await member(alice, name, 'admin');
      await set(frank, team);
      return () =>
        admin.$client`delete from workspace_members where principal_id = ${frank.principalId}`;
    };
    // A question that was tried and waits for its next try, and an answer that does.
    let left = await leaves('frank-left');
    const asked = await send('question', to);
    const reply = await send('answer', { ...to, replyTo: asked });
    await settle();
    expect(await result(asked, 503, 'status', 600)).toBe('due');
    expect(await result(reply, 503, 'status', 600)).toBe('due');
    await left();
    expect(await settle()).toBe(1);
    expect(await hookOf(teamAddress)).toBeUndefined();
    expect(await wake(asked)).toMatchObject({ state: 'dropped', why: 'off', tell: 'failed' });
    expect(await wake(reply)).toMatchObject({ state: 'dropped', why: 'off', tell: null });

    // No try of a call that was out when it went is written as one that is due.
    await admin.$client`delete from agent_wakes`;
    left = await leaves('frank-left-2');
    const out = await send('question', to);
    await settle();
    await left();
    await settle();
    expect(await result(out, 200, null, null)).toBeNull();

    // An agent with no key that can take: nothing is called there anyway, and the webhook goes too.
    await admin.$client`delete from agent_wakes`;
    left = await leaves('frank-left-3');
    try {
      await keys(team, { paused: true });
      const held = await send('question', to);
      await left();
      await settle();
      expect(await hookOf(teamAddress)).toBeUndefined();
      expect(await wake(held)).toMatchObject({ state: 'dropped', why: 'off', tell: 'failed' });
    } finally {
      await keys(team, {});
    }
  });

  it('and one of the person picked for a team agent who is no admin any more: no call, and no text, goes where they said', async () => {
    const frank = await member(alice, 'frank-picked', 'admin');
    try {
      await person(frank);
      const to = { to: await sessionOf(teamAddress), toPerson: frank.principalId };
      await set(frank, team, { text: true });
      await role(frank, 'editor');
      // Still its person, and nothing is theirs to set, read or switch off.
      expect(await right(frank, team)).toBeNull();
      expect(await hookOf(teamAddress)).toMatchObject({ setBy: frank.principalId, text: true });
      const asked = await send('question', to);
      const events = (await lapsed()).length;
      await settle();
      expect(await hookOf(teamAddress)).toBeUndefined();
      expect(await wake(asked)).toMatchObject({ state: 'dropped', why: 'off', tries: 0 });
      expect((await lapsed()).slice(events)).toMatchObject([{ id: team.principalId }]);
    } finally {
      await person(null);
    }
  });

  it('one whose giver still could give it stays, whatever else changed', async () => {
    const to = { to: await sessionOf(teamAddress), toPerson: team.principalId };
    // Another admin is demoted, and a member leaves: neither gave it.
    const frank = await member(alice, 'frank-other', 'admin');
    await set(alice, team);
    await set(bob, grok);
    await role(frank, 'editor');
    await admin.$client`delete from workspace_members where principal_id = ${frank.principalId}`;
    const [ours, theirs] = [await send('question', to), await send('question')];
    expect(await settle()).toBe(2);
    expect(await wake(ours)).toMatchObject({ state: 'due' });
    expect(await wake(theirs)).toMatchObject({ state: 'due' });
    expect(await hookOf(teamAddress)).toMatchObject({ setBy: alice.principalId });
    expect(await hook()).toMatchObject({ setBy: bob.principalId });
  });
});

describe('what is kept', () => {
  it('the rows of calls that are over go after 30 days, at most so many a run', async () => {
    await set(bob, grok, { one: false });
    const first = await send('question');
    const old = [first, await send('question'), await send('answer', { replyTo: first })];
    const recent = await send('question');
    const open = await send('question');
    await settle();
    for (const id of [...old, recent]) await result(id, 200, null, null);
    await admin.$client`update agent_messages set answered_at = now()
                         where id in (${old[0] as string}, ${old[1] as string}, ${recent})`;
    await admin.$client`update agent_wakes set created_at = now() - interval '31 days'
                         where message_id <> ${recent}`;
    const prune = (limit: number) =>
      worker
        .execute<{ gone: number }>(sql`select agent_wakes_prune(${limit}) as gone`)
        .then(([row]) => row?.gone);
    expect(await prune(2)).toBe(2);
    expect(await prune(10)).toBe(1);
    expect(await prune(10)).toBe(0);
    // One that is not 30 days old, and an old one that still has its turn.
    expect(await wake(recent)).toMatchObject({ state: 'called' });
    expect(await wake(open)).toMatchObject({ state: 'due', open: true });
  });

  it('a webhook and its calls go with the address', async () => {
    // An agent of its own, so the address of this file's other tests stays.
    const [row] = await admin.$client`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', 'short-lived', ${alice.workspaceId}, 'user', ${bob.principalId}) returning id`;
    const other: Caller = { ...grok, principalId: row?.id, displayName: 'short-lived' };
    const name = (address: string | null) =>
      as(bob, (tx) =>
        tx.execute(sql`select set_agent_address(${other.principalId}::uuid, ${address}::text)`),
      );
    await name('short-bot');
    await set(bob, other);
    const [address] = await admin.$client`
      select id, session_id as session from agent_addresses where address = 'short-bot'`;
    await send('question', { to: address?.session });
    const left = async () =>
      (
        await admin.$client`
          select (select count(*)::int from agent_webhooks where address_id = ${address?.id}) as hooks,
                 (select count(*)::int from agent_wakes where address_id = ${address?.id}) as wakes`
      )[0];
    expect(await left()).toEqual({ hooks: 1, wakes: 1 });
    await name(null);
    expect(await left()).toEqual({ hooks: 0, wakes: 0 });
  });
});
