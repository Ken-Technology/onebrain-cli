// DEV-33784: who a search on the message board answers, over HTTP. Each test builds what a reader may not
// read and then asks for it by every word: a message whose key they lost, a talk they are in with a message
// of others, a session that turned private after it wrote, a notice, and what a model wrote about any of
// these. Alice has an agent on her laptop and one on her server, Bob has one and reads as himself too, and
// Dora is a member who only reads. What an access check decides is written here by hand, as its job would.
import { closeDb, createDb } from '@onebrain/db';
import { type BoardSearch, encryptField } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { wordsOf } from '../../../packages/domain/src/messages/talks.ts';
import { type Rest, rest, type Stack, startStack } from './acceptance/helpers.ts';

let stack: Stack;
let laptop: Rest; // Alice's agent on one machine
let server: Rest; // and on another
let alice: Rest; // Alice herself
let bobs: Rest; // Bob's agent
let bob: Rest; // Bob himself
let dora: Rest; // a member with no agent
let workspaceId: string;
const person: Record<string, string> = {};

type Agent = { address: string; id: string; job: string; as: Rest; client: string };
let sessions = 0;
/** A new session, with `inside` a sub-agent of that one, with `parent` one more of its job. */
const session = async (as: Rest, input: Record<string, unknown> & { inside?: Agent } = {}) => {
  const { inside, ...more } = input;
  const client = inside?.client ?? `session-${++sessions}`;
  const reply = await as.put('agent-sessions', {
    harness: 'claude-code',
    session: client,
    state: 'working',
    ...(inside ? { agent: `sub-${++sessions}` } : {}),
    ...more,
  });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  const { address } = reply.body;
  const [row] = await stack.adminSql`
    select id, job_id from agent_sessions where address = ${address} and workspace_id = ${workspaceId}`;
  return { address, id: row?.id, job: row?.job_id, as, client } as Agent;
};
/** Its folder is marked private from now on. */
const turnPrivate = async ({ as, client }: Agent) => {
  const body = { harness: 'claude-code', session: client, state: 'working', private: true };
  expect((await as.put('agent-sessions', body)).status).toBe(200);
};
const send = async (from: Agent, to: Agent, text: string): Promise<string> => {
  const reply = await from.as.post('agent-messages', { from: from.address, to: to.address, text });
  expect(reply.status, JSON.stringify(reply.body)).toBe(201);
  return reply.body.data[0].id;
};
/** The agent changed the file, which tells whoever else did. */
const touch = async ({ as, address }: Agent, path: string, branch: string) => {
  const reply = await as.post('agent-files', { session: address, repo: 'acme-app', path, branch });
  expect([reply.status, reply.body]).toEqual([204, null]);
};
const talkOf = async (message: string): Promise<string> => {
  const [row] = await stack.adminSql`select talk_id from agent_messages where id = ${message}`;
  return row?.talk_id;
};

/** An access rule that is active from now on, for these people. */
const rule = async (...admits: string[]): Promise<string> => {
  const [row] = await stack.adminSql`
    insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by, activated_at)
    values (${workspaceId}, '\\x00', 'active', ${admits}::uuid[], ${person.admin as string}, now()) returning id`;
  return row?.id;
};
const admit = (id: string, ...admits: string[]) =>
  stack.adminSql`update access_rules set principal_ids = ${admits}::uuid[] where id = ${id}`;
/** What the job that judges messages writes: the rules that cover each, none for null. */
const judge = (messages: string[], keys: string[] | null = null) =>
  stack.adminSql`
    update agent_messages set access_keys = ${keys}::uuid[], access_checked_at = now()
     where id = any(${messages}::uuid[])`;
/** Every message there is, judged as one that no rule covers. */
const judgeAll = () =>
  stack.adminSql`
    update agent_messages set access_keys = null, access_checked_at = now()
     where workspace_id = ${workspaceId} and state in ('ready', 'delivered')`;

/**
 * What a model wrote about a talk or a job, with the words it is found by, as summaries.ts writes both.
 * `column`: its title, or for a job how it stands (`now_enc`), which may tell a talk's sentence.
 */
const summary = async (
  finds: 'talk' | 'job',
  id: string,
  text: string,
  open = true,
  column = 'title_enc',
) => {
  const { ctx } = stack;
  if (!ctx) throw new Error('This test runs in process only');
  const table = finds === 'talk' ? 'agent_talks' : 'agent_jobs';
  const db = createDb(stack.adminUrl, { max: 1 });
  try {
    await db.transaction(async (tx) => {
      const sealed = await encryptField(tx, ctx, workspaceId, `${table}.${column}`, id, text);
      await tx.execute(sql`
        update ${sql.identifier(table)} set ${sql.identifier(column)} = ${Buffer.from(sealed)},
               summarized_at = now() ${finds === 'job' ? sql`, summary_open = ${open}` : sql``}
         where id = ${id}`);
      const who =
        finds === 'talk'
          ? sql`select k.id, k.last_at, k.audience_id, k.person_ids, k.access_keys, k.access_checked_at
                  from agent_talks k where k.id = ${id}`
          : open
            ? sql`select j.id, coalesce(j.open_last_at, j.last_at), j.workspace_id, array[j.person_id],
                         null::uuid[], now() from agent_jobs j where j.id = ${id}`
            : sql`select j.id, j.last_at, j.person_id, array[j.person_id], null::uuid[], null::timestamptz
                    from agent_jobs j where j.id = ${id}`;
      await tx.execute(sql`
        insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids,
                                         access_keys, access_checked_at, stems)
        select r.id, ${workspaceId}, ${finds}, r.id, r.at, r.audience, r.people, r.keys, r.checked,
               agent_message_stems(${wordsOf(text)})
          from (${who}) r(id, at, audience, people, keys, checked)
        on conflict (id) do update
          set at = excluded.at, audience_id = excluded.audience_id, person_ids = excluded.person_ids,
              access_keys = excluded.access_keys, access_checked_at = excluded.access_checked_at,
              stems = excluded.stems`);
    });
  } finally {
    await closeDb(db);
  }
};

const search = async (as: Rest, q: string, limit = 50): Promise<BoardSearch> => {
  const reply = await as.post('agent-board/search', { q, limit });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body;
};
/** The ids of what a search found, in its order. */
const found = async (as: Rest, q: string, limit = 50) => {
  const { talks, jobs, notes } = (await search(as, q, limit)).found;
  return {
    talks: talks.data.map((hit) => hit.talk.id),
    jobs: jobs.data.map((hit) => hit.job),
    notes: notes.data.map((hit) => hit.note.id),
  };
};
const NONE = { talks: [], jobs: [], notes: [] };
/** A whole answer as it came. */
const raw = async (as: Rest, q: string, limit: number) => {
  const { status, body } = await as.post('agent-board/search', { q, limit });
  return JSON.stringify({ status, body });
};
/**
 * Each of these, typed whole and up to each letter of its last word from the fourth on, answers as a word
 * that nobody wrote does: no hit, no count and no `more`, for a page of one and a page of fifty. Each test
 * has animals of its own, so no shorter start is in a text the reader may read.
 */
const findsNothing = async (as: Rest, ...typed: string[]) => {
  for (const limit of [1, 50]) {
    const nobodys = await raw(as, 'nobodywroteit', limit);
    for (const words of typed) {
      const last = words.split(' ').at(-1) as string;
      const starts = Array.from({ length: Math.max(0, last.length - 3) }, (_, i) =>
        words.slice(0, words.length - i),
      );
      for (const q of [`${words} `, ...starts]) {
        expect(await raw(as, q, limit), `"${q}", ${limit}`).toBe(nobodys);
      }
    }
  }
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  const people = async (name: string) => rest(stack, await stack.token(`${name}@test`));
  const admin = await people('admin');
  for (const name of ['alice', 'bob', 'dora']) {
    const member = await admin.post('members', { email: `${name}@test`, role: 'editor' });
    expect(member.status).toBe(201);
  }
  [alice, bob, dora] = [await people('alice'), await people('bob'), await people('dora')];
  const agentOf = async (of: Rest, owner: string, name: string) => {
    const made = await of.post('agents', { name, owner: `${owner}@test` });
    const key = await of.post(`agents/${made.body.id}/keys`, {});
    expect(key.status, JSON.stringify(key.body)).toBe(201);
    return rest(stack, key.body.key);
  };
  laptop = await agentOf(alice, 'alice', 'alice-laptop');
  server = await agentOf(alice, 'alice', 'alice-server');
  bobs = await agentOf(bob, 'bob', 'bob-laptop');
  const on = await admin.patch('/v1/workspaces/kenso', { agentMessages: true });
  expect(on.body.agentMessages).toBe(true);
  const [row] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
  workspaceId = row?.id;
  for (const {
    id,
    email,
  } of await stack.adminSql`select id, email from principals where kind = 'user'`) {
    person[email.split('@')[0]] = id;
  }
  await stack.adminSql`
    update principals set display_name = initcap(split_part(email, '@', 1)) where kind = 'user'`;
}, 300_000);
afterAll(() => stack?.stop());

describe('a message with a key', () => {
  it('is no hit for its receiver once they lost the key, and its talk is theirs by what they may still read', async () => {
    const [a, g] = [await session(laptop), await session(bobs)];
    const covered = await send(a, g, 'The axolotl costs forty');
    const free = await send(a, g, 'The bonobo is free');
    const id = await talkOf(covered);
    const key = await rule(person.bob as string);
    try {
      await judge([covered], [key]);
      await judge([free]);
      // He holds the key: both are his.
      for (const q of ['axolotl', 'bonobo', 'axo'])
        expect(await found(bob, q)).toEqual({ ...NONE, talks: [id] });
      await admit(key);
      for (const as of [bob, bobs]) {
        await findsNothing(as, 'axolotl', 'axolotl costs', 'costs forty');
        // The other one was given to his agent and no rule covers it: the talk stays his by it, as on the
        // board (board-hidden.test.ts), and tells nothing of the one beside it.
        for (const q of ['bonobo', 'bonobo free', 'bono']) {
          expect(await found(as, q), q).toEqual({ ...NONE, talks: [id] });
          const answer = await raw(as, q, 50);
          for (const word of ['axolotl', 'forty'])
            expect(answer, `${q}: ${word}`).not.toContain(word);
        }
      }
      // Its sender's person reads it as ever, and whoever is in no way part of it reads nothing of it.
      expect(await found(alice, 'axolotl')).toEqual({ ...NONE, talks: [id] });
      await findsNothing(dora, 'axolotl', 'bonobo');
    } finally {
      await stack.adminSql`delete from access_rules where id = ${key}`;
      await judgeAll();
    }
  });

  it('is no place in a page, no time and no `more` for whoever may not read it', async () => {
    // Five talks with the word, newest last. The second and the fourth are covered.
    const [a, b] = [await session(laptop), await session(server)];
    const made: { id: string; talk: string }[] = [];
    for (let i = 0; i < 5; i++) {
      const [from, to] = [await session(laptop), await session(server)];
      const id = await send(from, to, `The echidna ${i} digs`);
      made.push({ id, talk: await talkOf(id) });
    }
    await send(a, b, 'Nothing of that animal here');
    const key = await rule();
    try {
      await judgeAll();
      await judge([made[1]?.id as string, made[3]?.id as string], [key]);
      const open = [4, 2, 0].map((i) => made[i]?.talk);
      const times = async () =>
        [
          ...(await stack.adminSql`
          select to_char(created_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at
            from agent_messages where id = any(${[4, 2, 0].map((i) => made[i]?.id as string)}::uuid[])
           order by created_at desc`),
        ].map((row) => row.at);
      for (const as of [bob, dora, bobs]) {
        for (const q of ['echidna', 'echid', 'echidna digs ']) {
          const all = (await search(as, q)).found.talks;
          expect(
            all.data.map((hit) => hit.talk.id),
            q,
          ).toEqual(open);
          expect(
            all.data.map((hit) => hit.at),
            q,
          ).toEqual(await times());
          expect(all.more).toBe(false);
          for (const limit of [1, 2, 3]) {
            const page = (await search(as, q, limit)).found.talks;
            expect(
              page.data.map((hit) => hit.talk.id),
              `${q}, ${limit}`,
            ).toEqual(open.slice(0, limit));
            expect(page.more, `${q}, ${limit}`).toBe(limit < 3);
          }
        }
      }
      expect((await found(alice, 'echidna')).talks).toEqual(made.map((one) => one.talk).reverse());
    } finally {
      await stack.adminSql`delete from access_rules where id = ${key}`;
      await judgeAll();
    }
  });
});

describe('a person in a talk', () => {
  it('finds it by their own words alone while a message of others in it is not theirs to read, and not by what was written about it', async () => {
    const [a, b] = [await session(laptop), await session(server)];
    const first = await send(a, b, 'The dugong budget is forty thousand');
    const id = await talkOf(first);
    // Bob answers on the board, and is one of the people of the talk from then on.
    const answer = await bob.post(`agent-board/talks/${id}/answer`, {
      text: 'Fine with the numbat',
    });
    expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    const [talk] =
      await stack.adminSql`select person_ids as people from agent_talks where id = ${id}`;
    expect(talk?.people).toContain(person.bob);
    expect((await found(bob, 'dugong')).talks).toEqual([id]);

    // A rule comes on. What Alice's agents wrote each other is hers until somebody judged it.
    const key = await rule();
    try {
      // A model writes its sentence about the talk meanwhile: it reads every message in it.
      await summary('talk', id, 'The pademelon budget was settled at forty thousand');
      expect((await found(alice, 'pademelon')).talks).toEqual([id]);
      expect((await found(alice, 'dugong')).talks).toEqual([id]);
      /** What he wrote himself finds it, and the answer holds no word of the rest. */
      const byHisOwn = async () => {
        expect(await found(bob, 'numbat')).toEqual({ ...NONE, talks: [id] });
        const answer = await raw(bob, 'numbat', 50);
        for (const word of ['dugong', 'pademelon', 'thousand', 'budget', 'settled']) {
          expect(answer, word).not.toContain(word);
        }
      };
      await findsNothing(bob, 'dugong', 'pademelon', 'thousand', 'budget settled');
      await byHisOwn();
      await findsNothing(dora, 'dugong', 'pademelon', 'numbat');
      // Judged, with a rule that covers it and does not admit him: the same.
      await judge([first], [key]);
      await findsNothing(bob, 'dugong', 'pademelon', 'thousand');
      await byHisOwn();
      await findsNothing(dora, 'dugong', 'pademelon', 'numbat');
      // Judged as one that no rule covers, and his own words too: everybody reads the talk again.
      await judgeAll();
      for (const as of [bob, dora]) {
        for (const q of ['dugong', 'pademelon', 'numbat'])
          expect((await found(as, q)).talks).toEqual([id]);
      }
    } finally {
      await stack.adminSql`delete from access_rules where id = ${key}`;
      await judgeAll();
    }
  });
});

describe('a session that turned private after it wrote', () => {
  it('is found by nobody but its own person from the next request on: its messages, its notes and its talks', async () => {
    const [a, b] = [await session(laptop), await session(server)];
    const helper = await session(laptop, { inside: a });
    const sent = await send(a, b, 'The quokka plan is ready');
    const got = await send(b, a, 'A wombat answer for you');
    const note = await send(helper, a, 'A bilby note inside the job');
    const id = await talkOf(sent);
    // One more talk of the server's job, which stays as it is.
    const other = await session(server);
    const stays = await talkOf(await send(b, other, 'The quokka count of the server'));
    for (const as of [bob, dora, bobs]) {
      expect(await found(as, 'quokka')).toEqual({ ...NONE, talks: [stays, id] });
      expect(await found(as, 'wombat')).toEqual({ ...NONE, talks: [id] });
      expect(await found(as, 'bilby')).toEqual({ ...NONE, notes: [note] });
    }
    const before = await raw(bob, 'quokka count', 50);

    await turnPrivate(a);
    for (const as of [bob, dora, bobs]) {
      await findsNothing(as, 'wombat', 'wombat answer', 'bilby', 'bilby note', 'quokka plan');
      // The talk beside it is all there is to find, with nothing more behind it.
      expect(await found(as, 'quokka')).toEqual({ ...NONE, talks: [stays] });
      expect((await search(as, 'quokka', 1)).found.talks).toMatchObject({ more: false });
      expect((await search(as, 'quo', 1)).found.talks).toMatchObject({ more: false });
    }
    expect(await raw(bob, 'quokka count', 50)).toBe(before);
    // Its own person, and her other agents, find all of it as before.
    for (const as of [alice, laptop, server]) {
      expect(await found(as, 'quokka')).toEqual({ ...NONE, talks: [stays, id] });
      expect(await found(as, 'wombat')).toEqual({ ...NONE, talks: [id] });
      expect(await found(as, 'bilby')).toEqual({ ...NONE, notes: [note] });
    }
    // As `onebrain message log` has it.
    const log = await bob.get('agent-messages?limit=100');
    expect(log.status, JSON.stringify(log.body)).toBe(200);
    const logged = log.body.data.map((one: { id: string }) => one.id);
    for (const hidden of [sent, got, note]) expect(logged).not.toContain(hidden);
  });

  it('takes along the notices that name it: who was given one keeps it, and nobody else finds it', async () => {
    const [c, g] = [await session(laptop, { task: 'Feed the tapir' }), await session(bobs)];
    await touch(c, 'src/tapir.ts', 'tapir-branch');
    await touch(g, 'src/tapir.ts', 'okapi-branch');
    const [notice] = await stack.adminSql`
      select talk_id as id from agent_messages where kind = 'notice' and about_id = ${c.id}`;
    const id = notice?.id as string;
    // With no rule the notice names the branch, and everybody reads it.
    for (const as of [bob, dora]) {
      expect((await found(as, 'tapir-branch')).talks).toEqual([id]);
      expect((await found(as, 'src/tapir.ts')).talks).toEqual([id]);
    }
    await turnPrivate(c);
    // Bob's agent was given the one and is named in the other: he and his agent keep both, as on the
    // board and in the log. To anybody else it is a word that nobody wrote.
    for (const as of [bob, bobs, alice]) {
      for (const q of ['tapir-branch', 'okapi-branch', 'src/tapir.ts']) {
        expect(await found(as, q), q).toEqual({ ...NONE, talks: [id] });
      }
    }
    await findsNothing(dora, 'tapir-branch', 'src/tapir.ts', 'okapi-branch', c.address, 'tapir');
  });

  it('takes along the notice that names it beside the session that notice is stored with', async () => {
    // Three change one file. The last one hears of both in one notice, which names two and stores one.
    const c = await session(laptop, { task: 'Feed the narwhal' });
    const x = await session(bobs, { task: 'Paint the ocelot' });
    const m = await session(bobs, { task: 'Wash the pangolin' });
    await touch(c, 'src/pond.ts', 'narwhal-branch');
    await touch(x, 'src/pond.ts', 'ocelot-branch');
    await touch(m, 'src/pond.ts', 'pangolin-branch');
    const [both, ...more] = await stack.adminSql`
      select id, talk_id as talk, about_id as about, state from agent_messages
       where kind = 'notice' and to_id = ${m.id}`;
    expect(more).toEqual([]);
    expect({ about: both?.about, state: both?.state }).toEqual({ about: x.id, state: 'ready' });
    // A model writes its sentence about that talk from the notice, and a job in it tells that sentence.
    await summary('talk', both?.talk, 'Three jobs meet in the pond, one on the narwhal branch');
    await summary('job', m.job, 'Shares the pond with the narwhal branch', true, 'now_enc');
    expect((await found(dora, 'narwhal')).jobs).toEqual([m.job]);

    /** Every place somebody reads that notice in, as text. */
    const reads = async (as: Rest, waitsFor?: Agent) => {
      const log = await as.get('agent-messages?limit=100');
      const talk = await as.get(`agent-board/talks/${both?.talk}`);
      const waiting =
        waitsFor && (await as.get(`agent-messages/waiting?session=${waitsFor.address}`));
      for (const reply of [log, waiting]) {
        if (reply) expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      }
      return {
        log: JSON.stringify(log.body),
        talk: JSON.stringify(talk.body),
        waiting: JSON.stringify(waiting?.body ?? null),
        search: await raw(as, 'narwhal', 50),
      };
    };
    const NAMES = ['narwhal', c.address];
    // Before: everybody reads that Alice's agent is on the narwhal branch, and Bob's agent is to be told.
    for (const [as, waitsFor] of [[bob], [dora], [bobs, m]] as [Rest, Agent?][]) {
      const before = await reads(as, waitsFor);
      for (const [place, text] of Object.entries(before)) {
        if (place === 'waiting' && !waitsFor) continue;
        expect(text, place).toContain('narwhal');
      }
    }

    await turnPrivate(c);
    // The notice that is stored with her session was given to Bob's other agent: Bob's side keeps that one,
    // in its own talk, and her own person does. It is the only thing that still names her session.
    const [stored] = await stack.adminSql`
      select id, talk_id as talk from agent_messages where kind = 'notice' and about_id = ${c.id}`;
    expect(stored?.talk).not.toBe(both?.talk);
    for (const [as, waitsFor] of [[bob], [dora], [bobs, m]] as [Rest, Agent?][]) {
      const after = await reads(as, waitsFor);
      const kept = as === dora ? [] : [stored?.id];
      // The notice that names it beside another has no text any more, for anybody, and no place tells
      // what it said: not the talk it is in, not the mail that waits, not what a model wrote from it.
      for (const name of NAMES) {
        expect(after.talk, `talk: ${name}`).not.toContain(name);
        expect(after.waiting, `waiting: ${name}`).not.toContain(name);
      }
      const logged = (JSON.parse(after.log) as { data: { id: string; text: string | null }[] })
        .data;
      expect(logged.find((one) => one.id === both?.id)?.text ?? null).toBeNull();
      expect(
        logged.filter((one) => NAMES.some((name) => one.text?.includes(name))).map((one) => one.id),
      ).toEqual(kept);
      for (const q of ['narwhal', 'narwhal-branch', 'Feed the narwhal']) {
        expect(await found(as, q), q).toEqual({
          ...NONE,
          talks: kept.length ? [stored?.talk] : [],
        });
      }
    }
    await findsNothing(dora, 'narwhal-branch', 'narwhal', c.address, 'Feed the narwhal');
    // What names nobody hidden stays: the other two still know of each other.
    expect((await found(bob, 'pangolin-branch')).talks.length).toBeGreaterThan(0);
    // Her own person finds the notice that was stored with her session.
    expect((await found(alice, 'narwhal-branch')).talks).toEqual([stored?.talk]);
  });

  it('and what a model wrote about a job that one of its sessions told', async () => {
    const [lead, b] = [await session(laptop), await session(server)];
    // One more session of the same job, started on another account: it has a folder of its own.
    const helper = await session(server, { parent: lead.address });
    expect(helper.job).toBe(lead.job);
    await send(helper, lead, 'The cassowary runs fast');
    await send(lead, b, 'A plain note to the server');
    await summary('job', lead.job, 'The job found that the cassowary runs fast');
    for (const as of [bob, dora]) expect((await found(as, 'cassowary')).jobs).toEqual([lead.job]);
    await turnPrivate(helper);
    for (const as of [bob, dora, bobs]) await findsNothing(as, 'cassowary', 'cassowary runs');
    expect((await found(alice, 'cassowary')).jobs).toEqual([lead.job]);
  });
});

describe('a notice of One Brain', () => {
  it('is found by its branch and its task by nobody it is not for, while a rule is on', async () => {
    const key = await rule();
    try {
      const [e, f] = [
        await session(laptop, { task: 'Raise the gecko salary' }),
        await session(server, { task: 'Count the iguana' }),
      ];
      const g = await session(bobs, { task: 'Paint the skink' });
      await touch(e, 'src/gecko.ts', 'zebu-secret-branch');
      await touch(f, 'src/gecko.ts', 'yak-hidden-branch');
      await touch(g, 'src/gecko.ts', 'skink-branch');
      const notices = await stack.adminSql`
        select id, to_id, about_id, talk_id from agent_messages
         where kind = 'notice' and (to_id = any(${[e.id, f.id, g.id]}::uuid[]))`;
      expect(notices.length).toBeGreaterThanOrEqual(4);
      // What Bob's agent got names no branch and no task of Alice's, so no word of them finds it.
      for (const as of [bob, bobs, dora]) {
        await findsNothing(
          as,
          'zebu-secret-branch',
          'yak-hidden-branch',
          'salary',
          'iguana',
          'zebu',
        );
      }
      // It is his by the file and by his own branch, and nobody else's before it was judged.
      const his = notices.filter((one) => one.to_id === g.id || one.about_id === g.id);
      const hisTalks = [...new Set(his.map((one) => one.talk_id))];
      const mine = await found(bob, 'src/gecko.ts');
      expect(mine.talks.length).toBeGreaterThan(0);
      for (const talk of mine.talks) expect(hisTalks).toContain(talk);
      await findsNothing(dora, 'src/gecko.ts', 'skink-branch', 'gecko');
      // No answer he gets holds a word of somebody else's task or branch.
      for (const q of ['src/gecko.ts', 'skink-branch', 'gecko', e.address, f.address]) {
        const answer = await raw(bob, q, 50);
        for (const word of ['salary', 'iguana', 'secret', 'zebu', 'Raise', 'Count']) {
          expect(answer, `${q}: ${word}`).not.toContain(word);
        }
      }
      // Alice finds her own.
      expect((await found(alice, 'zebu-secret-branch')).talks.length).toBeGreaterThan(0);
    } finally {
      await stack.adminSql`delete from access_rules where id = ${key}`;
      await judgeAll();
    }
  });
});

describe('what a model wrote about a job', () => {
  it('is no hit, and no place in a page, once nothing of the job is open to the reader', async () => {
    const jobs: string[] = [];
    for (let i = 0; i < 3; i++) {
      const [a, b] = [await session(laptop), await session(server)];
      await send(a, b, `A plain note ${i}`);
      await summary('job', a.job, `The job ${i} moved the kinkajou`);
      jobs.push(a.job);
    }
    expect((await found(bob, 'kinkajou')).jobs).toEqual(jobs.toReversed());
    // Every message of the newest one is covered now: its row is closed to everybody else.
    const key = await rule();
    try {
      await judgeAll();
      await stack.adminSql`
        update agent_jobs set access_checked_at = now() where workspace_id = ${workspaceId}`;
      await stack.adminSql`
        update agent_message_words set access_checked_at = now() where finds = 'job' and workspace_id = ${workspaceId}`;
      const covered = await stack.adminSql`
        select m.id from agent_messages m join agent_sessions s on s.id = m.from_id where s.job_id = ${jobs[2] as string}`;
      await judge(
        covered.map((row) => row.id),
        [key],
      );
      const [job] =
        await stack.adminSql`select open_messages as open from agent_jobs where id = ${jobs[2] as string}`;
      expect(job?.open).toBe(0);
      for (const as of [bob, dora]) {
        const page = (await search(as, 'kinkajou', 2)).found.jobs;
        expect(page.data.map((hit) => hit.job)).toEqual([jobs[1], jobs[0]]);
        expect(page.more).toBe(false);
        expect((await search(as, 'kinkajou', 1)).found.jobs).toMatchObject({ more: true });
      }
    } finally {
      await stack.adminSql`delete from access_rules where id = ${key}`;
      await judgeAll();
    }
  });
});
