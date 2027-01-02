// DEV-33773, on a running stack: a team agent (an agent of the workspace that an admin gave a person) is
// none of that person's own agents. A session in a folder its person marked private is to it what it is to
// anybody else's agent: not there. Asked on every route about messages, before and after a session turns
// private, with an access rule on and once it is gone, for the team agent, a second agent of the same
// person, a stranger's agent and the person. Messages go neither way, with the answers two people's agents
// get. What was handed over before a session turned stays with both, and a private session of the team
// agent's own stays its own, and its person's.
// What a team agent reads of its person's from before an access rule is in 99-access-rule-team-agent.test.ts.
import { randomUUID } from 'node:crypto';
import { QUEUES } from '@onebrain/core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Json, type Reply, type Rest, rest, type Stack, startStack } from './helpers.ts';

let stack: Stack;
let admin: Rest;
const ids = { group: '', bot: '' };
type Agent = { address: string; as: Rest; client: string };
/** Who asks: a person, or an agent with the sessions of its own key. */
type Reader = { as: Rest; own: Agent[] };
const readers: Record<string, Reader> = {};
const agents: Record<string, Rest> = {};
/** The sessions of the first test, which the others go on with. */
const at = {} as Record<
  'open' | 'priv' | 'turns' | 'late' | 'other' | 'mine' | 'vault' | 'far',
  Agent
>;

// One word each. A task: quokka (private from the start), walrus and tapir (turn private later), magpie (the
// team agent's own private session).
const PRIVATE = ['quokka', 'ocelot', 'iguana']; // of the session that is private from the start
const TURNS = ['walrus', 'narwhal', 'puffin']; // of the one that turns private, but what was handed over
const HANDED = ['gecko', 'lemur']; // between that one and the team agent, before it turned
const LATE = ['tapir', 'okapi']; // of the one that turns private while a rule is on
const KEPT = ['dingo']; // from the team agent to that one, before it turned
const OPEN = ['otter', 'heron', 'bison']; // nothing private in them
const VAULT = ['magpie', 'condor', 'falcon']; // the team agent's own private session
const WORDS = [...PRIVATE, ...TURNS, ...HANDED, ...LATE, ...KEPT, ...OPEN, ...VAULT];
const lists = ['all', 'needs', 'waiting', 'between', 'inside', 'starred', 'done'];

const made = async (reply: Promise<Reply>, status = 201): Promise<Json> => {
  const { status: got, body } = await reply;
  expect(got, JSON.stringify(body)).toBe(status);
  return body;
};
const session = async (name: string, input: Json = {}): Promise<Agent> => {
  const as = agents[name] as Rest;
  const client = randomUUID();
  const body = { harness: 'claude-code', session: client, state: 'working', ...input };
  const agent = { address: (await made(as.put('agent-sessions', body), 200)).address, as, client };
  (readers[name] as Reader).own.push(agent);
  return agent;
};
const turnPrivate = ({ as, client }: Agent) =>
  made(
    as.put('agent-sessions', {
      harness: 'claude-code',
      session: client,
      state: 'working',
      private: true,
    }),
    200,
  );
/** The answer to a message, without its headers: two that say the same are equal. */
const post = async (from: Agent, to: string, text: string) => {
  const { status, body } = await from.as.post('agent-messages', { from: from.address, to, text });
  return { status, body };
};
const send = async (from: Agent, to: Agent, text: string): Promise<Json> =>
  (await made(from.as.post('agent-messages', { from: from.address, to: to.address, text })))
    .data[0];
/** The session's id, which is its job's too, and the talks it is in. */
const rowsOf = async ({ address }: Agent): Promise<{ id: string; talks: string[] }> => {
  const [row] = await stack.adminSql`
    select s.id, coalesce((select array_agg(distinct m.talk_id) from agent_messages m
                            where m.talk_id is not null and s.id in (m.from_id, m.to_id, m.about_id)), '{}') as talks
      from agent_sessions s where s.address = ${address}`;
  return row as { id: string; talks: string[] };
};
/** Every talk and every top session of the workspace, whoever may read it. */
const allIds = async (): Promise<{ talks: string[]; jobs: string[] }> => {
  const talks = await stack.adminSql`select id from agent_talks order by id`;
  const jobs = await stack.adminSql`select id from agent_sessions where id = root_id order by id`;
  return { talks: talks.map(({ id }) => id as string), jobs: jobs.map(({ id }) => id as string) };
};

type Answers = Record<string, unknown>;
/** Every answer about messages that somebody gets, by its route: for each talk and job there is, too. */
const everything = async ({ as, own }: Reader): Promise<Answers> => {
  const all = await allIds();
  const { since: _, ...first } = await made(as.get('agent-board'), 200);
  const got: Answers = { board: first };
  const ask = async (path: string) => {
    const { status, body } = await as.get(path);
    got[path] = { status, body };
  };
  await ask('agent-messages');
  await ask('agent-sessions');
  for (const { address } of own) {
    await ask(`agent-messages/waiting?session=${address}`);
    await ask(`agent-sessions?from=${address}`);
  }
  for (const word of ['quokka', 'walrus', 'tapir', 'magpie'])
    await ask(`agent-sessions?find=${word}`);
  const { since: __, ...brief } = await made(as.get('agent-board/brief'), 200);
  got['agent-board/brief'] = brief;
  for (const list of lists) await ask(`agent-board/talks?list=${list}`);
  await ask('agent-board/jobs');
  for (const talk of all.talks) await ask(`agent-board/talks/${talk}`);
  for (const job of all.jobs) {
    await ask(`agent-board/jobs/${job}`);
    await ask(`agent-board/jobs/${job}/notes`);
    await ask(`agent-board/talks?job=${job}`);
  }
  for (const q of WORDS) got[`search ${q}`] = await made(as.post('agent-board/search', { q }), 200);
  return got;
};
/** The answers but those of a search, which answers with the word it was asked for. */
const plain = (answers: Answers) =>
  Object.entries(answers).filter(([route]) => !route.startsWith('search'));
/** The words that the answers tell. */
const told = (answers: Answers) => {
  const text = JSON.stringify(plain(answers).map(([, answer]) => answer));
  return WORDS.filter((word) => text.includes(word));
};
/** Where: the routes whose answer has one of these words. */
const tellers = (answers: Answers, words: string[]) =>
  plain(answers).flatMap(([route, answer]) =>
    words
      .filter((word) => JSON.stringify(answer).includes(word))
      .map((word) => `${word}: ${route}`),
  );
/** The words that a search finds something by. */
const found = (answers: Answers) =>
  WORDS.filter((word) => {
    const { found: by } = answers[`search ${word}`] as Json;
    return by.talks.data.length + by.jobs.data.length + by.notes.data.length > 0;
  });
/** Which of these ids and addresses the answers name, and where. */
const named = (answers: Answers, names: string[]) =>
  Object.entries(answers).flatMap(([route, answer]) =>
    names
      .filter((name) => JSON.stringify(answer).includes(`"${name}"`))
      .map((name) => `${name}: ${route}`),
  );
const without = (words: string[], ...gone: string[][]) =>
  words.filter((word) => !gone.flat().includes(word));
/** The talks that both of these are in. */
const between = async (one: Agent, two: Agent): Promise<string[]> => {
  const [mine, theirs] = [await rowsOf(one), await rowsOf(two)];
  return mine.talks.filter((talk) => theirs.talks.includes(talk));
};
/**
 * Nothing in the answers says that these sessions are there: no word, no address, no id, and for each of
 * their talks and jobs the answer that an id of nothing gets. `handed`: sessions of the reader that such
 * a one wrote with before it turned. Those talks stay, and name its job by its id, as to anybody who
 * was handed a message of it.
 */
const kept = async (
  when: string,
  who: string,
  hidden: Agent[],
  words: string[],
  handed: Agent[] = [],
): Promise<Answers> => {
  const reader = readers[who] as Reader;
  const answers = await everything(reader);
  const [closed, known]: [string[], string[]] = [[], []];
  for (const one of hidden) {
    const { id, talks } = await rowsOf(one);
    const stay = (await Promise.all(handed.map((own) => between(one, own)))).flat();
    closed.push(...talks.filter((talk) => !stay.includes(talk)));
    if (stay.length === 0) closed.push(id);
    else known.push(id);
  }
  const secret = [...closed, ...hidden.map(({ address }) => address)];
  expect([when, who, tellers(answers, words)]).toEqual([when, who, []]);
  expect([when, who, found(answers).filter((word) => words.includes(word))]).toEqual([
    when,
    who,
    [],
  ]);
  expect([when, who, named(answers, secret)]).toEqual([when, who, []]);
  for (const [route, answer] of Object.entries(answers)) {
    const id = closed.find((one) => route.includes(one));
    if (!id) continue;
    const { status, body } = await reader.as.get(route.replace(id, randomUUID()));
    expect([when, who, route, answer]).toEqual([when, who, route, { status, body }]);
  }
  // Of a job it knows by a talk that stays: no page, as of a job that is not there.
  for (const id of known) {
    expect([when, who, id, answers[`agent-board/jobs/${id}`]]).toMatchObject([
      when,
      who,
      id,
      { status: 404 },
    ]);
  }
  return answers;
};
/** A draft that an admin looked at: it may be switched on. */
const previewed = async (id: string) => {
  await stack.model.script([
    { answer: { answers: [{ n: 1, rules: [], unsure: false }] } },
    { answer: { answers: [{ n: 1, rules: [], unsure: false }] } },
  ]);
  expect((await admin.post(`access-rules/${id}/preview`)).status).toBe(202);
  await stack.runJobs();
  expect((await admin.get(`access-rules/${id}/preview`)).body).toMatchObject({ canActivate: true });
  // From here on it has no usable answer: nobody can tell about a message from before the rule.
  await stack.model.script([]);
};
/** Every summary that is due is written. One answer fits a talk, a job and the paragraph on top. */
const summarized = async (words: Json = {}) => {
  const answer = {
    ...{ label: 'Job', title: 'Outcome', now: 'Done', summary: 'Summary' },
    ...{
      detail: 'The zebra crossed',
      state: 'settled',
      messages: [],
      unanswered: [],
    },
    ...{ question: null, options: [], text: '[Paragraph](T1)' },
    ...words,
  };
  await stack.model.script(Array.from({ length: 200 }, () => ({ answer })));
  for (let round = 0; round < 2; round += 1) {
    await stack.runQueue(QUEUES.messageSummaryTick);
    await stack.runJobs();
  }
  await stack.model.script([]);
};
/** The rule's own job, and the board's check of what nobody judged. */
const jobsRun = async () => {
  await stack.runJobs();
  await stack.runQueue('message-check-board');
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = rest(stack, await stack.token('admin@test'));
  ids.group = (await made(admin.post('groups', { name: 'finance' }))).id;
  await made(admin.post(`groups/${ids.group}/members`, { email: 'admin@test' }));
  // Bob has two agents of his own, and Alice one: hers is the stranger's.
  for (const [name, keys] of [
    ['alice', ['alice']],
    ['bob', ['laptop', 'desk']],
  ] as const) {
    await made(admin.post('members', { email: `${name}@test`, role: 'editor' }));
    const person = rest(stack, await stack.token(`${name}@test`));
    readers[name] = { as: person, own: [] };
    for (const key of keys) {
      const agent = await made(
        person.post('agents', { name: `${key}-agent`, owner: `${name}@test` }),
      );
      agents[key] = rest(stack, (await made(person.post(`agents/${agent.id}/keys`, {}))).key);
      if (key !== name) readers[key] = { as: agents[key] as Rest, own: [] };
    }
  }
  // Alice's agent reads with her sessions: the reader `alice` is that agent, not the person.
  readers.alice = { as: agents.alice as Rest, own: [] };
  ids.bot = (await made(admin.post('agents', { name: 'office-bot' }))).id;
  // An admin picks the person on the admin page: no route does.
  await stack.adminSql`
    update principals set person_principal_id =
           (select id from principals where kind = 'user' and email = 'bob@test')
     where id = ${ids.bot}`;
  agents.bot = rest(stack, (await made(admin.post(`agents/${ids.bot}/keys`, {}))).key);
  readers.bot = { as: agents.bot, own: [] };
  await made(admin.post('folders', { path: 'team' }));
  await made(admin.post('memories', { text: 'The office opens at nine', folder: 'team' }));
  await made(admin.put('loop/settings', { enabled: true, monthlyCapCents: 1_000 }), 200);
  await made(admin.patch('/v1/workspaces/kenso', { agentMessages: true }), 200);
  await stack.runJobs();
}, 120_000);
afterAll(() => stack?.stop());

const there = async (who: string, query = '') => {
  const lines = (await made((agents[who] as Rest).get(`agent-sessions${query}`), 200))
    .data as Json[];
  return lines.map(({ address }) => address as string).sort();
};
const sorted = (...some: (Agent | undefined)[]) => some.map((one) => one?.address).sort();
const mail = async ({ as, address }: Agent) =>
  JSON.stringify((await made(as.get(`agent-messages/waiting?session=${address}`), 200)).data);
const everyOwn = async (when: string) => {
  // Its person and that person's own agents read all of it, the team agent's private session too.
  for (const who of ['bob', 'laptop', 'desk']) {
    expect([when, who, told(await everything(readers[who] as Reader))]).toEqual([when, who, WORDS]);
  }
};

it('shows a team agent nothing of a private session of its person, as to anybody else’s agent', async () => {
  // Bob's laptop: an open session, a private one, and two that turn private later. His second agent.
  at.open = await session('laptop', { task: 'Count the stock' });
  at.priv = await session('laptop', {
    private: true,
    task: 'Hide the quokka',
    repo: 'vault-app',
    branch: 'quiet',
  });
  at.turns = await session('laptop', { task: 'Mind the walrus' });
  at.late = await session('laptop', { task: 'Brush the tapir' });
  at.other = await session('desk', { task: 'Sort the mail' });
  // The team agent's own: an open one, and one in a private folder. And a stranger's.
  at.mine = await session('bot', { task: 'Open the office' });
  at.vault = await session('bot', { private: true, task: 'Guard the magpie' });
  at.far = await session('alice', { task: 'Read the news' });
  const { open, priv, turns, late, other, mine, vault, far } = at;

  await send(other, priv, 'The ocelot is in the vault');
  await send(priv, open, 'I counted the iguana');
  await send(open, turns, 'The narwhal waits');
  await send(turns, far, 'A puffin for Alice');
  await send(mine, turns, 'The gecko is fed');
  await send(turns, mine, 'So is the lemur');
  await send(other, late, 'The okapi is brushed');
  await send(mine, late, 'The dingo is out');
  await send(other, open, 'An otter came by');
  await send(open, mine, 'The heron is counted');
  await send(far, mine, 'A bison for the office');
  await send(vault, open, 'The condor is safe');
  await send(open, vault, 'So is the falcon');

  // The same file: a notice goes to each two that may know of each other, and to no others.
  const file = { repo: 'acme-app', path: 'src/billing.ts' };
  for (const one of [priv, mine, far, other]) {
    const touched = await one.as.post('agent-files', { session: one.address, ...file });
    expect(touched.status, JSON.stringify(touched.body)).toBeLessThan(300);
  }
  const tells = async (to: Agent, about: Agent) => (await mail(to)).includes(about.address);
  expect([await tells(mine, far), await tells(mine, other), await tells(mine, priv)]).toEqual([
    true,
    true,
    false,
  ]);
  expect([await tells(priv, other), await tells(priv, mine), await tells(priv, far)]).toEqual([
    true,
    false,
    false,
  ]);
  expect([await tells(other, priv), await tells(other, mine)]).toEqual([true, true]);
  expect(await tells(far, priv)).toBe(false);

  await everyOwn('at first');
  // The team agent and the stranger's agent: nothing of the private one, and of the rest what every
  // member reads. The team agent's own private session is its own, and nobody else's but its person's.
  const bot = await kept('at first', 'bot', [priv], PRIVATE);
  expect(told(bot)).toEqual(without(WORDS, PRIVATE));
  const alice = await kept('at first', 'alice', [priv, vault], [...PRIVATE, ...VAULT]);
  expect(told(alice)).toEqual(without(WORDS, PRIVATE, VAULT));
  // Each of its person's talks and jobs that it does read has the numbers that everybody gets.
  const openJob = (await rowsOf(open)).id;
  const numbers = (answers: Answers) => {
    const { body } = answers[`agent-board/jobs/${openJob}`] as Reply;
    return [body.job.messages, body.job.notes];
  };
  expect(numbers(bot)).toEqual(numbers(alice));

  // Who is there: the private one shows to its person's own agents, and finds them alone.
  expect(await there('bot')).toEqual(sorted(open, turns, late, other, mine, vault, far));
  expect(await there('desk')).toEqual(sorted(open, priv, turns, late, other, mine, vault, far));
  expect(await there('alice')).toEqual(sorted(open, turns, late, other, mine, far));
  expect(await there('laptop', `?from=${priv.address}`)).toEqual(sorted(open, turns, late, other));
  // The team agent's own private one finds its person's own agents, and its own key's.
  expect(await there('bot', `?from=${vault.address}`)).toEqual(
    sorted(open, turns, late, other, mine),
  );
  // It reads its own private session with its own key: the message that waits for it, and its log.
  expect(await mail(vault)).toContain('falcon');
  const log = JSON.stringify((await made(vault.as.get('agent-messages'), 200)).data);
  expect(VAULT.slice(1).filter((word) => log.includes(word))).toEqual(VAULT.slice(1));
}, 240_000);

it('lets no message through between the two, with the answers that two people’s agents get', async () => {
  const { open, priv, other, mine, vault, far } = at;
  const text = 'Is the ibis in?';
  const count = async () => {
    const [row] = await stack.adminSql`select count(*)::int as n from agent_messages`;
    return row?.n as number;
  };
  const before = await count();
  // To the team agent the private session's address is one that does not exist, as to a stranger's agent.
  const nobody = await post(mine, 'zzzzzz', text);
  expect(nobody).toMatchObject({ status: 404 });
  expect(await post(mine, priv.address, text)).toEqual(nobody);
  expect(await post(far, priv.address, text)).toEqual(nobody);
  // From the private one: the team agent's sessions get the answer a stranger's gets.
  const refused = await post(priv, far.address, text);
  expect(refused).toMatchObject({ status: 403 });
  for (const to of [mine, vault]) expect(await post(priv, to.address, text)).toEqual(refused);
  // The team agent's own private session writes to nobody else's, and to no other team agent's.
  expect(await post(vault, far.address, text)).toEqual(refused);
  expect(await count()).toBe(before);
  // Its person's own agents write to the private one and get its messages, as before. So does the
  // team agent's own private session with its person's own agents, and with its own key's.
  for (const [from, to] of [
    [priv, open],
    [priv, other],
    [other, priv],
    [vault, open],
    [vault, other],
    [open, vault],
    [vault, mine],
    [mine, vault],
  ] as const) {
    await send(from as Agent, to as Agent, text);
  }
  expect(await count()).toBe(before + 8);
  await kept('after these', 'bot', [priv], PRIVATE);
}, 120_000);

it('keeps one that turns private from it too, and both keep what was handed over', async () => {
  const { open, priv, turns, late, other, mine, vault, far } = at;
  await turnPrivate(turns);
  await everyOwn('once one turned');
  // What the team agent sent it and was handed by it stays with both, and nothing else of it does.
  const bot = await kept('once one turned', 'bot', [priv, turns], [...PRIVATE, ...TURNS], [mine]);
  expect(told(bot)).toEqual(without(WORDS, PRIVATE, TURNS));
  // The stranger's agent keeps the one message it was handed.
  const alice = await kept(
    'once one turned',
    'alice',
    [priv, vault, turns],
    [...PRIVATE, ...VAULT, 'walrus', 'narwhal', ...HANDED],
    [far],
  );
  expect(told(alice)).toEqual(without(WORDS, PRIVATE, VAULT, ['walrus', 'narwhal'], HANDED));
  const [stays] = await between(turns, mine);
  expect((bot[`agent-board/talks/${stays}`] as Reply).status).toBe(200);
  expect(await there('bot')).toEqual(sorted(open, late, other, mine, vault, far));
  expect(await there('desk')).toEqual(sorted(open, priv, turns, late, other, mine, vault, far));
  // Nothing goes either way from now on.
  const text = 'Is the ibis in?';
  expect(await post(mine, turns.address, text)).toEqual(await post(mine, 'zzzzzz', text));
  expect(await post(turns, mine.address, text)).toEqual(await post(turns, far.address, text));
}, 240_000);

it('says the same while an access rule is on, of one that turns private then too, and once the rule is gone', async () => {
  const { open, priv, turns, late, other, mine, vault, far } = at;
  const rule = await made(
    admin.post('access-rules', {
      sentence: 'What people are paid',
      principalIds: [],
      groupIds: [ids.group],
    }),
  );
  await previewed(rule.id);
  expect(await admin.post(`access-rules/${rule.id}/activate`)).toMatchObject({
    status: 200,
    body: { state: 'active' },
  });
  const text = 'Is the ibis in?';
  for (const when of ['with a rule on', 'with a rule on, after its jobs']) {
    if (when !== 'with a rule on') await jobsRun();
    const bot = await kept(when, 'bot', [priv, turns], [...PRIVATE, ...TURNS], [mine]);
    // Of what was written before the rule it reads what its own key sent or was handed.
    expect([when, told(bot)]).toEqual([when, [...HANDED, ...KEPT, 'heron', 'bison', ...VAULT]]);
    await kept(
      when,
      'alice',
      [priv, vault, turns],
      [...PRIVATE, ...VAULT, 'walrus', 'narwhal', ...HANDED],
      [far],
    );
    // One that is still open shows to both, and the private ones to neither.
    expect([when, await there('bot')]).toEqual([when, sorted(open, late, other, mine, vault, far)]);
    expect([when, await there('alice')]).toEqual([when, sorted(open, late, other, mine, far)]);
    expect(await post(mine, priv.address, text)).toEqual(await post(mine, 'zzzzzz', text));
    expect(await post(priv, mine.address, text)).toEqual(await post(priv, far.address, text));
  }

  await turnPrivate(late);
  const hidden = [priv, turns, late];
  for (const when of ['one more turned with the rule on', 'and after its jobs']) {
    if (when !== 'one more turned with the rule on') await jobsRun();
    const bot = await kept(when, 'bot', hidden, [...PRIVATE, ...TURNS, ...LATE], [mine]);
    expect([when, told(bot)]).toEqual([when, [...HANDED, ...KEPT, 'heron', 'bison', ...VAULT]]);
    await kept(
      when,
      'alice',
      [...hidden, vault],
      [...PRIVATE, ...VAULT, 'walrus', 'narwhal', ...HANDED, ...LATE, ...KEPT],
      [far],
    );
    expect([when, await there('bot')]).toEqual([when, sorted(open, other, mine, vault, far)]);
    expect([when, await there('desk')]).toEqual([
      when,
      sorted(open, priv, turns, late, other, mine, vault, far),
    ]);
  }

  // The rule goes: what was open before it is open again, and what is private stays so.
  expect((await admin.del(`access-rules/${rule.id}`)).status).toBe(200);
  for (const when of ['once the rule is gone', 'and after its jobs']) {
    if (when !== 'once the rule is gone') await jobsRun();
    const bot = await kept(when, 'bot', hidden, [...PRIVATE, ...TURNS, ...LATE], [mine]);
    expect([when, told(bot)]).toEqual([when, without(WORDS, PRIVATE, TURNS, LATE)]);
    const alice = await kept(
      when,
      'alice',
      [...hidden, vault],
      [...PRIVATE, ...VAULT, 'walrus', 'narwhal', ...HANDED, ...LATE, ...KEPT],
      [far],
    );
    expect([when, told(alice)]).toEqual([
      when,
      without(WORDS, PRIVATE, VAULT, ['walrus', 'narwhal'], HANDED, LATE, KEPT),
    ]);
    await everyOwn(when);
  }
}, 480_000);

it('tells it no title that a model wrote for its person alone, which can name a private session', async () => {
  const { priv, turns, late, mine, vault, open } = at;
  // Every talk and job gets its summary. One answer fits each of them: `zebra` is in what is written
  // about a talk, and nowhere else.
  await stack.adminSql`update agent_talks set last_at = last_at - interval '3 minutes'`;
  await summarized();

  // The talk that the team agent keeps with a session that turned private, and the one of its own
  // private session with its person's open one: each is for its person alone, and written for them alone.
  const [stays] = await between(turns, mine);
  const [own] = await between(vault, open);
  const page = async (who: string, talk: string) => {
    const { status, body } = await (readers[who] as Reader).as.get(`agent-board/talks/${talk}`);
    return [status, JSON.stringify(body).includes('zebra')];
  };
  for (const talk of [stays, own] as string[]) {
    expect([talk, await page('bob', talk)]).toEqual([talk, [200, true]]);
    expect([talk, await page('desk', talk)]).toEqual([talk, [200, true]]);
    // It reads the talk, and not what was written about it.
    expect([talk, await page('bot', talk)]).toEqual([talk, [200, false]]);
  }
  const byTitle = async (who: string) => {
    const { found: by } = await made(
      (readers[who] as Reader).as.post('agent-board/search', { q: 'zebra', limit: 50 }),
      200,
    );
    return (by.talks.data as Json[]).map(({ talk }) => talk.id as string);
  };
  expect((await byTitle('bob')).filter((talk) => [stays, own].includes(talk)).sort()).toEqual(
    [stays, own].sort(),
  );
  expect((await byTitle('bot')).filter((talk) => [stays, own].includes(talk))).toEqual([]);
  // What is written about a talk that everybody reads it is told, as before.
  expect((await byTitle('bot')).length).toBeGreaterThan(0);
  // And with the summaries there, nothing else of the private ones shows either.
  const hidden = [priv, turns, late];
  await kept('with summaries', 'bot', hidden, [...PRIVATE, ...TURNS, ...LATE], [mine]);
  await everyOwn('with summaries');
}, 240_000);

it('keeps one of another key in the team agent’s own job from it, and its session from what a private one tells its sub-agents', async () => {
  const { open } = at;
  // A session that names another one of its person as its orchestrator joins that one's job, whichever
  // key each has: one of Bob's laptop in a job of the team agent, and one of the team agent under Bob's.
  const den = await session('bot', { task: 'Open the den' });
  const kid = await session('laptop', { parent: den.address, task: 'Walk the yak' });
  const lead = await session('laptop', { task: 'Lead the herd' });
  const help = await session('bot', { parent: lead.address, task: 'Stack the hay' });
  const hand = await session('desk', { parent: lead.address, task: 'Carry the water' });
  const job = (await rowsOf(den)).id;
  const [joined] = await stack.adminSql`
    select job_id as job from agent_sessions where address = ${kid.address}`;
  expect(joined?.job).toBe(job);
  await send(kid, open, 'The emu is walked');
  await send(kid, den, 'A vole for the den');

  // The team agent reads the job it started: its name, and how many helpers it has.
  const page = async (who: string) =>
    (await made((readers[who] as Reader).as.get(`agent-board/jobs/${job}`), 200)).job as Json;
  await summarized({ label: 'Wombat' });
  expect(await page('bot')).toMatchObject({ label: 'Wombat', helpers: 1 });

  // The session of the other key turns private. What was written about the job rested on what it wrote:
  // that goes, and the session is not there for the agent.
  await turnPrivate(kid);
  expect((await page('bot')).label).not.toBe('Wombat');
  expect([(await page('bot')).helpers, (await page('bob')).helpers]).toEqual([0, 1]);
  // It is written anew from what the agent's key sent or was handed, and nothing else of that session.
  const before = (await stack.model.calls()).length;
  await summarized({ label: 'Numbat' });
  const asked = (await stack.model.calls())
    .slice(before)
    .map(({ messages }) =>
      messages
        .filter(({ role }) => role !== 'system')
        .map(({ content }) => content)
        .join('\n'),
    )
    .filter((content) => content.startsWith('<task>Open the den</task>'));
  expect(asked.length).toBeGreaterThan(0);
  expect(asked.filter((content) => /yak|emu/.test(content))).toEqual([]);
  expect(asked.filter((content) => content.includes('vole'))).toEqual(asked);
  expect(await page('bot')).toMatchObject({ label: 'Numbat', helpers: 0 });
  for (const q of ['yak', 'emu']) {
    const { found: by } = await made(den.as.post('agent-board/search', { q }), 200);
    expect([q, by.talks.data.length + by.jobs.data.length + by.notes.data.length]).toEqual([q, 0]);
  }

  // A message to all sub-agents goes to each session that named this one as its orchestrator.
  const first = await post(lead, 'sub-agents', 'The ibex is in');
  expect([first.status, first.body.data?.length]).toEqual([201, 2]);
  expect((await post(help, 'orchestrator', 'Hay is stacked')).status).toBe(201);
  // From a private one to its person's own agents alone: the team agent's session is left out, the
  // others get theirs, and to that session its orchestrator's address is one that does not exist.
  await turnPrivate(lead);
  const second = await post(lead, 'sub-agents', 'The ibex is out');
  expect([second.status, second.body.data?.length]).toEqual([201, 1]);
  expect(await mail(hand)).toContain('ibex is out');
  expect(await mail(help)).not.toContain('ibex is out');
  expect((await post(help, 'orchestrator', 'More hay?')).status).toBe(404);
  expect(await there('bot', `?from=${help.address}`)).not.toContain(lead.address);
}, 240_000);
