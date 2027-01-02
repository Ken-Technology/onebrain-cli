// DEV-33773, on a running stack: a team agent's own job with a session of another key of its person in
// it. Such a session in a folder its person marked private is not there for the agent
// (99-private-team-agent.test.ts), and neither is anything its work leaves behind in that job's row: no
// page that appears with it, and no count of the messages a summary was made from. A private session
// takes its orchestrator among its person's own agents alone, so a team agent's sub-agent in a private
// folder keeps the one it has, and a session of its person's own agent gets none of the agent's.
import { randomUUID } from 'node:crypto';
import { QUEUES } from '@onebrain/core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Json, type Reply, type Rest, rest, type Stack, startStack } from './helpers.ts';

let stack: Stack;
let admin: Rest;
let bob: Rest; // the person of the team agent
const agents: Record<string, Rest> = {};
type Agent = { address: string; orchestrator: string | null; as: Rest; client: string };

const made = async (reply: Promise<Reply>, status = 201): Promise<Json> => {
  const { status: got, body } = await reply;
  expect(got, JSON.stringify(body)).toBe(status);
  return body;
};
const session = async (name: string, input: Json = {}): Promise<Agent> => {
  const as = agents[name] as Rest;
  const client = randomUUID();
  const body = { harness: 'claude-code', session: client, state: 'working', ...input };
  const { address, orchestrator } = await made(as.put('agent-sessions', body), 200);
  return { address, orchestrator, as, client };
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
const send = async (from: Agent, to: string, text: string) => {
  const { status, body } = await from.as.post('agent-messages', { from: from.address, to, text });
  return { status, body };
};
const sent = async (from: Agent, to: Agent, text: string) =>
  expect((await send(from, to.address, text)).status).toBe(201);
/** The session's id, which is its job's too when nobody is above it, and the job it is in. */
const rowOf = async ({ address }: Agent): Promise<{ id: string; job: string }> => {
  const [row] = await stack.adminSql`
    select id, coalesce(job_id, root_id) as job from agent_sessions where address = ${address}`;
  return row as { id: string; job: string };
};
type Answer = Pick<Reply, 'status' | 'body'>;
/** Every answer about one job that somebody gets, by its route. */
const about = async (as: Rest, job: string): Promise<Record<string, Answer>> => {
  const got: Record<string, Answer> = {};
  for (const path of [
    `agent-board/jobs/${job}`,
    `agent-board/jobs/${job}/notes`,
    `agent-board/talks?job=${job}`,
    'agent-board/jobs',
    'agent-board/talks?list=all',
  ]) {
    const { status, body } = await as.get(path);
    got[path] = { status, body };
  }
  return got;
};
/** Every summary that is due is written. One answer fits a talk, a job and the paragraph on top. */
const summarized = async (label: string) => {
  const answer = {
    ...{ label, title: 'Outcome', now: 'Done', summary: 'Summary' },
    ...{
      detail: 'The zebra crossed',
      state: 'settled',
      messages: [],
      unanswered: [],
    },
    ...{ question: null, options: [], text: '[Paragraph](T1)' },
  };
  await stack.model.script(Array.from({ length: 200 }, () => ({ answer })));
  for (let round = 0; round < 2; round += 1) {
    await stack.runQueue(QUEUES.messageSummaryTick);
    await stack.runJobs();
  }
  await stack.model.script([]);
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = rest(stack, await stack.token('admin@test'));
  // Bob has two agents of his own, and Alice one: hers is the stranger's.
  for (const [name, keys] of [
    ['alice', ['alice']],
    ['bob', ['laptop', 'desk']],
  ] as const) {
    await made(admin.post('members', { email: `${name}@test`, role: 'editor' }));
    const person = rest(stack, await stack.token(`${name}@test`));
    if (name === 'bob') bob = person;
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
        agents.folder = rest(stack, one);
      }
    }
  }
  const { id } = await made(admin.post('agents', { name: 'office-bot' }));
  // An admin picks the person on the admin page: no route does.
  await stack.adminSql`
    update principals set person_principal_id =
           (select id from principals where kind = 'user' and email = 'bob@test')
     where id = ${id}`;
  agents.bot = rest(stack, (await made(admin.post(`agents/${id}/keys`, {}))).key);
  await made(admin.post('folders', { path: 'team' }));
  await made(admin.post('memories', { text: 'The office opens at nine', folder: 'team' }));
  await made(admin.put('loop/settings', { enabled: true, monthlyCapCents: 1_000 }), 200);
  await made(admin.patch('/v1/workspaces/kenso', { agentMessages: true }), 200);
  await stack.runJobs();
}, 120_000);
afterAll(() => stack?.stop());

it('gives a private session no team agent’s session as its orchestrator, so its work makes no page of that one’s job', async () => {
  const open = await session('laptop', { task: 'Count the stock' });
  const other = await session('desk', { task: 'Sort the mail' });
  // A session of the team agent that nobody wrote to yet: its job has no page.
  const solo = await session('bot', { task: 'Open the office' });
  const { id: job } = await rowOf(solo);
  const nothing = await about(agents.bot as Rest, job);
  expect(nothing[`agent-board/jobs/${job}`]?.status).toBe(404);
  const strangers = await about(agents.alice as Rest, job);

  // One in a private folder, and one of a key for one folder, name it as their orchestrator: neither
  // gets it, as neither could write to it. Each starts a job of its own.
  const shy = await session('laptop', {
    private: true,
    parent: solo.address,
    task: 'Hide the quokka',
  });
  const narrow = await session('folder', { parent: solo.address, task: 'File the walrus' });
  for (const one of [shy, narrow]) {
    expect(one.orchestrator).toBeNull();
    const row = await rowOf(one);
    expect([row.job, row.job === job]).toEqual([row.id, false]);
    expect((await send(one, 'orchestrator', 'Is the ibis in?')).status).toBe(404);
  }
  await sent(shy, open, 'The ocelot is in the vault');
  await sent(shy, other, 'I counted the iguana');
  await sent(narrow, open, 'The narwhal waits');
  // Named once more by a session that is there already: it takes none then either.
  await made(
    shy.as.put('agent-sessions', {
      harness: 'claude-code',
      session: shy.client,
      state: 'working',
      parent: solo.address,
    }),
    200,
  );
  expect((await rowOf(shy)).job).not.toBe(job);
  await sent(shy, open, 'The puffin is fed');
  // Nothing about the team agent's job changed, for it and for a stranger's agent: no page still.
  expect(await about(agents.bot as Rest, job)).toEqual(nothing);
  expect(await about(agents.alice as Rest, job)).toEqual(strangers);

  // A private session takes one of its person's own agents as before: another key of that person.
  const lead = await session('desk', { task: 'Lead the herd' });
  const hand = await session('laptop', { private: true, parent: lead.address, task: 'Carry it' });
  expect(hand.orchestrator).toBe(lead.address);
  expect((await rowOf(hand)).job).toBe((await rowOf(lead)).id);
  expect((await send(hand, 'orchestrator', 'Water is carried')).status).toBe(201);

  // A sub-agent of the team agent that works in a private folder has the agent's own key: it keeps its
  // orchestrator, writes to it, and is in its job. Under its person's own agent it is too: that person's
  // agents are own to every session of theirs.
  const cub = await session('bot', { private: true, parent: solo.address, task: 'Guard it' });
  expect(cub.orchestrator).toBe(solo.address);
  expect((await rowOf(cub)).job).toBe(job);
  expect((await send(cub, 'orchestrator', 'The magpie is safe')).status).toBe(201);
  expect((await send(solo, 'sub-agents', 'Keep it so')).status).toBe(201);
  const pup = await session('bot', { private: true, parent: lead.address, task: 'Stack the hay' });
  expect(pup.orchestrator).toBe(lead.address);
  expect((await send(pup, 'orchestrator', 'Hay is stacked')).status).toBe(201);
  // One that is open takes the team agent's session as before.
  const kid = await session('laptop', { parent: solo.address, task: 'Walk the yak' });
  expect(kid.orchestrator).toBe(solo.address);
  expect((await rowOf(kid)).job).toBe(job);
}, 240_000);

it('tells a team agent no count of the messages a summary of its own job was made from, hidden ones too', async () => {
  const open = await session('laptop', { task: 'Count the stock' });
  // A job the team agent started, with a session of Bob's laptop in it.
  const den = await session('bot', { task: 'Open the den' });
  const kid = await session('laptop', { parent: den.address, task: 'Walk the yak' });
  const { id: job } = await rowOf(den);
  await sent(kid, open, 'The emu is walked');
  await sent(kid, den, 'A vole for the den');
  const page = async (who: Rest) => (await made(who.get(`agent-board/jobs/${job}`), 200)) as Json;

  // While everybody may read all of it, the number is the one everybody gets.
  await stack.adminSql`update agent_talks set last_at = last_at - interval '3 minutes'`;
  await summarized('Wombat');
  const before = await page(agents.bot as Rest);
  expect([before.job.label, before.summaryMessages, before.messages]).toEqual(['Wombat', 2, 2]);
  expect((await page(agents.alice as Rest)).summaryMessages).toBe(2);

  // The session of the other key turns private. What is written about the job from now on is for the
  // agent's key and its person: it rests on what the key sent or was handed, and the count that is
  // stored with it is of every message in the job.
  await turnPrivate(kid);
  expect((await page(agents.bot as Rest)).summaryMessages).toBeNull();
  await summarized('Numbat');
  const own = await about(agents.bot as Rest, job);
  const pageOf = (answers: Record<string, Answer>) => answers[`agent-board/jobs/${job}`]?.body;
  expect([pageOf(own).job.label, pageOf(own).summaryMessages]).toEqual(['Numbat', null]);
  const persons = await page(bob);
  expect([persons.job.label, persons.summaryMessages, persons.messages]).toEqual(['Numbat', 2, 2]);

  // Three more that it may not read, and the summary is written once more: not one answer about its
  // job changes for the agent, and its person and their own agents read the new count.
  for (const text of ['The lemur hides', 'So does the gecko', 'And the tapir']) {
    await sent(kid, open, text);
  }
  // A job is due again half an hour after its last summary, and waits for the sentence of a talk of
  // it that just went on, which is due once it was quiet for 2 minutes: the one talk the agent reads
  // nothing of, so no time that it is shown moves here.
  await stack.adminSql`
    update agent_jobs set summarized_at = summarized_at - interval '31 minutes' where id = ${job}`;
  await stack.adminSql`
    update agent_talks set last_at = last_at - interval '3 minutes'
     where id in (select m.talk_id from agent_messages m where m.from_id = ${(await rowOf(kid)).id})`;
  await summarized('Numbat');
  const [stored] = await stack.adminSql`
    select messages, summary_messages as told from agent_jobs where id = ${job}`;
  expect(stored).toMatchObject({ messages: 5, told: 5 });
  expect(await about(agents.bot as Rest, job)).toEqual(own);
  for (const who of [bob, agents.laptop as Rest, agents.desk as Rest]) {
    const theirs = await page(who);
    expect([theirs.summaryMessages, theirs.messages]).toEqual([5, 5]);
  }
  // A stranger's agent has no page of it: nothing in it is for everybody any more.
  expect((await (agents.alice as Rest).get(`agent-board/jobs/${job}`)).status).toBe(404);
}, 240_000);
