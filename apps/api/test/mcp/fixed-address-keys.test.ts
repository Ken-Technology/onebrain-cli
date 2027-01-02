// DEV-34828, the security check: what a key may take at a fixed address, who gets a
// name that was somebody's, and what an agent's own key cannot do to its address.
//   1. A key for one folder is not the address while a key that opens everything stands beside it: it
//      takes nothing there. Once that key is revoked the address is closed and the folder key is the
//      address, handed what its owner's agents wrote and nothing else. What a teammate wrote waits for
//      a key that may hear it, and a sender is told the same before and after any call.
//   2. A name that was freed goes to another owner by a workspace admin alone.
//   4. A paused key takes no mail: the message waits.
//   5. An agent's key cannot end the session of its fixed address, nor put a sub-agent below it. The
//      address goes when the last key of its agent is revoked.
// The rule for a name (3) is in packages/db/test/agent-addresses.test.ts, and the audit event of
// setAgentAddress (6) in packages/domain/test/agents/address-audit.test.ts.
// And from the second check: a freed name is not taken by a request that asks for it while it is being
// freed, a key is handed no question it may not answer, and a paused key takes no mail over the routes
// either. What a folder key reads in every place of a closed address is in
// fixed-address-folder-key.test.ts, and that it is refused in every place of an open one in
// fixed-address-open.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, type Rest, rest, type Stack, startStack } from '../acceptance/helpers.ts';

let stack: Stack;
let admin: Rest;
let bob: Rest; // an editor
let carol: Rest; // another editor
let mate: Rest; // an agent of admin@test with hooks
let boss: string; // its address
let bobsAgent: Rest;
let bobsAddress: string;

const post = (method: string, params: Json, bearer: string) =>
  fetch(`${stack.url}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
type Said = { isError: boolean; texts: string[] };
const message = async (args: Json, bearer: string): Promise<Said> => {
  const response = await post('tools/call', { name: 'message', arguments: args }, bearer);
  expect(response.status).toBe(200);
  const { result } = (await response.json()) as Json;
  return {
    isError: result.isError === true,
    texts: result.content.map((item: Json) => item.text as string),
  };
};
/** What a take handed out: the texts between the tags, in their order. */
const taken = async (bearer: string): Promise<string[]> => {
  const said = await message({ take: true }, bearer);
  expect(said.isError, said.texts.join('\n')).toBe(false);
  const blocks = said.texts.slice(1).join('\n');
  return [...blocks.matchAll(/>([^<]*)<\/onebrain-message>/g)].map(([, text]) => text as string);
};
const session = async (as: Rest, name: string): Promise<string> => {
  const reply = await as.put('agent-sessions', {
    harness: 'claude-code',
    session: name,
    state: 'working',
  });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body.address;
};
type Agent = { id: string; key: string; keyId: string };
/** One more key of an agent: the secret, and the id it is revoked by. */
const keyOf = async (as: Rest, id: string, body: Json = {}) => {
  const made = await as.post(`agents/${id}/keys`, body);
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return { key: made.body.key as string, keyId: made.body.keyId as string };
};
const agent = async (as: Rest, name: string, owner: string, key: Json = {}): Promise<Agent> => {
  const made = await as.post('agents', { name, owner });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return { id: made.body.id as string, ...(await keyOf(as, made.body.id, key)) };
};
const named = async (as: Rest, id: string, address: string) => {
  const reply = await as.put(`agents/${id}/address`, { address });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
};
/** What a sender is told: the status and the body, as one text. */
const told = async (as: Rest, from: string, to: string, text: string) => {
  const sent = await as.post('agent-messages', { from, to, text });
  return JSON.stringify([sent.status, sent.status === 201 ? 'sent' : sent.body]);
};
const SENT = '[201,"sent"]';
/** What a key for one folder is told at an address that is open (notTheAddress in sessions.ts). */
const notTheAddress = (address: string) => ({
  code: 'forbidden',
  message: `This key is limited to one folder, and ${address} is open to its whole agent: only a key that opens everything is ${address}. This key messages as a session of its own`,
});
/** The error of a call of the tool that failed. */
const refused = async (args: Json, bearer: string): Promise<Json> => {
  const said = await message(args, bearer);
  expect(said.isError, said.texts.join('\n')).toBe(true);
  return JSON.parse(said.texts[0] as string).error;
};
const NO_AGENT = '[404,{"error":{"code":"not_found","message":"No such agent"}}]';
/** How many messages wait at an address, as the database has it. */
const ready = async (address: string): Promise<number> => {
  const [row] = await stack.adminSql`
    select count(*)::int as n from agent_messages m join agent_sessions s on s.id = m.to_id
     where s.address = ${address} and m.state = 'ready'`;
  return row?.n as number;
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = rest(stack, await stack.token('admin@test'));
  for (const email of ['bob@test', 'carol@test']) {
    expect((await admin.post('members', { email, role: 'editor' })).status).toBe(201);
  }
  bob = rest(stack, await stack.token('bob@test'));
  carol = rest(stack, await stack.token('carol@test'));
  mate = rest(stack, (await agent(admin, 'claude-code', 'admin@test')).key);
  bobsAgent = rest(stack, (await agent(bob, 'bob-laptop', 'bob@test')).key);
  expect((await admin.patch('/v1/workspaces/kenso', { agentMessages: true })).status).toBe(200);
  boss = await session(mate, 'boss');
  bobsAddress = await session(bobsAgent, 'bobs');
}, 300_000);
afterAll(() => stack?.stop());

describe('1. a key for one folder at a fixed address', () => {
  it('is not the address while a key that opens everything stands beside it: it takes nothing, marks nothing and writes nothing there', async () => {
    const both = await agent(admin, 'both', 'admin@test');
    const narrow = await keyOf(admin, both.id, { pathPrefix: 'narrow' });
    await named(admin, both.id, 'both-bot');
    const REFUSED = notTheAddress('both-bot');
    // Whoever called last, a teammate is told the same: the name is open while one key may hear it.
    const tries = [await told(bobsAgent, bobsAddress, 'both-bot', 'Teammate one')];
    expect(await refused({ take: true }, narrow.key)).toEqual(REFUSED);
    tries.push(await told(bobsAgent, bobsAddress, 'both-bot', 'Teammate two'));
    expect(await told(mate, boss, 'both-bot', 'Owner one')).toBe(SENT);
    // The folder key: nothing, also of what its owner's agent wrote, however often it asks.
    expect(await refused({ take: true }, narrow.key)).toEqual(REFUSED);
    tries.push(await told(bobsAgent, bobsAddress, 'both-bot', 'Teammate three'));
    expect(tries).toEqual([SENT, SENT, SENT]);
    expect(await ready('both-bot')).toBe(4);
    // The key that opens everything is the address, and takes all of it.
    expect(await taken(both.key)).toEqual([
      'Teammate one',
      'Teammate two',
      'Owner one',
      'Teammate three',
    ]);
    tries.push(await told(bobsAgent, bobsAddress, 'both-bot', 'Teammate four'));
    expect(tries.at(-1)).toBe(SENT);
    // What the folder key cannot be handed it cannot mark as arrived either, nor read as waiting.
    const [waiting] = await stack.adminSql`
      select m.id from agent_messages m join agent_sessions s on s.id = m.to_id
       where s.address = 'both-bot' and m.state = 'ready'`;
    const id = waiting?.id as string;
    const marked = await rest(stack, narrow.key).post('agent-messages/received', {
      session: 'both-bot',
      ids: [id],
    });
    expect([marked.status, marked.body.error]).toEqual([403, REFUSED]);
    expect(await ready('both-bot')).toBe(1);
    const waits = await rest(stack, narrow.key).get('agent-messages/waiting?session=both-bot');
    expect([waits.status, waits.body.error]).toEqual([403, REFUSED]);
    expect(await taken(both.key)).toEqual(['Teammate four']);
    // And it writes nothing from the open name: what an open session writes the workspace reads.
    expect(await refused({ to: boss, text: 'From the folder key' }, narrow.key)).toEqual(REFUSED);
    const wrote = await rest(stack, narrow.key).post('agent-messages', {
      from: 'both-bot',
      to: boss,
      text: 'From the folder key',
    });
    expect([wrote.status, wrote.body.error]).toEqual([403, REFUSED]);
  });

  it('takes nothing a teammate wrote before the key that opens everything was revoked, and the name is closed from then on', async () => {
    const solo = await agent(admin, 'solo', 'admin@test');
    await named(admin, solo.id, 'solo-bot');
    expect(await told(bobsAgent, bobsAddress, 'solo-bot', 'Before the revoke')).toBe(SENT);
    expect(await told(mate, boss, 'solo-bot', 'From its owner')).toBe(SENT);
    const narrow = await keyOf(admin, solo.id, { pathPrefix: 'narrow' });
    expect((await admin.del(`agents/${solo.id}/keys/${solo.keyId}`)).status).toBe(204);
    // No key may hear a teammate now: the name answers as one nobody has, before any call and after.
    const tries = [await told(bobsAgent, bobsAddress, 'solo-bot', 'After the revoke')];
    expect(await taken(narrow.key)).toEqual(['From its owner']);
    tries.push(await told(bobsAgent, bobsAddress, 'solo-bot', 'After the revoke'));
    tries.push(await told(bobsAgent, bobsAddress, 'nobody-here', 'After the revoke'));
    expect(tries).toEqual([NO_AGENT, NO_AGENT, NO_AGENT]);
    expect(await taken(narrow.key)).toEqual([]);
    expect(await ready('solo-bot')).toBe(1);
    // From the closed name it writes to its owner's agents, as any session of such a key.
    const wrote = await message({ to: boss, text: 'From the folder key' }, narrow.key);
    expect([wrote.isError, JSON.parse(wrote.texts[0] as string).sent]).toEqual([false, boss]);
    // It waits for a key that may hear it: with that key the name is open again, and the folder key
    // is the address no more.
    const wide = await keyOf(admin, solo.id);
    expect(await refused({ take: true }, narrow.key)).toEqual(notTheAddress('solo-bot'));
    expect(await taken(wide.key)).toEqual(['Before the revoke']);
    expect(await told(bobsAgent, bobsAddress, 'solo-bot', 'Open again')).toBe(SENT);
  });
});

describe('2. a name that was freed', () => {
  it('goes to another owner by a workspace admin alone, and back to its former owner', async () => {
    const bobs = await agent(bob, 'bobs-helper', 'bob@test');
    const other = await agent(bob, 'bobs-other', 'bob@test');
    const carols = await agent(carol, 'carols-helper', 'carol@test');
    const carolId = (await carol.get('/v1/me')).body.principal.id as string;
    const REFUSED = {
      code: 'forbidden',
      message: "This address was another owner's before: a workspace admin gives it to a new owner",
    };
    await named(bob, bobs.id, 'helper-bot');
    expect((await bob.del(`agents/${bobs.id}/address`)).status).toBe(200);
    // Carol takes it neither for her agent nor for herself: the next message to it would be hers.
    for (const path of [`agents/${carols.id}/address`, `members/${carolId}/address`]) {
      const taken = await carol.put(path, { address: 'helper-bot' });
      expect([path, taken.status, taken.body.error]).toEqual([path, 403, REFUSED]);
    }
    // A name nobody had is hers to take.
    await named(carol, carols.id, 'carols-bot');
    // Bob takes his own back, for another agent of his too. The name he gave up by renaming is his as well.
    await named(bob, other.id, 'helper-bot');
    await named(bob, other.id, 'helper-bot-2');
    const again = await carol.put(`agents/${carols.id}/address`, { address: 'helper-bot' });
    expect([again.status, again.body.error]).toEqual([403, REFUSED]);
    await named(bob, bobs.id, 'helper-bot');
    // An agent that is deleted leaves its name to its owner, and to nobody else.
    expect((await bob.del(`agents/${bobs.id}`)).status).toBe(204);
    const afterDelete = await carol.put(`agents/${carols.id}/address`, { address: 'helper-bot' });
    expect([afterDelete.status, afterDelete.body.error]).toEqual([403, REFUSED]);
    // An admin gives it to a new owner, and from then on it was that owner's.
    await named(admin, carols.id, 'helper-bot');
    expect((await carol.del(`agents/${carols.id}/address`)).status).toBe(200);
    const bobAgain = await bob.put(`agents/${other.id}/address`, { address: 'helper-bot' });
    expect([bobAgain.status, bobAgain.body.error]).toEqual([403, REFUSED]);
    await named(carol, carols.id, 'helper-bot');
  });

  it('is never taken by somebody who asks for it at the moment it is freed', async () => {
    const bobs = await agent(bob, 'bobs-racer', 'bob@test');
    const carols = await agent(carol, 'carols-racer', 'carol@test');
    const carolId = (await carol.get('/v1/me')).body.principal.id as string;
    const got: string[] = [];
    const answers = new Set<number>();
    for (let round = 0; round < 24; round += 1) {
      const name = `racer-bot-${round}`;
      await named(bob, bobs.id, name);
      // Freed three ways in turn: taken away by an admin, by its owner, and given up for another name.
      const freeing =
        round % 3 === 0
          ? admin.del(`agents/${bobs.id}/address`)
          : round % 3 === 1
            ? bob.del(`agents/${bobs.id}/address`)
            : bob.put(`agents/${bobs.id}/address`, { address: `racer-next-${round}` });
      // Carol asks for it at the same moment, for her agent and for herself, several times.
      const asking = [0, 1, 2, 3, 4, 5].map((i) =>
        carol.put(i % 2 ? `members/${carolId}/address` : `agents/${carols.id}/address`, {
          address: name,
        }),
      );
      const [freed, ...asked] = await Promise.all([freeing, ...asking]);
      expect(freed.status, JSON.stringify(freed.body)).toBe(200);
      for (const reply of asked) answers.add(reply.status);
      if (asked.some((reply) => reply.status === 200)) got.push(name);
    }
    // Before it was freed the name is taken (409), after it it was another owner's (403). Never hers.
    expect(got).toEqual([]);
    expect([...answers].sort()).toEqual(expect.arrayContaining([403]));
    expect([...answers].filter((status) => ![403, 409].includes(status))).toEqual([]);
    const [held] = await stack.adminSql`
      select count(*)::int as n from agent_addresses where address like 'racer-bot-%'`;
    expect(held?.n).toBe(0);
  }, 120_000);
});

describe('3. a question at a fixed address', () => {
  /** The question that waits at an address: the name its answer takes. */
  const asked = async (address: string): Promise<string> => {
    const [row] = await stack.adminSql`
      select m.ref from agent_messages m join agent_sessions s on s.id = m.to_id
       where s.address = ${address} and m.kind = 'question' and m.state = 'ready'`;
    return row?.ref as string;
  };
  const ask = async (to: string, text: string) => {
    const sent = await mate.post('agent-messages', { from: boss, to, text, needsReply: true });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  };

  it('is handed to no key that may not answer it: it waits for one that can', async () => {
    const both = await agent(admin, 'asked', 'admin@test');
    const narrow = await keyOf(admin, both.id, { pathPrefix: 'narrow' });
    await named(admin, both.id, 'asked-bot');
    const REFUSED = notTheAddress('asked-bot');
    await ask('asked-bot', 'Which port?');
    expect(await told(mate, boss, 'asked-bot', 'No hurry')).toBe(SENT);
    const ref = await asked('asked-bot');
    // The folder key beside a key that opens everything is not the address: it is handed neither the
    // question nor the note, by the tool or by the route, and its answer is refused.
    const waits = await rest(stack, narrow.key).get('agent-messages/waiting?session=asked-bot');
    expect([waits.status, waits.body.error]).toEqual([403, REFUSED]);
    expect(await refused({ take: true }, narrow.key)).toEqual(REFUSED);
    expect(await refused({ reply_to: ref, text: 'Port 9090' }, narrow.key)).toEqual(REFUSED);
    expect(await ready('asked-bot')).toBe(2);
    // The key that can answer takes both, the question first, and its answer goes out.
    expect(await taken(both.key)).toEqual(['Which port?', 'No hurry']);
    const answered = await message({ reply_to: ref, text: 'Port 9090' }, both.key);
    expect([answered.isError, JSON.parse(answered.texts[0] as string).sent]).toEqual([false, boss]);
  });

  it('is handed to a folder key whose answer is accepted: at an address that is closed', async () => {
    const one = await agent(admin, 'closed', 'admin@test', { pathPrefix: 'narrow' });
    await named(admin, one.id, 'closed-bot');
    await ask('closed-bot', 'Which region?');
    const ref = await asked('closed-bot');
    expect(await taken(one.key)).toEqual(['Which region?']);
    const answered = await message({ reply_to: ref, text: 'Frankfurt' }, one.key);
    expect([answered.isError, JSON.parse(answered.texts[0] as string).sent]).toEqual([false, boss]);
  });
});

describe('4. a paused key', () => {
  it('takes no mail, as it sends none: the message waits until the key is resumed', async () => {
    const slow = await agent(admin, 'slow', 'admin@test');
    await named(admin, slow.id, 'slow-bot');
    expect(await told(mate, boss, 'slow-bot', 'Waits for the resume')).toBe(SENT);
    await stack.adminSql`update agent_keys set paused_at = now() where key_id = ${slow.keyId}`;
    const refused = await message({ take: true }, slow.key);
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.texts[0] as string).error.code).toBe('key_paused');
    // Nor behind another call, where a client with no hooks gets what waits.
    const init = await post(
      'initialize',
      {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'slow', version: '0' },
      },
      slow.key,
    );
    const id = init.headers.get('Mcp-Session-Id') as string;
    const listed = await fetch(`${stack.url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${slow.key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': id,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list', arguments: {} },
      }),
    });
    expect(JSON.stringify(await listed.json())).not.toContain('Waits for the resume');
    expect(await ready('slow-bot')).toBe(1);
    // Nor over the routes: the mail that waits, what is marked as arrived, and the open line.
    const [waits] = await stack.adminSql`
      select m.id from agent_messages m join agent_sessions s on s.id = m.to_id
       where s.address = 'slow-bot' and m.state = 'ready'`;
    const paused = rest(stack, slow.key);
    const routes = [
      await paused.get('agent-messages/waiting?session=slow-bot'),
      await paused.post('agent-messages/received', { session: 'slow-bot', ids: [waits?.id] }),
      await paused.get('agent-messages/line?session=slow-bot'),
    ];
    expect(routes.map((reply) => [reply.status, reply.body?.error?.code])).toEqual([
      [403, 'key_paused'],
      [403, 'key_paused'],
      [403, 'key_paused'],
    ]);
    expect(JSON.stringify(routes.map((reply) => reply.body))).not.toContain('Waits for the resume');
    expect(await ready('slow-bot')).toBe(1);
    // A session that is no fixed address's is as it was: a paused key still reads its mail there.
    const own = await session(paused, 'slow-own');
    expect((await paused.get(`agent-messages/waiting?session=${own}`)).status).toBe(200);
    await stack.adminSql`update agent_keys set paused_at = null where key_id = ${slow.keyId}`;
    expect(await taken(slow.key)).toEqual(['Waits for the resume']);
  });
});

describe('5. the session of a fixed address', () => {
  it('is not ended, turned or given a sub-agent by its agent’s own key', async () => {
    const own = await agent(admin, 'own', 'admin@test');
    await named(admin, own.id, 'own-bot');
    const [row] = await stack.adminSql`select id from agent_sessions where address = 'own-bot'`;
    const fixed = { harness: 'other', session: `fixed:${row?.id}` };
    const replies: [number, Json][] = [];
    for (const body of [
      { ...fixed, state: 'ended' },
      { ...fixed, state: 'working', private: true },
      { ...fixed, state: 'working', agent: 'helper' },
      // The same answer for an id that is nobody's: it says nothing of which ids there are.
      { harness: 'other', session: 'fixed:00000000-0000-4000-8000-000000000000', state: 'ended' },
      { harness: 'claude-code', session: `fixed:${row?.id}`, state: 'working' },
    ]) {
      const reply = await rest(stack, own.key).put('agent-sessions', body);
      replies.push([reply.status, reply.body.error]);
    }
    expect(new Set(replies.map((reply) => JSON.stringify(reply)))).toEqual(
      new Set([
        JSON.stringify([
          400,
          { code: 'invalid_request', message: 'A session name does not start with fixed:' },
        ]),
      ]),
    );
    const [after] = await stack.adminSql`
      select state, private, (select count(*)::int from agent_sessions b
                               where b.root_id = s.id and b.id <> s.id) as below
        from agent_sessions s where s.address = 'own-bot'`;
    expect(after).toMatchObject({ private: false, below: 0 });
    expect(after?.state).not.toBe('ended');
    expect(await told(bobsAgent, bobsAddress, 'own-bot', 'Still there')).toBe(SENT);
    expect(await taken(own.key)).toEqual(['Still there']);
  });

  it('goes with the last key of its agent, and what waited is handed to no key made later', async () => {
    const last = await agent(admin, 'last', 'admin@test');
    const second = await keyOf(admin, last.id);
    await named(admin, last.id, 'last-bot');
    expect(await told(mate, boss, 'last-bot', 'Waited at the end')).toBe(SENT);
    // One of two: the address stays.
    expect((await admin.del(`agents/${last.id}/keys/${second.keyId}`)).status).toBe(204);
    expect(await told(mate, boss, 'last-bot', 'One key left')).toBe(SENT);
    expect((await admin.del(`agents/${last.id}/keys/${last.keyId}`)).status).toBe(204);
    expect(await told(mate, boss, 'last-bot', 'Nobody there')).toBe(NO_AGENT);
    const listed = (await admin.get('agents')).body.data as Json[];
    expect(listed.find(({ id }) => id === last.id)?.address).toBeUndefined();
    const later = await keyOf(admin, last.id);
    expect((await message({ take: true }, later.key)).isError).toBe(true);
    // Its owner gives it the name again, and it starts with nothing.
    await named(admin, last.id, 'last-bot');
    expect(await taken(later.key)).toEqual([]);
  });
});
