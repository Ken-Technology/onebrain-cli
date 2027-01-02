// DEV-33588, on a running stack: an admin switches an access rule on through its route, in a workspace
// whose agents wrote to each other before. Nobody judged those messages by the rule, so from that answer
// on they show to nobody outside of their talk, in no list, count, search or log, also not to somebody the
// rule admits, for as long as there is no model to ask. Who is in a talk keeps what they sent and got. Once
// the model said that the rule covers none of them, all of it is there again, with the rule on
// (DEV-34665; 2,000 messages, and some it covers: 99-access-rule-older.test.ts).
// What the rule does to a memory is in 99-access-rule-switch.test.ts, and what a message costs or says
// while a rule is on in packages/domain/test/messages/allowed.test.ts.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Json, type Reply, type Rest, rest, type Stack, startStack } from './helpers.ts';

let stack: Stack;
let admin: Rest; // the rule admits this one, who is in no talk
let dora: Rest; // a member who is in no talk
let carol: Rest; // in one talk with Alice, and in none with Bob
const agents: Record<string, Rest> = {};
let groupId = '';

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

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = rest(stack, await stack.token('admin@test'));
  groupId = (await made(admin.post('groups', { name: 'finance' }))).id;
  await made(admin.post(`groups/${groupId}/members`, { email: 'admin@test' }));
  for (const name of ['alice', 'bob', 'carol', 'dora']) {
    await made(admin.post('members', { email: `${name}@test`, role: 'editor' }));
    const person = rest(stack, await stack.token(`${name}@test`));
    if (name === 'dora') dora = person;
    if (name === 'carol') carol = person;
    const agent = await made(
      person.post('agents', { name: `${name}-laptop`, owner: `${name}@test` }),
    );
    const { key } = await made(person.post(`agents/${agent.id}/keys`, {}));
    agents[name] = rest(stack, key);
  }
  await made(admin.post('folders', { path: 'team' }));
  await made(admin.post('memories', { text: 'The office opens at nine', folder: 'team' }));
  await made(admin.put('loop/settings', { enabled: true, monthlyCapCents: 1_000 }), 200);
  await made(admin.patch('/v1/workspaces/kenso', { agentMessages: true }), 200);
  await stack.runJobs();
}, 120_000);
afterAll(() => stack?.stop());

it('hides what agents wrote before from everybody outside of a talk, until it is judged', async () => {
  const [a, b, c] = [await session('alice'), await session('bob'), await session('carol')];
  const helper = await session('alice', { parent: a.address });
  // Four words, each in one message alone: a talk of two, one of three, and a note inside of a job.
  const words = ['quokka', 'walrus', 'ocelot', 'iguana'];
  const asked = await send(a, b, 'Which quokka do we pay?', { needsReply: true });
  await made(
    b.as.post('agent-messages', { from: b.address, replyTo: asked.ref, text: 'The walrus.' }),
  );
  for (const to of [b, c]) await send(a, to, 'The ocelot is paid on Monday');
  await send(helper, a, 'I found the iguana');

  const board = (await made(dora.get('agent-board/talks'), 200)) as Json;
  const talks = (board.data as Json[]).map(({ id }) => id as string);
  expect(talks).toHaveLength(2);
  const jobs = (board.jobs as Json[]).map(({ id }) => id as string);
  expect(jobs).toHaveLength(3);
  const lists = ['all', 'needs', 'waiting', 'between', 'inside', 'starred', 'done'];
  /** Every answer about messages that somebody gets, by its route. */
  const everything = async (who: Rest) => {
    const { since: _, ...first } = await made(who.get('agent-board'), 200);
    const got: Record<string, unknown> = { board: first };
    const ask = async (path: string) => {
      const { status, body } = await who.get(path);
      got[path] = { status, body };
    };
    await ask('agent-messages');
    for (const list of lists) await ask(`agent-board/talks?list=${list}`);
    for (const talk of talks) await ask(`agent-board/talks/${talk}`);
    await ask('agent-board/jobs');
    for (const job of jobs) {
      await ask(`agent-board/jobs/${job}`);
      await ask(`agent-board/jobs/${job}/notes`);
      await ask(`agent-board/talks?job=${job}`);
    }
    for (const q of [...words, 'monday']) {
      got[`search ${q}`] = await made(who.post('agent-board/search', { q }), 200);
    }
    return got;
  };
  const told = (answers: Record<string, unknown>) => {
    // Not by a search, which answers with the word it was asked for.
    const text = JSON.stringify(
      Object.entries(answers).filter(([route]) => !route.startsWith('search')),
    );
    return words.filter((word) => text.includes(word));
  };
  const outside: [string, Rest][] = [
    ['dora', dora],
    ['the admin', admin],
    ['dora’s agent', agents.dora as Rest],
  ];
  const before = new Map<string, Record<string, unknown>>();
  for (const [name, who] of outside) {
    before.set(name, await everything(who));
    expect([name, told(before.get(name) as Record<string, unknown>)]).toEqual([name, words]);
  }
  const carols = await everything(carol);
  expect(told(carols)).toEqual(words);
  const own = { alice: await made(a.as.get('agent-messages'), 200) };
  expect(own.alice.data).toHaveLength(5);

  // A draft and its preview hide nothing yet.
  const { id } = await made(
    admin.post('access-rules', {
      sentence: 'What people are paid',
      principalIds: [],
      groupIds: [groupId],
    }),
  );
  await stack.model.script([
    { answer: { answers: [{ n: 1, rules: [], unsure: false }] } },
    { answer: { answers: [{ n: 1, rules: [], unsure: false }] } },
  ]);
  expect((await admin.post(`access-rules/${id}/preview`)).status).toBe(202);
  await stack.runJobs();
  expect((await admin.get(`access-rules/${id}/preview`)).body).toMatchObject({ canActivate: true });
  expect(await everything(dora)).toEqual(before.get('dora'));

  // Nobody to ask from here on, and before the rule is on: the image's worker runs the rule's jobs as they come,
  // and an answer left from the preview would open the newest message.
  const loop = (enabled: boolean) =>
    made(admin.put('loop/settings', { enabled, monthlyCapCents: 1_000 }), 200);
  await loop(false);
  const on = await admin.post(`access-rules/${id}/activate`);
  expect(on).toMatchObject({ status: 200, body: { state: 'active' } });
  const hidden = async (when: string) => {
    for (const [name, who] of outside) {
      const now = await everything(who);
      const text = JSON.stringify(Object.values(now));
      expect([when, name, told(now)]).toEqual([when, name, []]);
      // Nor that there is anything: no id of a talk or a job, no count, and 404 as for one that is not there.
      expect([when, name, [...talks, ...jobs].filter((one) => text.includes(one))]).toEqual([
        when,
        name,
        [],
      ]);
      expect(now['agent-messages']).toEqual({ status: 200, body: { data: [] } });
      for (const one of [...talks.map((t) => `talks/${t}`), ...jobs.map((j) => `jobs/${j}`)]) {
        const there = now[`agent-board/${one}`] as Reply;
        const none = await who.get(`agent-board/${one.split('/')[0]}/${randomUUID()}`);
        expect([one, there.status, there.body]).toEqual([one, 404, none.body]);
      }
      for (const word of [...words, 'monday']) {
        const { found } = now[`search ${word}`] as Json;
        expect([word, found.talks.data, found.jobs.data, found.notes.data]).toEqual([
          word,
          [],
          [],
          [],
        ]);
      }
    }
    // Carol keeps the copy that her agent got, and learns nothing of what Alice and Bob wrote alone.
    const hers = await everything(carol);
    expect([when, told(hers)]).toEqual([when, ['ocelot']]);
    // And who wrote and got them reads them as before.
    expect(await made(a.as.get('agent-messages'), 200)).toEqual(own.alice);
  };
  await hidden('at once');
  // With nobody to ask, neither the rule's own job nor the minute's opens one.
  await stack.runJobs();
  await stack.runQueue('message-check-board');
  await hidden('after the jobs');

  // The rule covers none of the five: they open to everybody, and the rule stays on. The answers are there before
  // the loop is, as the image's own minute may come between the two.
  const answers = [1, 2, 3, 4, 5].map((n) => ({ n, rules: [], unsure: false }));
  await stack.model.script([{ answer: { answers } }, { answer: { answers } }]);
  await loop(true);
  await stack.tick();
  await stack.runQueue('message-check-board');
  // But for one thing that no message tells: while a rule is on, the address of a job with no summary yet is
  // not its name to anybody but its own person.
  const underRule = (answers: unknown, others: [Agent, string][]) => {
    let text = JSON.stringify(answers);
    for (const [{ address }, name] of others) {
      expect(text).toContain(`"label":"${address}"`);
      text = text
        .replaceAll(`"label":"${address}"`, `"label":"A job of ${name}"`)
        .replaceAll(`"name":"${address} lead"`, `"name":"A job of ${name} lead"`);
    }
    return JSON.parse(text);
  };
  const [alices, bobs] = [[a, 'alice'] as [Agent, string], [b, 'bob'] as [Agent, string]];
  for (const [name, who] of outside) {
    const then = underRule(before.get(name), [alices, bobs, [c, 'carol']]);
    expect([name, await everything(who)]).toEqual([name, then]);
  }
  expect(await everything(carol)).toEqual(underRule(carols, [alices, bobs]));
  expect(await made(a.as.get('agent-messages'), 200)).toEqual(own.alice);

  expect((await admin.del(`access-rules/${id}`)).status).toBe(200);
  for (const [name, who] of outside) expect(await everything(who)).toEqual(before.get(name));
  expect(await everything(carol)).toEqual(carols);
  await stack.runJobs();
  await stack.runQueue('message-check-board');
  expect(await everything(dora)).toEqual(before.get('dora'));
}, 60_000);
