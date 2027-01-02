// DEV-34831: a pool is as closed as its strictest member. The walk of
// fixed-address-folder-key.test.ts (DEV-34828), with every message written to a POOL that the address
// is a member of instead of to the address itself.
//
// A message to a pool is stored as a message to one member's own address (agent_pool_pick names it,
// packages/db/sql/438-agent-pools.sql), so each reader goes by the rule it has for that address, and
// no reader knows of a pool. This test holds that: a key for one folder at a member's address has of
// the pool's messages exactly what it has of messages to its own address, in every place a message
// shows in: nothing while the address is open, as it is not the address then, and its own person's
// agents' words after it closed. The tables OPEN and READS are those of that test. While the address
// is open such a key says no `busy_until` for it either.
// Then what only a pool can get wrong: once the member is closed, a teammate's message to the pool
// finds no such agent, as at the member's own address; beside a second, open member it goes to that
// one alone, whatever its line; and one that no member it may write to can take is parked and handed
// to nobody.
//
// In this process only: the member needs a wake webhook to be given a question, and the worker's pass
// (pumpWakes) runs here against a receiver on 127.0.0.1.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDb, type Db } from '@onebrain/db';
import { noMemberText, pumpWakes, type WorkerDeps } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Json,
  type Rest,
  rest,
  runCli,
  type Stack,
  startStack,
} from '../acceptance/helpers.ts';

let stack: Stack;
let admin: Rest;
let mate: Rest; // an agent of admin@test with hooks: the owner's own agent
let boss: string; // its address
let bobsAgent: Rest; // a teammate's agent
let bobsAddress: string;

const ADDRESS = 'hears-bot';
const POOL = 'hears-pool';
let server: Server; // what the members' webhooks call: it takes every call
let hook: string;
let workerDb: Db;
let deps: WorkerDeps;
let workspaceId: string;
/** The worker's pass, as its listener makes it after a send: what is due is called, what is parked moves. */
const pass = () => pumpWakes(deps, workspaceId);

/** Each message by the one word that only it has. */
const WORDS = {
  mateGot: 'quokka', // the teammate's agent wrote it, and the key that opens everything took it
  mateAsked: 'numbat', // a question of the teammate's agent, taken by that key
  mateTold: 'bilby', // that key's answer to the teammate's agent
  mateWaits: 'wombat', // the teammate's agent wrote it, and it still waits
  ownGot: 'dugong', // the owner's agent wrote it, and the key that opens everything took it
  ownTold: 'gecko', // that key wrote it to the owner's agent
  ownWaits: 'tapir', // the owner's agent wrote it, and it still waits
} as const;
type Name = keyof typeof WORDS;
const NAMES = Object.keys(WORDS) as Name[];
const only = (...names: Name[]): Name[] => NAMES.filter((name) => names.includes(name));
/** The messages a text names, by their words. */
const wordsIn = (text: string): Name[] => NAMES.filter((name) => text.includes(WORDS[name]));

const call = (method: string, params: Json, bearer: string, session?: string) =>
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
/** A call of the tool: everything it answered, as one text. */
const message = async (args: Json, bearer: string): Promise<string> => {
  const response = await call('tools/call', { name: 'message', arguments: args }, bearer);
  expect(response.status).toBe(200);
  return JSON.stringify(await response.json());
};
/** A send. Answers the address of the pool's member that got it, undefined for no pool. */
const sent = async (as: Rest, body: Json): Promise<string | undefined> => {
  const reply = await as.post('agent-messages', body);
  expect(reply.status, JSON.stringify(reply.body)).toBe(201);
  return reply.body.data[0].member;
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
const keyOf = async (id: string, body: Json = {}) => {
  const made = await admin.post(`agents/${id}/keys`, body);
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return { key: made.body.key as string, keyId: made.body.keyId as string };
};
const agent = async (name: string, owner: string) => {
  const made = await admin.post('agents', { name, owner });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return { id: made.body.id as string, ...(await keyOf(made.body.id)) };
};
/** Gives an agent of the admin's its address and a webhook, and puts it into the pool. */
const member = async (id: string, address: string) => {
  const named = await admin.put(`agents/${id}/address`, { address });
  expect(named.status, JSON.stringify(named.body)).toBe(200);
  const woken = await admin.put(`agents/${id}/webhook`, { url: hook, key: 'a-key' });
  expect(woken.status, JSON.stringify(woken.body)).toBe(200);
  const added = await admin.put(`agent-pools/${POOL}/members/${id}`, {});
  expect(added.status, JSON.stringify(added.body)).toBe(200);
};
/** The messages of the address, as the database has them: id, state and word. */
const stored = async () => {
  const rows = await stack.adminSql`
    select m.id, m.state, m.created_at as at from agent_messages m
      join agent_sessions s on s.id in (m.to_id, m.from_id)
     where s.address = ${ADDRESS} and m.kind <> 'notice' order by m.created_at, m.id`;
  return rows.map((row) => ({ id: row.id as string, state: row.state as string }));
};

/** What comes down the open line of the address in a second and a half, and how it answered. */
async function line(key: string): Promise<{ status: number; text: string }> {
  const abort = new AbortController();
  const response = await fetch(
    `${stack.url}/v1/workspaces/kenso/agent-messages/line?session=${ADDRESS}`,
    { headers: { Authorization: `Bearer ${key}` }, signal: abort.signal },
  );
  let text = '';
  const reading = (async () => {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        text += decoder.decode(chunk, { stream: true });
      }
    } catch {
      // Closed below.
    }
  })();
  await Promise.race([reading, new Promise((done) => setTimeout(done, 1_500))]);
  abort.abort();
  await reading;
  return { status: response.status, text };
}

/**
 * Every place a message shows in, asked with one key. Each answers its HTTP status, where it has
 * one, and everything it said as one text: the words in it are the messages it has.
 */
const places = (key: string, ids: Record<Name, string>) => {
  const as = rest(stack, key);
  const said = async (asked: Promise<{ status: number; body: Json }>) => {
    const reply = await asked;
    return { status: reply.status, text: JSON.stringify(reply.body) };
  };
  const all = async (asked: Promise<{ status: number; text: string }>[]) => {
    const replies = await Promise.all(asked);
    return {
      status: [...new Set(replies.map((reply) => reply.status))].join(','),
      text: replies.map((reply) => reply.text).join('\n'),
    };
  };
  const cli = async (args: string[]) => {
    const ran = await runCli(stack, args, { apiKey: key });
    return { status: ran.code, text: `${ran.stdout}\n${ran.stderr}` };
  };
  return {
    /** GET agent-messages, which `onebrain message log` prints. */
    log: () => said(as.get('agent-messages?limit=100')),
    'log with the address': () => said(as.get(`agent-messages?with=${ADDRESS}&limit=100`)),
    "log with the teammate's address": () =>
      said(as.get(`agent-messages?with=${bobsAddress}&limit=100`)),
    /** The page that starts at each message: one the key does not hear starts none. */
    'log before each message': () =>
      all(NAMES.map((name) => said(as.get(`agent-messages?before=${ids[name]}&limit=100`)))),
    'onebrain message log': () => cli(['message', 'log', '--limit', '100']),
    /** GET agent-messages/waiting: the mail that waits. */
    waiting: () => said(as.get(`agent-messages/waiting?session=${ADDRESS}`)),
    /** GET agent-messages/line: the open line. */
    line: () => line(key),
    /** The board: its lists, its paragraph, and the search over what was said. */
    board: () =>
      all(
        ['agent-board', 'agent-board/talks', 'agent-board/jobs', 'agent-board/brief'].map((path) =>
          said(as.get(path)),
        ),
      ),
    search: () => all(NAMES.map((name) => said(as.post('agent-board/search', { q: WORDS[name] })))),
    'onebrain message log --search': () =>
      all(NAMES.map((name) => cli(['message', 'log', '--search', WORDS[name]]))),
    /** GET export, whose zip holds agent-messages.jsonl. */
    export: () => said(as.get('export')),
  };
};
type Place = keyof ReturnType<typeof places>;
type Answer = Record<Place, { status: number | string; has: Name[] }>;
const ask = async (key: string, ids: Record<Name, string>): Promise<Answer> => {
  const answer = {} as Answer;
  for (const [place, asked] of Object.entries(places(key, ids))) {
    const { status, text } = await asked();
    answer[place as Place] = { status, has: wordsIn(text) };
  }
  return answer;
};

beforeAll(async () => {
  stack = await startStack();
  if (!stack.ctx) throw new Error('this file needs the stack in this process');
  server = createServer((request, response) => {
    request.resume();
    request.on('end', () => response.writeHead(200).end());
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  hook = `http://127.0.0.1:${(server.address() as AddressInfo).port}/fire`;
  stack.ctx.env.AGENT_WEBHOOKS_ALLOW_PRIVATE = true;
  workerDb = createDb(stack.workerUrl, { max: 2 });
  deps = { db: workerDb, keys: stack.ctx.keys, env: stack.ctx.env };
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  workspaceId = (await stack.adminSql`select id from workspaces where slug = 'kenso'`)[0]?.id;
  admin = rest(stack, await stack.token('admin@test'));
  expect((await admin.post('members', { email: 'bob@test', role: 'editor' })).status).toBe(201);
  const bob = rest(stack, await stack.token('bob@test'));
  mate = rest(stack, (await agent('claude-code', 'admin@test')).key);
  const bobs = await bob.post('agents', { name: 'bob-laptop', owner: 'bob@test' });
  const bobsKey = await bob.post(`agents/${bobs.body.id}/keys`, {});
  bobsAgent = rest(stack, bobsKey.body.key as string);
  expect((await admin.patch('/v1/workspaces/kenso', { agentMessages: true })).status).toBe(200);
  boss = await session(mate, 'boss');
  bobsAddress = await session(bobsAgent, 'bobs');
}, 300_000);
afterAll(async () => {
  await workerDb?.$client.end();
  server?.closeAllConnections();
  server?.close();
  await stack?.stop();
});

describe('a key for one folder at the address of a pool’s member', () => {
  it('has of the pool’s messages what it has of its own address’s, in every place, and a closed member gets nothing a teammate wrote', async () => {
    const solo = await agent('solo', 'admin@test');
    await member(solo.id, ADDRESS);
    // Every message goes to the pool, and lands with its one member.
    const teammate = { from: bobsAddress, to: POOL };
    const owner = { from: boss, to: POOL };
    // What the key that opens everything took and answered.
    expect(await sent(bobsAgent, { ...teammate, text: `The ${WORDS.mateGot} plan` })).toBe(ADDRESS);
    await sent(bobsAgent, { ...teammate, text: `Which ${WORDS.mateAsked}?`, needsReply: true });
    await sent(mate, { ...owner, text: `A ${WORDS.ownGot} note` });
    // The question's turn begins with the worker's pass: its member takes one task at a time.
    await pass();
    const took = await message({ take: true }, solo.key);
    expect(wordsIn(took)).toEqual(only('mateGot', 'mateAsked', 'ownGot'));
    const [question] = await stack.adminSql`
      select m.ref from agent_messages m join agent_sessions s on s.id = m.to_id
       where s.address = ${ADDRESS} and m.kind = 'question'`;
    const answered = await message(
      { reply_to: question?.ref, text: `The ${WORDS.mateTold} one` },
      solo.key,
    );
    expect(answered).toContain(`\\"sent\\":\\"${bobsAddress}\\"`);
    const wrote = await message({ to: boss, text: `A ${WORDS.ownTold} for you` }, solo.key);
    expect(wrote).toContain(`\\"sent\\":\\"${boss}\\"`);
    // And what still waits.
    expect(await sent(bobsAgent, { ...teammate, text: `A ${WORDS.mateWaits} waits` })).toBe(
      ADDRESS,
    );
    expect(await sent(mate, { ...owner, text: `A ${WORDS.ownWaits} waits` })).toBe(ADDRESS);

    const rows = await stored();
    expect(rows).toHaveLength(NAMES.length);
    // In the order they were written: mateGot, mateAsked, ownGot, mateTold, ownTold, mateWaits, ownWaits.
    const written = only('mateGot', 'mateAsked', 'ownGot');
    const order: Name[] = [...written, 'mateTold', 'ownTold', 'mateWaits', 'ownWaits'];
    const ids = Object.fromEntries(order.map((name, i) => [name, rows[i]?.id])) as Record<
      Name,
      string
    >;
    const narrow = await keyOf(solo.id, { pathPrefix: 'narrow' });

    // THE ONE RULE, as two tables: what a key for one folder has of the seven messages in each place.
    // While the address is open it is not the address, and has none of them anywhere.
    const REFUSED = { status: 403, has: [] };
    const OPEN: Answer = {
      log: { status: 200, has: [] },
      'log with the address': { status: 200, has: [] },
      "log with the teammate's address": { status: 200, has: [] },
      'log before each message': { status: '200', has: [] },
      'onebrain message log': { status: 0, has: [] },
      waiting: REFUSED,
      line: REFUSED,
      board: { ...REFUSED, status: '403' },
      search: { ...REFUSED, status: '403' },
      'onebrain message log --search': { status: '1', has: [] },
      export: REFUSED,
    };
    // Once it closed, the key is the address, and hears its owner's agents alone.
    const heard = only('ownGot', 'ownTold', 'ownWaits');
    const READS: Answer = {
      log: { status: 200, has: heard },
      'log with the address': { status: 200, has: heard },
      "log with the teammate's address": { status: 200, has: [] },
      // The pages that start at the two newer of the three it hears: the older ones of them.
      'log before each message': { status: '200', has: only('ownGot', 'ownTold') },
      'onebrain message log': { status: 0, has: heard },
      waiting: { status: 200, has: only('ownWaits') },
      // A folder key gets no line at a fixed address: it asks for its mail.
      line: { status: 200, has: [] },
      // The board, its search and the export are not for such a key at all.
      board: { ...REFUSED, status: '403' },
      search: { ...REFUSED, status: '403' },
      'onebrain message log --search': { status: '1', has: [] },
      export: REFUSED,
    };
    // The same places do answer: the key that opens everything has all of it.
    const wide = await ask(solo.key, ids);
    expect(wide.log).toEqual({ status: 200, has: NAMES });
    expect(wide['log with the address']).toEqual({ status: 200, has: NAMES });
    expect(wide['onebrain message log']).toEqual({ status: 0, has: NAMES });
    expect(wide.waiting).toEqual({ status: 200, has: only('mateWaits', 'ownWaits') });
    expect(wide.line).toEqual({ status: 200, has: only('mateWaits', 'ownWaits') });

    const open = await ask(narrow.key, ids);
    // Nor does it keep the member out of its pool: it is not the address, so it says nothing for it.
    const far = new Date(Date.now() + 3_600_000).toISOString();
    expect(await message({ take: true, busy_until: far }, narrow.key)).toContain('forbidden');
    const [said] = await stack.adminSql`
      select m.busy_until as until from agent_pool_members m
        join agent_addresses a on a.id = m.member_id where a.address = ${ADDRESS}`;
    expect(said?.until).toBeNull();
    // Nor beside an answer from a session of its own folder, and that is said before the answer is
    // sent: the same answer goes out after it.
    const inFolder = await session(rest(stack, narrow.key), 'in-its-folder');
    const asks = { from: boss, to: inFolder, text: 'Which one?', needsReply: true };
    const asked = await mate.post('agent-messages', asks);
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    const reply = { from: inFolder, reply_to: asked.body.data[0].ref, text: 'This one' };
    expect(await message({ ...reply, busy_until: far }, narrow.key)).toContain('forbidden');
    expect(await message(reply, narrow.key)).toContain(`\\"sent\\":\\"${boss}\\"`);
    // The key that opens everything goes: the address closes, with the teammate's messages in it.
    expect((await admin.del(`agents/${solo.id}/keys/${solo.keyId}`)).status).toBe(204);
    const [closed] = await stack.adminSql`
      select limited from agent_sessions where address = ${ADDRESS}`;
    expect(closed?.limited).toBe(true);
    const closedAt = new Date();
    const shut = await ask(narrow.key, ids);
    expect(shut, 'after the address closed').toEqual(READS);
    expect(open, 'while the address is open').toEqual(OPEN);

    // No page starts at a message it does not hear, so none tells where that one stands in time.
    const as = rest(stack, narrow.key);
    for (const name of only('mateGot', 'mateAsked', 'mateTold', 'mateWaits')) {
      const page = await as.get(`agent-messages?before=${ids[name]}&limit=100`);
      expect([name, page.status, page.body], name).toEqual([name, 200, { data: [] }]);
    }
    // Nor does any id of them come back, in any place.
    const everything = await Promise.all(
      Object.values(places(narrow.key, ids)).map(async (asked) => (await asked()).text),
    );
    for (const name of only('mateGot', 'mateAsked', 'mateTold', 'mateWaits')) {
      expect(everything.join('\n').includes(ids[name]), `the id of ${name}`).toBe(false);
    }

    // Nor does an answer tell that a teammate asked: the name of that question is as one nobody asked.
    const answers = await Promise.all(
      [question?.ref as string, 'zzzz'].map(async (ref) =>
        (await message({ reply_to: ref, text: 'An answer' }, narrow.key)).replaceAll(ref, 'REF'),
      ),
    );
    expect(answers[0]).toContain('not_found');
    expect(answers[0]).toBe(answers[1]);

    // What hands mail out for good hands it the same: the tool, and what it marks as arrived.
    const marked = await as.post('agent-messages/received', {
      session: ADDRESS,
      ids: [ids.mateWaits],
    });
    expect(marked.status).toBe(204);
    expect(wordsIn(await message({ take: true }, narrow.key))).toEqual(only('ownWaits'));
    expect(wordsIn(await message({ take: true }, narrow.key))).toEqual([]);
    const states = Object.fromEntries((await stored()).map(({ id, state }) => [id, state]));
    expect([states[ids.mateWaits], states[ids.ownWaits]]).toEqual(['ready', 'delivered']);
    // What it took is in its log as it was: nothing more came with it.
    expect((await ask(narrow.key, ids)).log).toEqual(READS.log);

    // WHAT ONLY A POOL CAN GET WRONG. The member is closed now: its keys are all for one folder.
    // 1. A teammate's message to the pool finds no such agent, in the words its own address has.
    const refused = await Promise.all(
      [POOL, ADDRESS].map((to) =>
        bobsAgent.post('agent-messages', {
          from: bobsAddress,
          to,
          text: 'A axolotl',
          needsReply: true,
        }),
      ),
    );
    expect(refused.map(({ status }) => status)).toEqual([404, 404]);
    expect(refused[0]?.body.error.message).toBe(refused[1]?.body.error.message);
    const found = await bobsAgent.get(`agent-sessions?find=${POOL}&from=${bobsAddress}`);
    expect(found.body).toEqual({ data: [] });
    // Its own person's agent still reaches it there.
    expect(await sent(mate, { ...owner, text: 'A narwhal for the pool' })).toBe(ADDRESS);
    expect(await message({ take: true }, narrow.key)).toContain('narwhal');

    // 2. Beside a second member that is open, a teammate's messages go to that one alone, whatever
    // its line is, and the closed member gets none of them.
    const wide2 = await agent('open-one', 'admin@test');
    await member(wide2.id, 'open-bot');
    for (let i = 0; i < 4; i += 1) {
      const body = { ...teammate, text: `Axolotl number ${i}`, needsReply: i % 2 === 0 };
      expect(await sent(bobsAgent, body)).toBe('open-bot');
    }
    // The owner's agent is spread over both: the closed member is the one with nothing to do.
    expect(await sent(mate, { ...owner, text: 'Whose turn?', needsReply: true })).toBe(ADDRESS);
    await pass();

    // 3. With the open member paused no member can take a teammate's question: it is parked where
    // it could be written, the teammate's agent is told, and nobody is handed it.
    const paused = await admin.put(`agent-pools/${POOL}/members/${wide2.id}`, { paused: true });
    expect(paused.status).toBe(200);
    const parked = await bobsAgent.post('agent-messages', {
      ...teammate,
      text: 'An axolotl that waits',
      needsReply: true,
    });
    expect(parked.body.data[0]).toMatchObject({ to: POOL, member: 'open-bot' });
    await pass();
    const told = await bobsAgent.get(`agent-messages/waiting?session=${bobsAddress}`);
    expect(JSON.stringify(told.body)).toContain(noMemberText(POOL, parked.body.data[0].ref));
    for (const key of [narrow.key, wide2.key]) {
      expect(await message({ take: true }, key)).not.toMatch(/that waits/);
    }
    // Nothing a teammate wrote since the member closed is at its address, in any state.
    const [stray] = await stack.adminSql`
      select count(*)::int as n from agent_messages m
        join agent_sessions t on t.id = m.to_id
        join agent_sessions f on f.id = m.from_id
       where t.address = ${ADDRESS} and f.address = ${bobsAddress} and m.created_at > ${closedAt.toISOString()}::timestamptz`;
    expect(stray?.n).toBe(0);
    // And the folder key has, in every place, what it had: none of the teammate's words.
    const everywhere = await Promise.all(
      Object.values(places(narrow.key, ids)).map(async (asked) => (await asked()).text),
    );
    expect(everywhere.join('\n').toLowerCase()).not.toContain('axolotl');
  }, 180_000);
});
