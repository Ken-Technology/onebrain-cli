// DEV-33780: a person's own words in a talk, at the database level (sql/429-agent-person-answer.sql):
// who writes them and into which talk, whatever the query, and that they settle the questions they
// name there and no other.
// What the message board sends is in apps/api/test/agent-board-answer.test.ts.
// DEV-34938: and a question that nobody is left to read the answer to, which its own person settles
// without a message (settle_agent_questions).
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Caller, type Db, type Tx, withPrincipal, withWorkspaceWorker } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const DENIED = '42501'; // a policy
const FORBIDDEN = 'OB403'; // the trigger
const CHECK = '23514';
type Session = { id: string; personId: string };
type Talk = { talk_id: string; audience_id: string };

let database: TestDatabase;
let admin: Db;
let app: Db;
let alice: Caller; // the admin of workspace a, a person
let bob: Caller; // an editor of a
let carol: Caller; // the admin of another workspace
let a1: Caller; // Alice's agent
let b1: Caller; // Bob's
let c1: Caller; // Carol's
let sa: Session; // a session of each
let sb: Session;
let sc: Session;
let hidden: Session; // Bob's private one

const outcome = async (run: Promise<unknown>) => {
  try {
    await run;
    return 'ok';
  } catch (error) {
    return (error as { cause?: { code?: string } }).cause?.code ?? String(error);
  }
};
const as = <T>(caller: Caller, run: (tx: Tx) => Promise<T>) => withPrincipal(app, caller, run);

const agent = async (owner: Caller, name: string): Promise<Caller> => {
  const [row] = await admin.$client`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', ${name}, ${owner.workspaceId}, 'user', ${owner.principalId}) returning id`;
  return {
    ...owner,
    kind: 'agent',
    principalId: row?.id,
    displayName: name,
    ownerPrincipalId: owner.principalId,
    actsAs: owner.principalId,
  };
};
const session = async (of: Caller, isPrivate = false): Promise<Session> => {
  const id = randomUUID();
  await admin.$client`
    insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id,
                                harness, client_session, private)
    values (${id}, ${of.workspaceId}, ${`s${id.slice(0, 8)}`}, ${of.principalId}, ${of.actsAs},
            ${id}, ${id}, 'claude-code', ${id}, ${isPrivate})`;
  return { id, personId: of.actsAs };
};

/** A message of an agent as a send makes it: placed, inserted, counted. */
const send = (by: Caller, from: Session, to: Session, kind: 'note' | 'question') =>
  as(by, async (tx) => {
    const id = randomUUID();
    const [placed] = await tx.execute<Talk>(sql`
      select talk_id, audience_id
        from place_agent_message(${from.id}::uuid, ${to.id}::uuid, ${kind}, null, null)`);
    const { talk_id, audience_id } = placed as Talk;
    await tx.execute(sql`
      insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, ref, text_enc, talk_id, audience_id)
      values (${id}::uuid, ${by.workspaceId}::uuid, ${kind}, 'ready', ${from.id}::uuid,
              ${from.personId}::uuid, ${to.id}::uuid, ${to.personId}::uuid,
              ${kind === 'question' ? id : null}, '\\x00', ${talk_id}::uuid, ${audience_id}::uuid)`);
    await tx.execute(sql`select count_agent_message(${id}::uuid, 'the words', '{}'::text[])`);
    return { id, talk_id, audience_id };
  });
/** What an insert of a person's words comes to. The columns are those the board writes. */
const write = (by: Caller, columns: Record<string, string | null>) => {
  const row: Record<string, string | null> = {
    id: randomUUID(),
    workspace_id: alice.workspaceId,
    kind: 'note',
    state: 'ready',
    from_person_id: alice.principalId,
    to_id: sb.id,
    to_person_id: sb.personId,
    text_enc: '\\x00',
    by_person: 'true',
    ...columns,
  };
  const names = sql.raw(Object.keys(row).join(', '));
  const values = sql.join(
    Object.values(row).map((value) =>
      value === null ? sql`null` : sql.raw(`'${value.replaceAll("'", "''")}'`),
    ),
    sql`, `,
  );
  return outcome(
    as(by, (tx) => tx.execute(sql`insert into agent_messages (${names}) values (${values})`)),
  );
};
const isAnswered = async ({ id }: { id: string }): Promise<boolean> => {
  const [row] = await admin.$client`
    select answered_at is not null as done from agent_messages where id = ${id}`;
  return row?.done;
};

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  alice = await seed(admin, 'a');
  carol = await seed(admin, 'b');
  const [user] = await admin.$client`
    insert into principals (kind, display_name, email)
    values ('user', 'bob', 'bob@test') returning id`;
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${alice.workspaceId}, ${user?.id}, 'editor')`;
  bob = { ...alice, principalId: user?.id, actsAs: user?.id, role: 'editor', displayName: 'bob' };
  a1 = await agent(alice, 'a1');
  b1 = await agent(bob, 'b1');
  c1 = await agent(carol, 'c1');
  sa = await session(a1);
  sb = await session(b1);
  sc = await session(c1);
  hidden = await session(b1, true);
}, 120_000);
afterAll(async () => {
  await database?.drop();
});

describe("a person's own words", () => {
  it('settle the questions they name in their talk, also one between other people, and no other', async () => {
    const asked = await send(a1, sa, sb, 'question');
    const back = await send(b1, sb, sa, 'question');
    expect(back.talk_id).toBe(asked.talk_id);
    const elsewhere = await send(a1, sa, await session(b1), 'question');
    expect(elsewhere.talk_id).not.toBe(asked.talk_id);
    const own = await send(b1, sb, await session(b1), 'question');

    const { talk_id, audience_id } = asked;
    const all = [asked, back, elsewhere, own];
    const answered = () => Promise.all(all.map(isAnswered));
    const naming = (...questions: { id: string }[]) => `{${questions.map(({ id }) => id).join()}}`;
    expect(await write(alice, { talk_id, audience_id })).toBe('ok');
    expect(await answered()).toEqual([false, false, false, false]);
    expect(await write(alice, { talk_id, audience_id, answers: naming(asked) })).toBe('ok');
    expect(await answered()).toEqual([true, false, false, false]);
    // Those of another talk are not settled from here, whatever the row names.
    expect(await write(alice, { talk_id, audience_id, answers: naming(...all) })).toBe('ok');
    expect(await answered()).toEqual([true, true, false, false]);
    // Alice is in none of the messages of this one, and may read it as every member may.
    const theirs = { talk_id: own.talk_id, audience_id, answers: naming(own) };
    expect(await write(alice, theirs)).toBe('ok');
    expect(await isAnswered(own)).toBe(true);
  });

  it("leave a question open whose session its person made private since: no answer of somebody else's gets there", async () => {
    for (const [column, isOpen] of [
      ['private', true],
      ['limited', true],
      ['ended_at', false],
    ] as const) {
      const asker = await session(b1);
      const { id, talk_id } = await send(b1, asker, sa, 'question');
      await admin.$client`
        update agent_sessions set ${admin.$client(column)} = ${column === 'ended_at' ? 'now' : 'true'}
         where id = ${asker.id}`;
      // The talk turned with its session: a person writes with the audience it has by then.
      const [talk] = await admin.$client`select audience_id from agent_talks where id = ${talk_id}`;
      const audience_id = talk?.audience_id as string;
      const words = { talk_id, audience_id, answers: `{${id}}` };
      expect(await write(alice, { ...words, to_id: sa.id, to_person_id: sa.personId })).toBe('ok');
      expect(await isAnswered({ id }), column).toBe(!isOpen);
      expect(await write(bob, { ...words, from_person_id: bob.principalId })).toBe('ok');
      expect(await isAnswered({ id }), `${column}, by its own person`).toBe(true);
    }
  });

  it('are not written by an agent of the workspace that no person was picked for', async () => {
    const [row] = await admin.$client`
      insert into principals (kind, display_name, workspace_id, owner_kind)
      values ('agent', 'team', ${alice.workspaceId}, 'workspace') returning id`;
    const team: Caller = {
      ...alice,
      kind: 'agent',
      principalId: row?.id,
      actsAs: row?.id,
      displayName: 'team',
    };
    // For the database it is its own person, so the policy that asks for one lets it through.
    const asked = await send(a1, sa, sb, 'question');
    const { talk_id, audience_id } = asked;
    const words = { talk_id, audience_id, answers: `{${asked.id}}`, from_person_id: row?.id };
    expect(await write(team, words)).toBe(FORBIDDEN);
    expect(await isAnswered(asked)).toBe(false);
  });

  it('come from the person alone, and go into a talk they may read, as what it is', async () => {
    const asked = await send(a1, sa, sb, 'question');
    const { talk_id, audience_id } = asked;
    const here = { talk_id, audience_id };
    const secret = await send(b1, hidden, sb, 'question');
    expect(secret.audience_id).toBe(bob.principalId);
    const carols = await send(c1, sc, await session(c1), 'question');

    expect(await write(a1, here), "with an agent's key").toBe(DENIED);
    expect(await write(alice, { ...here, from_person_id: bob.principalId }), 'as Bob').toBe(DENIED);
    const refused: [string, Record<string, string | null>][] = [
      ["a private talk of Bob's", { talk_id: secret.talk_id, audience_id: secret.audience_id }],
      ['the same, as if everybody read it', { talk_id: secret.talk_id, audience_id }],
      ['a talk of another workspace', { talk_id: carols.talk_id, audience_id: carols.audience_id }],
      ['a talk that is not there', { talk_id: randomUUID(), audience_id }],
      ['with fewer readers than the talk', { talk_id, audience_id: alice.principalId }],
      ['with no reader named', { talk_id }],
      ['no talk', { audience_id }],
      ['a question', { ...here, kind: 'question', ref: 'zzzz' }],
      ['an answer', { ...here, kind: 'answer', reply_to: asked.id }],
      ['a notice', { ...here, kind: 'notice' }],
    ];
    for (const [what, columns] of refused) {
      expect(await write(alice, columns), what).toBe(FORBIDDEN);
    }
    expect(await write(alice, { ...here, from_id: sa.id }), 'from an agent').toBe(CHECK);
    expect(await isAnswered(asked)).toBe(false);
    expect(await isAnswered(secret)).toBe(false);
  });

  it('wait for their check while an access rule is on, and settle a question when its agent gets them', async () => {
    const [team] = await admin.$client`
      insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
      values ('agent', 'support bot', ${alice.workspaceId}, 'workspace', ${alice.principalId})
      returning id`;
    const bots = await session({ ...a1, principalId: team?.id });
    const asked = await send(b1, sb, sa, 'question');
    const { talk_id, audience_id } = asked;
    const [active] = await admin.$client`
      insert into access_rules (workspace_id, sentence_enc, state, created_by, activated_at)
      values (${alice.workspaceId}, '\\x00', 'active', ${alice.principalId}, now()) returning id`;
    const worker = database.connect('worker');
    const settle = (id: string, state: string) =>
      withWorkspaceWorker(worker, alice.workspaceId, (tx) =>
        tx.execute(sql`
          update agent_messages set state = ${state}, ready_at = now(), audience_id = ${audience_id}::uuid
           where id = ${id}::uuid`),
      );
    const to = async (one: Session) => {
      const id = randomUUID();
      const receiver = { to_id: one.id, to_person_id: one.personId };
      const row = { id, talk_id, audience_id, answers: `{${asked.id}}`, ...receiver };
      expect(await write(alice, row)).toBe('ok');
      const [stored] = await admin.$client`
        select state, audience_id as audience, access_keys as keys from agent_messages where id = ${id}`;
      return { id, ...(stored as { state: string; audience: string | null; keys: string[] }) };
    };
    try {
      const waits = { state: 'checking', audience: null, keys: [alice.principalId] };
      // Bob's agent asked. Neither it nor a team agent of Alice's gets the words unchecked.
      const first = await to(sb);
      expect(first).toMatchObject(waits);
      expect(await to(bots)).toMatchObject(waits);
      // Her own agent has them at once, and Bob's question is open: his agent has no answer.
      expect(await to(sa)).toMatchObject({ state: 'ready', audience: audience_id });
      expect(await isAnswered(asked)).toBe(false);
      await settle(first.id, 'refused');
      const second = await to(sb);
      await to(sa);
      expect(await isAnswered(asked)).toBe(false);
      await settle(second.id, 'ready');
      expect(await isAnswered(asked)).toBe(true);
    } finally {
      await admin.$client`delete from access_rules where id = ${active?.id}`;
    }
  });

  it("an agent's message is held to none of this, and settles nothing", async () => {
    const asked = await send(a1, sa, sb, 'question');
    const { talk_id, audience_id } = asked;
    await send(b1, sb, sa, 'note');
    const plain = { by_person: 'false', from_id: sa.id };
    expect(await write(a1, { ...plain, talk_id, audience_id })).toBe('ok');
    expect(await write(a1, plain)).toBe('ok');
    expect(await isAnswered(asked)).toBe(false);
  });
});

describe('a question that nobody is left to read the answer to', () => {
  /** The id of the answer, as the page gives it: the questions it settles keep it. */
  const ANSWER = randomUUID();
  const settle = (by: Caller, talk: string, questions: string[]) =>
    as(by, async (tx) => {
      const [row] = await tx.execute<{ n: number }>(sql`
        select settle_agent_questions(${talk}::uuid, ${`{${questions.join(',')}}`}::uuid[],
                                      ${ANSWER}::uuid) as n`);
      return row?.n;
    });
  const answerOf = async ({ id }: { id: string }) => {
    const [row] = await admin.$client`select answer_id as id from agent_messages where id = ${id}`;
    return row?.id as string | null;
  };
  const stands = async (talk: string) => {
    const [row] = await admin.$client`
      select k.state, k.asked_at is not null as asked, k.messages, k.unsummarized,
             (select count(*)::int from agent_messages m where m.talk_id = k.id) as rows,
             (select count(*)::int from agent_talk_jobs l
               where l.talk_id = k.id and l.needs_person_id is not null) as needs
        from agent_talks k where k.id = ${talk}`;
    return { ...row };
  };

  it('is settled by its own person alone, once its agent has ended, with no message and no count', async () => {
    const [mine, theirs] = [await session(a1), await session(b1)];
    const asked = await send(a1, mine, theirs, 'question');
    const back = await send(b1, theirs, mine, 'question');
    expect(back.talk_id).toBe(asked.talk_id);
    const talk = asked.talk_id;
    // The board asks Alice, as the job of every minute writes it.
    await admin.$client`
      update agent_talks set state = 'needs', needs_person_id = ${alice.principalId}, needs_why = 'unanswered'
       where id = ${talk}`;
    const before = await stands(talk);
    expect(before).toMatchObject({ state: 'needs', asked: true, messages: 2, rows: 2 });
    expect(before.needs).toBeGreaterThan(0);

    // Not while her agent runs: it would get an answer.
    expect(await settle(alice, talk, [asked.id])).toBe(0);
    // Nor while it was only quiet for longer than the board waits for an agent (agent_ended_at): it
    // can come back, and still waits for its answer then. Nothing of the talk moves.
    await admin.$client`
      update agent_sessions set seen_at = now() - interval '12 minutes' where id = ${mine.id}`;
    const [quiet] = await admin.$client`
      select agent_ended_at(s, s) is not null as ended, s.state from agent_sessions s where s.id = ${mine.id}`;
    expect(quiet?.ended).toBe(true);
    expect(quiet?.state).not.toBe('ended');
    expect(await settle(alice, talk, [asked.id])).toBe(0);
    expect([await isAnswered(asked), await answerOf(asked), await stands(talk)]).toEqual([
      false,
      null,
      before,
    ]);
    await admin.$client`
      update agent_sessions set state = 'ended', ended_at = now() where id = ${mine.id}`;
    // Not by an agent, hers or somebody else's, and not by another person, here or elsewhere.
    for (const agentOf of [a1, b1]) {
      expect(await outcome(settle(agentOf, talk, [asked.id]))).toBe(FORBIDDEN);
    }
    expect([await settle(bob, talk, [asked.id]), await settle(carol, talk, [asked.id])]).toEqual([
      0, 0,
    ]);
    // Nor as a question of another talk.
    const other = await send(a1, sa, sb, 'note');
    expect(await settle(alice, other.talk_id, [asked.id])).toBe(0);
    expect([await isAnswered(asked), await stands(talk)]).toEqual([false, before]);

    // By her: her own question, and not the one of Bob's agent, whose agent runs and is not hers.
    expect(await settle(alice, talk, [asked.id, back.id])).toBe(1);
    expect([await isAnswered(asked), await isAnswered(back)]).toEqual([true, false]);
    // The settled one keeps the id of the answer, so the same answer once more finds what it did.
    expect([await answerOf(asked), await answerOf(back)]).toEqual([ANSWER, null]);
    // The talk asks her no more, and is written anew. It still has a question open. No message came.
    expect(await stands(talk)).toEqual({
      ...before,
      state: 'open',
      needs: 0,
      unsummarized: before.unsummarized + 1,
    });
    // Once.
    expect(await settle(alice, talk, [asked.id])).toBe(0);
    expect((await stands(talk)).unsummarized).toBe(before.unsummarized + 1);
  });

  // DEV-35522: the asker that said it ended reports again under the same session id. What was settled with no
  // message has no answer anywhere, and is open again (reopen_agent_questions).
  it('is open again once its asker is back: for the key of that session alone, and only what no message answered', async () => {
    const reopen = (by: Caller, of: Session) =>
      as(by, async (tx) => {
        const [row] = await tx.execute<{ n: number }>(
          sql`select reopen_agent_questions(${of.id}::uuid) as n`,
        );
        return row?.n;
      });
    const says = (of: Session, state: string) =>
      admin.$client`update agent_sessions set state = ${state} where id = ${of.id}`;
    const [mine, theirs] = [await session(a1), await session(b1)];
    // A sub-agent of her session, which asks in a talk of its own.
    const sub: Session = { id: randomUUID(), personId: mine.personId };
    await admin.$client`
      insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, parent_id, job_id,
                                  harness, client_session, client_agent)
      values (${sub.id}, ${a1.workspaceId}, ${`s${sub.id.slice(0, 8)}`}, ${a1.principalId}, ${a1.actsAs},
              ${mine.id}, ${mine.id}, ${mine.id}, 'claude-code', ${mine.id}, 'one')`;
    const [asked, told] = [
      await send(a1, mine, theirs, 'question'),
      await send(a1, mine, theirs, 'question'),
    ];
    const below = await send(a1, sub, await session(b1), 'question');
    const { talk_id: talk, audience_id } = asked;
    expect([told.talk_id, below.talk_id === talk]).toEqual([talk, false]);
    // One has a person's answer in a message, which names it and holds the id of that answer.
    const WORDS = randomUUID();
    const words = { talk_id: talk, audience_id, answers: `{${told.id}}`, answer_id: WORDS };
    expect(await write(alice, { ...words, to_id: theirs.id, to_person_id: theirs.personId })).toBe(
      'ok',
    );
    await admin.$client`update agent_messages set answer_id = ${WORDS} where id = ${told.id}`;
    // The others were settled with none, once the session had said that it ended.
    await says(mine, 'ended');
    await says(sub, 'ended');
    expect(await settle(alice, talk, [asked.id])).toBe(1);
    expect(await settle(alice, below.talk_id, [below.id])).toBe(1);
    const all = [asked, told, below];
    const answered = () => Promise.all(all.map(isAnswered));
    expect(await answered()).toEqual([true, true, true]);
    const [settled, under] = [await stands(talk), await stands(below.talk_id)];
    expect([settled.asked, under.asked]).toEqual([false, false]);

    // Not while it still says that it ended: nothing is back.
    expect(await outcome(reopen(a1, mine))).toBe(FORBIDDEN);
    await says(mine, 'working');
    // Not by its person, another key of that person, an agent of somebody else, or anybody of another workspace.
    for (const other of [alice, await agent(alice, 'a2'), b1, bob, carol, c1]) {
      expect(await outcome(reopen(other, mine)), other.displayName).toBe(FORBIDDEN);
    }
    expect([await answered(), await stands(talk), await stands(below.talk_id)]).toEqual([
      [true, true, true],
      settled,
      under,
    ]);

    // By the key of the session: its own, and those of the session that runs in it, which had ended with it.
    expect(await reopen(a1, mine)).toBe(2);
    expect(await answered()).toEqual([false, true, false]);
    expect([await answerOf(asked), await answerOf(told), await answerOf(below)]).toEqual([
      null,
      WORDS,
      null,
    ]);
    // Each talk asks again, and is written anew. No message came, and none went.
    expect(await stands(talk)).toEqual({
      ...settled,
      asked: true,
      unsummarized: settled.unsummarized + 1,
    });
    expect(await stands(below.talk_id)).toEqual({
      ...under,
      asked: true,
      unsummarized: under.unsummarized + 1,
    });
    // It is a question without an answer again, as any: half an hour old, the minute's job looks after it.
    const calls = async () => {
      const [row] = await admin.$client`
        select (select step from agent_overdue(m.workspace_id, 200) o where o.id = m.id) as step
          from agent_messages m where m.id = ${asked.id}`;
      return row?.step as string | null;
    };
    expect(await calls()).toBeNull();
    await admin.$client`
      update agent_messages set created_at = created_at - interval '31 minutes' where id = ${asked.id}`;
    expect(await calls()).toBe('nudge');
    // Once.
    expect(await reopen(a1, mine)).toBe(0);
    expect((await stands(talk)).unsummarized).toBe(settled.unsummarized + 1);

    // A sub-agent that reports while its session says it ended opens its own alone.
    await says(mine, 'ended');
    expect(await settle(alice, talk, [asked.id])).toBe(1);
    expect(await settle(alice, below.talk_id, [below.id])).toBe(1);
    await says(sub, 'working');
    expect(await reopen(a1, sub)).toBe(1);
    expect(await answered()).toEqual([true, true, false]);
  });
});
