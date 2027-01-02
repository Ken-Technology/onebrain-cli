// DEV-33588, DEV-33773, on a running stack: an agent of the workspace that an admin gave a person (a team
// agent) reads that person's messages, with its own keys and not with theirs. A message from before an
// access rule has no key, as nobody asked the rule about it. So while a rule is on, the agent reads of
// those only what its own key sent or was handed, as somebody outside of the talk does, and its person
// keeps them. Asked on every route about messages while a rule is drafted, previewed, switched on, given
// another audience, reworded and removed: with no rule on, and once it is gone, nothing changes for it.
// A job asks about them (DEV-34665): one that nobody can tell about stays as it is, and those that the rule
// does not cover the agent reads again.
//
// What the last test asks right after a rule went is left out on the built image by ONEBRAIN_ACCEPTANCE_API_URL, as
// its worker counts the jobs again a moment after, so the job "Lint, types, tests" runs this file too
// (scripts/ci/acceptance-once.sh).
// What everybody outside of a talk gets is in 99-access-rule-messages.test.ts.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Json, type Reply, type Rest, rest, type Stack, startStack } from './helpers.ts';

const onImage = Boolean(process.env.ONEBRAIN_ACCEPTANCE_API_URL);

let stack: Stack;
let admin: Rest;
let bob: Rest; // the person of the team agent
let bot: Rest; // the team agent
const agents: Record<string, Rest> = {};
const ids = { group: '', bot: '', bob: '' };
/** The talks and jobs of the first test, which are none of the team agent's own. */
const [talks, jobs]: [string[], string[]] = [[], []];
// Each in one message alone, and the fifth in the task of a session of its person. The last two are the
// team agent's own: one it was handed, and one it sent.
const OLD = ['quokka', 'walrus', 'ocelot', 'iguana', 'narwhal'];
const OWN = ['heron', 'magpie'];
const lists = ['all', 'needs', 'waiting', 'between', 'inside', 'starred', 'done'];

const made = async (reply: Promise<Reply>, status = 201): Promise<Json> => {
  const { status: got, body } = await reply;
  expect(got, JSON.stringify(body)).toBe(status);
  return body;
};
const session = async (name: string, input: Json = {}): Promise<{ address: string; as: Rest }> => {
  const as = agents[name] as Rest;
  const body = { harness: 'claude-code', session: randomUUID(), state: 'working', ...input };
  return { address: (await made(as.put('agent-sessions', body), 200)).address, as };
};
type Agent = Awaited<ReturnType<typeof session>>;
const send = async (from: Agent, to: Agent, text: string, more: Json = {}): Promise<Json> => {
  const body = { from: from.address, to: to.address, text, ...more };
  return (await made(from.as.post('agent-messages', body))).data[0];
};
type Answers = Record<string, unknown>;
/** Every answer about messages that somebody gets, by its route. */
const everything = async (who: Rest, more: { talks?: string[]; jobs?: string[] } = {}) => {
  const { since: _, ...first } = await made(who.get('agent-board'), 200);
  const got: Answers = { board: first };
  const ask = async (path: string) => {
    const { status, body } = await who.get(path);
    got[path] = { status, body };
  };
  await ask('agent-messages');
  await ask('agent-messages/waiting');
  await ask('agent-sessions');
  // Since when it counts is the time of the visit before, as on the board.
  const { since: __, ...brief } = await made(who.get('agent-board/brief'), 200);
  got['agent-board/brief'] = brief;
  for (const list of lists) await ask(`agent-board/talks?list=${list}`);
  await ask('agent-board/jobs');
  for (const talk of [...talks, ...(more.talks ?? [])]) await ask(`agent-board/talks/${talk}`);
  for (const job of [...jobs, ...(more.jobs ?? [])]) {
    await ask(`agent-board/jobs/${job}`);
    await ask(`agent-board/jobs/${job}/notes`);
    await ask(`agent-board/talks?job=${job}`);
  }
  for (const q of [...OLD, ...OWN, 'monday']) {
    got[`search ${q}`] = await made(who.post('agent-board/search', { q }), 200);
  }
  return got;
};
/**
 * The same without the numbers of the jobs: how many messages and notes one has, and when the last came. The job
 * that a removed rule sends counts them again (recount_agent_jobs, packages/db/sql/433-agent-older-messages.sql).
 */
const lessNumbers = (answers: Answers): Answers =>
  JSON.parse(JSON.stringify(answers), (key, value) => {
    if (key === 'people') return (value as Json[]).sort((a, b) => a.id.localeCompare(b.id));
    if (!value || typeof value !== 'object') return value;
    // A job's page, a job as any answer names it, and a job's line in the list of notes or a search.
    if ('summaryMessages' in value) return { ...value, messages: 0, notes: 0, lastNoteAt: null };
    if ('helpers' in value && 'startedAt' in value) return { ...value, lastAt: null };
    if ('job' in value && 'notes' in value) return { ...value, notes: 0, lastAt: null };
    return value;
  });
/** Those but the pages of the jobs and the lists of their notes. */
const lessJobs = (answers: Answers): Answers =>
  Object.fromEntries(
    Object.entries(lessNumbers(answers))
      .filter(([route]) => !route.startsWith('agent-board/jobs'))
      .map(([route, answer]) => [
        route,
        route === 'board' ? { ...(answer as Json), notes: null } : answer,
      ]),
  );
/** The words that the answers tell. Not by a search, which answers with the word it was asked for. */
const told = (answers: Answers) => {
  const text = JSON.stringify(
    Object.entries(answers).filter(([route]) => !route.startsWith('search')),
  );
  return [...OLD, ...OWN].filter((word) => text.includes(word));
};
/** The ids of the first test's talks and jobs that the answers name anywhere. */
const named = (answers: Answers) => {
  const text = JSON.stringify(Object.values(answers));
  return [...talks, ...jobs].filter((id) => text.includes(id));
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
  // From here on it has no usable answer: nobody can tell about a message.
  await stack.model.script([]);
};
/**
 * With nobody to ask before the rule is on, until jobsRunUnasked is over: the image's worker runs the rule's
 * jobs as they come, and a message that a model was asked about in vain is not asked about again.
 */
const switchOn = async (id: string) => {
  await loop(false);
  expect(await admin.post(`access-rules/${id}/activate`)).toMatchObject({
    status: 200,
    body: { state: 'active' },
  });
};
/** The rule's own job, and the minute's of what nobody judged. */
const jobsRun = async () => {
  await stack.runJobs();
  await stack.runQueue('message-check-board');
};
const loop = (enabled: boolean) =>
  made(admin.put('loop/settings', { enabled, monthlyCapCents: 1_000 }), 200);
/** The same while there is no model to ask. */
const jobsRunUnasked = async () => {
  await loop(false);
  await jobsRun();
  await loop(true);
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = rest(stack, await stack.token('admin@test'));
  ids.group = (await made(admin.post('groups', { name: 'finance' }))).id;
  await made(admin.post(`groups/${ids.group}/members`, { email: 'admin@test' }));
  for (const name of ['alice', 'bob', 'carol']) {
    await made(admin.post('members', { email: `${name}@test`, role: 'editor' }));
    const person = rest(stack, await stack.token(`${name}@test`));
    if (name === 'bob') bob = person;
    const agent = await made(
      person.post('agents', { name: `${name}-laptop`, owner: `${name}@test` }),
    );
    const { key } = await made(person.post(`agents/${agent.id}/keys`, {}));
    agents[name] = rest(stack, key);
  }
  ids.bot = (await made(admin.post('agents', { name: 'office-bot' }))).id;
  // An admin picks the person on the admin page: no route does.
  const [picked] = await stack.adminSql`
    update principals set person_principal_id =
           (select id from principals where kind = 'user' and email = 'bob@test')
     where id = ${ids.bot} returning person_principal_id as bob`;
  ids.bob = picked?.bob as string;
  bot = rest(stack, (await made(admin.post(`agents/${ids.bot}/keys`, {}))).key);
  agents.bot = bot;
  await made(admin.post('folders', { path: 'team' }));
  await made(admin.post('memories', { text: 'The office opens at nine', folder: 'team' }));
  await loop(true);
  await made(admin.patch('/v1/workspaces/kenso', { agentMessages: true }), 200);
  await stack.runJobs();
}, 120_000);
afterAll(() => stack?.stop());

it('hides what its person’s agents wrote and got before a rule from a team agent, until the rule is gone', async () => {
  // Nothing is written yet: what it is told then, it is told again while a rule hides all of it.
  const empty = await everything(bot);
  const [a, c] = [await session('alice'), await session('carol')];
  const b = await session('bob', { task: 'Feed the narwhal' });
  const helper = await session('alice', { parent: a.address });
  // A talk of two with its person in it, one of three, and a note inside of a job that is not theirs.
  const asked = await send(a, b, 'Which quokka do we pay?', { needsReply: true });
  await made(
    b.as.post('agent-messages', { from: b.address, replyTo: asked.ref, text: 'The walrus.' }),
  );
  for (const to of [b, c]) await send(a, to, 'The ocelot is paid on Monday');
  await send(helper, a, 'I found the iguana');
  const board = (await made(bob.get('agent-board/talks'), 200)) as Json;
  talks.push(...(board.data as Json[]).map(({ id }) => id as string));
  jobs.push(...(board.jobs as Json[]).map(({ id }) => id as string));
  expect([talks.length, jobs.length]).toEqual([2, 3]);

  // With no rule it reads what every member reads.
  const before = await everything(bot);
  expect(told(before)).toEqual(OLD);
  expect(named(before)).toEqual([...talks, ...jobs]);

  // A draft and its preview hide nothing yet.
  const rule = await made(
    admin.post('access-rules', {
      sentence: 'What people are paid',
      principalIds: [],
      groupIds: [ids.group],
    }),
  );
  expect(await everything(bot)).toEqual(before);
  await previewed(rule.id);
  expect(await everything(bot)).toEqual(before);

  // Also once the rule was asked about every message and nobody could tell: no job waits for a message any
  // more then, and still nothing in its person's job is for everybody, or of the agent's own key. So the
  // agent gets no page of that job, which would tell it of the rest (agent_jobs_app, DEV-33773).
  const hidden = async (when: string) => {
    const now = await everything(bot);
    expect([when, told(now), named(now)]).toEqual([when, [], []]);
    // Nor that there is anything: each answer is the one from before the first message, and for a talk or
    // a job the one that an id of nothing gets.
    for (const [route, answer] of Object.entries(now)) {
      // Who is there is no message. What they work on may hold what a rule hides, so that is left out.
      if (route === 'agent-sessions') {
        const there = (before[route] as Reply).body.data as Json[];
        const lines = there.map((line) => ({ ...line, task: null }));
        expect([when, route, answer]).toEqual([
          when,
          route,
          { status: 200, body: { data: lines } },
        ]);
        continue;
      }
      const id = [...talks, ...jobs].find((one) => route.includes(one));
      const { status, body } = id ? await bot.get(route.replace(id, randomUUID())) : ({} as Reply);
      expect([when, route, answer]).toEqual([when, route, id ? { status, body } : empty[route]]);
    }
    for (const one of [...talks.map((t) => `talks/${t}`), ...jobs.map((j) => `jobs/${j}`)]) {
      expect([when, one, now[`agent-board/${one}`]]).toMatchObject([when, one, { status: 404 }]);
    }
    // Its person keeps what their agent sent and got, and so does that agent: neither learns of the note
    // in Alice's job.
    const theirs = { log: await made(b.as.get('agent-messages'), 200) };
    expect([when, told(await everything(bob))]).toEqual([
      when,
      ['quokka', 'walrus', 'ocelot', 'narwhal'],
    ]);
    expect([when, told(theirs)]).toEqual([when, ['quokka', 'walrus', 'ocelot']]);
  };
  await switchOn(rule.id);
  await hidden('at once');
  // Its job hides memories, and the next one asks about these. While there is no model it opens none, and
  // with no usable answer neither: it takes none from its two people.
  await jobsRunUnasked();
  await hidden('after the jobs, with nobody to ask');
  await stack.tick();
  await jobsRun();
  await hidden('after the jobs');

  // The rule admits its person now, and an agent is never named in one. Nobody could tell whether it covers
  // these messages, so it opens none of them, to the agent as to anybody else outside.
  const audience = { principalIds: [ids.bob], groupIds: [ids.group] };
  expect((await admin.put(`access-rules/${rule.id}/audience`, audience)).status).toBe(200);
  await hidden('with its person in the audience');
  await jobsRun();
  await hidden('with its person in the audience, after the jobs');

  // A new wording: the old one holds until the new one is switched on, and from then on that one does.
  const reworded = await made(
    admin.post('access-rules', {
      sentence: 'What anybody here is paid',
      ...audience,
      replaces: rule.id,
    }),
  );
  await hidden('with a new wording drafted');
  await previewed(reworded.id);
  await hidden('with a new wording previewed');
  await switchOn(reworded.id);
  await hidden('with the new wording on');
  await jobsRunUnasked();
  await hidden('with the new wording on, after the jobs');

  // The model says that the rule covers none of the five: the agent reads them again, with the rule on. Only
  // what its person works on stays hidden from it for as long as there is a rule.
  const answers = [1, 2, 3, 4, 5].map((n) => ({ n, rules: [], unsure: false }));
  await stack.model.script([{ answer: { answers } }, { answer: { answers } }]);
  await stack.tick();
  await jobsRun();
  const judged = await everything(bot);
  expect(told(judged)).toEqual(OLD.filter((word) => word !== 'narwhal'));
  expect(named(judged)).toEqual([...talks, ...jobs]);
  expect(judged['agent-messages']).toEqual(before['agent-messages']);

  // The rule goes, and the agent reads what it read before there was one.
  expect((await admin.del(`access-rules/${reworded.id}`)).status).toBe(200);
  const left = (await made(admin.get('access-rules'), 200)).data as Json[];
  expect(left.filter(({ state }) => state === 'active')).toEqual([]);
  expect(await everything(bot)).toEqual(before);
  await jobsRun();
  expect(await everything(bot)).toEqual(before);
}, 240_000);

it('leaves a team agent what its own key sent and was handed, and no more', async () => {
  // Sessions of its own key and of Alice's, which wrote to each other before any rule.
  const [mine, a] = [await session('bot'), await session('alice')];
  await send(a, mine, 'The heron lands at noon');
  await send(mine, a, 'The magpie is counted');
  const board = (await made(bot.get('agent-board/talks'), 200)) as Json;
  const its = {
    talks: (board.data as Json[]).map(({ id }) => id as string).filter((id) => !talks.includes(id)),
    jobs: (board.jobs as Json[]).map(({ id }) => id as string).filter((id) => !jobs.includes(id)),
  };
  expect([its.talks.length, its.jobs.length]).toEqual([1, 2]);
  const before = await everything(bot, its);
  expect(told(before)).toEqual([...OLD, ...OWN]);
  const texts = async () =>
    ((await made(bot.get('agent-messages'), 200)).data as Json[]).map(({ text }) => text).sort();
  expect(await texts()).toHaveLength(7);

  const rule = await made(
    admin.post('access-rules', {
      sentence: 'What people are paid',
      principalIds: [],
      groupIds: [ids.group],
    }),
  );
  await previewed(rule.id);
  expect(await everything(bot, its)).toEqual(before);
  await switchOn(rule.id);
  for (const when of ['at once', 'with nobody to ask', 'after the jobs']) {
    if (when === 'with nobody to ask') await jobsRunUnasked();
    if (when === 'after the jobs') {
      await stack.tick();
      await jobsRun();
    }
    const now = await everything(bot, its);
    // Its own two, in its log, on its board and in its talk, and nothing of its person's from before, also
    // once the rule was asked and nobody could tell: no page of that person's job either (above).
    expect([when, told(now), named(now)]).toEqual([when, OWN, []]);
    expect([when, await texts()]).toEqual([
      when,
      ['The heron lands at noon', 'The magpie is counted'],
    ]);
    const talk = now[`agent-board/talks/${its.talks[0]}`] as Reply;
    expect([
      when,
      talk.status,
      OWN.filter((word) => JSON.stringify(talk.body).includes(word)),
    ]).toEqual([when, 200, OWN]);
    for (const word of OWN) {
      const { found } = now[`search ${word}`] as Json;
      expect([when, word, (found.talks.data as Json[]).map(({ talk }) => talk.id)]).toEqual([
        when,
        word,
        its.talks,
      ]);
    }
    for (const word of [...OLD, 'monday']) {
      const { found } = now[`search ${word}`] as Json;
      expect([word, found.talks.data, found.jobs.data, found.notes.data]).toEqual([
        word,
        [],
        [],
        [],
      ]);
    }
    const lines = (now['agent-sessions'] as Reply).body.data as Json[];
    expect([when, lines.length > 0, lines.filter(({ task }) => task !== null)]).toEqual([
      when,
      true,
      [],
    ]);
  }

  // The rule goes: all of it is there again at once but the numbers of the jobs, and the pages of those that have
  // none. Those are there once the jobs are counted again.
  expect((await admin.del(`access-rules/${rule.id}`)).status).toBe(200);
  const atOnce = await everything(bot, its);
  expect(told(atOnce)).toEqual([...OLD, ...OWN]);
  expect(lessJobs(atOnce)).toEqual(lessJobs(before));
  // The gap (DEV-34665): a job that the rule had counted to nothing has no page for anybody but its own person
  // until it is counted again, and the lists of notes and jobs leave it out. Before the messages from before a
  // rule were judged it was there at once. Which jobs have something for everybody again only
  // their messages say, so no request reads that: the removal sends the job that counts them (removeRule,
  // DEV-35522; packages/domain/test/messages/older.test.ts holds that it does, and that it needs no model). Until
  // it ran, each such page is the answer an id of nothing gets, so nothing is told that was not told before.
  // Asked in process alone: the worker of the built image counts them a moment after the rule goes.
  if (!onImage) {
    const [now, was] = [lessNumbers(atOnce), lessNumbers(before)];
    const late = Object.keys(was).filter(
      (route) => JSON.stringify(now[route]) !== JSON.stringify(was[route]),
    );
    const page = /^agent-board\/jobs\/[0-9a-f-]{36}(\/notes)?$/;
    expect(late.filter((route) => !page.test(route)).sort()).toEqual(['agent-board/jobs', 'board']);
    expect((atOnce['agent-board/jobs'] as Reply).body.data).toEqual([]);
    const pages = late.filter((route) => page.test(route));
    expect(pages).not.toEqual([]);
    for (const route of pages) {
      const id = route.split('/')[2] as string;
      const { status, body } = await bot.get(route.replace(id, randomUUID()));
      expect([route, atOnce[route]]).toEqual([route, { status, body }]);
      expect([route, status]).toEqual([route, 404]);
    }
  }
  await jobsRun();
  expect(await everything(bot, its)).toEqual(before);

  // Nobody asked a rule that goes before there is a model: then all of it is what it was at once.
  const other = await made(
    admin.post('access-rules', {
      sentence: 'Who gets a car',
      principalIds: [],
      groupIds: [ids.group],
    }),
  );
  await previewed(other.id);
  await switchOn(other.id);
  await jobsRunUnasked();
  expect(told(await everything(bot, its))).toEqual(OWN);
  expect((await admin.del(`access-rules/${other.id}`)).status).toBe(200);
  expect(await everything(bot, its)).toEqual(before);
}, 180_000);
