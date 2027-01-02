// DEV-33783: ids in, and everything an answer of the message board shows of them out, as the caller.
// The rows are made by real sends. What a model writes about them later is written here by hand.
import { randomUUID } from 'node:crypto';
import {
  type Caller,
  closeDb,
  createDb,
  type Tx,
  withPrincipal,
  withWorkspaceWorker,
} from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import type { Ctx } from '../../src/index.ts';
import {
  type BoardPart,
  boardParts,
  countMessage,
  type MessageKind,
  names,
  placeMessage,
  putSession,
  type SessionInput,
  type Shown,
  sendMessage,
  showBoard,
  TEXT_COLUMN,
  type Wanted,
} from '../../src/messages/index.ts';
import { type LoopFixture, loopFixture, recordingDb } from '../loop/helpers.ts';

/** A session as a test names it. `by` is the caller that registered it. */
type Agent = { id: string; jobId: string; personId: string; address: string; by: Caller };
type Row = Record<string, unknown>;

let fx: LoopFixture;
let ctx: Ctx; // as the API
let alice: Caller; // Alice's agent
let bob: Caller; // Bob's

const rows = async <T extends Row = Row>(query: ReturnType<typeof sql>): Promise<T[]> =>
  [...(await fx.admin.execute(query))] as T[];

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
const send = async (from: Agent, to: Agent, text: string, needsReply = false): Promise<string> => {
  const [sent] = await sendMessage(ctx, from.by, {
    from: from.address,
    to: to.address,
    text,
    needsReply,
  });
  return sent?.id as string;
};
type ByHand = { kind?: MessageKind; from: Agent; to: Agent; text: string; byPerson?: boolean };
/** A message by hand: to a teammate's agent, a notice (the worker's to write), a person's own words. */
const byHand = (message: ByHand): Promise<string> => {
  const write = async (tx: Tx): Promise<string> => {
    const { kind = 'note', from, to, text, byPerson = false } = message;
    const id = randomUUID();
    const sealed = Buffer.from(await encryptField(tx, ctx, fx.kenso, TEXT_COLUMN, id, text));
    const at = await placeMessage(tx, ctx, fx.kenso, { from, to, kind, questionId: null, text });
    const notice = kind === 'notice';
    await tx.execute(sql`
      insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, about_id, text_enc, ready_at, talk_id, job_id,
                                  audience_id, by_person)
      values (${id}, ${fx.kenso}, ${kind}, 'ready', ${notice || byPerson ? null : from.id},
              ${byPerson ? fx.a : from.personId}, ${to.id}, ${to.personId}, ${notice ? from.id : null}, ${sealed},
              now(), ${at.talkId}, ${at.jobId}, ${at.audienceId}, ${byPerson})`);
    await countMessage(tx, id, text);
    return id;
  };
  return message.kind === 'notice'
    ? withWorkspaceWorker(fx.worker, fx.kenso, write)
    : withPrincipal(ctx.db, message.byPerson ? fx.asA : message.from.by, write);
};
const talkOf = async (message: string): Promise<string> => {
  const [row] = await rows<{ id: string }>(
    sql`select talk_id as id from agent_messages where id = ${message}`,
  );
  return row?.id as string;
};
/** One value as a model would leave it: sealed for its row and its column. */
const write = (column: string, id: string, text: string) =>
  fx.admin.transaction(async (tx) => {
    const [table, name] = column.split('.') as [string, string];
    const sealed = Buffer.from(await encryptField(tx, ctx, fx.kenso, column, id, text));
    await tx.execute(sql`
      update ${sql.identifier(table)} set ${sql.identifier(name)} = ${sealed} where id = ${id}`);
  });
/** What a person did with a talk, each at so many seconds after its last message. */
const mark = (
  who: string,
  talk: string,
  at: { done?: number; starred?: number; read?: number },
) => {
  const time = (s?: number) =>
    s === undefined ? sql`null::timestamptz` : sql`last_at + make_interval(secs => ${s})`;
  return rows(sql`
    insert into agent_talk_marks (workspace_id, person_id, talk_id, done_at, starred_at, read_at)
    select workspace_id, ${who}::uuid, id, ${time(at.done)}, ${time(at.starred)}, ${time(at.read)}
      from agent_talks where id = ${talk}
    on conflict (person_id, talk_id) do update
      set done_at = excluded.done_at, starred_at = excluded.starred_at, read_at = excluded.read_at`);
};
const show = (by: Caller, wanted: Wanted): Promise<Shown> =>
  withPrincipal(ctx.db, by, (tx) => showBoard(tx, ctx, by, wanted));
/** The same, with every statement it sent. The one of withPrincipal is not among them. */
const recorded = async (by: Caller, wanted: Wanted) => {
  const { db, statements } = recordingDb(ctx.db, { selects: true });
  const shown = await withPrincipal(db, by, (tx) => showBoard(tx, ctx, by, wanted));
  return { shown, statements: statements.map((s) => s.sql).filter((s) => !/set_config/.test(s)) };
};
const nothing: Shown = {
  talks: new Map(),
  jobs: new Map(),
  messages: new Map(),
  agents: new Map(),
  people: new Map(),
  summaries: new Map(),
  counts: new Map(),
};

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  ctx = { ...fx.ctx, db: createDb(fx.database.appUrl, { max: 4 }) };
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

describe('a talk', () => {
  it('shows what a model wrote about it, and names its jobs and their people', async () => {
    const a = await session(alice, { task: 'Fix the login test' });
    const b = await session(alice, { task: 'Send the invoices' });
    const talk = await talkOf(await send(a, b, 'Is the rate net?\nOr gross?', true));
    await write('agent_talks.title_enc', talk, 'The rate is net');
    await write('agent_talks.detail_enc', talk, 'Both use the table in billing.ts.');
    const shown = await show(alice, { talks: [talk] });
    const [row] = await rows<{ first: string; last: string; state: string }>(sql`
      select first_at as first, last_at as last, state_at as state from agent_talks
       where id = ${talk}`);
    const iso = (time = '') => new Date(time).toISOString();
    expect([...shown.talks.values()]).toEqual([
      {
        id: talk,
        state: 'open',
        stateAt: iso(row?.state),
        title: 'The rate is net',
        detail: 'Both use the table in billing.ts.',
        jobs: [a.id, b.id],
        messages: 1,
        firstAt: iso(row?.first),
        lastAt: iso(row?.last),
        ask: null,
        starred: false,
        unread: true,
        done: false,
      },
    ]);
    const { people, jobs } = names(shown);
    expect(people).toEqual([{ id: fx.a, name: 'a@test', me: true }]);
    expect(jobs.map(({ id }) => id).sort()).toEqual([a.id, b.id].sort());
    // Only a talk was asked for: its jobs come as names, and its first message not at all.
    for (const kind of ['messages', 'agents', 'summaries', 'counts'] as const) {
      expect(shown[kind].size).toBe(0);
    }
  });

  it('without a summary is called by the first line of its first message', async () => {
    const titleOf = async (text: string, change?: (message: string) => Promise<unknown>) => {
      const [a, b] = [await session(alice), await session(alice)];
      const message = await send(a, b, text);
      await send(b, a, 'A later one');
      await change?.(message);
      const talk = await talkOf(message);
      return (await show(alice, { talks: [talk] })).talks.get(talk)?.title;
    };
    expect(await titleOf('\n  The login test is red \r\nSince Monday')).toBe(
      'The login test is red',
    );
    const long = 'rounding '.repeat(34).trim();
    expect(long.length).toBeGreaterThan(300);
    const cut = (await titleOf(long)) as string;
    expect(cut).toMatch(/^(rounding )+rounding\.\.\.$/);
    expect(cut.length).toBeLessThanOrEqual(120);
    expect(cut.length).toBeGreaterThan(110);
    // No space to cut at, and never half of an emoji.
    expect(await titleOf('x'.repeat(300))).toBe(`${'x'.repeat(117)}...`);
    expect(await titleOf(`${'x'.repeat(116)}${'\u{1F600}'.repeat(9)}`)).toBe(
      `${'x'.repeat(116)}...`,
    );
    expect(await titleOf('y'.repeat(120))).toBe('y'.repeat(120));
    const deleted = await titleOf('Gone', (id) =>
      rows(sql`update agent_messages set text_enc = null where id = ${id}`),
    );
    expect(deleted).toBeNull();
  });

  it("has the reader's own marks, and nobody else's", async () => {
    const [a, b] = [await session(alice), await session(alice)];
    const talk = await talkOf(await send(a, b, 'Which one?', true));
    const marks = async (by = alice) => {
      const { starred, unread, done } = (await show(by, { talks: [talk] })).talks.get(talk) ?? {};
      return { starred, unread, done };
    };
    const none = { starred: false, unread: true, done: false };
    await mark(fx.b, talk, { done: 0, starred: 0, read: 0 });
    expect(await marks()).toEqual(none);
    expect(await marks(bob)).toEqual({ starred: true, unread: false, done: true });
    // A person and their agent are one reader.
    expect(await marks(fx.asB)).toEqual({ starred: true, unread: false, done: true });
    await mark(fx.a, talk, { read: -1 });
    expect(await marks()).toEqual(none);
    await mark(fx.a, talk, { read: 0 });
    expect(await marks()).toEqual({ ...none, unread: false });
    await mark(fx.a, talk, { done: -1 });
    expect(await marks()).toEqual(none);
    await mark(fx.a, talk, { done: 1 });
    expect(await marks()).toEqual({ ...none, done: true });
    await mark(fx.a, talk, { starred: -60 });
    expect(await marks()).toEqual({ ...none, starred: true });
  });
});

describe('a job', () => {
  it('has a name with and without a label, and its agents have theirs', async () => {
    const lead = await session(alice, { task: 'Fix the login test on main' });
    const inside = { inside: lead.client };
    const helper = await session(alice, {
      ...inside,
      agent: 'h1',
      task: 'Read the old test first',
    });
    const silent = await session(alice, { ...inside, agent: 'h2' });
    const note = await send(helper, lead, 'The clock is mocked');
    const look = async () => {
      const shown = await show(alice, { messages: [note], agents: [silent.id] });
      const { label, title, now } = shown.jobs.get(lead.id) ?? {};
      return {
        label,
        title,
        now,
        names: [lead, helper, silent].map((s) => shown.agents.get(s.id)),
      };
    };
    const agent = (of: Agent, name: string) => ({
      id: of.id,
      address: of.address,
      name,
      lead: of.id === lead.id,
      job: lead.id,
    });
    expect(await look()).toEqual({
      label: 'Fix the login',
      title: 'Fix the login test on main',
      now: null,
      names: [
        agent(lead, 'Fix the login lead'),
        agent(helper, 'Read the old test'),
        agent(silent, silent.address),
      ],
    });
    await write('agent_jobs.label_enc', lead.id, 'Login');
    await write('agent_jobs.title_enc', lead.id, 'The login test is green again');
    await write('agent_jobs.now_enc', lead.id, 'Waits for review');
    expect(await look()).toEqual({
      label: 'Login',
      title: 'The login test is green again',
      now: 'Waits for review',
      names: [
        agent(lead, 'Login lead'),
        agent(helper, 'Read the old test'),
        agent(silent, silent.address),
      ],
    });
    // A helper that never wrote counts.
    expect((await show(alice, { jobs: [lead.id] })).jobs.get(lead.id)?.helpers).toBe(2);

    const bare = await session(alice);
    await send(bare, lead, 'Hello');
    const shown = await show(alice, { jobs: [bare.id], agents: [bare.id] });
    expect(shown.jobs.get(bare.id)).toMatchObject({ label: bare.address, title: null, helpers: 0 });
    expect(shown.agents.get(bare.id)?.name).toBe(`${bare.address} lead`);
  });

  it('runs until its session ended, or was not seen for 11 minutes', async () => {
    const [a, b] = [await session(alice), await session(alice)];
    await send(a, b, 'Hello');
    const job = async () => (await show(alice, { jobs: [a.id] })).jobs.get(a.id);
    expect(await job()).toMatchObject({ state: 'running', endedAt: null, person: fx.a });
    const seen = '2026-12-01T10:00:00.000Z';
    await rows(sql`update agent_sessions set seen_at = ${seen} where id = ${a.id}`);
    expect(await job()).toMatchObject({ state: 'done', endedAt: seen });
    const ended = '2026-12-01T10:05:00.000Z';
    await rows(sql`
      update agent_sessions set state = 'ended', ended_at = ${ended}, seen_at = now(),
                                started_at = ${seen} where id = ${a.id}`);
    expect(await job()).toMatchObject({ state: 'done', startedAt: seen, endedAt: ended });
  });
});

describe("somebody else's job", () => {
  it('shows its open part alone, and its own person all of it', async () => {
    const lead = await session(alice, { task: 'Fix the login test on main' });
    const inside = { inside: lead.client };
    const open = await session(alice, { ...inside, agent: 'open' });
    const hidden = await session(alice, { ...inside, agent: 'hidden', private: true });
    const other = await session(alice);
    await send(open, lead, 'The tests pass');
    await send(lead, other, 'Which rate?', true);
    const lastOpen = await send(open, lead, 'And the build');
    const secret = await send(hidden, lead, 'A private note');
    const parts: BoardPart[] = [{ text: 'It is ' }, { text: 'green', job: other.id }];
    await write('agent_jobs.label_enc', lead.id, 'Login');
    await write('agent_jobs.summary_enc', lead.id, boardParts.seal(parts));
    await rows(sql`update agent_jobs set summary_messages = 4 where id = ${lead.id}`);
    const at = async (id: string) => {
      const [row] = await rows<{ at: string }>(
        sql`select created_at as at from agent_messages where id = ${id}`,
      );
      return new Date(row?.at as string).toISOString();
    };

    const hers = await show(alice, { jobs: [lead.id] });
    expect(hers.jobs.get(lead.id)).toMatchObject({
      label: 'Login',
      helpers: 2,
      lastAt: await at(secret),
    });
    expect(hers.summaries.get(lead.id)).toEqual({ parts, messages: 4 });
    expect(hers.counts.get(lead.id)).toEqual({
      messages: 4,
      notes: 3,
      lastNoteAt: await at(secret),
    });

    const his = await show(bob, { jobs: [lead.id] });
    expect(his.jobs.get(lead.id)).toMatchObject({
      label: 'Fix the login',
      title: 'Fix the login test on main',
      person: fx.a,
      helpers: 1,
      lastAt: await at(lastOpen),
    });
    expect(his.people.get(fx.a)).toEqual({ id: fx.a, name: 'a@test', me: false });
    expect(his.summaries.get(lead.id)).toEqual({ parts: [], messages: null });
    expect(his.counts.get(lead.id)).toEqual({
      messages: 3,
      notes: 2,
      lastNoteAt: await at(lastOpen),
    });
    // What an agent he may not see wrote, and that agent.
    const missing = await show(bob, { messages: [secret], agents: [hidden.id] });
    expect(missing).toEqual(nothing);

    await rows(sql`update agent_jobs set summary_open = true where id = ${lead.id}`);
    const told = await show(bob, { jobs: [lead.id] });
    expect(told.jobs.get(lead.id)?.label).toBe('Login');
    expect(told.summaries.get(lead.id)).toEqual({ parts, messages: 4 });
    expect(told.counts).toEqual(his.counts);

    // A job that only a talk named comes without its summary and its numbers.
    const [talk] = await rows<{ id: string }>(
      sql`select id from agent_talks where ${lead.id}::uuid = any(job_ids)`,
    );
    const named = await show(alice, { talks: [talk?.id as string], jobs: [other.id] });
    expect([...named.jobs.keys()].sort()).toEqual([lead.id, other.id].sort());
    expect([...named.summaries.keys()]).toEqual([other.id]);
    expect([...named.counts.keys()]).toEqual([other.id]);
  });

  it('is "A job" when its session turned private, and one that it started wrote what is open', async () => {
    const lead = await session(alice, { task: 'The secret plan' });
    // What the private session wrote itself went with it (board-hidden.test.ts).
    const next = await session(alice, { parent: lead.address });
    const his = await session(bob);
    const note = await byHand({ from: next, to: his, text: 'You own billing.ts?' });
    await session(alice, { inside: lead.client, private: true });
    const shown = await show(bob, { messages: [note], agents: [lead.id], jobs: [lead.id] });
    const job = shown.jobs.get(lead.id);
    expect(job).toMatchObject({ label: 'A job', title: null, state: 'running', endedAt: null });
    expect(job?.startedAt).toBe(job?.lastAt);
    expect([...shown.agents.keys()].sort()).toEqual([his.id, next.id].sort());
    expect(JSON.stringify([...shown.jobs, ...shown.agents])).not.toContain('secret');
    await rows(sql`
      update agent_jobs set open_last_at = now() - interval '12 minutes' where id = ${lead.id}`);
    expect((await show(bob, { jobs: [lead.id] })).jobs.get(lead.id)).toMatchObject({
      state: 'done',
      endedAt: null,
    });
    expect((await show(alice, { jobs: [lead.id] })).jobs.get(lead.id)).toMatchObject({
      label: 'The secret plan',
      state: 'running',
    });
  });
});

describe('a message', () => {
  it('says who wrote it: an agent, One Brain or a person', async () => {
    const [a, b] = [await session(alice), await session(alice)];
    const note = await send(a, b, 'The rate is net\nas in the table');
    const notice = await byHand({ kind: 'notice', from: a, to: b, text: 'You both changed x.ts' });
    const words = await byHand({ from: a, to: b, text: 'Take net', byPerson: true });
    const gone = await send(b, a, 'Delete me');
    await rows(sql`update agent_messages set text_enc = null where id = ${gone}`);
    const { messages, agents, people } = await show(bob, {
      messages: [note, notice, words, gone, note],
    });
    const of = (id: string) => {
      const { at, ...rest } = messages.get(id) ?? {};
      expect(at).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
      return rest;
    };
    const plain = { kind: 'note', from: null, person: null, to: [b.id] };
    expect(of(note)).toEqual({
      ...plain,
      id: note,
      from: a.id,
      text: 'The rate is net\nas in the table',
    });
    expect(of(notice)).toEqual({
      ...plain,
      id: notice,
      kind: 'notice',
      text: 'You both changed x.ts',
    });
    expect(of(words)).toEqual({ ...plain, id: words, person: fx.a, text: 'Take net' });
    expect(of(gone)).toEqual({ ...plain, id: gone, from: b.id, to: [a.id], text: null });
    expect(messages.size).toBe(4);
    expect([...agents.keys()].sort()).toEqual([a.id, b.id].sort());
    expect([...people.keys()]).toEqual([fx.a]);
  });
});

describe('what the caller may not read, or is not there', () => {
  it('is missing, without an error', async () => {
    const [p, a] = [await session(alice, { private: true }), await session(alice)];
    const message = await send(p, a, 'A private question', true);
    const talk = await talkOf(message);
    const theirs = randomUUID(); // a job of another workspace, open to all of it
    await rows(sql`
      insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                  job_id, harness, client_session)
      values (${theirs}, ${fx.other}, 'zzzz', ${fx.a}, ${fx.a}, ${theirs}, ${theirs}, 'codex', 'x')`);
    await rows(sql`
      insert into agent_jobs (id, workspace_id, person_id, messages, open_messages, open_last_at)
      values (${theirs}, ${fx.other}, ${fx.a}, 1, 1, now())`);
    const none = randomUUID();
    const wanted: Wanted = {
      talks: [talk, none],
      jobs: [p.id, theirs, none],
      messages: [message, none],
      agents: [p.id, theirs, none],
    };
    expect(await show(bob, wanted)).toEqual(nothing);
    const hers = await show(alice, wanted);
    expect([...hers.talks.keys(), ...hers.messages.keys()]).toEqual([talk, message]);
    expect([...hers.jobs.keys(), ...hers.agents.keys()].sort()).toEqual(
      [p.id, a.id, p.id, a.id].sort(),
    );
    // A session that never wrote has no job on the board to open. An agent of it still names one.
    const quiet = await session(alice, { task: 'Only looks around here' });
    expect(await show(bob, { jobs: [quiet.id] })).toEqual(nothing);
    const shown = await show(bob, { agents: [quiet.id], jobs: [quiet.id] });
    expect(shown.jobs.get(quiet.id)).toMatchObject({ label: 'Only looks around', person: fx.a });
    expect([shown.summaries.size, shown.counts.size]).toEqual([0, 0]);
    expect(shown.agents.get(quiet.id)).toMatchObject({
      name: 'Only looks around lead',
      lead: true,
    });
  });

  it('costs nothing when nothing is asked for', async () => {
    for (const wanted of [{}, { talks: [], jobs: [], messages: [], agents: [] }]) {
      expect(await recorded(alice, wanted)).toEqual({ shown: nothing, statements: [] });
    }
  });
});

describe('what it costs, in a workspace with 20,000 messages', () => {
  const TABLES = [
    'agent_talks',
    'agent_jobs',
    'agent_messages',
    'agent_sessions',
    'agent_talk_marks',
    'agent_talk_jobs',
    'principals',
  ];
  let talks: string[]; // 60, in 40 jobs with 5 helpers each

  // 400 jobs, 3,000 talks of 6 messages and 2,000 routine notes. The talks go in groups of 60, each
  // group between 40 jobs. Alice marked every fourth.
  beforeAll(async () => {
    const top = (job: ReturnType<typeof sql>) => sql`md5('bulk job ' || ${job})::uuid`;
    const first = sql`(k / 60 % 10) * 40 + k % 40`;
    const second = sql`(k / 60 % 10) * 40 + (k + 1 + k % 60 / 40) % 40`;
    await rows(sql`
      insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                  parent_id, job_id, harness, client_session, client_agent)
      select case h when 0 then top else md5(top::text || h)::uuid end, ${fx.kenso},
             'bulk' || j || case h when 0 then '' else '.' || h end, ${alice.principalId}, ${fx.a},
             top, case when h > 0 then top end, top, 'claude-code', 'bulk ' || j,
             case h when 0 then '' else 'helper ' || h end
        from (select j, ${top(sql`j`)} as top from generate_series(0, 399) j) jobs,
             generate_series(0, 5) h`);
    await rows(sql`
      insert into agent_jobs (id, workspace_id, person_id, messages, open_messages, open_last_at)
      select ${top(sql`j`)}, ${fx.kenso}, ${fx.a}, 95, 95, now() from generate_series(0, 399) j`);
    await rows(sql`
      insert into agent_talks (id, workspace_id, audience_id, crosses, job_ids, person_ids, messages,
                               last_at)
      select md5('bulk talk ' || k)::uuid, ${fx.kenso}, ${fx.kenso}, true,
             array[${top(first)}, ${top(second)}], array[${fx.a}::uuid], 6,
             now() - make_interval(mins => k)
        from generate_series(0, 2999) k`);
    await rows(sql`
      insert into agent_talk_marks (workspace_id, person_id, talk_id, read_at)
      select ${fx.kenso}, ${fx.a}, md5('bulk talk ' || k)::uuid, now()
        from generate_series(0, 2999, 4) k`);
    await rows(sql`
      insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, created_at, talk_id, audience_id)
      select ${fx.kenso}, 'note', 'delivered', ${top(first)}, ${fx.a}, ${top(second)}, ${fx.a},
             now() - make_interval(mins => k, secs => -n), md5('bulk talk ' || k)::uuid, ${fx.kenso}
        from generate_series(0, 2999) k, generate_series(1, 6) n`);
    await rows(sql`
      insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, created_at, job_id, audience_id)
      select ${fx.kenso}, 'note', 'delivered', md5(top::text || 1)::uuid, ${fx.a}, top, ${fx.a},
             now() - make_interval(mins => n), top, ${fx.kenso}
        from (select n, ${top(sql`n % 400`)} as top from generate_series(0, 1999) n) notes`);
    for (const table of TABLES) await rows(sql`analyze ${sql.identifier(table)}`);
    const ids = await rows<{ id: string; first: string }>(sql`
      select t.id, m.id as first
        from (select k, md5('bulk talk ' || k)::uuid as id from generate_series(0, 59) k) t
        cross join lateral (select id from agent_messages where talk_id = t.id
                             order by created_at, id limit 1) m
       order by t.k`);
    talks = ids.map(({ id }) => id);
    for (const { first: message } of ids) await write(TEXT_COLUMN, message, `Line of ${message}`);
  }, 120_000);

  it('the same statements for 3 talks and for 60, and the key once', async () => {
    const few = await recorded(alice, { talks: talks.slice(0, 3) });
    const many = await recorded(alice, { talks });
    expect(few.shown.talks.size).toBe(3);
    expect(many.shown.talks.size).toBe(60);
    expect(many.shown.jobs.size).toBe(40);
    // No agent was asked for or named: talks, their first messages, jobs, people, the key.
    expect(many.statements).toHaveLength(5);
    expect(many.statements).toEqual(few.statements);

    const wanted = async (talk: string): Promise<Required<Omit<Wanted, 'links'>>> => {
      const [message] = await rows<{ id: string; from: string; job: string }>(sql`
        select m.id, m.from_id as "from", k.job_ids[1] as job
          from agent_messages m join agent_talks k on k.id = m.talk_id where k.id = ${talk} limit 1`);
      const { id, from, job } = message as { id: string; from: string; job: string };
      return { talks: [talk], jobs: [job], messages: [id], agents: [from] };
    };
    const one = await wanted(talks[0] as string);
    const all = await Promise.all(talks.map(wanted));
    const every = await recorded(alice, {
      talks,
      jobs: all.flatMap(({ jobs }) => jobs),
      messages: all.flatMap(({ messages }) => messages),
      agents: all.flatMap(({ agents }) => agents),
    });
    expect(every.shown.messages.size).toBe(60);
    expect(every.shown.counts.size).toBe(40);
    expect(every.statements.length).toBeLessThanOrEqual(7);
    expect(every.statements).toEqual((await recorded(alice, one)).statements);
    for (const { statements } of [few, many, every]) {
      expect(statements.filter((text) => text.includes('workspace_keys'))).toHaveLength(1);
    }
  });

  it('under 1,500 rows for 60 talks', async () => {
    // As deleteReading of source-delete-kinds.test.ts: the view also holds what earlier transactions
    // of the connection read, so what counts is the difference across the call.
    const { read, shown } = await withPrincipal(ctx.db, alice, async (tx) => {
      const total = async () => {
        const [row] = await tx.execute<{ n: number }>(sql`
          select sum(coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0))::int as n
            from pg_stat_xact_user_tables
           where relname = any(${`{${TABLES.join(',')}}`}::text[])`);
        return row?.n as number;
      };
      const before = await total();
      const shown = await showBoard(tx, ctx, alice, { talks });
      return { read: (await total()) - before, shown };
    });
    expect([...shown.talks.values()].every(({ title }) => title?.startsWith('Line of '))).toBe(
      true,
    );
    expect(shown.talks.get(talks[0] as string)).toMatchObject({ unread: false, state: 'open' });
    expect([...shown.jobs.values()].every(({ helpers }) => helpers === 5)).toBe(true);
    expect(read).toBeGreaterThan(60);
    expect(read).toBeLessThan(1_500);
  });
});

describe('boardParts', () => {
  it('opens what it sealed, and nothing else', () => {
    const [talk, job] = [randomUUID(), randomUUID()];
    const parts: BoardPart[] = [{ text: 'All ' }, { text: 'green', talk }, { text: '.', job }];
    expect(boardParts.open(boardParts.seal(parts))).toEqual(parts);
    expect(boardParts.open(boardParts.seal([]))).toEqual([]);
    for (const text of ['{}', 'null', 'no JSON', '', '["a"]', '[{"text":1}]', '[{"job":"x"}]']) {
      expect(boardParts.open(text)).toEqual([]);
    }
    expect(boardParts.open('[{"text":"a","talk":7}]')).toEqual([]);
  });
});
