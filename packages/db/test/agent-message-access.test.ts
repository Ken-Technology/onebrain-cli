// DEV-33773: what an active access rule does to a message between agents, at the database level
// (sql/425-agent-message-access.sql): which one waits, who holds its key until it was judged, and what
// follows it once it was. Who asks the model is in packages/domain/test/messages/allowed.test.ts.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Caller, type Db, type Tx, withPrincipal, withWorkspaceWorker } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

type Session = { id: string; personId: string };
type Placed = { talk_id: string | null; job_id: string | null; audience_id: string };
type Values = { kind?: string; state?: string; keys?: string[] };

let database: TestDatabase;
let admin: Db;
let app: Db;
let worker: Db;
let alice: Caller; // the admin of workspace a
let bob: string; // an editor of it
let carol: Caller; // the admin of another workspace

const as = <T>(caller: Caller, run: (tx: Tx) => Promise<T>) => withPrincipal(app, caller, run);
const inWorker = <T>(run: (tx: Tx) => Promise<T>) =>
  withWorkspaceWorker(worker, alice.workspaceId, run);
const list = (ids: string[] | null) => sql`${ids && `{${ids.join(',')}}`}::uuid[]`;

/** A session of a person, in a job of its own. `key`: whose key started it, when not the person's own. */
const session = async (of: Caller, personId = of.principalId, key = personId): Promise<Session> => {
  const id = randomUUID();
  await admin.$client`
    insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id,
                                harness, client_session)
    values (${id}, ${of.workspaceId}, ${`s${id.slice(0, 8)}`}, ${key}, ${personId}, ${id}, ${id},
            'claude-code', ${id})`;
  return { id, personId };
};
/** An agent of the workspace whose person is `person`: it counts as them, and reads with its own keys. */
const teamAgent = async (person: Caller): Promise<Caller> => {
  const [row] = await admin.$client`
    insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
    values ('agent', ${`support bot ${randomUUID()}`}, ${person.workspaceId}, 'workspace',
            ${person.principalId})
    returning id`;
  return {
    ...person,
    principalId: row?.id,
    actsAs: row?.id,
    kind: 'agent',
    email: null,
    role: null,
  };
};
const insert = async (
  tx: Pick<Tx, 'execute'>,
  from: Session,
  to: Session,
  values: Values = {},
  placed: Placed | null = null,
) => {
  const id = randomUUID();
  const kind = values.kind ?? 'note';
  await tx.execute(sql`
    insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                to_person_id, text_enc, ready_at, talk_id, job_id, audience_id,
                                access_keys, access_checked_at)
    values (${id}::uuid, ${alice.workspaceId}::uuid, ${kind}, ${values.state ?? 'ready'},
            ${kind === 'notice' ? null : from.id}::uuid, ${from.personId}::uuid, ${to.id}::uuid,
            ${to.personId}::uuid, '\\x00', now(), ${placed?.talk_id ?? null}::uuid,
            ${placed?.job_id ?? null}::uuid, ${placed?.audience_id ?? null}::uuid,
            ${list(values.keys ?? null)}, ${values.keys ? sql`now()` : null})`);
  return id;
};
/** A message of Alice as a send makes it: placed, inserted and counted. */
const send = (from: Session, to: Session) =>
  as(alice, async (tx) => {
    const [placed] = await tx.execute<Placed>(sql`
      select talk_id, job_id, audience_id
        from place_agent_message(${from.id}::uuid, ${to.id}::uuid, 'note', null, null)`);
    const id = await insert(tx, from, to, {}, placed);
    await tx.execute(sql`select count_agent_message(${id}::uuid, 'the words', '{}'::text[])`);
    return { id, talk: placed?.talk_id as string };
  });
/** One Brain tells `to` about `about`, one of Alice's, as it does when both changed a file. */
const notice = async (about: Session, to: Session) => {
  const [low, high] = [about.id, to.id].sort() as [string, string];
  const id = randomUUID();
  await admin.$client`
    insert into agent_files (workspace_id, session_id, path_hash)
    values (${alice.workspaceId}, ${low}, 'a file'), (${alice.workspaceId}, ${high}, 'a file')
    on conflict do nothing`;
  await admin.$client`
    insert into agent_overlaps (workspace_id, first_id, second_id, path_hash)
    values (${alice.workspaceId}, ${low}, ${high}, 'a file') on conflict do nothing`;
  await as(alice, (tx) =>
    tx.execute(sql`
      select write_agent_notice(${id}::uuid, ${to.id}::uuid, ${about.id}::uuid, '\\x00', null, null,
                                ${alice.workspaceId}::uuid)`),
  );
  return stored(id);
};
const judge = (id: string, keys: string[] | null) =>
  inWorker((tx) =>
    tx.execute(sql`
      update agent_messages set access_keys = ${list(keys)}, access_checked_at = now()
       where id = ${id}::uuid`),
  );

/** An access rule, active from now on. `admits`: the people and agents it names. */
const rule = async (state = 'active', of = alice, admits: string[] = []) => {
  const [row] = await admin.$client`
    insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by, activated_at)
    values (${of.workspaceId}, '\\x00', ${state}, ${admits}, ${of.principalId},
            ${state === 'draft' ? null : admin.$client`now()`}) returning id`;
  return row?.id as string;
};
/** Its keys and whether it was checked, of a message, a talk or a row of words. */
const access = async (
  table: 'agent_messages' | 'agent_talks' | 'agent_message_words',
  id: string,
) => {
  const [row] = await admin.$client`
    select access_keys as keys, access_checked_at is not null as checked
      from ${admin.$client(table)} where id = ${id}`;
  return { keys: row?.keys?.sort() ?? null, checked: row?.checked };
};
const stored = async (id: string) => {
  const [row] = await admin.$client`
    select state, ready_at is not null as ready, access_keys as keys,
           access_checked_at is not null as checked from agent_messages where id = ${id}`;
  return { ...row };
};
const open = async (job: Session) => {
  const [row] = await admin.$client`
    select open_messages as messages, open_notes as notes, open_last_at is not null as last,
           open_last_note_at is not null as "lastNote" from agent_jobs where id = ${job.id}`;
  return { ...row };
};

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  worker = database.connect('worker');
  alice = await seed(admin, 'a');
  carol = await seed(admin, 'b');
  const [user] = await admin.$client`
    insert into principals (kind, display_name, email) values ('user', 'bob', 'bob@test') returning id`;
  bob = user?.id;
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${alice.workspaceId}, ${bob}, 'editor')`;
}, 120_000);
afterEach(async () => {
  await admin.$client`delete from agent_messages`;
  await admin.$client`delete from access_rules`;
});
afterAll(() => database?.drop());

// The policies ask readable_access_keys() of the caller, and what is written for a person asks
// agent_person_keys(): the two say the same, or the board tells another time than the log.
it('gives a person the same keys whoever asks: their own, each rule’s, and their team agents’', async () => {
  const bobs = { ...alice, principalId: bob, actsAs: bob };
  const [team, gone, other] = [
    await teamAgent(bobs),
    await teamAgent(bobs),
    await teamAgent(alice),
  ];
  await admin.$client`update principals set deleted_at = now() where id = ${gone.principalId}`;
  const [group] = await admin.$client`
    insert into groups (workspace_id, name) values (${alice.workspaceId}, 'finance') returning id`;
  await admin.$client`
    insert into group_members (workspace_id, group_id, principal_id) values (${alice.workspaceId}, ${group?.id}, ${bob})`;
  const [named, grouped, removed] = [
    await rule('active', alice, [bob]),
    await rule(),
    await rule('removed'),
  ];
  await admin.$client`update access_rules set group_ids = ${[group?.id]} where id = ${grouped}`;
  // A rule that names a group of another workspace, which no foreign key stops, admits nobody in it.
  const [away] = await admin.$client`
    insert into groups (workspace_id, name) values (${carol.workspaceId}, 'finance') returning id`;
  await admin.$client`
    insert into group_members (workspace_id, group_id, principal_id) values (${carol.workspaceId}, ${away?.id}, ${bob})`;
  await admin.$client`update access_rules set group_ids = ${[away?.id]} where id = ${await rule()}`;
  for (const state of ['active', 'draft']) await rule(state);
  await rule('removed', carol);
  const keys = async (caller: Caller) => {
    const [asked] = await as(caller, (tx) =>
      tx.execute<{ keys: string[] }>(sql`select readable_access_keys() as keys`),
    );
    const [told] = await inWorker((tx) =>
      tx.execute<{ keys: string[] }>(sql`
        select agent_person_keys(${alice.workspaceId}::uuid, ${caller.actsAs}::uuid) as keys`),
    );
    expect(told?.keys.sort()).toEqual(asked?.keys.sort());
    return told?.keys;
  };
  expect(await keys(bobs)).toEqual(
    [bob, team.principalId, gone.principalId, named, grouped, removed].sort(),
  );
  expect(await keys(alice)).toEqual([alice.principalId, other.principalId, removed].sort());
  // The team agent reads with its own, not with those of its person.
  expect(await keys(team)).toEqual([team.principalId, removed].sort());
  await admin.$client`delete from groups where id = any (${[group?.id, away?.id]})`;
});

describe('a message the API writes', () => {
  const FREE = { state: 'ready', ready: true, keys: null, checked: false };
  let from: Session;
  let own: Session;
  let bobs: Session;
  const sent = async (to: Session, values?: Values) =>
    stored(await as(alice, (tx) => insert(tx, from, to, values)));
  beforeAll(async () => {
    [from, own, bobs] = [await session(alice), await session(alice), await session(alice, bob)];
  });

  it('goes to a teammate at once and has no key while no rule is active, whatever the insert says', async () => {
    expect(await sent(bobs)).toEqual(FREE);
    expect(await sent(bobs, { keys: [bob] })).toEqual(FREE);
    for (const state of ['draft', 'removed']) await rule(state);
    await rule('active', carol); // another workspace's
    expect(await sent(bobs)).toEqual(FREE);
  });

  it('waits when a rule is active, with the key of its sender’s person', async () => {
    await rule();
    const waits = { state: 'checking', ready: false, keys: [alice.principalId], checked: false };
    for (const state of ['ready', 'checking', 'delivered']) {
      expect(await sent(bobs, { state }), state).toEqual(waits);
    }
    expect(await sent(bobs, { state: 'ready', keys: [bob] })).toEqual(waits);
  });

  it('goes to an agent of the same person at once, and so does a notice to anybody', async () => {
    expect(await notice(from, bobs)).toEqual(FREE);
    await rule();
    const held = { state: 'ready', ready: true, keys: [alice.principalId], checked: false };
    expect(await sent(own)).toEqual(held);
    // It is there at once for whom it is for, and the board's check says who else may read it.
    expect(await notice(from, own)).toEqual(held);
    expect(await notice(from, bobs)).toEqual({ ...held, keys: [bob] });
  });

  it('is not the worker’s, whose own stays as it wrote it', async () => {
    await rule();
    const id = await inWorker((tx) => insert(tx, from, bobs, { keys: [bob] }));
    expect(await stored(id)).toEqual({ state: 'ready', ready: true, keys: [bob], checked: true });
  });

  it('waits for a team agent too, also from an agent of its own person, and not from itself', async () => {
    const bot = await teamAgent(alice);
    const other = await teamAgent(alice);
    const of = (agent: Caller) => session(alice, alice.principalId, agent.principalId);
    const [bots, botsNext, others] = [await of(bot), await of(bot), await of(other)];
    // With no rule it is there at once, as every message is.
    expect(await sent(bots)).toEqual(FREE);
    await rule();
    const waits = { state: 'checking', ready: false, keys: [alice.principalId], checked: false };
    const held = { state: 'ready', ready: true, keys: [alice.principalId], checked: false };
    expect(await sent(bots)).toEqual(waits);
    expect(await sent(bots, { state: 'ready', keys: [bot.principalId] })).toEqual(waits);
    const from = (agent: Caller, one: Session, to: Session) =>
      as(agent, (tx) => insert(tx, one, to)).then(stored);
    // Another team agent of the same person holds other keys again.
    expect(await from(other, others, bots)).toEqual(waits);
    // Requirement 8 for the rest: to itself, and to its person's own agents, it writes as before.
    expect(await from(bot, bots, botsNext)).toEqual(held);
    expect(await from(bot, bots, own)).toEqual(held);
    expect(await notice(own, bots)).toEqual({ ...held, keys: [bot.principalId] });
  });
});

describe('agent_session_reader', () => {
  it('names whose keys a session reads with, in the caller’s workspace only', async () => {
    const reader = (by: Caller, { id }: Session) =>
      as(by, (tx) => tx.execute(sql`select agent_session_reader(${id}::uuid) as id`)).then(
        ([row]) => row?.id,
      );
    const bot = await teamAgent(alice);
    const [owned] = await admin.$client`
      insert into principals (kind, display_name, owner_principal_id)
      values ('agent', ${`a key of alice ${randomUUID()}`}, ${alice.principalId}) returning id`;
    const [hers, keys, bots] = [
      await session(alice),
      await session(alice, alice.principalId, owned?.id),
      await session(alice, alice.principalId, bot.principalId),
    ];
    expect(await reader(alice, hers)).toBe(alice.principalId);
    expect(await reader(alice, keys)).toBe(alice.principalId);
    expect(await reader(alice, bots)).toBe(bot.principalId);
    expect(await reader(carol, bots)).toBeNull();
    expect(
      await inWorker((tx) => tx.execute(sql`select agent_session_reader(${bots.id}::uuid) as id`)),
    ).toEqual([{ id: bot.principalId }]);
    const [granted] = await admin.$client`
      select has_function_privilege('public', 'agent_session_reader(uuid)', 'execute') as public,
             has_function_privilege('onebrain_loop', 'agent_session_reader(uuid)', 'execute') as loop`;
    expect(granted).toEqual({ public: false, loop: false });
  });
});

describe('who a message is handed to', () => {
  let asBob: Caller;
  let from: Session;
  let bobs: Session;
  const reads = async (by: Caller, id: string) =>
    (await as(by, (tx) => tx.execute(sql`select 1 from agent_messages where id = ${id}::uuid`)))
      .length === 1;
  /** One of Alice's agent to `to`, let through by the worker with these keys. */
  const delivered = async (to: Session, keys: string[] | null, state = 'ready') => {
    const id = await as(alice, (tx) => insert(tx, from, to));
    await inWorker((tx) =>
      tx.execute(sql`
        update agent_messages set state = ${state}, ready_at = now(), access_keys = ${list(keys)},
                                  access_checked_at = now()
         where id = ${id}::uuid`),
    );
    return id;
  };
  beforeAll(async () => {
    asBob = {
      ...alice,
      principalId: bob,
      actsAs: bob,
      displayName: 'bob',
      email: 'bob@test',
      role: 'editor',
    };
    [from, bobs] = [await session(alice), await session(alice, bob)];
  });

  it('gives a covered message to its receiver’s person only while they hold its key', async () => {
    const admitted = await rule('active', alice, [bob]);
    const other = await rule('active', alice, []);
    const one = await delivered(bobs, [admitted]);
    expect(await reads(asBob, one)).toBe(true);
    // The rule stops admitting Bob after the check let it through: from now on it is not handed out.
    await admin.$client`update access_rules set principal_ids = '{}' where id = ${admitted}`;
    expect(await reads(asBob, one)).toBe(false);
    expect(await reads(alice, one)).toBe(true); // its sender's person, as ever
    await admin.$client`update access_rules set principal_ids = ${[bob]} where id = ${admitted}`;
    expect(await reads(asBob, one)).toBe(true);
    // Every key counts, and a rule that was removed hides nothing any more.
    const two = await delivered(bobs, [admitted, other]);
    expect(await reads(asBob, two)).toBe(false);
    await admin.$client`update access_rules set state = 'removed' where id = ${other}`;
    expect(await reads(asBob, two)).toBe(true);
    // One that no rule covers is everybody's, and one that was refused nobody's but its sender's.
    expect(await reads(asBob, await delivered(bobs, null))).toBe(true);
    const refused = await delivered(bobs, [admitted], 'refused');
    expect([await reads(asBob, refused), await reads(alice, refused)]).toEqual([false, true]);
  });

  it('gives a team agent what its own keys open, not what its person’s do', async () => {
    const bot = await teamAgent(asBob);
    const bots = await session(alice, bob, bot.principalId);
    const forBob = await rule('active', alice, [bob]);
    const one = await delivered(bots, [forBob]);
    // Bob reads it, his team agent does not: the rule admits him alone.
    expect([await reads(asBob, one), await reads(bot, one)]).toEqual([true, false]);
    await admin.$client`
      update access_rules set principal_ids = ${[bob, bot.principalId]} where id = ${forBob}`;
    expect(await reads(bot, one)).toBe(true);
    await admin.$client`update access_rules set principal_ids = ${[bob]} where id = ${forBob}`;
    // Of what Bob's agents sent, the team agent reads what its own key sent, in any state.
    const send = (by: Caller, one: Session, to: Session, state: string) =>
      as(by, (tx) => insert(tx, one, to, { state }));
    const [bobsOwn, alices] = [await session(alice, bob), await session(alice)];
    const mine = await send(bot, bots, alices, 'checking');
    const his = await send(asBob, bobsOwn, alices, 'checking');
    expect(await stored(mine)).toMatchObject({ state: 'checking' });
    expect([await reads(bot, mine), await reads(bot, his)]).toEqual([true, false]);
    expect([await reads(asBob, mine), await reads(asBob, his)]).toEqual([true, true]);
  });

  // One from before a rule has no key, as nobody asked the rule about it: its person keeps it, and it must
  // not pass for one that the agent's keys open.
  it('gives a team agent one of its person’s from before a rule only once it is judged, and what its own key sent or got as ever', async () => {
    const bot = await teamAgent(asBob);
    const [bots, alices] = [await session(alice, bob, bot.principalId), await session(alice)];
    const sent = (by: Caller, one: Session, to: Session) => as(by, (tx) => insert(tx, one, to));
    const all = [
      await sent(alice, from, bobs), // an agent of its person got it
      await sent(asBob, bobs, alices), // and sent this one
      await sent(alice, from, bots), // handed to a session of its own key
      await sent(bot, bots, alices), // sent with its own key
    ];
    const [got, wrote] = all as [string, string];
    const read = (by: Caller) => Promise.all(all.map((id) => reads(by, id)));
    // With no rule it reads them as its person does.
    expect(await read(bot)).toEqual([true, true, true, true]);
    const covered = await rule();
    expect(await read(bot)).toEqual([false, false, true, true]);
    expect(await read(asBob)).toEqual([true, true, true, true]);
    // Judged by the rule: one that it does not cover is everybody's, and one that it covers is not the agent's.
    await judge(got, null);
    await judge(wrote, [covered]);
    expect(await read(bot)).toEqual([true, false, true, true]);
    // A newer rule was asked about none of them.
    const newer = await rule();
    expect(await read(bot)).toEqual([false, false, true, true]);
    expect(await read(asBob)).toEqual([true, true, true, true]);
    // The rules go, and it reads what it read before there was one.
    await admin.$client`update access_rules set state = 'removed' where id in (${covered}, ${newer})`;
    expect(await read(bot)).toEqual([true, true, true, true]);
  });
});

// The board reads these two tables. A person keeps the talks they are in, whatever a later message in one
// has: agent_talk_jobs and agent_talk_tells say what they may know of it (board-hidden.test.ts in
// packages/domain). A job's private summary rests on all that its person's agents wrote and got.
describe('who reads the row of a talk and of a job', () => {
  let asBob: Caller;
  beforeAll(() => {
    asBob = { ...alice, principalId: bob, actsAs: bob, displayName: 'bob', role: 'editor' };
  });
  /** One of `from` to `to`, let through by the worker with these keys. Its talk. `hash`: of its words. */
  const delivered = (
    from: Session,
    to: Session,
    keys: string[] | null,
    hash: string | null = null,
  ) =>
    inWorker(async (tx) => {
      const [placed] = await tx.execute<Placed>(sql`
        select talk_id, job_id, audience_id
          from place_agent_message(${from.id}::uuid, ${to.id}::uuid, 'note', null, ${hash})`);
      const id = await insert(tx, from, to, { keys: keys ?? [] }, placed);
      await tx.execute(sql`
        update agent_messages set access_keys = ${list(keys)} where id = ${id}::uuid`);
      await tx.execute(sql`select count_agent_message(${id}::uuid, 'the words', '{}'::text[])`);
      return placed?.talk_id as string;
    });
  const reads = async (by: Caller, table: 'agent_talks' | 'agent_jobs', id: string) =>
    (await as(by, (tx) => tx.execute(sql`select 1 from ${sql.raw(table)} where id = ${id}::uuid`)))
      .length === 1;

  // DEV-36091: two of the board's definers answer as the caller's person (423-agent-board.sql). A team agent
  // counts as that person and reads with keys of its own, and no route asks them for it: by the database
  // alone it learned the jobs of a talk that is closed to it, and what its person's job counts.
  it('the board’s definers that answer as a person tell a team agent of that person nothing', async () => {
    const nobodys = await rule();
    const bot = await teamAgent(asBob);
    const [from, bobs] = [await session(alice), await session(alice, bob)];
    const talk = await delivered(from, bobs, [nobodys]);
    expect(await delivered(bobs, from, null)).toBe(talk);
    const asked = (by: Caller) =>
      as(by, async (tx) => {
        const [known] = await tx.execute<{ jobs: string[] }>(
          sql`select agent_talk_known_jobs(${talk}::uuid) as jobs`,
        );
        const seen = await tx.execute(sql`select messages from agent_job_seen(${bobs.id}::uuid)`);
        return { jobs: known?.jobs.toSorted(), seen: seen.map((row) => ({ ...row })) };
      });
    // Bob keeps the talk by what he sent, and his job counts without what the rule took from him.
    expect(await asked(asBob)).toEqual({
      jobs: [from.id, bobs.id].toSorted(),
      seen: [{ messages: 1 }],
    });
    expect(await reads(bot, 'agent_talks', talk)).toBe(false);
    expect(await asked(bot)).toEqual({ jobs: [], seen: [] });
  });

  /** A member of Alice's workspace that no rule names, with no agent and in no talk. */
  const outsider = async (): Promise<Caller> => {
    const [user] = await admin.$client`
      insert into principals (kind, display_name, email)
      values ('user', 'eve', ${`eve-${randomUUID()}@test`}) returning id`;
    await admin.$client`
      insert into workspace_members (workspace_id, principal_id, role)
      values (${alice.workspaceId}, ${user?.id}, 'editor')`;
    return { ...asBob, principalId: user?.id, actsAs: user?.id, displayName: 'eve' };
  };
  /** What a definer answers the caller, or the code it refuses with. */
  const answer = async (by: Caller | 'worker', call: ReturnType<typeof sql>) => {
    const ask = (tx: Tx) => tx.execute<{ is: boolean }>(sql`select ${call} as is`);
    try {
      const [row] = await (by === 'worker' ? inWorker(ask) : as(by, ask));
      return row?.is;
    } catch (error) {
      return (error as { cause?: { code?: string } }).cause?.code;
    }
  };

  // DEV-37456: agent_talk_has_job counted each message by itself. So it said yes about a talk whose row the
  // caller does not read: to a team agent by what its person sent, and to anybody by a message for everybody
  // that stands in it beside one with a key. It answers of a talk that agent_talks_app shows the caller.
  it('agent_talk_has_job says no of a talk whose row the caller does not read', async () => {
    const nobodys = await rule();
    const [bot, eve] = [await teamAgent(asBob), await outsider()];
    const [from, bobs] = [await session(alice), await session(alice, bob)];
    const bots = await session(alice, bob, bot.principalId);
    const talk = await delivered(from, bobs, [nobodys]);
    expect(await delivered(bobs, from, null)).toBe(talk);
    // What the agent's own key sent is a talk of its own, also with a key it does not hold.
    const own = await delivered(bots, from, [nobodys]);
    const has = async (by: Caller, of: string, jobs: Session[]) => [
      await reads(by, 'agent_talks', of),
      ...(await Promise.all(
        jobs.map((job) => answer(by, sql`agent_talk_has_job(${of}::uuid, ${job.id}::uuid)`)),
      )),
    ];
    // Its two people keep it, and read of both jobs by what each sent or may read.
    expect(await has(alice, talk, [from, bobs])).toEqual([true, true, true]);
    expect(await has(asBob, talk, [from, bobs])).toEqual([true, true, true]);
    // A team agent of one of them, a member the rule does not name, and another workspace.
    expect({
      agent: await has(bot, talk, [from, bobs]),
      member: await has(eve, talk, [from, bobs]),
      outside: await has(carol, talk, [from, bobs]),
    }).toEqual({
      agent: [false, false, false],
      member: [false, false, false],
      outside: [false, false, false],
    });
    // And a yes stays a yes where the row is theirs: the agent's own talk, to it and to its person.
    expect(await has(bot, own, [from, bots])).toEqual([true, true, true]);
    expect(await has(asBob, own, [from, bots])).toEqual([true, true, true]);
    expect(await has(eve, own, [from, bots])).toEqual([false, false, false]);
    // The other two ways a team agent has a talk's row, both of a talk from before the newest rule: by a job
    // of its own key, and as a talk of copies, the same words to an agent of its person and to somebody else's.
    const [says, hears, eves] = [
      await session(alice),
      await session(alice, bob),
      await session(alice, eve.principalId),
    ];
    const copies = await delivered(says, hears, null, 'the same words');
    expect(await delivered(says, eves, null, 'the same words')).toBe(copies);
    const newer = await rule();
    // Nobody asked the newer rule yet: the copies are closed to the agent, and it is told of no job of them.
    expect(await has(bot, copies, [says, hears, eves])).toEqual([false, false, false, false]);
    await inWorker((tx) =>
      tx.execute(sql`
        update agent_messages set access_checked_at = now()
         where talk_id = ${copies}::uuid and to_id = ${hears.id}::uuid`),
    );
    const [rows] = await admin.$client`
      select count(*) filter (where k.access_checked_at < r.activated_at)::int as before,
             count(*) filter (where k.text_hash is not null and k.pair_low is null)::int as copies,
             count(*) filter (where k.job_ids @> array[${bots.id}::uuid])::int as own
        from agent_talks k, access_rules r where k.id in (${own}, ${copies}) and r.id = ${newer}`;
    expect(rows).toEqual({ before: 2, copies: 1, own: 1 });
    expect(await has(bot, own, [from, bots])).toEqual([true, true, true]);
    // Of the copies it reads the one to its person, and is told of the jobs of that one.
    expect(await has(bot, copies, [says, hears, eves])).toEqual([true, true, true, false]);
    expect(await has(asBob, copies, [says, hears, eves])).toEqual([true, true, true, false]);
    expect(await has(bot, talk, [from, bobs])).toEqual([false, false, false]);
    // With the rules gone the first talk is everybody's, and so is the answer.
    await admin.$client`update access_rules set state = 'removed' where id in (${nobodys}, ${newer})`;
    for (const by of [bot, eve]) {
      expect(await has(by, talk, [from, bobs])).toEqual([true, true, true]);
    }
    expect(await has(carol, talk, [from, bobs])).toEqual([false, false, false]);
  });

  // DEV-37456: agent_talk_was_open takes the reader as a parameter, as the worker writes for a named person.
  // A caller with a principal got an answer about anybody: whether that person reads every message of a
  // talk, also one that is closed to the caller. It asks for its own person now, and the worker as before.
  it('agent_talk_was_open answers a caller about its own person alone, and the worker about anybody', async () => {
    const nobodys = await rule();
    const [bot, eve] = [await teamAgent(asBob), await outsider()];
    const [from, bobs] = [await session(alice), await session(alice, bob)];
    const talk = await delivered(from, bobs, [nobodys]);
    expect(await delivered(bobs, from, null)).toBe(talk);
    const open = (by: Caller | 'worker', person: string | null, keys = sql`null`) =>
      answer(by, sql`agent_talk_was_open(${talk}::uuid, now(), ${person}::uuid, ${keys})`);
    const held = sql`readable_access_keys()`;
    // Alice sent the one with the key, Bob does not hold it: each is told so, with the keys they hold too.
    expect([await open(alice, alice.principalId), await open(asBob, bob)]).toEqual([true, false]);
    expect([await open(alice, alice.principalId, held), await open(asBob, bob, held)]).toEqual([
      true,
      false,
    ]);
    // A team agent counts as its person, and asks for that one: so does the search for it (agent_word_open).
    expect(await reads(bot, 'agent_talks', talk)).toBe(false);
    expect(await open(bot, bob, held)).toBe(false);
    // Nobody is told of somebody else: not the agent of a person, not a member the rule does not name,
    // not the other person in the talk, and nobody of another workspace.
    const others: [string, Caller, string][] = [
      ['a team agent of Alice', bot, alice.principalId],
      ['a team agent of itself', bot, bot.principalId],
      ['a member of Alice', eve, alice.principalId],
      ['a member of Bob', eve, bob],
      ['Bob of Alice', asBob, alice.principalId],
      ['Alice of Bob', alice, bob],
      ['another workspace of Alice', carol, alice.principalId],
      ['another workspace of Bob', carol, bob],
    ];
    const refused: Record<string, unknown> = {};
    for (const [who, by, person] of others) {
      refused[who] = [await open(by, person), await open(by, person, held)];
    }
    expect(refused).toEqual(Object.fromEntries(others.map(([who]) => [who, ['OB403', 'OB403']])));
    // Nobody named is not the caller's person either, also for a principal that has no row and counts as nobody.
    const ghost = randomUUID();
    expect([
      await open(eve, null),
      await open({ ...eve, principalId: ghost, actsAs: ghost }, null),
    ]).toEqual(['OB403', 'OB403']);
    // Who is in no message of it reads all that is for everybody, and here one is not.
    expect(await open(eve, eve.principalId)).toBe(false);
    // The worker has no principal, and writes for the person it names.
    expect([await open('worker', alice.principalId), await open('worker', bob)]).toEqual([
      true,
      false,
    ]);
    // And through agent_talk_tells, which asks it once a model wrote about a talk that has a key.
    await admin.$client`update agent_talks set summarized_at = now() where id = ${talk}`;
    const tells = (by: Caller, person: string) =>
      answer(
        by,
        sql`(select agent_talk_tells(k, ${person}::uuid) from agent_talks k where k.id = ${talk}::uuid)`,
      );
    expect([
      await tells(alice, alice.principalId),
      await tells(asBob, bob),
      await tells(asBob, alice.principalId),
    ]).toEqual([true, false, 'OB403']);
  });

  // DEV-37813: `p_keys` is for the worker, which reads for the person it names. A caller handed in the id of
  // the rule that hides a talk from her and was told `true`, and `false` with any other id: which key it is.
  // With a principal the function reads with the keys that caller holds, whatever it is handed.
  it('agent_talk_was_open answers a caller by the keys it holds, whatever keys it is handed, and the worker as before', async () => {
    const nobodys = await rule();
    const [bot, eve] = [await teamAgent(asBob), await outsider()];
    const [from, bobs] = [await session(alice), await session(alice, bob)];
    const talk = await delivered(from, bobs, [nobodys]);
    expect(await delivered(bobs, from, null)).toBe(talk);
    const handed = {
      nothing: sql`null`,
      'the keys it holds': sql`readable_access_keys()`,
      "the rule's id": list([nobodys]),
      "the rule's id and those it holds": sql`readable_access_keys() || ${nobodys}::uuid`,
      'another id': list([randomUUID()]),
    };
    const open = async (by: Caller | 'worker', person: string) => {
      const answers: Record<string, unknown> = {};
      for (const [what, keys] of Object.entries(handed)) {
        // The worker may not ask which keys a caller holds: it has none.
        if (by === 'worker' && what.includes('hold')) continue;
        answers[what] = await answer(
          by,
          sql`agent_talk_was_open(${talk}::uuid, now(), ${person}::uuid, ${keys})`,
        );
      }
      return answers;
    };
    const all = (is: boolean) => Object.fromEntries(Object.keys(handed).map((what) => [what, is]));
    // A member no rule names, who does not read the talk's row: the same answer with her own keys and
    // with the rule's id. So for Bob, who is in the talk, and for his team agent.
    for (const by of [eve, asBob, bot])
      expect(await reads(by, 'agent_talks', talk)).toBe(by === asBob);
    expect({
      member: await open(eve, eve.principalId),
      bob: await open(asBob, bob),
      'his team agent': await open(bot, bob),
    }).toEqual({ member: all(false), bob: all(false), 'his team agent': all(false) });
    // Who sent the one with the key reads all of it, whatever she is handed.
    expect(await open(alice, alice.principalId)).toEqual(all(true));
    // The worker has no principal: handed keys, it reads with those, and with the person's own otherwise.
    const worker = (is: boolean) => ({ nothing: is, "the rule's id": true, 'another id': is });
    expect({
      'of the member': await open('worker', eve.principalId),
      'of bob': await open('worker', bob),
      'of alice': await open('worker', alice.principalId),
    }).toEqual({
      'of the member': worker(false),
      'of bob': worker(false),
      'of alice': worker(true),
    });
  });

  it('a talk stays open to its people whatever keys a message in it has, and is closed to everybody else without them', async () => {
    const covered = await rule('active', alice, [bob]);
    const [from, bobs] = [await session(alice), await session(alice, bob)];
    const talk = await delivered(from, bobs, [covered]);
    expect(await reads(asBob, 'agent_talks', talk)).toBe(true);
    // Alice is not admitted either: she sent it, so her agents' talk stays hers.
    expect(await reads(alice, 'agent_talks', talk)).toBe(true);
    const [user] = await admin.$client`
      insert into principals (kind, display_name, email) values ('user', 'eve', 'eve@test') returning id`;
    const eve = user?.id as string;
    const asEve = { ...asBob, principalId: eve, actsAs: eve, displayName: 'eve' };
    expect(await reads(asEve, 'agent_talks', talk)).toBe(false);
    // The rule stops admitting Bob: this message is his no more, and the talk stays.
    const knows = async (person: string) => {
      const [row] = await admin.$client`
        select seen_at is not null as knows from agent_talk_jobs where talk_id = ${talk} and person_id = ${person}`;
      return row?.knows;
    };
    await admin.$client`update access_rules set principal_ids = '{}' where id = ${covered}`;
    expect(await delivered(bobs, from, [covered])).toBe(talk);
    expect(await reads(asBob, 'agent_talks', talk)).toBe(true);
    expect(await reads(alice, 'agent_talks', talk)).toBe(true);
    // Each knows it by what their own agent wrote.
    expect([await knows(bob), await knows(alice.principalId)]).toEqual([true, true]);
    await admin.$client`update access_rules set principal_ids = ${[eve]} where id = ${covered}`;
    expect(await reads(asEve, 'agent_talks', talk)).toBe(true);
  });

  it('is known by its newest message that a person may read, also when one is judged and the talk stays as it was', async () => {
    const covered = await rule();
    const [from, bobs] = [await session(alice), await session(alice, bob)];
    const talk = await delivered(from, bobs, null);
    for (const keys of [[covered], null]) expect(await delivered(from, bobs, keys)).toBe(talk);
    const messages = await admin.$client`
      select id, created_at::text as at from agent_messages where talk_id = ${talk} order by created_at`;
    const known = async () => {
      const [row] = await admin.$client`
        select k.access_keys as keys, k.access_checked_at::text as checked, l.seen_at::text as at
          from agent_talks k join agent_talk_jobs l on l.talk_id = k.id and l.person_id = ${bob} where k.id = ${talk}`;
      return { ...row };
    };
    const before = await known();
    expect(before).toMatchObject({ keys: [covered], at: messages[2]?.at });
    await judge(messages[2]?.id, [covered]);
    expect(await known()).toEqual({ ...before, at: messages[0]?.at });
  });

  it('a talk is closed to a team agent, whatever its person may read, when one message in it is', async () => {
    const covered = await rule('active', alice, [bob]);
    const bot = await teamAgent(asBob);
    const [from, bobs] = [await session(alice), await session(alice, bob)];
    const bots = await session(alice, bob, bot.principalId);
    const talk = await delivered(from, bobs, [covered]);
    expect(await reads(asBob, 'agent_talks', talk)).toBe(true);
    expect(await reads(bot, 'agent_talks', talk)).toBe(false);
    // Its own words are no secret to it, one of its person's agents' are.
    expect(await reads(bot, 'agent_talks', await delivered(bots, from, [covered]))).toBe(true);
    expect(await reads(bot, 'agent_talks', await delivered(bobs, from, null))).toBe(false);
  });

  it('a job’s private summary is its person’s, and no team agent’s but of a job of its own', async () => {
    const bot = await teamAgent(alice);
    const own = await session(alice);
    const bots = await session(alice, alice.principalId, bot.principalId);
    const next = await session(alice);
    for (const one of [own, bots]) await send(one, next);
    const seen = async () => [
      await reads(alice, 'agent_jobs', own.id),
      await reads(bot, 'agent_jobs', own.id),
      await reads(bot, 'agent_jobs', bots.id),
    ];
    // With nothing written about it there is nothing to hide.
    expect(await seen()).toEqual([true, true, true]);
    const jobs = [own.id, bots.id];
    await admin.$client`
      update agent_jobs set summary_enc = '\\x00', summary_open = false where id = any (${jobs})`;
    expect(await seen()).toEqual([true, false, true]);
    await admin.$client`update agent_jobs set summary_open = true where id = any (${jobs})`;
    expect(await seen()).toEqual([true, true, true]);
  });

  // DEV-34938: agent_job_told, the one place that says whether a team agent is told what was written
  // about a job of its own key (428-agent-summaries.sql).
  it('is told the words of a job of its own key by the time they were written at, and by no other time', async () => {
    const told = async (written: string | null, rules: string | null) => {
      const [row] = await admin.$client`
        select agent_job_told(${written}::timestamptz, ${rules}::timestamptz) as told`;
      return row?.told;
    };
    const [rule, closed] = ['2026-12-27T10:00:00Z', '1026-12-27T10:00:00Z'];
    // Without a rule: every word, also what was closed under a rule that is gone since (DEV-35522;
    // hide_agent_names writes a time 1,000 years ago). With none on nothing is closed.
    expect(await told('2026-12-27T09:00:00Z', null)).toBe(true);
    expect(await told(null, null)).toBe(true);
    expect(await told(closed, null)).toBe(true);
    // Under a rule: what was written since, to the microsecond.
    expect(await told('2026-12-27T10:00:00Z', rule)).toBe(true);
    expect(await told('2026-12-27T10:00:00.000001Z', rule)).toBe(true);
    expect(await told('2026-12-27T09:59:59.999999Z', rule)).toBe(false);
    expect(await told(closed, rule)).toBe(false);
    // No time at all is under no rule, whatever its time. The bench gives its rules the year 2000
    // (scripts/messages/board-bench.sql).
    for (const at of [rule, '2000-01-01T00:00:00Z', '2025-01-01T00:00:00Z']) {
      expect(await told(null, at), at).toBe(false);
    }
    // What was closed stays closed under a rule from long ago too.
    expect(await told(closed, '2000-01-01T00:00:00Z')).toBe(false);
  });

  // DEV-35522: every caller asks with the row of the job. Words without a time are from before the
  // time was kept, and have the one that the deploy's fill gives them (JOB_WRITTEN_AT in
  // src/migrate.ts): the time the job was due by. So a fill that stopped half way changes nothing.
  it('is told words without a time by the time the deploy would give them', async () => {
    const told = async (
      job: { written?: string; due?: string; words?: boolean },
      rules: string | null,
    ) => {
      const row = {
        written_at: job.written ?? null,
        summarized_at: job.due ?? null,
        label_enc: job.words === false ? null : '\\x00',
      };
      const [answer] = await admin.$client`
        select agent_job_told(jsonb_populate_record(null::agent_jobs, ${JSON.stringify(row)}::jsonb),
                              ${rules}::timestamptz) as told`;
      return answer?.told;
    };
    const [rule, closed] = ['2026-12-27T10:00:00Z', '1026-12-27T10:00:00Z'];
    const [since, before] = ['2026-12-27T10:00:00Z', '2026-12-27T09:59:59.999999Z'];
    // Under a rule, by the time the job was due by: what said so before there was a time of the words.
    expect(await told({ due: since }, rule)).toBe(true);
    expect(await told({ due: before }, rule)).toBe(false);
    expect(await told({ due: closed }, rule)).toBe(false);
    expect(await told({}, rule)).toBe(false);
    // With no rule every word, as ever.
    for (const due of [since, before, closed, undefined]) {
      expect(await told({ due }, null), String(due)).toBe(true);
    }
    // A time of the words says it alone, whenever the job is due.
    expect(await told({ written: since, due: closed }, rule)).toBe(true);
    expect(await told({ written: before, due: since }, rule)).toBe(false);
    expect(await told({ written: closed, due: since }, rule)).toBe(false);
    expect(await told({ written: closed, due: since }, null)).toBe(true);
    // With nothing written about it there is no time, and nothing to tell.
    expect(await told({ due: since, words: false }, rule)).toBe(false);
  });

  it('a talk and a job of its person from before a rule are closed to a team agent, and one its own key is in stays', async () => {
    const bot = await teamAgent(asBob);
    const [from, bobs] = [await session(alice), await session(alice, bob)];
    const bots = await session(alice, bob, bot.principalId);
    /** One as a send left it before any rule: with no key, and judged by nobody. */
    const wrote = (one: Session, to: Session) =>
      inWorker(async (tx) => {
        const [placed] = await tx.execute<Placed>(sql`
          select talk_id, job_id, audience_id
            from place_agent_message(${one.id}::uuid, ${to.id}::uuid, 'note', null, null)`);
        const id = await insert(tx, one, to, {}, placed);
        await tx.execute(sql`select count_agent_message(${id}::uuid, 'the words', '{}'::text[])`);
        return { id, talk: placed?.talk_id as string };
      });
    const [his, handed, own] = [
      await wrote(from, bobs),
      await wrote(from, bots),
      await wrote(bots, from),
    ];
    expect(own.talk).toBe(handed.talk);
    const seen = async (by: Caller) => [
      await reads(by, 'agent_talks', his.talk),
      await reads(by, 'agent_talks', handed.talk),
      await reads(by, 'agent_jobs', bobs.id),
      await reads(by, 'agent_jobs', bots.id),
    ];
    // With no rule it reads what its person reads, a job with nothing written about it too.
    expect(await seen(bot)).toEqual([true, true, true, true]);
    await rule();
    expect(await seen(bot)).toEqual([false, true, false, true]);
    expect(await seen(asBob)).toEqual([true, true, true, true]);
    // A summary that is open to everybody opens no job from before the rule: its counts are of then.
    await admin.$client`
      update agent_jobs set summary_enc = '\\x00', summary_open = true where id = ${bobs.id}`;
    expect(await seen(bot)).toEqual([false, true, false, true]);
    // Judged by the rule and covered by nothing: the talk is everybody's, and the job once that is judged.
    await judge(his.id, null);
    expect(await seen(bot)).toEqual([true, true, false, true]);
    await admin.$client`update agent_jobs set access_checked_at = now() where id = ${bobs.id}`;
    expect(await seen(bot)).toEqual([true, true, true, true]);
    await admin.$client`update agent_jobs set summary_open = false where id = ${bobs.id}`;
    expect(await seen(bot)).toEqual([true, true, false, true]);
    // The rule goes: as with none, where a summary of its person alone is not the agent's.
    await admin.$client`update access_rules set state = 'removed'`;
    expect(await seen(bot)).toEqual([true, true, false, true]);
    await admin.$client`update agent_jobs set summary_enc = null where id = ${bobs.id}`;
    expect(await seen(bot)).toEqual([true, true, true, true]);
  });
});

// The search (sql/422-agent-message-search.sql) reads the words as a definer, so it says for itself what the
// policies say, before it cuts a page. This holds the two together: whoever changes one changes both.
describe('who finds a message by its words', () => {
  it('finds what the policies show, for every reader and page, and nothing else', async () => {
    const asPerson = async (name: string): Promise<Caller> => {
      const [user] = await admin.$client`
        insert into principals (kind, display_name, email) values ('user', ${name}, ${`${name}@test`}) returning id`;
      await admin.$client`
        insert into workspace_members (workspace_id, principal_id, role)
        values (${alice.workspaceId}, ${user?.id}, 'editor')`;
      return {
        ...alice,
        principalId: user?.id,
        actsAs: user?.id,
        displayName: name,
        role: 'editor',
      };
    };
    const asBob = { ...alice, principalId: bob, actsAs: bob, displayName: 'bob' };
    const [bot, dora] = [await teamAgent(asBob), await asPerson('dora')];
    const readers = { alice, bob: asBob, 'the bot of bob': bot, dora };
    const lead = {
      alice: await session(alice),
      alice2: await session(alice),
      bob: await session(alice, bob),
      bot: await session(alice, bob, bot.principalId),
    };
    const helper = async (of: Session, key: string): Promise<Session> => {
      const one = await session(alice, of.personId, key);
      await admin.$client`
        update agent_sessions set parent_id = ${of.id}, root_id = ${of.id}, job_id = ${of.id} where id = ${one.id}`;
      return one;
    };
    const [hers, his, its] = [
      await helper(lead.alice, alice.principalId),
      await helper(lead.bob, bob),
      await helper(lead.bot, bot.principalId),
    ];
    const pairs: [Session, Session][] = [
      [lead.alice, lead.bob],
      [lead.bob, lead.alice2],
      [lead.bot, lead.alice],
      [lead.alice2, lead.bot],
      [lead.bob, lead.bot],
      [lead.alice, lead.alice2],
      [hers, lead.alice],
      [his, lead.bob],
      [its, lead.bot],
    ];
    const [forBob, forBot, nobodys] = [
      await rule('active', alice, [bob]),
      await rule('active', alice, [bot.principalId]),
      await rule(),
    ];
    const covers = [null, [forBob], [forBot], [nobodys], [forBob, forBot], [alice.principalId]];
    // One talk for each pair and cover. In a third of them a second message follows that no rule covers,
    // and in a third one that only its sender may read.
    let made = 0;
    for (const [from, to] of pairs) {
      for (const keys of covers) {
        await inWorker(async (tx) => {
          const [placed] = await tx.execute<Placed>(sql`
            select talk_id, job_id, audience_id
              from place_agent_message(${from.id}::uuid, ${to.id}::uuid, 'note', null, ${`words ${made}`})`);
          const both = [[keys], [keys, null], [keys, [nobodys]]][made++ % 3] as (string[] | null)[];
          for (const access of both) {
            const id = await insert(tx, from, to, { keys: access ?? [] }, placed);
            await tx.execute(sql`
              update agent_messages set access_keys = ${list(access)}
               where id = ${id}::uuid`);
            await tx.execute(sql`select count_agent_message(${id}::uuid, 'heron', '{}'::text[])`);
          }
          // Beside them what waits or was refused.
          for (const state of ['checking', 'refused'])
            await insert(tx, from, to, { state, keys: [] });
        });
        // The next pair's talk is a new one.
        await admin.$client`update agent_talks set last_at = last_at - interval '10 days', first_at = first_at - interval '10 days'`;
      }
    }
    // A summary for every job, some open to all.
    await admin.$client`
      update agent_jobs set summary_enc = '\\x00', summary_open = id in (${lead.alice.id}, ${lead.bob.id}),
                            access_checked_at = now()`;
    // Each with the time it was written, as a model's has. By itself: agent_jobs_opened sets the time it
    // is due by back for a job that was judged just now.
    await admin.$client`update agent_jobs set summarized_at = now(), written_at = now()`;
    await admin.$client`
      insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids,
                                       access_checked_at, stems)
      select id, workspace_id, 'job', id, last_at, case when summary_open then workspace_id else person_id end,
             array[person_id], now(), 'heron' from agent_jobs where workspace_id = ${alice.workspaceId}`;

    const messages = (where: string) => sql`
      select distinct on (${sql.raw(where)}) ${sql.raw(where)} as found, m.id as hit, m.created_at as at
        from agent_messages m where m.state in ('ready', 'delivered') and `;
    const shown = {
      note: sql`${messages('m.id')} m.talk_id is null`,
      talk: sql`${messages('m.talk_id')} m.talk_id in (select id from agent_talks)
                order by m.talk_id, m.created_at desc, m.id desc`,
      job: sql`select j.id as found, j.id as hit, coalesce(w.at, j.last_at) as at
                 from agent_jobs j left join lateral (select null::timestamptz as at) w on true
                where j.workspace_id = app_workspace_id() and (j.summary_open or j.person_id = message_person())
                  -- What was written about a job of its own key rests on what a team agent read then: it
                  -- finds it by that only when it was written after the newest rule (DEV-33773), by the
                  -- time of the words themselves (DEV-34938), and never once they were closed. With no
                  -- rule on it finds every one, a closed one too, and words without a time have the one
                  -- the job was due by, which the deploy's fill gives them (DEV-35522).
                  and (j.summary_open or message_own() or agent_rules_since() is null
                       or coalesce(j.written_at, greatest(j.summarized_at, '1999-01-01')) >= agent_rules_since())`,
    };
    const compared = async (when: string) => {
      const counts: Record<string, number[]> = {};
      for (const [name, by] of Object.entries(readers)) {
        for (const [finds, may] of Object.entries(shown)) {
          const [all, pages] = await as(by, async (tx) => {
            const rows = await tx.execute<{ found: string; hit: string }>(sql`
              select found, hit from (${may}) s order by at desc, hit desc`);
            const found = [];
            for (const limit of [1, 2, 5, 200]) {
              const hits = await tx.execute<{ found: string; hit: string }>(sql`
                select found_id as found, hit_id as hit
                  from agent_words_matching(${finds}, 'heron'::tsquery, null, ${limit})`);
              found.push([...hits]);
            }
            return [[...rows], found] as const;
          });
          for (const [i, limit] of [1, 2, 5, 200].entries()) {
            expect(pages[i], `${when}: ${name}, ${finds}, ${limit}`).toEqual(all.slice(0, limit));
          }
          counts[name] = [...(counts[name] ?? []), all.length];
        }
      }
      return counts;
    };
    // Each reader has a view of their own, so the test compares something.
    const judged = await compared('judged by every rule');
    expect(new Set(Object.values(judged).map(String)).size).toBe(4);

    // A newer rule, which nobody asked about any of this. Who is in a talk keeps what they sent and got,
    // and a team agent has of its person's only what its own key sent or was handed.
    await rule();
    const old = await compared('from before the newest rule');
    expect(old.dora).toEqual([0, 0, 0]);
    const fewer = (now: number[] = [], than: number[] = []) =>
      now.map((n, i) => n < (than[i] ?? 0));
    expect(fewer(old['the bot of bob'], old.bob)).toEqual([true, true, true]);
    // Its notes and talks stay. What was written about the job of its own key is from before that rule.
    expect(old['the bot of bob']?.map((n) => n > 0)).toEqual([true, true, false]);
    // A third of it is judged again, and the jobs of two of the four.
    const ready = await admin.$client`
      select id, access_keys as keys from agent_messages where state in ('ready', 'delivered') order by id`;
    for (const [i, { id, keys }] of ready.entries()) if (i % 3 === 0) await judge(id, keys);
    await admin.$client`
      update agent_jobs set access_checked_at = now() where id in (${lead.bob.id}, ${lead.alice2.id})`;
    await admin.$client`
      update agent_message_words w set access_checked_at = j.access_checked_at
        from agent_jobs j where w.finds = 'job' and w.found_id = j.id`;
    const part = await compared('judged in part');
    expect(part.dora?.some((n) => n > 0)).toBe(true);
    // The time its job is due by moves, as after a bad answer of the model: no word was written, and
    // the team agent finds nothing more.
    await admin.$client`update agent_jobs set summarized_at = now() where id = ${lead.bot.id}`;
    expect(await compared('due at another time')).toEqual(part);
    // Written again under that rule, the summary of its own job finds it for the team agent again.
    await admin.$client`update agent_jobs set written_at = now() where id = ${lead.bot.id}`;
    const again = await compared('written again');
    expect(again['the bot of bob']?.[2]).toBe((part['the bot of bob']?.[2] ?? 0) + 1);
    expect(again.bob).toEqual(part.bob);
    // Words that were closed to everybody but their person (hide_agent_names) find the job for the team
    // agent no more while a rule is on, and for its person as before.
    const written = (at: string) =>
      admin.$client.unsafe(`update agent_jobs set written_at = ${at} where id = $1`, [lead.bot.id]);
    await written("now() - interval '1000 years'");
    expect(await compared('closed to the team agent')).toEqual(part);
    // DEV-35522: words without a time, which the deploy's fill has not reached, find it under the rule
    // by the time the job was due by, as before there was a time of the words: since the rule, and not
    // from before it.
    await written('null');
    expect(await compared('no time, due since the rule')).toEqual(again);
    const due = (at: string) =>
      admin.$client.unsafe(`update agent_jobs set summarized_at = ${at} where id = $1`, [
        lead.bot.id,
      ]);
    await due("(select max(activated_at) from access_rules) - interval '1 microsecond'");
    expect(await compared('no time, due before the rule')).toEqual(part);
    await due('now()');
    await written('now()');
    // The rules go, and with them what they hid.
    await admin.$client`update access_rules set state = 'removed'`;
    const gone = await compared('with every rule removed');
    expect(fewer(old['the bot of bob'], gone['the bot of bob'])).toEqual([true, true, true]);
    // What was closed under a rule finds the job for the team agent again now that no rule is on
    // (DEV-35522): as before that rule, and as a job whose session turned private with none on, which
    // nothing closed. And so do words without a time, from before it was kept.
    await written("now() - interval '1000 years'");
    expect(await compared('closed, and no rule on')).toEqual(gone);
    await written('null');
    expect(await compared('from before the time was kept')).toEqual(gone);
  }, 60_000);
});

describe('a message judged after it was counted', () => {
  it('brings its words, its talk and the summary of that along', async () => {
    const [one, two] = [await rule(), await rule()];
    const [from, to] = [await session(alice), await session(alice)];
    const first = await send(from, to);
    const second = await send(to, from);
    expect(second.talk).toBe(first.talk);
    // The row a summary of the talk is found by.
    await admin.$client`
      insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids, stems)
      values (${first.talk}, ${alice.workspaceId}, 'talk', ${first.talk}, now(), ${alice.workspaceId},
              ${[alice.principalId]}::uuid[], '')`;
    const talk = async () => {
      const found = await access('agent_talks', first.talk);
      expect(await access('agent_message_words', first.talk)).toEqual(found);
      return found;
    };
    const mine = alice.principalId;
    const both = [one, two].sort();

    await judge(first.id, [one]);
    expect(await access('agent_message_words', first.id)).toEqual({ keys: [one], checked: true });
    expect(await access('agent_message_words', second.id)).toEqual({
      keys: [mine],
      checked: false,
    });
    // One of the two was not judged yet.
    expect(await talk()).toEqual({ keys: [one, mine].sort(), checked: false });
    await judge(second.id, both);
    expect(await talk()).toEqual({ keys: both, checked: true });
    await judge(second.id, null);
    expect(await talk()).toEqual({ keys: [one], checked: true });
    await judge(first.id, null);
    expect(await talk()).toEqual({ keys: null, checked: true });
    const [oldest] = await admin.$client`
      select k.access_checked_at = m.access_checked_at as is
        from agent_talks k join agent_messages m on m.id = ${second.id} where k.id = ${first.talk}`;
    expect(oldest?.is).toBe(true);
  });

  it('is no part of its talk’s keys while it waits or once it was refused', async () => {
    const covered = await rule();
    const [from, to] = [await session(alice), await session(alice)];
    const { id, talk } = await send(from, to);
    for (const state of ['checking', 'refused']) {
      const other = await inWorker((tx) => insert(tx, from, to, { state, keys: [covered] }));
      await admin.$client`update agent_messages set talk_id = ${talk} where id = ${other}`;
    }
    await judge(id, null);
    expect(await access('agent_talks', talk)).toEqual({ keys: null, checked: true });
  });

  it('counts for everybody once, when no rule covers it, however often it is judged', async () => {
    const covered = await rule();
    const [from, to] = [await session(alice), await session(alice)];
    const [first, second] = [await send(from, to), await send(to, from)];
    const none = { messages: 0, notes: 0, last: false, lastNote: false };
    expect([await open(from), await open(to)]).toEqual([none, none]);
    await judge(first.id, [covered]);
    expect(await open(from)).toEqual(none);
    for (const _ of [1, 2]) {
      await judge(second.id, null);
      const one = { messages: 1, notes: 0, last: true, lastNote: false };
      expect([await open(from), await open(to)]).toEqual([one, one]);
    }
    await judge(second.id, [covered]);
    expect(await open(from)).toMatchObject({ messages: 0 });
    await judge(second.id, null);
    await judge(first.id, null);
    expect([await open(from), await open(to)]).toMatchObject([{ messages: 2 }, { messages: 2 }]);
  });

  it('counts as a note when it is in no talk', async () => {
    await rule();
    const lead = await session(alice);
    const helper = await session(alice);
    await admin.$client`
      update agent_sessions set job_id = ${lead.id}, parent_id = ${lead.id} where id = ${helper.id}`;
    const { id, talk } = await send(helper, lead);
    expect(talk).toBeNull();
    await judge(id, null);
    expect(await open(lead)).toEqual({ messages: 1, notes: 1, last: true, lastNote: true });
  });

  it('leaves a job from before the newest rule as it is: that one is hidden as a whole', async () => {
    const [from, to] = [await session(alice), await session(alice)];
    const before = await send(from, to);
    expect(await open(from)).toMatchObject({ messages: 1 });
    await rule();
    const later = await session(alice);
    const { id } = await send(from, later);
    await judge(id, null);
    expect(await open(from)).toMatchObject({ messages: 1 });
    expect(await open(later)).toMatchObject({ messages: 1 });
    // And one that everybody could read before the rule is counted no second time.
    await judge(before.id, null);
    expect([await open(from), await open(to)]).toMatchObject([{ messages: 1 }, { messages: 1 }]);
  });

  it('of a private session is counted for nobody', async () => {
    await rule();
    const [from, hidden] = [await session(alice), await session(alice)];
    await admin.$client`update agent_sessions set private = true where id = ${hidden.id}`;
    const { id } = await send(from, hidden);
    await judge(id, null);
    expect(await open(from)).toMatchObject({ messages: 0 });
  });
});

describe('drop_agent_names', () => {
  it('names the workspace in each statement, and touches no job of another one', async () => {
    const [found] = await admin.$client`
      select prosrc as body from pg_proc where oid = 'drop_agent_names(agent_messages, uuid[])'::regprocedure`;
    const statements = String(found?.body)
      .replace(/--[^\n]*/g, '')
      .split(';')
      .filter((one) => /\b(agent_jobs j|agent_message_words w)\b/.test(one));
    // The lock, the look for the jobs, the update, and the words that go.
    expect(statements).toHaveLength(4);
    for (const one of statements) {
      expect(one).toMatch(/\b[jw]\.workspace_id = m\.workspace_id\b/);
    }

    const [from, to] = [await session(alice), await session(alice, bob)];
    const { id } = await send(from, to);
    await admin.$client`update agent_jobs set label_enc = '\\x00' where id = ${to.id}`;
    /** The jobs that are locked once it ran for this message, as one of workspace `of`. */
    const locked = (of: string) =>
      admin.transaction(async (tx) => {
        await tx.execute(sql`
          select drop_agent_names(jsonb_populate_record(m, jsonb_build_object('workspace_id', ${of}::text)), null)
            from agent_messages m where m.id = ${id}::uuid`);
        const free = await worker.transaction(async (other) => {
          await other.execute(
            sql`select set_config('app.workspace_id', ${alice.workspaceId}, true)`,
          );
          return other.execute<{ id: string }>(sql`
            select id from agent_jobs where id in (${from.id}::uuid, ${to.id}::uuid) for no key update skip locked`);
        });
        return [from.id, to.id].filter((job) => !free.some((row) => row.id === job));
      });
    const label = async () =>
      (await admin.$client`select label_enc as enc from agent_jobs where id = ${to.id}`)[0]?.enc;
    expect(await locked(carol.workspaceId)).toEqual([]);
    expect(await label()).not.toBeNull();
    expect(await locked(alice.workspaceId)).toEqual([from.id, to.id]);
    expect(await label()).toBeNull();
  });
});

describe('message_checks_waiting', () => {
  it('names the workspaces with something to judge, and answers the worker alone', async () => {
    const waiting = async () =>
      (await worker.execute(sql`select message_checks_waiting() as id`)).map((row) => row.id);
    const [from, to] = [await session(alice), await session(alice)];
    await send(from, to);
    expect(await waiting()).toEqual([]);
    await rule();
    const [one, two] = [await send(from, to), await send(from, to)];
    // Where agent messages are off, what waits goes on waiting.
    expect(await waiting()).toEqual([]);
    const turn = (on: boolean) =>
      admin.execute(
        sql`update workspaces set agent_messages = ${on} where id = ${alice.workspaceId}`,
      );
    await turn(true);
    expect(await waiting()).toEqual([alice.workspaceId]);
    await judge(one.id, null);
    expect(await waiting()).toEqual([alice.workspaceId]);
    // Its text is gone, so there is nothing left to judge.
    await inWorker((tx) =>
      tx.execute(sql`update agent_messages set text_enc = null where id = ${two.id}::uuid`),
    );
    expect(await waiting()).toEqual([]);
    await turn(false);
    const refused = await as(alice, (tx) => tx.execute(sql`select message_checks_waiting()`)).catch(
      (error) => error.cause?.code,
    );
    expect(refused).toBe('42501');
  });
});

describe('message_checks_older', () => {
  // 433-agent-older-messages.sql. What the job does with them is in packages/domain/test/messages/older.test.ts.
  it('names the workspaces with messages from before a rule once it is applied, and answers the worker alone', async () => {
    const waiting = async () =>
      (await worker.execute(sql`select message_checks_older() as id`)).map((row) => row.id);
    const waits = (caller: Caller) =>
      as(caller, async (tx) => {
        const [row] = await tx.execute<{ wait: boolean }>(sql`select agent_older_wait() as wait`);
        return row?.wait;
      });
    const settled = () =>
      inWorker((tx) =>
        tx.execute(
          sql`update agent_jobs set access_checked_at = now() where workspace_id = app_workspace_id()`,
        ),
      );
    await admin.$client`update workspaces set agent_messages = true where id = any (${[alice.workspaceId, carol.workspaceId]})`;
    // Without a key of its own nothing in a workspace can be read.
    await admin.$client`
      insert into workspace_keys (workspace_id, wrapped_key, key_ref)
      select id, '\\x00', 'none' from workspaces where id = any (${[alice.workspaceId, carol.workspaceId]})`;
    const [from, to] = [await session(alice), await session(alice, bob)];
    const [one, two] = [await send(from, to), await send(from, to)];
    expect([await waiting(), await waits(alice)]).toEqual([[], false]);

    const id = await rule();
    // Old memories go first, and the board says at once that something is missing.
    expect([await waiting(), await waits(alice)]).toEqual([[], true]);
    await admin.$client`update access_rules set applied_at = now() where id = ${id}`;
    expect(await waiting()).toEqual([alice.workspaceId]);
    // A rule of another workspace has nothing to look at there, and nobody is told of this one's.
    const theirs = await rule('active', carol);
    await admin.$client`update access_rules set applied_at = now() where id = ${theirs}`;
    expect([await waiting(), await waits(carol)]).toEqual([[alice.workspaceId], false]);

    // Two are left, then none: one is covered, and nobody could tell about the other.
    await judge(one.id, [id]);
    expect([await waiting(), await waits(alice)]).toEqual([[alice.workspaceId], true]);
    const unsure = () =>
      inWorker((tx) =>
        tx.execute(
          sql`update agent_messages set access_unsure_at = now() where id = ${two.id}::uuid`,
        ),
      );
    await unsure();
    expect(await waits(alice)).toBe(false);
    // What was written about their jobs is not shown again yet.
    expect(await waiting()).toEqual([alice.workspaceId]);
    await settled();
    expect(await waiting()).toEqual([]);

    // Under a new rule all are left, also the one nobody could tell about.
    const next = await rule();
    await admin.$client`update access_rules set applied_at = now() where id = ${next}`;
    await judge(one.id, [id]);
    expect([await waiting(), await waits(alice)]).toEqual([[alice.workspaceId], true]);
    await unsure();
    await settled();
    expect([await waiting(), await waits(alice)]).toEqual([[], false]);
    // One rule goes: it is asked about again, by the one that is left. The covered one is open.
    const remove = (gone: string) =>
      admin.$client`update access_rules set state = 'removed', removed_at = now() where id = ${gone}`;
    await remove(id);
    expect([await waiting(), await waits(alice)]).toEqual([[alice.workspaceId], true]);
    // The other one too: nobody is left to ask, and everybody reads it. Its job is counted again.
    await remove(next);
    expect([await waiting(), await waits(alice)]).toEqual([[alice.workspaceId], false]);
    const recounted = () =>
      inWorker(async (tx) => {
        const [row] = await tx.execute<{ n: number }>(sql`select recount_agent_jobs(1000) as n`);
        return row?.n;
      });
    expect(await recounted()).toBeGreaterThan(0);
    expect(await recounted()).toBe(0);
    expect([await waiting(), await waits(alice)]).toEqual([[], false]);
    // One that was made with no rule on has no time: it counts by when its session began.
    await admin.$client`update agent_jobs set access_checked_at = null`;
    expect(await waiting()).toEqual([alice.workspaceId]);
    expect(await recounted()).toBeGreaterThan(0);
    expect(await waiting()).toEqual([]);
    await admin.$client`update agent_jobs set access_checked_at = null`;
    await admin.$client`update agent_sessions set started_at = clock_timestamp()`;
    expect([await waiting(), await recounted()]).toEqual([[], 0]);
    // But for one that was sent under a rule and has a person's key since, which no rule's end opens.
    await inWorker((tx) =>
      tx.execute(sql`
        update agent_messages set access_unsure_at = null, access_keys = ${list([alice.principalId])},
                                  access_checked_at = now() - interval '1 minute' where id = ${two.id}::uuid`),
    );
    expect([await waiting(), await waits(alice)]).toEqual([[alice.workspaceId], true]);
    await judge(two.id, null);
    expect([await waiting(), await waits(alice)]).toEqual([[], false]);

    // Not where agent messages are off.
    const last = await rule();
    await admin.$client`update access_rules set applied_at = now() where id = ${last}`;
    expect(await waiting()).toEqual([alice.workspaceId]);
    await admin.$client`update workspaces set agent_messages = false where id = ${alice.workspaceId}`;
    expect(await waiting()).toEqual([]);
    await admin.$client`update workspaces set agent_messages = false where id = ${carol.workspaceId}`;
    await admin.$client`delete from workspace_keys`;

    const refused = (run: Promise<unknown>) =>
      run.then(
        () => 'answered',
        (error) => error.cause?.code,
      );
    const ws = alice.workspaceId;
    for (const call of [
      sql`select message_checks_older()`,
      sql`select agent_messages_older(${ws}::uuid)`,
      sql`select * from agent_rule_times(${ws}::uuid)`,
      sql`select agent_message_held(m) from agent_messages m`,
      sql`select agent_message_older(m, now(), now()) from agent_messages m`,
      sql`select agent_jobs_uncounted(${ws}::uuid, now(), now())`,
      sql`select agent_jobs_uncounted(${ws}::uuid, now(), now(), 20)`,
      sql`select recount_agent_jobs(20)`,
      sql`select * from agent_job_open(${ws}::uuid, ${ws}::uuid, now())`,
    ]) {
      expect(await refused(as(alice, (tx) => tx.execute(call)))).toBe('42501');
    }
    expect(await refused(inWorker((tx) => tx.execute(sql`select agent_older_wait()`)))).toBe(
      '42501',
    );
    const loop = database.connect('loop');
    for (const call of [
      sql`select message_checks_older()`,
      sql`select agent_older_wait()`,
      sql`select agent_messages_older(${ws}::uuid)`,
      sql`select recount_agent_jobs(20)`,
    ]) {
      expect(await refused(loop.execute(call))).toBe('42501');
    }
  });
});
