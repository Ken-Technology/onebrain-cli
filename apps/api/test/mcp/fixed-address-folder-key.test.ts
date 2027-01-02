// DEV-34828, the second and third security check: one rule for what a key for one
// folder reads at its agent's fixed address, asked of every place a message shows in.
//
// While the address is open, which is while a key that opens everything stands beside the folder key,
// such a key is not the address: it reads nothing of it, in any place (folderKeyHas in sessions.ts of
// packages/domain, and fixed-address-open.test.ts for every input that names the address). Once that
// key is revoked the address is closed and the folder key is the address. It may then hold what was
// written while it was open, so the key hears what its owner's agents wrote to the address, what was
// written from it to them, and One Brain's notices that name nobody else, and nothing of a teammate:
// not what a teammate wrote, not what a key that opens everything answered them, no notice that names
// a teammate's agent, and no id, count or time of any of it (heard.ts). So the test asks each place the
// same question, "which of these messages do you have?", once while the address is open and once after
// it closed with the teammate's messages still in it. The answers are written once each, in OPEN and
// in READS, and nowhere else: a place that is added gets a line there.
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

/** Each message by the one word that only it has. */
const WORDS = {
  mateGot: 'quokka', // the teammate's agent wrote it, and the key that opens everything took it
  mateAsked: 'numbat', // a question of the teammate's agent, taken by that key
  mateTold: 'bilby', // that key's answer to the teammate's agent
  mateWaits: 'wombat', // the teammate's agent wrote it, and it still waits
  ownGot: 'dugong', // the owner's agent wrote it, and the key that opens everything took it
  ownTold: 'gecko', // that key wrote it to the owner's agent
  ownWaits: 'tapir', // the owner's agent wrote it, and it still waits
  mateFile: 'marmot', // One Brain's notice of a file the teammate's agent changed too: it names that agent
  ownFile: 'okapi', // and of a file the owner's agent changed too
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
const sent = async (as: Rest, body: Json) => {
  const reply = await as.post('agent-messages', body);
  expect(reply.status, JSON.stringify(reply.body)).toBe(201);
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
/** The messages of the address, as the database has them: id, state and word. */
const stored = async () => {
  const rows = await stack.adminSql`
    select m.id, m.state, m.created_at as at from agent_messages m
      join agent_sessions s on s.id in (m.to_id, m.from_id)
     where s.address = ${ADDRESS} order by m.created_at, m.id`;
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
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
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
afterAll(() => stack?.stop());

describe('a key for one folder at a fixed address', () => {
  it('is one question with one answer in every place, while the address is open and after it closed', async () => {
    const solo = await agent('solo', 'admin@test');
    const named = await admin.put(`agents/${solo.id}/address`, { address: ADDRESS });
    expect(named.status, JSON.stringify(named.body)).toBe(200);
    const teammate = { from: bobsAddress, to: ADDRESS };
    const owner = { from: boss, to: ADDRESS };
    // What the key that opens everything took and answered.
    await sent(bobsAgent, { ...teammate, text: `The ${WORDS.mateGot} plan` });
    await sent(bobsAgent, { ...teammate, text: `Which ${WORDS.mateAsked}?`, needsReply: true });
    await sent(mate, { ...owner, text: `A ${WORDS.ownGot} note` });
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
    await sent(bobsAgent, { ...teammate, text: `A ${WORDS.mateWaits} waits` });
    await sent(mate, { ...owner, text: `A ${WORDS.ownWaits} waits` });
    // And two notices: the address changed a file the teammate's agent changed, and one the owner's did.
    for (const [as, from, name] of [
      [bobsAgent, bobsAddress, 'mateFile'],
      [mate, boss, 'ownFile'],
      [rest(stack, solo.key), ADDRESS, 'mateFile'],
      [rest(stack, solo.key), ADDRESS, 'ownFile'],
    ] as [Rest, string, Name][]) {
      const noted = await as.post('agent-files', {
        session: from,
        repo: 'acme-app',
        path: `src/${WORDS[name]}.ts`,
      });
      expect(noted.status, JSON.stringify(noted.body)).toBe(204);
    }

    const rows = await stored();
    expect(rows).toHaveLength(NAMES.length);
    // In the order they were written.
    const written = only('mateGot', 'mateAsked', 'ownGot');
    const order: Name[] = [
      ...written,
      'mateTold',
      'ownTold',
      'mateWaits',
      'ownWaits',
      'mateFile',
      'ownFile',
    ];
    const ids = Object.fromEntries(order.map((name, i) => [name, rows[i]?.id])) as Record<
      Name,
      string
    >;
    const narrow = await keyOf(solo.id, { pathPrefix: 'narrow' });

    // THE ONE RULE, as two tables: what a key for one folder has of the nine messages in each place.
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
    const heard = only('ownGot', 'ownTold', 'ownWaits', 'ownFile');
    const READS: Answer = {
      log: { status: 200, has: heard },
      'log with the address': { status: 200, has: heard },
      "log with the teammate's address": { status: 200, has: [] },
      // The pages that start at the three newer of the four it hears: the older ones of them.
      'log before each message': { status: '200', has: only('ownGot', 'ownTold', 'ownWaits') },
      'onebrain message log': { status: 0, has: heard },
      waiting: { status: 200, has: only('ownWaits', 'ownFile') },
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
    const waits = only('mateWaits', 'ownWaits', 'mateFile', 'ownFile');
    expect(wide.waiting).toEqual({ status: 200, has: waits });
    expect(wide.line).toEqual({ status: 200, has: waits });

    const open = await ask(narrow.key, ids);
    // The key that opens everything goes: the address closes, with the teammate's messages in it.
    expect((await admin.del(`agents/${solo.id}/keys/${solo.keyId}`)).status).toBe(204);
    const [closed] = await stack.adminSql`
      select limited from agent_sessions where address = ${ADDRESS}`;
    expect(closed?.limited).toBe(true);
    const shut = await ask(narrow.key, ids);
    expect(shut, 'after the address closed').toEqual(READS);
    expect(open, 'while the address is open').toEqual(OPEN);

    // No page starts at a message it does not hear, so none tells where that one stands in time.
    const as = rest(stack, narrow.key);
    for (const name of only('mateGot', 'mateAsked', 'mateTold', 'mateWaits', 'mateFile')) {
      const page = await as.get(`agent-messages?before=${ids[name]}&limit=100`);
      expect([name, page.status, page.body], name).toEqual([name, 200, { data: [] }]);
    }
    // Nor does any id of them come back, in any place.
    const everything = await Promise.all(
      Object.values(places(narrow.key, ids)).map(async (asked) => (await asked()).text),
    );
    for (const name of only('mateGot', 'mateAsked', 'mateTold', 'mateWaits', 'mateFile')) {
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
    expect(wordsIn(await message({ take: true }, narrow.key))).toEqual(only('ownWaits', 'ownFile'));
    expect(wordsIn(await message({ take: true }, narrow.key))).toEqual([]);
    const states = Object.fromEntries((await stored()).map(({ id, state }) => [id, state]));
    expect(
      [ids.mateWaits, ids.mateFile, ids.ownWaits, ids.ownFile].map((id) => states[id]),
    ).toEqual(['ready', 'ready', 'delivered', 'delivered']);
    // What it took is in its log as it was: nothing more came with it.
    expect((await ask(narrow.key, ids)).log).toEqual(READS.log);
  }, 120_000);
});
