// DEV-33599: the tables of the messages between agents, at the database level
// (sql/420-agent-messages.sql). Who reads and writes each one, whatever the query, and what NOTIFY
// says. Nothing uses the tables yet.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Db,
  type Tx,
  withLoop,
  withPrincipal,
  withWorkspaceWorker,
} from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const DENIED = '42501';
const FORBIDDEN = 'OB403';
const TABLES = ['agent_sessions', 'agent_messages', 'agent_files', 'agent_overlaps'] as const;
type Table = (typeof TABLES)[number];
type Session = { id: string; address: string; personId: string };

let database: TestDatabase;
let admin: Db;
let app: Db;
let worker: Db;
let loop: Db;
let alice: Caller; // the admin of workspace a, a person
let bob: Caller; // an editor of a
let a1: Caller; // Alice's agents
let a2: Caller;
let b1: Caller; // Bob's agent
let team: Caller; // a's own agent, with Bob as its person
let lone: Caller; // a's own agent, with nobody
let carol: Caller; // the admin of another workspace
let sa1: Session; // a1's session
let sa2: Session;
let sb1: Session; // b1's session
let sub: Session; // a sub-agent inside b1's session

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
const inWorker = <T>(workspaceId: string, run: (tx: Tx) => Promise<T>) =>
  withWorkspaceWorker(worker, workspaceId, run);

/** How many rows of a table the caller reads, all or those the condition names. */
const seen = (caller: Caller, table: Table, where = 'true') =>
  as(
    caller,
    async (tx) => (await tx.execute(sql.raw(`select 1 from ${table} where ${where}`))).length,
  );
/** How many rows of a table a workspace has, read as the superuser. */
const count = async (table: Table, workspaceId: string) => {
  const [row] = await admin.$client`
    select count(*)::int as n from ${admin.$client(table)} where workspace_id = ${workspaceId}`;
  return row?.n as number;
};

const agent = async (of: Caller, name: string, owner: Caller | null, person: Caller | null) => {
  const [row] = await admin.$client`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id,
                            person_principal_id)
    values ('agent', ${name}, ${of.workspaceId}, ${owner ? 'user' : 'workspace'},
            ${owner?.principalId ?? null}, ${person?.principalId ?? null})
    returning id`;
  const principalId = row?.id as string;
  return {
    ...of,
    kind: 'agent' as const,
    principalId,
    displayName: name,
    ownerPrincipalId: owner?.principalId ?? null,
    actsAs: owner?.principalId ?? principalId,
  };
};

type SessionValues = {
  workspaceId?: string;
  principalId?: string;
  personId: string;
  rootId?: string;
  parentId?: string;
  private?: boolean;
  limited?: boolean;
};
/** The insert of a session, as the caller. Its values are free, so a test can give wrong ones. */
const insertSession = (tx: Pick<Tx, 'execute'>, caller: Caller, values: SessionValues) => {
  const id = randomUUID();
  const address = `s${id.slice(0, 8)}`;
  return tx
    .execute(sql`
      insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                  parent_id, harness, client_session, client_agent, private, limited)
      values (${id}::uuid, ${values.workspaceId ?? caller.workspaceId}::uuid, ${address},
              ${values.principalId ?? caller.principalId}::uuid, ${values.personId}::uuid,
              ${values.rootId ?? id}::uuid, ${values.parentId ?? null}::uuid, 'claude-code',
              ${randomUUID()}, ${values.rootId ? 'agent-1' : ''}, ${values.private ?? false},
              ${values.limited ?? false})`)
    .then((): Session => ({ id, address, personId: values.personId }));
};
const session = (caller: Caller, values: SessionValues) =>
  as(caller, (tx) => insertSession(tx, caller, values));

type MessageValues = {
  from?: Session | null;
  fromPersonId?: string;
  toPersonId?: string;
  workspaceId?: string;
  state?: string;
  kind?: string;
  ref?: string | null;
  replyTo?: string | null;
};
const insertMessage = async (
  tx: Pick<Tx, 'execute'>,
  caller: Caller,
  from: Session | null,
  to: Session,
  values: MessageValues = {},
) => {
  const id = randomUUID();
  await tx.execute(sql`
    insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                to_person_id, ref, reply_to, text_enc)
    values (${id}::uuid, ${values.workspaceId ?? caller.workspaceId}::uuid, ${values.kind ?? 'note'},
            ${values.state ?? 'ready'}, ${from?.id ?? null}::uuid,
            ${values.fromPersonId ?? from?.personId ?? null}::uuid, ${to.id}::uuid,
            ${values.toPersonId ?? to.personId}::uuid, ${values.ref ?? null},
            ${values.replyTo ?? null}::uuid, '\\x00')`);
  return id;
};
const message = (caller: Caller, from: Session | null, to: Session, values?: MessageValues) =>
  as(caller, (tx) => insertMessage(tx, caller, from, to, values));

/** Changes one message, and answers how many rows it changed. */
const change = async (tx: Pick<Tx, 'execute'>, id: string, set: string) =>
  (await tx.execute(sql.raw(`update agent_messages set ${set} where id = '${id}' returning id`)))
    .length;
const stateOf = async (id: string) => {
  const [row] = await admin.$client`select state from agent_messages where id = ${id}`;
  return row?.state as string;
};

/** A session, a message to itself, a file and an overlap, written as the superuser. */
const fill = async (of: Caller) => {
  const one = await insertSession(admin, of, { personId: of.principalId });
  const two = await insertSession(admin, of, { personId: of.principalId });
  await insertMessage(admin, of, one, two);
  await admin.$client`
    insert into agent_files (workspace_id, session_id, path_hash)
    values (${of.workspaceId}, ${one.id}, 'hash')`;
  const [first, second] = [one.id, two.id].sort();
  await admin.$client`
    insert into agent_overlaps (workspace_id, first_id, second_id, path_hash)
    values (${of.workspaceId}, ${first as string}, ${second as string}, 'hash')`;
};

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  worker = database.connect('worker');
  loop = database.connect('loop');
  alice = await seed(admin, 'a');
  carol = await seed(admin, 'b');
  const [user] = await admin.$client`
    insert into principals (kind, display_name, email)
    values ('user', 'bob', 'bob@test') returning id`;
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${alice.workspaceId}, ${user?.id}, 'editor')`;
  bob = { ...alice, principalId: user?.id, actsAs: user?.id, role: 'editor', displayName: 'bob' };
  a1 = await agent(alice, 'a1', alice, null);
  a2 = await agent(alice, 'a2', alice, null);
  b1 = await agent(alice, 'b1', bob, null);
  team = await agent(alice, 'team', null, bob);
  lone = await agent(alice, 'lone', null, null);
  sa1 = await session(a1, { personId: alice.principalId });
  sa2 = await session(a2, { personId: alice.principalId });
  sb1 = await session(b1, { personId: bob.principalId });
  sub = await session(b1, { personId: bob.principalId, rootId: sb1.id, parentId: sb1.id });
});

afterAll(async () => {
  await database?.drop();
});

describe('message_person', () => {
  it('is the person, their agents’ person, the person of a team agent, else the agent itself', async () => {
    const person = (caller: Caller) =>
      as(caller, async (tx) => {
        const [row] = await tx.execute<{ id: string }>(sql`select message_person() as id`);
        return row?.id;
      });
    expect(await person(alice)).toBe(alice.principalId);
    expect(await person(a1)).toBe(alice.principalId);
    expect(await person(b1)).toBe(bob.principalId);
    expect(await person(team)).toBe(bob.principalId);
    expect(await person(lone)).toBe(lone.principalId);
  });
});

describe('agent_messages, the workspace setting', () => {
  it('is off until an admin who is a person sets it', async () => {
    const read = async () => {
      const [row] = await admin.$client`
        select agent_messages as "on" from workspaces where id = ${alice.workspaceId}`;
      return row?.on as boolean;
    };
    const set = (caller: Caller, on: boolean | null) =>
      outcome(
        as(caller, (tx) =>
          tx.execute(sql`select set_agent_messages(${alice.workspaceId}::uuid, ${on}::boolean)`),
        ),
      );
    expect(await read()).toBe(false);
    for (const who of [bob, a1, carol]) expect(await set(who, true)).toBe(FORBIDDEN);
    expect(await read()).toBe(false);
    expect(await set(alice, true)).toBe('ok');
    expect(await read()).toBe(true);
    expect(await set(alice, null)).toBe('ok');
    expect(await read()).toBe(false);
  });
});

describe('another workspace', () => {
  it('reads no session, message, file or overlap, and its jobs neither', async () => {
    await fill(alice);
    for (const table of TABLES) {
      const all = await count(table, alice.workspaceId);
      expect(all, table).toBeGreaterThan(0);
      expect(await seen(carol, table), table).toBe(0);
      const jobs = (workspaceId: string) =>
        inWorker(
          workspaceId,
          async (tx) => (await tx.execute(sql.raw(`select 1 from ${table}`))).length,
        );
      expect(await jobs(carol.workspaceId), table).toBe(0);
      expect(await jobs(alice.workspaceId), table).toBe(all);
    }
  });

  it('cannot take a session, a message, a file or an overlap across', async () => {
    const mine = await session(carol, { personId: carol.principalId });
    // Into a's workspace, as Carol: the wall.
    expect(
      await outcome(
        session(carol, { personId: carol.principalId, workspaceId: alice.workspaceId }),
      ),
    ).toBe(DENIED);
    expect(await outcome(message(carol, mine, sb1, { workspaceId: alice.workspaceId }))).toBe(
      DENIED,
    );
    // In b's workspace with a's ids: the keys inside a workspace, or sessions she does not see.
    for (const wrong of [{ rootId: sa1.id }, { parentId: sa1.id }]) {
      expect(await outcome(session(carol, { personId: carol.principalId, ...wrong }))).toBe(
        '23503',
      );
    }
    expect(await outcome(message(carol, mine, sb1))).toBe(DENIED);
    expect(await outcome(message(carol, sa1, mine, { fromPersonId: carol.principalId }))).toBe(
      '23503',
    );
    const [first, second] = [sa1.id, sb1.id].sort();
    const overlap = as(carol, (tx) =>
      tx.execute(sql`
        insert into agent_overlaps (workspace_id, first_id, second_id, path_hash)
        values (${carol.workspaceId}::uuid, ${first}::uuid, ${second}::uuid, 'x')`),
    );
    expect(await outcome(overlap)).toBe(DENIED);
    const file = as(carol, (tx) =>
      tx.execute(sql`
        insert into agent_files (workspace_id, session_id, path_hash)
        values (${carol.workspaceId}::uuid, ${sa1.id}::uuid, 'x')`),
    );
    expect(await outcome(file)).toBe(DENIED); // she does not see the session
  });
});

describe('agent_sessions', () => {
  it('shows a private and a limited session to agents of the same person only', async () => {
    const hidden = await session(a1, { personId: alice.principalId, private: true });
    const limited = await session(a1, { personId: alice.principalId, limited: true });
    for (const { id } of [hidden, limited]) {
      expect(await seen(bob, 'agent_sessions', `id = '${id}'`)).toBe(0);
      expect(await seen(b1, 'agent_sessions', `id = '${id}'`)).toBe(0);
      expect(await seen(a2, 'agent_sessions', `id = '${id}'`)).toBe(1);
      expect(await seen(alice, 'agent_sessions', `id = '${id}'`)).toBe(1);
    }
    expect(await seen(bob, 'agent_sessions', `id = '${sa1.id}'`)).toBe(1);
  });

  it('is written for the caller itself only, and as its own person', async () => {
    expect(await outcome(session(b1, { personId: alice.principalId }))).toBe(DENIED);
    expect(
      await outcome(session(b1, { personId: bob.principalId, principalId: a1.principalId })),
    ).toBe(DENIED);
    const idle = (caller: Caller) =>
      as(
        caller,
        async (tx) =>
          (
            await tx.execute(
              sql`update agent_sessions set state = 'idle' where id = ${sa1.id}::uuid returning id`,
            )
          ).length,
      );
    expect(await idle(b1)).toBe(0);
    expect(await idle(a2)).toBe(0); // the same person, another agent
    expect(await idle(alice)).toBe(0);
    expect(await idle(a1)).toBe(1);
  });

  // DEV-36091: the way up from a session is its own person's. No route writes another, and the policies
  // would let a caller: the database refuses it to everybody, the owner of the tables too.
  it('works under a session of its own person only, also one of that person it does not see', async () => {
    const [hers, his] = [
      await session(a1, { personId: alice.principalId }),
      await session(b1, { personId: bob.principalId }),
    ];
    const shy = await session(a2, { personId: alice.principalId, private: true });
    expect(await outcome(session(b1, { personId: bob.principalId, parentId: hers.id }))).toBe(
      FORBIDDEN,
    );
    expect(await outcome(session(b1, { personId: bob.principalId, parentId: shy.id }))).toBe(
      FORBIDDEN,
    );
    const under = (caller: Caller, one: Session, parent: Session) =>
      outcome(
        as(caller, (tx) =>
          tx.execute(sql`
            update agent_sessions set parent_id = ${parent.id}::uuid where id = ${one.id}::uuid returning id`),
        ),
      );
    expect([await under(b1, his, hers), await under(b1, his, shy)]).toEqual([FORBIDDEN, FORBIDDEN]);
    expect(
      await outcome(
        admin.$client`update agent_sessions set parent_id = ${hers.id} where id = ${his.id}`,
      ),
    ).toBe(FORBIDDEN);
    // Its own person's, by another of their agents, a team agent that counts as them, or itself.
    const its = await session(team, { personId: bob.principalId });
    expect([await under(b1, his, its), await under(team, its, his)]).toEqual(['ok', 'ok']);
    expect(await outcome(session(a2, { personId: alice.principalId, parentId: hers.id }))).toBe(
      'ok',
    );
    const [row] = await admin.$client`select parent_id from agent_sessions where id = ${his.id}`;
    expect(row?.parent_id).toBe(its.id);
  });

  // DEV-37456: asked once the statement has written its rows, behind the foreign key. Asked before each
  // row, a statement that still ran when another person's session committed took that one: the row saw
  // no such session yet, and the key, which is asked at the end, found it. The second row waits for a
  // lock where the check of pull request 1111 slept, so nothing here is timed.
  it('takes no session of another person that commits while its own statement still runs', async () => {
    const gate = Number.parseInt(randomUUID().slice(0, 7), 16);
    const signal = <T = void>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    };
    const [parent, commit, shut] = [signal<Session>(), signal(), signal()];
    const hers = as(a1, async (tx) => {
      parent.resolve(await insertSession(tx, a1, { personId: alice.principalId }));
      await commit.promise;
    });
    const held = admin.$client.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${gate}::bigint)`;
      shut.resolve();
      await commit.promise;
      await hers;
    });
    await shut.promise;
    const [child, beside] = [randomUUID(), randomUUID()];
    const row = (id: string, under: string | null) =>
      sql`select ${id}::uuid, ${alice.workspaceId}::uuid, ${`s${id.slice(0, 8)}`}, ${b1.principalId}::uuid,
                 ${bob.principalId}::uuid, ${id}::uuid, ${under}::uuid, 'claude-code', ${randomUUID()}, ''`;
    const under = (await parent.promise).id;
    const his = outcome(
      as(b1, (tx) =>
        tx.execute(sql`
          insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                      parent_id, harness, client_session, client_agent)
          ${row(child, under)}
          union all
          select r.* from (${row(beside, null)}) r, lateral (select pg_advisory_xact_lock(${gate}::bigint)) l`),
      ),
    );
    // His first row is written, and the second waits: now her session commits, and then his goes on.
    for (;;) {
      const [waits] = await admin.$client`
        select count(*)::int as n from pg_locks
         where locktype = 'advisory' and not granted
           and database = (select oid from pg_database where datname = current_database())`;
      if (waits?.n > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const [early] =
      await admin.$client`select count(*)::int as n from agent_sessions where id = ${under}`;
    expect(early?.n).toBe(0);
    commit.resolve();
    await held;
    expect(await his).toBe(FORBIDDEN);
    const written = await admin.$client`
      select id from agent_sessions where id in (${under}, ${child}, ${beside})`;
    expect(written.map((one) => one.id)).toEqual([under]);
    // The key is asked first, so what it finds is committed when the way up is asked: by their names.
    const order = await admin.$client`
      select tgname as name from pg_trigger
       where tgrelid = 'agent_sessions'::regclass and tgtype & 2 = 0
         and (tgname like 'agent_sessions_parent_own_%'
              or (tgname like 'RI_ConstraintTrigger_c_%' and tgconstraint =
                  (select oid from pg_constraint where conname = 'agent_sessions_parent_fk')))
       order by tgname collate "C"`;
    expect(order.map((one) => one.name.replace(/_\d+$/, ''))).toEqual([
      'RI_ConstraintTrigger_c',
      'RI_ConstraintTrigger_c',
      'agent_sessions_parent_own_insert',
      'agent_sessions_parent_own_update',
    ]);

    // An upsert that sets it is a change of it.
    const mine = await session(b1, { personId: bob.principalId });
    const upsert = as(b1, (tx) =>
      tx.execute(sql`
        insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                    parent_id, harness, client_session, client_agent)
        ${row(mine.id, under)}
        on conflict (id) do update set parent_id = excluded.parent_id`),
    );
    expect(await outcome(upsert)).toBe(FORBIDDEN);
  });

  it('keeps its address and its client’s id once in a workspace, and loses only its parent with it', async () => {
    const twice = (column: string) =>
      outcome(
        admin.execute(
          sql.raw(`update agent_sessions s set ${column} = (select o.${column} from agent_sessions o
                    where o.id = '${sa2.id}') where s.id = '${sa1.id}'`),
        ),
      );
    expect(await twice('address')).toBe('23505');
    const [copy] = await admin.$client`
      select client_session from agent_sessions where id = ${sa1.id}`;
    const again = admin.$client`
      insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                  harness, client_session)
      select x.id, ${alice.workspaceId}, 'zzzz', ${a1.principalId}, ${alice.principalId}, x.id,
             'claude-code', ${copy?.client_session}
        from (select gen_random_uuid() as id) x`;
    expect(await outcome(again)).toBe('23505');

    const parent = await session(a1, { personId: alice.principalId });
    const child = await session(a2, { personId: alice.principalId, parentId: parent.id });
    const inside = await session(a1, { personId: alice.principalId, rootId: parent.id });
    await admin.$client`delete from agent_sessions where id = ${parent.id}`;
    const left = await admin.$client`
      select id, workspace_id, parent_id from agent_sessions
       where id in (${child.id}, ${inside.id})`;
    // The sub-agent went with its session. The other session stays, with no orchestrator.
    expect(left.map((row) => ({ ...row }))).toEqual([
      { id: child.id, workspace_id: alice.workspaceId, parent_id: null },
    ]);
  });
});

describe('agent_messages', () => {
  it('is written by the sender’s person only, and names the person of each session', async () => {
    expect(await outcome(message(b1, sa1, sb1))).toBe(DENIED);
    // As b1's own person, but from a1's session: the foreign key.
    expect(await outcome(message(b1, sa1, sb1, { fromPersonId: bob.principalId }))).toBe('23503');
    expect(await outcome(message(b1, sb1, sa1, { toPersonId: bob.principalId }))).toBe('23503');
    expect(await outcome(message(b1, sb1, sa1))).toBe('ok');
  });

  it('goes into a private or limited session from agents of its own person only', async () => {
    for (const shut of [{ private: true }, { limited: true }]) {
      const hidden = await session(a1, { personId: alice.principalId, ...shut });
      expect(await outcome(message(b1, sb1, hidden))).toBe(DENIED);
      expect(await outcome(message(a2, sa2, hidden))).toBe('ok');
      expect(await outcome(message(a1, hidden, sb1))).toBe('ok'); // his is open
    }
  });

  it('starts as checking or ready, never as delivered or refused', async () => {
    for (const state of ['checking', 'ready']) {
      expect(await outcome(message(a1, sa1, sb1, { state })), state).toBe('ok');
    }
    for (const state of ['delivered', 'refused']) {
      expect(await outcome(message(a1, sa1, sb1, { state })), state).toBe(DENIED);
    }
  });

  it('takes only what its kind needs', async () => {
    const wrong = (values: MessageValues, from: Session | null = sa1) =>
      outcome(message(a1, from, sb1, { fromPersonId: alice.principalId, ...values }));
    expect(await wrong({ kind: 'question' })).toBe('23514'); // no ref
    expect(await wrong({ kind: 'answer' })).toBe('23514'); // answers nothing
    expect(await wrong({ kind: 'note' }, null)).toBe('23514'); // from nobody
    // Only the worker's role inserts one itself: "a notice" below.
    const notice = (from: Session | null) =>
      outcome(
        inWorker(alice.workspaceId, (tx) =>
          insertMessage(tx, a1, from, sb1, { kind: 'notice', fromPersonId: alice.principalId }),
        ),
      );
    expect(await notice(sa1)).toBe('23514'); // from a session
    expect(await wrong({ kind: 'shout' })).toBe('23514');
    expect(await notice(null)).toBe('ok');
    expect(await wrong({ kind: 'question', ref: '4hzk' })).toBe('ok');
    expect(await wrong({ kind: 'question', ref: '4hzk' })).toBe('23505'); // one name, one question
  });

  it('shows to the sender’s person at once, and to the receiver’s once it is ready', async () => {
    const reads = async (id: string) => [
      await seen(alice, 'agent_messages', `id = '${id}'`),
      await seen(bob, 'agent_messages', `id = '${id}'`),
    ];
    const id = await message(a1, sa1, sb1, { state: 'checking' });
    expect(await reads(id)).toEqual([1, 0]);
    expect(await seen(b1, 'agent_messages', `id = '${id}'`)).toBe(0);
    // Ready alone is not enough (DEV-33773): until the check wrote its keys it is its sender's
    // person's, and a delivery writes them with the state.
    const ready = (keys: string) =>
      inWorker(alice.workspaceId, (tx) =>
        change(tx, id, `state = 'ready', ready_at = now(), access_keys = ${keys}`),
      );
    expect(await ready('access_keys')).toBe(1);
    expect(await reads(id)).toEqual([1, 0]);
    expect(await ready('null, access_checked_at = now()')).toBe(1);
    expect(await reads(id)).toEqual([1, 1]);
    expect(await seen(b1, 'agent_messages', `id = '${id}'`)).toBe(1);
    expect(await seen(team, 'agent_messages', `id = '${id}'`)).toBe(1); // Bob's too
    expect(await seen(lone, 'agent_messages', `id = '${id}'`)).toBe(0);

    const refused = await message(a1, sa1, sb1, { state: 'checking' });
    await inWorker(alice.workspaceId, (tx) => change(tx, refused, `state = 'refused'`));
    expect(await reads(refused)).toEqual([1, 0]);
  });

  it('goes from ready to delivered by the receiver’s person, and no other way by a caller', async () => {
    const id = await message(a1, sa1, sb1, { state: 'checking' });
    const set = (caller: Caller, values: string) => as(caller, (tx) => change(tx, id, values));
    const states = ['checking', 'refused'];
    for (const state of states) {
      await admin.$client`update agent_messages set state = ${state} where id = ${id}`;
      for (const to of ['ready', 'delivered']) {
        expect(await set(b1, `state = '${to}'`), `${state} to ${to}`).toBe(0); // not there for him
        // The sender would get round the access rules.
        expect(await outcome(set(a1, `state = '${to}'`)), `${state} to ${to}`).toBe(FORBIDDEN);
      }
      expect(await stateOf(id)).toBe(state);
    }
    // As the check delivers it: no rule covers it, so it has no key.
    await admin.$client`
      update agent_messages set state = 'ready', access_keys = null where id = ${id}`;
    expect(await outcome(set(alice, `state = 'delivered'`))).toBe(FORBIDDEN);
    expect(await outcome(set(alice, 'delivered_at = now()'))).toBe(FORBIDDEN);
    expect(await outcome(set(alice, 'answered_at = now()'))).toBe(FORBIDDEN);
    for (const to of ['checking', 'refused']) {
      expect(await outcome(set(b1, `state = '${to}'`)), to).toBe(FORBIDDEN);
    }
    expect(await set(b1, `state = 'delivered', delivered_at = now()`)).toBe(1);
    expect(await set(b1, 'answered_at = now()')).toBe(1);
    expect(await outcome(set(b1, `state = 'ready'`))).toBe(FORBIDDEN);
    expect(await stateOf(id)).toBe('delivered');
    // No caller writes a word or the time of the check.
    for (const values of [`text_enc = null`, 'ready_at = now()', `kind = 'notice'`]) {
      expect(await outcome(set(b1, values)), values).toBe(DENIED);
    }
  });

  it('goes with its question, and with either session', async () => {
    const question = await message(a1, sa1, sb1, { kind: 'question', ref: '7abc' });
    const answer = await message(b1, sb1, sa1, { kind: 'answer', replyTo: question });
    await inWorker(alice.workspaceId, (tx) =>
      tx.execute(sql`delete from agent_messages where id = ${question}::uuid`),
    );
    expect(await stateOf(answer)).toBeUndefined();
    const gone = await session(a1, { personId: alice.principalId });
    const sent = await message(a1, gone, sb1);
    const got = await message(b1, sb1, gone);
    await admin.$client`delete from agent_sessions where id = ${gone.id}`;
    expect([await stateOf(sent), await stateOf(got)]).toEqual([undefined, undefined]);
  });
});

describe('agent_files and agent_overlaps', () => {
  it('take a file only for a session the caller may write', async () => {
    const touch = (caller: Caller, to: Session) =>
      as(caller, (tx) =>
        tx.execute(sql`
          insert into agent_files (workspace_id, session_id, path_hash)
          values (${caller.workspaceId}::uuid, ${to.id}::uuid, 'touched')
          on conflict (session_id, path_hash) do update set at = now() returning at`),
      );
    expect(await outcome(touch(a1, sa1))).toBe('ok');
    expect(await outcome(touch(a1, sa1))).toBe('ok');
    for (const who of [a2, b1, alice]) expect(await outcome(touch(who, sa1))).toBe(DENIED);
    expect(await seen(b1, 'agent_files', `session_id = '${sa1.id}'`)).toBe(1);
    const later = await as(b1, (tx) =>
      tx.execute(
        sql`update agent_files set at = now() where session_id = ${sa1.id}::uuid returning at`,
      ),
    );
    expect(later).toHaveLength(0);
  });

  it('show a file, and the branch it changed on, where the session shows', async () => {
    const shut = await session(a1, { personId: alice.principalId, private: true });
    await as(a1, (tx) =>
      tx.execute(sql`
        insert into agent_files (workspace_id, session_id, path_hash, branch)
        values (${alice.workspaceId}::uuid, ${shut.id}::uuid, 'shut', 'secret-plan')`),
    );
    const of = `session_id = '${shut.id}'`;
    for (const who of [a1, a2, alice]) expect(await seen(who, 'agent_files', of)).toBe(1);
    for (const who of [bob, b1, lone]) expect(await seen(who, 'agent_files', of)).toBe(0);
  });

  const pair = (caller: Caller, one: string | undefined, two: string | undefined) =>
    outcome(
      as(caller, (tx) =>
        tx.execute(sql`
          insert into agent_overlaps (workspace_id, first_id, second_id, path_hash)
          values (${caller.workspaceId}::uuid, ${one}::uuid, ${two}::uuid, 'pair')`),
      ),
    );

  it('take a pair once, the smaller id first', async () => {
    const [first, second] = [sa1.id, sb1.id].sort();
    expect(await pair(a1, second, first)).toBe('23514');
    expect(await pair(a1, first, second)).toBe('ok');
    expect(await pair(a1, first, second)).toBe('23505');
  });

  it('take a pair only with a session of the caller, and none with one it does not see', async () => {
    const mine = await session(a1, { personId: alice.principalId, private: true });
    const other = await session(a1, { personId: alice.principalId, private: true });
    const of = (caller: Caller, ...two: Session[]) => {
      const [first, second] = two.map(({ id }) => id).sort();
      return pair(caller, first, second);
    };
    expect(await of(b1, mine, other)).toBe(DENIED); // two of Alice's
    expect(await of(b1, sb1, mine)).toBe(DENIED); // his own and a private one of hers
    expect(await of(b1, sa1, sa2)).toBe(DENIED); // two he sees, and none is his
    expect(await of(b1, sb1, sa2)).toBe('ok');
    expect(await of(a1, mine, other)).toBe('ok');
    expect(await of(a1, mine, sa2)).toBe('ok');
  });
});

describe('a notice, which reads as from One Brain itself', () => {
  const write = (tx: Pick<Tx, 'execute'>, to: Session, about: Session) =>
    tx.execute(sql`
      select write_agent_notice(${randomUUID()}::uuid, ${to.id}::uuid, ${about.id}::uuid, '\\x00',
                                null, null, ${alice.workspaceId}::uuid)`);
  const notice = (caller: Caller, to: Session, about: Session) =>
    outcome(as(caller, (tx) => write(tx, to, about)));
  /** Both changed the file, and with `paired` the pair is noted, as the superuser. */
  const change = async (one: Session, two: Session, paired: boolean) => {
    const [first, second] = [one.id, two.id].sort() as [string, string];
    const [hash, workspace] = [randomUUID(), alice.workspaceId];
    await admin.$client`
      insert into agent_files (workspace_id, session_id, path_hash)
      values (${workspace}, ${first}, ${hash}), (${workspace}, ${second}, ${hash})`;
    if (!paired) return;
    await admin.$client`
      insert into agent_overlaps (workspace_id, first_id, second_id, path_hash)
      values (${workspace}, ${first}, ${second}, ${hash})`;
  };

  it('is inserted by no caller, into an open session either', async () => {
    const values = { kind: 'notice', fromPersonId: bob.principalId };
    expect(await outcome(message(b1, null, sa1, values))).toBe(DENIED);
    expect(await outcome(message(b1, null, sb1, values))).toBe(DENIED);
  });

  it('goes between two sessions that changed one file, by the caller whose one of them is', async () => {
    const mine = await session(a1, { personId: alice.principalId });
    const his = await session(b1, { personId: bob.principalId });
    expect(await notice(b1, mine, his)).toBe(FORBIDDEN);
    await change(mine, his, false);
    expect(await notice(b1, mine, his)).toBe(FORBIDDEN);
    // A pair alone says nothing: a caller may note one of its own with any it sees.
    const other = await session(a1, { personId: alice.principalId });
    const [first, second] = [other.id, his.id].sort();
    await as(b1, (tx) =>
      tx.execute(sql`
        insert into agent_overlaps (workspace_id, first_id, second_id, path_hash)
        values (${alice.workspaceId}::uuid, ${first}::uuid, ${second}::uuid, 'made up')`),
    );
    expect(await notice(b1, other, his)).toBe(FORBIDDEN);

    await change(mine, his, true);
    for (const caller of [a1, b1]) {
      expect([await notice(caller, mine, his), await notice(caller, his, mine)]).toEqual([
        'ok',
        'ok',
      ]);
    }
    const written = await admin.$client`
      select kind, state, from_id, from_person_id, to_person_id, about_id from agent_messages
       where to_id = ${mine.id} order by from_person_id = ${bob.principalId}`;
    expect(written.map((row) => ({ ...row }))).toEqual(
      [alice, bob].map((by) => ({
        kind: 'notice',
        state: 'ready',
        from_id: null,
        from_person_id: by.principalId,
        to_person_id: alice.principalId,
        about_id: his.id,
      })),
    );
    // Neither is theirs: Alice's other agent, she herself, and somebody of another workspace.
    for (const caller of [a2, alice, carol]) {
      expect(await notice(caller, mine, his)).toBe(FORBIDDEN);
    }
    // The worker inserts its own.
    expect(await outcome(inWorker(alice.workspaceId, (tx) => write(tx, mine, his)))).toBe(DENIED);
  });

  it('goes to nobody of another person about a private session, nor to one', async () => {
    const shut = await session(a1, { personId: alice.principalId, private: true });
    const own = await session(a2, { personId: alice.principalId });
    const his = await session(b1, { personId: bob.principalId });
    await change(shut, his, true);
    await change(shut, own, true);
    for (const caller of [a1, b1]) {
      expect([await notice(caller, shut, his), await notice(caller, his, shut)]).toEqual([
        FORBIDDEN,
        FORBIDDEN,
      ]);
    }
    expect([await notice(a1, shut, own), await notice(a1, own, shut)]).toEqual(['ok', 'ok']);
  });
});

describe('the notice that an agent ended', () => {
  type Place = { talk: string | null; job: string | null; audience: string | null };
  /**
   * Where the notice about a question goes: what place_agent_message answers for one from the agent that
   * was asked to its asker, as tellAskers asks it. Read as the owner, so that what a caller is refused is
   * the write's own doing. For an id that is no message, what the tests handed in before DEV-37813.
   */
  const placeOf = (question: string): Promise<Place> =>
    admin.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${alice.workspaceId}, true)`);
      const [placed] = await tx.execute<Place>(sql`
        select p.talk_id as talk, p.job_id as job, p.audience_id as audience
          from agent_messages q, place_agent_message(q.to_id, q.from_id, 'notice', q.id, null) p
         where q.id = ${question}::uuid`);
      return placed ?? { talk: null, job: null, audience: alice.workspaceId };
    });
  const writeTo = (caller: Caller, question: string, { talk, job, audience }: Place) =>
    outcome(
      as(caller, (tx) =>
        tx.execute(sql`
          select write_agent_ended(${randomUUID()}::uuid, ${question}::uuid, '\\x00', ${talk}::uuid,
                                   ${job}::uuid, ${audience}::uuid)`),
      ),
    );
  const write = async (caller: Caller, question: string) =>
    writeTo(caller, question, await placeOf(question));
  const ends = (one: Session) =>
    admin.$client`update agent_sessions set state = 'ended' where id = ${one.id}`;
  const question = (from: Session, to: Session) =>
    insertMessage(admin, a1, from, to, { kind: 'question', ref: randomUUID() });

  it('goes to who asked it, once, and only by the caller whose sub-agent it was', async () => {
    const top = await session(a1, { personId: alice.principalId });
    const sub = await session(a1, { personId: alice.principalId, rootId: top.id });
    const asker = await session(a2, { personId: alice.principalId });
    const asked = await question(asker, sub);
    expect(await write(a1, asked)).toBe(FORBIDDEN); // it runs
    await ends(sub);
    for (const caller of [a2, b1, alice, carol]) expect(await write(caller, asked)).toBe(FORBIDDEN);
    expect(await write(a1, asked)).toBe('ok');
    expect(await write(a1, asked)).toBe(FORBIDDEN); // told
    const written = await admin.$client`
      select kind, state, from_id, to_id, about_id from agent_messages where reply_to = ${asked}`;
    expect(written.map((row) => ({ ...row }))).toEqual([
      { kind: 'notice', state: 'ready', from_id: null, to_id: asker.id, about_id: sub.id },
    ]);
  });

  // DEV-36092: until then it was of a sub-agent alone.
  it('goes to who asked a whole session too, once that has ended, and only by its caller', async () => {
    const top = await session(a1, { personId: alice.principalId });
    const asked = await question(await session(a2, { personId: alice.principalId }), top);
    expect(await write(a1, asked)).toBe(FORBIDDEN); // it runs
    await ends(top);
    for (const caller of [a2, b1, alice, carol]) expect(await write(caller, asked)).toBe(FORBIDDEN);
    expect([await write(a1, asked), await write(a1, asked)]).toEqual(['ok', FORBIDDEN]);
  });

  // DEV-37456: the function says itself who is told, whoever calls it. A sub-agent that turned private, or
  // whose key opens one folder, is its person's own agents' alone: an asker outside read here that it ended,
  // when the key of that sub-agent asked for the notice, as the API of before DEV-36091 did.
  it('goes to no asker that does not see the sub-agent, by the key of that sub-agent either', async () => {
    const top = await session(b1, { personId: bob.principalId });
    const askers = [
      await session(a1, { personId: alice.principalId }), // somebody else's agent
      await session(team, { personId: bob.principalId }), // a team agent that counts as its person
      await session(b1, { personId: bob.principalId }), // one of its person's own
    ];
    const told = async (sub: Session, hide: string) => {
      const asked = [];
      for (const asker of askers) asked.push(await question(asker, sub));
      await admin.execute(
        sql.raw(`update agent_sessions set state = 'ended'${hide} where id = '${sub.id}'`),
      );
      const outcomes = [];
      for (const id of asked) outcomes.push(await write(b1, id));
      const written = await admin.$client`
        select to_id from agent_messages where kind = 'notice' and about_id = ${sub.id}`;
      return {
        outcomes,
        to: written.map((row) => askers.findIndex((one) => one.id === row.to_id)),
      };
    };
    const sub = () => session(b1, { personId: bob.principalId, rootId: top.id });
    for (const hide of [', private = true', ', limited = true']) {
      expect(await told(await sub(), hide)).toEqual({
        outcomes: [FORBIDDEN, FORBIDDEN, 'ok'],
        to: [2],
      });
    }
    // One that everybody sees tells everybody who asked it, as before.
    const open = await told(await sub(), '');
    expect(open.outcomes).toEqual(['ok', 'ok', 'ok']);
    expect(open.to.toSorted()).toEqual([0, 1, 2]);
  });

  it('says nothing of a note or a question that has its answer', async () => {
    const top = await session(a1, { personId: alice.principalId });
    const sub = await session(a1, { personId: alice.principalId, rootId: top.id });
    const asker = await session(a2, { personId: alice.principalId });
    const [note, done, doneByTop] = [
      await insertMessage(admin, a1, asker, sub),
      await question(asker, sub),
      await question(asker, top),
    ];
    for (const id of [done, doneByTop]) await change(admin, id, 'answered_at = now()');
    await ends(top);
    await ends(sub);
    for (const id of [note, done, doneByTop]) expect(await write(a1, id)).toBe(FORBIDDEN);
  });

  // DEV-36092: all notices of one end in one statement, and who was told is decided in the database.
  const list = (ids: (string | null)[] | null) =>
    sql`${ids && `{${ids.map((id) => id ?? 'NULL').join(',')}}`}::uuid[]`;
  /** The six arrays of one call, each as it is handed in: null for none at all. */
  type Given = {
    ids: (string | null)[] | null;
    questions: (string | null)[] | null;
    texts: (string | null)[] | null;
    talks: (string | null)[] | null;
    jobs: (string | null)[] | null;
    audiences: (string | null)[] | null;
  };
  /** One call of a form for several, by its name, as the caller. */
  const callGiven = (caller: Caller, given: Given, form = 'write_agent_ended_notices') => {
    const texts = given.texts && `{${given.texts.map((text) => text ?? 'NULL').join(',')}}`;
    return as(caller, (tx) =>
      tx.execute(sql`
        select ${sql.raw(form)}(${list(given.ids)}, ${list(given.questions)}, ${texts}::bytea[],
                                ${list(given.talks)}, ${list(given.jobs)},
                                ${list(given.audiences)}) as id`),
    );
  };
  /** That call: how many notices it wrote, or why it was refused. */
  const writeGiven = async (caller: Caller, given: Given, form?: string) => {
    try {
      return (await callGiven(caller, given, form)).length;
    } catch (error) {
      return ((error as { cause?: { code?: string } }).cause ?? (error as { code?: string })).code;
    }
  };
  /** What a well-formed call gives for these questions, each in its place. */
  const givenFor = async (questions: string[]): Promise<Given> => {
    const places = [];
    for (const question of questions) places.push(await placeOf(question));
    return {
      ids: questions.map(() => randomUUID()),
      questions,
      texts: questions.map(() => '"\\\\x00"'),
      talks: places.map(({ talk }) => talk),
      jobs: places.map(({ job }) => job),
      audiences: places.map(({ audience }) => audience),
    };
  };
  /** The notices that one call writes for these questions: how many, or why it was refused. */
  const writeAll = async (caller: Caller, questions: string[], form?: string) =>
    writeGiven(caller, await givenFor(questions), form);
  const noticesOf = async (questions: string[]) =>
    (
      await admin.$client`
        select count(*)::int as n from agent_messages
         where kind = 'notice' and reply_to in ${admin.$client(questions)}`
    )[0]?.n;
  const untold = async (caller: Caller, ended: Session, whole = true) =>
    (
      await as(caller, (tx) =>
        tx.execute<{ id: string }>(
          sql`select agent_ended_asked(${ended.id}::uuid, ${whole ? sql`true` : sql`false`}) as id`,
        ),
      )
    )
      .map(({ id }) => id)
      .sort();

  it('writes every notice of one end in one call: each checked, none twice, and one refusal refuses all', async () => {
    const top = await session(a1, { personId: alice.principalId });
    const sub = await session(a1, { personId: alice.principalId, rootId: top.id });
    const asker = await session(a2, { personId: alice.principalId });
    const [first, second, third] = [
      await question(asker, top),
      await question(asker, top),
      await question(asker, sub),
    ];
    expect(await writeAll(a1, [first, second])).toBe(FORBIDDEN); // it runs
    await ends(top);
    expect(await writeAll(a1, [first])).toBe(1);
    // One was told already: only the others are written, the same question once, and nothing is refused.
    expect(await writeAll(a1, [first, second, second, third])).toBe(2);
    expect(await writeAll(a1, [first, second, third])).toBe(0);
    expect(await noticesOf([first, second, third])).toBe(3);

    // One that is not an open question to an agent of the caller that ended refuses the others too.
    const [mine, his, answered] = [
      await question(asker, top),
      await question(asker, sb1),
      await question(asker, top),
    ];
    await change(admin, answered, 'answered_at = now()');
    for (const wrong of [his, answered, randomUUID()]) {
      expect(await writeAll(a1, [mine, wrong])).toBe(FORBIDDEN);
    }
    for (const caller of [a2, b1, alice, carol])
      expect(await writeAll(caller, [mine])).toBe(FORBIDDEN);
    expect(await noticesOf([mine, his, answered])).toBe(0);
    expect(await writeAll(a1, [mine])).toBe(1);
    expect(await writeAll(a1, [])).toBe(0);
  });

  // DEV-37456, in the form for several: who is told is said in the function, whoever calls it.
  it('writes none for an asker that does not see the agent, and the others theirs', async () => {
    const top = await session(b1, { personId: bob.principalId });
    const sub = await session(b1, { personId: bob.principalId, rootId: top.id });
    const [outside, own] = [
      await session(a1, { personId: alice.principalId }), // somebody else's agent
      await session(b1, { personId: bob.principalId }), // one of its person's own
    ];
    const [far, near] = [await question(outside, sub), await question(own, sub)];
    await admin.execute(
      sql.raw(`update agent_sessions set state = 'ended', private = true where id = '${sub.id}'`),
    );
    // Nothing is refused: an end tells who it may, and the rest of the call stands.
    expect(await writeAll(b1, [far, near])).toBe(1);
    expect(await writeAll(b1, [far])).toBe(0);
    expect([await noticesOf([far]), await noticesOf([near])]).toEqual([0, 1]);
    // The one-notice form refuses it, as it does on main.
    expect(await write(b1, far)).toBe(FORBIDDEN);
  });

  // DEV-37813: the form for several has a name of its own. Under the name of the one-notice form it was
  // there for one more release, for the API of DEV-36092. DEV-38062: that release has run, and the form
  // is gone from that name. The call of that API finds no function, and what it was answered is what
  // the form's own name answers.
  it('has the form for several under its own name alone: the call of the API of DEV-36092 finds none', async () => {
    const top = await session(a1, { personId: alice.principalId });
    const asker = await session(a2, { personId: alice.principalId });
    const [first, second, third] = [
      await question(asker, top),
      await question(asker, top),
      await question(asker, top),
    ];
    await ends(top);
    expect(await writeAll(a1, [first], 'write_agent_ended')).toBe('42883');
    expect(await noticesOf([first, second, third])).toBe(0);
    const forms = await admin.$client`
      select p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as form
        from pg_proc p where starts_with(p.proname, 'write_agent_ended') order by 1`;
    expect(forms.map(({ form }) => form)).toEqual([
      'write_agent_ended(p_id uuid, p_question uuid, p_text bytea, p_talk uuid, p_job uuid, p_audience uuid)',
      'write_agent_ended_notices(p_ids uuid[], p_questions uuid[], p_texts bytea[], p_talks uuid[], p_jobs uuid[], p_audiences uuid[])',
    ]);
    expect(await writeAll(a1, [first])).toBe(1);
    expect(await writeAll(a1, [first, second])).toBe(1);
    expect(await writeAll(a1, [first, second, third])).toBe(1);
    expect(await writeAll(a1, [third, randomUUID()])).toBe(FORBIDDEN);
    for (const caller of [a2, b1, alice, carol]) {
      expect(await writeAll(caller, [third])).toBe(FORBIDDEN);
    }
    expect(await noticesOf([first, second, third])).toBe(3);
  });

  // DEV-37813: the API of before DEV-36092 names no types (ended.ts there: `select write_agent_ended(${id},
  // ${question.id}, ${sealed}, ${placed.talkId}, ${placed.jobId}, ${placed.audienceId})`). While two forms
  // had that name Postgres could not choose, and that API answered 500 to an end with somebody to tell.
  // The form for several kept the name for one release (DEV-37813), and DEV-38062 drops it from there in
  // 430-agent-ended.sql. So the old call is answered as the file leaves a database, and also where the
  // release before left its form: a new database never had one, and only a server that did shows the drop.
  it('takes the call without types of the API of before DEV-36092, also where the release before left its form', async () => {
    const drop =
      'drop function if exists write_agent_ended(uuid[], uuid[], bytea[], uuid[], uuid[], uuid[]);';
    const file = readFileSync(new URL('../sql/430-agent-ended.sql', import.meta.url), 'utf8');
    /** The form for several under this name, as DEV-37813 stated it and gave it to the API's role. */
    const before = `
      create or replace function write_agent_ended(p_ids uuid[], p_questions uuid[], p_texts bytea[],
                                                   p_talks uuid[], p_jobs uuid[], p_audiences uuid[])
        returns setof uuid
        language sql set search_path = public, pg_temp as $$
        select write_agent_ended_notices(p_ids, p_questions, p_texts, p_talks, p_jobs, p_audiences)
      $$;
      revoke execute on function write_agent_ended(uuid[], uuid[], bytea[], uuid[], uuid[], uuid[]) from public;
      grant execute on function write_agent_ended(uuid[], uuid[], bytea[], uuid[], uuid[], uuid[]) to onebrain_app;`;
    /** As the migrate step runs a file: as the role that owns the functions. */
    const migrated = (text: string) =>
      admin.transaction(async (tx) => {
        await tx.execute(sql`set local role onebrain_owner`);
        await tx.execute(sql.raw(text));
      });
    const top = await session(a1, { personId: alice.principalId });
    const sub = await session(a1, { personId: alice.principalId, rootId: top.id });
    const asker = await session(a2, { personId: alice.principalId });
    const [asked, later, last] = [
      await question(asker, sub),
      await question(asker, sub),
      await question(asker, sub),
    ];
    await ends(sub);
    const sealed = Buffer.from([0, 1, 2, 255, 92, 39]);
    /** The statement of that API, value for value, over the API's own connection with a1 as its caller. */
    const oldCall = (id: string, about: string, placed: Place) =>
      outcome(
        as(a1, (tx) =>
          tx.execute(sql`
            select write_agent_ended(${id}, ${about}, ${sealed}, ${placed.talk},
                                     ${placed.job}, ${placed.audience})`),
        ),
      );
    const placed = await placeOf(asked);
    const id = randomUUID();
    // As the file leaves a database: on main this was not unique (42725).
    expect(await oldCall(id, asked, placed)).toBe('ok');
    expect(await oldCall(randomUUID(), asked, placed)).toBe(FORBIDDEN); // told
    const written = await admin.$client`
      select id, kind, to_id, about_id, talk_id, job_id, audience_id, text_enc
        from agent_messages where reply_to = ${asked}`;
    expect(written.map((row) => ({ ...row }))).toEqual([
      {
        id,
        kind: 'notice',
        to_id: asker.id,
        about_id: sub.id,
        talk_id: placed.talk,
        job_id: null,
        audience_id: alice.workspaceId,
        text_enc: sealed,
      },
    ]);
    // A server of the release before has its form: not unique there, until this file has run on it.
    await migrated(before);
    try {
      expect(await oldCall(randomUUID(), later, await placeOf(later))).toBe('42725');
      expect(await noticesOf([later])).toBe(0);
    } finally {
      await migrated(file);
    }
    expect(await oldCall(randomUUID(), later, await placeOf(later))).toBe('ok');
    expect(await oldCall(randomUUID(), last, await placeOf(last))).toBe('ok');
    expect(await noticesOf([later, last])).toBe(2);
    // And the file runs that statement, in a line of its own.
    expect(file.split('\n')).toContain(drop);
  });

  // DEV-37813: both forms wrote the talk, the job and the audience they were handed. As Bob's agent alone:
  // the notice of its own sub-agent's end went into a talk of Alice's own agents, for her alone, and she
  // and her agent read it as a notice from One Brain. Now each is what place_agent_message gives.
  it('goes into the talk its question places it in, and into no other talk, job or audience', async () => {
    const top = await session(b1, { personId: bob.principalId });
    const sub = await session(b1, { personId: bob.principalId, rootId: top.id });
    const asker = await session(b1, { personId: bob.principalId });
    const [asked, other] = [await question(asker, sub), await question(asker, sub)];
    await ends(sub);
    /** A talk between two jobs, written as the owner. */
    const talkOf = async (of: Caller, audience: string, jobs: [string, string]) => {
      const [low, high] = jobs.toSorted();
      const [row] = await admin.$client`
        insert into agent_talks (workspace_id, audience_id, crosses, job_ids, person_ids, pair_low, pair_high)
        values (${of.workspaceId}, ${audience}, true, ${jobs}, ${[of.principalId]},
                ${low as string}, ${high as string}) returning id`;
      return row?.id as string;
    };
    // A talk of Alice's own agents for her alone, one for everybody, and one of another workspace.
    const hers = await talkOf(alice, alice.principalId, [sa1.id, sa2.id]);
    const theirs = await talkOf(alice, alice.workspaceId, [sa1.id, sa2.id]);
    const [outside, beside] = [
      await session(carol, { personId: carol.principalId }),
      await session(carol, { personId: carol.principalId }),
    ];
    const far = await talkOf(carol, carol.workspaceId, [outside.id, beside.id]);
    const right = await placeOf(asked);
    expect(right).toEqual({ talk: expect.any(String), job: null, audience: alice.workspaceId });
    const wrong: Record<string, Place> = {
      'a talk for Alice alone, and her as the audience': {
        ...right,
        talk: hers,
        audience: alice.principalId,
      },
      'a talk for Alice alone': { ...right, talk: hers },
      'a talk of two other jobs': { ...right, talk: theirs },
      'a talk of another workspace': { ...right, talk: far },
      'that talk and that workspace': { ...right, talk: far, audience: carol.workspaceId },
      'no talk': { ...right, talk: null },
      'a talk that is not there': { ...right, talk: randomUUID() },
      'a job': { ...right, job: sa1.id },
      'its own job': { ...right, job: top.id },
      'another audience': { ...right, audience: alice.principalId },
      'its own person as the audience': { ...right, audience: bob.principalId },
      'another workspace as the audience': { ...right, audience: carol.workspaceId },
      'no audience': { ...right, audience: null },
    };
    const refused: Record<string, unknown[]> = {};
    for (const [what, place] of Object.entries(wrong)) {
      // The one-notice form, and the form for several with a well-formed notice before it.
      const both = await givenFor([other, asked]);
      const given = {
        ...both,
        talks: [both.talks?.[0] as string, place.talk],
        jobs: [null, place.job],
        audiences: [both.audiences?.[0] as string, place.audience],
      };
      refused[what] = [await writeTo(b1, asked, place), await writeGiven(b1, given)];
    }
    expect(refused).toEqual(
      Object.fromEntries(Object.keys(wrong).map((what) => [what, [FORBIDDEN, FORBIDDEN]])),
    );
    expect(await noticesOf([asked, other])).toBe(0);
    expect(await writeTo(b1, asked, right)).toBe('ok');
    const [row] = await admin.$client`
      select talk_id, job_id, audience_id from agent_messages where reply_to = ${asked}`;
    expect({ ...row }).toEqual({ talk_id: right.talk, job_id: null, audience_id: right.audience });
    // A question that has a talk of that audience: its notice goes there, and into no other of the pair.
    const twin = await talkOf(alice, alice.workspaceId, [top.id, asker.id]);
    await admin.$client`update agent_messages set talk_id = ${twin} where id = ${other}`;
    expect(await placeOf(other)).toEqual({ ...right, talk: twin });
    expect(await writeTo(b1, other, right)).toBe(FORBIDDEN);
    expect(await writeTo(b1, other, { ...right, talk: twin })).toBe('ok');

    // A sub-agent that turned private since it was asked: its notice is for its person alone, in a talk
    // of that audience, and in none that is everybody's.
    const shut = await session(b1, { personId: bob.principalId, rootId: top.id });
    const late = await question(asker, shut);
    await admin.$client`update agent_sessions set state = 'ended', private = true where id = ${shut.id}`;
    const now = await placeOf(late);
    expect(now).toEqual({ talk: expect.any(String), job: null, audience: bob.principalId });
    const [everybodys] = await admin.$client`
      select audience_id from agent_talks where id = ${twin}`;
    expect(everybodys?.audience_id).toBe(alice.workspaceId);
    expect([
      await writeTo(b1, late, { ...now, talk: twin }),
      await writeTo(b1, late, { ...now, talk: twin, audience: alice.workspaceId }),
      await writeTo(b1, late, { ...now, audience: alice.workspaceId }),
    ]).toEqual([FORBIDDEN, FORBIDDEN, FORBIDDEN]);
    expect(await writeTo(b1, late, now)).toBe('ok');
  });

  // DEV-37813: counted against the ids alone, a call with fewer ids than questions wrote the first and
  // passed over the rest, or answered 23502, and a notice without a text was written.
  it('refuses as a whole arrays of unequal length, a notice without an id and one without a text', async () => {
    const top = await session(a1, { personId: alice.principalId });
    const asker = await session(a2, { personId: alice.principalId });
    const [first, second] = [await question(asker, top), await question(asker, top)];
    const his = await question(asker, sb1);
    await ends(top);
    const well = await givenFor([first, second]);
    const one = await givenFor([first]);
    const cut = (given: Given, part: keyof Given): Given => ({
      ...given,
      [part]: (given[part] as string[]).slice(0, -1),
    });
    const calls: Record<string, Given> = {
      'fewer ids than questions': cut(well, 'ids'),
      'fewer ids, and the second question of another key': {
        ...cut(well, 'ids'),
        questions: [first, his],
      },
      'fewer questions': cut(well, 'questions'),
      'fewer texts': cut(well, 'texts'),
      'fewer talks': cut(well, 'talks'),
      'fewer jobs': cut(well, 'jobs'),
      'no jobs': { ...well, jobs: [] },
      'fewer audiences': cut(well, 'audiences'),
      'more talks than notices': {
        ...one,
        talks: [...(one.talks as string[]), well.talks?.[1] as string],
      },
      'more jobs than notices': { ...one, jobs: [null, null] },
      'no ids at all': { ...one, ids: null },
      'no texts at all': { ...one, texts: null },
      'no jobs at all': { ...one, jobs: null },
      'no audiences at all': { ...one, audiences: null },
      'nothing at all': {
        ids: null,
        questions: null,
        texts: null,
        talks: null,
        jobs: null,
        audiences: null,
      },
      'a notice without an id': { ...one, ids: [null] },
      'a notice without a text': { ...one, texts: [null] },
      'the second without an id': { ...well, ids: [well.ids?.[0] as string, null] },
      'the second without a text': { ...well, texts: [well.texts?.[0] as string, null] },
    };
    const refused: Record<string, unknown> = {};
    for (const [what, given] of Object.entries(calls)) {
      refused[what] = await writeGiven(a1, given);
    }
    expect(refused).toEqual(
      Object.fromEntries(Object.keys(calls).map((what) => [what, FORBIDDEN])),
    );
    // The one-notice form: no id was 23502, and no text wrote a notice with none.
    const place = await placeOf(first);
    const single = (id: string | null, text: ReturnType<typeof sql>) =>
      outcome(
        as(a1, (tx) =>
          tx.execute(sql`
            select write_agent_ended(${id}::uuid, ${first}::uuid, ${text}, ${place.talk}::uuid,
                                     ${place.job}::uuid, ${place.audience}::uuid)`),
        ),
      );
    expect([await single(null, sql`'\\x00'`), await single(randomUUID(), sql`null`)]).toEqual([
      FORBIDDEN,
      FORBIDDEN,
    ]);
    expect(await noticesOf([first, second, his])).toBe(0);
    // And what is well-formed is written as before; no notice at all is none.
    expect(
      await writeGiven(a1, {
        ids: [],
        questions: [],
        texts: [],
        talks: [],
        jobs: [],
        audiences: [],
      }),
    ).toBe(0);
    expect(await writeGiven(a1, one)).toBe(1);
    expect(await writeGiven(a1, well)).toBe(1);
    expect(await noticesOf([first, second])).toBe(2);
  });

  // DEV-38062: an id that is taken answered 23505, with the name of the index and the id, where every
  // other malformed call is refused with OB403: one id for two notices of a call, and the id of a message
  // that is there, of this workspace or another.
  it('refuses an id that is taken as every other malformed call, with nothing written', async () => {
    const top = await session(a1, { personId: alice.principalId });
    const asker = await session(a2, { personId: alice.principalId });
    const [first, second, third] = [
      await question(asker, top),
      await question(asker, top),
      await question(asker, top),
    ];
    await ends(top);
    const there = await session(carol, { personId: carol.principalId });
    const far = await insertMessage(admin, carol, there, there); // a message of another workspace
    const well = await givenFor([first, second]);
    const [one, other] = well.ids as [string, string];
    /** The one-notice form with this id for its notice, in the place of its question. */
    const single = async (id: string, about = third) => {
      const place = await placeOf(about);
      return as(a1, (tx) =>
        tx.execute(sql`
          select write_agent_ended(${id}::uuid, ${about}::uuid, '\\x00', ${place.talk}::uuid,
                                   ${place.job}::uuid, ${place.audience}::uuid)`),
      );
    };
    /** All that a refusal tells the caller. */
    const said = async (run: Promise<unknown>) => {
      try {
        await run;
        return 'ok';
      } catch (error) {
        const cause = (error as { cause?: object }).cause ?? error;
        const { code, message, detail, constraint_name, table_name } = cause as Record<
          string,
          string | undefined
        >;
        return { code, message, detail, constraint_name, table_name };
      }
    };
    // What a malformed call is told, here one whose second notice has no text: no index and no id.
    const refused = await said(
      callGiven(a1, { ...well, texts: [well.texts?.[0] as string, null] }),
    );
    expect(refused).toEqual({
      code: FORBIDDEN,
      message: expect.stringContaining('each notice is about an open question'),
      detail: undefined,
      constraint_name: undefined,
      table_name: undefined,
    });
    const calls: Record<string, () => Promise<unknown>> = {
      'one id for two notices of one call': () => callGiven(a1, { ...well, ids: [one, one] }),
      'the id of a message of this workspace, behind a notice that is right': () =>
        callGiven(a1, { ...well, ids: [one, first] }),
      'the id of a message of another workspace, before a notice that is right': () =>
        callGiven(a1, { ...well, ids: [far, other] }),
      'the one-notice form, the id of a message of this workspace': () => single(first),
      'the one-notice form, the id of a message of another workspace': () => single(far),
    };
    const answers: Record<string, unknown> = {};
    for (const [what, call] of Object.entries(calls)) answers[what] = await said(call());
    expect(answers).toEqual(Object.fromEntries(Object.keys(calls).map((what) => [what, refused])));
    expect(await noticesOf([first, second, third])).toBe(0);

    // One id twice for one question twice is one notice, as before: only a write that meets its id is refused.
    expect(await writeGiven(a1, { ...(await givenFor([third, third])), ids: [one, one] })).toBe(1);
    // That notice has the id now, and a call that brings it again writes nothing.
    expect(await said(callGiven(a1, well))).toEqual(refused);
    expect(await noticesOf([first, second])).toBe(0);
    expect(await writeGiven(a1, await givenFor([first, second]))).toBe(2);

    // The function takes the two indexes of a message's id for an id that is taken, by their names. The
    // one other unique index is of a question's name, which a notice has not. A new one: say there
    // whether a notice can meet it, and here that it is there.
    const unique = await admin.$client`
      select c.relname as name from pg_index i join pg_class c on c.oid = i.indexrelid
       where i.indrelid = 'agent_messages'::regclass and i.indisunique order by 1`;
    expect(unique.map(({ name }) => name)).toEqual([
      'agent_messages_pkey',
      'agent_messages_ref_unique',
      'agent_messages_workspace_id_unique',
    ]);
    // Postgres names the index it asks first: the primary key's, while that is the older of the two.
    // Built again it is the newer, and an id of this workspace is refused by (workspace_id, id).
    await admin.$client.unsafe('reindex index concurrently agent_messages_pkey');
    const [fourth, fifth] = [await question(asker, top), await question(asker, top)];
    expect(await said(callGiven(a1, { ...(await givenFor([fourth])), ids: [first] }))).toEqual(
      refused,
    );
    expect(await said(single(first, fifth))).toEqual(refused);
    expect(await noticesOf([fourth, fifth])).toBe(0);
    expect(await writeGiven(a1, await givenFor([fourth, fifth]))).toBe(2);
  });

  // DEV-37813: it named a question with a key the caller does not hold, which no read as that caller shows.
  // The check's case: a team agent, its ended session and its sub-agent each with a ready question that
  // has such a key. And for every kind of caller it names what the row policy shows, no more and no less.
  it('names no question that the caller does not read: one with a key it does not hold', async () => {
    const nobodys = randomUUID(); // a key that nobody holds
    const reads = async (caller: Caller, ids: string[]) =>
      (
        await as(caller, (tx) =>
          tx.execute<{ id: string }>(
            sql`select id from agent_messages where id = any (${`{${ids.join(',')}}`}::uuid[])`,
          ),
        )
      )
        .map(({ id }) => id)
        .sort();
    const cases = async () => {
      const found: Record<string, unknown> = {};
      for (const [who, caller, person, own, others] of [
        ['a team agent', team, bob, b1, a1],
        ["a person's own agent", b1, bob, b1, a1],
        ['an agent of nobody', lone, lone, lone, a1],
      ] as const) {
        const top = await session(caller, { personId: person.principalId });
        const sub = await session(caller, { personId: person.principalId, rootId: top.id });
        const askers = {
          'its own key': await session(caller, { personId: person.principalId }),
          "its person's own agent": await session(own, { personId: person.principalId }),
          "somebody else's agent": await session(others, { personId: alice.principalId }),
        };
        const asked: Record<string, string> = {};
        for (const [from, asker] of Object.entries(askers)) {
          for (const to of [top, sub]) {
            const where = to === top ? 'the session' : 'the sub-agent';
            asked[`${from} asked ${where}`] = await question(asker, to);
            const keyed = await question(asker, to);
            await change(admin, keyed, `access_keys = '{${nobodys}}'`);
            asked[`${from} asked ${where}, with a key`] = keyed;
          }
        }
        const ids = Object.values(asked);
        const [named, read] = [await untold(caller, top), await reads(caller, ids)];
        const names = (some: string[]) =>
          Object.entries(asked)
            .filter(([, id]) => some.includes(id))
            .map(([what]) => what);
        found[who] = { named: names(named), read: names(read) };
        // What the check found: the keyed question of somebody else's agent, to the session and to the sub-agent.
        expect(named, who).not.toContain(
          asked["somebody else's agent asked the session, with a key"],
        );
        expect(named, who).not.toContain(
          asked["somebody else's agent asked the sub-agent, with a key"],
        );
        expect(await untold(caller, sub, false), who).toEqual(
          (await reads(caller, ids)).filter((id) =>
            Object.entries(asked).some(
              ([what, one]) => one === id && what.includes('the sub-agent'),
            ),
          ),
        );
      }
      return found as Record<string, { named: string[]; read: string[] }>;
    };
    const [rule] = await admin.$client`
      insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by, activated_at)
      values (${alice.workspaceId}, '\\x00', 'active', '{}', ${alice.principalId}, now())
      returning id`;
    let ruled: Awaited<ReturnType<typeof cases>>;
    try {
      ruled = await cases();
    } finally {
      await admin.$client`delete from access_rules where id = ${rule?.id}`;
    }
    for (const found of [await cases(), ruled]) {
      for (const [who, { named, read }] of Object.entries(found)) {
        expect(named, who).toEqual(read);
        // What is its own stays named: the plain questions, and with a key what its own key sent.
        expect(named, who).toEqual(
          expect.arrayContaining(['its own key asked the session, with a key']),
        );
        expect(
          named.filter((what) => !what.includes('with a key')),
          who,
        ).toHaveLength(6);
      }
    }
  });

  it('names the questions nobody was told of, to the caller whose agent it is alone', async () => {
    const top = await session(a1, { personId: alice.principalId });
    const sub = await session(a1, { personId: alice.principalId, rootId: top.id });
    const asker = await session(a2, { personId: alice.principalId });
    const [ofTop, ofSub, done, checking] = [
      await question(asker, top),
      await question(asker, sub),
      await question(asker, top),
      await insertMessage(admin, a1, asker, top, {
        kind: 'question',
        ref: randomUUID(),
        state: 'checking',
      }),
    ];
    await insertMessage(admin, a1, asker, top); // a note
    await change(admin, done, 'answered_at = now()');
    expect(checking).not.toBe(done);
    // Of the session and all that runs in it, or of the one agent.
    expect(await untold(a1, top)).toEqual([ofTop, ofSub].sort());
    expect([await untold(a1, top, false), await untold(a1, sub, false)]).toEqual([
      [ofTop],
      [ofSub],
    ]);
    expect(await untold(a1, sub)).toEqual([]); // nothing runs in a sub-agent
    for (const caller of [a2, b1, team, alice, carol])
      expect(await untold(caller, top)).toEqual([]);
    await ends(top);
    expect(await writeAll(a1, [ofTop])).toBe(1);
    expect(await untold(a1, top)).toEqual([ofSub]);
  });

  it('knows who was told where the caller does not read its notice: a team agent under a rule', async () => {
    const [rule] = await admin.$client`
      insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by, activated_at)
      values (${alice.workspaceId}, '\\x00', 'active', '{}', ${alice.principalId}, now())
      returning id`;
    try {
      const top = await session(team, { personId: bob.principalId });
      const asked = await question(await session(a1, { personId: alice.principalId }), top);
      await ends(top);
      expect(await untold(team, top)).toEqual([asked]);
      expect(await writeAll(team, [asked])).toBe(1);
      // The notice it caused is not its own to read while the rule is on, and it knows all the same.
      expect(await seen(team, 'agent_messages', `reply_to = '${asked}'`)).toBe(0);
      expect(await seen(a1, 'agent_messages', `reply_to = '${asked}'`)).toBe(1);
      expect(await untold(team, top)).toEqual([]);
      expect(await writeAll(team, [asked])).toBe(0);
      expect(await noticesOf([asked])).toBe(1);
    } finally {
      await admin.$client`delete from access_rules where id = ${rule?.id}`;
    }
  });

  // DEV-36092: every end of a session asks this, so a session nobody asked must cost next to nothing.
  // It goes by the index of the questions' names, or by the open questions of the workspace where those
  // are few, as Postgres takes it: never by what the session received.
  it('reads none of the notes a session received, to say that nobody asked it', async () => {
    const top = await session(a1, { personId: alice.principalId });
    const asker = await session(a2, { personId: alice.principalId });
    class Undone extends Error {}
    const found = { quiet: -1, asked: -1, open: -1, ids: [] as string[][] };
    await admin
      .transaction(async (tx) => {
        await tx.execute(sql`
          insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                      to_person_id, text_enc)
          select gen_random_uuid(), ${alice.workspaceId}::uuid, 'note', 'delivered', ${asker.id}::uuid,
                 ${asker.personId}::uuid, ${top.id}::uuid, ${top.personId}::uuid, '\\x00'
            from generate_series(1, 20000)`);
        await tx.execute(sql`analyze agent_messages`);
        await tx.execute(sql`
          select set_config('app.workspace_id', ${alice.workspaceId}, true),
                 set_config('app.principal_id', ${a1.principalId}, true)`);
        // The rows of agent_messages that this transaction read so far, by any way.
        const rows = async () => {
          const [read] = await tx.execute<{ n: number }>(sql`
            select (coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0))::int as n
              from pg_stat_xact_user_tables where relname = 'agent_messages'`);
          return read?.n ?? 0;
        };
        const ask = async () => {
          const before = await rows();
          const ids = await tx.execute<{ id: string }>(
            sql`select agent_ended_asked(${top.id}::uuid, true) as id`,
          );
          found.ids.push(ids.map(({ id }) => id));
          return (await rows()) - before;
        };
        const [open] = await tx.execute<{ n: number }>(sql`
          select count(*)::int as n from agent_messages
           where workspace_id = ${alice.workspaceId} and kind = 'question' and answered_at is null`);
        found.open = open?.n ?? -1;
        found.quiet = await ask();
        const asked = await insertMessage(tx, a1, asker, top, {
          kind: 'question',
          ref: randomUUID(),
        });
        found.asked = await ask();
        expect(found.ids).toEqual([[], [asked]]);
        throw new Undone();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Undone)) throw error;
      });
    // No more rows than the workspace has open questions, the few that the tests above left, and so
    // not one of the 20,000. With a question to it that one too: the count does count.
    expect(found.open).toBeLessThan(200);
    expect(found.quiet).toBeLessThanOrEqual(found.open);
    expect(found.asked).toBeGreaterThan(0);
    expect(found.asked).toBeLessThanOrEqual(found.open + 2);
  }, 120_000);
});

describe('NOTIFY', () => {
  it('says once that a message is ready, with the workspace and the session it runs in, and nothing else', async () => {
    const line = postgres(database.appUrl, { max: 1, onnotice: () => {} });
    const heard: string[] = [];
    // A payload of ours, last: what was said before it has arrived when it does.
    const settled = async () => {
      const mark = `mark ${randomUUID()}`;
      await admin.$client`select pg_notify('agent_messages', ${mark})`;
      await expect.poll(() => heard.at(-1), { timeout: 10_000 }).toBe(mark);
      return heard.splice(0).slice(0, -1);
    };
    try {
      await line.listen('agent_messages', (payload) => heard.push(payload));
      const root = `${alice.workspaceId}:${sb1.id}`;
      await message(a1, sa1, sub);
      expect(await settled()).toEqual([root]);

      const id = await message(a1, sa1, sub, { state: 'checking' });
      expect(await settled()).toEqual([]);
      const ready = () => inWorker(alice.workspaceId, (tx) => change(tx, id, `state = 'ready'`));
      await ready();
      expect(await settled()).toEqual([root]);
      await ready(); // it was ready
      await as(b1, (tx) => change(tx, id, `state = 'delivered', delivered_at = now()`));
      expect(await settled()).toEqual([]);

      const refused = await message(a1, sa1, sub, { state: 'checking' });
      await inWorker(alice.workspaceId, (tx) => change(tx, refused, `state = 'refused'`));
      expect(await settled()).toEqual([]);

      // To a private session of another person nothing is said, as nobody writes there.
      const hidden = await session(b1, { personId: bob.principalId, private: true });
      expect(await outcome(message(a1, sa1, hidden))).toBe(DENIED);
      expect(await settled()).toEqual([]);
      // The worker still tells it, though its caller does not see the row.
      await inWorker(alice.workspaceId, (tx) => insertMessage(tx, a1, sa1, hidden));
      expect(await settled()).toEqual([`${alice.workspaceId}:${hidden.id}`]);
    } finally {
      await line.end({ timeout: 5 });
    }
  });
});

describe('all four tables', () => {
  it('give each role only the commands and the columns it needs', async () => {
    const rows = await admin.$client`
      select r.rolname || ' ' || t.name as who,
             (select coalesce(string_agg(x.p, ',' order by x.at), 'none')
                from unnest(array['select', 'insert', 'update', 'delete', 'truncate'])
                     with ordinality x(p, at)
               where has_table_privilege(r.oid, t.name, x.p)) as may
        from pg_roles r cross join unnest(${[...TABLES]}::text[]) t(name)
       where r.rolname in ('onebrain_app', 'onebrain_loop', 'onebrain_worker')`;
    expect(Object.fromEntries(rows.map((row) => [row.who, row.may]))).toEqual({
      'onebrain_app agent_sessions': 'select,insert',
      'onebrain_app agent_messages': 'select,insert',
      'onebrain_app agent_files': 'select,insert',
      'onebrain_app agent_overlaps': 'select,insert',
      'onebrain_worker agent_sessions': 'select,delete',
      'onebrain_worker agent_messages': 'select,insert,delete',
      'onebrain_worker agent_files': 'select,delete',
      'onebrain_worker agent_overlaps': 'select,delete',
      'onebrain_loop agent_sessions': 'none',
      'onebrain_loop agent_messages': 'none',
      'onebrain_loop agent_files': 'none',
      'onebrain_loop agent_overlaps': 'none',
    });
    const columns = await admin.$client`
      select r.rolname || ' ' || c.relname as who, string_agg(a.attname, ',' order by a.attname) as may
        from pg_roles r cross join pg_class c join pg_attribute a on a.attrelid = c.oid
       where r.rolname in ('onebrain_app', 'onebrain_loop', 'onebrain_worker')
         and c.oid = any (${[...TABLES]}::regclass[]) and a.attnum > 0 and not a.attisdropped
         and has_column_privilege(r.oid, c.oid, a.attnum, 'update')
       group by 1`;
    expect(Object.fromEntries(columns.map((row) => [row.who, row.may]))).toEqual({
      'onebrain_app agent_sessions':
        'branch,ended_at,last_sub,limited,parent_id,private,repo,seen_at,state,task_enc',
      'onebrain_app agent_messages': 'answered_at,delivered_at,state',
      'onebrain_app agent_files': 'at,branch',
      'onebrain_worker agent_messages':
        'access_checked_at,access_keys,access_unsure_at,answered_at,audience_id,job_id,ready_at,refused_why,state,talk_id,text_enc',
    });
  });

  it('say nothing to the loop', async () => {
    await as(alice, (tx) => tx.execute(sql`select ensure_loop_agent()`));
    await admin.$client`
      insert into workspace_keys (workspace_id, wrapped_key, key_ref)
      values (${alice.workspaceId}, '\\x00', 'test')`;
    for (const table of TABLES) {
      const read = withLoop(loop, alice.workspaceId, (tx) =>
        tx.execute(sql.raw(`select 1 from ${table}`)),
      );
      expect(await outcome(read), table).toBe(DENIED);
    }
  });

  it('keep no row of a deleted workspace, through the cascade alone', async () => {
    const c = await seed(admin, 'c');
    await fill(c);
    for (const table of TABLES) expect(await count(table, c.workspaceId), table).toBeGreaterThan(0);
    await as(c, (tx) => tx.execute(sql`select delete_workspace(${c.workspaceId}::uuid)`));
    for (const table of TABLES) {
      expect(await count(table, c.workspaceId), table).toBe(0);
      expect(await count(table, alice.workspaceId), table).toBeGreaterThan(0);
    }
  });
});
