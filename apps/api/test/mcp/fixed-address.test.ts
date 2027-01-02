// DEV-34828: a fixed address. An agent that connects with nothing but its key and the /mcp URL, or a
// person's own sign-in there, is found under a name such as help-bot, also before its first call,
// takes what waits for it with a tool call, and answers. Who may give the name, what the rule for it
// is and what the database does with it: packages/db/test/agent-addresses.test.ts. The same steps on
// a running stack: ../acceptance/98-fixed-address.test.ts.
import { NOTE_MEANS, TEAMMATE_NOTE_MEANS } from '@onebrain/domain';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Json, type Rest, rest, type Stack, startStack } from '../acceptance/helpers.ts';

let stack: Stack;
let admin: Rest;
let bob: Rest; // an editor
let helperId: string;
let helperKey: string; // the agent with the fixed address, of admin@test
let mate: Rest; // another agent of admin@test, a client with hooks
let mateKey: string;
let boss: string; // its address
let bobsAgent: Rest;
let bobsKey: string;
let bobsAddress: string;

const RULE =
  'A fixed address is 3 to 32 lowercase letters, digits and single dashes, starting with a letter and ending with a letter or a digit, with a dash in it or more than 6 characters. It does not start with orchestrator, sub-agent, one-brain, onebrain or system, is not everyone, all-agents, my-user or the-user, nor log- and a number, has no word you, your or yours, and without a dash it does not begin like a random address with a digit in it (k7f2abc)';

const post = (method: string, params: Json, bearer: string, session?: string) =>
  fetch(`${stack.url}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(session ? { 'Mcp-Session-Id': session } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
/** The id /mcp gives a client of this name: none for the clients that have hooks. */
const connect = async (bearer: string, name = 'helper'): Promise<string | undefined> => {
  const info = {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name, version: '0' },
  };
  return (await post('initialize', info, bearer)).headers.get('Mcp-Session-Id') ?? undefined;
};
type Said = { isError: boolean; texts: string[] };
const call = async (name: string, args: Json, bearer: string, session?: string): Promise<Said> => {
  const response = await post('tools/call', { name, arguments: args }, bearer, session);
  expect(response.status).toBe(200);
  const { result } = (await response.json()) as Json;
  return {
    isError: result.isError === true,
    texts: result.content.map((item: Json) => item.text as string),
  };
};
const message = (args: Json, bearer = helperKey, session?: string) =>
  call('message', args, bearer, session);
const first = (said: Said): Json => JSON.parse(said.texts[0] as string);
const block = (from: string, text: string, more = NOTE_MEANS) =>
  `<onebrain-message from="${from} (another agent of yours)"${more}>${text}</onebrain-message>`;
/** What a question says of itself in its tag. */
const question = (ref: string) =>
  ` question="${ref}" means="part of your job: answer it in words, with mcp__onebrain__message, reply_to ${ref}. A small change it asks for in a file you are on is too, if your own job allows it. A task of its own is not"`;
const waiting = async (as: Rest, address: string): Promise<Json[]> =>
  (await as.get(`agent-messages/waiting?session=${address}`)).body.data;
const turn = async (agentMessages: boolean) => {
  const reply = await admin.patch('/v1/workspaces/kenso', { agentMessages });
  expect(reply.body.agentMessages).toBe(agentMessages);
};
const session = async (as: Rest, name: string): Promise<string> => {
  const body = { harness: 'claude-code', session: name, state: 'working' };
  const reply = await as.put('agent-sessions', body);
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body.address;
};
const events = async (action: string): Promise<Json[]> => [
  ...(await stack.adminSql`
    select resource_kind as kind, resource_id as id, detail from audit_events
     where action = ${action} order by seq`),
];
const NO_AGENT = '{"error":{"code":"not_found","message":"No such agent"}}';
const INTRO = 'One Brain messages: your user connected their agents';

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = rest(stack, await stack.token('admin@test'));
  expect((await admin.post('members', { email: 'bob@test', role: 'editor' })).status).toBe(201);
  bob = rest(stack, await stack.token('bob@test'));
  const agent = async (as: Rest, name: string, owner: string, key: Json = {}) => {
    const made = await as.post('agents', { name, owner });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const { body } = await as.post(`agents/${made.body.id}/keys`, key);
    return { id: made.body.id as string, key: body.key as string };
  };
  ({ id: helperId, key: helperKey } = await agent(admin, 'helper', 'admin@test'));
  mateKey = (await agent(admin, 'claude-code', 'admin@test')).key;
  mate = rest(stack, mateKey);
  bobsKey = (await agent(bob, 'bob-laptop', 'bob@test')).key;
  bobsAgent = rest(stack, bobsKey);
  await turn(true);
  boss = await session(mate, 'boss');
  bobsAddress = await session(bobsAgent, 'bobs');
}, 300_000);
afterAll(() => stack?.stop());

describe('giving an agent its address', () => {
  it('is for its owner and an admin, by the rule, and each change is one audit event', async () => {
    const path = `agents/${helperId}/address`;
    // Before it has one, it is a client like any other: with no session of ours it is not connected.
    expect((await message({ take: true })).texts).toEqual([
      '{"error":{"code":"invalid_request","message":"This client is not connected for messages. Run onebrain connect"}}',
    ]);
    for (const address of [
      ...['k7f2', 'kenso', 'orchestrator', 'sub-agents', 'log', 'your-agent'],
      // From a security check: what reads as One Brain's own words.
      ...['everyone', 'all-agents', 'one-brain-system', 'onebrain-notice', 'the-user', 'my-user'],
      ...['orchestrator-1', 'sub-agents-2', 'log-1', 'k7f2abc', 'system-bot'],
    ]) {
      const refused = await admin.put(path, { address });
      expect([address, refused.status, refused.body.error]).toEqual([
        address,
        400,
        { code: 'invalid_request', message: RULE },
      ]);
    }
    expect((await bob.put(path, { address: 'help-bot' })).status).toBe(403);
    expect((await mate.put(path, { address: 'help-bot' })).status).toBe(403); // an agent's key
    expect((await rest(stack, helperKey).put(path, { address: 'help-bot' })).status).toBe(403);
    expect(await events('agent.address')).toEqual([]);

    const named = await admin.put(path, { address: 'help-bot' });
    expect([named.status, named.body]).toEqual([
      200,
      expect.objectContaining({ id: helperId, name: 'helper', address: 'help-bot' }),
    ]);
    expect(await events('agent.address')).toEqual([
      { kind: 'agent', id: helperId, detail: { address: 'help-bot' } },
    ]);
    const listed = (await admin.get('agents')).body.data as Json[];
    expect(listed.map(({ name, address }) => [name, address])).toEqual([
      ['bob-laptop', undefined],
      ['claude-code', undefined],
      ['helper', 'help-bot'],
    ]);
    // One name, one owner of it.
    const other = listed.find(({ name }) => name === 'claude-code');
    const taken = await admin.put(`agents/${other.id}/address`, { address: 'help-bot' });
    expect([taken.status, taken.body.error]).toEqual([
      409,
      { code: 'conflict', message: 'Another one in this workspace has this address' },
    ]);
    expect(
      (
        await admin.put('agents/00000000-0000-4000-8000-000000000000/address', {
          address: 'help-bot',
        })
      ).status,
    ).toBe(404);
  });
});

describe('an agent that never called', () => {
  it('is found under its address, and find says that it reads when it next calls', async () => {
    const found = (await mate.get(`agent-sessions?find=help-bot&from=${boss}`)).body.data as Json[];
    expect(found).toEqual([
      expect.objectContaining({
        address: 'help-bot',
        relation: 'yours',
        state: 'idle',
        harness: 'other',
        fixed: true,
        calledAt: null,
      }),
    ]);
    const lines = first(await call('message', { find: 'help', from: boss }, mateKey));
    expect(lines.agents).toEqual([
      'help-bot (another agent of yours) idle, fixed address, reads messages when it next calls (never called)',
    ]);
    // With no word to find it by, it stands among those that are there now.
    const all = (await mate.get(`agent-sessions?from=${boss}`)).body.data as Json[];
    expect(all.map(({ address }) => address)).toContain('help-bot');
  });
});

describe('with nothing but its key', () => {
  it('takes a question that waited, answers it, and the asker is woken with the answer', async () => {
    const asked = await mate.post('agent-messages', {
      from: boss,
      to: 'help-bot',
      text: 'Which port?',
      needsReply: true,
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    const [{ ref }] = asked.body.data;
    const note = await mate.post('agent-messages', { from: boss, to: 'help-bot', text: 'Hello' });
    expect(note.status).toBe(201);

    // A client that /mcp gives no session: it has its key alone.
    expect(await connect(helperKey, 'claude-code')).toBeUndefined();
    const taken = await message({ take: true });
    expect(taken.isError).toBe(false);
    expect(first(taken)).toEqual({ you: 'help-bot', messages: 2 });
    expect(taken.texts[1]).toContain(INTRO);
    expect(taken.texts[1]).toContain('You are help-bot. ');
    // The question first, though the note is as old.
    expect(taken.texts[2]).toBe(
      [block(boss, 'Which port?', question(ref)), block(boss, 'Hello')].join('\n'),
    );
    expect(taken.texts).toHaveLength(3);
    // Handed out once.
    expect((await message({ take: true })).texts).toEqual(['{"you":"help-bot","messages":0}']);

    const answered = await message({ reply_to: ref, text: '9090' });
    expect(answered.texts).toEqual([`{"sent":"${boss}"}`]);
    const got = (await waiting(mate, boss)).filter(({ show }) => show.includes(`answer="${ref}"`));
    expect(got).toMatchObject([{ kind: 'answer', to: boss, wake: true }]);
    expect(got[0].show).toBe(
      `<onebrain-message from="help-bot (another agent of yours)" answer="${ref}">9090</onebrain-message>`,
    );
  });

  it('sends and finds from its address, and is told to ask for an answer', async () => {
    expect((await message({ to: boss, text: 'Done here' })).texts).toEqual([`{"sent":"${boss}"}`]);
    expect((await waiting(mate, boss)).at(-1)).toMatchObject({
      show: block('help-bot', 'Done here'),
    });
    const asked = first(await message({ to: boss, text: 'Ready?', needs_reply: true }));
    expect(asked).toEqual({
      asked: boss,
      id: expect.stringMatching(/^\w{4}$/),
      note: 'Nothing brings the answer to you: ask for it with take',
    });
    const reply = await mate.post('agent-messages', { from: boss, replyTo: asked.id, text: 'Yes' });
    expect(reply.status).toBe(201);
    const taken = await message({ take: true });
    expect(first(taken)).toEqual({ you: 'help-bot', messages: 1 });
    expect(taken.texts[2]).toBe(block(boss, 'Yes', ` answer="${asked.id}"`));
    // It does not list itself.
    const found = first(await message({ find: '' }));
    // Without a word a line is the address, and the task of an agent that has one.
    const named = found.agents.map((line: string) => line.split(' ')[0]);
    expect(named).toContain(boss);
    expect(named).not.toContain('help-bot');
    // Find then says when it last called.
    const lines = first(await call('message', { find: 'help-bot', from: boss }, mateKey));
    expect(lines.agents).toEqual([
      'help-bot (another agent of yours) working, fixed address, reads messages when it next calls (last call within the hour)',
    ]);
  });

  it('gets what waits behind any other call when /mcp gave it a session, with what a message is', async () => {
    const given = await connect(helperKey);
    expect(given).toMatch(/^ob-/);
    await mate.post('agent-messages', { from: boss, to: 'help-bot', text: 'Stop' });
    const searched = await call('search', { query: 'invoices' }, helperKey, given);
    expect(searched.texts.slice(1)).toEqual([
      expect.stringContaining('You are help-bot. '),
      block(boss, 'Stop'),
    ]);
    // It writes from its address there too, and registers no session of its own.
    expect((await message({ to: boss, text: 'Stopped' }, helperKey, given)).texts).toEqual([
      `{"sent":"${boss}"}`,
    ]);
    const rows =
      await stack.adminSql`select 1 from agent_sessions where client_session = ${given as string}`;
    expect(rows).toHaveLength(0);
    // A call with take has no mail behind it: it is the answer.
    await mate.post('agent-messages', { from: boss, to: 'help-bot', text: 'Go on' });
    const taken = await message({ take: true }, helperKey, given);
    expect(taken.texts).toHaveLength(3);
    expect(taken.texts[2]).toBe(block(boss, 'Go on'));
  });

  it('is still there after 40 days without a call, where any other session has ended', async () => {
    await stack.adminSql`
      update agent_sessions
         set started_at = now() - interval '41 days', seen_at = now() - interval '40 days'
       where address = 'help-bot'`;
    const found = (await mate.get(`agent-sessions?find=help-bot&from=${boss}`)).body.data as Json[];
    expect(found).toMatchObject([{ address: 'help-bot', state: 'idle', fixed: true }]);
    const lines = first(await call('message', { find: 'help-bot', from: boss }, mateKey));
    expect(lines.agents[0]).toContain(
      'idle, fixed address, reads messages when it next calls (last call 40 days ago)',
    );
    const sent = await mate.post('agent-messages', {
      from: boss,
      to: 'help-bot',
      text: 'Still there?',
    });
    expect(sent.status).toBe(201);
    // The board shows its job as done meanwhile, as that of any client that stayed away, and as
    // running again once it called.
    const [row] = await stack.adminSql`select id from agent_sessions where address = 'help-bot'`;
    const state = async () => (await admin.get(`agent-board/jobs/${row?.id}`)).body.job.state;
    expect(await state()).toBe('done');
    expect((await message({ take: true })).texts[2]).toBe(block(boss, 'Still there?'));
    expect(await state()).toBe('running');
  });

  it('gets a secret masked, as every agent does', async () => {
    const secret = ['AKIA', 'Q3EGWZ7TBSMXK4PD'].join('');
    const sent = await mate.post('agent-messages', {
      from: boss,
      to: 'help-bot',
      text: `Use ${secret} there`,
    });
    expect(sent.status).toBe(201);
    const taken = await message({ take: true });
    expect(taken.texts[2]).toMatch(/>Use \[redacted:[\w-]+\] there<\/onebrain-message>$/);
    expect(taken.texts.join('\n')).not.toContain(secret);
    // And what it writes itself.
    const own = await message({ to: boss, text: `Mine is ${secret}` });
    expect(own.texts).toEqual([
      `{"sent":"${boss}"}`,
      '1 secret in your text was masked before it was sent.',
    ]);
    expect((await waiting(mate, boss)).at(-1).show).not.toContain(secret);
  });
});

describe('a person’s own sign-in at /mcp', () => {
  it('has the person’s address: set by them, found by their agents, taken and answered', async () => {
    const me = (await bob.get('/v1/me')).body.principal.id as string;
    const bobToken = await stack.token('bob@test');
    // Not connected before: a sign-in alone is no address.
    expect((await message({ take: true }, bobToken)).isError).toBe(true);
    // Not theirs to give: another member's. An admin gives anybody's.
    const adminId = (await admin.get('/v1/me')).body.principal.id as string;
    expect((await bob.put(`members/${adminId}/address`, { address: 'the-admin' })).status).toBe(
      403,
    );
    expect((await bobsAgent.put(`members/${me}/address`, { address: 'bobs-claude' })).status).toBe(
      403,
    );
    const taken = await bob.put(`members/${me}/address`, { address: 'help-bot' });
    expect(taken.status).toBe(409);
    const named = await bob.put(`members/${me}/address`, { address: 'bobs-claude' });
    expect([named.status, named.body]).toEqual([
      200,
      expect.objectContaining({ principalId: me, email: 'bob@test', address: 'bobs-claude' }),
    ]);
    expect((await events('agent.address')).at(-1)).toEqual({
      kind: 'member',
      id: me,
      detail: { address: 'bobs-claude' },
    });
    const members = (await admin.get('members')).body.data as Json[];
    expect(members.map(({ email, address }) => [email, address])).toEqual([
      ['admin@test', undefined],
      ['bob@test', 'bobs-claude'],
    ]);

    // A Claude Code agent of the same person asks it.
    const found = (await bobsAgent.get(`agent-sessions?find=bobs-claude&from=${bobsAddress}`)).body
      .data as Json[];
    expect(found).toMatchObject([
      { address: 'bobs-claude', relation: 'yours', fixed: true, calledAt: null },
    ]);
    const asked = await bobsAgent.post('agent-messages', {
      from: bobsAddress,
      to: 'bobs-claude',
      text: 'Which region?',
      needsReply: true,
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    const [{ ref }] = asked.body.data;
    const got = await message({ take: true }, bobToken);
    expect(first(got)).toEqual({ you: 'bobs-claude', messages: 1 });
    expect(got.texts[1]).toContain('You are bobs-claude. ');
    expect(got.texts[2]).toBe(block(bobsAddress, 'Which region?', question(ref)));
    expect((await message({ reply_to: ref, text: 'Frankfurt' }, bobToken)).texts).toEqual([
      `{"sent":"${bobsAddress}"}`,
    ]);
    const answers = (await waiting(bobsAgent, bobsAddress)).filter(({ show }) =>
      show.includes(`answer="${ref}"`),
    );
    expect(answers).toMatchObject([{ kind: 'answer', to: bobsAddress, wake: true }]);
    // The address is the person's, not their agent's: its key is no part of it.
    expect((await message({ take: true }, bobsKey)).isError).toBe(true);

    const gone = await admin.del(`members/${me}/address`);
    expect([gone.status, gone.body.address]).toEqual([200, undefined]);
    expect((await message({ take: true }, bobToken)).isError).toBe(true);
  });
});

describe('the first call of an app a person signed in with OAuth', () => {
  /** When the address last called, as the screen that connects an agent asks for it (AMEM-177). */
  const calledAt = async (): Promise<string | null> => {
    const { data } = (await bob.get('agent-sessions?find=bobs-grok')).body;
    expect(data).toMatchObject([{ address: 'bobs-grok', fixed: true }]);
    return data[0].calledAt;
  };
  let me: string;
  beforeEach(async () => {
    me = (await bob.get('/v1/me')).body.principal.id as string;
    await bob.put('/v1/me/workspace', { workspace: 'kenso' });
    const named = await bob.put(`members/${me}/address`, { address: 'bobs-grok' });
    expect(named.status, JSON.stringify(named.body)).toBe(200);
    expect(await calledAt()).toBeNull();
  });
  afterEach(async () => {
    expect((await bob.del(`members/${me}/address`)).status).toBe(200);
  });

  // The names are not the address's, and one is that of a client with hooks, which gets no session.
  it.each(['xAI Remote Connector', 'cursor-cloud'])(
    'is seen at any tool, with no session sent back, whatever it is called: %s',
    async (name) => {
      const app = await stack.token('bob@test', { client: `registered-${name}` });
      await connect(app, name);
      expect(await calledAt()).toBeNull(); // it said hello, and called no tool yet
      const said = await call('search', { query: 'invoices' }, app);
      expect([said.isError, said.texts.length]).toEqual([false, 1]);
      expect(Date.parse((await calledAt()) as string)).toBeGreaterThan(Date.now() - 60_000);
    },
  );

  it('is not one of the web app, of an agent’s key, or of another person', async () => {
    const others = [
      await stack.token('bob@test'), // the web app's client
      bobsKey,
      await stack.token('admin@test', { client: 'registered-app' }),
    ];
    await admin.put('/v1/me/workspace', { workspace: 'kenso' });
    for (const bearer of others) {
      expect((await call('search', { query: 'invoices' }, bearer)).isError).toBe(false);
    }
    expect(await calledAt()).toBeNull();
  });

  it('hands out no mail behind its answer: without a session it asks with take', async () => {
    const app = await stack.token('bob@test', { client: 'registered-app' });
    const body = { from: bobsAddress, to: 'bobs-grok', text: 'Which region?' };
    expect((await bobsAgent.post('agent-messages', body)).status).toBe(201);
    expect((await call('search', { query: 'invoices' }, app)).texts).toHaveLength(1);
    expect(first(await message({ take: true }, app))).toEqual({ you: 'bobs-grok', messages: 1 });
  });
});

describe('who reaches it', () => {
  it('is nobody of another workspace: No such agent, twice the same, as for a name nobody has', async () => {
    await stack.bootstrap('Far', 'eve@test', 'far');
    const eve = rest(stack, await stack.token('eve@test'), 'far');
    expect((await eve.patch('/v1/workspaces/far', { agentMessages: true })).status).toBe(200);
    const made = await eve.post('agents', { name: 'far-agent', owner: 'eve@test' });
    const farKey = (await eve.post(`agents/${made.body.id}/keys`, {})).body.key as string;
    const far = rest(stack, farKey, 'far');
    const from = (
      await far.put('agent-sessions', { harness: 'claude-code', session: 'far', state: 'working' })
    ).body.address;
    const tries: string[] = [];
    for (const to of ['help-bot', 'help-bot', 'nobody-here']) {
      const said = await call('message', { from, to, text: 'Hi' }, farKey);
      tries.push(JSON.stringify(said));
      const sent = await far.post('agent-messages', { from, to, text: 'Hi' });
      tries.push(JSON.stringify([sent.status, sent.body]));
    }
    expect(tries[0]).toBe(JSON.stringify({ isError: true, texts: [NO_AGENT] }));
    expect(tries[1]).toBe('[404,{"error":{"code":"not_found","message":"No such agent"}}]');
    expect([tries[2], tries[3]]).toEqual([tries[0], tries[1]]);
    expect([tries[4], tries[5]]).toEqual([tries[0], tries[1]]);
    for (const find of ['help-bot', 'help', '']) {
      const found = (await far.get(`agent-sessions?find=${find}&from=${from}`)).body.data as Json[];
      expect(found).toEqual([]);
    }
    // The same name is free there, and it is another agent.
    const named = await eve.put(`agents/${made.body.id}/address`, { address: 'help-bot' });
    expect(named.status).toBe(200);
    await far.post('agent-messages', { from, to: 'help-bot', text: 'Only here' });
    expect(first(await message({ take: true }))).toEqual({ you: 'help-bot', messages: 0 });
    expect(first(await call('message', { take: true }, farKey))).toEqual({
      you: 'help-bot',
      messages: 1,
    });
  });

  it('is only its own person’s agents while its key opens one folder, and nothing says so', async () => {
    const made = await admin.post('agents', { name: 'narrow', owner: 'admin@test' });
    expect((await admin.post('folders', { path: 'narrow' })).status).toBe(201);
    const narrowKey = (await admin.post(`agents/${made.body.id}/keys`, { pathPrefix: 'narrow' }))
      .body.key as string;
    expect(
      (await admin.put(`agents/${made.body.id}/address`, { address: 'narrow-bot' })).status,
    ).toBe(200);
    const tries: string[] = [];
    for (const to of ['narrow-bot', 'narrow-bot', 'nobody-here']) {
      const sent = await bobsAgent.post('agent-messages', { from: bobsAddress, to, text: 'Hi' });
      tries.push(JSON.stringify([sent.status, sent.body]));
    }
    expect(tries[0]).toBe('[404,{"error":{"code":"not_found","message":"No such agent"}}]');
    expect(new Set(tries).size).toBe(1);
    const found = (await bobsAgent.get(`agent-sessions?find=narrow&from=${bobsAddress}`)).body.data;
    expect(found).toEqual([]);
    // Its own person's agent reaches it, before its first call and after.
    for (const text of ['One', 'Two']) {
      const sent = await mate.post('agent-messages', { from: boss, to: 'narrow-bot', text });
      expect(sent.status, JSON.stringify(sent.body)).toBe(201);
      const taken = await message({ take: true }, narrowKey);
      expect(taken.texts[2]).toBe(block(boss, text));
    }
    expect(
      (await bobsAgent.post('agent-messages', { from: bobsAddress, to: 'narrow-bot', text: 'Hi' }))
        .status,
    ).toBe(404);
  });

  it('is anybody of the workspace otherwise, as for any agent', async () => {
    const sent = await bobsAgent.post('agent-messages', {
      from: bobsAddress,
      to: 'help-bot',
      text: 'From Bob',
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const taken = await message({ take: true });
    expect(taken.texts[2]).toBe(
      `<onebrain-message from="${bobsAddress} (bob's agent)"${TEAMMATE_NOTE_MEANS}>From Bob</onebrain-message>`,
    );
  });
});

describe('an address that goes', () => {
  it('hands out nothing more, frees the name, and is not found', async () => {
    await mate.post('agent-messages', { from: boss, to: 'help-bot', text: 'Too late' });
    const before = (await events('agent.address')).length;
    const gone = await admin.del(`agents/${helperId}/address`);
    expect([gone.status, gone.body.address]).toEqual([200, undefined]);
    expect((await events('agent.address')).slice(before)).toEqual([
      { kind: 'agent', id: helperId, detail: { address: null } },
    ]);
    expect((await message({ take: true })).isError).toBe(true);
    const sent = await mate.post('agent-messages', { from: boss, to: 'help-bot', text: 'Hi' });
    expect([sent.status, sent.body.error.message]).toEqual([404, 'No such agent']);
    expect((await mate.get(`agent-sessions?find=help-bot&from=${boss}`)).body.data).toEqual([]);
    // Back under the same name it starts with nothing.
    expect((await admin.put(`agents/${helperId}/address`, { address: 'help-bot' })).status).toBe(
      200,
    );
    expect(first(await message({ take: true }))).toEqual({ you: 'help-bot', messages: 0 });
  });

  it('is nowhere while messages are off: the routes are not found, and no list names it', async () => {
    await turn(false);
    try {
      for (const reply of [
        await admin.put(`agents/${helperId}/address`, { address: 'help-bot-2' }),
        await admin.del(`agents/${helperId}/address`),
      ]) {
        expect([reply.status, reply.body.error]).toEqual([
          404,
          { code: 'not_found', message: 'Agent messages are off' },
        ]);
      }
      const listed = (await admin.get('agents')).body.data as Json[];
      expect(listed.filter(({ address }) => address !== undefined)).toEqual([]);
      const members = (await admin.get('members')).body.data as Json[];
      expect(members.filter(({ address }) => address !== undefined)).toEqual([]);
      const tools = (await (await post('tools/list', {}, helperKey)).json()) as Json;
      expect(tools.result.tools.map(({ name }: Json) => name)).not.toContain('message');
      expect((await message({ take: true })).texts).toEqual([
        '{"error":{"code":"not_found","message":"Agent messages are off"}}',
      ]);
    } finally {
      await turn(true);
    }
    expect(
      (await admin.get('agents')).body.data.find(({ name }: Json) => name === 'helper').address,
    ).toBe('help-bot');
  });
});
