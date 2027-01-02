// DEV-33731: a message knows its talk the moment it is there, and the talks and jobs the message
// board shows are counted inside the send. Who may write these tables at all is in
// packages/db/test/agent-talks-tables.test.ts.
import { randomUUID } from 'node:crypto';
import { type AddressInfo, connect, createServer } from 'node:net';
import {
  type Caller,
  closeDb,
  createDb,
  type Db,
  type Tx,
  withPrincipal,
  withWorkspaceWorker,
} from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { recordAudit } from '../../src/audit/record.ts';
import { encryptField } from '../../src/crypto/index.ts';
import type { Ctx } from '../../src/index.ts';
import {
  countMessage,
  type MessageKind,
  placeMessage,
  putSession,
  type SessionInput,
  sendMessage,
  TEXT_COLUMN,
  touchFile,
} from '../../src/messages/index.ts';
import { addRule } from '../access-rules/helpers.ts';
import { holdingDb, type LoopFixture, loopFixture, recordingDb } from '../loop/helpers.ts';

/** A session as a test names it. `by` is the caller that registered it. */
type Agent = { id: string; jobId: string; personId: string; address: string; by: Caller };
type Row = Record<string, unknown>;

let fx: LoopFixture;
let ctx: Ctx; // as the API, on ten connections
let alice: Caller; // Alice's agent
let bob: Caller; // Bob's
let aliceId: string;
let bobId: string;

const rows = async <T extends Row = Row>(query: SQL): Promise<T[]> =>
  [...(await fx.admin.execute(query))] as T[];
const uuids = (ids: string[]) => sql`${`{${ids.join(',')}}`}::uuid[]`;

let sessions = 0;
/** A new session of `by`, or with `agent` a sub-agent inside the session `inside`. */
const session = async (
  by: Caller,
  input: Partial<SessionInput> & { inside?: string } = {},
): Promise<Agent & { client: string }> => {
  const { inside, ...rest } = input;
  const client = inside ?? `session-${++sessions}`;
  const { address } = await putSession(ctx, by, {
    harness: 'claude-code',
    session: client,
    state: 'working',
    ...rest,
  });
  const [row] = await rows<{ id: string; jobId: string; personId: string }>(sql`
    select id, job_id as "jobId", person_id as "personId" from agent_sessions
     where workspace_id = ${fx.kenso} and address = ${address}`);
  return { ...(row as { id: string; jobId: string; personId: string }), address, by, client };
};
/** A1 and its sub-agent, A2 which A1 started, and Alice's two other jobs. */
const cast = async () => {
  const a1 = await session(alice);
  const a11 = await session(alice, { inside: a1.client, agent: 'helper' });
  const a2 = await session(alice, { parent: a1.address });
  return { a1, a11, a2, b1: await session(alice), b2: await session(alice) };
};

const send = async (from: Agent, to: Agent, text: string, needsReply = false) => {
  const [sent] = await sendMessage(ctx, from.by, {
    from: from.address,
    to: to.address,
    text,
    needsReply,
  });
  return sent as { id: string; ref: string | null };
};
const ask = (from: Agent, to: Agent, text = 'Which rate do I take?') => send(from, to, text, true);
const answer = async (from: Agent, ref: string | null, text = 'The one in the table') => {
  const [sent] = await sendMessage(ctx, from.by, {
    from: from.address,
    replyTo: ref as string,
    text,
  });
  return sent as { id: string };
};
type ByHand = { kind: MessageKind; from: Agent; to: Agent; text: string; byPerson?: boolean };
/** A message this version sends nowhere yet, placed and inserted as the function that will, not counted yet. */
const placedByHand = async (tx: Tx, message: ByHand): Promise<string> => {
  const { kind, from, to, text, byPerson = false } = message;
  const id = randomUUID();
  const sealed = Buffer.from(await encryptField(tx, ctx, fx.kenso, TEXT_COLUMN, id, text));
  const placed = await placeMessage(tx, ctx, fx.kenso, { from, to, kind, questionId: null, text });
  await tx.execute(sql`
    insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                to_person_id, ref, text_enc, ready_at, talk_id, job_id,
                                audience_id, by_person)
    values (${id}, ${fx.kenso}, ${kind}, 'ready', ${byPerson ? null : from.id},
            message_person(), ${to.id}, ${to.personId}, ${kind === 'question' ? id : null},
            ${sealed}, now(), ${placed.talkId}, ${placed.jobId}, ${placed.audienceId},
            ${byPerson})`);
  return id;
};
/** The same, and counted. */
const rowByHand = async (tx: Tx, message: ByHand): Promise<string> => {
  const id = await placedByHand(tx, message);
  await countMessage(tx, id, message.text);
  return id;
};
/** The same in a transaction of its own. `then` runs before the commit. */
const byHand = (by: Caller, message: ByHand, then?: () => Promise<void>) =>
  withPrincipal(ctx.db, by, async (tx) => {
    const id = await rowByHand(tx, message);
    await then?.();
    return { id };
  });

/** An access rule that holds from now on and admits these. It goes with the test's end. */
const rule = (principalIds: string[]) =>
  addRule(
    { db: fx.admin, keys: fx.keys },
    { workspaceId: fx.kenso, sentence: 'Pay', principalIds },
  );
type Judged = { keys?: string[] | null; at?: SQL | null };
const access = ({ keys = null, at = sql`now()` }: Judged) =>
  sql`access_keys = ${keys && uuids(keys)}, access_checked_at = ${at}`;
/** A note that waited for the access rules, as the worker delivers it: placed, ready with what covers it, counted. */
const judgedNote = async (
  from: Agent,
  to: Agent,
  judged: Judged = {},
  text = `Judged ${randomUUID()}`,
  then?: () => Promise<void>,
): Promise<{ id: string }> => {
  const id = randomUUID();
  await rows(sql`
    insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id, to_person_id)
    values (${id}, ${fx.kenso}, 'note', 'checking', ${from.id}, ${from.personId}, ${to.id}, ${to.personId})`);
  await withWorkspaceWorker(fx.worker, fx.kenso, async (tx) => {
    const message = { from, to, kind: 'note', questionId: null, text } as const;
    const placed = await placeMessage(tx, ctx, fx.kenso, message);
    await tx.execute(sql`
      update agent_messages
         set state = 'ready', ready_at = now(), talk_id = ${placed.talkId}, job_id = ${placed.jobId},
             audience_id = ${placed.audienceId}, ${access(judged)}
       where id = ${id}`);
    await countMessage(tx, id, text);
    await then?.();
  });
  return { id };
};

/** Starts `run`, and resolves once it stands where it calls `hold`: before its commit. `release` lets it go on. */
const heldOpen = async <T>(run: (hold: () => Promise<void>) => Promise<T>) => {
  let release = () => {};
  let done: Promise<T> | undefined;
  await new Promise<void>((holds) => {
    done = run(() => {
      holds();
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    done.catch(() => holds());
  });
  return { done: done as Promise<T>, release: () => release() };
};

/** The lock an audit event takes until the commit (audit_events_chain, 03-audit.sql). */
const theLog = sql`
  select pg_advisory_xact_lock(hashtextextended('audit:' || app_workspace, 0))
    from (select id::text as app_workspace from workspaces where agent_messages) w`;
/** Resolves once this many statements wait for a lock, each of them with `part` in it. */
const waitsFor = (many: number, part: string) =>
  expect
    .poll(
      async () =>
        (
          await rows<{ query: string }>(sql`
            select query from pg_stat_activity
             where datname = current_database() and wait_event_type = 'Lock'`)
        ).map(({ query }) => query.includes(part)),
      { timeout: 10_000 },
    )
    .toEqual(Array(many).fill(true));
/** Each of them an audit event of a send. */
const waitsForTheLog = (many: number) => waitsFor(many, 'audit_events');

type Where = { talkId: string | null; jobId: string | null; audienceId: string };
const where = async ({ id }: { id: string }): Promise<Where> => {
  const [row] = await rows<Where>(sql`
    select talk_id as "talkId", job_id as "jobId", audience_id as "audienceId"
      from agent_messages where id = ${id}`);
  return row as Where;
};
type Talk = {
  id: string;
  state: string;
  stateAt: string;
  crosses: boolean;
  jobs: string[];
  people: string[];
  pairLow: string | null;
  pairHigh: string | null;
  audienceId: string;
  messages: number;
  unsummarized: number;
  asked: boolean;
};
const talkOf = async (message: { id: string }): Promise<Talk> => {
  const [row] = await rows<Talk>(sql`
    select k.id, k.state, k.state_at::text as "stateAt", k.crosses, k.job_ids as jobs,
           k.person_ids as people, k.pair_low as "pairLow", k.pair_high as "pairHigh",
           k.audience_id as "audienceId", k.messages, k.unsummarized,
           k.asked_at is not null as asked
      from agent_messages m join agent_talks k on k.id = m.talk_id where m.id = ${message.id}`);
  if (!row) throw new Error('the message is in no talk');
  return row;
};
type Job = { messages: number; notes: number; openMessages: number; openNotes: number };
const jobOf = async (agent: Agent): Promise<Job | undefined> => {
  const [row] = await rows<Job>(sql`
    select messages, notes, open_messages as "openMessages", open_notes as "openNotes"
      from agent_jobs where id = ${agent.jobId}`);
  return row;
};
/** Everything there is happened that much earlier. */
const pass = async (minutes: number) => {
  const by = sql`make_interval(mins => ${minutes})`;
  await rows(sql`update agent_messages set created_at = created_at - ${by}`);
  await rows(sql`
    update agent_talks set first_at = first_at - ${by}, last_at = last_at - ${by},
                           asked_at = asked_at - ${by}, state_at = state_at - ${by}`);
};

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  ctx = { ...fx.ctx, db: createDb(fx.database.appUrl, { max: 10 }) };
  aliceId = fx.a;
  bobId = fx.b;
  await rows(sql`update workspaces set agent_messages = true where id = ${fx.kenso}`);
  const agent = async (of: Caller): Promise<Caller> => {
    const [row] = await rows<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', ${`${of.displayName}-laptop`}, ${fx.kenso}, 'user', ${of.principalId})
      returning id`);
    return {
      ...of,
      kind: 'agent',
      principalId: row?.id as string,
      ownerPrincipalId: of.principalId,
      actsAs: of.principalId,
    };
  };
  alice = await agent(fx.asA);
  bob = await agent(fx.asB);
}, 120_000);
afterAll(async () => {
  if (ctx) await closeDb(ctx.db);
  await fx?.close();
});
afterEach(() => rows(sql`delete from access_rules where workspace_id = ${fx.kenso}`));

describe('the job of a session', () => {
  it('is the top of its chain of orchestrators, and stays when an orchestrator comes later', async () => {
    const { a1, a11, a2, b1 } = await cast();
    const a21 = await session(alice, { inside: a2.client, agent: 'helper' });
    const a3 = await session(alice, { parent: a21.address });
    expect([a1, a11, a2, a21, a3].map(({ jobId }) => jobId)).toEqual(Array(5).fill(a1.id));
    expect(b1.jobId).toBe(b1.id);
    await session(alice, { inside: b1.client, parent: a1.address });
    const [row] = await rows(sql`
      select job_id, parent_id from agent_sessions where id = ${b1.id}`);
    expect(row).toEqual({ job_id: b1.id, parent_id: a1.id });
  });
});

describe('inside a job', () => {
  it('a note belongs to no talk, also from a session the lead started', async () => {
    const { a1, a11, a2 } = await cast();
    for (const [i, from] of [a11, a2].entries()) {
      const note = await send(from, a1, 'The tests pass');
      expect(await where(note)).toEqual({ talkId: null, jobId: a1.id, audienceId: fx.kenso });
      expect(await jobOf(a1)).toEqual({
        messages: i + 1,
        notes: i + 1,
        openMessages: i + 1,
        openNotes: i + 1,
      });
    }
  });

  it('a question, its answer and a note after it are one talk, for 30 minutes', async () => {
    const { a1, a11, a2 } = await cast();
    const question = await ask(a11, a1);
    expect(await talkOf(question)).toMatchObject({ messages: 1, asked: true });
    const said = await answer(a1, question.ref);
    const note = await send(a11, a1, 'Then I take that one');
    const talk = await talkOf(question);
    expect(talk).toMatchObject({
      messages: 3,
      unsummarized: 3,
      asked: false,
      crosses: false,
      state: 'open',
      jobs: [a1.id],
      people: [aliceId],
      audienceId: fx.kenso,
    });
    expect([talk.pairLow, talk.pairHigh]).toEqual([a1.id, a11.id].sort());
    for (const message of [said, note]) {
      expect(await where(message)).toEqual({
        talkId: talk.id,
        jobId: null,
        audienceId: fx.kenso,
      });
    }
    // Another pair of the same job.
    expect((await where(await send(a2, a1, 'Done')))?.talkId).toBeNull();
    await pass(31);
    expect(await where(await send(a11, a1, 'All green'))).toMatchObject({
      talkId: null,
      jobId: a1.id,
    });
    expect(await jobOf(a1)).toMatchObject({ messages: 5, notes: 2 });
  });

  // DEV-36092, as the spec of DEV-33588 has it: a note has no reply button, so only an answer names a
  // question, and it belongs to its talk however late. A plain note that belongs to none is a routine note.
  it('a late answer goes to its question, and a late plain note, which can name none, is a routine note', async () => {
    const { a1, a11 } = await cast();
    const question = await ask(a11, a1);
    await pass(31);
    const note = await send(a1, a11, `About ${question.ref}: 5432`);
    expect(await where(note)).toMatchObject({ talkId: null, jobId: a1.id });
    expect(await talkOf(question)).toMatchObject({ messages: 1, asked: true });
    const said = await answer(a1, question.ref);
    expect((await where(said)).talkId).toBe((await where(question)).talkId);
    expect(await talkOf(question)).toMatchObject({ messages: 2, asked: false });
  });
});

describe('between two jobs', () => {
  it('a question starts a talk, and any two agents of the two jobs go on in it for 30 minutes', async () => {
    const { a1, a11, b1 } = await cast();
    const question = await ask(b1, a1);
    const talk = await talkOf(question);
    expect(talk).toMatchObject({ crosses: true, jobs: [b1.id, a1.id], people: [aliceId] });
    expect([talk.pairLow, talk.pairHigh]).toEqual([a1.id, b1.id].sort());
    expect((await where(await send(a11, b1, 'It is in billing.ts'))).talkId).toBe(talk.id);
    await pass(29);
    expect((await where(await send(b1, a11, 'Found it'))).talkId).toBe(talk.id);
    await pass(31);
    const later = await send(b1, a1, 'One more thing');
    expect((await where(later)).talkId).not.toBe(talk.id);
    // An answer goes to its question, however old.
    expect((await where(await answer(a1, question.ref))).talkId).toBe(talk.id);
    expect(await talkOf(question)).toMatchObject({ messages: 4, asked: false });
    expect(await jobOf(a1)).toMatchObject({ messages: 5, notes: 0 });
    expect(await jobOf(b1)).toMatchObject({ messages: 5, notes: 0 });
  });

  it('the same words to several jobs at once are one talk, and later or other words are not', async () => {
    const { a1, b1, b2 } = await cast();
    const c1 = await session(bob);
    const text = 'The login test is red';
    const sent = await Promise.all([send(a1, b1, text), send(a1, b2, text), send(a1, c1, text)]);
    const talk = await talkOf(sent[0]);
    for (const message of sent) expect((await where(message)).talkId).toBe(talk.id);
    expect(talk).toMatchObject({ messages: 3, crosses: true, pairLow: null, pairHigh: null });
    expect(talk.jobs[0]).toBe(a1.id);
    expect([...talk.jobs].sort()).toEqual([a1.id, b1.id, b2.id, c1.id].sort());
    // To find the talk by any of them.
    const links = await rows<{ job: string }>(
      sql`select job_id as job from agent_talk_jobs where talk_id = ${talk.id}`,
    );
    expect(links.map(({ job }) => job).sort()).toEqual([...talk.jobs].sort());
    expect([...talk.people].sort()).toEqual([aliceId, bobId].sort());
    expect(await jobOf(a1)).toMatchObject({ messages: 3, notes: 0 });

    // Other words to one of them start the talk of that pair, which the three were none of.
    const other = await talkOf(await send(a1, b1, 'It is green again'));
    expect(other.id).not.toBe(talk.id);
    expect(other).toMatchObject({ messages: 1, jobs: [a1.id, b1.id] });
    expect([other.pairLow, other.pairHigh]).toEqual([a1.id, b1.id].sort());

    await pass(11);
    const again = await talkOf(await send(a1, b2, text));
    expect([talk.id, other.id]).not.toContain(again.id);
    expect([again.pairLow, again.pairHigh]).toEqual([a1.id, b2.id].sort());
    expect((await where(await send(a1, b2, 'And now green'))).talkId).toBe(again.id);
  });

  it('an answer stays with its question, also from a sub-agent whose orchestrator is in another job', async () => {
    const { a1, b1, b2 } = await cast();
    const far = await session(alice, { inside: a1.client, agent: 'far', parent: b2.address });
    expect(far.jobId).toBe(b2.id);
    const question = await ask(b1, a1);
    const said = await answer(far, question.ref);
    expect((await where(said)).talkId).toBe((await where(question)).talkId);
    expect(await talkOf(question)).toMatchObject({
      messages: 2,
      asked: false,
      jobs: [b1.id, a1.id, b2.id],
      people: [aliceId],
      pairLow: null,
    });
  });

  it('the two notices of an overlap are one talk', async () => {
    const { a1, b1 } = await cast();
    for (const { address } of [b1, a1]) {
      const file = { repo: 'acme-app', path: 'src/billing.ts' };
      await touchFile(ctx, alice, { ...file, session: address });
    }
    const [first, second] = (await rows<{ id: string }>(sql`
      select id from agent_messages
       where kind = 'notice' and to_id in (${a1.id}, ${b1.id})`)) as [
      { id: string },
      { id: string },
    ];
    expect((await where(second)).talkId).toBe((await where(first)).talkId);
    expect(await talkOf(first)).toMatchObject({
      messages: 2,
      crosses: true,
      jobs: [a1.id, b1.id],
    });
    expect(await jobOf(a1)).toMatchObject({ messages: 2, notes: 0 });
    expect(await jobOf(b1)).toMatchObject({ messages: 2, notes: 0 });
  });
});

describe('a private session', () => {
  it('has its talks with its own person alone', async () => {
    const { a1 } = await cast();
    const p1 = await session(alice, { private: true });
    const question = await ask(p1, a1);
    expect((await talkOf(question)).audienceId).toBe(aliceId);
    expect((await where(question)).audienceId).toBe(aliceId);
    // What everybody may read of A1's job does not grow by it.
    expect(await jobOf(a1)).toEqual({ messages: 1, notes: 0, openMessages: 0, openNotes: 0 });
  });

  it('that turned private after it was asked takes the talk with it, and answers there', async () => {
    const { a1, b1 } = await cast();
    const question = await ask(b1, a1);
    await rows(sql`
      update agent_talks set state = 'needs', needs_why = 'unanswered', needs_person_id = ${aliceId}
       where id = ${(await where(question)).talkId}`);
    await session(alice, { inside: a1.client, private: true });
    expect((await where(question)).audienceId).toBe(aliceId);
    const said = await answer(a1, question.ref);
    const [asked, answered] = [await talkOf(question), await talkOf(said)];
    expect(answered.id).toBe(asked.id);
    expect(asked.audienceId).toBe(aliceId);
    const [row] = await rows(sql`
      select answered_at is not null as answered from agent_messages where id = ${question.id}`);
    expect(row).toEqual({ answered: true });
    // Its question has its answer, so nobody is asked for one any more.
    expect(asked).toMatchObject({ messages: 2, asked: false, state: 'open' });
    // What everybody may read of the two jobs is counted again.
    expect(await jobOf(b1)).toMatchObject({ messages: 2, openMessages: 0 });
  });

  it('that turned private takes the talks of its sub-agents with it', async () => {
    const { a1, a11, b1 } = await cast();
    const question = await ask(b1, a11);
    const before = await send(a11, a1, 'Half way');
    // The sub-agent itself says nothing more: the call is its session's.
    await session(alice, { inside: a1.client, private: true });
    const said = await answer(a11, question.ref);
    const after = await send(a11, a1, 'Done');
    const asked = await ask(a11, b1);
    // As with the session itself: what was open goes with it, and what comes is its own person's alone.
    for (const message of [question, before, said, after, asked]) {
      expect((await where(message)).audienceId).toBe(aliceId);
    }
    expect((await talkOf(said)).id).toBe((await talkOf(question)).id);
    expect((await talkOf(said)).audienceId).toBe(aliceId);
    const read = await withPrincipal(ctx.db, bob, (tx) =>
      tx.execute<{ id: string }>(sql`
        select id from agent_messages
         where id = any (${uuids([question, before, said, after, asked].map(({ id }) => id))})`),
    );
    expect(read.map(({ id }) => id)).toEqual([]);
  });

  it('that turned private takes the talk of its copies with it, and the next copy joins it', async () => {
    const { a1, b1, b2 } = await cast();
    const text = 'The login test is red';
    const open = await send(a1, b1, text);
    await session(alice, { inside: a1.client, private: true });
    const hidden = await send(a1, b2, text);
    expect((await talkOf(hidden)).id).toBe((await talkOf(open)).id);
    expect(await talkOf(open)).toMatchObject({
      messages: 2,
      jobs: [a1.id, b1.id, b2.id],
      audienceId: aliceId,
    });
  });
});

describe('the state of a talk', () => {
  it('goes back to open with a new message, but when it still needs somebody for the same reason', async () => {
    const { a1, b1 } = await cast();
    const first = await ask(b1, a1);
    const talk = (await where(first)).talkId;
    const set = (values: SQL) =>
      rows(sql`update agent_talks
                  set state_at = '2026-01-01T00:00:00Z', ${values} where id = ${talk}`);
    /** Whether the time of the state is still the one that was set. */
    const now = async () => {
      const { state, stateAt } = await talkOf(first);
      return [state, stateAt.startsWith('2026-01-01')];
    };
    await set(sql`state = 'waiting'`);
    await send(a1, b1, 'Still on it');
    expect(await now()).toEqual(['open', false]);
    await set(sql`state = 'open'`);
    await send(a1, b1, 'Nearly there');
    expect(await now()).toEqual(['open', true]);
    // The question has no answer yet: the talk needs one for as long as it did.
    await set(sql`state = 'needs', needs_why = 'unanswered'`);
    await send(b1, a1, 'Any news?');
    expect(await now()).toEqual(['needs', true]);
    await answer(a1, first.ref);
    expect(await now()).toEqual(['open', false]);
    // Two agents that write on settle no disagreement, and a person does.
    await set(sql`state = 'needs', needs_why = 'disagreement'`);
    await send(b1, a1, 'I would not');
    expect(await now()).toEqual(['needs', true]);
    await byHand(fx.asA, {
      kind: 'note',
      from: b1,
      to: a1,
      text: 'Do as A1 says',
      byPerson: true,
    });
    expect(await now()).toEqual(['open', false]);
  });
});

describe('what is counted', () => {
  it('has one answer of two at once in it', async () => {
    const { a1, b1 } = await cast();
    const question = await ask(b1, a1);
    const both = await Promise.allSettled([
      answer(a1, question.ref, 'Yes'),
      answer(a1, question.ref, 'No'),
    ]);
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await talkOf(question)).toMatchObject({ messages: 2, asked: false });
    expect(await jobOf(b1)).toMatchObject({ messages: 2 });
  });

  it('has a message in it once, however often it is counted', async () => {
    const { a1, b1 } = await cast();
    const note = await send(b1, a1, 'Once');
    await withPrincipal(ctx.db, alice, (tx) => countMessage(tx, note.id, 'Once'));
    expect(await talkOf(note)).toMatchObject({ messages: 1 });
    expect(await jobOf(a1)).toMatchObject({ messages: 1 });
  });

  it('moves the open times of a job with open messages alone', async () => {
    const { a1, a11 } = await cast();
    const times = async () => {
      const [row] = await rows<Record<'last' | 'note' | 'openLast' | 'openNote', string>>(sql`
        select last_at::text as last, last_note_at::text as note, open_last_at::text as "openLast",
               open_last_note_at::text as "openNote" from agent_jobs where id = ${a1.jobId}`);
      return row;
    };
    const at = async ({ id }: { id: string }) => {
      const [row] = await rows<{ at: string }>(
        sql`select created_at::text as at from agent_messages where id = ${id}`,
      );
      return row?.at;
    };
    const open = await at(await judgedNote(a11, a1));
    expect(await times()).toEqual({ last: open, note: open, openLast: open, openNote: open });
    const hidden = await at(await judgedNote(a11, a1, { keys: [randomUUID()] }));
    expect(hidden).not.toBe(open);
    expect(await times()).toEqual({ last: hidden, note: hidden, openLast: open, openNote: open });
  });

  it('keeps a question that another send into the same talk waited for', async () => {
    const { a1, b1 } = await cast();
    const first = await send(b1, a1, 'Something about the rate');
    let release = () => {};
    let asking: Promise<unknown> = Promise.resolve();
    await new Promise<void>((counted) => {
      asking = byHand(alice, { kind: 'question', from: b1, to: a1, text: 'Which?' }, () => {
        counted();
        return new Promise((resolve) => {
          release = resolve;
        });
      });
      asking.catch(counted);
    });
    const note = send(a1, b1, 'It is in the table');
    await waitsForTheLog(1);
    release();
    await Promise.all([asking, note]);
    expect(await talkOf(first)).toMatchObject({ messages: 3, asked: true });
  });

  it('locks no talk and no job while the send waits for the log of the workspace', async () => {
    const { a1, b1 } = await cast();
    const first = await ask(b1, a1);
    const { talkId } = await where(first);
    let sent: Promise<unknown> = Promise.resolve();
    await fx.admin.transaction(async (tx) => {
      await tx.execute(theLog);
      sent = send(a1, b1, 'One of many to a busy job');
      sent.catch(() => {});
      await waitsForTheLog(1);
      // They are free for the others: with `nowait` a held one is an error.
      await tx.execute(sql`select 1 from agent_talks where id = ${talkId} for update nowait`);
      await tx.execute(sql`
        select 1 from agent_jobs where id = any (${uuids([a1.id, b1.id])}) for update nowait`);
    });
    await sent;
    expect(await talkOf(first)).toMatchObject({ messages: 2 });
    expect(await jobOf(b1)).toMatchObject({ messages: 2 });
  });

  it('makes no ring with a function that counts before its audit event', async () => {
    const { a1, b1 } = await cast();
    const first = await ask(b1, a1);
    let sent: Promise<unknown> = Promise.resolve();
    // The words, the talk and the jobs first, as task by task may still do it, then the event.
    await withPrincipal(ctx.db, alice, async (tx) => {
      await rowByHand(tx, { kind: 'note', from: a1, to: b1, text: 'Counted first' });
      sent = send(b1, a1, 'At the same time');
      sent.catch(() => {});
      await waitsForTheLog(1);
      await recordAudit(tx, alice, { action: 'message.send', resourceKind: 'agent_message' });
    });
    await sent;
    expect(await talkOf(first)).toMatchObject({ messages: 3 });
  });

  it('leaves nothing of a send when one of the statements it sends together fails', async () => {
    const { a1, b1 } = await cast();
    const left = async () => {
      const [row] = await rows(sql`
        select (select count(*)::int from agent_messages) as messages,
               (select count(*)::int from audit_events) as events,
               (select count(*)::int from agent_message_words) as words,
               (select coalesce(sum(messages), 0)::int from agent_jobs) as counted`);
      return row;
    };
    const before = await left();
    for (const table of ['agent_message_words', 'audit_events', 'agent_jobs']) {
      await rows(sql.raw(`alter table ${table} add constraint broken check (false) not valid`));
      try {
        await expect(send(a1, b1, 'Not this one'), table).rejects.toMatchObject({
          code: '23514',
          table_name: table,
        });
      } finally {
        await rows(sql.raw(`alter table ${table} drop constraint broken`));
      }
      expect(await left(), table).toEqual(before);
    }
    await send(a1, b1, 'But this one');
    expect(await left()).not.toEqual(before);
  });

  it('is right after 20 sends at once in both directions, none of them in a deadlock', async () => {
    const { a1, b1, b2 } = await cast();
    const pairs = [
      [a1, b1],
      [b1, a1],
      [a1, b2],
      [b2, a1],
      [b1, b2],
    ] as const;
    const sent = await Promise.all(
      Array.from({ length: 20 }, (_, i) => {
        const [from, to] = pairs[i % pairs.length] as (typeof pairs)[number];
        return send(from, to, `Message ${i}`, i % 3 === 0);
      }),
    );
    expect(sent).toHaveLength(20);
    for (const job of [a1, b1, b2]) {
      const [ends] = await rows<{ n: number }>(sql`
        select count(*)::int as n from agent_messages where ${job.id} in (from_id, to_id)`);
      expect(await jobOf(job)).toMatchObject({ messages: ends?.n, openMessages: ends?.n });
    }
    const [talks] = await rows<{ n: number }>(sql`
      select sum(messages)::int as n from agent_talks where job_ids && ${uuids([a1.id, b1.id])}`);
    expect(talks?.n).toBe(20);
  });

  it('keeps the words as stems without positions, with the parts of the names', async () => {
    const { a1, b1 } = await cast();
    const text = 'Both changed chargeCustomer\u0000in src/billing.ts and C:\\deploy\\run.ps1';
    const note = await send(b1, a1, text);
    const [row] = await rows<Row & { stems: string }>(sql`
      select finds, found_id, audience_id, person_ids, access_keys, access_checked_at, stems::text
        from agent_message_words where id = ${note.id}`);
    const { stems, ...rest } = row as Row & { stems: string };
    expect(rest).toEqual({
      finds: 'talk',
      found_id: (await where(note)).talkId,
      audience_id: fx.kenso,
      person_ids: [aliceId, aliceId],
      access_keys: null,
      access_checked_at: null,
    });
    const words = stems.split(' ');
    for (const word of ['chang', 'custom', 'bill', 'src-billing', 'c-deploy', 'run-ps1', 'ps1']) {
      expect(words, word).toContain(`'${word}'`);
    }
    expect(stems).not.toMatch(/':\d/);

    const routine = await send(await session(alice, { parent: a1.address }), a1, 'Green');
    const [other] = await rows(sql`
      select finds, found_id from agent_message_words where id = ${routine.id}`);
    expect(other).toEqual({ finds: 'note', found_id: routine.id });
  });
});

/** The five tables a send reads and writes. */
const TABLES = [
  'agent_messages',
  'agent_talks',
  'agent_jobs',
  'agent_message_words',
  'agent_sessions',
];
const SO_FAR = `
  select (sum(coalesce(seq_tup_read, 0)) + sum(coalesce(idx_tup_fetch, 0)))::int as n
    from pg_stat_xact_user_tables where relname = any ('{${TABLES.join(',')}}'::text[])`;
/** `db`, and the rows its transactions read of the five tables, by index or not. */
const readingDb = (db: Db): { db: Db; read: () => number } => {
  let read = 0;
  // The commit goes out with the last statements: here it waits until what they read is counted.
  const reading = holdingDb(db, ({ unsafe, batch }) => {
    const soFar = async () => ((await unsafe(SO_FAR)) as { n: number }[])[0]?.n ?? 0;
    const before = soFar(); // the connection's own, of the transactions before this one
    return {
      batch: async (queries) => {
        const answers = await batch(queries.slice(0, -1));
        read += (await soFar()) - (await before);
        return [...answers, ...(await batch(queries.slice(-1)))];
      },
    };
  });
  return { db: reading, read: () => read };
};

/** Everything a client sends before it waits for an answer, one text each, on a way to Postgres that notes it. */
const flightsTo = async (url: string) => {
  const flights: string[] = [];
  const { hostname, port } = new URL(url);
  const server = createServer((client) => {
    const postgres = connect(Number(port), hostname);
    let waits = true;
    client.on('data', (bytes) => {
      if (waits) flights.push('');
      waits = false;
      flights.push(`${flights.pop()}${bytes.toString('latin1')}`);
      postgres.write(bytes);
    });
    postgres.on('data', (bytes) => {
      waits = true;
      client.write(bytes);
    });
    client.on('close', () => postgres.destroy()).on('error', () => {});
    postgres.on('close', () => client.destroy()).on('error', () => {});
  });
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  const through = new URL(url);
  through.hostname = '127.0.0.1';
  through.port = String((server.address() as AddressInfo).port);
  return { url: through.href, flights, close: () => server.close() };
};

describe('what a send costs', () => {
  /** One message of each kind, sent through `db`: `each` runs after it with its name. */
  const oneOfEach = async (db: Db, each: (kind: string) => void) => {
    const { a1, a11, b1 } = await cast();
    const by = { ...ctx, db };
    const from = (agent: Agent) => ({ from: agent.address, text: 'About the rate' });
    await sendMessage(by, alice, { ...from(a11), to: a1.address });
    each('a note in a job');
    const [asked] = await sendMessage(by, alice, {
      ...from(a11),
      to: a1.address,
      needsReply: true,
    });
    each('a question');
    await sendMessage(by, alice, { ...from(a1), replyTo: asked?.ref as string });
    each('an answer');
    await sendMessage(by, alice, { ...from(a1), to: b1.address });
    each('a note to another job');
  };

  it('is nine statements for a note and a question, and three more for an answer', async () => {
    const { db, statements } = recordingDb(ctx.db, { selects: true });
    const sent: Record<string, number> = {};
    await oneOfEach(db, (kind) => {
      const texts = statements.splice(0).map((statement) => statement.sql);
      sent[kind] = texts.length;
      // The last three go to Postgres together. The event holds the lock of the whole log: making the
      // words is the slow part, and is before it.
      expect(texts.at(-3), kind).toContain('write_agent_message_words(');
      expect(texts.at(-2), kind).toBe('insert into audit_events');
      expect(texts.at(-1), kind).toContain('count_agent_message(');
      const placing = texts.findIndex((text) => text.includes('place_agent_message('));
      expect(texts[placing], kind).toContain('insert into agent_messages'); // one statement
      expect(placing, kind).toBe(texts.length - 4);
      const keys = texts.slice(0, placing).filter((text) => text === 'select from workspace_keys');
      expect(keys, kind).toHaveLength(1);
    });
    // Two of each read the switch: an agent key's sign-in brings it along (DEV-33894). Both sessions
    // are one statement, and so is the workspace's key, which a note to another job needs twice.
    expect(sent).toEqual({
      'a note in a job': 9,
      'a question': 9,
      'an answer': 12,
      'a note to another job': 9,
    });
  });

  it('waits once from its place to its commit, and once more for a question, whose name can be taken', async () => {
    const { a1, b1 } = await cast();
    const { url, flights, close } = await flightsTo(fx.database.appUrl);
    const db = createDb(url, { max: 1 });
    const known = [
      'place_agent_message',
      'insert into agent_messages',
      'write_agent_message_words',
      'insert into "audit_events"',
      'count_agent_message',
      'commit',
    ];
    const holds = async (needsReply: boolean) => {
      flights.length = 0;
      const words = { from: b1.address, to: a1.address, text: 'Which rate do I take?' };
      await sendMessage({ ...ctx, db }, alice, { ...words, needsReply });
      return flights
        .map((flight) => known.filter((part) => flight.includes(part)))
        .filter((parts) => parts.length > 0 && parts[0] !== 'commit'); // another transaction's
    };
    try {
      expect(await holds(false)).toEqual([known]);
      expect(await holds(true)).toEqual([known.slice(0, 2), known.slice(2)]);
    } finally {
      await closeDb(db);
      close();
    }
  });

  it('is at most 60 rows read among 20,000 messages in 2,000 talks, by the indexes made for it', async () => {
    // 2,000 jobs of Alice's, each pair of neighbours in one talk of ten messages.
    await rows(sql`
      with made as (
        insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                    job_id, harness, client_session)
        select id, ${fx.kenso}, 'many' || n, ${alice.principalId}, ${aliceId}, id, id, 'codex', id
          from (select gen_random_uuid() as id, n from generate_series(0, 1999) n) x
        returning id, substr(address, 5)::int as n
      ), talks as (
        insert into agent_talks (workspace_id, audience_id, crosses, job_ids, person_ids, pair_low,
                                 pair_high, from_id, text_hash, messages, first_at, last_at)
        select ${fx.kenso}, ${fx.kenso}, true, array[f.id, t.id], array[${aliceId}::uuid],
               least(f.id, t.id), greatest(f.id, t.id), f.id, 'hash ' || f.n, 10,
               now() - make_interval(mins => f.n), now() - make_interval(mins => f.n)
          from made f join made t on t.n = (f.n + 1) % 2000
        returning id, job_ids, first_at
      )
      insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, talk_id, audience_id, created_at)
      select ${fx.kenso}, 'note', 'delivered', k.job_ids[1], ${aliceId}, k.job_ids[2], ${aliceId},
             k.id, ${fx.kenso}, k.first_at
        from talks k cross join generate_series(1, 10) i`);
    await rows(sql`
      insert into agent_jobs (id, workspace_id, person_id, messages)
      select id, ${fx.kenso}, ${aliceId}, 20 from agent_sessions where harness = 'codex'`);
    await rows(sql`
      insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id,
                                       person_ids, stems)
      select id, workspace_id, 'talk', coalesce(talk_id, id), created_at, audience_id, array[from_person_id], ''
        from agent_messages where not exists (select 1 from agent_message_words w
                                               where w.id = agent_messages.id)`);
    for (const table of TABLES) await rows(sql.raw(`analyze ${table}`));

    const { db, read } = readingDb(ctx.db);
    let before = 0;
    await oneOfEach(db, (kind) => {
      expect(read() - before, kind).toBeGreaterThan(0);
      expect(read() - before, kind).toBeLessThanOrEqual(60);
      before = read();
    });
    // One more in the talk of two of them, made long: what a send reads does not grow with it.
    const [one, two] = await rows<Agent>(sql`
      select id, id as "jobId", person_id as "personId", address from agent_sessions
       where address in ('many0', 'many1') order by address`);
    await rows(sql`
      insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, talk_id, audience_id, created_at)
      select m.workspace_id, 'note', 'delivered', m.from_id, m.from_person_id, m.to_id,
             m.to_person_id, m.talk_id, m.audience_id, m.created_at
        from (select * from agent_messages where from_id = ${(one as Agent).id} limit 1) m
       cross join generate_series(1, 1000)`);
    await rows(sql`analyze agent_messages`);
    before = read();
    const [more] = await sendMessage({ ...ctx, db }, alice, {
      from: (one as Agent).address,
      to: (two as Agent).address,
      text: 'Number eleven',
    });
    expect(await talkOf(more as { id: string })).toMatchObject({ messages: 11 });
    expect(read() - before).toBeLessThanOrEqual(60);

    const [fn] = await rows<{ body: string }>(
      sql`select prosrc as body from pg_proc where proname = 'place_agent_message'`,
    );
    const lookup = /select k\.id into talk_id from \([\s\S]*?order by k\.rank limit 1/.exec(
      fn?.body as string,
    )?.[0] as string;
    const id = `'${(one as Agent).id}'::uuid`;
    const plan = await rows<{ 'QUERY PLAN': string }>(
      sql.raw(
        `explain ${lookup
          .replace('into talk_id ', '')
          .replaceAll('place_agent_message.audience_id', id)
          .replaceAll(/\b(p_from|v_low|v_high|t\.job)\b/g, id)
          .replaceAll(/\bp_hash\b/g, "'hash 1'")}`,
      ),
    );
    const text = plan.map((row) => row['QUERY PLAN']).join('\n');
    expect(text).toContain('agent_talks_pair_idx');
    expect(text).toContain('agent_talks_from_idx');
    expect(text).not.toContain('Seq Scan');
  }, 60_000);
});

describe('who reads what', () => {
  type Seen = { talks: string[]; messages: string[]; jobs: Record<string, Job> };
  /** What a caller reads of these talks and jobs, and of their messages. */
  const seenBy = (caller: Caller, talks: string[], jobs: string[]): Promise<Seen> =>
    withPrincipal(ctx.db, caller, async (tx) => {
      const ids = async (query: SQL) =>
        (await tx.execute<{ id: string }>(query)).map(({ id }) => id).sort();
      const found = await tx.execute<Job & { id: string }>(sql`
        select id, messages, notes, open_messages as "openMessages", open_notes as "openNotes"
          from agent_jobs where id = any (${uuids(jobs)})`);
      return {
        talks: await ids(sql`select id from agent_talks where id = any (${uuids(talks)})`),
        messages: await ids(
          sql`select id from agent_messages where talk_id = any (${uuids(talks)})`,
        ),
        jobs: Object.fromEntries([...found].map(({ id, ...job }) => [id, job])),
      };
    });
  /** A talk everybody may read, and one of a private session, both with A1. */
  const twoTalks = async () => {
    const { a1, b1 } = await cast();
    const p1 = await session(alice, { private: true });
    const open = [await ask(b1, a1), await send(a1, b1, 'In a minute')];
    const hidden = [await ask(p1, a1)];
    const talk = async (of: { id: string }[]) => (await talkOf(of[0] as { id: string })).id;
    return {
      a1,
      b1,
      p1,
      open: { talk: await talk(open), messages: open.map(({ id }) => id).sort() },
      hidden: { talk: await talk(hidden), messages: hidden.map(({ id }) => id) },
    };
  };

  it('every member reads a talk and its messages, but not those of a private session', async () => {
    const { a1, b1, p1, open, hidden } = await twoTalks();
    const talks = [open.talk, hidden.talk];
    const jobs = [a1.id, b1.id, p1.id];
    const forBob = await seenBy(bob, talks, jobs);
    expect(forBob).toMatchObject({ talks: [open.talk], messages: open.messages });
    expect(Object.keys(forBob.jobs).sort()).toEqual([a1.id, b1.id].sort());
    const { messages, openMessages } = forBob.jobs[a1.id] as Job;
    expect(messages - openMessages).toBe(hidden.messages.length);
    expect(openMessages).toBe(open.messages.length);

    const forAlice = await seenBy(alice, talks, jobs);
    expect(forAlice.talks).toEqual([...talks].sort());
    expect(forAlice.messages).toEqual([...open.messages, ...hidden.messages].sort());
    expect(Object.keys(forAlice.jobs).sort()).toEqual([...jobs].sort());
  });

  it('with an access rule nobody else reads what was not judged since, or what needs a key they lack', async () => {
    const { a1, b1, open } = await twoTalks();
    const jobs = [a1.id, b1.id];
    const nobodys = await rule([]);
    const bobs = await rule([bobId]);
    try {
      const nothing = { talks: [], messages: [], jobs: {} };
      expect(await seenBy(bob, [open.talk], jobs)).toEqual(nothing);
      expect(await seenBy(alice, [open.talk], jobs)).toMatchObject({
        talks: [open.talk],
        messages: open.messages,
        jobs: { [a1.id]: { messages: 3 }, [b1.id]: { messages: 2 } },
      });
      // Sent while a rule holds, and not judged: it opens nothing, and is in nobody's open count.
      const unjudged = await ask(await session(alice), a1);
      expect(await seenBy(bob, [(await talkOf(unjudged)).id], [])).toEqual(nothing);
      expect(await jobOf(a1)).toMatchObject({ messages: 4, openMessages: 2 });
      const [words] = await rows<{ readers: string[] }>(sql`
        select array(select w.lexeme from unnest(stems) w where w.lexeme like ' to %') as readers
          from agent_message_words where id = ${unjudged.id}`);
      expect(words?.readers).toEqual([` to ${aliceId}`]);

      const judged = async (keys: string[] | null) => {
        const set = sql`access_checked_at = now(), access_keys = ${keys && uuids(keys)}`;
        await rows(sql`update agent_messages set ${set} where talk_id = ${open.talk}`);
        await rows(sql`update agent_talks set ${set} where id = ${open.talk}`);
        await rows(sql`
          update agent_jobs set access_checked_at = now() where id = any (${uuids(jobs)})`);
      };
      const all = { talks: [open.talk], messages: open.messages };
      await judged(null);
      const forBob = await seenBy(bob, [open.talk], jobs);
      expect(forBob).toMatchObject(all);
      expect(Object.keys(forBob.jobs).sort()).toEqual([...jobs].sort());
      await judged([nobodys]);
      expect(await seenBy(bob, [open.talk], [])).toEqual(nothing);
      expect(await seenBy(alice, [open.talk], [])).toMatchObject(all);
      await judged([bobs]);
      expect(await seenBy(bob, [open.talk], [])).toMatchObject(all);
      await judged([bobs, nobodys]);
      expect(await seenBy(bob, [open.talk], [])).toEqual(nothing);
    } finally {
      await rows(sql`delete from access_rules where workspace_id = ${fx.kenso}`);
    }
  });

  const nothing = { talks: [], messages: [], jobs: {} };

  it.each(['before', 'after'])(
    'the same words to a teammate show them nothing of what was answered, with a rule switched on %s they went out',
    async (when) => {
      const { a1, b1, b2 } = await cast();
      const c1 = await session(bob);
      const text = 'The payroll test is red';
      if (when === 'before') await rule([]);
      const first = await send(a1, b1, text);
      const question = await ask(b1, a1, 'Which salary do I take?');
      const said = await answer(a1, question.ref, 'Dana starts at 95,000 EUR');
      const talk = (await where(first)).talkId as string;
      for (const message of [question, said]) expect((await where(message)).talkId).toBe(talk);
      /** What the check of a talk and its summary will write: the rule covers all but the first message. */
      const judge = async () => {
        const [row] = await rows<{ id: string }>(sql`select id from access_rules`);
        const covered = access({ keys: [row?.id as string] });
        await rows(sql`update agent_messages set ${covered} where talk_id = ${talk}`);
        await rows(sql`update agent_messages set ${access({})} where id = ${first.id}`);
        await rows(sql`update agent_talks set ${covered}, title_enc = '\\x00' where id = ${talk}`);
      };
      if (when === 'before') await judge();
      const copy = await judgedNote(a1, c1, {}, text);
      if (when === 'after') {
        await rule([]);
        await judge();
      }
      expect(await seenBy(bob, [talk], [])).toEqual({ ...nothing, messages: [first.id] });
      const { id: own, messages, people } = await talkOf(copy);
      expect({ messages, people }).toEqual({ messages: 1, people: [aliceId, bobId] });
      expect(await seenBy(bob, [own], [])).toEqual({
        ...nothing,
        talks: [own],
        messages: [copy.id],
      });
      expect((await seenBy(alice, [talk, own], [])).talks).toEqual([talk, own].sort());
      // It holds copies alone, so the next one finds it.
      expect((await where(await send(a1, b2, text))).talkId).toBe(own);
    },
  );

  it('a talk needs the keys of all its messages, also of a later one', async () => {
    const { a1, b1 } = await cast();
    const [bobs, nobodys] = [await rule([bobId]), await rule([])];
    const first = await judgedNote(b1, a1);
    const { id: talk } = await talkOf(first);
    const now = async () => {
      const [row] = await rows<{ keys: string[] | null }>(
        sql`select access_keys as keys from agent_talks where id = ${talk}`,
      );
      return { keys: row?.keys, forBob: (await seenBy(bob, [talk], [])).talks };
    };
    expect(await now()).toEqual({ keys: null, forBob: [talk] });
    for (const [keys, all, forBob] of [
      [[bobs], [bobs], [talk]],
      [null, [bobs], [talk]],
      [[nobodys], [bobs, nobodys], []],
      [[bobs], [bobs, nobodys], []],
      [null, [bobs, nobodys], []],
    ] as [string[] | null, string[], string[]][]) {
      const next = await judgedNote(a1, b1, { keys });
      expect((await where(next)).talkId).toBe(talk);
      const { keys: held, ...seen } = await now();
      expect({ held: held?.sort(), ...seen }).toEqual({ held: all.sort(), forBob });
    }
  });

  it('a talk is as checked as the least checked of its messages', async () => {
    await rule([]);
    const before = sql`now() - interval '1 hour'`; // before the rule
    const talks = async (...messages: Judged[]) => {
      const { a1, b1 } = await cast();
      const forBob: number[] = [];
      for (const judged of messages) {
        const { id } = await talkOf(await judgedNote(b1, a1, judged));
        forBob.push((await seenBy(bob, [id], [])).talks.length);
      }
      return forBob;
    };
    expect(await talks({}, {}, { at: null }, {})).toEqual([1, 1, 0, 0]);
    expect(await talks({}, { at: before }, {})).toEqual([1, 0, 0]);
    expect(await talks({ at: null }, {})).toEqual([0, 0]);

    // As a send leaves it, which asks nobody.
    const { a1, b1 } = await cast();
    const { id: talk } = await talkOf(await judgedNote(b1, a1));
    expect((await where(await send(a1, b1, 'Not judged'))).talkId).toBe(talk);
    expect(await seenBy(bob, [talk], [])).toMatchObject({ talks: [] });
  });

  it('a message that needs a key is in no count that everybody reads', async () => {
    const { a1, a11, b1 } = await cast();
    const key = await rule([bobId]);
    const jobs = [a1.id, b1.id];
    for (const to of [a1, b1]) await judgedNote(a11, to, { keys: [key] });
    const counted = { messages: 2, notes: 1, openMessages: 0, openNotes: 0 };
    expect(await jobOf(a1)).toEqual(counted);
    expect(await seenBy(bob, [], jobs)).toEqual(nothing);
    await judgedNote(a11, a1);
    const more = { messages: 3, notes: 2, openMessages: 1, openNotes: 1 };
    expect(await seenBy(bob, [], jobs)).toEqual({ ...nothing, jobs: { [a1.id]: more } });
  });

  it('jobs made while a rule is being switched on are hidden with it', async () => {
    const { a1, b1 } = await cast();
    const jobs = [a1.id, b1.id];
    let talk = '';
    await fx.admin.transaction(async (tx) => {
      await tx.execute(sql`
        insert into access_rules (workspace_id, sentence_enc, state, created_by, activated_at)
        values (${fx.kenso}, '\\x00', 'active', ${fx.adminId}, now())`);
      talk = (await talkOf(await send(b1, a1, 'At the same time'))).id;
      // Nobody else knows of the rule yet.
      expect(Object.keys((await seenBy(bob, [talk], jobs)).jobs)).toHaveLength(2);
    });
    expect(await seenBy(bob, [talk], jobs)).toEqual(nothing);
    expect(Object.keys((await seenBy(alice, [talk], jobs)).jobs)).toHaveLength(2);
  });

  // A talk with one note in it is the talk of its pair, and the one the same words to another job join.
  // So a copy for a teammate and a question of the first receiver can be on their way into it at once.
  describe('the same words to a teammate while something else is on its way into their talk', () => {
    /** The rows of these talks and jobs as they stand, and as counting their messages again gives them. */
    const recounted = async (talks: string[], jobs: string[]) => {
      const since = sql`(select max(activated_at) from access_rules
                          where workspace_id = ${fx.kenso} and state = 'active')`;
      const open = sql`(m.audience_id = m.workspace_id and m.access_keys is null
                        and coalesce(m.access_checked_at >= ${since}, ${since} is null))`;
      const sorted = (ids: SQL) => sql`array(select unnest(${ids}) order by 1)`;
      const jobsOf = sql`
        select distinct coalesce(s.job_id, s.root_id) as job
          from agent_messages x join agent_sessions s on s.id in (x.from_id, x.to_id, x.about_id)
         where x.talk_id = k.id`;
      const ofTalks = await rows<{ stored: Row; counted: Row }>(sql`
        select jsonb_build_object(
                 'id', k.id, 'messages', k.messages, 'unsummarized', k.unsummarized,
                 'first', k.first_at, 'last', k.last_at, 'asked', k.asked_at,
                 'jobs', ${sorted(sql`k.job_ids`)}, 'people', ${sorted(sql`k.person_ids`)},
                 'severalJobs', k.pair_low is null,
                 'keys', case when k.access_keys is not null then ${sorted(sql`k.access_keys`)} end,
                 'checked', k.access_checked_at, 'state', k.state, 'needs', k.needs_person_id,
                 'why', k.needs_why) as stored,
               (select jsonb_build_object(
                         'id', k.id, 'messages', count(*)::int, 'unsummarized', count(*)::int,
                         'first', min(m.created_at), 'last', max(m.created_at),
                         'asked', min(m.created_at)
                                    filter (where m.kind = 'question' and m.answered_at is null),
                         'jobs', array(select job from (${jobsOf}) j order by 1),
                         'people', array(select distinct p from agent_messages x,
                                                unnest(array[x.from_person_id, x.to_person_id]) p
                                          where x.talk_id = k.id order by 1),
                         'severalJobs', (select count(*) from (${jobsOf}) j) > 2,
                         -- With a rule on, a message to one's own agent is that person's until it is judged.
                         'keys', (select array_agg(distinct key order by key)
                                    from agent_messages x, unnest(x.access_keys) key where x.talk_id = k.id),
                         'checked', case when bool_and(m.access_checked_at is not null)
                                         then min(m.access_checked_at) end,
                         'state', 'open', 'needs', null::uuid, 'why', null::text)
                  from agent_messages m where m.talk_id = k.id) as counted
          from agent_talks k where k.id = any (${uuids(talks)}) order by k.id`);
      const ofJobs = await rows<{ stored: Row; counted: Row }>(sql`
        select jsonb_build_object(
                 'id', j.id, 'messages', j.messages, 'notes', j.notes, 'unsummarized', j.unsummarized,
                 'last', j.last_at, 'lastNote', j.last_note_at, 'open', j.open_messages,
                 'openNotes', j.open_notes, 'openLast', j.open_last_at,
                 'openLastNote', j.open_last_note_at) as stored,
               (select jsonb_build_object(
                         'id', j.id, 'messages', count(*)::int,
                         'notes', (count(*) filter (where m.talk_id is null))::int,
                         'unsummarized', count(*)::int, 'last', max(m.created_at),
                         'lastNote', max(m.created_at) filter (where m.talk_id is null),
                         'open', (count(*) filter (where ${open}))::int,
                         'openNotes', (count(*) filter (where ${open} and m.talk_id is null))::int,
                         'openLast', max(m.created_at) filter (where ${open}),
                         'openLastNote', max(m.created_at) filter (where ${open} and m.talk_id is null))
                  from agent_messages m
                 where exists (select 1 from agent_sessions s
                                where s.id in (m.from_id, m.to_id, m.about_id)
                                  and coalesce(s.job_id, s.root_id) = j.id)) as counted
          from agent_jobs j where j.id = any (${uuids(jobs)}) order by j.id`);
      // The words of a message are found under its talk, and under no other.
      const astray = await rows(sql`
        select coalesce(m.id, w.id) as id
          from agent_messages m full join agent_message_words w on w.id = m.id
         where (m.talk_id = any (${uuids(talks)}) or w.found_id = any (${uuids(talks)}))
           and (w.finds, w.found_id) is distinct from ('talk'::text, m.talk_id)`);
      const all = [...ofTalks, ...ofJobs];
      return {
        stored: all.map(({ stored }) => stored),
        counted: all.map(({ counted }) => counted),
        astray,
      };
    };
    /**
     * Who is in one of these talks with a message that is not theirs: neither from nor to them, and not
     * the words they got in it from the same session. Everybody in a talk reads its row, so: nobody.
     */
    const strangers = (talks: string[]) => {
      const words = (stems: SQL) =>
        sql`ts_delete(${stems}, array(select w.lexeme from unnest(${stems}) w where w.lexeme like ' to %'))`;
      return rows(sql`
        select k.id as talk, p as person, m.id as message
          from agent_talks k cross join unnest(k.person_ids) p
          join agent_messages m on m.talk_id = k.id
          join agent_message_words mw on mw.id = m.id
         where k.id = any (${uuids(talks)}) and p not in (m.from_person_id, m.to_person_id)
           and not exists (select 1 from agent_messages got join agent_message_words gw on gw.id = got.id
                            where got.talk_id = k.id and got.to_person_id = p and got.kind = 'note'
                              and got.from_id = m.from_id and m.kind = 'note'
                              and ${words(sql`gw.stems`)} = ${words(sql`mw.stems`)})`);
    };
    /** The oldest message of a talk, to read the talk again by. */
    const firstOf = async (talk: string): Promise<{ id: string }> => {
      const [row] = await rows<{ id: string }>(sql`
        select id from agent_messages where talk_id = ${talk} order by created_at, id limit 1`);
      return row as { id: string };
    };
    /** Which of these talks a search for a word finds, by the words of their messages. */
    const found = async (word: string, talks: string[]) =>
      (
        await rows<{ id: string }>(sql`
          select distinct found_id as id from agent_message_words
           where found_id = any (${uuids(talks)}) and stems @@ to_tsquery('english', ${word})`)
      )
        .map(({ id }) => id)
        .sort();

    it.each([
      ['the question', 'the API'],
      ['the question', 'the worker'],
      ['the copy', 'the API'],
      ['the copy', 'the worker'],
    ] as const)(
      'with %s counted first and the copy written by %s, the teammate is in no talk with the question',
      async (counted, by) => {
        const { a1, b1, b2 } = await cast();
        const c1 = await session(bob);
        const text = 'The payroll test is red';
        // The worker delivers what it judged, so a rule holds from the start. The API's copy is by hand.
        const before = by === 'the worker' ? await rule([]) : null;
        const first = await send(a1, b1, text);
        const talk = (await where(first)).talkId as string;
        const asks = 'Which salary do I take?';
        const copyTo = (to: Agent, hold?: () => Promise<void>) =>
          by === 'the worker'
            ? judgedNote(a1, to, {}, text, hold)
            : byHand(alice, { kind: 'note', from: a1, to, text }, hold);
        let question: { id: string; ref: string | null };
        let copy: { id: string };
        if (counted === 'the question') {
          // Placed and counted, and not committed: the copy is placed in the talk as everybody still
          // sees it, with one message, and counted when the question is in it.
          const asked = await heldOpen((hold) =>
            byHand(alice, { kind: 'question', from: b1, to: a1, text: asks }, hold),
          );
          const copied = copyTo(c1);
          await waitsFor(1, 'count_agent_message');
          asked.release();
          const { id } = await asked.done;
          [question, copy] = [{ id, ref: id }, await copied];
        } else {
          // The other way round: the question is placed in the talk of its pair, which the copy
          // makes a talk of three jobs before the question is counted.
          const copied = await heldOpen((hold) => copyTo(c1, hold));
          const asked = ask(b1, a1, asks);
          await waitsForTheLog(1);
          copied.release();
          [copy, question] = [await copied.done, await asked];
        }

        const [asked, copied] = [await talkOf(question), await talkOf(copy)];
        expect(asked.id).not.toBe(copied.id);
        // Whichever was counted first stays where the first note is. The other has a talk of its
        // own, as placing it would have made one.
        const stays = counted === 'the question';
        expect(stays ? asked.id : copied.id).toBe(talk);
        expect(asked).toMatchObject({
          messages: stays ? 2 : 1,
          people: [aliceId],
          jobs: stays ? [a1.id, b1.id] : [b1.id, a1.id],
          asked: true,
          state: 'open',
          crosses: true,
        });
        expect([asked.pairLow, asked.pairHigh]).toEqual([a1.id, b1.id].sort());
        expect(copied).toMatchObject({
          messages: stays ? 1 : 2,
          people: [aliceId, bobId],
          jobs: stays ? [a1.id, c1.id] : [a1.id, b1.id, c1.id],
          asked: false,
          state: 'open',
          crosses: true,
        });
        expect([copied.pairLow, copied.pairHigh]).toEqual(
          stays ? [a1.id, c1.id].sort() : [null, null],
        );
        const both = [asked.id, copied.id];
        const { stored, counted: again, astray } = await recounted(both, [a1.id, b1.id, c1.id]);
        expect(stored).toEqual(again);
        expect(astray).toEqual([]);
        expect(await strangers(both)).toEqual([]);
        expect(await found('salary', both)).toEqual([asked.id]);
        expect(await found('payroll', both)).toEqual(stays ? [...both].sort() : [copied.id]);

        // The answer follows its question, and the next copy the copies.
        const said = await answer(a1, question.ref, 'Dana starts at 95,000 EUR');
        expect((await where(said)).talkId).toBe(asked.id);
        expect((await where(await send(a1, b2, text))).talkId).toBe(copied.id);
        // What the check of a talk and its summary will write: the rule covers question and answer.
        const covered = access({ keys: [before ?? (await rule([]))] });
        await rows(sql`
          update agent_messages set ${covered} where id in (${question.id}, ${said.id})`);
        await rows(sql`
          update agent_talks set ${covered}, title_enc = '\\x00' where id = ${asked.id}`);
        expect(await seenBy(bob, both, [])).toEqual({
          ...nothing,
          talks: [copied.id],
          messages: [copy.id],
        });
        expect((await seenBy(alice, both, [])).talks).toEqual([...both].sort());
      },
    );

    it('a notice that is counted after the copy gets a talk between the two jobs it was written for', async () => {
      const { a1, b1 } = await cast();
      const c1 = await session(bob);
      const text = 'The payroll test is red';
      const file = { repo: 'acme-app', path: 'src/pay.ts' };
      await touchFile(ctx, alice, { ...file, session: a1.address });
      const talk = (await where(await send(a1, b1, text))).talkId as string;
      const copied = await heldOpen((hold) =>
        byHand(alice, { kind: 'note', from: a1, to: c1, text }, hold),
      );
      // One to each of the two, about the other one. They have no from_id, and both are placed as from B1.
      const noticed = touchFile(ctx, alice, { ...file, session: b1.address });
      await waitsForTheLog(1);
      copied.release();
      const copy = await copied.done;
      await noticed;
      expect((await where(copy)).talkId).toBe(talk);
      const notices = await rows<{ id: string; about: string }>(sql`
        select id, about_id as about from agent_messages
         where kind = 'notice' and to_id in (${a1.id}, ${b1.id}) order by about_id = ${a1.id}`);
      expect(notices.map(({ about }) => about)).toEqual([b1.id, a1.id]);
      const own: Talk[] = [];
      for (const [notice, jobs] of [
        [notices[0], [b1.id, a1.id]],
        [notices[1], [a1.id, b1.id]],
      ] as const) {
        const its = await talkOf(notice as { id: string });
        expect(its).toMatchObject({
          messages: 1,
          crosses: true,
          jobs,
          people: [aliceId],
          state: 'open',
        });
        expect([its.pairLow, its.pairHigh]).toEqual([a1.id, b1.id].sort());
        own.push(its);
      }
      const talks = [talk, ...own.map(({ id }) => id)];
      // Whatever leaves a talk has one of its own.
      expect(new Set(talks).size).toBe(3);
      const { stored, counted, astray } = await recounted(talks, [a1.id, b1.id, c1.id]);
      expect(stored).toEqual(counted);
      expect(astray).toEqual([]);
      expect(await strangers(talks)).toEqual([]);
      // They are talks of the pair now: what B1 writes next goes into one, and not to the copies.
      const next = await where(await send(b1, a1, 'Then I take that'));
      expect(talks.slice(1)).toContain(next.talkId);
    });

    /** A person's own word as the board's answer will write it: into the talk the person reads, which nothing places. */
    const wordInto = async (tx: Tx, talk: Pick<Talk, 'id' | 'audienceId'>, readers: Agent[]) => {
      const words = 'Take the one in the table';
      const written: { id: string }[] = [];
      for (const to of readers) {
        const id = randomUUID();
        const sealed = Buffer.from(await encryptField(tx, ctx, fx.kenso, TEXT_COLUMN, id, words));
        await tx.execute(sql`
          insert into agent_messages (id, workspace_id, kind, state, from_person_id, to_id,
                                      to_person_id, text_enc, ready_at, talk_id, audience_id, by_person)
          values (${id}, ${fx.kenso}, 'note', 'ready', message_person(), ${to.id}, ${to.personId},
                  ${sealed}, now(), ${talk.id}, ${talk.audienceId}, true)`);
        await countMessage(tx, id, words);
        written.push({ id });
      }
      return written;
    };

    it("a person's own word stays in the talk the person chose, and no copy joins it after that", async () => {
      const { a1, b1, b2 } = await cast();
      const c1 = await session(bob);
      const text = 'The payroll test is red';
      const first = await send(a1, b1, text);
      await byHand(alice, { kind: 'note', from: a1, to: c1, text });
      const talk = await talkOf(first);
      expect(talk).toMatchObject({ messages: 2, pairLow: null, people: [aliceId, bobId] });
      const [own] = await withPrincipal(ctx.db, fx.asA, (tx) => wordInto(tx, talk, [b1]));
      expect((await where(own as { id: string })).talkId).toBe(talk.id);
      expect(await talkOf(first)).toMatchObject({ messages: 3, pairLow: null });
      // The talk holds more than copies now, so the next copy starts one.
      const next = await talkOf(await send(a1, b2, text));
      expect(next.id).not.toBe(talk.id);
      expect(next).toMatchObject({ messages: 1, people: [aliceId] });
    });

    /** Whether copies of the same words find this talk, and whose they would be. */
    const hashOf = async (talk: string) => {
      const [row] = await rows<{ hashed: boolean; from: string | null }>(sql`
        select text_hash is not null as hashed, from_id as "from" from agent_talks where id = ${talk}`);
      return row;
    };

    it.each([
      ['the copy', 'note'],
      ['the other one', 'note'],
      ['the copy', 'question'],
      ['the other one', 'question'],
    ] as const)(
      'placed in one transaction with something else for the first receiver, %s counted first and that a %s: two talks',
      async (counted, kind) => {
        const { a1, b1 } = await cast();
        const c1 = await session(bob);
        const text = 'The payroll test is red';
        const talk = (await where(await send(a1, b1, text))).talkId as string;
        const other = { kind, from: a1, to: b1, text: 'Is it 95,000 EUR for Dana' } as const;
        const copy = { kind: 'note', from: a1, to: c1, text } as const;
        const [others, copies] = await withPrincipal(ctx.db, alice, async (tx) => {
          // All placed before the first is counted, as docs/agent-messages.md has it: both in the talk of one note.
          const placed = [await placedByHand(tx, other), await placedByHand(tx, copy)] as const;
          const order = counted === 'the copy' ? ([1, 0] as const) : ([0, 1] as const);
          for (const i of order) await countMessage(tx, placed[i], [other, copy][i]?.text);
          return placed.map((id) => ({ id }));
        });
        const [kept, sent] = [
          await talkOf(others as { id: string }),
          await talkOf(copies as { id: string }),
        ];
        expect(kept.id).not.toBe(sent.id);
        expect(counted === 'the copy' ? sent.id : kept.id).toBe(talk);
        expect(kept.people).toEqual([aliceId]);
        // A question counts as asked in its own talk alone, also when the copy was counted while
        // the question's row still named the first talk.
        expect([kept.asked, sent.asked]).toEqual([kind === 'question', false]);
        expect(sent).toMatchObject({
          messages: counted === 'the copy' ? 2 : 1,
          people: [aliceId, bobId],
        });
        // The copy's talk is found by the words, in both orders. The other one's never: its words
        // are not the ones the talk it came from is known by.
        expect(await hashOf(sent.id)).toEqual({ hashed: true, from: a1.id });
        if (counted === 'the copy')
          expect(await hashOf(kept.id)).toEqual({ hashed: false, from: a1.id });
        const {
          stored,
          counted: again,
          astray,
        } = await recounted([kept.id, sent.id], [a1.id, b1.id, c1.id]);
        expect(stored).toEqual(again);
        expect(astray).toEqual([]);
        expect(await strangers([kept.id, sent.id])).toEqual([]);
      },
    );

    it('a question that leaves a talk that waited for an answer leaves it as the copy alone would', async () => {
      const { a1, b1 } = await cast();
      const c1 = await session(bob);
      const text = 'The payroll test is red';
      const first = await send(a1, b1, text);
      const talk = (await where(first)).talkId as string;
      // What the board will write when a question waits too long, here with no question left in it.
      await rows(
        sql`update agent_talks set state = 'needs', needs_why = 'unanswered' where id = ${talk}`,
      );
      const [, question] = await withPrincipal(ctx.db, alice, async (tx) => {
        const copy = await placedByHand(tx, { kind: 'note', from: a1, to: c1, text });
        const asked = await placedByHand(tx, {
          kind: 'question',
          from: a1,
          to: b1,
          text: 'Which?',
        });
        // The copy's count sees the question in the talk, and leaves the talk waiting for its answer.
        await countMessage(tx, copy, text);
        await countMessage(tx, asked, 'Which?');
        return [copy, asked];
      });
      expect(await talkOf(first)).toMatchObject({ messages: 2, asked: false, state: 'open' });
      expect(await talkOf({ id: question as string })).toMatchObject({
        messages: 1,
        asked: true,
        state: 'open',
        people: [aliceId],
      });
    });

    /**
     * The talk of a pair with an open question, and one more on its way into it, held before its count.
     * Meanwhile an answer brings a third job, so that one will have to leave.
     */
    const leaving = async () => {
      const { a1, b1, b2 } = await cast();
      const before = await ask(b1, a1, 'Which rate do I take?');
      const other = await ask(b1, a1, 'And from when?');
      const talk = (await where(before)).talkId as string;
      const far = await session(alice, { inside: a1.client, agent: 'far', parent: b2.address });
      const text = 'Does it hold for the old invoices?';
      const asked = await heldOpen((hold) =>
        withPrincipal(ctx.db, alice, async (tx) => {
          const id = await placedByHand(tx, { kind: 'question', from: a1, to: b1, text });
          await hold();
          await countMessage(tx, id, text);
          return { id };
        }),
      );
      expect((await where(await answer(far, other.ref))).talkId).toBe(talk);
      expect(await talkOf(before)).toMatchObject({ messages: 3, pairLow: null, asked: true });
      return { a1, b1, before, talk, asked };
    };

    it('a question that leaves a talk brings none back there whose words are gone', async () => {
      const { before, talk, asked } = await leaving();
      // As message_text_expire leaves them (427-agent-message-expire.sql).
      await rows(sql`update agent_messages set text_enc = null where id = ${before.id}`);
      await rows(sql`update agent_talks set asked_at = null where id = ${talk}`);
      asked.release();
      expect(await talkOf(await asked.done)).toMatchObject({ messages: 1, asked: true });
      expect(await talkOf(before)).toMatchObject({ id: talk, messages: 3, asked: false });
    });

    it('a copy that was on its way while a person wrote into the talk takes the next copies along', async () => {
      const { a1, b1 } = await cast();
      const [c1, d1] = [await session(bob), await session(bob)];
      const text = 'The payroll test is red';
      const first = await send(a1, b1, text);
      const talk = await talkOf(first);
      const written = await heldOpen((hold) =>
        withPrincipal(ctx.db, fx.asA, async (tx) => {
          await wordInto(tx, talk, [a1, b1]);
          await hold();
        }),
      );
      // Placed in the talk of one note, as the person's words are not there yet. Its count waits for theirs.
      const copied = byHand(alice, { kind: 'note', from: a1, to: c1, text });
      await waitsFor(1, 'count_agent_message');
      written.release();
      await written.done;
      const own = await talkOf(await copied);
      expect(own.id).not.toBe(talk.id);
      expect(own).toMatchObject({ messages: 1, people: [aliceId, bobId] });
      expect(await hashOf(own.id)).toEqual({ hashed: true, from: a1.id });
      const next = await talkOf(await byHand(alice, { kind: 'note', from: a1, to: d1, text }));
      expect(next.id).toBe(own.id);
      expect(await talkOf(first)).toMatchObject({ messages: 3, people: [aliceId] });
      expect(await strangers([talk.id, own.id])).toEqual([]);
    });

    it('what a caller puts into a talk that is no copy for it gets a talk of its own', async () => {
      const { a1, b1, b2 } = await cast();
      const c1 = await session(bob);
      const text = 'The payroll test is red';
      /** A row with the talk its writer says, which no placing answered. */
      const put = (
        talk: string,
        row: { kind: MessageKind; from: Agent; to: Agent; replyTo?: string },
        words = text,
      ) =>
        withPrincipal(ctx.db, alice, async (tx) => {
          const id = randomUUID();
          const sealed = Buffer.from(await encryptField(tx, ctx, fx.kenso, TEXT_COLUMN, id, words));
          await tx.execute(sql`
            insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                        to_person_id, ref, reply_to, text_enc, ready_at, talk_id,
                                        audience_id)
            values (${id}, ${fx.kenso}, ${row.kind}, 'ready', ${row.from.id}, message_person(),
                    ${row.to.id}, ${row.to.personId}, ${row.kind === 'question' ? id : null},
                    ${row.replyTo ?? null}, ${sealed}, now(), ${talk}, ${fx.kenso})`);
          await countMessage(tx, id, words);
          return { id };
        });
      const one = await talkOf(await send(a1, b1, text));
      const asked = await talkOf(await ask(a1, b2));
      const before = [one, asked].map(({ id, messages, jobs }) => ({ id, messages, jobs }));
      const moved: Record<string, string> = {};
      // Each brings a job the talk has not, as a copy does: a question, a note of another session,
      // and a note of the session that started a talk no words are known by.
      for (const [what, talk, row] of [
        ['a question', one.id, { kind: 'question', from: a1, to: c1 }],
        ['a note of the receiver', one.id, { kind: 'note', from: b1, to: c1 }],
        ['a note into a talk with no hash', asked.id, { kind: 'note', from: a1, to: c1 }],
      ] as const) {
        const own = await talkOf(await put(talk, row));
        expect(own.id, what).not.toBe(talk);
        expect(own, what).toMatchObject({ messages: 1, people: [aliceId, bobId] });
        expect((await hashOf(own.id))?.hashed, what).toBe(false);
        moved[what] = own.id;
      }
      for (const { id, messages, jobs } of before) {
        expect(await talkOf(await firstOf(id))).toMatchObject({ messages, jobs });
      }
      // An answer stays with its question, and with no other talk: here in one of copies, where
      // its writer put it, while its question is in the talk of B2 and A1.
      await byHand(alice, { kind: 'note', from: a1, to: c1, text });
      const wide = await talkOf(await firstOf(one.id));
      expect(wide).toMatchObject({ messages: 2, pairLow: null });
      const question = await ask(b2, a1, 'And for the others?');
      const said = await put(
        wide.id,
        { kind: 'answer', from: a1, to: b1, replyTo: question.id },
        'The same',
      );
      expect((await where(said)).talkId).not.toBe(wide.id);
      expect(await talkOf(await firstOf(wide.id))).toMatchObject({
        messages: 2,
        people: [aliceId, bobId],
      });
      expect(await strangers([wide.id, asked.id, ...Object.values(moved)])).toEqual([]);
    });

    it("no copy joins a talk that a person's own word started", async () => {
      const { a1, b1 } = await cast();
      const c1 = await session(bob);
      const text = 'Take 95,000 EUR for Dana';
      // Placed as from B1, so the talk would be found by these words from B1.
      const word = await byHand(fx.asA, { kind: 'note', from: b1, to: a1, text, byPerson: true });
      const own = await talkOf(word);
      const copy = await talkOf(await byHand(alice, { kind: 'note', from: b1, to: c1, text }));
      expect(copy.id).not.toBe(own.id);
      expect(await talkOf(word)).toMatchObject({ messages: 1, people: [aliceId] });
      expect(await strangers([own.id, copy.id])).toEqual([]);
    });

    it('200 times with nothing held and five sends at once: nobody is in a talk with more than the words they got, and every row is as counted again', async () => {
      const rounds = 200;
      const [c1, c2] = [await session(bob), await session(bob)];
      // Two new jobs of Alice's for each round, and a sub-agent in the second: no talk is live between them.
      const made = await rows<{ n: number; side: string; id: string; address: string }>(sql`
        insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                    job_id, harness, client_session)
        select id, ${fx.kenso}, side || 'race' || n, ${alice.principalId}, ${aliceId}, id, id, 'gemini', id
          from (select gen_random_uuid() as id, n, side
                  from generate_series(1, ${rounds}) n, unnest(array['a', 'b']) side) x
        returning substr(address, 6)::int as n, left(address, 1) as side, id, address`);
      const helpers = await rows<{ n: number; id: string; address: string; jobId: string }>(sql`
        insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                    parent_id, job_id, harness, client_session, client_agent)
        select gen_random_uuid(), workspace_id, address || '.1', principal_id, person_id, id, id, id,
               harness, client_session, 'helper'
          from agent_sessions where harness = 'gemini' and address like 'brace%'
        returning substr(address, 6, length(address) - 7)::int as n, id, address, job_id as "jobId"`);
      const agentOf = (row: { id: string; address: string; jobId?: string }): Agent => ({
        id: row.id,
        jobId: row.jobId ?? row.id,
        personId: aliceId,
        address: row.address,
        by: alice,
      });
      const round = (n: number) => {
        const of = (side: string) =>
          agentOf(
            made.find((row) => row.n === n && row.side === side) as { id: string; address: string },
          );
        return {
          a: of('a'),
          b: of('b'),
          helper: agentOf(helpers.find((row) => row.n === n) as { id: string; address: string }),
        };
      };
      // The others start at some moment while the question is being sent, so on a fast machine and on
      // a slow one some are counted before it and some after. `took`: what a question took lately, in ms.
      let took = 20;
      const soon = <T>(run: () => Promise<T>) =>
        new Promise((resolve) => setTimeout(resolve, Math.random() * took * 1.2)).then(run);

      const sent: Record<'first' | 'question' | 'note' | 'more' | 'copy' | 'other', string>[] = [];
      for (let n = 1; n <= rounds; n += 1) {
        const { a, b, helper } = round(n);
        const text = `Round ${n}: the payroll test is red`;
        const first = await send(a, b, text);
        const started = performance.now();
        const [question, note, more, copy, other] = await Promise.all([
          ask(b, a, 'Which salary do I take?').finally(() => {
            took = (4 * took + performance.now() - started) / 5;
          }),
          soon(() => send(helper, a, 'I look at the salary table')),
          soon(() => send(a, b, 'Dana starts at 95,000 EUR')),
          soon(() => byHand(alice, { kind: 'note', from: a, to: c1, text })),
          soon(() => byHand(alice, { kind: 'note', from: a, to: c2, text })),
        ]);
        sent.push({
          first: first.id,
          question: question.id,
          note: note.id,
          more: more.id,
          copy: copy.id,
          other: other.id,
        });
      }

      const talks = (
        await rows<{ id: string }>(
          sql`select id from agent_talks where job_ids && ${uuids(made.map(({ id }) => id))}`,
        )
      ).map(({ id }) => id);
      expect(await strangers(talks)).toEqual([]);
      const { stored, counted, astray } = await recounted(talks, [
        ...made.map(({ id }) => id),
        c1.id,
        c2.id,
      ]);
      expect(stored).toHaveLength(talks.length + 2 * rounds + 2);
      expect(stored).toEqual(counted);
      expect(astray).toEqual([]);

      const talkOfEach = new Map(
        (
          await rows<{ id: string; talk: string }>(sql`
            select id, talk_id as talk from agent_messages
             where id = any (${uuids(sent.flatMap((ids) => Object.values(ids)))})`)
        ).map(({ id, talk }) => [id, talk]),
      );
      const stayed = { question: 0, copies: 0 };
      for (const { first, question, note, more, copy, other } of sent) {
        const talk = (id: string) => talkOfEach.get(id);
        // Both copies went out alone, so they share a talk, wherever the race put them.
        expect(talk(other)).toBe(talk(copy));
        for (const id of [question, note, more]) expect(talk(id)).not.toBe(talk(copy));
        if (talk(question) === talk(first)) stayed.question += 1;
        if (talk(copy) === talk(first)) stayed.copies += 1;
      }
      // The race went both ways: sometimes the question kept the first note's talk, sometimes the copies.
      expect(stayed.question).toBeGreaterThan(0);
      expect(stayed.copies).toBeGreaterThan(0);
    }, 180_000);

    it('to several agents they are one talk still when nothing else is in it, one after the other or at once', async () => {
      const { a1, b1, b2 } = await cast();
      const [c1, c2, b3] = [await session(bob), await session(bob), await session(alice)];
      const copyTo = (to: Agent, text: string) =>
        to.personId === aliceId
          ? send(a1, to, text)
          : byHand(alice, { kind: 'note', from: a1, to, text });
      const receivers = [b1, c1, b2, c2];
      const shared: string[] = [];
      for (const [how, text] of [
        ['one after the other', 'The deploy is at five'],
        ['at once', 'The deploy moved to six'],
      ] as const) {
        const sent: { id: string }[] = [];
        if (how === 'at once') {
          sent.push(...(await Promise.all(receivers.map((to) => copyTo(to, text)))));
        } else {
          for (const to of receivers) sent.push(await copyTo(to, text));
        }
        const talk = await talkOf(sent[0] as { id: string });
        for (const copy of sent) expect((await where(copy)).talkId, how).toBe(talk.id);
        expect(talk, how).toMatchObject({
          messages: 4,
          crosses: true,
          pairLow: null,
          pairHigh: null,
        });
        expect(talk.jobs[0], how).toBe(a1.id);
        expect([...talk.jobs].sort(), how).toEqual([a1, ...receivers].map(({ id }) => id).sort());
        expect([...talk.people].sort(), how).toEqual([aliceId, bobId].sort());
        shared.push(talk.id);
      }
      expect(new Set(shared).size).toBe(2);

      // A receiver that writes back starts the talk of its pair. The copies stay alone.
      const back = await talkOf(await ask(b1, a1, 'At six today?'));
      expect(shared).not.toContain(back.id);
      expect(back).toMatchObject({ messages: 1, people: [aliceId], jobs: [b1.id, a1.id] });
      // A talk of copies holds one for each job. A second one for a job starts the next talk of
      // copies, and the copies after it go there.
      const second = await talkOf(await send(a1, b2, 'The deploy moved to six'));
      expect([...shared, back.id]).not.toContain(second.id);
      expect(second).toMatchObject({ messages: 1, jobs: [a1.id, b2.id] });
      expect((await where(await send(a1, b3, 'The deploy moved to six'))).talkId).toBe(second.id);
      const [, last] = shared;
      const [row] = await rows<{ messages: number }>(
        sql`select messages from agent_talks where id = ${last}`,
      );
      expect(row?.messages).toBe(4);
    });
  });
});
