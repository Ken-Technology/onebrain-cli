// DEV-33773, on a running stack: a message that waits for its check against the access rules while its
// sender or its receiver turns private, or gets a key for one folder. It then goes to nobody but the own
// agents of that session's person, as a new send would: a team agent is none of them, though it counts as
// that person, so both sides of such a message are the same person. Asked for a note, a question, an
// answer and a person's own words on the message board, in both directions, with what the sender is told.
// What does not wait is in 99-private-team-agent.test.ts.
//
// In this process only: here the check runs when the test says so (stack.runJobs). The worker of the
// built image checks a message the moment it is sent, so no session can turn while one waits. The tests
// are skipped there by ONEBRAIN_ACCEPTANCE_API_URL, and the job "Lint, types, tests" runs this file
// (scripts/ci/acceptance-once.sh).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Json, type Reply, type Rest, rest, type Stack, startStack } from './helpers.ts';

const onImage = Boolean(process.env.ONEBRAIN_ACCEPTANCE_API_URL);

let stack: Stack;
let admin: Rest;
const people: Record<string, Rest> = {};
const agents: Record<string, Rest> = {};
type Agent = { address: string; as: Rest; client: string };

const made = async (reply: Promise<Reply>, status = 201): Promise<Json> => {
  const { status: got, body } = await reply;
  expect(got, JSON.stringify(body)).toBe(status);
  return body;
};
const session = async (name: string, input: Json = {}): Promise<Agent> => {
  const as = agents[name] as Rest;
  const client = randomUUID();
  const body = { harness: 'claude-code', session: client, state: 'working', ...input };
  return { address: (await made(as.put('agent-sessions', body), 200)).address, as, client };
};
/** The session says how it is doing once more: in a private folder now, or with another key of its agent. */
const again = ({ client }: Agent, as: Rest, input: Json = {}) =>
  made(
    as.put('agent-sessions', {
      harness: 'claude-code',
      session: client,
      state: 'working',
      ...input,
    }),
    200,
  );
const turnPrivate = (agent: Agent) => again(agent, agent.as, { private: true });
/** The ids of the messages that agents sent here, by their text. */
const sentAs = new Map<string, string>();
/** A message that is sent, and whether it waits for its check: `checking`, or `sent`. */
const post = async (from: Agent, body: Json): Promise<Json> => {
  const [message] = (await made(from.as.post('agent-messages', { from: from.address, ...body })))
    .data;
  sentAs.set(body.text, message.id);
  return message;
};
const send = (from: Agent, to: Agent, text: string, more: Json = {}): Promise<Json> =>
  post(from, { to: to.address, text, ...more });
const waits = async (from: Agent, to: Agent, text: string, more: Json = {}): Promise<Json> => {
  const message = await send(from, to, text, more);
  expect([text, message.state]).toEqual([text, 'checking']);
  return message;
};
/** What waits for a session, as its agent reads it. */
const mail = async ({ as, address }: Agent): Promise<string> =>
  JSON.stringify((await made(as.get(`agent-messages/waiting?session=${address}`), 200)).data);
/** The words of `some` that the text has. */
const has = (text: string, some: string[]) => some.filter((word) => text.includes(word));
/** What a sender is told of a message that went nowhere, as words.ts says it. */
const unreachable = (to: Agent) => `Not delivered to ${to.address}: that agent cannot be reached.`;
/** Everything the reader gets by a word: the log, a search, the sessions that are there. */
const finds = async (as: Rest, word: string): Promise<number> => {
  const log = JSON.stringify((await made(as.get('agent-messages?limit=100'), 200)).data);
  const { found } = await made(as.post('agent-board/search', { q: word }), 200);
  return (
    Number(log.includes(word)) +
    found.talks.data.length +
    found.jobs.data.length +
    found.notes.data.length
  );
};
const idOf = async ({ address }: Agent): Promise<string> => {
  const [row] = await stack.adminSql`select id from agent_sessions where address = ${address}`;
  return row?.id as string;
};
/** The one talk that both of these are in. */
const talkOf = async (one: Agent, two: Agent): Promise<string> => {
  const rows = await stack.adminSql`
    select distinct m.talk_id as id from agent_messages m
     where m.talk_id is not null
       and m.from_id = (select id from agent_sessions where address = ${one.address})
       and m.to_id = (select id from agent_sessions where address = ${two.address})`;
  expect(rows).toHaveLength(1);
  return rows[0]?.id as string;
};
/** How the messages with these words stand, in the order asked: their state, and why one was refused. */
const fates = async (words: string[]): Promise<string[]> => {
  const out: string[] = [];
  for (const word of words) {
    const ids = [...sentAs].flatMap(([text, id]) => (text.includes(word) ? [id] : []));
    const rows = await stack.adminSql`
      select state, refused_why as why from agent_messages where id = any(${ids}::uuid[])`;
    expect([word, rows.length]).toEqual([word, 1]);
    out.push(`${word}: ${rows[0]?.state}${rows[0]?.why ? `, ${rows[0].why}` : ''}`);
  }
  return out;
};
/**
 * The check of what waits, with a model that finds no rule in any text. One call asks about all that
 * wait here, and the model answers each text by its number: with a number that no text has, no answer
 * of the call counts (askOnce in access-rules/judge.ts).
 *
 * A sender waits 8 seconds for a verdict, counted from the send or from when messages came back on
 * (allowed.ts): switched off and on, so a slow machine's requests in between are no part of that time.
 */
const checked = async () => {
  for (const agentMessages of [false, true]) {
    await made(admin.patch('/v1/workspaces/kenso', { agentMessages }), 200);
  }
  const [waiting] = await stack.adminSql`
    select count(*)::int as n from agent_messages where state = 'checking'`;
  const answers = Array.from({ length: waiting?.n }, (_, i) => ({
    n: i + 1,
    rules: [],
    unsure: false,
  }));
  await stack.model.script([{ answer: { answers } }]);
  await stack.runJobs();
  await stack.model.script([]);
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = rest(stack, await stack.token('admin@test'));
  const group = (await made(admin.post('groups', { name: 'finance' }))).id;
  await made(admin.post(`groups/${group}/members`, { email: 'admin@test' }));
  await made(admin.post('folders', { path: 'team' }));
  await made(admin.post('memories', { text: 'The office opens at nine', folder: 'team' }));
  // Bob has two agents of his own, and Alice one: hers is the stranger's.
  for (const [name, keys] of [
    ['alice', ['alice']],
    ['bob', ['laptop', 'desk']],
  ] as const) {
    await made(admin.post('members', { email: `${name}@test`, role: 'editor' }));
    const person = rest(stack, await stack.token(`${name}@test`));
    people[name] = person;
    for (const key of keys) {
      const agent = await made(
        person.post('agents', { name: `${key}-agent`, owner: `${name}@test` }),
      );
      agents[key] = rest(stack, (await made(person.post(`agents/${agent.id}/keys`, {}))).key);
      // A key of the same agent that opens one folder.
      if (key === 'laptop') {
        const { key: one } = await made(
          person.post(`agents/${agent.id}/keys`, { pathPrefix: 'team' }),
        );
        agents.laptopFolder = rest(stack, one);
      }
    }
  }
  // Two team agents that an admin gave Bob: each counts as him, and reads with keys of its own.
  for (const name of ['bot', 'bot2']) {
    const { id } = await made(admin.post('agents', { name: `office-${name}` }));
    // An admin picks the person on the admin page: no route does.
    await stack.adminSql`
      update principals set person_principal_id =
             (select id from principals where kind = 'user' and email = 'bob@test')
       where id = ${id}`;
    agents[name] = rest(stack, (await made(admin.post(`agents/${id}/keys`, {}))).key);
    if (name === 'bot2') {
      const { key: one } = await made(admin.post(`agents/${id}/keys`, { pathPrefix: 'team' }));
      agents.bot2Folder = rest(stack, one);
    }
  }
  await made(admin.put('loop/settings', { enabled: true, monthlyCapCents: 1_000 }), 200);
  await made(admin.patch('/v1/workspaces/kenso', { agentMessages: true }), 200);
  // An access rule is on from here: a message to a team agent, and to another person's agent, waits.
  const rule = await made(
    admin.post('access-rules', {
      sentence: 'What people are paid',
      principalIds: [],
      groupIds: [group],
    }),
  );
  await stack.model.script([
    { answer: { answers: [{ n: 1, rules: [], unsure: false }] } },
    { answer: { answers: [{ n: 1, rules: [], unsure: false }] } },
  ]);
  expect((await admin.post(`access-rules/${rule.id}/preview`)).status).toBe(202);
  await stack.runJobs();
  expect(await admin.post(`access-rules/${rule.id}/activate`)).toMatchObject({
    status: 200,
    body: { state: 'active' },
  });
  await stack.runJobs();
}, 180_000);
afterAll(() => stack?.stop());

it.skipIf(onImage)(
  'refuses what waits for a team agent once its sender turned private or got a key for one folder, as for anybody else’s agent',
  async () => {
    const mine = await session('bot', { task: 'Open the office' });
    const vault = await session('bot', { private: true, task: 'Guard the magpie' });
    const far = await session('alice', { task: 'Read the news' });
    const [way, fold, stay] = [
      await session('laptop', { task: 'Carry the dove' }),
      await session('laptop', { task: 'File the lark' }),
      await session('laptop', { task: 'Count the stock' }),
    ];
    await waits(way, mine, 'The swift is in');
    await waits(way, far, 'A stork for Alice');
    await waits(fold, mine, 'The finch is fed');
    // Two whose sender stays as it is: to the team agent, and to a private session of its own, which
    // its person's own agents write to.
    await waits(stay, mine, 'The wren stays');
    await waits(stay, vault, 'The robin is safe');
    await turnPrivate(way);
    await again(fold, agents.laptopFolder as Rest);
    await checked();

    expect(await fates(['swift', 'stork', 'finch', 'wren', 'robin'])).toEqual([
      'swift: refused, gone',
      'stork: refused, gone',
      'finch: refused, gone',
      'wren: ready',
      'robin: ready',
    ]);
    const words = ['swift', 'stork', 'finch', 'wren', 'robin'];
    expect(has(await mail(mine), words)).toEqual(['wren']);
    expect(has(await mail(vault), words)).toEqual(['robin']);
    expect(has(await mail(far), words)).toEqual([]);
    // Nor by its log or a search, as the stranger's agent.
    for (const word of ['swift', 'finch']) {
      expect([word, await finds(agents.bot as Rest, word)]).toEqual([word, 0]);
    }
    expect(await finds(agents.alice as Rest, 'stork')).toBe(0);
    // Each sender is told, in the words anybody is told of an agent that cannot be reached.
    const told = await mail(way);
    expect([told.includes(unreachable(mine)), told.includes(unreachable(far))]).toEqual([
      true,
      true,
    ]);
    expect(await mail(fold)).toContain(unreachable(mine));
    expect(await mail(stay)).not.toContain('Not delivered');
  },
  240_000,
);

it.skipIf(onImage)(
  'and once its receiver did: a team agent is none of the own agents of another team agent of its person',
  async () => {
    const mine = await session('bot', { task: 'Open the office' });
    const [peer, narrow, same] = [
      await session('bot2', { task: 'Close the shop' }),
      await session('bot2', { task: 'Lock the door' }),
      await session('bot2', { task: 'Sweep the floor' }),
    ];
    const far = await session('alice', { task: 'Read the news' });
    const den = await session('bot', { task: 'Open the den' });
    const [stay, home] = [
      await session('laptop', { task: 'Count the stock' }),
      await session('laptop', { task: 'Mind the house' }),
    ];
    await waits(mine, peer, 'The dove is out');
    await waits(mine, narrow, 'The lark is up');
    await waits(mine, same, 'The crane is in');
    await waits(mine, far, 'A plover for Alice');
    // To a session of the team agent that turns private: its person's own agents still write to it.
    await waits(stay, den, 'The kiwi is home');
    // One from a team agent to its person's own agent does not wait: that person holds the agent's keys.
    expect((await send(mine, home, 'The egret is here')).state).toBe('sent');
    await turnPrivate(peer);
    await again(narrow, agents.bot2Folder as Rest);
    await turnPrivate(far);
    await turnPrivate(den);
    await turnPrivate(home);
    await checked();

    expect(await fates(['dove', 'lark', 'crane', 'plover', 'kiwi', 'egret'])).toEqual([
      'dove: refused, gone',
      'lark: refused, gone',
      'crane: ready',
      'plover: refused, gone',
      'kiwi: ready',
      'egret: ready',
    ]);
    const words = ['dove', 'lark', 'crane', 'plover', 'kiwi', 'egret'];
    expect(has(await mail(peer), words)).toEqual([]);
    expect(has(await mail(narrow), words)).toEqual([]);
    expect(has(await mail(same), words)).toEqual(['crane']);
    expect(has(await mail(far), words)).toEqual([]);
    expect(has(await mail(den), words)).toEqual(['kiwi']);
    // What was handed over before a session turned stays with it.
    expect(has(await mail(home), words)).toEqual(['egret']);
    for (const word of ['dove', 'lark']) {
      expect([word, await finds(agents.bot2 as Rest, word)]).toEqual([word, 0]);
    }
    const told = await mail(mine);
    expect([peer, narrow, far, same].map((to) => told.includes(unreachable(to)))).toEqual([
      true,
      true,
      true,
      false,
    ]);
  },
  240_000,
);

it.skipIf(onImage)(
  'refuses a question and an answer that wait the same way, and leaves the question open',
  async () => {
    const mine = await session('bot', { task: 'Open the office' });
    const [asks, home] = [
      await session('laptop', { task: 'Ask about the ibis' }),
      await session('laptop', { task: 'Mind the house' }),
    ];
    await waits(asks, mine, 'Is the ibis in?', { needsReply: true });
    // The team agent asks its person's own agent, which has the question at once. The answer waits.
    const asked = await send(mine, home, 'Where is the heron?', { needsReply: true });
    expect(asked.state).toBe('sent');
    const answer = await post(home, { replyTo: asked.ref, text: 'In the reeds' });
    expect(answer.state).toBe('checking');
    await turnPrivate(asks);
    await turnPrivate(home);
    await checked();

    expect(await fates(['ibis', 'heron', 'reeds'])).toEqual([
      'ibis: refused, gone',
      'heron: ready',
      'reeds: refused, gone',
    ]);
    expect(has(await mail(mine), ['ibis', 'reeds'])).toEqual([]);
    for (const word of ['ibis', 'reeds']) {
      expect([word, await finds(agents.bot as Rest, word)]).toEqual([word, 0]);
    }
    expect(await mail(asks)).toContain(unreachable(mine));
    expect(await mail(home)).toContain(unreachable(mine));
    // No answer came: the question is as open as before it was written.
    const [question] = await stack.adminSql`
      select answered_at from agent_messages where kind = 'question' and ref = ${asked.ref}`;
    expect(question?.answered_at).toBeNull();
  },
  240_000,
);

it.skipIf(onImage)(
  'lets a person’s own words that wait through to a session of their team agent that turned private, and nobody else’s',
  async () => {
    const [den, lair] = [
      await session('bot', { task: 'Open the den' }),
      await session('bot', { task: 'Air the lair' }),
    ];
    const stay = await session('laptop', { task: 'Count the stock' });
    const far = await session('alice', { task: 'Read the news' });
    // A talk of each with an agent of the person who then writes into it on the message board.
    await waits(stay, den, 'An otter came by');
    await waits(far, lair, 'A bison for the office');
    await checked();
    expect(await fates(['otter', 'bison'])).toEqual(['otter: ready', 'bison: ready']);
    const answer = (who: string, talk: string, text: string, id: string) =>
      (people[who] as Rest).post(`agent-board/talks/${talk}/answer`, { text, id });
    const counts = ({ sent, checking, refused }: Json) => ({ sent, checking, refused });
    const [bobs, alices] = [await talkOf(stay, den), await talkOf(far, lair)];
    const [first, second] = [randomUUID(), randomUUID()];
    // Their own agent has the words at once, the team agent's session waits for the check.
    const waiting = { sent: 1, checking: 1, refused: 0 };
    expect(counts(await made(answer('bob', bobs, 'Feed the gull', first)))).toEqual(waiting);
    expect(counts(await made(answer('alice', alices, 'Wake the owl', second)))).toEqual(waiting);
    await turnPrivate(den);
    await turnPrivate(lair);
    await checked();

    // The team agent's person is own to every session of that agent: his words arrive. Hers do not,
    // and she reads that the agent cannot be reached any more.
    expect(await mail(den)).toContain('Feed the gull');
    expect(await mail(lair)).not.toContain('Wake the owl');
    expect(counts(await made(answer('bob', bobs, 'Feed the gull', first)))).toEqual({
      sent: 2,
      checking: 0,
      refused: 0,
    });
    const hers = await made(answer('alice', alices, 'Wake the owl', second));
    expect([counts(hers), hers.missing]).toEqual([
      { sent: 1, checking: 0, refused: 1 },
      [{ agent: await idOf(lair), state: 'ended' }],
    ]);
  },
  240_000,
);
