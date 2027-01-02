// DEV-33726: GET agent-messages, what was said between agents. Everybody in the workspace reads every
// talk. Alice has an agent on her laptop and one on her server, Bob has one, and Carol's is in another
// workspace. What one page reads at 20,000 messages is in
// packages/domain/test/messages/log-plans.test.ts.
import { randomUUID } from 'node:crypto';
import { withPrincipal } from '@onebrain/db';
import { authenticateAgentKey, type Ctx, encryptField, listMessages } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordingDb } from '../../../packages/domain/test/loop/helpers.ts';
import { type Json, type Rest, rest, type Stack, startStack } from './acceptance/helpers.ts';

const NO_AGENT = { error: { code: 'not_found', message: 'No such agent' } };
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

let stack: Stack;
let admin: Rest;
let laptop: Rest; // Alice's agent on one machine
let server: Rest; // and on another
let bob: Rest;
let carol: Rest; // in the workspace other
const keys = new Map<Rest, string>();

let sessions = 0;
/** Registers a session, a new one unless `session` names it, and answers its address. */
const put = async (as: Rest, input: Record<string, unknown> = {}): Promise<string> => {
  const reply = await as.put('agent-sessions', {
    harness: 'claude-code',
    session: `session-${++sessions}`,
    state: 'working',
    ...input,
  });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body.address;
};
const send = async (as: Rest, body: Record<string, unknown>): Promise<Json> => {
  const reply = await as.post('agent-messages', body);
  expect(reply.status, JSON.stringify(reply.body)).toBe(201);
  return reply.body.data[0];
};
const log = async (as: Rest, query = ''): Promise<Json[]> => {
  const reply = await as.get(`agent-messages${query}`);
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body.data;
};
const wordsOf = (page: Json[]) => page.map(({ text }) => text);
const texts = async (as: Rest, query = '') => wordsOf(await log(as, query));

/** A new agent of a person, who asks for it, with one key for each of `limits`. */
const agentWith = async (
  token: string,
  owner: string,
  name: string,
  limits: Json[],
  workspace = 'kenso',
): Promise<Rest[]> => {
  const as = rest(stack, token, workspace);
  const made = await as.post('agents', { name, owner });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const agents: Rest[] = [];
  for (const limit of limits) {
    const key = await as.post(`agents/${made.body.id}/keys`, limit);
    expect(key.status).toBe(201);
    const agent = rest(stack, key.body.key, workspace);
    keys.set(agent, key.body.key);
    agents.push(agent);
  }
  return agents;
};
const agentOf = async (token: string, owner: string, name: string, workspace?: string) =>
  (await agentWith(token, owner, name, [{}], workspace))[0] as Rest;
/** The agent of a new member, who has no messages yet. */
const newcomer = async (name: string) => {
  const member = await admin.post('members', { email: `${name}@test`, role: 'editor' });
  expect(member.status).toBe(201);
  return agentOf(await stack.token(`${name}@test`), `${name}@test`, `${name}-laptop`);
};

/**
 * A message the API does not make yet, straight into the table. `from` null: a notice to `to`. Every
 * member may read it once it is ready, but where an access rule covers it (`rule`).
 */
const insert = async (
  from: string | null,
  to: string,
  state: string,
  text: string,
  rule?: string,
) => {
  const [t] = await stack.adminSql`select * from agent_sessions where address = ${to}`;
  const [f] = from
    ? await stack.adminSql`select * from agent_sessions where address = ${from}`
    : [undefined];
  const id = randomUUID();
  const ctx = stack.ctx as Ctx;
  const caller = await authenticateAgentKey(ctx, keys.get(laptop) as string, 'kenso', 'rest');
  const sealed = await withPrincipal(ctx.db, caller, (tx) =>
    encryptField(tx, ctx, t?.workspace_id, 'agent_messages.text_enc', id, text),
  );
  await stack.adminSql`
    insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                to_person_id, text_enc, audience_id, access_keys)
    values (${id}, ${t?.workspace_id}, ${from ? 'note' : 'notice'}, ${state}, ${f?.id ?? null},
            ${f?.person_id ?? t?.person_id}, ${t?.id}, ${t?.person_id}, ${Buffer.from(sealed)},
            ${t?.workspace_id}, ${rule ? [rule] : null})`;
  return id;
};

const turn = async (on: boolean) => {
  const reply = await admin.patch('/v1/workspaces/kenso', { agentMessages: on });
  expect(reply.body.agentMessages).toBe(on);
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  await stack.bootstrap('Other', 'carol@test', 'other');
  const token = async (name: string) => stack.token(`${name}@test`);
  admin = rest(stack, await token('admin'));
  laptop = await newcomer('alice');
  server = await agentOf(await token('alice'), 'alice@test', 'alice-server');
  bob = await newcomer('bob');
  carol = await agentOf(await token('carol'), 'carol@test', 'carol-laptop', 'other');
  await turn(true);
  const other = rest(stack, await token('carol'));
  expect(
    (await other.patch('/v1/workspaces/other', { agentMessages: true })).body.agentMessages,
  ).toBe(true);
}, 300_000);
afterAll(() => stack?.stop());

it('a question and its answer: newest first, with who wrote to whom and what it answers', async () => {
  const [boss, worker] = [await put(laptop), await put(server)];
  const question = await send(laptop, {
    from: boss,
    to: worker,
    text: 'Port 8080 or 9090?',
    needsReply: true,
  });
  const answer = await send(server, { from: worker, replyTo: question.ref, text: '9090' });
  const alice = expect.stringMatching(/^alice/);
  const both = [
    {
      id: answer.id,
      kind: 'answer',
      from: worker,
      fromWho: alice,
      to: boss,
      toWho: alice,
      text: '9090',
      state: 'ready',
      replyTo: question.id,
      sentAt: expect.stringMatching(ISO),
    },
    {
      id: question.id,
      kind: 'question',
      from: boss,
      fromWho: alice,
      to: worker,
      toWho: alice,
      text: 'Port 8080 or 9090?',
      state: 'ready',
      replyTo: null,
      sentAt: expect.stringMatching(ISO),
    },
  ];
  // Her other key reads the same, and so does Bob's: it is the log of the workspace.
  for (const reader of [laptop, server, bob]) expect(await log(reader, '?limit=2')).toEqual(both);
  expect(await log(carol)).toEqual([]);
});

describe('with one agent', () => {
  it('only what it sent and got, a message to itself once', async () => {
    const [one, two, three] = [await put(laptop), await put(laptop), await put(server)];
    await send(laptop, { from: one, to: two, text: 'sent' });
    await send(laptop, { from: two, to: three, text: 'between the others' });
    await send(server, { from: three, to: one, text: 'received' });
    await send(laptop, { from: one, to: one, text: 'to itself' });
    expect(await texts(laptop, `?with=${one}`)).toEqual(['to itself', 'received', 'sent']);
    expect(await texts(laptop, `?with=${three}`)).toEqual(['received', 'between the others']);
    expect(await log(laptop, `?with=${await put(laptop)}`)).toEqual([]);
  });

  it('one that is not there, of another workspace or private to somebody else: the same 404', async () => {
    for (const address of ['zzzz', await put(carol), await put(bob, { private: true })]) {
      const reply = await laptop.get(`agent-messages?with=${address}`);
      expect([address, reply.status, reply.body]).toEqual([address, 404, NO_AGENT]);
    }
  });
});

describe('page by page', () => {
  let reader: Rest;
  let one: string;
  const sent = ['1', '2', '3', '4', '5'];
  /** Two at a time until a page is not full, with one agent or everybody's. */
  const pages = async (query: string) => {
    const seen: Json[][] = [];
    for (let before = ''; seen.length < 50; ) {
      const page = await log(reader, `?limit=2${query}${before}`);
      seen.push(page);
      if (page.length < 2) break;
      before = `&before=${page.at(-1).id}`;
    }
    return seen;
  };

  beforeAll(async () => {
    reader = await newcomer('dave');
    one = await put(reader);
    const two = await put(reader);
    for (const text of sent) await send(reader, { from: one, to: two, text });
  });

  it('5 messages come as 2, 2 and 1, none twice and none left out', async () => {
    expect((await pages(`&with=${one}`)).map(wordsOf)).toEqual([['5', '4'], ['3', '2'], ['1']]);
    // Everybody's, page by page, are the same ones in the same order as on one page.
    const all = await log(reader, '?limit=100');
    expect(all.length).toBeGreaterThan(5);
    expect((await pages('')).flat()).toEqual(all);
  });

  it('also when all five were sent at one time', async () => {
    await stack.adminSql`
      update agent_messages set created_at = '2026-12-25T10:00:00.123456Z'
       where from_id = (select id from agent_sessions where address = ${one})`;
    const seen = await pages(`&with=${one}`);
    expect(seen.map((page) => page.length)).toEqual([2, 2, 1]);
    expect(wordsOf(seen.flat()).sort()).toEqual(sent);
    expect((await pages('')).flat()).toEqual(await log(reader, '?limit=100'));
  });

  it('before an id that nobody has, or that the reader may not see: nothing', async () => {
    expect(await log(reader, `?before=${randomUUID()}`)).toEqual([]);
    const [hers, open] = [await put(laptop, { private: true }), await put(laptop)];
    const { id } = await send(laptop, { from: hers, to: open, text: 'between us' });
    expect(await log(laptop, `?before=${id}&limit=1`)).toHaveLength(1);
    expect(await log(reader, `?before=${id}`)).toEqual([]);
    // Nor before one whose session turned private after it was sent.
    const session = 'private-later';
    const later = await put(laptop, { session });
    const said = await send(laptop, { from: later, to: open, text: 'said in the open' });
    expect(await log(reader, `?before=${said.id}&limit=1`)).toHaveLength(1);
    await put(laptop, { session, private: true });
    expect(await log(reader, `?before=${said.id}`)).toEqual([]);
  });
});

describe('who reads a message', () => {
  it('the sender always, everybody else in the workspace once it is ready', async () => {
    const [hers, his] = [await put(laptop), await put(bob)];
    await insert(hers, his, 'ready', 'let through');
    await insert(hers, his, 'checking', 'being asked');
    await insert(hers, his, 'refused', 'held back');
    expect(await texts(laptop, `?with=${his}`)).toEqual([
      'held back',
      'being asked',
      'let through',
    ]);
    const [got, ...more] = await log(bob, `?with=${his}`);
    expect(more).toEqual([]);
    expect(got).toMatchObject({
      from: hers,
      fromWho: expect.stringMatching(/^alice/),
      to: his,
      toWho: expect.stringMatching(/^bob/),
      text: 'let through',
      state: 'ready',
    });
    // Among everybody's too, for him and for a member who has nothing to do with it.
    const third = await newcomer('frank');
    for (const reader of [bob, third]) {
      const all = await log(reader);
      expect(all).toContainEqual(got);
      for (const text of ['being asked', 'held back']) expect(wordsOf(all)).not.toContain(text);
    }
    expect(await log(third, `?with=${hers}`)).toEqual([got]);
    expect(await log(carol)).toEqual([]);
  });

  it('what an access rule covers only its two people, and what a private session says only its person', async () => {
    const [hers, his] = [await put(laptop), await put(bob)];
    const closed = await put(laptop, { private: true });
    await send(laptop, { from: closed, to: hers, text: 'from my private folder' });
    // A rule that admits Bob, and a message it covers that was let through to him.
    const [to] = await stack.adminSql`select * from agent_sessions where address = ${his}`;
    const [rule] = await stack.adminSql`
      insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by,
                                activated_at)
      values (${to?.workspace_id}, '\\x00', 'active', ${[to?.person_id]}, ${to?.person_id}, now())
      returning id`;
    try {
      await insert(hers, his, 'ready', 'what the rule covers', rule?.id);
      const third = await newcomer('grace');
      expect(await texts(laptop, `?with=${hers}`)).toEqual([
        'what the rule covers',
        'from my private folder',
      ]);
      expect(await texts(bob, `?with=${hers}`)).toEqual(['what the rule covers']);
      expect(await log(third, `?with=${hers}`)).toEqual([]);
      for (const [reader, seen] of [
        [bob, ['what the rule covers']],
        [third, []],
      ] as const) {
        const all = await texts(reader);
        expect(
          ['from my private folder', 'what the rule covers'].filter((one) => all.includes(one)),
        ).toEqual(seen);
      }
      // DEV-33773: once the rule admits Bob no more, the list hands him none of it, and its
      // sender's person reads it as before.
      await stack.adminSql`update access_rules set principal_ids = '{}' where id = ${rule?.id}`;
      expect(await texts(bob, `?with=${hers}`)).toEqual([]);
      expect(await texts(bob)).not.toContain('what the rule covers');
      expect(await texts(laptop, `?with=${hers}`)).toContain('what the rule covers');
    } finally {
      await stack.adminSql`delete from access_rules where id = ${rule?.id}`;
    }
  });

  it('once the session at its other end turned private: who sent it or was given it, and nobody else', async () => {
    const hers = await put(laptop);
    const his = await put(bob, { session: 'turning' });
    await insert(his, hers, 'delivered', 'before it was private');
    await insert(hers, his, 'delivered', 'and to it');
    const third = await newcomer('heidi');
    const both = ['and to it', 'before it was private'];
    for (const reader of [laptop, third]) {
      expect(await texts(reader, `?with=${hers}`)).toEqual(both);
    }
    await put(bob, { session: 'turning', private: true });
    // DEV-33784: her agent sent the one and was given the other, so she keeps both, as on the board and
    // in the search. The session at the other end has no address for her any more: only whose it was.
    expect(await log(laptop, `?with=${hers}`)).toMatchObject([
      { text: 'and to it', from: hers, to: null, toWho: 'bob' },
      { text: 'before it was private', from: null, fromWho: 'bob', to: hers },
    ]);
    expect((await laptop.get(`agent-messages?with=${his}`)).status).toBe(404);
    // Nobody else reads either. Left out before the page is cut: their page is full all the same.
    expect(await log(third, `?with=${hers}`)).toEqual([]);
    const left = await texts(third);
    for (const text of both) expect(left).not.toContain(text);
    expect(await log(third, '?limit=3')).toHaveLength(3);
    expect(await texts(bob, `?with=${his}`)).toEqual(both);
  });
});

describe('what a key may do', () => {
  it('limited to one folder, it reads only what its own sessions sent and got', async () => {
    // One agent with both keys: its id alone does not say which of its sessions the limited one has.
    const [wide, limited] = (await agentWith(
      await stack.token('alice@test'),
      'alice@test',
      'alice-notes',
      [{}, { pathPrefix: 'notes' }],
    )) as [Rest, Rest];
    const home = await put(laptop);
    const [open, closed] = [await put(wide), await put(wide, { private: true })];
    const other = await send(wide, { from: open, to: home, text: 'from the wide key' });
    await send(wide, { from: closed, to: home, text: 'from a private session' });
    await insert(await put(bob), home, 'ready', 'from Bob');
    expect(await log(limited)).toEqual([]);

    const own = await put(limited);
    const asked = await send(limited, {
      from: own,
      to: home,
      text: 'Which one?',
      needsReply: true,
    });
    await send(laptop, { from: home, replyTo: asked.ref, text: 'The first' });
    expect(await texts(limited)).toEqual(['The first', 'Which one?']);
    expect(await texts(limited, '?limit=1')).toEqual(['The first']);
    expect(await texts(limited, `?with=${own}`)).toEqual(['The first', 'Which one?']);
    expect(await texts(limited, `?with=${home}`)).toEqual(['The first', 'Which one?']);
    // It may write to these two, so they are there, and nothing they said is.
    for (const address of [open, closed]) {
      expect(await log(limited, `?with=${address}`)).toEqual([]);
    }
    expect(await log(limited, `?before=${other.id}`)).toEqual([]);
    expect(await texts(limited, `?before=${(await log(limited))[0].id}`)).toEqual(['Which one?']);

    // Her other keys read all of it.
    expect(await texts(laptop, `?with=${home}`)).toEqual([
      'The first',
      'Which one?',
      'from Bob',
      'from a private session',
      'from the wide key',
    ]);
  });

  it('limited to one folder, it takes no mail of a session that the wide key registered', async () => {
    const [wide, limited] = (await agentWith(
      await stack.token('alice@test'),
      'alice@test',
      'alice-inbox',
      [{}, { pathPrefix: 'notes' }],
    )) as [Rest, Rest];
    const [open, own] = [await put(wide), await put(limited)];
    const from = await put(bob);
    const { id } = await send(bob, { from, to: open, text: 'for the wide key alone' });
    const mine = await send(wide, { from: open, to: own, text: 'for the folder' });
    const waiting = async (as: Rest, session: string) => {
      const reply = await as.get(`agent-messages/waiting?session=${session}`);
      return reply.status === 200 ? reply.body.data.map((m: Json) => m.id) : reply.body;
    };

    // Neither the mail, nor that it is there, nor a way to mark it as read, nor a word in its name.
    expect(await waiting(limited, open)).toEqual(NO_AGENT);
    const marked = await limited.post('agent-messages/received', { session: open, ids: [id] });
    expect([marked.status, marked.body]).toEqual([404, NO_AGENT]);
    const sent = await limited.post('agent-messages', {
      from: open,
      to: own,
      text: 'as the other',
    });
    expect([sent.status, sent.body]).toEqual([404, NO_AGENT]);
    expect(await waiting(wide, open)).toEqual([id]);
    expect(await waiting(limited, own)).toEqual([mine.id]);
  });

  it('without the scope to read, it reads none', async () => {
    const token = await stack.token('alice@test');
    const [writer] = await agentWith(token, 'alice@test', 'alice-writer', [
      { scopes: ['remember'] },
    ]);
    const reply = await (writer as Rest).get('agent-messages');
    expect([reply.status, reply.body.error.code]).toEqual([403, 'insufficient_scope']);
  });
});

it('a text that was deleted is null, and a notice is from nobody', async () => {
  const [one, two] = [await put(laptop), await put(laptop)];
  const { id } = await send(laptop, { from: one, to: two, text: 'gone soon' });
  await stack.adminSql`update agent_messages set text_enc = null where id = ${id}`;
  const notice = await insert(null, two, 'ready', 'Two agents change one file');
  const [first, second] = await log(laptop, `?with=${two}`);
  expect(first).toMatchObject({
    id: notice,
    kind: 'notice',
    from: null,
    fromWho: null,
    to: two,
    text: 'Two agents change one file',
  });
  expect(second).toMatchObject({ id, kind: 'note', from: one, text: null });
});

// DEV-35730: most of a log is One Brain's own notices, and nothing left them out.
it('kind: only messages of these kinds, page by page, with one agent and without', async () => {
  const [one, two] = [await put(bob), await put(bob)];
  const note = await send(bob, { from: one, to: two, text: 'kind: a note' });
  const notices: string[] = [];
  for (const n of [1, 2, 3]) notices.push(await insert(null, two, 'ready', `kind: notice ${n}`));
  const question = await send(bob, {
    from: one,
    to: two,
    text: 'kind: a question',
    needsReply: true,
  });
  const of = async (query: string) => (await log(bob, `?with=${two}&${query}`)).map(({ id }) => id);
  expect(await of('kind=notice')).toEqual([...notices].reverse());
  const written = 'kind=note,question,answer';
  expect(await of(written)).toEqual([question.id, note.id]);
  expect(await of(`${written}&limit=1`)).toEqual([question.id]);
  expect(await of(`${written}&limit=1&before=${question.id}`)).toEqual([note.id]);
  expect(await of('kind=answer')).toEqual([]);
  // Among everybody's too: the three notices are the newest but one, and none of them comes.
  const newest = await log(bob, `?${written}&limit=2`);
  expect(newest.map(({ id }) => id)).toEqual([question.id, note.id]);
  expect((await log(bob, '?kind=notice&limit=3')).map(({ id }) => id)).toEqual(
    [...notices].reverse(),
  );
  for (const kind of ['notes', 'note,', "note'--", '']) {
    const reply = await bob.get(`agent-messages?kind=${encodeURIComponent(kind)}`);
    expect(reply.status, kind).toBe(400);
  }
});

it('answers 404 while the setting is off, and records no event', async () => {
  const count = async () => {
    const [row] = await stack.adminSql`select count(*)::int as n from audit_events`;
    return row?.n;
  };
  const own = await put(laptop);
  const before = await count();
  await log(laptop);
  await log(laptop, `?with=${own}`);
  expect(await count()).toBe(before);
  await turn(false);
  const reply = await laptop.get('agent-messages');
  expect([reply.status, reply.body.error.message]).toEqual([404, 'Agent messages are off']);
  await turn(true);
});

it('sends as many statements for 100 messages as for one, at most 5', async () => {
  const reader = await newcomer('erin');
  const [one, two] = [await put(reader), await put(reader)];
  const ctx = stack.ctx as Ctx;
  const caller = await authenticateAgentKey(ctx, keys.get(reader) as string, 'kenso', 'rest');
  const statements = async (input: { with?: string }) => {
    const recorded = recordingDb(ctx.db);
    const page = await listMessages({ ...ctx, db: recorded.db }, caller, { ...input, limit: 100 });
    return [page.length, recorded.statements.length];
  };
  await send(reader, { from: one, to: two, text: 'first' });
  const [, few] = await statements({});
  const [, fewWith] = await statements({ with: one });
  for (let n = 1; n < 100; n += 1) await send(reader, { from: one, to: two, text: `${n}` });
  expect(await statements({})).toEqual([100, few]);
  expect(await statements({ with: one })).toEqual([100, fewWith]);
  expect(Math.max(few as number, fewWith as number)).toBeLessThanOrEqual(5);
}, 60_000);
