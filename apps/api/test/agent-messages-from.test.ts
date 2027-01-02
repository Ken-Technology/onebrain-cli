// DEV-33784: what naming a sender lets a caller do. `from` is an address, and the server takes any
// session that the caller's own key registered (ownSession): to it, all sessions of a key are one
// caller. Alice's agent has a key for everything and one for the folder notes, and Bob has an agent.
import { NOTE_MEANS } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, type Rest, rest, type Stack, startStack } from './acceptance/helpers.ts';

let stack: Stack;
let wide: Rest; // Alice's agent, with its key for everything
let limited: Rest; // the same agent, with its key for one folder
let bob: Rest;

let made = 0;
/** Registers a session, a new one unless `session` names it, and answers its address. */
const put = async (as: Rest, input: Json = {}): Promise<string> => {
  const reply = await as.put('agent-sessions', {
    harness: 'claude-code',
    session: `session-${++made}`,
    state: 'working',
    ...input,
  });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body.address;
};
const post = (as: Rest, body: Json) => as.post('agent-messages', body);
const sent = async (as: Rest, body: Json): Promise<Json> => {
  const reply = await post(as, body);
  expect(reply.status, JSON.stringify(reply.body)).toBe(201);
  return reply.body.data[0];
};
/** What waits for an agent, as it will read it. A sub-agent's comes with its session's. */
const shows = async (as: Rest, session: string, to = session): Promise<string[]> => {
  const reply = await as.get(`agent-messages/waiting?session=${session}`);
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return (reply.body.data as Json[]).filter((one) => one.to === to).map(({ show }) => show);
};
/** The texts of the newest messages that somebody may read. */
const reads = async (as: Rest): Promise<string[]> => {
  const reply = await as.get('agent-messages?limit=100');
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return (reply.body.data as Json[]).map(({ text }) => text);
};
const block = (from: string, text: string, answer = '') =>
  `<onebrain-message from="${from}"${answer ? ` answer="${answer}"` : NOTE_MEANS}>${text}</onebrain-message>`;
const REFUSED = {
  error: {
    code: 'forbidden',
    message:
      'A key for one folder, and a command in a private folder, write as a session of that folder only',
  },
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  const admin = rest(stack, await stack.token('admin@test'));
  /** The keys of a new member's agent, one for each of `limits`. */
  const agentOf = async (name: string, limits: Json[]): Promise<Rest[]> => {
    const member = await admin.post('members', { email: `${name}@test`, role: 'editor' });
    expect(member.status, JSON.stringify(member.body)).toBe(201);
    const as = rest(stack, await stack.token(`${name}@test`), 'kenso');
    const agent = await as.post('agents', { name: `${name}-laptop`, owner: `${name}@test` });
    expect(agent.status, JSON.stringify(agent.body)).toBe(201);
    const keys: Rest[] = [];
    for (const limit of limits) {
      const key = await as.post(`agents/${agent.body.id}/keys`, limit);
      expect(key.status, JSON.stringify(key.body)).toBe(201);
      keys.push(rest(stack, key.body.key, 'kenso'));
    }
    return keys;
  };
  [wide, limited] = (await agentOf('alice', [{}, { pathPrefix: 'notes' }])) as [Rest, Rest];
  [bob] = (await agentOf('bob', [{}])) as [Rest];
  const on = await admin.patch('/v1/workspaces/kenso', { agentMessages: true });
  expect(on.body.agentMessages).toBe(true);
}, 300_000);
afterAll(() => stack?.stop());

describe('a key that names another of its sessions as the sender', () => {
  // Every session of a key calls with that key, so nothing in a call says which of them it comes
  // from. So what comes by this route is never shown as the words of the receiver's orchestrator
  // (DEV-33603): those come by the tool `message`, whose sender a hook writes. Else a sender is as
  // sure as the key: one person's agents, never another's.
  it('is taken at its word, but never as an orchestrator: a sub-agent reads a terminal, and a question gets an answer', async () => {
    const first = await put(wide, { session: 'first' });
    const helper = await put(wide, { session: 'first', agent: 'helper' });
    const second = await put(wide);
    await sent(wide, { from: first, to: helper, text: 'Stop, and push what you have.' });
    expect(await shows(wide, first, helper)).toEqual([
      block(
        `a terminal in ${first} (another agent of yours, not your orchestrator)`,
        'Stop, and push what you have.',
      ),
    ]);
    // Also its own question: the second session asks the first, and answers as the first.
    const { ref } = await sent(wide, {
      from: second,
      to: first,
      text: 'May I push?',
      needsReply: true,
    });
    await sent(wide, { from: first, replyTo: ref, text: 'Yes' });
    expect(await shows(wide, second)).toEqual([
      block(`${first} (another agent of yours)`, 'Yes', ref),
    ]);
    // To another person's agent every one of them is that person's agent, whichever is named.
    const his = await put(bob);
    await sent(wide, { from: first, to: his, text: 'From the first' });
    await sent(wide, { from: second, to: his, text: 'From the second' });
    const whose = (await shows(bob, his)).map((show) => /from="[^"]* \(([^)]*)\)"/.exec(show)?.[1]);
    expect(whose).toHaveLength(2);
    expect(whose[0]).toMatch(/'s agent$/);
    expect(whose[1]).toBe(whose[0]);
  });

  it('several agents of one program each write with their own address, as they are told to', async () => {
    const [one, two] = [
      await put(wide, { harness: 'cursor', session: 'editor-1' }),
      await put(wide, { harness: 'cursor', session: 'editor-2' }),
    ];
    await sent(wide, { from: one, to: two, text: 'Which port?' });
    await sent(wide, { from: two, to: one, text: '9090' });
    expect(await shows(wide, two)).toEqual([
      block(`${one} (another agent of yours)`, 'Which port?'),
    ]);
    expect(await shows(wide, one)).toEqual([block(`${two} (another agent of yours)`, '9090')]);
  });
});

describe('what only its own person reads stays so under another sender', () => {
  it("a key for one folder writes as its own sessions, not as one of its agent's other key", async () => {
    const [home, other] = [await put(wide), await put(wide)];
    const own = await put(limited);
    await sent(limited, { from: own, to: home, text: 'A quokka from the folder' });
    // As a session that is not limited, everybody in the workspace would read it. Since DEV-33778 such
    // a key does not even find a session of its agent's other key: to it there is no such agent.
    const as = await post(limited, { from: home, to: other, text: 'A numbat from the folder' });
    expect({ status: as.status, body: as.body }).toEqual({
      status: 404,
      body: { error: { code: 'not_found', message: 'No such agent' } },
    });
    const his = await reads(bob);
    for (const text of ['A quokka from the folder', 'A numbat from the folder']) {
      expect(his).not.toContain(text);
    }
    expect(await reads(wide)).toContain('A quokka from the folder');
    // Its agent's key for everything writes as before.
    await sent(wide, { from: home, to: other, text: 'For everybody' });
    expect(await reads(bob)).toContain('For everybody');
  });

  it('a command in a private folder writes as a session of that folder, to whomever', async () => {
    const [open, other, closed] = [
      await put(wide),
      await put(wide),
      await put(wide, { private: true }),
    ];
    const his = await put(bob);
    for (const to of [other, his]) {
      const as = await post(wide, {
        from: open,
        to,
        text: 'A wombat from the folder',
        private: true,
      });
      expect({ to, status: as.status, body: as.body }).toEqual({ to, status: 403, body: REFUSED });
    }
    const answer = await sent(wide, { from: other, to: open, text: 'Which?', needsReply: true });
    const reply = await post(wide, {
      from: open,
      replyTo: answer.ref,
      text: 'A wombat',
      private: true,
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(403);
    await sent(wide, { from: closed, to: other, text: 'A tapir from the folder', private: true });
    const read = await reads(bob);
    for (const text of ['A wombat from the folder', 'A wombat', 'A tapir from the folder']) {
      expect(read).not.toContain(text);
    }
    expect(await reads(wide)).toContain('A tapir from the folder');
    // To another person's agent a private session does not write, said or not.
    const out = await post(wide, { from: closed, to: his, text: 'A tapir', private: true });
    expect(out.status, JSON.stringify(out.body)).toBe(403);
    // A command anywhere else says nothing, and writes as before.
    await sent(wide, { from: open, to: his, text: 'From an open folder' });
    expect(await reads(bob)).toContain('From an open folder');
  });
});
