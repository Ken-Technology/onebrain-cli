// DEV-33778: the message board over HTTP: its lists, a talk and a job opened, marks and visits. Alice
// and Bob have two agents each in kenso, Carol is in another workspace. What a row looks like is in
// packages/domain/test/messages/board-rows.test.ts, and who may ask in agent-board-contract.test.ts.
import { randomUUID } from 'node:crypto';
import { type Caller, closeDb, createDb, type Db, type Tx, withPrincipal } from '@onebrain/db';
import {
  boardParts,
  type Ctx,
  encryptField,
  getBoard,
  getJob,
  getTalk,
  listJobs,
  listNotes,
  listTalks,
  markTalk,
  TEXT_COLUMN,
} from '@onebrain/domain';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashField } from '../../../packages/domain/src/crypto/index.ts';
import { addRule } from '../../../packages/domain/test/access-rules/helpers.ts';
import { costOf, type Plan, testCaller } from '../../../packages/domain/test/helpers.ts';
import { recordingDb, type Statement } from '../../../packages/domain/test/loop/helpers.ts';
import { type Json, type Rest, rest, type Stack, startStack } from './acceptance/helpers.ts';

type Agent = { id: string; address: string; person: string; as: Rest; client: string };
type Row = Record<string, unknown>;

let stack: Stack;
let ctx: Ctx;
let admin: Db;
let kenso: string;
// People, and their agents' keys.
let alice: Rest;
let bob: Rest;
let carol: Rest;
let a1: Rest;
let a2: Rest;
let aNotes: Rest; // Alice's, limited to one folder
let b1: Rest;
let b2: Rest;
let aliceId: string;
let bobId: string;

const rows = async <T extends Row = Row>(query: SQL): Promise<T[]> =>
  [...(await admin.execute(query))] as T[];
const one = async <T extends Row = Row>(query: SQL): Promise<T> => (await rows<T>(query))[0] as T;
const uuids = (ids: string[]) => sql`${`{${ids.join(',')}}`}::uuid[]`;
const ids = (list: { data: { id: string }[] }) => list.data.map(({ id }) => id);

const ok = async (reply: Promise<{ status: number; body: Json }>): Promise<Json> => {
  const { status, body } = await reply;
  expect(status, JSON.stringify(body)).toBeLessThan(300);
  return body;
};
const board = (as: Rest, query = '') => ok(as.get(`agent-board${query}`));
const talks = (as: Rest, query = '') => ok(as.get(`agent-board/talks${query}`));
const open = (as: Rest, talk: string) => ok(as.get(`agent-board/talks/${talk}`));
const job = (as: Rest, id: string) => ok(as.get(`agent-board/jobs/${id}`));
const mark = (as: Rest, talk: string, marks: Json) =>
  ok(as.put(`agent-board/talks/${talk}/mark`, marks));

let sessions = 0;
/** A new session, or with `inside` a sub-agent of that one. */
const session = async (as: Rest, input: Json = {}, inside?: Agent): Promise<Agent> => {
  const client = inside?.client ?? `session-${++sessions}`;
  const { address } = await ok(
    as.put('agent-sessions', {
      harness: 'claude-code',
      session: client,
      state: 'working',
      ...(inside ? { agent: `sub-${++sessions}` } : {}),
      ...input,
    }),
  );
  const row = await one<{ id: string; person: string }>(sql`
    select id, person_id as person from agent_sessions
     where workspace_id = ${kenso} and address = ${address}`);
  return { ...row, address, as, client };
};
const send = async (from: Agent, to: Agent, text: string, needsReply = false): Promise<string> =>
  (
    await ok(
      from.as.post('agent-messages', { from: from.address, to: to.address, text, needsReply }),
    )
  ).data[0].id;
const talkOf = async (message: string): Promise<string> =>
  (await one<{ id: string }>(sql`select talk_id as id from agent_messages where id = ${message}`))
    .id;
/** A question between two sessions, so a talk, and its id. */
const ask = async (from: Agent, to: Agent, text = 'Which rate?') =>
  talkOf(await send(from, to, text, true));

/** A message no route sends yet, as the admin: to a teammate's agent, or a person's own words. */
const byHand = async (
  from: Agent,
  to: Agent,
  text: string,
  options: { byPerson?: boolean; hash?: string; beforeCommit?: () => Promise<unknown> } = {},
): Promise<string> => {
  const id = randomUUID();
  await admin.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.workspace_id', ${kenso}, true)`);
    const sealed = Buffer.from(await encryptField(tx, ctx, kenso, TEXT_COLUMN, id, text));
    await tx.execute(sql`
      insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, text_enc, ready_at, talk_id, job_id, audience_id,
                                  by_person)
      select ${id}::uuid, ${kenso}::uuid, 'note', 'ready', ${options.byPerson ? null : from.id}::uuid,
             ${from.person}::uuid, ${to.id}::uuid, ${to.person}::uuid, ${sealed}, now(), talk_id,
             job_id, audience_id, ${options.byPerson ?? false}
        from place_agent_message(${from.id}::uuid, ${to.id}::uuid, 'note', null, ${options.hash ?? null})`);
    await tx.execute(sql`select count_agent_message(${id}::uuid, ${text})`);
    await options.beforeCommit?.();
  });
  return id;
};
const cross = async (from: Agent, to: Agent, text = 'You own billing.ts?') =>
  talkOf(await byHand(from, to, text));
const waiting = (talk: string) =>
  rows(sql`update agent_talks set state = 'waiting' where id = ${talk}`);
const write = (column: string, id: string, text: string) =>
  admin.transaction(async (tx) => {
    const [table, name] = column.split('.') as [string, string];
    const sealed = Buffer.from(await encryptField(tx, ctx, kenso, column, id, text));
    await tx.execute(sql`
      update ${sql.identifier(table)} set ${sql.identifier(name)} = ${sealed} where id = ${id}`);
  });
/** `n` talks between two jobs with one message each, one a second, the newest `from` seconds ago. */
const many = async (n: number, a: Agent, b: Agent, from = 0): Promise<string[]> => {
  const made = await rows<{ id: string }>(sql`
    insert into agent_talks (workspace_id, audience_id, crosses, job_ids, person_ids, last_at)
    select ${kenso}, ${kenso}, true, array[${a.id}, ${b.id}]::uuid[],
           array(select distinct unnest(array[${a.person}, ${b.person}]::uuid[])),
           now() - make_interval(secs => ${from} + i)
      from generate_series(1, ${n}) i returning id`);
  const all = made.map(({ id }) => id);
  await rows(sql`
    insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id, to_person_id,
                                created_at, talk_id, audience_id)
    select workspace_id, 'note', 'delivered', ${a.id}, ${a.person}, ${b.id}, ${b.person}, last_at, id,
           audience_id from agent_talks where id = any(${uuids(all)})`);
  await rows(sql`update agent_talks set messages = 1 where id = any(${uuids(all)})`);
  return all;
};

beforeAll(async () => {
  stack = await startStack();
  ctx = stack.ctx as Ctx;
  admin = createDb(stack.adminUrl, { max: 3 });
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  await stack.bootstrap('Other', 'carol@test', 'other');
  const as = async (name: string, workspace = 'kenso') =>
    rest(stack, await stack.token(`${name}@test`), workspace);
  const owner = await as('admin');
  for (const name of ['alice', 'bob']) {
    await ok(owner.post('members', { email: `${name}@test`, role: 'editor' }));
  }
  await ok(owner.post('folders', { path: 'notes' }));
  [alice, bob, carol] = [await as('alice'), await as('bob'), await as('carol', 'other')];
  const key = async (person: Rest, email: string, name: string, limits = {}) => {
    const { id } = await ok(person.post('agents', { name, owner: email }));
    return rest(stack, (await ok(person.post(`agents/${id}/keys`, limits))).key);
  };
  a1 = await key(alice, 'alice@test', 'alice-laptop');
  a2 = await key(alice, 'alice@test', 'alice-server');
  aNotes = await key(alice, 'alice@test', 'alice-notes', { pathPrefix: 'notes' });
  b1 = await key(bob, 'bob@test', 'bob-laptop');
  b2 = await key(bob, 'bob@test', 'bob-server');
  await ok(owner.patch('/v1/workspaces/kenso', { agentMessages: true }));
  await ok(carol.patch('/v1/workspaces/other', { agentMessages: true }));
  const person = (email: string) =>
    one<{ id: string }>(sql`select id from principals where email = ${email}`);
  aliceId = (await person('alice@test')).id;
  bobId = (await person('bob@test')).id;
  kenso = (await one<{ id: string }>(sql`select id from workspaces where slug = 'kenso'`)).id;
}, 300_000);
afterAll(async () => {
  if (admin) await closeDb(admin);
  await stack?.stop();
});

// Every test starts with an empty board: messages, jobs, marks and links go with these.
const clear = async () => {
  await rows(sql`delete from access_rules where workspace_id = ${kenso}`);
  await rows(sql`delete from agent_board_visits where workspace_id = ${kenso}`);
  await rows(sql`delete from agent_talks where workspace_id = ${kenso}`);
  await rows(sql`delete from agent_sessions where workspace_id = ${kenso}`);
};
beforeEach(clear);

const LISTS = ['needs', 'waiting', 'between', 'inside'] as const;

describe('the first screen', () => {
  it('has each talk in one list', async () => {
    const [lead, other] = [await session(a1), await session(a2)];
    const helper = await session(a1, {}, lead);
    const his = await session(b1);
    const mine = await ask(lead, other, 'Net or gross?');
    const waits = await cross(helper, his, 'Is it deployed?');
    const across = await cross(other, his, 'You own billing.ts?');
    const within = await ask(helper, lead, 'Which file?');
    const bobs = await cross(await session(a2), his, 'Which port?');
    await waiting(waits);

    const hers = await board(alice);
    expect(Object.fromEntries(LISTS.map((list) => [list, ids(hers[list])]))).toEqual({
      needs: [],
      waiting: [waits],
      between: [bobs, across, mine],
      inside: [within],
    });
    for (const list of LISTS) {
      expect(hers[list]).toMatchObject({ count: hers[list].data.length, more: false });
      expect(hers[list].nextCursor).toBeNull();
    }
    expect(hers.between.data[2]).toMatchObject({
      title: 'Net or gross?',
      unread: true,
      done: false,
    });
    const theirs = await board(bob);
    expect(LISTS.map((list) => ids(theirs[list]))).toEqual([
      [],
      [waits],
      [bobs, across, mine],
      [within],
    ]);
    // An agent sees what its person sees.
    const { since: _, ...asAgent } = await board(a1);
    const { since: __, ...asPerson } = hers;
    expect(asAgent).toEqual(asPerson);
    // Whatever its state, a talk is in `all` once.
    expect(ids(await talks(alice)).sort()).toEqual([mine, waits, across, within, bobs].sort());
  });

  it('is newest first, and by id where the time is the same', async () => {
    const [a, b] = [await session(a1), await session(a2)];
    const found = await many(4, a, b);
    await rows(sql`update agent_talks set last_at = now() - interval '1 minute'
                    where id = any(${uuids(found.slice(1))})`);
    const same = found.slice(1).sort().reverse();
    expect(ids((await board(alice)).between)).toEqual([found[0], ...same]);
  });

  it('names each job and person once, and nobody else but those with a job the reader may see', async () => {
    const [a, b] = [await session(a1), await session(a2)];
    await ask(a, b);
    await send(await session(a1, {}, a), a, 'The tests pass');
    const quiet = await session(b1, { private: true });
    await send(quiet, await session(b2, { private: true }), 'A secret', true);
    const names = async (as: Rest) => {
      const { jobs, people } = await board(as);
      const list = (all: { id: string }[]) => all.map(({ id }) => id);
      return { jobs: list(jobs), people: list(people) };
    };
    expect(await names(alice)).toEqual({ jobs: [a.id, b.id].sort(), people: [aliceId] });

    // A job of Bob's with a note that everybody may read, below the 5 lines that are shown.
    const his = await session(b1);
    await send(await session(b1, {}, his), his, 'Only a note');
    await rows(sql`update agent_jobs set open_last_note_at = now() - interval '9 days',
                                         last_note_at = now() - interval '9 days' where id = ${his.id}`);
    for (let i = 0; i < 5; i += 1) {
      const lead = await session(a1);
      await send(await session(a1, {}, lead), lead, 'A note');
    }
    const later = await names(alice);
    expect(later.people).toEqual([aliceId, bobId].sort());
    expect(later.jobs).toHaveLength(7); // two of the talk, five of the notes, the first one twice
    expect(later.jobs).not.toContain(his.id);
    expect(new Set(later.jobs).size).toBe(later.jobs.length);
  });

  it('has one line for the routine notes of a job, with their number and its summary', async () => {
    const lead = await session(a1);
    const helper = await session(a1, {}, lead);
    await send(helper, lead, 'The tests pass');
    await send(helper, await session(a1, { private: true }, lead), 'Hidden from the others');
    const last = await send(helper, lead, 'And the build');
    const parts = [{ text: 'All ' }, { text: 'green', job: lead.id }];
    await write('agent_jobs.summary_enc', lead.id, boardParts.seal(parts));
    const { at } = await one<{ at: string }>(
      sql`select created_at as at from agent_messages where id = ${last}`,
    );
    const line = { job: lead.id, notes: 3, lastAt: new Date(at).toISOString(), text: 'All green' };
    expect((await board(alice)).notes).toEqual({
      data: [line],
      count: 1,
      more: false,
      nextCursor: null,
    });
    // Somebody else gets the open numbers, and a summary only when it is made of open messages.
    expect((await board(bob)).notes.data).toEqual([{ ...line, notes: 2, text: null }]);
    expect(await ok(bob.get('agent-board/jobs'))).toMatchObject({
      data: [{ ...line, notes: 2, text: null }],
      jobs: [{ id: lead.id }],
      people: [{ id: aliceId, me: false }],
    });
  });

  it('counts up to 99, and says when there are more', async () => {
    const [a, b] = [await session(a1), await session(a2)];
    await many(99, a, b);
    const exact = (await board(alice)).between;
    expect([exact.data.length, exact.count, exact.more]).toEqual([20, 99, false]);
    expect(exact.nextCursor).toEqual(expect.any(String));
    await many(21, a, b);
    const over = (await board(alice)).between;
    expect([over.data.length, over.count, over.more]).toEqual([20, 99, true]);
  });

  it('with person= has only the talks of their agents, and only their notes', async () => {
    const [a, b, his] = [await session(a1), await session(a2), await session(b1)];
    const hers = await ask(a, b);
    const both = await cross(a, his);
    for (const lead of [a, his]) await send(await session(lead.as, {}, lead), lead, 'A note');
    for (const talk of [hers, both]) await mark(alice, talk, { starred: true });
    const all = await board(alice);
    expect([ids(all.between), all.starred]).toEqual([[both, hers], { count: 2, more: false }]);
    expect(all.notes.data.map((line: Json) => line.job)).toEqual([his.id, a.id]);
    const bobs = await board(alice, `?person=${bobId}`);
    expect([ids(bobs.between), bobs.starred]).toEqual([[both], { count: 1, more: false }]);
    expect(bobs.notes.data.map((line: Json) => line.job)).toEqual([his.id]);
    const own = await board(alice, `?person=${aliceId}`);
    expect(own.notes.data.map((line: Json) => line.job)).toEqual([a.id]);
    const nobody = await board(alice, `?person=${randomUUID()}`);
    expect([...LISTS, 'notes'].map((list) => nobody[list].count)).toEqual([0, 0, 0, 0, 0]);
    // Who can be picked does not hang on who is.
    expect(nobody.people.map(({ id }: Json) => id)).toEqual([aliceId, bobId].sort());
  });
});

describe('who sees what', () => {
  /** An answer as it went over the line, without the one time that is the reader's own. */
  const whole = async (as: Rest) => {
    const { since: _, ...answer } = await board(as);
    return JSON.stringify([
      answer,
      await talks(as, '?limit=100'),
      await ok(as.get('agent-board/jobs')),
    ]);
  };

  it.each([
    ['private', () => session(a1, { private: true })],
    ['limited', () => session(aNotes)],
  ])('nothing tells Bob of a %s session', async (_, hiddenOne) => {
    const [a, b, his] = [await session(a1), await session(a2), await session(b1)];
    await ask(a, b);
    await cross(b, his);
    const helper = await session(a1, {}, a);
    await send(helper, a, 'A note');
    const before = await whole(bob);
    const hidden = await hiddenOne();
    const talk = await ask(hidden, a, 'A secret question');
    const inside = await session(hidden.as, {}, hidden);
    await rows(sql`update agent_sessions set private = true where id = ${inside.id}`);
    await send(inside, hidden, 'A secret note');
    expect(await whole(bob)).toBe(before);

    const hers = await board(alice);
    expect(ids(hers.between)).toContain(talk);
    expect(hers.notes.data.map((line: Json) => line.job)).toContain(hidden.id);
    const none = randomUUID();
    for (const path of ['talks/ID', 'jobs/ID', 'jobs/ID/notes']) {
      const id = path.startsWith('talks') ? talk : hidden.id;
      const asked = await bob.get(`agent-board/${path.replace('ID', id)}`);
      const nothing = await bob.get(`agent-board/${path.replace('ID', none)}`);
      expect([path, asked.status, asked.body]).toEqual([path, 404, nothing.body]);
      expect((await alice.get(`agent-board/${path.replace('ID', id)}`)).status).toBe(200);
    }
    const marked = await bob.put(`agent-board/talks/${talk}/mark`, { done: true });
    const nothing = await bob.put(`agent-board/talks/${none}/mark`, { done: true });
    expect([marked.status, marked.body]).toEqual([404, nothing.body]);
    expect(await rows(sql`select 1 from agent_talk_marks`)).toEqual([]);
    // Its id as a filter, or as the agent of a page of notes, says nothing either.
    expect(ids(await talks(bob, `?job=${inside.id}`))).toEqual([]);
    const notes = await ok(bob.get(`agent-board/jobs/${a.id}/notes?agent=${hidden.id}`));
    expect([notes.data, notes.count, notes.more]).toEqual([[], 0, false]);
  });

  it('a rule hides a talk from whom it leaves out, and shows it once they are let in', async () => {
    const [a, b] = [await session(a1), await session(a2)];
    await ask(a, b);
    const rule = await addRule(
      { db: admin, keys: ctx.keys },
      { workspaceId: kenso, sentence: 'What Alice earns', principalIds: [aliceId] },
    );
    const judged = async () => {
      for (const table of ['agent_talks', 'agent_messages', 'agent_jobs']) {
        await rows(sql`update ${sql.identifier(table)} set access_checked_at = now()
                        where access_checked_at is null or access_checked_at < now()`);
      }
    };
    await judged();
    const before = await whole(bob);
    expect(before).toContain('Which rate?');
    const talk = await ask(await session(a1), await session(a2), 'What do I earn?');
    // What the check of a message writes (task 10).
    for (const [table, column] of [
      ['agent_talks', 'id'],
      ['agent_messages', 'talk_id'],
    ] as const) {
      await rows(sql`update ${sql.identifier(table)} set access_keys = ${uuids([rule])}
                      where ${sql.identifier(column)} = ${talk}`);
    }
    await judged();
    expect(await whole(bob)).toBe(before);
    expect((await bob.get(`agent-board/talks/${talk}`)).status).toBe(404);
    expect(ids(await talks(alice))).toContain(talk);
    await rows(
      sql`update access_rules set principal_ids = ${uuids([aliceId, bobId])} where id = ${rule}`,
    );
    expect(ids(await talks(bob))).toContain(talk);
    expect((await open(bob, talk)).messages).toMatchObject([{ text: 'What do I earn?' }]);
  });

  it('a message that a rule hides opens no waiting talk again for somebody else in it', async () => {
    const [a, b] = [await session(a1), await session(b1)];
    await addRule(
      { db: admin, keys: ctx.keys },
      { workspaceId: kenso, sentence: 'What Alice earns', principalIds: [aliceId] },
    );
    const words = 'The port is 8080';
    const hash = await admin.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${kenso}, true)`);
      return hashField(tx, ctx, kenso, `agent-talk\n${words}`);
    });
    const talk = await talkOf(await byHand(a, b, words, { hash }));
    for (const [table, state] of [
      ['agent_messages', sql``],
      ['agent_talks', sql`, state = 'waiting'`],
    ] as const) {
      await rows(
        sql`update ${sql.identifier(table)} set access_checked_at = now() ${state} where workspace_id = ${kenso}`,
      );
    }
    const screen = async (as: Rest) => {
      const { since: _, ...lists } = await board(as);
      return lists;
    };
    const before = await screen(bob);
    expect(LISTS.map((list) => ids(before[list]))).toEqual([[], [talk], [], []]);
    // Between two agents of one person nobody asks the rule, so Bob may not read it.
    expect(await talkOf(await send(a, await session(a2), words))).toBe(talk);
    expect(ids((await board(alice)).between)).toEqual([talk]);
    expect(await screen(bob)).toEqual(before);
    expect(ids(await talks(bob, '?list=waiting'))).toEqual([talk]);
    expect((await open(bob, talk)).talk).toEqual(before.waiting.data[0]);
  });

  it('Carol gets what any workspace that is not hers answers', async () => {
    const talk = await ask(await session(a1), await session(a2));
    const token = await stack.token('carol@test');
    const foreign = rest(stack, token, 'kenso');
    const unknown = rest(stack, token, 'no-such-workspace');
    for (const path of ['', '/talks', `/talks/${talk}`, '/jobs', `/jobs/${talk}`]) {
      const reply = await foreign.get(`agent-board${path}`);
      const none = await unknown.get(`agent-board${path}`);
      expect([reply.status, reply.body]).toEqual([404, none.body]);
    }
    expect((await carol.get(`agent-board/talks/${talk}`)).status).toBe(404);
  });
});

describe('the pages of a list', () => {
  /** Every page to the last one. `between` runs after the first. */
  const pages = async (path: string, between?: () => Promise<unknown>): Promise<Json[]> => {
    const found: Json[] = [];
    for (let cursor: string | null = ''; cursor !== null; ) {
      const page: Json = await ok(alice.get(`${path}${cursor && `&cursor=${cursor}`}`));
      found.push(page);
      if (found.length === 1) await between?.();
      cursor = page.nextCursor;
      expect(found.length).toBeLessThan(20);
    }
    return found;
  };

  it('hold each talk once, also when a new one comes in between', async () => {
    const [a, b] = [await session(a1), await session(a2)];
    const all = await many(120, a, b);
    // Many at one time: the id decides between them, across the end of a page.
    await rows(sql`update agent_talks set last_at = now() - interval '1 hour'
                    where id = any(${uuids(all.slice(40, 60))})`);
    const found = await pages('agent-board/talks?list=between&limit=50', () => many(1, a, b, -5));
    expect(found.map((page) => page.data.length)).toEqual([50, 50, 20]);
    expect(found.flatMap(ids).sort()).toEqual([...all].sort());
    // From the page's first row on.
    expect(found.map(({ count, more }) => [count, more])).toEqual([
      [99, true],
      [70, false],
      [20, false],
    ]);
  });

  it('lead past 700 newer talks marked done to the 10 below them, and skip no private one', async () => {
    const [a, b] = [await session(a1), await session(a2)];
    const done = await many(700, a, b);
    const older = await many(10, a, b, 5_000);
    // Three of a private session: newer than all, among those that are done, and below everything.
    const hidden = await many(3, a, b);
    for (const [i, secs] of [-10, 650, 9_000].entries()) {
      await rows(sql`update agent_talks set audience_id = ${aliceId},
                                            last_at = now() - make_interval(secs => ${secs})
                      where id = ${hidden[i] as string}`);
    }
    await rows(sql`
      insert into agent_talk_marks (workspace_id, person_id, talk_id, done_at)
      select workspace_id, ${aliceId}, id, last_at from agent_talks where id = any(${uuids(done)})`);
    for (const list of ['between', 'all']) {
      const found = await pages(`agent-board/talks?list=${list}&limit=50`);
      expect(found.flatMap(ids)).toEqual([hidden[0], hidden[1], ...older, hidden[2]]);
      expect(found[0]).toMatchObject({ more: true });
      expect(found.at(-1)).toMatchObject({ more: false });
    }
    const { between } = await board(alice);
    expect(ids(between)).toEqual([hidden[0]]);
    const marked = await pages('agent-board/talks?list=done&limit=100');
    expect(marked.flatMap(ids)).toEqual(done);
  });

  it('skip no talk below 600 private ones that are done', async () => {
    const [a, b] = [await session(a1), await session(a2)];
    // Newest first: 600 private ones that she took off her list, 5 more, and 60 that all may read.
    const hidden = await many(605, a, b);
    const rest = await many(60, a, b, 1_000);
    await rows(
      sql`update agent_talks set audience_id = ${aliceId} where id = any(${uuids(hidden)})`,
    );
    await rows(sql`
      insert into agent_talk_marks (workspace_id, person_id, talk_id, done_at)
      select workspace_id, ${aliceId}, id, last_at from agent_talks where id = any(${uuids(hidden.slice(0, 600))})`);
    for (const list of ['between', 'all']) {
      const found = await pages(`agent-board/talks?list=${list}&limit=50`);
      expect(found.flatMap(ids)).toEqual([...hidden.slice(600), ...rest]);
    }
  });

  it('of the routine notes hold each job once', async () => {
    const made: string[] = [];
    for (const as of [a1, b1, a1, b1, a1]) {
      const lead = await session(as);
      await send(await session(as, {}, lead), lead, 'A note');
      made.push(lead.id);
    }
    const found = await pages('agent-board/jobs?limit=2');
    expect(found.flatMap((page) => page.data.map((line: Json) => line.job))).toEqual(
      made.reverse(),
    );
    expect(found.map((page) => page.data.length)).toEqual([2, 2, 1]);
    const bobs = await pages(`agent-board/jobs?limit=1&person=${bobId}`);
    expect(bobs.map((page) => page.data[0].job)).toEqual([made[1], made[3]]);
  });

  it('take no cursor of another kind of list, and none that is broken', async () => {
    const [a, b] = [await session(a1), await session(a2)];
    const lead = await session(a1);
    await many(2, a, b);
    for (const to of [a, lead]) {
      const helper = await session(a1, {}, to);
      for (const text of ['One', 'Two']) await send(helper, to, text);
    }
    const cursor = async (path: string) => (await ok(alice.get(path))).nextCursor as string;
    const ofTalks = await cursor('agent-board/talks?limit=1');
    const ofJobs = await cursor('agent-board/jobs?limit=1');
    const ofNotes = await cursor(`agent-board/jobs/${a.id}/notes?limit=1`);
    expect((await alice.get(`agent-board/talks?cursor=${ofTalks}`)).status).toBe(200);
    const talk = ids(await talks(alice))[0];
    const wrong: [string, string][] = [
      ['talks', ofJobs],
      ['jobs', ofTalks],
      [`jobs/${a.id}/notes`, ofTalks],
      [`talks/${talk}`, ofNotes],
      ...['talks', 'jobs', `talks/${talk}`, `jobs/${a.id}/notes`].flatMap((path) =>
        ['abc', 'talks.', 'talks.abc', 'messages.abc'].map((bad): [string, string] => [path, bad]),
      ),
    ];
    for (const [path, bad] of wrong) {
      const reply = await alice.get(`agent-board/${path}?cursor=${bad}`);
      expect([path, bad, reply.status, reply.body.error]).toEqual([
        path,
        bad,
        400,
        { code: 'invalid_request', message: 'cursor is not valid' },
      ]);
    }
  });
});

describe('a talk', () => {
  it('has its messages in order, with their agents and who wrote for a person', async () => {
    const [a, b] = [await session(a1, { task: 'Send the invoices' }), await session(a2)];
    const texts = ['Which rate?', 'The one in the table', 'Net?', 'Yes', 'Take net'];
    const talk = await talkOf(await byHand(a, b, texts[0] as string));
    await byHand(b, a, texts[1] as string);
    await byHand(a, b, texts[2] as string);
    const gone = await byHand(b, a, texts[3] as string);
    await byHand(a, b, texts[4] as string, { byPerson: true });
    await rows(sql`update agent_messages set text_enc = null where id = ${gone}`);
    const page = await open(bob, talk);
    expect(
      page.messages.map(({ from, person, to, text }: Json) => [from, person, to, text]),
    ).toEqual([
      [a.id, null, [b.id], texts[0]],
      [b.id, null, [a.id], texts[1]],
      [a.id, null, [b.id], texts[2]],
      [b.id, null, [a.id], null],
      [null, aliceId, [b.id], texts[4]],
    ]);
    expect(page.talk).toMatchObject({ id: talk, messages: 5, title: texts[0], unread: true });
    expect(page.olderCursor).toBeNull();
    expect(page.agents.map(({ id }: Json) => id)).toEqual([a.id, b.id].sort());
    expect(page.agents.find(({ id }: Json) => id === a.id).name).toBe('Send the invoices lead');
    expect(page.jobs.map(({ id }: Json) => id)).toEqual([a.id, b.id].sort());
    expect(page.people).toEqual([{ id: aliceId, name: expect.any(String), me: false }]);
  });

  it('shows the same words to six jobs as one message, and those said later as another', async () => {
    const from = await session(a1);
    const to: Agent[] = [];
    for (let i = 0; i < 6; i += 1) to.push(await session(a2));
    const sent: string[] = [];
    for (const each of to) sent.push(await send(from, each, 'The login test is red'));
    const talk = await talkOf(sent[0] as string);
    const { messages, talk: shown } = await open(alice, talk);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ id: sent[0], from: from.id, to: to.map(({ id }) => id) });
    expect(shown.messages).toBe(6);
    const at = (id: string, minutes: number) =>
      rows(sql`update agent_messages set created_at = now() + make_interval(mins => ${minutes})
                where id = ${id}`);
    await at(sent[5] as string, 11);
    await rows(
      sql`update agent_messages set text_enc = null where id = any(${uuids(sent.slice(3, 5))})`,
    );
    expect((await open(alice, talk)).messages.map(({ to }: Json) => to.length)).toEqual([
      3, 1, 1, 1,
    ]);
  });

  it('shows two equal answers to one agent as two, and is done with the time of the last', async () => {
    const [a, b] = [await session(a1), await session(a2)];
    const questions = ['Is it net?', 'And with tax?'];
    const sent: string[] = [];
    for (const text of questions) {
      const question = await send(a, b, text, true);
      const [asked] = await rows<{ ref: string }>(
        sql`select ref from agent_messages where id = ${question}`,
      );
      sent.push(question);
      const reply = await ok(
        b.as.post('agent-messages', { from: b.address, text: 'Yes', replyTo: asked?.ref }),
      );
      sent.push(reply.data[0].id);
    }
    const talk = await talkOf(sent[0] as string);
    const page = await open(alice, talk);
    expect(page.messages.map(({ id, text }: Json) => [id, text])).toEqual([
      [sent[0], questions[0]],
      [sent[1], 'Yes'],
      [sent[2], questions[1]],
      [sent[3], 'Yes'],
    ]);
    expect(page.talk.messages).toBe(4);
    const seen = page.messages.at(-1).at;
    expect(seen).toBe(page.talk.lastAt);
    expect(await mark(alice, talk, { done: true, read: true, seen })).toMatchObject({
      done: true,
      unread: false,
    });
  });

  it('comes 200 messages at a time, the newest first', async () => {
    const [a, b] = [await session(a1), await session(a2)];
    const talk = await ask(a, b);
    await rows(sql`
      insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, talk_id, audience_id, created_at)
      select ${kenso}, 'note', 'delivered', ${a.id}, ${aliceId}, ${b.id}, ${aliceId}, ${talk},
             ${kenso}, now() + make_interval(secs => i / 2) from generate_series(1, 249) i`);
    const newer = await open(alice, talk);
    const older = await ok(alice.get(`agent-board/talks/${talk}?cursor=${newer.olderCursor}`));
    expect([newer.messages.length, older.messages.length]).toEqual([200, 50]);
    expect(older.olderCursor).toBeNull();
    const all = await rows<{ id: string }>(
      sql`select id from agent_messages where talk_id = ${talk} order by created_at, id`,
    );
    expect([...older.messages, ...newer.messages].map(({ id }: Json) => id)).toEqual(
      all.map(({ id }) => id),
    );
  });

  it('says with `messages` and `to` how many stand before the ones it gives', async () => {
    const [a, b] = [await session(a1), await session(a2)];
    const helper = await session(a2, {}, b);
    const talk = await ask(a, b);
    await rows(sql`
      insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, talk_id, audience_id, created_at)
      select ${kenso}, 'note', 'delivered', ${a.id}, ${aliceId}, ${b.id}, ${aliceId}, ${talk},
             ${kenso}, now() - make_interval(secs => i) from generate_series(1, 297) i`);
    await rows(sql`update agent_talks set messages = 298 where id = ${talk}`);
    // The same words to two agents: one message on the page, and two of the talk's.
    expect(await cross(a, b, 'Port 8080 it is')).toBe(talk);
    expect(await cross(a, helper, 'Port 8080 it is')).toBe(talk);
    const page = await open(alice, talk);
    const older = await ok(alice.get(`agent-board/talks/${talk}?cursor=${page.olderCursor}`));
    const sentIn = ({ messages }: Json) =>
      messages.reduce((sum: number, { to }: Json) => sum + to.length, 0);
    expect([page.talk.messages, page.messages.length, sentIn(page)]).toEqual([300, 199, 200]);
    expect(page.talk.messages - sentIn(page)).toBe(sentIn(older));
    expect(older.olderCursor).toBeNull();
  });

  it('marked done is gone until its next message, and back when it is undone', async () => {
    const [a, b] = [await session(a1), await session(a2)];
    const talk = await ask(a, b);
    const between = async (as = alice) => ids((await board(as)).between);
    expect(await mark(alice, talk, { done: true })).toEqual({
      done: true,
      starred: false,
      unread: true,
    });
    expect([await between(), await between(bob)]).toEqual([[], [talk]]);
    expect(ids(await talks(alice, '?list=done'))).toEqual([talk]);
    // A job's page shows all its talks.
    expect(ids((await job(alice, a.id)).talks)).toEqual([talk]);
    expect(await mark(alice, talk, { done: false })).toMatchObject({ done: false });
    expect(await between()).toEqual([talk]);
    await mark(alice, talk, { done: true });
    await send(b, a, 'One more thing');
    expect(await between()).toEqual([talk]);
    expect(ids(await talks(alice, '?list=done'))).toEqual([]);
  });

  it('marked done or read while a message was on its way is not', async () => {
    const [a, b] = [await session(a1), await session(a2)];
    const talk = await ask(a, b);
    await byHand(b, a, 'On its way', {
      beforeCommit: () => mark(alice, talk, { done: true, read: true }),
    });
    expect((await board(alice)).between.data).toMatchObject([
      { id: talk, messages: 2, done: false, unread: true },
    ]);
  });

  it('starred and read stay the reader’s own, and one left out stays as it is', async () => {
    const [a, b] = [await session(a1), await session(a2)];
    const talk = await ask(a, b);
    await open(alice, talk);
    expect((await open(alice, talk)).talk.unread).toBe(true);
    expect(await mark(alice, talk, { read: true })).toMatchObject({ unread: false });
    expect(await mark(alice, talk, { starred: true })).toEqual({
      done: false,
      starred: true,
      unread: false,
    });
    await mark(alice, talk, { done: true });
    expect(ids(await talks(alice, '?list=starred'))).toEqual([talk]);
    expect((await board(alice)).starred).toEqual({ count: 1, more: false });
    expect((await board(bob)).starred).toEqual({ count: 0, more: false });
    expect(ids(await talks(bob, '?list=starred'))).toEqual([]);
    await send(b, a, 'One more thing');
    expect((await open(alice, talk)).talk).toMatchObject({ unread: true, starred: true });
    expect(await mark(alice, talk, { starred: false })).toMatchObject({ starred: false });
    const forbidden = await a1.put(`agent-board/talks/${talk}/mark`, { done: true });
    expect([forbidden.status, forbidden.body.error.code]).toEqual([403, 'forbidden']);
  });
});

describe('a job', () => {
  it('has its helpers with the last thing they wrote, and how to open it for its person', async () => {
    const lead = await session(a1, { task: 'Send the invoices' });
    const first = await session(a1, {}, lead);
    const silent = await session(a1, {}, lead);
    const last = await session(a1, { private: true }, lead);
    const ended = await session(a1, { state: 'ended' }, lead);
    await send(first, lead, 'An early note');
    await send(first, lead, 'The tests pass');
    await send(last, lead, 'A private note');
    const at = (message: string) =>
      one<{ at: string }>(sql`select created_at as at from agent_messages where id = ${message}`);
    const lastNote = await send(first, lead, 'And the build');
    const hers = await job(alice, lead.id);
    const done = { state: 'running' };
    expect(hers.helpers).toEqual([
      { agent: first.id, ...done, last: { text: 'And the build', at: expect.any(String) } },
      { agent: silent.id, ...done, last: null },
      { agent: last.id, ...done, last: { text: 'A private note', at: expect.any(String) } },
      { agent: ended.id, state: 'done', last: null },
    ]);
    expect(hers).toMatchObject({
      job: { id: lead.id, person: aliceId, helpers: 4 },
      open: { harness: 'claude-code', session: lead.client },
      messages: 4,
      notes: 4,
      lastNoteAt: new Date((await at(lastNote)).at).toISOString(),
      summary: [],
      summaryMessages: null,
      needs: null,
      talks: { data: [], count: 0, more: false, nextCursor: null },
    });
    expect(hers.agents.map(({ id }: Json) => id)).toEqual(
      [lead, first, silent, last, ended].map(({ id }) => id).sort(),
    );
    const his = await job(bob, lead.id);
    expect(his).toMatchObject({ open: null, messages: 3, notes: 3, job: { helpers: 3 } });
    expect(his.helpers.map(({ agent }: Json) => agent)).toEqual([first.id, silent.id, ended.id]);
    expect(JSON.stringify(his)).not.toContain('private');
    // Its helpers are no jobs.
    expect((await alice.get(`agent-board/jobs/${first.id}`)).status).toBe(404);
  });

  it('pages the talks of a job, and lists the ones marked done', async () => {
    const [a, b] = [await session(a1), await session(a2)];
    const [asks, older] = [await ask(a, b, 'Net or gross?'), await ask(a, await session(a2))];
    await rows(sql`update agent_talks set last_at = now() - interval '1 day' where id = ${asks}`);
    await rows(sql`update agent_talks set last_at = now() - interval '2 days' where id = ${older}`);
    const newer = await many(25, a, b);
    const page = await job(alice, a.id);
    expect(ids(page.talks)).toEqual(newer.slice(0, 20));
    expect([page.talks.count, page.talks.more]).toEqual([27, false]);
    expect([page.job.needs, page.needs]).toEqual([null, null]);
    const rest = await talks(alice, `?job=${a.id}&cursor=${page.talks.nextCursor}`);
    expect(ids(rest)).toEqual([...newer.slice(20), asks, older]);
    await mark(alice, asks, { done: true });
    // The lists hold for one job too. No talk needs a person, so that list is empty.
    expect(ids(await talks(alice, `?job=${a.id}&list=needs`))).toEqual([]);
    expect(ids(await talks(alice, `?job=${a.id}&list=done`))).toEqual([asks]);
    expect((await talks(alice, `?job=${b.id}&list=between`)).count).toBe(25);
    expect(ids(await talks(alice, `?job=${a.id}&person=${bobId}`))).toEqual([]);
  });

  it('has its routine notes by page and by helper, each with their own number', async () => {
    const lead = await session(a1);
    const [one1, two] = [await session(a1, {}, lead), await session(a1, {}, lead)];
    const sent: string[] = [];
    for (let i = 0; i < 5; i += 1) sent.push(await send(i % 2 ? two : one1, lead, `Note ${i}`));
    await ask(one1, lead, 'Is this routine?'); // a talk, so no routine note
    const notes = (as: Rest, query = '') =>
      ok(as.get(`agent-board/jobs/${lead.id}/notes?${query}`));
    const first = await notes(alice, 'limit=3');
    expect(ids(first)).toEqual([sent[4], sent[3], sent[2]]);
    expect(first).toMatchObject({ count: 5, more: false });
    expect(first.data[0]).toMatchObject({ text: 'Note 4', from: one1.id, to: [lead.id] });
    const second = await notes(alice, `limit=3&cursor=${first.nextCursor}`);
    expect(ids(second)).toEqual([sent[1], sent[0]]);
    expect(second).toMatchObject({ count: 5, nextCursor: null });
    const hers = await notes(bob, `agent=${two.id}`);
    expect([ids(hers), hers.count, hers.more]).toEqual([[sent[3], sent[1]], 2, false]);
    expect(hers.agents.map(({ id }: Json) => id)).toEqual([lead.id, two.id].sort());
    // An agent of another job wrote none of them.
    expect((await notes(alice, `agent=${(await session(a2)).id}`)).count).toBe(0);
    await rows(sql`
      insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, job_id, audience_id)
      select ${kenso}, 'note', 'delivered', ${two.id}, ${aliceId}, ${lead.id}, ${aliceId},
             ${lead.id}, ${kenso} from generate_series(1, 98)`);
    const over = await notes(alice, `agent=${two.id}`);
    expect([over.data.length, over.count, over.more]).toEqual([20, 99, true]);
  });
});

describe('a visit', () => {
  const back = (minutes: number) =>
    rows(sql`update agent_board_visits set seen_at = now() - make_interval(mins => ${minutes})`);
  const since = async (as = alice, query = '') => Date.parse((await board(as, query)).since);
  const DAY = 86_400_000;
  const near = (time: number, to: number) => expect(Math.abs(time - to)).toBeLessThan(20_000);

  it('ends 30 minutes after the last look, and the next one starts there', async () => {
    const first = await since();
    near(first, Date.now() - DAY);
    await back(10);
    expect(await since()).toBe(first);
    await back(31);
    const ended = Date.now() - 31 * 60_000;
    near(await since(), ended);
    await back(5);
    near(await since(), ended);
    near(await since(bob), Date.now() - DAY);
  });

  it('is none for an agent, and a look at one person’s agents leaves it as it is', async () => {
    near(await since(a1), Date.now() - DAY);
    near(await since(alice, `?person=${bobId}`), Date.now() - DAY);
    expect(await rows(sql`select 1 from agent_board_visits`)).toEqual([]);
    const first = await since();
    await back(10);
    const { seen } = await one<{ seen: string }>(
      sql`select seen_at as seen from agent_board_visits`,
    );
    expect(await since(alice, `?person=${bobId}`)).toBe(first);
    near(await since(a1), Date.now() - DAY);
    expect(await one(sql`select seen_at as seen from agent_board_visits`)).toEqual({ seen });
  });

  it('says whether the reader ever looked before it: only then `since` is when they last looked', async () => {
    const looked = async (as = alice, query = '') => (await board(as, query)).looked;
    // Another look within the first visit, with or without a filter, is still that one.
    expect([await looked(), await looked(), await looked(alice, `?person=${bobId}`)]).toEqual([
      false,
      false,
      false,
    ]);
    await back(31);
    expect(await looked(alice, `?person=${bobId}`)).toBe(true);
    expect([await looked(), await looked()]).toEqual([true, true]);
    // An agent never looks, and Bob has not.
    expect([await looked(a1), await looked(bob, `?person=${aliceId}`), await looked(bob)]).toEqual([
      false,
      false,
      false,
    ]);
  });
});

describe('what it costs', () => {
  const as = (person: string): Caller =>
    testCaller({ principalId: person, workspaceId: kenso, role: 'editor' });
  type Call = (ctx: Ctx, caller: Caller) => Promise<unknown>;
  const recorded = async (person: string, call: Call) => {
    const { db, statements } = recordingDb(ctx.db, { selects: true });
    const answer = await call({ ...ctx, db }, as(person));
    return { answer: answer as Json, statements };
  };
  // The statements of an answer, with the one that says who asks. Of a talk without a title the first line is
  // one more, sent together with another.
  const LIMITS = { board: 15, talk: 10, job: 11, notes: 9, helper: 10, list: 8, mark: 5 };

  it('the same statements for 3 talks and for 300', async () => {
    const lead = await session(a1);
    const [helper, b] = [await session(a1, {}, lead), await session(a2)];
    const talk = await ask(lead, b);
    await ask(lead, b, 'And which port?');
    for (let i = 0; i < 3; i += 1) await send(helper, lead, `Note ${i}`);
    const calls: [keyof typeof LIMITS, Call][] = [
      ['board', (c, who) => getBoard(c, who, {})],
      ['board', (c, who) => getBoard(c, who, { person: aliceId })],
      ['list', (c, who) => listTalks(c, who, { list: 'all', limit: 100 })],
      ['list', (c, who) => listTalks(c, who, { list: 'all', job: lead.id, limit: 100 })],
      ['list', (c, who) => listJobs(c, who, { limit: 40 })],
      ['talk', (c, who) => getTalk(c, who, { talk })],
      ['mark', (c, who) => markTalk(c, who, { talk, read: true })],
      ['job', (c, who) => getJob(c, who, lead.id)],
      ['notes', (c, who) => listNotes(c, who, { job: lead.id, limit: 20 })],
      ['helper', (c, who) => listNotes(c, who, { job: lead.id, agent: helper.id, limit: 20 })],
    ];
    const run = async () => {
      const all: string[][] = [];
      for (const [, call] of calls) {
        all.push((await recorded(aliceId, call)).statements.map((one) => one.sql));
      }
      return all;
    };
    const few = await run();
    await many(300, lead, b);
    expect(await run()).toEqual(few);
    for (const [i, [kind]] of calls.entries()) {
      expect(few[i]?.length, `${kind} ${i}`).toBeLessThanOrEqual(LIMITS[kind]);
      expect(few[i]?.length, `${kind} ${i}`).toBeGreaterThan(2);
    }
  });

  const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];
  /** A statement again as the same reader: its plan as Postgres ran it, and the pages of ours it read. */
  const explained = (person: string, { sql: text, params }: Statement) =>
    withPrincipal(ctx.db, as(person), (tx: Tx) => {
      const quoted = text.replace(/\$(\d+)/g, (_, n) => {
        const param = params[Number(n) - 1] as { value?: string } | string;
        return `'${String(typeof param === 'object' ? param.value : param).replaceAll("'", "''")}'`;
      });
      return costOf(tx, quoted);
    });
  /**
   * Tables as autovacuum leaves them: else the pages counted here hang on whether it has run already. While
   * anything has a snapshot open, as an analyze of its own has, VACUUM marks no row as one that all may see, and
   * a read of an index alone then goes to the table for each. So again until all are marked, but for a page
   * or two that something still writes on. With index_cleanup: without it VACUUM leaves a few dead rows as they
   * are, and their pages not marked, however often it comes.
   */
  const vacuumed = async (...tables: string[]) => {
    for (const table of tables) {
      await vi.waitFor(
        async () => {
          await rows(sql`vacuum (analyze, index_cleanup on) ${sql.identifier(table)}`);
          const left = await one<{ pages: number }>(sql`
            select relpages - relallvisible as pages from pg_class where oid = ${table}::regclass`);
          expect(left.pages, `pages of ${table} that are not marked`).toBeLessThan(3);
        },
        { timeout: 60_000, interval: 250 },
      );
    }
  };
  /** The rows a plan took from this table by an index, those it threw away again included. */
  const walked = (plan: Plan, table: string) =>
    nodes(plan)
      .filter((node) => node['Relation Name'] === table && /Index|Bitmap/.test(node['Node Type']))
      .reduce(
        (sum, node) =>
          sum +
          node['Actual Loops'] *
            (node['Actual Rows'] +
              (node['Rows Removed by Filter'] ?? 0) +
              (node['Rows Removed by Index Recheck'] ?? 0)),
        0,
      );

  it('no more for a reader who wrote 3,000 answers in the talks of others than for one with 300', async () => {
    const [b, other] = [await session(b1), await session(b2)];
    await addRule(
      { db: admin, keys: ctx.keys },
      { workspaceId: kenso, sentence: 'What Alice earns', principalIds: [aliceId] },
    );
    /** Alice's own words in talks between two agents of Bob's. */
    const answer = async (n: number, from: number) => {
      const made = await many(n, b, other, from);
      await rows(sql`
        insert into agent_messages (workspace_id, kind, state, from_person_id, to_id, to_person_id, by_person,
                                    created_at, talk_id, audience_id)
        select workspace_id, 'note', 'delivered', ${aliceId}, ${b.id}, ${bobId}, true, last_at, id, audience_id
          from agent_talks where id = any(${uuids(made)})`);
      await rows(sql`
        update agent_talks set messages = 2, person_ids = person_ids || ${aliceId}::uuid where id = any(${uuids(made)})`);
      await vacuumed('agent_talks', 'agent_talk_jobs', 'agent_messages', 'agent_talk_marks');
    };
    const pages = async () => {
      const { answer: shown, statements } = await recorded(aliceId, (c, who) =>
        getBoard(c, who, {}),
      );
      expect(shown.between).toMatchObject({ count: 99, more: true });
      let sum = 0;
      for (const statement of statements) {
        if (/^with range_0/.test(statement.sql)) sum += (await explained(aliceId, statement)).pages;
      }
      return sum;
    };
    await answer(300, 0);
    const few = await pages();
    await answer(2_700, 300);
    expect(await pages()).toBeLessThan(few + 100);
  }, 60_000);

  describe('with 20,000 talks and 5,000 jobs', () => {
    const jobId = (n: SQL) => sql`md5('job ' || ${n})::uuid`;
    const talkId = (n: SQL) => sql`md5('talk ' || ${n})::uuid`;
    const BIG = ['agent_talks', 'agent_jobs', 'agent_messages', 'agent_message_words'];
    let busy: string; // a job with a helper, 40 talks and 200 notes
    let helper: string;
    let talk: string;

    beforeEach(async () => {
      // New files for the tables: in those of the tests before, where a row goes hangs on whether autovacuum came.
      await rows(sql`truncate agent_talks, agent_sessions cascade`);
      // Every second job is Bob's. A talk is between two jobs, every third inside one, every
      // twentieth of a private session of Alice's. Of the older ones Alice marked 3,000.
      const [a, b] = [sql`(k % 5000)`, sql`((k * 7 + 1) % 5000)`];
      const owner = (n: SQL) =>
        sql`case ${n} % 2 when 0 then ${aliceId}::uuid else ${bobId}::uuid end`;
      const agent = async (as: Rest) =>
        (
          await one<{ id: string }>(sql`
          select principal_id as id from agent_sessions where id = ${(await session(as)).id}`)
        ).id;
      const [hers, his] = [await agent(a1), await agent(b1)];
      await rows(sql`
        insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                    job_id, harness, client_session)
        select ${jobId(sql`j`)}, ${kenso}, 'bulk' || j,
               case j % 2 when 0 then ${hers}::uuid else ${his}::uuid end, ${owner(sql`j`)},
               ${jobId(sql`j`)}, ${jobId(sql`j`)}, 'codex', 'bulk ' || j from generate_series(0, 4999) j`);
      await rows(sql`
        insert into agent_jobs (id, workspace_id, person_id, messages, notes, last_note_at,
                                open_messages, open_notes, open_last_at, open_last_note_at)
        select ${jobId(sql`j`)}, ${kenso}, ${owner(sql`j`)}, 9, 3, now() - make_interval(mins => j), 9, 3,
               now(), now() - make_interval(mins => j) from generate_series(0, 4999) j`);
      await rows(sql`
        insert into agent_talks (id, workspace_id, audience_id, crosses, job_ids, person_ids, messages,
                                 state, last_at)
        select ${talkId(sql`k`)}, ${kenso}, case k % 20 when 7 then ${aliceId}::uuid else ${kenso}::uuid end,
               k % 3 <> 0, case when k % 3 = 0 then array[${jobId(a)}]
                                when k % 500 = 1 then array[${jobId(sql`1000`)}, ${jobId(b)}]
                                else array[${jobId(a)}, ${jobId(b)}] end,
               case k % 20 when 7 then array[${aliceId}::uuid]
                           else array(select distinct unnest(array[${owner(a)}, ${owner(b)}])) end, 0,
               case when k % 50 = 1 then 'waiting' else 'open' end, now() - make_interval(mins => k)
          from generate_series(0, 19999) k`);
      await rows(sql`
        insert into agent_talk_marks (workspace_id, person_id, talk_id, done_at, starred_at, read_at)
        select ${kenso}, ${aliceId}, ${talkId(sql`k`)},
               case when k % 2 = 0 then now() end, case when k % 9 = 0 then now() end, now()
          from generate_series(0, 11999, 4) k`);
      await rows(sql`
        insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id,
                                    to_person_id, created_at, talk_id, audience_id)
        select ${kenso}, 'note', 'delivered', t.job_ids[1], s.person_id, t.job_ids[1], s.person_id,
               t.last_at, t.id, t.audience_id
          from agent_talks t join agent_sessions s on s.id = t.job_ids[1], generate_series(1, 2)`);
      await rows(sql`update agent_talks set messages = 2 where workspace_id = ${kenso}`);
      const lead = await one<{ id: string }>(sql`select ${jobId(sql`1000`)} as id`);
      busy = lead.id;
      helper = randomUUID();
      await rows(sql`
        insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                    parent_id, job_id, harness, client_session, client_agent)
        values (${helper}, ${kenso}, 'bulk1000.1', ${hers}, ${aliceId}, ${busy}, ${busy}, ${busy},
                'codex', 'bulk 1000', 'helper')`);
      await rows(sql`
        insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id,
                                    to_person_id, created_at, job_id, audience_id)
        select ${kenso}, 'note', 'delivered', ${helper}, ${aliceId}, ${busy}, ${aliceId},
               now() - make_interval(mins => n), ${busy}, ${kenso} from generate_series(1, 200) n`);
      talk = (await one<{ id: string }>(sql`select ${talkId(sql`501`)} as id`)).id;
      await vacuumed(...BIG, 'agent_sessions', 'agent_talk_jobs', 'agent_talk_marks', 'principals');
    }, 120_000);

    it('reads what it shows and no more, by the indexes made for it', async () => {
      const found: Record<string, number[]> = {};
      const measure = async (name: string, person: string, call: Call) => {
        const { answer, statements } = await recorded(person, call);
        const plans: Plan[] = [];
        const lists: Plan[] = [];
        const read: number[] = [];
        for (const statement of statements) {
          if (!/^(with|select|insert) /.test(statement.sql) || /^select from/.test(statement.sql)) {
            continue;
          }
          const { plan, pages } = await explained(person, statement);
          plans.push(plan);
          read.push(pages);
          if (statement.sql.startsWith('with range_0')) lists.push(plan);
          const what = `${name}: ${statement.sql.slice(0, 300)}`;
          expect(pages, what).toBeLessThanOrEqual(2_500);
          const whole = nodes(plan).filter((node) => node['Node Type'] === 'Seq Scan');
          expect(
            whole.map((node) => node['Relation Name']).filter((t) => BIG.includes(t)),
            what,
          ).toEqual([]);
        }
        found[name] = read;
        return { answer, plans, lists };
      };

      for (const [who, person] of [
        ['Alice', aliceId],
        ['Bob', bobId],
      ] as const) {
        const { answer, lists } = await measure(`board of ${who}`, person, (c, caller) =>
          getBoard(c, caller, {}),
        );
        expect(answer.between).toMatchObject({ count: 99, more: true });
        expect(answer.people).toHaveLength(2);
        expect(lists).toHaveLength(4);
        // At most 500 of what everybody reads, and 500 of what this reader alone does.
        for (const [i, plan] of lists.entries()) {
          const table = i < 3 ? 'agent_talks' : 'agent_jobs';
          expect(walked(plan, table), `list ${i} of ${who}`).toBeGreaterThan(0);
          expect(walked(plan, table), `list ${i} of ${who}`).toBeLessThanOrEqual(1_000);
        }
        // And no further than the count goes: Bob has nearly nothing marked done.
        if (who === 'Bob') expect(walked(lists[1] as Plan, 'agent_talks')).toBeLessThan(250);
      }
      await measure('board, one person', aliceId, (c, who) => getBoard(c, who, { person: bobId }));
      for (const list of [
        'all',
        'needs',
        'waiting',
        'between',
        'inside',
        'starred',
        'done',
      ] as const) {
        await measure(`list ${list}`, aliceId, (c, who) => listTalks(c, who, { list, limit: 50 }));
      }
      const { nextCursor } = await listTalks(ctx, as(aliceId), { list: 'between', limit: 50 });
      await measure('the next page', aliceId, (c, who) =>
        listTalks(c, who, { list: 'between', limit: 50, cursor: nextCursor as string }),
      );
      await measure('jobs', aliceId, (c, who) => listJobs(c, who, { limit: 40 }));
      await measure('a talk', aliceId, (c, who) => getTalk(c, who, { talk }));
      await measure('notes', aliceId, (c, who) => listNotes(c, who, { job: busy, limit: 20 }));
      await measure('a helper’s notes', bobId, (c, who) =>
        listNotes(c, who, { job: busy, agent: helper, limit: 20 }),
      );
      for (const person of [aliceId, bobId]) {
        const { answer, plans } = await measure('a job', person, (c, who) => getJob(c, who, busy));
        expect(answer.talks.count).toBeGreaterThan(20);
        expect(answer.helpers).toHaveLength(1);
        // Its talks come by the table made for it, and only they are read.
        const indexes = plans.flatMap(nodes).map((node) => node['Index Name']);
        expect(indexes).toContain('agent_talk_jobs_job_idx');
        for (const plan of plans) expect(walked(plan, 'agent_talks')).toBeLessThan(500);
      }
      // The pages of each statement, with --silent=false.
      if (process.env.BOARD_COSTS) console.log(JSON.stringify(found, null, 1));
    }, 120_000);

    it('no more for thousands of talks under a key, or for a message hidden in a job of a large workspace', async () => {
      const hers = talkId(sql`1`); // of her busy job
      // Alice knows her talks by messages with a key, and one by a key that she does not hold any more.
      await rows(sql`
        update agent_talk_jobs set seen_keys = array[${aliceId}::uuid] where person_id = ${aliceId}`);
      await rows(sql`
        update agent_talk_jobs set seen_keys = array[gen_random_uuid()] where talk_id = ${hers} and person_id = ${aliceId}`);
      await vacuumed('agent_talk_jobs');
      const listsOf = async (call: Call) => {
        const { statements } = await recorded(aliceId, call);
        const lists = statements.filter((one) => one.sql.startsWith('with range_0'));
        const read: number[] = [];
        for (const list of lists) read.push((await explained(aliceId, list)).pages);
        return read;
      };
      const [, ...shelves] = (await listsOf((c, who) => getBoard(c, who, {}))).slice(0, 4);
      const [ofJob] = await listsOf((c, who) => getJob(c, who, busy));
      // They were 475, 355 and 372, and 280. With each of her talks under a key read: 829, 842 and 852, and 642.
      for (const pages of shelves) expect(pages).toBeLessThan(650);
      expect(ofJob).toBeLessThan(450);

      // Most workspaces and people have one job, and from the sixth call on Postgres keeps the plan for one of those.
      const { org } = await one<{ org: string }>(
        sql`select organization_id as org from workspaces where id = ${kenso}`,
      );
      const other = (n: SQL, what: string) => sql`md5(${what} || ${n})::uuid`;
      await rows(sql`
        insert into workspaces (id, organization_id, name, slug)
        select ${other(sql`n`, 'workspace')}, ${org}, 'w' || n, 'small-' || n from generate_series(1, 300) n`);
      await rows(sql`
        insert into principals (id, kind, display_name) select ${other(sql`n`, 'person')}, 'user', 'p' || n
          from generate_series(1, 300) n`);
      await rows(sql`
        insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id, harness, client_session)
        select j, ${other(sql`n`, 'workspace')}, 'only', p, p, j, j, 'codex', 'only'
          from generate_series(1, 300) n, lateral (select ${other(sql`n`, 'job')} as j, ${other(sql`n`, 'person')} as p) one`);
      await rows(sql`
        insert into agent_jobs (id, workspace_id, person_id, messages, notes)
        select ${other(sql`n`, 'job')}, ${other(sql`n`, 'workspace')}, ${other(sql`n`, 'person')}, 1, 0
          from generate_series(1, 300) n`);
      const hidden = sql`array['00000000-0000-4000-8000-000000000001'::uuid]`;
      await rows(sql`
        insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id, to_person_id,
                                    created_at, talk_id, audience_id, access_keys)
        select ${kenso}, 'note', 'delivered', ${jobId(sql`501`)}, ${bobId}, ${busy}, ${aliceId}, now(), id, ${kenso}, ${hidden}
          from agent_talks where id = ${hers}`);
      await rows(sql`
        update agent_talks set access_keys = ${hidden}, messages = messages + 1 where id = ${hers}`);
      await vacuumed('agent_jobs', 'agent_messages');
      const read = await withPrincipal(ctx.db, as(aliceId), async (tx: Tx) => {
        const counted: number[] = [];
        for (let i = 0; i < 8; i += 1) {
          const { plan, rows } = await costOf(tx, `select * from agent_job_seen('${busy}')`);
          expect(plan['Actual Rows']).toBe(1);
          counted.push(rows);
        }
        return counted;
      });
      // By rows, as a plan that is made anew reads some pages for that. They were 1,612 and then 1,600, and 6,610
      // where the kept plan read the workspace's jobs.
      expect(Math.max(...read)).toBe(read[0]);
    }, 120_000);
  });
});
