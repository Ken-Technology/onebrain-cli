// DEV-33784: a search on the message board, over HTTP. The messages are sent through the API, and what
// a model writes about a talk or a job later is written here by hand. Alice has two agents, so what
// they write each other makes talks, and Bob is a member who only reads. Carol's workspace is another.
import { randomUUID } from 'node:crypto';
import { type Caller, closeDb, createDb, withPrincipal, withWorkspaceWorker } from '@onebrain/db';
import {
  type BoardSearch,
  boardParts,
  countMessage,
  encryptField,
  placeMessage,
  searchMessages,
} from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { wordsOf } from '../../../packages/domain/src/messages/talks.ts';
import { PAGES_READ } from '../../../packages/domain/test/helpers.ts';
import { recordingDb } from '../../../packages/domain/test/loop/helpers.ts';
import { type Rest, rest, type Stack, startStack } from './acceptance/helpers.ts';

let stack: Stack;
let laptop: Rest; // Alice's agent on one machine
let server: Rest; // and on another
let bob: Rest; // Bob himself
let carol: Rest; // in the workspace other
let workspaceId: string;

type Job = { id: string; jobId: string };
type Agent = { address: string; id: string; job: string; as: Rest; client: string };
let sessions = 0;
/** A new session, or with `inside` a sub-agent of that one. */
const session = async (as: Rest, input: Record<string, unknown> & { inside?: Agent } = {}) => {
  const { inside, ...rest } = input;
  const client = inside?.client ?? `session-${++sessions}`;
  const reply = await as.put('agent-sessions', {
    harness: 'claude-code',
    session: client,
    state: 'working',
    ...(inside ? { agent: `sub-${++sessions}` } : {}),
    ...rest,
  });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  const { address } = reply.body;
  const [row] = await stack.adminSql`
    select id, job_id from agent_sessions where address = ${address} and workspace_id = ${workspaceId}`;
  return { address, id: row?.id, job: row?.job_id, as, client } as Agent;
};
const send = async (from: Agent, to: Agent, text: string, needsReply = false): Promise<string> => {
  const reply = await from.as.post('agent-messages', {
    from: from.address,
    to: to.address,
    text,
    needsReply,
  });
  expect(reply.status, JSON.stringify(reply.body)).toBe(201);
  return reply.body.data[0].id;
};
/** The id of the talk a message is in. */
const talkOf = async (message: string): Promise<string> => {
  const [row] = await stack.adminSql`select talk_id from agent_messages where id = ${message}`;
  return row?.talk_id;
};
/** Two new jobs, and a talk between them with these messages. */
const talk = async (...messages: string[]): Promise<string> => {
  const [a, b] = [await session(laptop), await session(server)];
  const ids = [];
  for (const text of messages) ids.push(await send(a, b, text));
  return talkOf(ids[0] as string);
};
/** What a model writes about a talk or a job: each text sealed for its column, and its words for the search. */
const summary = async (
  finds: 'talk' | 'job',
  id: string,
  columns: Record<string, string>,
  text: string,
) => {
  const table = finds === 'talk' ? 'agent_talks' : 'agent_jobs';
  const { ctx } = stack;
  if (!ctx) throw new Error('This test runs in process only');
  const db = createDb(stack.adminUrl, { max: 1 });
  try {
    await db.transaction(async (tx) => {
      for (const [column, value] of Object.entries(columns)) {
        const sealed = await encryptField(tx, ctx, workspaceId, `${table}.${column}`, id, value);
        await tx.execute(sql`
          update ${sql.identifier(table)} set ${sql.identifier(column)} = ${Buffer.from(sealed)}
           where id = ${id}`);
      }
      await tx.execute(sql`
        insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids, stems)
        values (${id}, ${workspaceId}, ${finds}, ${id}, now(), ${workspaceId}, '{}',
                agent_message_stems(${wordsOf(text)}))`);
    });
  } finally {
    await closeDb(db);
  }
};

const search = async (q: string, limit?: number, as: Rest = laptop): Promise<BoardSearch> => {
  const reply = await as.post('agent-board/search', { q, ...(limit ? { limit } : {}) });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body;
};
const talks = async (q: string, as?: Rest) =>
  (await search(q, 50, as)).found.talks.data.map((hit) => hit.talk.id);
const EMPTY = { data: [], more: false };
const NOTHING = {
  found: { talks: EMPTY, jobs: EMPTY, notes: EMPTY },
  agents: [],
  people: [],
  jobs: [],
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  await stack.bootstrap('Other', 'carol@test', 'other');
  const people = async (name: string, workspace = 'kenso') =>
    rest(stack, await stack.token(`${name}@test`), workspace);
  const admin = await people('admin');
  for (const name of ['alice', 'bob']) {
    const member = await admin.post('members', { email: `${name}@test`, role: 'editor' });
    expect(member.status).toBe(201);
  }
  bob = await people('bob');
  carol = await people('carol', 'other');
  const alice = await people('alice');
  const agentOf = async (name: string) => {
    const made = await alice.post('agents', { name, owner: 'alice@test' });
    const key = await alice.post(`agents/${made.body.id}/keys`, {});
    expect(key.status, JSON.stringify(key.body)).toBe(201);
    return rest(stack, key.body.key);
  };
  laptop = await agentOf('alice-laptop');
  server = await agentOf('alice-server');
  for (const [as, slug] of [
    [admin, 'kenso'],
    [carol, 'other'],
  ] as const) {
    const on = await as.patch(`/v1/workspaces/${slug}`, { agentMessages: true });
    expect(on.body.agentMessages).toBe(true);
  }
  const [row] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
  workspaceId = row?.id;
}, 300_000);
afterAll(() => stack?.stop());

describe('what is found', () => {
  it('a message is there from the first letter to the last', async () => {
    const id = await talk('Billing is done');
    for (const q of ['b', 'bi', 'bil', 'bill', 'billi', 'billin', 'billing', 'billing ']) {
      expect(await talks(q), q).toContain(id);
    }
    // Also behind another word, while the next one is still a stop word.
    for (const q of ['billing i', 'billing is', 'is billing d', 'billing the done ']) {
      expect(await talks(q), q).toContain(id);
    }
    expect(await talks('billing donkey')).not.toContain(id);
  });

  it('a name of a file, code or a pull request, and its parts', async () => {
    const id = await talk('Both changed chargeCustomer in src/billing.ts, see DEV-431 and #2261');
    const names = ['billing ', 'charge ', 'customer ', '2261 ', '#2261', 'dev-431', 'DEV-431 '];
    for (const q of [...names, 'src/billing.ts', 'chargeCustomer ', 'src/bil', '"charge"']) {
      expect(await talks(q), q).toContain(id);
    }
    const hit = (await search('charge ', 50)).found.talks.data.find((h) => h.talk.id === id);
    const { text = '', marks = [] } = hit?.piece ?? {};
    expect(text).toBe('Both changed chargeCustomer in src/billing.ts, see DEV-431 and #2261');
    expect(marks.map(([start, end]) => text.slice(start, end))).toEqual(['chargeCustomer']);
  });

  it('any part of a path, a branch or an address, whole or half typed', async () => {
    const path =
      '/work/acme-app/.claude/worktrees/agent-messages-27/packages/db/sql/422-agent-message-search.sql';
    const branch = 'feature/agent-messages-board-rows-and-shapes-for-the-page-ops-33783-second';
    const link = 'https://linear.app/acmeco/issue/OPS-33588/some-title';
    const cases: [text: string, typed: string[]][] = [
      ['The branch fix/tabs-name-test-ops-33669 is merged', ['OPS-33669', 'ops-3', 'tabs-name ']],
      [`See ${link}.`, ['OPS-33588', 'OPS-33588 ', 'linear.app/acmeco/issue/OPS-33', link]],
      [
        `The definer is in ${path} now`,
        [path, `${path} `, '/work/acme-a', 'packages/db/sql/422-agent-message-search.sql', 'sql/4'],
      ],
      ['Look (https://github.com/acme/acme-app/pull/993) please', ['pull/993', 'pull/9']],
      [`I pushed ${branch}`, [branch, 'ops-33783', 'board-rows-and-sh']],
      ['Ask k7f2.1 about commit 02e74f1ab', ['k7f2.1', 'k7f', '02e74f1', '02e74f1ab ', '02e74f']],
    ];
    for (const [text, typed] of cases) {
      const id = await talk(text);
      for (const q of typed) expect(await talks(q), q).toContain(id);
    }
    // Its pieces somewhere in a text are not the name.
    const apart = await talk('Ask k7f2 about the 1 file in sql, not in db');
    expect(await talks('k7f2.1')).not.toContain(apart);
    expect(await talks('db/sql ')).not.toContain(apart);
    const [hit] = (await search('ops-33588')).found.talks.data;
    expect(hit?.piece.marks.map(([a, b]) => hit.piece.text.slice(a, b))).toEqual(['OPS-33588']);
  });

  it('what stands between < and >', async () => {
    const id = await talk('A List<Invoice> and <Button> renders, keep rate <limit and retries> 3');
    for (const q of ['invoice', 'List<Invoice>', 'button ', '<Button>', 'limit', 'retries ']) {
      expect(await talks(q), q).toContain(id);
    }
  });

  it('a word at each of its letters', async () => {
    const text = 'Running the setting: configuration, implementation, production, happy';
    const id = await talk(text);
    for (const word of text.toLowerCase().match(/[a-z]{4,}/g) ?? []) {
      for (let n = 1; n <= word.length; n++) {
        expect(await talks(word.slice(0, n)), word.slice(0, n)).toContain(id);
      }
    }
  });

  it('a word with an accent by the one without, and the other way round', async () => {
    const id = await talk('Das Café in țara, sagt Mu\u0308ller');
    const bare = await talk('The cafe in tara, says Muller');
    for (const q of [
      'cafe',
      'tara ',
      'muller',
      'café',
      'ţara',
      'țara ',
      'Müller',
      'Mu\u0308ller',
    ]) {
      expect(new Set(await talks(q)), q).toEqual(new Set([id, bare]));
    }
    const [hit] = (await search('muller caf')).found.talks.data.filter((h) => h.talk.id === id);
    expect(hit?.piece.marks.map(([a, b]) => hit.piece.text.slice(a, b))).toEqual([
      'Café',
      'Mu\u0308ller',
    ]);
  });

  it('a message with 80 paths by each of them', async () => {
    const paths = Array.from({ length: 80 }, (_, i) => `packages/area${i}/src/wombat${i}.test.ts`);
    const id = await talk(paths.join('\n'));
    for (const [i, path] of paths.entries()) {
      const q = i % 2 ? path : `wombat${i}.test`;
      expect(await talks(q), q).toContain(id);
    }
  });

  it('only a message with every word', async () => {
    const id = await talk('The harvest starts', 'The tractor is ready');
    expect(await talks('harvest tractor ')).toEqual([]);
    expect(await talks('harvest start ')).toEqual([id]);
    expect(await talks('tractor the ready ')).toEqual([id]);
    // Every text has a "the" and an "is", so neither is a match to show.
    const [hit] = (await search('the tractor is ')).found.talks.data;
    expect(hit?.piece).toEqual({ text: 'The tractor is ready', marks: [[4, 11]] });
  });

  it('nothing for no words, and nothing for a query of marks', async () => {
    for (const q of [' ', '   \n', '-- "', '\u0000']) expect(await search(q), q).toEqual(NOTHING);
    for (const q of ["it's\\x", "a' | 'b", '!(', ':*']) {
      expect((await laptop.post('agent-board/search', { q })).status, q).toBe(200);
    }
  });

  it('a talk by its title, a job by its summary, a note by its text, each newest first', async () => {
    const first = await talk('An older quasar');
    const titled = await talk('Nothing of it here');
    await summary(
      'talk',
      titled,
      { title_enc: 'Quasar counts are net', detail_enc: 'Both agree.' },
      'Quasar counts are net\nBoth agree.',
    );
    const lead = await session(laptop, { task: 'Look at the sky' });
    const helper = await session(laptop, { inside: lead, task: 'Count the stars twice' });
    const older = await send(helper, lead, 'The quasar is far');
    const newer = await send(lead, helper, 'Which quasar? The bright one');
    await summary(
      'job',
      lead.id,
      {
        label_enc: 'Sky',
        title_enc: 'Counting what shines',
        now_enc: 'Almost done',
        summary_enc: boardParts.seal([
          { text: 'It found ' },
          { text: 'one quasar', talk: first },
          { text: '.' },
        ]),
      },
      'Sky Counting what shines Almost done It found one quasar.',
    );
    await stack.adminSql`update agent_jobs set summary_open = true where id = ${lead.id}`;

    const { found, agents, people, jobs } = await search('quasar');
    // With the time of the message that matched, and not of the last one in the talk or the job.
    const [sent] = await stack.adminSql`
      select created_at from agent_messages where talk_id = ${first}`;
    expect(found.talks.data[1]?.at).toBe(new Date(sent?.created_at).toISOString());
    expect(found.jobs.data[0]?.at).toMatch(/^\d{4}-.*Z$/);
    expect(found.talks.data.map((hit) => [hit.talk.id, hit.piece])).toEqual([
      [titled, { text: 'Quasar counts are net Both agree.', marks: [[0, 6]] }],
      [first, { text: 'An older quasar', marks: [[9, 15]] }],
    ]);
    expect(found.jobs).toEqual({
      data: [
        {
          job: lead.id,
          notes: 2,
          at: found.jobs.data[0]?.at,
          piece: {
            text: 'Sky Counting what shines Almost done It found one quasar.',
            marks: [[50, 56]],
          },
        },
      ],
      more: false,
    });
    expect(found.notes.data.map((hit) => [hit.note.id, hit.job, hit.piece])).toEqual([
      [newer, lead.id, { text: 'Which quasar? The bright one', marks: [[6, 12]] }],
      [older, lead.id, { text: 'The quasar is far', marks: [[4, 10]] }],
    ]);
    // Everybody named is in the answer once, and nobody else.
    expect(agents.map((agent) => [agent.id, agent.name, agent.job])).toEqual([
      [lead.id, 'Sky lead', lead.id],
      [helper.id, 'Count the stars twice', lead.id],
    ]);
    const named = [...found.talks.data.flatMap((hit) => hit.talk.jobs), lead.id];
    expect(jobs.map((job) => job.id).sort()).toEqual([...new Set(named)].sort());
    expect(people).toEqual([{ id: jobs[0]?.person, name: 'alice', me: true }]);

    const one = await search('quasar', 1);
    expect(one.found.talks).toEqual({ data: [found.talks.data[0]], more: true });
    expect(one.found.jobs.more).toBe(false);
    expect(one.found.notes).toEqual({ data: [found.notes.data[0]], more: true });
    // The one that only says there are more names nobody.
    expect(one.jobs.map((job) => job.id)).not.toContain(found.talks.data[1]?.talk.jobs[0]);
    expect((await search('quasar', 2)).found.talks.more).toBe(false);
  });

  // The command line cleans what somebody typed, and leaves One Brain's own words (DEV-33603).
  it('says of a piece that it is from a notice, and of no other', async () => {
    const [a, b] = [await session(laptop), await session(server)];
    for (const { as, address } of [a, b]) {
      const file = { session: address, repo: 'acme-app', path: 'src/noticed-zebra.ts' };
      expect((await as.post('agent-files', file)).status).toBe(204);
    }
    await send(a, b, 'I look at noticed-okapi.ts');
    const hit = async (q: string) => (await search(q)).found.talks.data;
    const [notice, ...more] = await hit('noticed-zebra');
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ notice: true });
    expect(notice?.piece.text).toMatch(/^src\/noticed-zebra\.ts in acme-app was also changed by /);
    const [note] = await hit('noticed-okapi');
    expect(note?.talk.id).toBe(notice?.talk.id);
    expect(note).not.toHaveProperty('notice');
  });

  it('a talk by its title alone once the text is deleted', async () => {
    const [a, b] = [await session(laptop), await session(server)];
    const message = await send(a, b, 'The gazebo needs paint');
    const id = await talkOf(message);
    await summary('talk', id, { title_enc: 'The pergola is painted' }, 'The pergola is painted');
    expect(await talks('gazebo')).toEqual([id]);
    await stack.adminSql`update agent_messages set text_enc = null where id = ${message}`;
    expect(await talks('gazebo')).toEqual([]);
    const { talks: hits } = (await search('pergola')).found;
    expect(hits.data.map((hit) => [hit.talk.id, hit.piece.text])).toEqual([
      [id, 'The pergola is painted'],
    ]);
  });
});

describe('who finds what', () => {
  /** A whole answer as it came, for the first word in place of the second. */
  const raw = async (as: Rest, q: string, limit: number) => {
    const { status, body } = await as.post('agent-board/search', { q, limit });
    return JSON.stringify({ status, body });
  };

  it('a teammate finds what everybody may read, and of a private session nothing at all', async () => {
    const open = await talk('The walrus is open to all');
    expect(await talks('walrus', bob)).toEqual([open]);
    const [a, b] = [await session(laptop, { private: true }), await session(server)];
    const helper = await session(laptop, { inside: a });
    // More of them than the limit, so `more` would tell.
    for (let i = 0; i < 3; i++) {
      await send(a, b, `The narwhal ${i} is hidden`);
      await send(helper, a, `A narwhal note ${i}`);
    }
    const mine = await search('narwhal', 2);
    expect(mine.found.talks.data).toHaveLength(1);
    expect(mine.found.notes).toMatchObject({ more: true });
    for (const limit of [1, 2, 50]) {
      const nobodys = await raw(bob, 'nobodywrotethis', limit);
      expect(JSON.parse(nobodys)).toEqual({ status: 200, body: NOTHING });
      expect(await raw(bob, 'narwhal', limit)).toBe(nobodys);
      expect(await raw(bob, 'narwhal hidden ', limit)).toBe(nobodys);
      expect(await raw(carol, 'narwhal', limit)).toBe(nobodys);
      expect(await raw(carol, 'walrus', limit)).toBe(nobodys);
    }
  });

  it('a text under a rule is found by those the rule admits, and a talk it is in by nobody else', async () => {
    const [a, b] = [await session(laptop), await session(server)];
    const message = await send(a, b, 'The ibex costs 40');
    await send(a, b, 'The okapi is free');
    const id = await talkOf(message);
    const nobodys = await raw(bob, 'nobodywrotethis', 10);
    expect(await talks('ibex', bob)).toEqual([id]);
    const [rule] = await stack.adminSql`
      insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by, activated_at)
      select ${workspaceId}, '\\x00', 'active', '{}', id, now() - interval '1 hour'
        from principals where email = 'admin@test' returning id`;
    try {
      // What the job that judges messages will write.
      const keys = [rule?.id];
      await stack.adminSql`
        update agent_messages set access_checked_at = now(),
               access_keys = case when id = ${message} then ${keys}::uuid[] end where talk_id = ${id}`;
      await stack.adminSql`
        update agent_message_words set access_checked_at = now(),
               access_keys = case when id = ${message} then ${keys}::uuid[] end where found_id = ${id}`;
      await stack.adminSql`
        update agent_talks set access_checked_at = now(), access_keys = ${keys}::uuid[] where id = ${id}`;
      expect(await talks('ibex')).toEqual([id]);
      expect(await raw(bob, 'ibex', 10)).toBe(nobodys);
      // They may read this message, and not the talk it is in.
      expect(await raw(bob, 'okapi', 10)).toBe(nobodys);
      await stack.adminSql`
        update access_rules set principal_ids = array(select id from principals where email = 'bob@test')
         where id = ${rule?.id}`;
      expect(await talks('ibex', bob)).toEqual([id]);
    } finally {
      await stack.adminSql`delete from access_rules where id = ${rule?.id}`;
    }
  });

  it('a message that waits for its check, or was refused, by nobody, and nothing tells of it', async () => {
    const [a, b] = [await session(laptop), await session(server)];
    const ctx = stack.ctx;
    if (!ctx) throw new Error('This test runs in process only');
    const id = await talkOf(await send(a, b, 'The pangolin that everybody may read'));
    const db = createDb(stack.adminUrl, { max: 1 });
    const waiting = async (state: string, text: string) => {
      const message = randomUUID();
      const sealed = await db.transaction((tx) =>
        encryptField(tx, ctx, workspaceId, 'agent_messages.text_enc', message, text),
      );
      await stack.adminSql`
        insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id, to_person_id, text_enc)
        select ${message}, ${workspaceId}, 'note', ${state}, f.id, f.person_id, t.id, t.person_id, ${Buffer.from(sealed)}
          from agent_sessions f, agent_sessions t where f.id = ${a.id} and t.id = ${b.id}`;
      return message;
    };
    try {
      const nobodys = await raw(laptop, 'nobodywrotethis', 1);
      const checking = await waiting('checking', 'A pangolin in a kayak');
      await waiting('refused', 'A pangolin in a kayak');
      for (const as of [laptop, server, bob]) {
        for (const q of ['kayak', 'pangolin kay']) expect(await raw(as, q, 1)).toBe(nobodys);
        // One hit and no more, also for a page that is full with it.
        const { talks: found, notes } = (await search('pangolin', 1, as)).found;
        expect(found).toMatchObject({ data: [{ talk: { id, messages: 1 } }], more: false });
        expect(notes).toEqual(EMPTY);
      }
      // Checked, it is delivered and gets its words with that.
      await withWorkspaceWorker(db, workspaceId, async (tx) => {
        const text = 'A pangolin in a kayak';
        const [from, to] = [a, b].map((one) => ({ id: one.id, jobId: one.job })) as [Job, Job];
        const placed = await placeMessage(tx, ctx, workspaceId, {
          from,
          to,
          kind: 'note',
          questionId: null,
          text,
        });
        await tx.execute(sql`
          update agent_messages set state = 'ready', ready_at = now(), access_checked_at = now(),
                 talk_id = ${placed.talkId}::uuid, job_id = ${placed.jobId}::uuid, audience_id = ${placed.audienceId}::uuid
           where id = ${checking}::uuid`);
        await countMessage(tx, checking, text);
      });
      expect(await talks('kayak', bob)).toEqual([id]);
    } finally {
      await closeDb(db);
    }
  });

  it('what a model wrote about a talk is no hit and is not shown while a rule may hide a name in it', async () => {
    const [a, b] = [await session(laptop), await session(server)];
    const message = await send(a, b, 'The ocelot is loose');
    const id = await talkOf(message);
    const other = await talk('Another ocelot');
    await summary('talk', id, { title_enc: 'The secret lynx job lost it' }, 'The secret lynx job');
    // Two people are in it: who is alone in a talk reads the names of their own jobs.
    const both = async (...ids: string[]) => stack.adminSql`
      update agent_talks set summarized_at = now() - interval '2 hours',
             person_ids = array(select id from principals where email in ('alice@test', 'bob@test'))
       where id = any(${ids}::uuid[])`;
    await both(id);
    for (const as of [laptop, bob]) expect(await talks('lynx', as)).toEqual([id]);
    const [rule] = await stack.adminSql`
      insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by, activated_at)
      select ${workspaceId}, '\\x00', 'active', '{}', id, now() - interval '1 hour'
        from principals where email = 'admin@test' returning id`;
    try {
      // The messages were judged since, and everybody may read them.
      for (const table of ['agent_messages', 'agent_talks']) {
        const key = table === 'agent_talks' ? 'id' : 'talk_id';
        await stack.adminSql`
          update ${stack.adminSql(table)} set access_checked_at = now()
           where ${stack.adminSql(key)} = any(${[id, other]}::uuid[])`;
      }
      await stack.adminSql`
        update agent_message_words set access_checked_at = now(),
               person_ids = array(select id from principals where email in ('alice@test', 'bob@test'))
         where found_id = any(${[id, other]}::uuid[])`;
      for (const as of [laptop, bob]) {
        const nobodys = await raw(as, 'nobodywrotethis', 1);
        expect(await raw(as, 'lynx', 1)).toBe(nobodys);
        // Its message is still a hit, by its own words, and does not carry the title.
        const { talks: found } = (await search('ocelot', 1, as)).found;
        expect(found.more).toBe(true);
        const all = (await search('ocelot', 50, as)).found.talks.data;
        expect(all.map((hit) => hit.talk.id)).toEqual([other, id]);
        expect(all[1]?.talk.title).toBe('The ocelot is loose');
        expect(JSON.stringify(all)).not.toContain('lynx');
      }
      // Written anew since the rule: everybody reads it again.
      await stack.adminSql`update agent_talks set summarized_at = now() where id = ${id}`;
      for (const as of [laptop, bob]) {
        const [hit] = (await search('lynx', 1, as)).found.talks.data;
        expect(hit?.piece.text).toBe('The secret lynx job lost it');
      }
    } finally {
      await stack.adminSql`delete from access_rules where id = ${rule?.id}`;
    }
  });

  it('takes 200 characters and 50 hits, and words of nothing but signs', async () => {
    for (const body of [
      { q: 'x'.repeat(200), limit: 50 },
      { q: `${'a '.repeat(99)}ab` },
      { q: '?!' },
    ]) {
      const reply = await laptop.post('agent-board/search', body);
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    }
  });

  it('no answer to a wrong request holds what was typed', async () => {
    const secret = 'zzsecretword';
    const wrong = [
      { q: `${secret} ${'x'.repeat(200)}` },
      { q: [secret] },
      { q: secret, limit: secret },
      { [secret]: 1 },
    ];
    for (const body of wrong) {
      const reply = await laptop.post('agent-board/search', body);
      expect(reply.status).toBe(400);
      expect(JSON.stringify(reply.body)).not.toContain(secret);
    }
    const url = `${stack.url}/v1/workspaces/kenso/agent-board/search`;
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${await stack.token('bob@test')}`,
    };
    const broken = await fetch(url, { method: 'POST', headers, body: `{"q":"${secret}` });
    expect(broken.status).toBe(400);
    expect(await broken.text()).not.toContain(secret);
  });
});

describe('what it costs', () => {
  const app = () => createDb(stack.appUrl, { max: 1 });
  let caller: Caller;
  beforeAll(async () => {
    const [row] = await stack.adminSql`select id from principals where email = 'alice@test'`;
    caller = {
      principalId: row?.id,
      kind: 'user',
      displayName: 'alice@test',
      email: 'alice@test',
      workspaceId,
      workspaceSlug: 'kenso',
      role: 'editor',
      ownerPrincipalId: null,
      actsAs: row?.id,
      scopes: ['read', 'write', 'remember'],
      pathPrefix: null,
      via: 'rest',
      requestId: 'test',
    };
  });
  /** One search with every statement it sent, the settings of its transactions among them. */
  const recorded = async (q: string, limit = 10) => {
    if (!stack.ctx) throw new Error('This test runs in process only');
    const db = app();
    try {
      const { db: recording, statements } = recordingDb(db, { selects: true });
      const answer = await searchMessages({ ...stack.ctx, db: recording }, caller, { q, limit });
      return { answer, statements };
    } finally {
      await closeDb(db);
    }
  };

  it('at most 10 statements, the same for 3 hits and for 300', async () => {
    for (let i = 0; i < 3; i++) await talk(`The lemur ${i} jumps`);
    const [a, b] = [await session(laptop), await session(server)];
    const helper = await session(laptop, { inside: a });
    await send(a, b, 'The gibbon jumps');
    await send(helper, a, 'The gibbon and the lemur sleep');
    // 150 talks and 150 notes more, as copies of those two.
    for (const kind of ['talk', 'note']) {
      await stack.adminSql`
        with one as (
          select m.*, w.stems from agent_messages m join agent_message_words w on w.id = m.id
           where w.stems @@ 'gibbon' and w.finds = ${kind} order by m.created_at limit 1),
        ids as materialized (select gen_random_uuid() as id, gen_random_uuid() as talk, n from generate_series(1, 150) n),
        talks as (
          insert into agent_talks (id, workspace_id, audience_id, crosses, job_ids, person_ids, messages)
          select ids.talk, k.workspace_id, k.audience_id, true, k.job_ids, k.person_ids, 1
            from ids, one join agent_talks k on k.id = one.talk_id returning id),
        sent as (
          insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                      to_person_id, talk_id, job_id, audience_id, created_at)
          select ids.id, workspace_id, kind, state, from_id, from_person_id, to_id, to_person_id,
                 case when ${kind} = 'talk' then ids.talk end, job_id, audience_id, created_at - n * interval '1 s'
            from ids, one returning id)
        insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids, stems)
        select ids.id, workspace_id, ${kind}, case when ${kind} = 'talk' then ids.talk else ids.id end,
               created_at - n * interval '1 s', audience_id, array[from_person_id], stems from ids, one`;
    }
    const few = await recorded('lemur');
    const many = await recorded('gibbon', 50);
    expect(few.answer.found.talks.data).toHaveLength(3);
    for (const group of [many.answer.found.talks, many.answer.found.notes]) {
      expect(group.data).toHaveLength(50);
      expect(group.more).toBe(true);
    }
    expect(many.statements.length).toBeLessThanOrEqual(10);
    expect(many.statements.map((s) => s.sql)).toEqual(few.statements.map((s) => s.sql));
  });

  it('reads the text of the hits alone: at most 2 times the limit and 2', async () => {
    for (let i = 0; i < 6; i++) {
      const id = await talk(`The tapir ${i} eats`);
      await summary('talk', id, { title_enc: 'About an animal' }, 'About an animal');
    }
    const lead = await session(laptop);
    const helper = await session(laptop, { inside: lead });
    for (let i = 0; i < 6; i++) await send(helper, lead, `A tapir note ${i}`);
    const { answer, statements } = await recorded('tapir', 2);
    expect(answer.found.talks).toMatchObject({ more: true, data: [{}, {}] });
    expect(answer.found.notes).toMatchObject({ more: true, data: [{}, {}] });
    // The one statement that reads texts, again.
    const texts = statements.filter((s) => s.sql.includes('m.text_enc'));
    expect(texts).toHaveLength(1);
    const ids = JSON.stringify(texts[0]?.params).match(/[0-9a-f]{8}-[0-9a-f-]{27}/g) ?? [];
    expect(new Set(ids).size).toBe(2 * 2 + 2);
  });

  it('few pages among 20,000 messages, read by time', async () => {
    const [a, b] = [await session(laptop), await session(server)];
    const helper = await session(laptop, { inside: a });
    await send(a, b, 'A first message');
    // 8 in 100 are in 200 talks. "common" is in 3 of 10 messages and "rarely" in 8 old ones.
    await stack.adminSql`
      insert into agent_talks (id, workspace_id, audience_id, crosses, job_ids, person_ids, messages)
      select md5('talk' || t)::uuid, ${workspaceId}, ${workspaceId}, true, ${[a.job, b.job]}::uuid[],
             ${[caller.principalId]}::uuid[], 8 from generate_series(0, 199) t`;
    await stack.adminSql`
      insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, talk_id, job_id, audience_id, created_at)
      select md5('message' || n)::uuid, ${workspaceId}, 'note', 'delivered', ${a.id}, ${caller.principalId},
             case when n % 25 < 2 then ${b.id}::uuid else ${helper.id}::uuid end, ${caller.principalId},
             case when n % 25 < 2 then md5('talk' || n / 100)::uuid end,
             case when n % 25 >= 2 then ${a.job}::uuid end, ${workspaceId},
             now() - interval '1 hour' - (20000 - n) * interval '1 minute'
        from generate_series(1, 20000) n order by n`;
    await stack.adminSql`
      insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids, stems)
      select id, workspace_id, case when talk_id is null then 'note' else 'talk' end, coalesce(talk_id, id),
             created_at, audience_id, array[from_person_id, to_person_id],
             array_to_tsvector(array(select distinct 'w' || (abs(hashtext(id::text || g)) % 4000) from generate_series(1, 20) g)
               || case when n % 10 < 3 then '{common}'::text[] else '{}' end
               || case when n % 2500 = 7 and n < 20000 then '{rare}'::text[] else '{}' end)
        from (select m.*, n from generate_series(1, 20000) n join agent_messages m on m.id = md5('message' || n)::uuid) x
       order by n`;
    await stack.adminSql`vacuum (analyze) agent_message_words`;
    await stack.adminSql`analyze agent_messages`;
    await stack.adminSql`analyze agent_talks`;

    const db = app();
    try {
      /** The search statement of a search, run again as the same role: its pages, and whether it went by time. */
      const pages = async (q: string) => {
        const { statements } = await recorded(q);
        const search = statements.filter((s) => s.sql.includes('agent_words_matching'));
        expect(search).toHaveLength(1);
        const { sql: text, params } = search[0] as (typeof statements)[number];
        return withPrincipal(db, caller, async (tx) => {
          const scans = async () => {
            const [row] = await tx.execute<{ time: number; seq: number; pages: number }>(sql`
              select pg_stat_get_xact_numscans('agent_message_words_time_idx'::regclass)::int as time,
                     pg_stat_get_xact_numscans('agent_message_words'::regclass)::int as seq,
                     ${PAGES_READ} as pages`);
            return row as { time: number; seq: number; pages: number };
          };
          const before = await scans();
          // The parameters go back to where they were.
          const again = sql.join(
            text
              .split(/\$\d+/)
              .flatMap((part, i) =>
                i === 0 ? [sql.raw(part)] : [sql`${params[i - 1]}`, sql.raw(part)],
              ),
          );
          const [plan] = await tx.execute<Record<string, [{ Plan: Record<string, number> }]>>(
            sql`explain (analyze, format json) ${again}`,
          );
          const after = await scans();
          const top = plan?.['QUERY PLAN']?.[0].Plan ?? {};
          return {
            rows: top['Actual Rows'],
            pages: after.pages - before.pages,
            time: after.time - before.time,
            seq: after.seq - before.seq,
          };
        });
      };
      // A new connection first reads what Postgres knows about the tables. The API's are not new.
      await pages('common ');
      const common = await pages('common ');
      const rare = await pages('rare ');
      const none = await pages('nobodywrotethis ');
      expect(common.rows).toBeGreaterThanOrEqual(22);
      expect(rare.rows).toBeGreaterThan(0);
      expect(none.rows).toBe(0);
      expect(common.pages).toBeLessThan(2_500);
      expect(rare.pages).toBeLessThan(600);
      expect(none.pages).toBeLessThan(600);
      for (const read of [common, rare, none]) {
        expect(read.time).toBeGreaterThan(0);
        expect(read.seq).toBe(0);
      }
    } finally {
      await closeDb(db);
    }
  }, 120_000);
});
