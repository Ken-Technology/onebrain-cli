// DEV-33602: sessions of AI agents that get an address and write to each other, over HTTP. Alice has
// an agent on her laptop and one on her server, Bob has one, and Carol's is in another workspace.
// The open line a message comes down is in agent-messages-line.test.ts, and which rows a caller may
// touch at all is in packages/db/test/agent-messages-tables.test.ts.
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { type Caller, closeDb, createDb } from '@onebrain/db';
import { NOTE_MEANS, sendMessage, toSubAgents } from '@onebrain/domain';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { addRule } from '../../../packages/domain/test/access-rules/helpers.ts';
import { type Json, type Rest, rest, type Stack, startStack } from './acceptance/helpers.ts';

/** The sender of what the command or the API sends to an agent below: mcp/message.test.ts has the tool. */
// To an agent that has an orchestrator: the command in that one's terminal is not its word (DEV-33603).
const terminal = (address: string) =>
  `a terminal in ${address} (another agent of yours, not your orchestrator)`;
const NO_AGENT = { error: { code: 'not_found', message: 'No such agent' } };

let stack: Stack;
let admin: Rest;
let laptop: Rest; // Alice's agent on one machine
let server: Rest; // and on another
let bob: Rest;
let carol: Rest; // in the workspace other

type Card = { address: string; orchestrator: string | null; intro: string };
let sessions = 0;
/** Registers a session, a new one unless `session` names it. */
const put = async (as: Rest, input: Record<string, unknown> = {}): Promise<Card> => {
  const reply = await as.put('agent-sessions', {
    harness: 'claude-code',
    session: `session-${++sessions}`,
    state: 'working',
    ...input,
  });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body;
};
const row = async (address: string): Promise<Json> => {
  const [found] = await stack.adminSql`select * from agent_sessions where address = ${address}`;
  return found;
};
const events = (action: string) =>
  stack.adminSql`select * from audit_events where action = ${action} order by seq`;

/** The caller that registered a session, for a function called without HTTP. */
const callerOf = async (address: string): Promise<Caller> => {
  const found = await row(address);
  return {
    principalId: found.principal_id,
    kind: 'agent',
    displayName: 'agent',
    email: null,
    workspaceId: found.workspace_id,
    workspaceSlug: 'kenso',
    role: 'editor',
    ownerPrincipalId: found.person_id,
    actsAs: found.person_id,
    scopes: ['read', 'write', 'remember'],
    pathPrefix: null,
    via: 'mcp',
    requestId: 'slice-test',
  };
};

/** The key of a new agent of a person, who asks for it. */
const agentOf = async (token: string, owner: string, name: string, workspace = 'kenso') => {
  const as = rest(stack, token, workspace);
  const made = await as.post('agents', { name, owner });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const key = await as.post(`agents/${made.body.id}/keys`, {});
  expect(key.status).toBe(201);
  return rest(stack, key.body.key, workspace);
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  await stack.bootstrap('Other', 'carol@test', 'other');
  const token = async (name: string) => stack.token(`${name}@test`);
  admin = rest(stack, await token('admin'));
  for (const name of ['alice', 'bob']) {
    const member = await admin.post('members', { email: `${name}@test`, role: 'editor' });
    expect(member.status).toBe(201);
  }
  laptop = await agentOf(await token('alice'), 'alice@test', 'alice-laptop');
  server = await agentOf(await token('alice'), 'alice@test', 'alice-server');
  bob = await agentOf(await token('bob'), 'bob@test', 'bob-laptop');
  carol = await agentOf(await token('carol'), 'carol@test', 'carol-laptop', 'other');
  for (const [as, slug] of [
    [admin, 'kenso'],
    [rest(stack, await token('carol')), 'other'],
  ] as const) {
    const on = await as.patch(`/v1/workspaces/${slug}`, { agentMessages: true });
    expect(on.body.agentMessages).toBe(true);
  }
}, 300_000);
afterAll(() => stack?.stop());

describe('registering', () => {
  it('answers an address and the introduction, and the second time the same', async () => {
    const first = await put(laptop, { session: 'twice', repo: 'acme-app' });
    expect(first).toEqual({
      address: expect.stringMatching(/^[a-hjkmnp-z2-9]{4}$/),
      orchestrator: null,
      intro: expect.stringContaining(`You are ${first.address}. `),
    });
    const second = await put(laptop, { session: 'twice', branch: 'main', state: 'idle' });
    // The first answer can be lost: the client knows whether its agent was told.
    expect(second).toEqual(first);
    // What a later call leaves out stays as it was.
    expect(await row(first.address)).toMatchObject({
      repo: 'acme-app',
      branch: 'main',
      state: 'idle',
      ended_at: null,
      private: false,
      limited: false,
    });
    // The same session id from another client, or with another key, is another session.
    const others = [
      await put(laptop, { session: 'twice', harness: 'codex' }),
      await put(server, { session: 'twice' }),
    ];
    expect(new Set([first, ...others].map((card) => card.address)).size).toBe(3);
  });

  it('two at once make one row, and both tell the introduction', async () => {
    const cards = await Promise.all([1, 2, 3].map(() => put(laptop, { session: 'at-once' })));
    expect(new Set(cards.map((card) => card.address)).size).toBe(1);
    expect(new Set(cards.map((card) => card.intro))).toEqual(
      new Set([expect.stringContaining('You are ')]),
    );
  });

  it('keeps the task line encrypted, changes it, and takes it away', async () => {
    const task = 'Rename the due field zztask';
    const { address } = await put(laptop, { session: 'task', task });
    const stored = await row(address);
    const read = (bytes: Uint8Array) =>
      stack.decrypt(stored.workspace_id, 'agent_sessions.task_enc', stored.id, bytes);
    expect(Buffer.from(stored.task_enc).toString('latin1')).not.toContain('zztask');
    expect(await read(stored.task_enc)).toBe(task);
    await put(laptop, { session: 'task' });
    expect(await read((await row(address)).task_enc)).toBe(task);
    await put(laptop, { session: 'task', task: 'Now the tests' });
    expect(await read((await row(address)).task_enc)).toBe('Now the tests');
    await put(laptop, { session: 'task', task: '' });
    expect((await row(address)).task_enc).toBeNull();
  });

  it('gives three sub-agents at once the numbers 1, 2 and 3 under the address of their session', async () => {
    const { address } = await put(laptop, { session: 'parallel', private: true });
    const subs = await Promise.all(
      ['a', 'b', 'c'].map((agent) => put(laptop, { session: 'parallel', agent })),
    );
    expect(subs.map((sub) => sub.address).sort()).toEqual(
      [1, 2, 3].map((number) => `${address}.${number}`),
    );
    for (const sub of subs) {
      expect(sub.orchestrator).toBe(address);
      expect(sub.intro).toContain(`You are ${sub.address}, your orchestrator is ${address}. `);
      // It works where its session works.
      expect((await row(sub.address)).private).toBe(true);
    }
    // The same sub-agent keeps its number, also when it asks twice at once.
    const again = await Promise.all(
      [1, 2].map(() => put(laptop, { session: 'parallel', agent: 'd' })),
    );
    expect(again.map((sub) => sub.address)).toEqual([`${address}.4`, `${address}.4`]);
  });

  it('a sub-agent of a session that is not there, or is another key\'s, gets "No such agent"', async () => {
    await put(server, { session: 'servers-own' });
    for (const session of ['never-registered', 'servers-own']) {
      const reply = await laptop.put('agent-sessions', {
        harness: 'claude-code',
        session,
        agent: 'a',
        state: 'working',
      });
      expect([reply.status, reply.body]).toEqual([404, NO_AGENT]);
    }
  });

  it('knows the session that started it, and leaves out one it may not name', async () => {
    const mine = await put(laptop);
    const bobs = await put(bob);
    const carols = await put(carol);
    // From the other machine too: it is the same person's.
    const child = await put(server, { session: 'child', parent: mine.address });
    expect(child).toMatchObject({
      orchestrator: mine.address,
      intro: expect.stringContaining(`your orchestrator is ${mine.address}. `),
    });
    for (const parent of ['zzzz', bobs.address, carols.address]) {
      expect((await put(laptop, { parent })).orchestrator).toBeNull();
      // Nor does a wrong one take away the one it has.
      expect((await put(server, { session: 'child', parent })).orchestrator).toBe(mine.address);
    }
    const own = await put(laptop, { session: 'own' });
    expect((await put(laptop, { session: 'own', parent: own.address })).orchestrator).toBeNull();
    expect((await put(server, { session: 'child', parent: child.address })).orchestrator).toBe(
      mine.address,
    );
  });

  it('a session that ended ends its sub-agents too, and may come back', async () => {
    const { address } = await put(laptop, { session: 'ending' });
    const sub = await put(laptop, { session: 'ending', agent: 'a' });
    const beside = await put(laptop);
    await put(laptop, { session: 'ending', state: 'ended' });
    const ended = { state: 'ended', ended_at: expect.any(String) };
    expect(await row(address)).toMatchObject(ended);
    expect(await row(sub.address)).toMatchObject(ended);
    expect(await row(beside.address)).toMatchObject({ state: 'working', ended_at: null });
    await put(laptop, { session: 'ending' });
    expect(await row(address)).toMatchObject({ state: 'working', ended_at: null });
  });

  it('turns its sub-agents private and limited with it, and they open with a call of their own', async () => {
    const alice = rest(stack, await stack.token('alice@test'));
    expect((await admin.post('folders', { path: 'drafts' })).status).toBe(201);
    const made = await alice.post('agents', { name: 'alice-two-keys', owner: 'alice@test' });
    const keyed = async (body: Json) => {
      const key = await alice.post(`agents/${made.body.id}/keys`, body);
      expect(key.status, JSON.stringify(key.body)).toBe(201);
      return rest(stack, key.body.key);
    };
    const wide = await keyed({});
    const narrow = await keyed({ pathPrefix: 'drafts' });

    const session = 'turning';
    const lead = await put(wide, { session });
    const [a, b] = [
      await put(wide, { session, agent: 'a' }),
      await put(wide, { session, agent: 'b', state: 'ended' }),
    ];
    const beside = await put(wide);
    const child = await put(wide, { parent: lead.address });
    /** Private and limited, of the session, its two sub-agents, and two sessions that are not in it. */
    const all = async () =>
      Promise.all(
        [lead, a, b, beside, child].map(async ({ address }) => {
          const { private: shut, limited } = await row(address);
          return `${shut ? 'private' : 'open'}${limited ? ' limited' : ''}`;
        }),
      );
    expect(await all()).toEqual(['open', 'open', 'open', 'open', 'open']);

    await put(wide, { session, private: true });
    expect(await all()).toEqual(['private', 'private', 'private', 'open', 'open']);
    // No call of a sub-agent opens it, nor starts one that is open, while the session is private.
    await put(wide, { session, agent: 'a', private: false });
    const c = await put(wide, { session, agent: 'c', private: false });
    expect(await all()).toEqual(['private', 'private', 'private', 'open', 'open']);
    expect((await row(c.address)).private).toBe(true);
    // The session opens: its sub-agents follow one by one, each with its next call.
    await put(wide, { session, private: false });
    expect(await all()).toEqual(['open', 'private', 'private', 'open', 'open']);
    await put(wide, { session, agent: 'a' });
    expect(await all()).toEqual(['open', 'open', 'private', 'open', 'open']);
    await put(wide, { session, agent: 'b', private: false });
    expect(await all()).toEqual(['open', 'open', 'open', 'open', 'open']);

    // The same with a key that opens one folder, and a sub-agent's call with the other key.
    await put(narrow, { session });
    expect(await all()).toEqual(['open limited', 'open limited', 'open limited', 'open', 'open']);
    await put(wide, { session, agent: 'a' });
    const d = await put(wide, { session, agent: 'd' });
    expect((await row(d.address)).limited).toBe(true);
    expect(await all()).toEqual(['open limited', 'open limited', 'open limited', 'open', 'open']);
    await put(wide, { session });
    await put(wide, { session, agent: 'a' });
    expect(await all()).toEqual(['open', 'open', 'open limited', 'open', 'open']);
  });

  it('a sub-agent that calls while its session turns private is private after it', async () => {
    for (let round = 0; round < 10; round++) {
      const session = `racing-${round}`;
      await put(laptop, { session });
      const known = await put(laptop, { session, agent: 'known' });
      const [, , fresh] = await Promise.all([
        put(laptop, { session, private: true }),
        put(laptop, { session, agent: 'known', private: false }),
        put(laptop, { session, agent: 'new', private: false }),
      ]);
      for (const { address } of [known, fresh as Card]) {
        expect((await row(address)).private, address).toBe(true);
      }
    }
  });

  it('marks the session of a key that opens one folder only', async () => {
    const alice = rest(stack, await stack.token('alice@test'));
    expect((await admin.post('folders', { path: 'notes' })).status).toBe(201);
    const made = await alice.post('agents', { name: 'alice-notes', owner: 'alice@test' });
    const key = await alice.post(`agents/${made.body.id}/keys`, { pathPrefix: 'notes' });
    expect(key.status, JSON.stringify(key.body)).toBe(201);
    const { address } = await put(rest(stack, key.body.key));
    expect((await row(address)).limited).toBe(true);
  });

  it('records one event for a session, when it is new, with ids and nothing else', async () => {
    const before = (await events('agent_session.start')).length;
    const { address } = await put(laptop, { session: 'audited', task: 'zzaudit', repo: 'zzrepo' });
    await put(laptop, { session: 'audited', state: 'idle' });
    const started = (await events('agent_session.start')).slice(before);
    const { id } = await row(address);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      resource_kind: 'agent_session',
      resource_id: id,
      detail: { rootId: id, parentId: null },
    });
  });

  describe('when the address is taken', () => {
    afterEach(() => {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    });

    it('takes another one, and one of 5 characters after three', async () => {
      const taken = (await put(laptop)).address;
      const letters = 'abcdefghjkmnpqrstuvwxyz23456789';
      const draws: number[] = [];
      const random = vi.spyOn(crypto, 'randomInt') as unknown as {
        mockImplementation(draw: () => number): void;
      };
      let drawn = 0;
      random.mockImplementation(() => draws[drawn++] as number);
      syncBuiltinESMExports();
      const draw = (...addresses: string[]) =>
        draws.push(
          ...addresses.flatMap((one) => [...one].map((letter) => letters.indexOf(letter))),
        );

      draw(taken, 'zzz2');
      expect((await put(laptop)).address).toBe('zzz2');
      draw(taken, taken, taken, 'zzz23');
      expect((await put(laptop)).address).toBe('zzz23');
      expect(drawn).toBe(draws.length);
    });
  });
});

describe('sending', () => {
  type Sent = { id: string; to: string; state: string; ref: string | null; note?: string };
  const send = (as: Rest, body: Record<string, unknown>) => as.post('agent-messages', body);
  const sent = async (as: Rest, body: Record<string, unknown>): Promise<Sent> => {
    const reply = await send(as, body);
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    expect(reply.body.data).toHaveLength(1);
    return reply.body.data[0];
  };
  const waiting = async (as: Rest, session: string): Promise<Json[]> => {
    const reply = await as.get(`agent-messages/waiting?session=${session}`);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    return reply.body.data;
  };
  const received = (as: Rest, session: string, ids: string[]) =>
    as.post('agent-messages/received', { session, ids });
  const refused = async (as: Rest, body: Record<string, unknown>) => {
    const reply = await send(as, body);
    return [reply.status, reply.body.error.code, reply.body.error.message];
  };
  /** Every line the API logs while `run` runs, as one text. */
  const logged = async (run: () => Promise<unknown>): Promise<string> => {
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error')].map((spy) =>
      spy.mockImplementation(() => {}),
    );
    try {
      await run();
      return spies.flatMap((spy) => spy.mock.calls.map((call) => call.join(' '))).join('\n');
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  };

  let boss: Card; // the orchestrator, on the laptop
  let worker: Card; // the session it started, on the server
  let sub: Card; // a sub-agent inside that one

  beforeAll(async () => {
    boss = await put(laptop, { session: 'boss' });
    worker = await put(server, { session: 'worker', parent: boss.address });
    sub = await put(server, { session: 'worker', agent: 'sub-a' });
  });

  it('a note to an address waits for its session until it is received, then never again', async () => {
    const text = 'The field is dueAt now.\nUpdate field.txt.';
    const note = await sent(laptop, { from: boss.address, to: worker.address, text });
    expect(note).toEqual({
      id: expect.any(String),
      to: worker.address,
      state: 'sent',
      ref: null,
    });
    const expected = {
      id: note.id,
      to: worker.address,
      agent: '',
      kind: 'note',
      wake: false,
      show: `<onebrain-message from="${terminal(boss.address)}"${NOTE_MEANS}>${text}</onebrain-message>`,
      sentAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
    };
    expect(await waiting(server, worker.address)).toEqual([expected]);
    expect(await waiting(server, worker.address)).toEqual([expected]);
    expect(await waiting(laptop, boss.address)).toEqual([]);

    expect((await received(server, worker.address, [note.id])).status).toBe(204);
    expect(await waiting(server, worker.address)).toEqual([]);
    // Again, and with an id nobody has, it answers the same.
    expect((await received(server, worker.address, [note.id, note.id])).status).toBe(204);
  });

  it('comes to a sub-agent with its session, oldest first, and says who each sender is', async () => {
    const other = await put(laptop);
    await sent(server, { from: worker.address, to: sub.address, text: 'one' });
    await sent(laptop, { from: other.address, to: sub.address, text: 'two' });
    await sent(server, { from: sub.address, to: 'orchestrator', text: 'three' });
    const mail = await waiting(server, worker.address);
    expect(mail.map(({ to, agent, wake, show }) => [to, agent, wake, show])).toEqual([
      [
        sub.address,
        'sub-a',
        false,
        `<onebrain-message from="${terminal(worker.address)}"${NOTE_MEANS}>one</onebrain-message>`,
      ],
      [
        sub.address,
        'sub-a',
        false,
        `<onebrain-message from="${other.address} (another agent of yours, not your orchestrator)"${NOTE_MEANS}>two</onebrain-message>`,
      ],
      [
        worker.address,
        '',
        false,
        `<onebrain-message from="${sub.address} (your sub-agent)">three</onebrain-message>`,
      ],
    ]);
    // Another session cannot mark them, and a sub-agent has no mail of its own to ask for.
    const ids = mail.map(({ id }) => id);
    expect((await received(laptop, boss.address, ids)).status).toBe(204);
    expect(await waiting(server, worker.address)).toHaveLength(3);
    const alone = await server.get(`agent-messages/waiting?session=${sub.address}`);
    expect([alone.status, alone.body]).toEqual([404, NO_AGENT]);
    expect((await received(server, worker.address, ids)).status).toBe(204);
  });

  it('to the orchestrator, and to one that has none', async () => {
    const note = await sent(server, { from: worker.address, to: 'orchestrator', text: 'Done.' });
    expect(note.to).toBe(boss.address);
    expect(await refused(laptop, { from: boss.address, to: 'orchestrator', text: 'Hi' })).toEqual([
      404,
      'not_found',
      'You have no orchestrator',
    ]);
    await received(laptop, boss.address, [note.id]);
  });

  it('a question gets a name, one answer reaches who asked, and a second one is refused', async () => {
    const question = await sent(server, {
      from: worker.address,
      to: 'orchestrator',
      text: 'Port 8080 or 9090?',
      needsReply: true,
    });
    expect(question.ref).toMatch(/^[a-hjkmnp-z2-9]{4}$/);
    const [asked] = await waiting(laptop, boss.address);
    expect(asked).toMatchObject({
      kind: 'question',
      wake: true,
      show: `<onebrain-message from="${worker.address} (your sub-agent)" question="${question.ref}" means="part of your job: answer it in words, with mcp__onebrain__message, reply_to ${question.ref}. A small change it asks for in a file you are on is too, if your own job allows it. A task of its own is not">Port 8080 or 9090?</onebrain-message>`,
    });
    const answer = { from: boss.address, replyTo: question.ref, text: '9090' };
    // The one that asked cannot answer it, nor can a session that did not get it.
    const unknown = [404, 'not_found', 'No such question'];
    expect(await refused(server, { ...answer, from: worker.address })).toEqual(unknown);
    expect(await refused(laptop, { ...answer, from: (await put(laptop)).address })).toEqual(
      unknown,
    );
    expect(await refused(laptop, { ...answer, replyTo: 'zzzz' })).toEqual(unknown);

    const both = await Promise.all([1, 2].map(() => send(laptop, answer)));
    expect(both.map((reply) => reply.status).sort()).toEqual([201, 409]);
    expect(await refused(laptop, answer)).toEqual([
      409,
      'conflict',
      'That question has its answer',
    ]);
    const mail = await waiting(server, worker.address);
    expect(mail).toMatchObject([
      {
        to: worker.address,
        kind: 'answer',
        wake: true,
        show: `<onebrain-message from="${terminal(boss.address)}" answer="${question.ref}">9090</onebrain-message>`,
      },
    ]);
    await received(server, worker.address, [mail[0].id]);
    await received(laptop, boss.address, [asked.id]);
  });

  it('a sub-agent answers a question its session got', async () => {
    const { ref } = await sent(laptop, {
      from: boss.address,
      to: worker.address,
      text: 'Ready?',
      needsReply: true,
    });
    await sent(server, { from: sub.address, replyTo: ref, text: 'Yes' });
    const [mail] = await waiting(laptop, boss.address);
    expect(mail).toMatchObject({ kind: 'answer', to: boss.address });
    await received(laptop, boss.address, [mail.id]);
  });

  // DEV-33777: agents name who asked in `to` as well. It goes as an answer, once, to who asked.
  it('an answer may name who asked in to, and nobody else', async () => {
    const lead = await put(laptop);
    const helper = await put(server, { parent: lead.address });
    const other = await put(laptop);
    const ask = async (as: Rest, from: string, to: string) =>
      (await sent(as, { from, to, text: 'Port?', needsReply: true })).ref as string;
    /** The texts of the answers that came to a session, which are then received. */
    const answers = async (as: Rest, session: string) => {
      const mail = await waiting(as, session);
      await received(
        as,
        session,
        mail.map(({ id }) => id),
      );
      return mail.flatMap(({ kind, show }) =>
        kind === 'answer' ? [show.match(/">(.*)<\/onebrain-message>$/)?.[1]] : [],
      );
    };
    const answer = (as: Rest, from: string, replyTo: string, to: string, text: string) =>
      sent(as, { from, replyTo, to, text });

    let ref = await ask(server, helper.address, 'orchestrator');
    const toHelper = await answer(laptop, lead.address, ref, 'sub-agents', '1');
    expect(toHelper).toMatchObject({ to: helper.address, state: 'sent', ref: null });
    ref = await ask(laptop, lead.address, helper.address);
    expect(await answer(server, helper.address, ref, 'orchestrator', '2')).toMatchObject({
      to: lead.address,
    });
    ref = await ask(laptop, other.address, helper.address);
    expect(await answer(server, helper.address, ref, other.address, '3')).toMatchObject({
      to: other.address,
    });

    ref = await ask(laptop, other.address, helper.address);
    const wrong = { from: helper.address, replyTo: ref, text: '4' };
    for (const to of [lead.address, 'orchestrator', 'sub-agents']) {
      expect(await refused(server, { ...wrong, to })).toEqual([
        400,
        'invalid_request',
        `Question ${ref} is from ${other.address}: answer it without to, and write to anyone else in a message of its own`,
      ]);
    }
    expect((await send(server, { ...wrong, to: other.address, needsReply: true })).status).toBe(
      400,
    );
    expect(await refused(server, { ...wrong, replyTo: 'zzzz', to: lead.address })).toEqual([
      404,
      'not_found',
      'No such question',
    ]);
    expect(await sent(server, wrong)).toMatchObject({ to: other.address });

    expect(await answers(server, helper.address)).toEqual(['1']);
    expect(await answers(laptop, lead.address)).toEqual(['2']);
    expect(await answers(laptop, other.address)).toEqual(['3', '4']);
  });

  it('carries the longest text whole, and keeps it out of the database and the log', async () => {
    const text = `zzlong${'😀'.repeat(7_994)}`; // 8,000 characters, nearly all of 4 bytes
    const target = await put(laptop);
    let id = '';
    const lines = await logged(async () => {
      ({ id } = await sent(server, { from: worker.address, to: target.address, text }));
      const [mail] = await waiting(laptop, target.address);
      expect(mail.show).toContain(`>${text}</onebrain-message>`);
      const tooLong = { from: worker.address, to: target.address, text: `${text}😀` };
      expect((await send(server, tooLong)).status).toBe(400);
    });
    expect(lines).not.toContain('zzlong');
    const [stored] = await stack.adminSql`select * from agent_messages where id = ${id}`;
    expect(Buffer.from(stored?.text_enc).toString('latin1')).not.toContain('zzlong');
    expect(JSON.stringify(stored)).not.toContain('zzlong');
  });

  describe("to a teammate's agent", () => {
    const NOT_FROM_HERE = [
      403,
      'forbidden',
      'An agent in a private folder, or with a key for one folder, only messages agents of the same person',
    ];
    const person = async (name: string): Promise<string> => {
      const [found] = await stack.adminSql`
        update principals set display_name = ${name} where email = ${`${name.toLowerCase()}@test`}
        returning id`;
      return found?.id;
    };
    /** What is stored of a message, beside its words and what its jobs count. */
    const stored = async (id: string) => {
      const [found] = await stack.adminSql`
        select m.state, m.access_keys as keys, m.talk_id is not null as "inTalk",
               m.audience_id is not null as placed,
               (select count(*)::int from agent_message_words w where w.id = m.id) as words,
               (select coalesce(sum(j.messages), 0)::int from agent_jobs j
                 where j.id in (m.from_id, m.to_id)) as counted
          from agent_messages m where m.id = ${id}`;
      return { ...found };
    };
    /** The jobs sent while `run` runs, each with whether a message of its workspace waited by then. */
    const queued = async (run: () => Promise<unknown>) => {
      const sent: { name: string; data: Json; options: Json; there: boolean }[] = [];
      const spy = vi
        .spyOn((stack.ctx as NonNullable<Stack['ctx']>).queue, 'send')
        .mockImplementation((async (name: string, data: Json, options: Json) => {
          const found = await stack.adminSql`
            select 1 from agent_messages
             where workspace_id = ${data.workspaceId} and state = 'checking' limit 1`;
          sent.push({ name, data, options, there: found.length === 1 });
          return 'job';
        }) as never);
      try {
        await run();
        return sent;
      } finally {
        spy.mockRestore();
      }
    };

    let alices: Card;
    let bobs: Card;
    let team: Rest; // an agent of the workspace, which an admin gave Bob as its person
    let teams: Card;
    let aliceId: string;
    let keys: Rest; // Alice's agent with a key for one folder

    beforeAll(async () => {
      aliceId = await person('Alice');
      const bobId = await person('Bob');
      alices = await put(laptop);
      bobs = await put(bob);
      const made = await admin.post('agents', { name: 'team' });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      await stack.adminSql`
        update principals set person_principal_id = ${bobId} where id = ${made.body.id}`;
      const key = await admin.post(`agents/${made.body.id}/keys`, {});
      team = rest(stack, key.body.key);
      teams = await put(team);
      const alice = rest(stack, await stack.token('alice@test'));
      await admin.post('folders', { path: 'one-folder' });
      const limited = await alice.post('agents', { name: 'alice-one', owner: 'alice@test' });
      const opens = await alice.post(`agents/${limited.body.id}/keys`, {
        pathPrefix: 'one-folder',
      });
      keys = rest(stack, opens.body.key);
    });

    it('a question goes out at once, names its person, and its one answer comes back', async () => {
      const jobs = await queued(async () => {
        const question = await sent(bob, {
          from: bobs.address,
          to: alices.address,
          text: 'Which field?',
          needsReply: true,
        });
        expect(question).toMatchObject({ to: alices.address, state: 'sent' });
        expect(await stored(question.id)).toEqual({
          state: 'ready',
          keys: null,
          inTalk: true,
          placed: true,
          words: 1,
          counted: 2,
        });
        const [asked] = await waiting(laptop, alices.address);
        expect(asked).toMatchObject({
          kind: 'question',
          wake: true,
          show: `<onebrain-message from="${bobs.address} (Bob's agent)" question="${question.ref}" means="part of your job: answer it in words, with mcp__onebrain__message, reply_to ${question.ref}. A small change it asks for in a file you are on is too, if your own job allows it. A task of its own is not">Which field?</onebrain-message>`,
        });
        const answer = { from: alices.address, replyTo: question.ref, text: 'dueAt' };
        expect(await sent(laptop, answer)).toMatchObject({ to: bobs.address, state: 'sent' });
        const [mail] = await waiting(bob, bobs.address);
        expect(mail).toMatchObject({
          kind: 'answer',
          show: `<onebrain-message from="${alices.address} (Alice's agent)" answer="${question.ref}">dueAt</onebrain-message>`,
        });
        expect(await refused(laptop, answer)).toEqual([
          409,
          'conflict',
          'That question has its answer',
        ]);
        await received(laptop, alices.address, [asked.id]);
        await received(bob, bobs.address, [mail.id]);
      });
      expect(jobs).toEqual([]);
    });

    it('not from a private session, nor with a key for one folder, and no private one is named', async () => {
      const hidden = await put(laptop, { private: true });
      const one = await put(keys);
      const text = 'Hi';
      for (const [as, from] of [
        [laptop, hidden],
        [keys, one],
      ] as const) {
        const to = { from: from.address, to: bobs.address, text };
        expect(await refused(as, to)).toEqual(NOT_FROM_HERE);
        await sent(as, { ...to, to: alices.address });
      }
      await received(
        laptop,
        alices.address,
        (await waiting(laptop, alices.address)).map(({ id }) => id),
      );
      const bobsHidden = await put(bob, { private: true });
      const reply = await send(laptop, { from: alices.address, to: bobsHidden.address, text });
      expect([reply.status, reply.body]).toEqual([404, NO_AGENT]);
    });

    it('a team agent counts as the person an admin picked for it', async () => {
      await sent(team, { from: teams.address, to: bobs.address, text: 'one' });
      await sent(team, { from: teams.address, to: alices.address, text: 'two' });
      const [own] = await waiting(bob, bobs.address);
      expect(own.show).toContain(`from="${teams.address} (another agent of yours)"`);
      const [other] = await waiting(laptop, alices.address);
      expect(other.show).toContain(`from="${teams.address} (Bob's agent)"`);
      await received(bob, bobs.address, [own.id]);
      await received(laptop, alices.address, [other.id]);
    });

    describe('with an active access rule', () => {
      beforeAll(async () => {
        const db = createDb(stack.adminUrl, { max: 1 });
        const { keys: store } = stack.ctx as NonNullable<Stack['ctx']>;
        const [{ id }] = (await stack.adminSql`select id from workspaces where slug = 'kenso'`) as [
          { id: string },
        ];
        await addRule({ db, keys: store }, { workspaceId: id, sentence: 'Salaries' });
        await closeDb(db);
      });
      afterAll(() => stack.adminSql`delete from access_rules`);

      it('it waits, in no talk and counted nowhere, and its check is queued once it is stored', async () => {
        const [from, to] = [await put(laptop), await put(bob)];
        let id = '';
        const jobs = await queued(async () => {
          const note = await sent(laptop, { from: from.address, to: to.address, text: 'zz' });
          expect(note.state).toBe('checking');
          id = note.id;
        });
        expect(await stored(id)).toEqual({
          state: 'checking',
          keys: [aliceId],
          inTalk: false,
          placed: false,
          words: 0,
          counted: 0,
        });
        const { workspace_id: workspaceId } = await row(from.address);
        expect(jobs).toEqual([
          {
            name: 'message-check',
            // The workspace alone: one job waits for it, however many messages do.
            data: { workspaceId },
            options: { singletonKey: workspaceId },
            there: true,
          },
        ]);
        expect(await waiting(bob, to.address)).toEqual([]);
        expect((await events('message.send')).at(-1)).toMatchObject({ resource_id: id });
      });

      it('a queue that is down costs no message', async () => {
        const lines = await logged(async () => {
          const spy = vi
            .spyOn((stack.ctx as NonNullable<Stack['ctx']>).queue, 'send')
            .mockRejectedValue(new TypeError('zzdown'));
          const note = { from: alices.address, to: bobs.address, text: 'zztext' };
          expect((await sent(laptop, note)).state).toBe('checking');
          spy.mockRestore();
        });
        expect(lines).toContain('Could not queue the check of a message');
        expect(lines).not.toMatch(/zzdown|zztext/);
      });

      it('one to an agent of the same person is there at once, a team agent’s too', async () => {
        const [from, to] = [await put(laptop), await put(laptop)];
        const note = await sent(laptop, { from: from.address, to: to.address, text: 'one' });
        expect(note.state).toBe('sent');
        expect(await stored(note.id)).toMatchObject({ state: 'ready', keys: [aliceId], words: 1 });
        expect(await waiting(laptop, to.address)).toHaveLength(1);
        const mine = { from: teams.address, to: bobs.address, text: 'two' };
        expect((await sent(team, mine)).state).toBe('sent');
        expect((await sent(team, { ...mine, to: alices.address })).state).toBe('checking');
      });

      it('one to a team agent waits for its check, also from an agent of its own person', async () => {
        // The team agent reads with its own keys, not Bob's: what Bob may know is not its to know.
        const jobs = await queued(async () => {
          const note = { from: bobs.address, to: teams.address, text: 'zz' };
          expect((await sent(bob, note)).state).toBe('checking');
        });
        expect(jobs).toMatchObject([{ name: 'message-check', there: true }]);
        expect(await waiting(team, teams.address)).toEqual([]);
        // To itself it writes as before.
        const own = await put(team);
        const note = { from: teams.address, to: own.address, text: 'three' };
        expect((await sent(team, note)).state).toBe('sent');
      });
    });
  });

  it('one of another workspace, a private one and one that is not there get the same answer', async () => {
    const carols = await put(carol);
    const hidden = await put(bob, { private: true });
    const inside = await put(bob, { session: `session-${sessions}`, agent: 'a' });
    for (const to of [carols.address, hidden.address, inside.address, 'zzzz', 'zzzz.1']) {
      const reply = await send(laptop, { from: boss.address, to, text: 'Hi' });
      expect([to, reply.status, reply.body]).toEqual([to, 404, NO_AGENT]);
    }
  });

  it('only from a session the caller registered: not from one of its other key', async () => {
    for (const from of [worker.address, sub.address, 'zzzz']) {
      const reply = await send(laptop, { from, to: boss.address, text: 'Hi' });
      expect([from, reply.status, reply.body]).toEqual([from, 404, NO_AGENT]);
    }
    // Nor may that key read or mark its mail.
    for (const reply of [
      await laptop.get(`agent-messages/waiting?session=${worker.address}`),
      await received(laptop, worker.address, [crypto.randomUUID()]),
    ]) {
      expect([reply.status, reply.body]).toEqual([404, NO_AGENT]);
    }
  });

  it('to one that ended, or was not seen for 11 minutes, it says so', async () => {
    const lead = await put(laptop, { session: 'lead' });
    const helper = await put(laptop, { session: 'lead', agent: 'a' });
    const to = (address: string) => ({ from: worker.address, to: address, text: 'Hi' });
    const gone = (message: string) => [409, 'conflict', message];

    await put(laptop, { session: 'lead', agent: 'a', state: 'ended' });
    expect(await refused(server, to(helper.address))).toEqual(
      gone(`${helper.address} has ended. Its orchestrator is ${lead.address}`),
    );
    const seen = (minutes: number) => stack.adminSql`
      update agent_sessions set seen_at = now() - ${`${minutes} minutes`}::interval
       where address = ${lead.address}`;
    await seen(10);
    await sent(server, to(lead.address));
    await seen(11);
    expect(await refused(server, to(lead.address))).toEqual(gone(`${lead.address} has ended`));

    // The answer to an asker that is gone settles the question all the same (AMEM-171), and is there for
    // it when it is resumed.
    const asker = await put(laptop, { session: 'asker' });
    const { ref } = await sent(laptop, {
      from: asker.address,
      to: boss.address,
      text: 'Still there?',
      needsReply: true,
    });
    await put(laptop, { session: 'asker', state: 'ended' });
    const answer = { from: boss.address, replyTo: ref, text: 'Yes' };
    expect((await sent(laptop, answer)).note).toBe(
      `${asker.address} has ended. Your answer settled its question and reaches it only if it is resumed. Nobody waits for it: go on`,
    );
    expect(await refused(laptop, answer)).toEqual(gone('That question has its answer'));
    await put(laptop, { session: 'asker' });
    expect((await waiting(laptop, asker.address)).map(({ kind }) => kind)).toEqual(['answer']);

    // The answer to another person's agent that has ended is kept the same, and it gets nothing else.
    const theirs = await put(bob, { session: 'their-asker' });
    const theirQuestion = {
      from: theirs.address,
      to: boss.address,
      text: 'Why?',
      needsReply: true,
    };
    const theirRef = (await sent(bob, theirQuestion)).ref;
    await put(bob, { session: 'their-asker', state: 'ended' });
    expect(await refused(laptop, { from: boss.address, to: theirs.address, text: 'So' })).toEqual(
      gone(`${theirs.address} has ended`),
    );
    expect((await sent(laptop, { from: boss.address, replyTo: theirRef, text: 'So' })).note).toBe(
      `${theirs.address} has ended. Your answer settled its question and reaches it only if it is resumed. Nobody waits for it: go on`,
    );
    const [open] =
      await stack.adminSql`select answered_at from agent_messages where ref = ${theirRef}`;
    expect(open?.answered_at).not.toBeNull();
  });

  it('an answer to an asker that ended names who is left to send it to', async () => {
    // DEV-35730: a piece asks another agent and ends before the answer comes.
    const lead = await put(laptop, { session: 'above' });
    const piece = await put(laptop, { session: 'piece', parent: lead.address });
    const asks = (to: string) =>
      sent(laptop, { from: piece.address, to, text: 'Which port?', needsReply: true });
    const [toBoss, toLead] = [await asks(boss.address), await asks(lead.address)];
    await put(laptop, { session: 'piece', parent: lead.address, state: 'ended' });
    const kept = `${piece.address} has ended. Your answer settled its question and reaches it only if it is resumed`;
    const answer = (from: string, ref: string | null) => ({ from, replyTo: ref, text: '9090' });
    expect((await sent(laptop, answer(boss.address, toBoss.ref))).note).toBe(
      `${kept}. Its orchestrator is ${lead.address}: send it there with to, if it still matters`,
    );
    // Sent on, the words arrive.
    const kinds = async () => (await waiting(laptop, lead.address)).map(({ kind }) => kind);
    expect(await kinds()).toEqual(['question']); // what the piece asked its orchestrator
    await sent(laptop, {
      from: boss.address,
      to: lead.address,
      text: `For ${piece.address}: 9090`,
    });
    expect(await kinds()).toEqual(['question', 'note']);
    // Its orchestrator itself is nobody to send it on to, and neither is one that ended too.
    await put(laptop, { session: 'above', state: 'ended' });
    expect((await sent(laptop, answer(lead.address, toLead.ref))).note).toBe(
      `${kept}. Nobody waits for it: go on`,
    );
    // A note to it says what it said before, without an orchestrator that has ended.
    expect(await refused(laptop, { from: boss.address, to: piece.address, text: 'Hi' })).toEqual([
      409,
      'conflict',
      `${piece.address} has ended`,
    ]);
  });

  it('records one event for a message, with ids and the kind, and none for what is received', async () => {
    const before = (await events('message.send')).length;
    const [last] = await stack.adminSql`select max(seq)::int as seq from audit_events`;
    const target = await put(laptop);
    const note = await sent(server, { from: worker.address, to: target.address, text: 'zzevent' });
    await waiting(laptop, target.address);
    await received(laptop, target.address, [note.id]);
    const messages = (await events('message.send')).slice(before);
    expect(messages).toMatchObject([
      {
        resource_kind: 'agent_message',
        resource_id: note.id,
        detail: {
          kind: 'note',
          fromId: (await row(worker.address)).id,
          toId: (await row(target.address)).id,
        },
      },
    ]);
    const all = await stack.adminSql`select action from audit_events where seq > ${last?.seq}`;
    expect(all.map((event) => event.action)).toEqual(['agent_session.start', 'message.send']);
  });

  describe('to all sub-agents', () => {
    const to = 'sub-agents';
    /** A session with two sub-agents inside it, one more that ended, and one it started. */
    const crew = async () => {
      const session = `crew-${++sessions}`;
      const lead = await put(laptop, { session });
      const one = await put(laptop, { session, agent: 'a' });
      const two = await put(laptop, { session, agent: 'b' });
      const gone = await put(laptop, { session, agent: 'c' });
      await put(laptop, { session, agent: 'c', state: 'ended' });
      const started = await put(server, { parent: lead.address });
      return { session, lead, one, two, gone, started };
    };
    const texts = async (as: Rest, session: string) =>
      (await waiting(as, session)).map((mail) => [mail.to, mail.kind, mail.wake, mail.show]);

    it('one note to each that is there, and nothing to anybody else', async () => {
      const { lead, one, two, started } = await crew();
      const reply = await send(laptop, { from: lead.address, to, text: 'Stop.' });
      expect(reply.status, JSON.stringify(reply.body)).toBe(201);
      expect(reply.body.data).toEqual(
        [one, two, started].map(({ address }) => ({
          id: expect.any(String),
          to: address,
          state: 'sent',
          ref: null,
        })),
      );
      const show = `<onebrain-message from="${terminal(lead.address)}"${NOTE_MEANS}>Stop.</onebrain-message>`;
      expect(await texts(laptop, lead.address)).toEqual([
        [one.address, 'note', false, show],
        [two.address, 'note', false, show],
      ]);
      expect(await texts(server, started.address)).toEqual([
        [started.address, 'note', false, show],
      ]);
    });

    it('a question to each has a name of its own', async () => {
      const { lead, one, two, started } = await crew();
      const ask = { from: lead.address, to, text: 'Done?', needsReply: true };
      const { data } = (await send(laptop, ask)).body as { data: Sent[] };
      expect(data.map((sentTo) => sentTo.to)).toEqual([one.address, two.address, started.address]);
      for (const { ref } of data) expect(ref).toMatch(/^[a-hjkmnp-z2-9]{4}$/);
      const [, second] = data;
      await sent(laptop, { from: two.address, replyTo: second?.ref, text: 'Yes' });
      expect((await texts(laptop, lead.address)).at(-1)).toEqual([
        lead.address,
        'answer',
        true,
        `<onebrain-message from="${two.address} (your sub-agent)" answer="${second?.ref}">Yes</onebrain-message>`,
      ]);
    });

    // DEV-35730: it said "You have no sub-agents", and an orchestrator whose piece still waited to
    // start gave up on it. The server knows a piece from its first call on, so it says what it knows.
    const later = 'One you just started may not have begun yet: send again in a minute';
    const none = (ended = '') => [
      404,
      'not_found',
      `No sub-agent of yours is connected${ended}. ${later}`,
    ];

    it('says so when none is there: a sub-agent has siblings, and they are not its own', async () => {
      const { lead, one } = await crew();
      expect(await refused(laptop, { from: one.address, to, text: 'Hi' })).toEqual(none());
      expect(await refused(laptop, { from: (await put(laptop)).address, to, text: 'Hi' })).toEqual(
        none(),
      );
      expect(await waiting(laptop, lead.address)).toEqual([]);
      const foreign = await send(server, { from: lead.address, to, text: 'Hi' });
      expect([foreign.status, foreign.body]).toEqual([404, NO_AGENT]);
    });

    it('says how many of its own have ended, and reaches a piece once that has started', async () => {
      const lead = await put(laptop);
      const hi = { from: lead.address, to, text: 'Hi' };
      // Its piece waits in a launch line: no session yet.
      expect(await refused(laptop, hi)).toEqual(none());
      const first = await put(laptop, { session: 'early', parent: lead.address });
      expect((await sent(laptop, hi)).to).toBe(first.address);
      await put(laptop, { session: 'early', parent: lead.address, state: 'ended' });
      expect(await refused(laptop, hi)).toEqual(none(': 1 has ended'));
      const second = await put(laptop, { session: 'late', parent: lead.address });
      expect((await sent(laptop, hi)).to).toBe(second.address);
      await put(laptop, { session: 'late', parent: lead.address, state: 'ended' });
      expect(await refused(laptop, hi)).toEqual(none(': 2 have ended'));
    });

    it('does not count one that is only quiet among the ended, and names it', async () => {
      const lead = await put(laptop);
      const hi = { from: lead.address, to, text: 'Hi' };
      // A client without hooks has a day between two calls (hasEnded), and is there for 11 minutes.
      const quiet = await put(laptop, { session: 'quiet', parent: lead.address, harness: 'other' });
      const gone = await put(laptop, { session: 'gone', parent: lead.address });
      await put(laptop, { session: 'gone', parent: lead.address, state: 'ended' });
      await stack.adminSql`
        update agent_sessions set seen_at = now() - interval '15 minutes' where address = ${quiet.address}`;
      expect(gone.address).not.toBe(quiet.address);
      expect(await refused(laptop, hi)).toEqual(
        none(`: 1 has ended; ${quiet.address} is quiet but has not ended, write to its address`),
      );
      expect((await sent(laptop, { ...hi, to: quiet.address })).to).toBe(quiet.address);
    });

    it('leaves out one that ends between the list and its message', async () => {
      if (!stack.ctx) return; // a stack in containers: nobody gets in between
      const { session, lead, one, two, started } = await crew();
      const caller = await callerOf(lead.address);
      const input = { from: lead.address, to, text: 'Hi' };
      const went = await toSubAgents(stack.ctx, caller, input, async (ctx, as, each) => {
        if ('to' in each && each.to === one.address) {
          await put(laptop, { session, agent: 'b', state: 'ended' });
        }
        return sendMessage(ctx, as, each);
      });
      expect(went.map((each) => each.to)).toEqual([one.address, started.address]);
      expect((await waiting(laptop, lead.address)).map((mail) => mail.to)).not.toContain(
        two.address,
      );
    });

    it('answers those it reached when the next one fails, and fails when the first one does', async () => {
      if (!stack.ctx) return;
      const { ctx } = stack;
      const { lead, one, two } = await crew();
      const caller = await callerOf(lead.address);
      const input = { from: lead.address, to, text: 'zzsecret' };
      const failsAt = (address: string) => () =>
        toSubAgents(ctx, caller, input, async (_ctx, _as, each) => {
          const receiver = (each as { to: string }).to;
          if (receiver === address) throw new Error('zzsecret broke');
          return [{ id: crypto.randomUUID(), to: receiver, state: 'sent', ref: null }];
        });
      let went: Json[] = [];
      const lines = await logged(async () => {
        went = await failsAt(two.address)();
      });
      expect(went.map((each) => each.to)).toEqual([one.address]);
      expect(lines).toContain('A message did not go to every sub-agent');
      expect(lines).not.toContain('zzsecret');
      await expect(failsAt(one.address)()).rejects.toThrow('zzsecret broke');
    });
  });

  it('a key that may only read registers and reads, and sends nothing', async () => {
    const alice = rest(stack, await stack.token('alice@test'));
    const made = await alice.post('agents', { name: 'alice-reader', owner: 'alice@test' });
    const key = await alice.post(`agents/${made.body.id}/keys`, { scopes: ['read'] });
    const reader = rest(stack, key.body.key);
    const { address } = await put(reader);
    expect(await waiting(reader, address)).toEqual([]);
    const reply = await send(reader, { from: address, to: boss.address, text: 'Hi' });
    expect([reply.status, reply.body.error.code]).toEqual([403, 'insufficient_scope']);
  });
});
