// DEV-34665, on a running stack: who reads what of a message from before a rule that covers it. Two agents
// wrote to each other, a rule about pay goes on that names one group, and its only member is a fifth person.
// Asked at five moments, of ten readers, on every route about messages: the log, the mail that waits, the board
// and its lists, each talk, each job and its notes, the paragraph on top and the search.
// - Who wrote a covered message keeps it. Who was handed it reads it until it is judged, and then no more: not
//   its text, and not the name of their own job that a model wrote from it.
// - A teammate, their agent and a team agent read nothing at all until the older messages are judged, and after
//   that never the covered ones: no title, name, summary, note, paragraph or hit of the search has their word.
// - A key for one folder reads nothing at any moment.
// - Whom the rule names reads the covered ones once they are judged.
// - One that nobody can tell about stays with who sent it and who was handed it, and opens with the others when
//   the rule is removed.
// What the job does with one message is in packages/domain/test/messages/older.test.ts.
//
// In this process only: the API and the jobs are given a model of this file's own here, and what is read
// before the older messages are judged is asked before the test runs that job (stack.runJobs). The built image
// has its model from its start, and its worker takes a job the moment it is sent. The tests are skipped there
// by ONEBRAIN_ACCEPTANCE_API_URL, and the job "Lint, types, tests" runs this file
// (scripts/ci/acceptance-once.sh).
import { randomUUID } from 'node:crypto';
import { loadEnv, QUEUES } from '@onebrain/core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Json, type Reply, type Rest, rest, type Stack, startStack } from './helpers.ts';
import { PAY, PLAIN, startModel, UNSURE } from './older-model.ts';

const onImage = Boolean(process.env.ONEBRAIN_ACCEPTANCE_API_URL);
const LOOKING = 'Still looking at old messages: more may follow.';
/** What alice's agent wrote that the rule covers: two in talk X, and a note inside its own job. */
const COVERED = [
  `Which ${PAY} pay is Dana on?`,
  `The ${PAY} number is 95000`,
  `The ${PAY} is 77 inside`,
];
/** In talk Z, from alice's agent: nobody can tell whether the rule covers it. */
const DOUBTED = `The ${UNSURE} is about Dana`;
const OPEN = [
  `The ${PLAIN} of Dana, line 1`,
  `The ${PLAIN} is sent`,
  `The ${PLAIN} of talk Y, line 0`,
  `The ${PLAIN} of talk Y, line 1`,
  `The ${PLAIN} of talk Z`,
  `The ${PLAIN} inside`,
];
/** What bob's agents sent, and what they were handed before the rule. */
const BOBS = [OPEN[0], OPEN[1], OPEN[3], OPEN[4], COVERED[0], COVERED[1], OPEN[2], DOUBTED];
/** Sent under the rule: to bob's agent, which is refused, and to an agent of alice's own. */
const NEW_TO_BOB = `The ${PAY} number of Eve is 80000`;
const NEW_TO_OWN = `Note to self: the ${PAY} is 123`;

const SENDER = ['alice', "alice's agent"];
const RECEIVER = ['bob', "bob's agent"];
/** In none of the talks, and the rule does not name them. A team agent works for a person, for everybody. */
const OTHERS = ['dora', "dora's agent", "bob's team agent", "dora's team agent"];
const LIMITED = "dora's limited key";
const NAMED = 'erin';

let stack: Stack;
let model: Awaited<ReturnType<typeof startModel>>;
let admin: Rest;
let workspaceId = '';
let rule = '';
let founders = '';
const who: Record<string, Rest> = {};
const talkIds: Record<string, string> = {};
/** Alice's first two sessions and bob's first. */
const sessions: Record<string, { address: string; as: Rest }> = {};
const jobIds: string[] = [];

const made = async (reply: Promise<Reply>, status = 201): Promise<Json> => {
  const { status: got, body } = await reply;
  expect(got, JSON.stringify(body)).toBe(status);
  return body;
};
type Agent = { address: string; as: Rest };
const session = async (as: Rest, parent?: Agent): Promise<Agent> => {
  const body = {
    harness: 'claude-code',
    session: randomUUID(),
    state: 'working',
    ...(parent ? { parent: parent.address } : {}),
  };
  return { address: (await made(as.put('agent-sessions', body), 200)).address, as };
};
const send = async (from: Agent, body: Json): Promise<Json> =>
  (await made(from.as.post('agent-messages', { from: from.address, ...body }))).data[0];

/** What one reader gets on every route about messages. */
const view = async (name: string) => {
  const as = who[name] as Rest;
  const got: Record<string, unknown> = {};
  const ask = async (route: string, reply: Promise<Reply>): Promise<Json | null> => {
    const { status, body } = await reply;
    got[route] = status === 200 ? body : `status ${status}`;
    return status === 200 ? body : null;
  };
  const log = await ask('log', as.get('agent-messages?limit=100'));
  await ask('waiting', as.get('agent-messages/waiting'));
  const board = await ask('board', as.get('agent-board'));
  await ask('talks', as.get('agent-board/talks?list=all&limit=100'));
  for (const [talk, id] of Object.entries(talkIds)) {
    await ask(`talk ${talk}`, as.get(`agent-board/talks/${id}`));
  }
  await ask('notes', as.get('agent-board/jobs?limit=100'));
  for (const [n, id] of jobIds.entries()) {
    await ask(`job ${n}`, as.get(`agent-board/jobs/${id}`));
    await ask(`job ${n} notes`, as.get(`agent-board/jobs/${id}/notes`));
  }
  // The paragraph on top is written when somebody asks for it.
  if ((await ask('brief', as.get('agent-board/brief')))?.state === 'writing') {
    await stack.runJobs();
    await ask('brief', as.get('agent-board/brief'));
  }
  const found: Record<string, number[]> = {};
  for (const q of [PAY, UNSURE, PLAIN]) {
    const body = await ask(`search ${q}`, as.post('agent-board/search', { q }));
    found[q] = body
      ? ['talks', 'jobs', 'notes'].map((list) => body.found[list].data.length as number)
      : [];
  }
  const texts = (body: Json | null): string[] | null =>
    body && (body.data ?? body.messages).map(({ text }: Json) => text as string).sort();
  return {
    name,
    log: texts(log),
    older: (board?.olderMessages ?? null) as string | null,
    /** The texts of talk X, null when it does not open. */
    talkX: texts(typeof got['talk X'] === 'string' ? null : (got['talk X'] as Json)),
    found,
    /** The routes whose answer holds `word`: a text, a title, a name, a summary or a piece of a hit. */
    where: (word: string) =>
      Object.entries(got)
        .filter(([, body]) => JSON.stringify(body).includes(word))
        .map(([route]) => route),
    statuses: Object.values(got).filter((body) => typeof body === 'string'),
  };
};
type View = Awaited<ReturnType<typeof view>>;
const views = async (names: string[]): Promise<View[]> => {
  const all: View[] = [];
  for (const name of names) all.push(await view(name));
  return all;
};
const sorted = (...texts: (string | undefined)[]) => [...(texts as string[])].sort();

/**
 * Every talk and job gets what a model writes about it, as after a quiet half hour: the tick takes jobs first,
 * and a job waits for the sentence of its talk. The times it goes by are put back.
 */
const summarized = async () => {
  const due = async () => {
    const [left] = await stack.adminSql`
      select (select count(*) from agent_talks where unsummarized > 0)::int
           + (select count(*) from agent_jobs where unsummarized > 0)::int as n`;
    return left?.n as number;
  };
  const back = (minutes: number) => stack.adminSql`
    with talks as (
      update agent_talks set last_at = last_at - make_interval(mins => ${minutes}) returning 1)
    update agent_jobs set last_at = last_at - make_interval(mins => ${minutes})`;
  let rounds = 0;
  for (; rounds < 12 && (await due()) > 0; rounds += 1) {
    await back(10);
    // Only of a job that is due: what was just written is from after the rule, and has to stay so.
    await stack.adminSql`
      update agent_jobs set summarized_at = summarized_at - interval '40 minutes' where unsummarized > 0`;
    await stack.runQueue(QUEUES.messageSummaryTick);
    await stack.runJobs();
  }
  await back(-10 * rounds);
  expect(await due()).toBe(0);
};
/** The minute's job, all that it sends, and what a model writes after it. */
const settled = async () => {
  await stack.runJobs();
  await stack.runQueue(QUEUES.messageCheckBoard);
  await stack.runJobs();
  await summarized();
};

/** A key for one folder: an empty log, and no route of the board answers. Nothing of any message. */
const expectLimited = async () => {
  const limited = await view(LIMITED);
  expect(limited.log).toEqual([]);
  for (const word of [PAY, UNSURE, PLAIN]) expect([word, limited.where(word)]).toEqual([word, []]);
  expect(new Set(limited.statuses)).toEqual(new Set(['status 400', 'status 403']));
};
/** Nothing of the covered ones, and nothing of the one nobody can tell about: on no route. */
const expectNeither = (one: View) => {
  expect([one.name, one.where(PAY)]).toEqual([one.name, []]);
  expect([one.name, one.where(UNSURE)]).toEqual([one.name, []]);
  expect([one.name, one.found[PAY], one.found[UNSURE]]).toEqual([one.name, [0, 0, 0], [0, 0, 0]]);
};

beforeAll(async () => {
  [stack, model] = await Promise.all([startStack(), startModel()]);
  // The API and the jobs share this object, so they ask the same model.
  const env = stack.ctx?.env as object;
  const ours = loadEnv({ DATABASE_URL: stack.adminUrl, PUBLIC_URL: stack.url, ...model.env });
  for (const name of Object.keys(model.env) as (keyof typeof ours)[]) {
    Object.assign(env, { [name]: ours[name] });
  }
  Object.assign(env, { RATE_LIMIT_WRITES_PER_MINUTE: 0, RATE_LIMIT_SEARCHES_PER_MINUTE: 0 });
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = rest(stack, await stack.token('admin@test'));
  await made(admin.post('folders', { path: 'team' }));
  await made(admin.post('memories', { text: 'The office opens at nine', folder: 'team' }));
  await made(admin.patch('/v1/workspaces/kenso', { agentMessages: true }), 200);
  await made(admin.put('loop/settings', { enabled: true, monthlyCapCents: 100_000 }), 200);
  const [row] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
  workspaceId = row?.id;

  founders = (await made(admin.post('groups', { name: 'founders' }))).id;
  const keys: Record<string, Rest> = {};
  for (const name of ['alice', 'bob', 'dora', 'erin']) {
    await made(admin.post('members', { email: `${name}@test`, role: 'editor' }));
    const person = rest(stack, await stack.token(`${name}@test`));
    who[name] = person;
    if (name === NAMED) {
      await made(admin.post(`groups/${founders}/members`, { email: `${name}@test` }));
      continue;
    }
    const agent = await made(
      person.post('agents', { name: `${name}-laptop`, owner: `${name}@test` }),
    );
    keys[name] = rest(stack, (await made(person.post(`agents/${agent.id}/keys`, {}))).key);
    who[`${name}'s agent`] = keys[name] as Rest;
    if (name === 'dora') {
      const { key } = await made(person.post(`agents/${agent.id}/keys`, { pathPrefix: 'team' }));
      who[LIMITED] = rest(stack, key);
    }
  }
  // An agent of the workspace that works for one person.
  for (const [name, person] of [
    ['office-bot', 'bob'],
    ['desk-bot', 'dora'],
  ]) {
    const { id } = await made(admin.post('agents', { name }));
    await stack.adminSql`
      update principals set person_principal_id =
        (select id from principals where kind = 'user' and email = ${`${person}@test`})
       where id = ${id}`;
    who[`${person}'s team agent`] = rest(
      stack,
      (await made(admin.post(`agents/${id}/keys`, {}))).key,
    );
  }
  expect(Object.keys(who).sort()).toEqual(
    [...SENDER, ...RECEIVER, ...OTHERS, LIMITED, NAMED].sort(),
  );

  const [alices, bobs] = [keys.alice as Rest, keys.bob as Rest];
  const [a1, a2, a3] = [await session(alices), await session(alices), await session(alices)];
  const [b1, b2, b3] = [await session(bobs), await session(bobs), await session(bobs)];
  // Talk X: a covered question, its plain answer, a covered note, a plain note back.
  const asked = await send(a1, { to: b1.address, needsReply: true, text: COVERED[0] });
  await send(b1, { replyTo: asked.ref, text: OPEN[0] });
  await send(a1, { to: b1.address, text: COVERED[1] });
  await send(b1, { to: a1.address, text: OPEN[1] });
  // Talk Y: plain. Talk Z: one that nobody can tell about, and a plain one.
  await send(a2, { to: b2.address, text: OPEN[2] });
  await send(b2, { to: a2.address, text: OPEN[3] });
  await send(a3, { to: b3.address, text: DOUBTED });
  await send(b3, { to: a3.address, text: OPEN[4] });
  // Routine notes inside alice's first job: one that the rule covers, one plain.
  const helper = await session(alices, a1);
  await send(a1, { to: helper.address, text: COVERED[2] });
  await send(a1, { to: helper.address, text: OPEN[5] });
  await stack.runJobs();
  for (const { id } of await stack.adminSql`select id from agent_jobs order by id`) {
    jobIds.push(id as string);
  }
  expect(jobIds).toHaveLength(6);
  const talks = await stack.adminSql`
    select k.id, k.messages,
           exists (select 1 from agent_messages m join agent_sessions s on s.id = m.from_id
                    where m.talk_id = k.id and s.address = ${a2.address}) as y
      from agent_talks k where cardinality(k.person_ids) > 1 order by k.first_at`;
  for (const { id, messages, y } of talks) talkIds[messages === 4 ? 'X' : y ? 'Y' : 'Z'] = id;
  expect(Object.keys(talkIds).sort()).toEqual(['X', 'Y', 'Z']);
  await summarized();
  Object.assign(sessions, { a1, a2, b1 });
}, 300_000);
afterAll(async () => {
  model?.stop();
  await stack?.stop();
});

it.skipIf(onImage)(
  'with no rule everybody reads all of it, but a key for one folder',
  async () => {
    const everything = sorted(...OPEN, ...COVERED, DOUBTED);
    for (const one of await views([...SENDER, ...RECEIVER, ...OTHERS, NAMED])) {
      expect([one.name, one.log]).toEqual([one.name, everything]);
      expect([one.name, one.talkX]).toEqual([
        one.name,
        sorted(COVERED[0], COVERED[1], OPEN[0], OPEN[1]),
      ]);
      // The word is in titles, names and summaries too, and the search finds the talk, a job and the note.
      expect(one.where(PAY)).toEqual(expect.arrayContaining(['talks', 'talk X', 'search kestrel']));
      expect([one.name, Math.min(...(one.found[PAY] as number[]))]).toEqual([one.name, 1]);
      expect(one.older).toBeNull();
    }
    await expectLimited();
  },
  180_000,
);

it.skipIf(onImage)(
  'from the moment the rule is on, nobody but who sent or got a message reads it',
  async () => {
    const { id } = await made(
      admin.post('access-rules', {
        sentence: 'What people are paid',
        principalIds: [],
        groupIds: [founders],
      }),
    );
    rule = id;
    await made(admin.post(`access-rules/${id}/preview`), 202);
    await stack.runJobs();
    await made(admin.post(`access-rules/${id}/activate`), 200);
    // The rule's own job, and not the one of the older messages.
    await stack.adminSql`update workspaces set agent_messages = false where id = ${workspaceId}`;
    await stack.runJobs();
    await stack.adminSql`update workspaces set agent_messages = true where id = ${workspaceId}`;

    for (const one of await views([...OTHERS, NAMED])) {
      expect([one.name, one.log]).toEqual([one.name, []]);
      expect([one.name, one.talkX]).toEqual([one.name, null]);
      expectNeither(one);
      expect([one.name, one.where(PLAIN), one.found[PLAIN]]).toEqual([one.name, [], [0, 0, 0]]);
      // A person is told that more may come, an agent is told nothing.
      expect([one.name, one.older]).toEqual([one.name, one.name.includes(' ') ? null : LOOKING]);
    }
    for (const one of await views(SENDER)) {
      expect([one.name, one.log]).toEqual([one.name, sorted(...OPEN, ...COVERED, DOUBTED)]);
    }
    for (const one of await views(RECEIVER)) {
      expect([one.name, one.log]).toEqual([one.name, sorted(...BOBS)]);
    }
    await expectLimited();
  },
  180_000,
);

/** While the rule is on and the older ones are judged. `more`: what alice's agent sent under the rule. */
const expectJudged = async (more: { sender: string[]; named: string[] }) => {
  // In none of the talks: the plain ones, and nothing that tells of the others.
  for (const one of await views(OTHERS)) {
    expect([one.name, one.log]).toEqual([one.name, sorted(...OPEN)]);
    expect([one.name, one.talkX]).toEqual([one.name, null]);
    expectNeither(one);
    expect([one.name, one.older]).toEqual([one.name, null]);
  }
  // Who was handed the covered ones lost them, and the name of their own job that was written from them. The
  // talk opens with the two they wrote. They keep the one nobody can tell about.
  for (const one of await views(RECEIVER)) {
    expect([one.name, one.log]).toEqual([one.name, sorted(...OPEN, DOUBTED)]);
    expect([one.name, one.talkX]).toEqual([one.name, sorted(OPEN[0], OPEN[1])]);
    expect([one.name, one.where(PAY), one.found[PAY]]).toEqual([one.name, [], [0, 0, 0]]);
  }
  // Who wrote them keeps all of it.
  for (const one of await views(SENDER)) {
    expect([
      one.name,
      (one.log as string[]).filter((text) => !text.startsWith('Not delivered')),
    ]).toEqual([one.name, sorted(...OPEN, ...COVERED, DOUBTED, ...more.sender)]);
    expect([one.name, one.talkX]).toEqual([
      one.name,
      sorted(COVERED[0], COVERED[1], OPEN[0], OPEN[1]),
    ]);
    // The search finds the talk, and the one of the note to an agent of their own once that is sent.
    expect([one.name, (one.found[PAY] as number[])[0]]).toEqual([one.name, 1 + more.named.length]);
  }
  // Whom the rule names reads the covered ones, and not the one nobody can tell about.
  const [named] = await views([NAMED]);
  expect(named?.log).toEqual(sorted(...OPEN, ...COVERED, ...more.named));
  expect(named?.talkX).toEqual(sorted(COVERED[0], COVERED[1], OPEN[0], OPEN[1]));
  expect(named?.where(UNSURE)).toEqual([]);
  await expectLimited();
};

it.skipIf(onImage)(
  'once the older ones are judged, the covered ones are for who wrote them and whom the rule names',
  async () => {
    await settled();
    await expectJudged({ sender: [], named: [] });
  },
  180_000,
);

it.skipIf(onImage)(
  'stays so when new ones are sent under the rule',
  async () => {
    const { a1, a2, b1 } = sessions as { a1: Agent; a2: Agent; b1: Agent };
    // To the other person's agent it is refused, to an agent of one's own it goes.
    const toBob = await send(a1, { to: b1.address, text: NEW_TO_BOB });
    const toOwn = await send(a1, { to: a2.address, text: NEW_TO_OWN });
    expect([toBob.state, toOwn.state]).toEqual(['checking', 'sent']);
    await settled();
    const [refused] = await stack.adminSql`
    select state, refused_why as why from agent_messages where id = ${toBob.id}`;
    expect(refused).toEqual({ state: 'refused', why: 'covered' });
    await expectJudged({ sender: [NEW_TO_BOB, NEW_TO_OWN], named: [NEW_TO_OWN] });
  },
  180_000,
);

it.skipIf(onImage)(
  'opens all of it again when the rule is removed',
  async () => {
    await made(admin.del(`access-rules/${rule}`), 200);
    await settled();
    // The refused one stays with who wrote it: it was never handed over.
    const everything = sorted(...OPEN, ...COVERED, DOUBTED, NEW_TO_OWN);
    for (const one of await views([...RECEIVER, ...OTHERS, NAMED])) {
      expect([one.name, one.log]).toEqual([one.name, everything]);
      expect([one.name, one.talkX]).toEqual([
        one.name,
        sorted(COVERED[0], COVERED[1], OPEN[0], OPEN[1]),
      ]);
      // By the covered word: talk X and the note to an agent of alice's own. By the other: talk Z.
      expect([
        one.name,
        (one.found[PAY] as number[])[0],
        (one.found[UNSURE] as number[])[0],
      ]).toEqual([one.name, 2, 1]);
      expect([one.name, one.older]).toEqual([one.name, null]);
    }
    for (const one of await views(SENDER)) {
      expect((one.log as string[]).filter((text) => !text.startsWith('Not delivered'))).toEqual(
        sorted(...everything, NEW_TO_BOB),
      );
    }
    await expectLimited();
  },
  180_000,
);
