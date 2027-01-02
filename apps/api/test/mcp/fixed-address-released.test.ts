// DEV-34828, the fourth security check: what a key for one folder reads after
// its agent's fixed address has closed, where the rule for each message decides (heard.ts).
//
// 1. A session that stops being a fixed address ends for good: what waited there is handed to nobody,
//    by any key, and it is in no log a folder key reads (`released` in sessions.ts of packages/domain).
//    The check found that giving a name up cleared `fixed`, and with it the rule for each message, and
//    left the session readable as an ordinary one. The first test finds every way a session stops
//    being a fixed address in the SQL itself, and fails for one that has no case here; each case then
//    asks every reader with every key that is left.
// 2. A file notice is handed to a folder key only when everybody it names is one of its owner's
//    agents, also after the nightly purge took the pairs that said who was told.
// 3. A folder key's report of a file meets its owner's agents alone, also when the address opens
//    while the report is on its way.
// 4. A teammate's message that crosses the close is answered as one to an address that is not there.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Json,
  type Rest,
  repoRoot,
  rest,
  type Stack,
  startStack,
} from '../acceptance/helpers.ts';

let stack: Stack;
let admin: Rest;
let mate: Rest; // an agent of admin@test with hooks: the owner's own agent
let boss: string; // its address
let bobsAgent: Rest; // a teammate's agent
let bobsKey: string;
let bobsAddress: string;
let carolId: string; // a third person, to answer for a workspace agent

/** Each thing that waits at an address, by the one word only it has. */
const WORDS = {
  mateNote: 'wombat', // the teammate's agent wrote it
  mateAsked: 'zebra', // and asked it
  ownNote: 'ibis', // the owner's agent wrote it
  mateFile: 'gnu', // One Brain's notice of a file the teammate's agent changed too
  mateTask: 'marmot', // the teammate's task line, which that notice quotes
  ownFile: 'okapi', // and of a file the owner's agent changed too
} as const;
const ALL = Object.values(WORDS);
const wordsIn = (text: string): string[] => ALL.filter((word) => text.includes(word));

const session = async (as: Rest, name: string, more: Json = {}): Promise<string> => {
  const reply = await as.put('agent-sessions', {
    harness: 'claude-code',
    session: name,
    state: 'working',
    ...more,
  });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body.address;
};
const sent = async (as: Rest, body: Json): Promise<Json> => {
  const reply = await as.post('agent-messages', body);
  expect(reply.status, JSON.stringify(reply.body)).toBe(201);
  return reply.body.data[0];
};
const report = async (as: Rest, from: string, path: string, more: Json = {}) => {
  const reply = await as.post('agent-files', { session: from, repo: 'acme-app', path, ...more });
  expect(reply.status, JSON.stringify(reply.body)).toBe(204);
};
type Key = { key: string; keyId: string };
const keyOf = async (id: string, body: Json = {}, as: Rest = admin): Promise<Key> => {
  const made = await as.post(`agents/${id}/keys`, body);
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return { key: made.body.key as string, keyId: made.body.keyId as string };
};
const revoke = async (id: string, { keyId }: Key) =>
  expect((await admin.del(`agents/${id}/keys/${keyId}`)).status).toBe(204);
const folder = { pathPrefix: 'narrow' };

type Agent = {
  id: string;
  /** The name it has, or had. */
  name: string;
  wide: Key;
  narrow: Key;
  /** The session behind the name when it was given. */
  sessionId: string;
};
/**
 * An agent with a key that opens everything, a key for one folder and a fixed address, at which a
 * teammate's note and question wait, a note of its owner's agent, and two file notices.
 */
const withMail = async (name: string, owner = 'admin@test', by: Rest = admin): Promise<Agent> => {
  const made = await by.post('agents', { name, owner });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const id = made.body.id as string;
  const wide = await keyOf(id, {}, by);
  const narrow = await keyOf(id, folder, by);
  const address = `${name}-bot`;
  const named = await by.put(`agents/${id}/address`, { address });
  expect(named.status, JSON.stringify(named.body)).toBe(200);
  const [row] = await stack.adminSql`
    select id from agent_sessions where address = ${address} and fixed`;
  await sent(bobsAgent, { from: bobsAddress, to: address, text: `The ${WORDS.mateNote} plan` });
  await sent(bobsAgent, {
    from: bobsAddress,
    to: address,
    text: `Which ${WORDS.mateAsked}?`,
    needsReply: true,
  });
  await sent(mate, { from: boss, to: address, text: `An ${WORDS.ownNote} note` });
  await report(bobsAgent, bobsAddress, `src/${name}/${WORDS.mateFile}.ts`);
  await report(mate, boss, `src/${name}/${WORDS.ownFile}.ts`);
  const as = rest(stack, wide.key);
  await report(as, address, `src/${name}/${WORDS.mateFile}.ts`);
  await report(as, address, `src/${name}/${WORDS.ownFile}.ts`);
  return { id, name: address, wide, narrow, sessionId: row?.id as string };
};
/** What the database has of the messages of a session: enough to see that one was handed out. */
const mailOf = async (sessionId: string): Promise<string> => {
  const rows = await stack.adminSql`
    select m.id, m.kind, m.state, m.delivered_at, m.answered_at from agent_messages m
     where m.to_id = ${sessionId} order by m.id`;
  return JSON.stringify(rows);
};
const rowOf = async (sessionId: string) => {
  const [row] = await stack.adminSql`
    select address, fixed, state, limited from agent_sessions where id = ${sessionId}`;
  return row as unknown as { address: string; fixed: boolean; state: string; limited: boolean };
};

/** A request with a key, whatever it answers: the status, and all of the answer as text. */
const call = async (
  key: string,
  method: string,
  path: string,
  body?: Json,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string }> => {
  const abort = new AbortController();
  const url = path.startsWith('/') ? path : `/v1/workspaces/kenso/${path}`;
  const response = await fetch(`${stack.url}${url}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: 'application/json, text/event-stream',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: abort.signal,
  });
  // A line that opened stays open: a second and a half of it is enough to read what it hands out.
  const timer = setTimeout(() => abort.abort(), 1_500);
  let text = '';
  try {
    text = await response.text();
  } catch {
    // Cut off above.
  }
  clearTimeout(timer);
  return { status: response.status, text };
};
const toolCall = (key: string, name: string, args: Json, mcpSession?: string) =>
  call(
    key,
    'POST',
    '/mcp',
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    mcpSession ? { 'Mcp-Session-Id': mcpSession } : {},
  );
const connect = async (key: string): Promise<string | undefined> => {
  const hello = await fetch(`${stack.url}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'claude-ai', version: '0' },
      },
    }),
  });
  return hello.headers.get('Mcp-Session-Id') ?? undefined;
};

/**
 * Every reader, asked with one key about a session that was a fixed address: by the name it had, by
 * the random address it has now, and by the name the database gave the session itself. Answers what
 * each said, by what it is.
 */
const readers = async (key: string, agent: Agent) => {
  const now = (await rowOf(agent.sessionId)).address;
  const ids = (
    await stack.adminSql`select id from agent_messages where to_id = ${agent.sessionId}`
  ).map((row) => row.id as string);
  const own = await connect(key);
  const was = `fixed:${agent.sessionId}`;
  const said: Record<string, { status: number; text: string }> = {};
  const ask = async (name: string, asked: Promise<{ status: number; text: string }>) => {
    said[name] = await asked;
  };
  for (const at of [now, agent.name]) {
    await ask(`waiting at ${at}`, call(key, 'GET', `agent-messages/waiting?session=${at}`));
    await ask(
      `received at ${at}`,
      call(key, 'POST', 'agent-messages/received', { session: at, ids }),
    );
    await ask(`line at ${at}`, call(key, 'GET', `agent-messages/line?session=${at}`));
    await ask(
      `an answer from ${at}`,
      call(key, 'POST', 'agent-messages', { from: at, to: boss, text: 'From it' }),
    );
    await ask(
      `a file as ${at}`,
      call(key, 'POST', 'agent-files', { session: at, repo: 'acme-app', path: 'src/any.ts' }),
    );
  }
  await ask('take', toolCall(key, 'message', { take: true }));
  await ask('take, with its own session', toolCall(key, 'message', { take: true }, own));
  await ask('take, as the session it was', toolCall(key, 'message', { take: true }, was));
  await ask('behind list', toolCall(key, 'list', {}, own));
  await ask('behind list, as the session it was', toolCall(key, 'list', {}, was));
  await ask('behind find', toolCall(key, 'message', { find: 'bot' }, was));
  const logs: Record<string, { status: number; text: string }> = {};
  for (const [name, query] of [
    ['log', 'limit=100'],
    ['log with what it is now', `with=${now}&limit=100`],
    ['log with the name', `with=${agent.name}&limit=100`],
    ['log with the teammate', `with=${bobsAddress}&limit=100`],
    ...ids.map((id, i) => [`log before message ${i}`, `before=${id}&limit=100`]),
  ] as [string, string][]) {
    logs[name] = await call(key, 'GET', `agent-messages?${query}`);
  }
  return { now, said, logs };
};

/**
 * THE QUESTION of the first test, asked after each way out: no reader hands a key anything of the
 * session, no log a folder key reads has a word of it, and nothing was marked as arrived.
 */
const handsNothing = async (
  way: string,
  agent: Agent,
  keys: { key: Key; folder: boolean }[],
  before: string,
) => {
  const row = await rowOf(agent.sessionId);
  expect([way, row.fixed, row.state, row.address === agent.name]).toEqual([
    way,
    false,
    'ended',
    false,
  ]);
  for (const { key, folder: narrow } of keys) {
    const { now, said, logs } = await readers(key.key, agent);
    const heard = Object.entries({ ...said, ...(narrow ? logs : {}) })
      .filter(([, { text }]) => wordsIn(text).length > 0)
      .map(([name, { status, text }]) => `${name}: ${status} ${wordsIn(text).join(' ')}`);
    expect([way, narrow ? 'the folder key' : 'a key that opens everything', heard]).toEqual([
      way,
      narrow ? 'the folder key' : 'a key that opens everything',
      [],
    ]);
    // Nothing that names the session by the address it has now answers as if it were there.
    const there = Object.entries(said)
      .filter(([name, { status }]) => name.endsWith(` ${now}`) && status < 400)
      .map(([name, { status }]) => `${name}: ${status}`);
    expect([way, there]).toEqual([way, []]);
  }
  expect(await mailOf(agent.sessionId), way).toBe(before);
};

/** What a folder key hears at an address that is closed, as words: the control before each way out. */
const hears = async (key: Key, address: string): Promise<string[]> => {
  const waits = await call(key.key, 'GET', `agent-messages/waiting?session=${address}`);
  const log = await call(key.key, 'GET', 'agent-messages?limit=100');
  expect([waits.status, log.status]).toEqual([200, 200]);
  expect(wordsIn(log.text)).toEqual(wordsIn(waits.text));
  return wordsIn(waits.text);
};
const OWN = [WORDS.ownNote, WORDS.ownFile];

/**
 * EVERY WAY a session stops being a fixed address, by the function of sql/434-agent-addresses.sql
 * that starts it. Each case leaves the address in the state it names, takes the way out, and answers
 * the keys that are left to ask with.
 */
type Case = (name: string) => Promise<{ agent: Agent; keys: { key: Key; folder: boolean }[] }>;
const WAYS: Record<string, Record<string, Case>> = {
  // PUT and DELETE agents/{id}/address.
  set_agent_address: {
    'the address is taken away after it closed (the check’s five steps)': async (name) => {
      const agent = await withMail(name);
      await revoke(agent.id, agent.wide);
      expect(await hears(agent.narrow, agent.name)).toEqual(OWN);
      expect((await admin.del(`agents/${agent.id}/address`)).status).toBe(200);
      return { agent, keys: [{ key: agent.narrow, folder: true }] };
    },
    'the address is renamed and then taken away': async (name) => {
      const agent = await withMail(name);
      await revoke(agent.id, agent.wide);
      const renamed = await admin.put(`agents/${agent.id}/address`, { address: `${name}-two` });
      expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
      expect(await hears(agent.narrow, `${name}-two`)).toEqual(OWN);
      expect((await admin.del(`agents/${agent.id}/address`)).status).toBe(200);
      return { agent, keys: [{ key: agent.narrow, folder: true }] };
    },
    'the address is taken away while it is open, and the key that opens everything goes later':
      async (name) => {
        const agent = await withMail(name);
        expect((await admin.del(`agents/${agent.id}/address`)).status).toBe(200);
        const first = [
          { key: agent.narrow, folder: true },
          { key: agent.wide, folder: false },
        ];
        await handsNothing(
          `${name}, before the revoke`,
          agent,
          first,
          await mailOf(agent.sessionId),
        );
        await revoke(agent.id, agent.wide);
        return { agent, keys: [{ key: agent.narrow, folder: true }] };
      },
    'the address is taken away and given again': async (name) => {
      const agent = await withMail(name);
      await revoke(agent.id, agent.wide);
      expect((await admin.del(`agents/${agent.id}/address`)).status).toBe(200);
      const again = await admin.put(`agents/${agent.id}/address`, { address: agent.name });
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      // The name has a new session, with nothing in it.
      expect(await hears(agent.narrow, agent.name)).toEqual([]);
      return { agent, keys: [{ key: agent.narrow, folder: true }] };
    },
  },
  // DELETE agents/{id}/keys/{keyId}: the address goes with the last key.
  agent_address_keys: {
    'the last key is revoked and a new one is made (keys replaced in the wrong order)': async (
      name,
    ) => {
      const agent = await withMail(name);
      await revoke(agent.id, agent.wide);
      expect(await hears(agent.narrow, agent.name)).toEqual(OWN);
      await revoke(agent.id, agent.narrow);
      const narrow = await keyOf(agent.id, folder);
      const wide = await keyOf(agent.id);
      return {
        agent,
        keys: [
          { key: narrow, folder: true },
          { key: wide, folder: false },
          { key: agent.narrow, folder: true },
        ],
      };
    },
  },
  // A workspace agent that an admin gives another person, and an agent that is deleted.
  agent_address_follows: {
    'a workspace agent is given another person, and then the first one again': async (name) => {
      const [me] = await stack.adminSql`select id from principals where email = 'admin@test'`;
      const made = await admin.post('agents', { name: `${name}-team` });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const person = (id: string) =>
        stack.adminSql`update principals set person_principal_id = ${id} where id = ${made.body.id}`;
      await person(me?.id as string);
      const wide = await keyOf(made.body.id);
      const narrow = await keyOf(made.body.id, folder);
      const address = `${name}-bot`;
      const named = await admin.put(`agents/${made.body.id}/address`, { address });
      expect(named.status, JSON.stringify(named.body)).toBe(200);
      const [row] = await stack.adminSql`
        select id from agent_sessions where address = ${address} and fixed`;
      const agent = { id: made.body.id, name: address, wide, narrow, sessionId: row?.id as string };
      await sent(bobsAgent, { from: bobsAddress, to: address, text: `The ${WORDS.mateNote} plan` });
      await sent(bobsAgent, {
        from: bobsAddress,
        to: address,
        text: `Which ${WORDS.mateAsked}?`,
        needsReply: true,
      });
      await revoke(agent.id, wide);
      expect(await hears(narrow, address)).toEqual([]);
      const before = await mailOf(agent.sessionId);
      await person(carolId);
      await handsNothing(
        `${name}, as the other person`,
        agent,
        [{ key: narrow, folder: true }],
        before,
      );
      await person(me?.id as string);
      return { agent, keys: [{ key: narrow, folder: true }] };
    },
    'the agent is deleted': async (name) => {
      const agent = await withMail(name);
      await revoke(agent.id, agent.wide);
      expect(await hears(agent.narrow, agent.name)).toEqual(OWN);
      expect((await admin.del(`agents/${agent.id}`)).status).toBe(204);
      return { agent, keys: [{ key: agent.narrow, folder: true }] };
    },
  },
  // DELETE members/{principalId}: who leaves takes the keys of their agents along.
  agent_address_member_left: {
    'the owner of the agent leaves the workspace': async (name) => {
      const email = `${name}@test`;
      const joined = await admin.post('members', { email, role: 'editor' });
      expect(joined.status, JSON.stringify(joined.body)).toBe(201);
      const agent = await withMail(name, email, rest(stack, await stack.token(email)));
      await revoke(agent.id, agent.wide);
      // Nothing of its owner's agents waits there: the two that wrote are another person's.
      expect(await hears(agent.narrow, agent.name)).toEqual([]);
      const [owner] = await stack.adminSql`select id from principals where email = ${email}`;
      const left = await admin.del(`members/${owner?.id}`);
      expect(left.status, JSON.stringify(left.body)).toBe(204);
      return { agent, keys: [{ key: agent.narrow, folder: true }] };
    },
  },
};

/** The functions of the sql/ files, by name: each one's body. */
function sqlFunctions(): Map<string, string> {
  const folder = join(repoRoot, 'packages/db/sql');
  const all = readdirSync(folder)
    .filter((file) => file.endsWith('.sql'))
    .map((file) => readFileSync(join(folder, file), 'utf8').replace(/--.*$/gm, ''))
    .join('\n');
  const found = new Map<string, string>();
  const functions = /create or replace function (\w+)\s*\([^$]*?\$\$([\s\S]*?)\$\$/g;
  for (const [, name, body] of all.matchAll(functions)) found.set(name as string, body as string);
  return found;
}

/**
 * The functions that start a session's way out of being a fixed address: whatever clears `fixed`,
 * and from there every function that calls one that does, up to those no other function calls. Those
 * are the ones a route or a trigger runs.
 */
function waysOut(): { clears: string[]; starts: string[] } {
  const functions = sqlFunctions();
  const clears = [...functions]
    .filter(([, body]) => /\bfixed\s*=\s*false\b/.test(body))
    .map(([name]) => name);
  const callersOf = (name: string) =>
    [...functions]
      .filter(([other, body]) => other !== name && new RegExp(`\\b${name}\\s*\\(`).test(body))
      .map(([other]) => other);
  const reached = new Set(clears);
  for (const name of reached) for (const caller of callersOf(name)) reached.add(caller);
  const starts = [...reached].filter((name) => callersOf(name).length === 0);
  return { clears, starts: starts.sort() };
}

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = rest(stack, await stack.token('admin@test'));
  for (const email of ['bob@test', 'carol@test']) {
    expect((await admin.post('members', { email, role: 'editor' })).status).toBe(201);
  }
  const bob = rest(stack, await stack.token('bob@test'));
  carolId = (await rest(stack, await stack.token('carol@test')).get('/v1/me')).body.principal.id;
  const mates = await admin.post('agents', { name: 'claude-code', owner: 'admin@test' });
  mate = rest(stack, (await keyOf(mates.body.id)).key);
  const bobs = await bob.post('agents', { name: 'bob-laptop', owner: 'bob@test' });
  bobsKey = (await keyOf(bobs.body.id, {}, bob)).key;
  bobsAgent = rest(stack, bobsKey);
  expect((await admin.patch('/v1/workspaces/kenso', { agentMessages: true })).status).toBe(200);
  boss = await session(mate, 'boss');
  bobsAddress = await session(bobsAgent, 'bobs', {
    repo: 'acme-app',
    branch: 'bob/ibex-branch',
    task: `Secret ${WORDS.mateTask} task for the client`,
  });
}, 300_000);
afterAll(() => stack?.stop());

describe('a session that stops being a fixed address', () => {
  it('has a case here for every way the SQL has out of it', () => {
    const { clears, starts } = waysOut();
    // One function clears the mark, and takes the name off the session with it.
    expect(clears).toEqual(['agent_address_release']);
    expect(Object.keys(WAYS).sort()).toEqual(starts);
    expect(starts.length).toBeGreaterThanOrEqual(4);
  });

  let made = 0;
  for (const [start, cases] of Object.entries(WAYS)) {
    for (const [way, take] of Object.entries(cases)) {
      it(`hands nothing to any key, and is in no log of a folder key: ${way} (${start})`, async () => {
        made += 1;
        // Read before the way out: a case that marked something on its way would be seen.
        const name = `out${made}`;
        const { agent, keys } = await take(name);
        const [first] = await stack.adminSql`
          select count(*)::int as n from agent_messages
           where to_id = ${agent.sessionId} and state <> 'ready'`;
        expect(first?.n).toBe(0);
        await handsNothing(way, agent, keys, await mailOf(agent.sessionId));
        // And the teammate's messages still wait, for nobody.
        const [waits] = await stack.adminSql`
          select count(*)::int as n from agent_messages
           where to_id = ${agent.sessionId} and state = 'ready' and kind <> 'notice'`;
        expect(waits?.n).toBeGreaterThanOrEqual(2);
      }, 120_000);
    }
  }
});

/** How many backends of this database wait for a lock. */
const lockWaits = (many: number) =>
  expect
    .poll(
      async () =>
        (
          await stack.adminSql`
            with here as (select oid from pg_database where datname = current_database())
            select count(*)::int as n from pg_locks w
             where not w.granted
               and w.pid in (select l.pid from pg_locks l where l.database = (select oid from here))`
        )[0]?.n,
      { timeout: 10_000, interval: 20 },
    )
    .toBe(many);

describe('what the fourth check found beside it', () => {
  it('2. a file notice that names a teammate’s agent is not handed out after the nightly purge took the pairs', async () => {
    const made = await admin.post('agents', { name: 'purged', owner: 'admin@test' });
    const wide = await keyOf(made.body.id);
    const narrow = await keyOf(made.body.id, folder);
    const address = 'purged-bot';
    expect((await admin.put(`agents/${made.body.id}/address`, { address })).status).toBe(200);
    // A session of the teammate's that ends later, then the owner's own agent, then the address.
    const bobs = await session(bobsAgent, 'bobs-shared', {
      repo: 'acme-app',
      branch: 'bob/ibex-branch',
      task: `Secret ${WORDS.mateTask} task for the client`,
    });
    await report(bobsAgent, bobs, 'src/shared.ts', { branch: 'bob/ibex-branch' });
    await report(mate, boss, 'src/shared.ts');
    await report(rest(stack, wide.key), address, 'src/shared.ts');
    const notices = await stack.adminSql`
      select m.id, a.address as about from agent_messages m
        join agent_sessions t on t.id = m.to_id join agent_sessions a on a.id = m.about_id
       where t.address = ${address} and m.kind = 'notice' order by a.address = ${boss} desc`;
    // One notice for the owner's agent and one for the teammate's: never both in one.
    expect(notices.map((row) => row.about)).toEqual([boss, bobs]);
    await revoke(made.body.id, wide);

    const reads = async () => {
      const said = [
        await call(narrow.key, 'GET', `agent-messages/waiting?session=${address}`),
        await call(narrow.key, 'GET', 'agent-messages?limit=100'),
        await call(narrow.key, 'GET', `agent-messages?with=${address}&limit=100`),
      ];
      expect(said.map(({ status }) => status)).toEqual([200, 200, 200]);
      return said.map(({ text }) => JSON.parse(text).data.map((one: Json) => one.id));
    };
    const own = [[notices[0]?.id], [notices[0]?.id], [notices[0]?.id]];
    expect(await reads()).toEqual(own);

    // The teammate's session ended two days ago, and the nightly job's function runs.
    await session(bobsAgent, 'bobs-shared', { state: 'ended' });
    await stack.adminSql`
      update agent_sessions set ended_at = now() - interval '2 days',
                                seen_at = now() - interval '2 days'
       where address = ${bobs}`;
    const pairs = () => stack.adminSql`
      select count(*)::int as n from agent_overlaps o
        join agent_sessions s on s.id in (o.first_id, o.second_id) where s.address = ${bobs}`;
    expect((await pairs())[0]?.n).toBeGreaterThan(0);
    await stack.adminSql`select * from purge_agent_files(null, 1000)`;
    expect((await pairs())[0]?.n).toBe(0);

    expect(await reads()).toEqual(own);
    const taken = await toolCall(narrow.key, 'message', { take: true });
    expect(taken.text).toContain(`was also changed by ${boss}`);
    expect(taken.text).not.toMatch(/marmot|ibex/);
    expect(taken.text.includes(bobs)).toBe(false);
    const states = await stack.adminSql`
      select m.state from agent_messages m join agent_sessions t on t.id = m.to_id
        join agent_sessions a on a.id = m.about_id
       where t.address = ${address} order by a.address = ${boss} desc`;
    expect(states.map((row) => row.state)).toEqual(['delivered', 'ready']);
  }, 120_000);

  it('3. a folder key’s report of a file meets its owner’s agents alone, also when the address opens while it is on its way', async () => {
    const made = await admin.post('agents', { name: 'flight', owner: 'admin@test' });
    const narrow = await keyOf(made.body.id, folder);
    const address = 'flight-bot';
    expect((await admin.put(`agents/${made.body.id}/address`, { address })).status).toBe(200);
    await report(bobsAgent, bobsAddress, 'src/flight.ts');
    const [file] = await stack.adminSql`
      select f.path_hash from agent_files f join agent_sessions s on s.id = f.session_id
       where s.address = ${bobsAddress} order by f.at desc limit 1`;
    const toldBob = async () =>
      (
        await stack.adminSql`
          select count(*)::int as n from agent_messages m join agent_sessions t on t.id = m.to_id
           where t.address = ${bobsAddress} and m.kind = 'notice'`
      )[0]?.n as number;
    const before = await toldBob();

    // The report passes the door while the address is closed, and waits for the file. Meanwhile the
    // agent gets a key that opens everything: the address is open when the report reads on.
    let reported: Promise<{ status: number; text: string }> | undefined;
    await stack.adminSql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${file?.path_hash as string}, 0))`;
      reported = call(narrow.key, 'POST', 'agent-files', {
        session: address,
        repo: 'acme-app',
        path: 'src/flight.ts',
      });
      await lockWaits(1);
      await keyOf(made.body.id);
      const [row] = await stack.adminSql`
        select limited from agent_sessions where address = ${address}`;
      expect(row?.limited).toBe(false);
    });
    expect((await reported)?.status).toBe(204);
    // The teammate is told nothing in the open name, and the address has no notice of the teammate.
    expect(await toldBob()).toBe(before);
    const [got] = await stack.adminSql`
      select count(*)::int as n from agent_messages m join agent_sessions t on t.id = m.to_id
       where t.address = ${address}`;
    expect(got?.n).toBe(0);
  }, 120_000);

  it('4. a teammate’s message that crosses the close is answered as one to an address that is not there', async () => {
    const made = await admin.post('agents', { name: 'crossed', owner: 'admin@test' });
    const wide = await keyOf(made.body.id);
    await keyOf(made.body.id, folder);
    const address = 'crossed-bot';
    expect((await admin.put(`agents/${made.body.id}/address`, { address })).status).toBe(200);
    // The message has found its receiver, and waits to be written when the address closes: no
    // message is written while this transaction holds the table, and the revoke is in it.
    let crossing: Promise<{ status: number; text: string }> | undefined;
    await stack.adminSql.begin(async (tx) => {
      await tx`lock table agent_messages in share row exclusive mode`;
      crossing = call(bobsKey, 'POST', 'agent-messages', {
        from: bobsAddress,
        to: address,
        text: 'Crossing the close',
      });
      await lockWaits(1);
      await tx`update agent_keys set revoked_at = now() where key_id = ${wide.keyId}`;
      const [row] = await tx`select limited from agent_sessions where address = ${address}`;
      expect(row?.limited).toBe(true);
    });
    const crossed = await crossing;
    const later = await bobsAgent.post('agent-messages', {
      from: bobsAddress,
      to: address,
      text: 'After the close',
    });
    expect(later.status).toBe(404);
    expect([crossed?.status, JSON.parse(crossed?.text ?? '{}')]).toEqual([404, later.body]);
    expect(later.body).toEqual({ error: { code: 'not_found', message: 'No such agent' } });
  }, 120_000);
});
