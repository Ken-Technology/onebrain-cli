// DEV-33773, on a running stack: what a team agent could still learn of its person's work that is not its
// own, and learns no more. The summary of a job of its own key is written from what the agent itself may
// read, also while an access rule is on, and one from before a new rule is not shown to it until it was
// written again, whatever made the job due meanwhile: a bad answer of the model, or a session beside it
// that turned private. What it is shown rests on the time the words were written at, which only their
// write sets (DEV-34938): so a busy job with a model that answers badly waits half an hour as any job, a
// quiet one is due once after a new rule and after a session of its own turned private, and what was
// written under the newest rule stays. A person's answer to a question of a private session that ended goes to no team
// agent above it, and to an own agent above that one. A talk between its person's agent and somebody
// else's session that turned private is not its own. And a job has a page for it only once something in
// it is open or of its own key.
// Who is one of a person's own agents is in 99-private-team-agent.test.ts.
import { randomUUID } from 'node:crypto';
import { QUEUES } from '@onebrain/core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Json, type Reply, type Rest, rest, type Stack, startStack } from './helpers.ts';

let stack: Stack;
let admin: Rest;
let bob: Rest; // the person of the team agent
let groupId = '';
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
const again = ({ as, client }: Agent, more: Json) =>
  made(
    as.put('agent-sessions', {
      harness: 'claude-code',
      session: client,
      state: 'working',
      ...more,
    }),
    200,
  );
const send = async (from: Agent, to: Agent, text: string, more: Json = {}): Promise<Json> =>
  (
    await made(
      from.as.post('agent-messages', { from: from.address, to: to.address, text, ...more }),
    )
  ).data[0];
/** The session's id, the job it is in, and the talks it wrote or got a message in. */
const rowOf = async ({ address }: Agent): Promise<{ id: string; job: string; talks: string[] }> => {
  const [row] = await stack.adminSql`
    select s.id, coalesce(s.job_id, s.root_id) as job,
           coalesce((select array_agg(distinct m.talk_id) from agent_messages m
                      where m.talk_id is not null and s.id in (m.from_id, m.to_id)), '{}') as talks
      from agent_sessions s where s.address = ${address}`;
  return row as { id: string; job: string; talks: string[] };
};
type Answer = Pick<Reply, 'status' | 'body'>;
/** Every answer about one job or talk that somebody gets, by its route, and what a search finds. */
const about = async (
  as: Rest,
  { job, talk, words = [] }: { job?: string; talk?: string; words?: string[] },
): Promise<Record<string, Answer>> => {
  const got: Record<string, Answer> = {};
  const paths = [
    ...(job
      ? [`agent-board/jobs/${job}`, `agent-board/jobs/${job}/notes`, `agent-board/talks?job=${job}`]
      : []),
    ...(talk ? [`agent-board/talks/${talk}`] : []),
    'agent-board/jobs',
    'agent-board/talks?list=all',
    'agent-messages',
  ];
  for (const path of paths) {
    const { status, body } = await as.get(path);
    got[path] = { status, body };
  }
  for (const q of words) {
    const { status, body } = await as.post('agent-board/search', { q });
    got[`search ${q}`] = { status, body };
  }
  return got;
};
/** Which of these words the answers tell. Not a search's, which says the word it was asked for. */
const told = (answers: Record<string, Answer>, words: string[]) => {
  const text = JSON.stringify(
    Object.entries(answers).filter(([route]) => !route.startsWith('search')),
  );
  return words.filter((word) => text.includes(word));
};
/** The words that a search finds something by. */
const found = (answers: Record<string, Answer>, words: string[]) =>
  words.filter((word) => {
    const { found: by } = (answers[`search ${word}`] as Answer).body as Json;
    return by.talks.data.length + by.jobs.data.length + by.notes.data.length > 0;
  });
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
/** A talk is due once it was quiet for 2 minutes. The first summary of a job is due at once. */
const quiet = () => stack.adminSql`update agent_talks set last_at = last_at - interval '3 minutes'`;
/**
 * Half an hour passes for a job that has a summary: it is due again half an hour after its last one.
 * The newest rule is as much older, and with it each time that is compared with a rule's: when the
 * words about a job or a talk were written, and when a row was judged. Moved alone, the job's time
 * went to before a rule that was seconds old, which no clock does, and the worker's step for words
 * from before a rule (`renewed` below) made the job due once more. No trigger sees it: nothing was
 * written. So a rule is out of its first half hour after this: a test about that half hour has the
 * first summary of its job written, which needs only `quiet`.
 */
const due = async (job: string) => {
  const passed = "interval '31 minutes'";
  await stack.adminSql.begin(async (tx) => {
    await tx.unsafe('set local session_replication_role = replica');
    // The order the worker beside this locks them in (agent_session_hidden): any other can deadlock.
    for (const table of ['agent_messages', 'agent_talks', 'agent_jobs']) {
      await tx.unsafe(`select id from ${table} order by id for no key update`);
    }
    await tx.unsafe(
      `update agent_jobs set summarized_at = summarized_at - ${passed} where id = $1`,
      [job],
    );
    await tx.unsafe(
      `update access_rules set activated_at = activated_at - ${passed} where state = 'active'`,
    );
    await tx.unsafe(`update agent_jobs set written_at = written_at - ${passed},
                                         access_checked_at = access_checked_at - ${passed}`);
    await tx.unsafe(`update agent_talks set summarized_at = summarized_at - ${passed},
                                          access_checked_at = access_checked_at - ${passed}`);
    for (const table of ['agent_messages', 'agent_talk_jobs', 'agent_message_words']) {
      await tx.unsafe(`update ${table} set access_checked_at = access_checked_at - ${passed}
                        where access_checked_at is not null`);
    }
  });
  await quiet();
};
/**
 * The worker's step for words from before the newest rule, which each job of a rule ends with, and the
 * board's check after it judged something (renewJobWords in summaries.ts). On a running worker it
 * comes at any moment, so a test calls it where it must find nothing. Answers how many jobs it took.
 */
const renewed = async (): Promise<number> => {
  const [workspace] =
    await stack.adminSql`select id::text as id from workspaces where slug = 'kenso'`;
  return stack.adminSql.begin(async (tx) => {
    await tx`select set_config('app.workspace_id', ${workspace?.id as string}, true)`;
    await tx`set local role onebrain_worker`;
    const [row] = await tx`select renew_agent_job_words((select agent_rules_since()), 500) as n`;
    return row?.n as number;
  });
};
/** What the model was given for the summary of the job with this task, each call's text. */
const readFor = async (task: string): Promise<string[]> =>
  (await stack.model.calls())
    .map(({ messages }) => messages.map(({ content }) => content).join('\n'))
    .filter((text) => text.includes(`<task>${task}</task>`));
/** A rule that an admin looked at and switched on. */
const ruleOn = async (sentence: string, replaces?: string): Promise<string> => {
  const { id } = await made(
    admin.post('access-rules', {
      sentence,
      principalIds: [],
      groupIds: [groupId],
      ...(replaces ? { replaces } : {}),
    }),
  );
  await stack.model.script([
    { answer: { answers: [{ n: 1, rules: [], unsure: false }] } },
    { answer: { answers: [{ n: 1, rules: [], unsure: false }] } },
  ]);
  expect((await admin.post(`access-rules/${id}/preview`)).status).toBe(202);
  await stack.runJobs();
  expect((await admin.get(`access-rules/${id}/preview`)).body).toMatchObject({ canActivate: true });
  expect(await admin.post(`access-rules/${id}/activate`)).toMatchObject({
    status: 200,
    body: { state: 'active' },
  });
  return id;
};
const waiting = async ({ as, address }: Agent) =>
  JSON.stringify((await made(as.get(`agent-messages/waiting?session=${address}`), 200)).data);
/** What a job's page tells of what a model wrote about it. */
const writtenOn = async (who: Rest, job: string) => {
  const page = await made(who.get(`agent-board/jobs/${job}`), 200);
  const { label, title, now } = page.job as Json;
  return { label, title, now, summary: (page.summary as Json[]).map(({ text }) => text).join('') };
};
/** What `summarized` has the model write about a job, and what a job is called while nothing is told. */
const modelWrote = (label: string) => ({
  label,
  title: 'Outcome',
  now: 'Done',
  summary: 'Summary',
});
const taskLine = (task: string) => ({ label: task, title: task, now: null, summary: '' });
/** Whether a search for this word finds the job. Other jobs of this file have the same name. */
const findsJob = async (who: Rest, job: string, q: string) =>
  JSON.stringify((await made(who.post('agent-board/search', { q }), 200)).found.jobs.data).includes(
    job,
  );
/** What somebody is shown of a job's summary, and whether they find the job by this word of it. */
const has = async (who: Rest, job: string, word: string) => ({
  ...(await writtenOn(who, job)),
  found: await findsJob(who, job, word),
});
/** One minute of the board's job: what is due is asked for, and written or not. */
const minute = async () => {
  await stack.runQueue(QUEUES.messageSummaryTick);
  await stack.runJobs();
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = rest(stack, await stack.token('admin@test'));
  groupId = (await made(admin.post('groups', { name: 'finance' }))).id;
  await made(admin.post(`groups/${groupId}/members`, { email: 'admin@test' }));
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

it('gives a job a page for a team agent only once something in it is open or of its own key', async () => {
  const bot = agents.bot as Rest;
  const open = await session('laptop', { task: 'Count the stock' });
  // A session of the team agent that nobody wrote to yet, and one of its person's own agent: no pages.
  const solo = await session('bot', { task: 'Open the office' });
  const lead = await session('desk', { task: 'Lead the herd' });
  const [{ job }, { job: leads }] = [await rowOf(solo), await rowOf(lead)];
  const nothing = [await about(bot, { job }), await about(bot, { job: leads })];
  expect(
    nothing.map((answers, i) => answers[`agent-board/jobs/${[job, leads][i]}`]?.status),
  ).toEqual([404, 404]);
  const strangers = await about(agents.alice as Rest, { job });

  // A session of another key of its person joins each job while it is open, turns private, and writes
  // then: to the team agent that is as if it wrote nothing, in its own job as in its person's.
  for (const above of [solo, lead]) {
    const kid = await session('laptop', { parent: above.address, task: 'Walk the yak' });
    expect((await rowOf(kid)).job).toBe((await rowOf(above)).id);
    await again(kid, { private: true });
    await send(kid, open, 'The ocelot is in the vault');
    await send(kid, open, 'So is the iguana');
  }
  expect([await about(bot, { job }), await about(bot, { job: leads })]).toEqual(nothing);
  expect(await about(agents.alice as Rest, { job })).toEqual(strangers);
  // Its person and their own agents have both pages, with both messages.
  for (const who of [bob, agents.laptop as Rest, agents.desk as Rest]) {
    for (const id of [job, leads]) {
      expect((await made(who.get(`agent-board/jobs/${id}`), 200)).messages).toBe(2);
    }
  }

  // What its own key sends gives its job a page, with that message and no count of the others.
  await send(solo, open, 'The otter is here');
  const mine = await made(bot.get(`agent-board/jobs/${job}`), 200);
  expect([
    mine.messages,
    told({ mine: { status: 200, body: mine } }, ['ocelot', 'iguana']),
  ]).toEqual([1, []]);
  // And what everybody may read gives its person's job one, as to anybody.
  await send(lead, open, 'The heron is counted');
  expect((await made(bot.get(`agent-board/jobs/${leads}`), 200)).messages).toBe(1);
  expect((await made((agents.alice as Rest).get(`agent-board/jobs/${leads}`), 200)).messages).toBe(
    1,
  );
}, 240_000);

it('sends a person’s answer for a private session that ended to no team agent above it', async () => {
  const bot = agents.bot as Rest;
  const other = await session('desk', { task: 'Sort the mail' });
  const den = await session('bot', { task: 'Open the den' });
  const safe = await session('desk', { private: true, task: 'Guard the vault' });
  // Three sessions of Bob's laptop under the team agent's: two stay open, one turns private.
  const [plain, shy, frank] = [
    await session('laptop', { parent: den.address, task: 'Walk the yak' }),
    await session('laptop', { parent: den.address, task: 'Hide the quokka' }),
    await session('laptop', { parent: den.address, task: 'Feed the ibis' }),
  ];
  await again(shy, { private: true });
  const log = async () => JSON.stringify((await made(bot.get('agent-messages'), 200)).data);
  const answer = async (from: Agent, to: Agent, question: string, text: string) => {
    await send(from, to, question, { needsReply: true });
    const [talk] = (await rowOf(from)).talks;
    await again(from, { state: 'ended' });
    return made(bob.post(`agent-board/talks/${talk}/answer`, { text }));
  };
  const settled = async (from: Agent) => {
    const [question] = await stack.adminSql`
      select answered_at is not null as answered from agent_messages
       where kind = 'question' and from_id = ${(await rowOf(from)).id}`;
    return question?.answered;
  };

  // An open one asked in a talk for everybody and ended: its orchestrator stands for it, as before.
  expect(await answer(plain, other, 'Is the bison fed?', 'The bison is fed')).toMatchObject({
    sent: 2,
  });
  expect(await waiting(den)).toContain('The bison is fed');
  // The private one asked and ended. The team agent is none of its person's own agents: the answer
  // goes to the agent that was asked, which is one, and settles the question.
  expect(await answer(shy, other, 'Where is the okapi?', 'The okapi is home')).toMatchObject({
    sent: 1,
  });
  expect(await waiting(other)).toContain('The okapi is home');
  // And an open one that asked a private session: that talk is for their person's own agents too.
  expect(await answer(frank, safe, 'Is the ibis in?', 'The ibis is in')).toMatchObject({ sent: 1 });
  expect(await waiting(safe)).toContain('The ibis is in');
  expect([await waiting(den), await log()].filter((text) => /okapi|ibis/.test(text))).toEqual([]);
  expect([await settled(plain), await settled(shy), await settled(frank)]).toEqual([
    true,
    true,
    true,
  ]);
}, 240_000);

it('sends a person’s answer to an own agent above a team agent’s session that may not stand in', async () => {
  const bot = agents.bot as Rest;
  const other = await session('desk', { task: 'Sort the mail' });
  // Bob's desk agent leads, a session of the team agent works under it, and one of his laptop under that.
  const chain = async () => {
    const top = await session('desk', { task: 'Lead the herd' });
    const mid = await session('bot', { parent: top.address, task: 'Open the den' });
    const low = await session('laptop', { parent: mid.address, task: 'Hide the quokka' });
    return { top, mid, low };
  };
  const log = async () => JSON.stringify((await made(bot.get('agent-messages'), 200)).data);
  /** The lowest one asks, turns private and ends: its talk is for its person's own agents from then on. */
  const answer = async ({ low }: { low: Agent }, question: string, text: string) => {
    await send(low, other, question, { needsReply: true });
    const [talk] = (await rowOf(low)).talks;
    await again(low, { private: true });
    await again(low, { state: 'ended' });
    return made(bob.post(`agent-board/talks/${talk}/answer`, { text }));
  };

  // The team agent's session has ended too. It is none of its person's own agents and stands for
  // nothing here, but the one above it is: that one has the answer, beside the agent that was asked.
  const ended = await chain();
  await again(ended.mid, { state: 'ended' });
  expect(await answer(ended, 'Where is the serval?', 'The serval is home')).toMatchObject({
    sent: 2,
  });
  expect(await waiting(ended.top)).toContain('The serval is home');
  expect(await waiting(other)).toContain('The serval is home');
  // And when it still runs: it gets nothing, and the own agent above it does.
  const runs = await chain();
  expect(await answer(runs, 'Where is the caracal?', 'The caracal is out')).toMatchObject({
    sent: 2,
  });
  expect(await waiting(runs.top)).toContain('The caracal is out');
  expect(
    [await waiting(ended.mid), await waiting(runs.mid), await log()].filter((text) =>
      /serval|caracal/.test(text),
    ),
  ).toEqual([]);
}, 240_000);

// DEV-34938: who may stand for an agent that ended is asked for the person of that agent, the whole way
// up. No route gives a session a parent of another person (putSession), and the database refuses one
// (agent_sessions_parent_own, DEV-36091). The walk asks at every step all the same: a row from before
// that trigger can have one, so the test writes it by SQL with the trigger off.
it('sends a person’s answer for a private session that ended to nobody of another person above it', async () => {
  const other = await session('desk', { task: 'Sort the mail' });
  const shy = await session('laptop', { private: true, task: 'Hide the quokka' });
  // Alice's running session, one of hers under it that has ended, and Bob's private one under that.
  const top = await session('alice', { task: 'Lead the flock' });
  const mid = await session('alice', { parent: top.address, task: 'Count the flock' });
  const [above, below] = [(await rowOf(mid)).id, (await rowOf(shy)).id];
  await stack.adminSql.begin(async (tx) => {
    await tx`alter table agent_sessions disable trigger agent_sessions_parent_own_update`;
    await tx`update agent_sessions set parent_id = ${above} where id = ${below}`;
    await tx`alter table agent_sessions enable trigger agent_sessions_parent_own_update`;
  });
  await send(shy, other, 'Where is the pangolin?', { needsReply: true });
  const [talk] = (await rowOf(shy)).talks;
  await again(mid, { state: 'ended' });
  await again(shy, { state: 'ended' });

  // The talk is kept to Bob's own agents. The agent that was asked has the answer, and nobody of Alice's.
  expect(
    await made(bob.post(`agent-board/talks/${talk}/answer`, { text: 'The pangolin is home' })),
  ).toMatchObject({ sent: 1 });
  expect(await waiting(other)).toContain('The pangolin is home');
  const hers = JSON.stringify((await made((agents.alice as Rest).get('agent-messages'), 200)).data);
  expect(
    [await waiting(top), await waiting(mid), hers].filter((t) => t.includes('pangolin')),
  ).toEqual([]);
}, 240_000);

// DEV-34938: a session under a team agent asked somebody's session, that one turned private, and the
// asker ended. The talk is kept to the own agents of the one that turned, the team agent above the asker
// reads nothing of it, and the session that was asked is out of its person's reach: nobody is left to
// read the answer. It settles the question and goes to nobody, where it was refused and the talk asked
// its person for good.
it('settles a question that nobody is left to read the answer to, and sends the answer to nobody', async () => {
  const bot = agents.bot as Rest;
  const den = await session('bot', { task: 'Open the den' });
  const low = await session('laptop', { parent: den.address, task: 'Ask about the owl' });
  const far = await session('alice', { task: 'Count the owls' });
  const question = await send(low, far, 'Is the owl in?', { needsReply: true });
  const [talk] = (await rowOf(low)).talks as [string];
  await again(far, { private: true });
  await again(low, { state: 'ended' });
  // Half an hour without an answer: the board asks nobody (AMEM-171). Bob answers the question he sees in the talk.
  await stack.adminSql`
    update agent_messages set created_at = created_at - interval '31 minutes' where talk_id = ${talk}`;
  await stack.adminSql`
    update agent_talks set last_at = last_at - interval '31 minutes', first_at = first_at - interval '31 minutes',
                           asked_at = asked_at - interval '31 minutes' where id = ${talk}`;
  await stack.runQueue(QUEUES.messageSummaryTick);
  /** What the board has of the talk for Bob: its state, whom it asks, and his "Needs you". */
  const stands = async () => {
    const board = (await made(bob.get('agent-board'), 200)) as Json;
    const page = (await made(bob.get(`agent-board/talks/${talk}`), 200)) as Json;
    const [row] = await stack.adminSql`
      select k.state, k.messages, k.asked_at is not null as asked,
             (select q.answered_at is not null from agent_messages q where q.id = ${question.id}) as answered,
             (select count(*)::int from agent_messages m where m.talk_id = k.id) as rows,
             (select count(*)::int from agent_talk_jobs l where l.talk_id = k.id and l.needs_person_id is not null) as needs
        from agent_talks k where k.id = ${talk}`;
    return {
      state: page.talk.state,
      asks: page.talk.ask?.question ?? null,
      needsYou: board.needs.count,
      listed: board.needs.data.some(({ id }: Json) => id === talk),
      row,
    };
  };
  const before = await stands();
  expect(before).toMatchObject({
    state: 'open',
    asks: null,
    listed: false,
    row: { state: 'open', messages: 1, asked: true, answered: false, rows: 1 },
  });
  expect([before.needsYou, before.row?.needs]).toEqual([0, 0]);
  const log = async () => JSON.stringify((await made(bot.get('agent-messages'), 200)).data);
  const events = async () =>
    stack.adminSql`
      select action, resource_kind, resource_id, detail from audit_events
       where action = 'message.send' and detail->>'talkId' = ${talk} and detail->>'byPerson' = 'true'`;

  // His answer settles it, and is sent to nobody: no message is written, and nothing is counted.
  const text = 'The zzowl is in';
  const id = randomUUID();
  const answer = { id, text, question: 'Is the owl in?' };
  expect(await made(bob.post(`agent-board/talks/${talk}/answer`, answer))).toEqual({
    sent: 0,
    checking: 0,
    refused: 0,
  });
  const after = await stands();
  expect(after).toMatchObject({
    state: 'open',
    asks: null,
    listed: false,
    needsYou: before.needsYou,
    row: { state: 'open', messages: 1, asked: false, answered: true, rows: 1, needs: 0 },
  });
  expect(
    [await waiting(den), await waiting(far), await log()].filter((t) => /zzowl/.test(t)),
  ).toEqual([]);
  const written = await events();
  expect(written).toHaveLength(1);
  expect(written[0]).toMatchObject({
    resource_kind: 'agent_talk',
    resource_id: talk,
    detail: { kind: 'note', byPerson: true, talkId: talk, toIds: [], settled: 1 },
  });
  expect(JSON.stringify(written)).not.toContain('zzowl');
  // The same answer once more, with its id: it is told what became of the words, as for every other
  // answer, and nothing happens twice.
  expect(await made(bob.post(`agent-board/talks/${talk}/answer`, answer))).toEqual({
    sent: 0,
    checking: 0,
    refused: 0,
  });
  expect(await stands()).toEqual(after);
  expect(await events()).toHaveLength(1);
  // The same words as another answer settle nothing: the talk does not ask that question any more.
  const words = { text, question: 'Is the owl in?' };
  for (const other of [words, { ...words, id: randomUUID() }]) {
    const once = await bob.post(`agent-board/talks/${talk}/answer`, other);
    expect([once.status, once.body.error?.reason]).toEqual([409, 'answered']);
  }
  expect(await events()).toHaveLength(1);
  // The team agent, and the stranger whose session was asked, have of the talk what they had.
  expect((await bot.get(`agent-board/talks/${talk}`)).status).toBe(404);

  // A question of somebody else's agent is not Bob's to settle so, nor one in a talk for everybody
  // whose agents have all ended: there he is told that nobody would read it, as before.
  const lead = await session('bot', { task: 'Open the hide' });
  const asker = await session('laptop', { parent: lead.address, task: 'Ask about the wren' });
  const open = await session('desk', { task: 'Count the wrens' });
  await send(asker, open, 'Is the wren in?', { needsReply: true });
  const [plain] = (await rowOf(asker)).talks as [string];
  await again(asker, { state: 'ended' });
  await again(lead, { state: 'ended' });
  await again(open, { state: 'ended' });
  const refused = await bob.post(`agent-board/talks/${plain}/answer`, { text: 'The wren is in' });
  expect([refused.status, refused.body.error?.reason]).toEqual([409, 'ended']);
}, 240_000);

// DEV-34938: only for an asker that said it ended. One that gave no sign for longer than the board waits
// for an agent counts as ended on the board, and can come back: it still waits for its answer then, and
// no message would hold one. So the person is told that nobody would read the words, the question
// stays open, and the answer goes once the asker is back.
it('keeps a question open whose asker was only quiet, and sends the answer once that one is back', async () => {
  const den = await session('bot', { task: 'Open the den' });
  const low = await session('laptop', { parent: den.address, task: 'Ask about the stork' });
  const far = await session('alice', { task: 'Count the storks' });
  const question = await send(low, far, 'Is the stork in?', { needsReply: true });
  const [talk] = (await rowOf(low)).talks as [string];
  await again(far, { private: true });
  // Twelve minutes without a sign of the asker. It never said that it ended.
  await stack.adminSql`
    update agent_sessions set seen_at = now() - interval '12 minutes' where id = ${(await rowOf(low)).id}`;
  await stack.adminSql`
    update agent_messages set created_at = created_at - interval '31 minutes' where talk_id = ${talk}`;
  await stack.adminSql`
    update agent_talks set last_at = last_at - interval '31 minutes', first_at = first_at - interval '31 minutes',
                           asked_at = asked_at - interval '31 minutes' where id = ${talk}`;
  await stack.runQueue(QUEUES.messageSummaryTick);
  const stands = async () => {
    const board = (await made(bob.get('agent-board'), 200)) as Json;
    const page = (await made(bob.get(`agent-board/talks/${talk}`), 200)) as Json;
    const [row] = await stack.adminSql`
      select k.state, k.messages, k.asked_at is not null as asked,
             (select q.answered_at is not null from agent_messages q where q.id = ${question.id}) as answered,
             (select count(*)::int from agent_messages m where m.talk_id = k.id) as rows
        from agent_talks k where k.id = ${talk}`;
    return {
      state: page.talk.state,
      asks: page.talk.ask?.question ?? null,
      needsYou: board.needs.count,
      listed: board.needs.data.some(({ id }: Json) => id === talk),
      row,
    };
  };
  const events = async () =>
    stack.adminSql`
      select 1 from audit_events
       where action = 'message.send' and detail->>'talkId' = ${talk} and detail->>'byPerson' = 'true'`;
  const before = await stands();
  expect(before).toMatchObject({
    state: 'open',
    asks: null,
    listed: false,
    row: { state: 'open', messages: 1, asked: true, answered: false, rows: 1 },
  });

  // Nobody would read it now, and nothing is settled.
  const answer = { id: randomUUID(), text: 'The zzstork is in', question: 'Is the stork in?' };
  const refused = await bob.post(`agent-board/talks/${talk}/answer`, answer);
  expect([refused.status, refused.body.error?.reason]).toEqual([409, 'ended']);
  expect(await stands()).toEqual(before);
  expect(await events()).toHaveLength(0);

  // The asker is back, and has no answer yet. The same answer once more goes to it.
  await again(low, { state: 'working' });
  expect(await waiting(low)).not.toContain('zzstork');
  expect(await stands()).toEqual(before);
  expect(await made(bob.post(`agent-board/talks/${talk}/answer`, answer))).toEqual({
    sent: 1,
    checking: 0,
    refused: 0,
  });
  expect(await waiting(low)).toContain('zzstork');
  expect(await stands()).toMatchObject({
    state: 'open',
    asks: null,
    listed: false,
    needsYou: before.needsYou,
    row: { state: 'open', messages: 2, asked: false, answered: true, rows: 2 },
  });
  expect(await events()).toHaveLength(1);
}, 240_000);

// DEV-35522: an asker that said it ended can report again under the same session id, as a session that is resumed
// does. Its question was settled with no message meanwhile, so it has no answer, and nothing asked its person
// again: the words were lost. With its report the question is open again, and the answer goes once its person
// gives it.
it('opens a settled question again when its asker that said it ended reports again, and sends the answer then', async () => {
  const den = await session('bot', { task: 'Open the den' });
  const low = await session('laptop', { parent: den.address, task: 'Ask about the crane' });
  const far = await session('alice', { task: 'Count the cranes' });
  const question = await send(low, far, 'Is the crane in?', { needsReply: true });
  const [talk] = (await rowOf(low)).talks as [string];
  await again(far, { private: true });
  await again(low, { state: 'ended' });
  await stack.adminSql`
    update agent_messages set created_at = created_at - interval '31 minutes' where talk_id = ${talk}`;
  await stack.adminSql`
    update agent_talks set last_at = last_at - interval '31 minutes', first_at = first_at - interval '31 minutes',
                           asked_at = asked_at - interval '31 minutes' where id = ${talk}`;
  await stack.runQueue(QUEUES.messageSummaryTick);
  const stands = async () => {
    const board = (await made(bob.get('agent-board'), 200)) as Json;
    const page = (await made(bob.get(`agent-board/talks/${talk}`), 200)) as Json;
    const [row] = await stack.adminSql`
      select k.state, k.messages, k.asked_at is not null as asked,
             (select q.answered_at is not null from agent_messages q where q.id = ${question.id}) as answered,
             (select q.answer_id is not null from agent_messages q where q.id = ${question.id}) as named,
             (select count(*)::int from agent_messages m where m.talk_id = k.id) as rows
        from agent_talks k where k.id = ${talk}`;
    return {
      state: page.talk.state,
      asks: page.talk.ask?.question ?? null,
      needsYou: board.needs.count,
      listed: board.needs.data.some(({ id }: Json) => id === talk),
      row,
    };
  };
  const events = async () =>
    stack.adminSql`
      select detail from audit_events
       where action = 'message.send' and detail->>'talkId' = ${talk} and detail->>'byPerson' = 'true'
       order by created_at`;
  const before = await stands();
  expect(before).toMatchObject({
    state: 'open',
    asks: null,
    listed: false,
    row: { state: 'open', messages: 1, asked: true, answered: false, named: false, rows: 1 },
  });

  // His answer settles it, and goes to nobody.
  const answer = { id: randomUUID(), text: 'The zzcrane is in', question: 'Is the crane in?' };
  const nobody = { sent: 0, checking: 0, refused: 0 };
  expect(await made(bob.post(`agent-board/talks/${talk}/answer`, answer))).toEqual(nobody);
  expect(await stands()).toMatchObject({
    state: 'open',
    asks: null,
    listed: false,
    needsYou: before.needsYou,
    row: { state: 'open', messages: 1, asked: false, answered: true, named: true, rows: 1 },
  });

  // The asker reports again. It has no answer, so its question is open again.
  await again(low, { state: 'working' });
  expect(await waiting(low)).not.toContain('zzcrane');
  expect((await stands()).row).toMatchObject({
    ...{ state: 'open', messages: 1, asked: true },
    ...{ answered: false, named: false, rows: 1 },
  });
  await stack.runQueue(QUEUES.messageSummaryTick);
  expect(await stands()).toEqual(before);
  // Once more it changes nothing: nothing of it is settled.
  await again(low, { state: 'working' });
  expect(await stands()).toEqual(before);

  // The same answer once more, with its id, goes to the asker now.
  expect(await made(bob.post(`agent-board/talks/${talk}/answer`, answer))).toEqual({
    sent: 1,
    checking: 0,
    refused: 0,
  });
  expect(await waiting(low)).toContain('zzcrane');
  expect(await stands()).toMatchObject({
    state: 'open',
    asks: null,
    listed: false,
    needsYou: before.needsYou,
    row: { state: 'open', messages: 2, asked: false, answered: true, rows: 2 },
  });
  // One event for the words that went to nobody, and one for those that went.
  expect((await events()).map(({ detail }) => (detail as Json).toIds.length)).toEqual([0, 1]);
}, 240_000);

// DEV-34938: a session keeps the orchestrator it had when it turned private, as the way up from it is
// walked by that (readersOf). Four places named it still, to an agent that may not write to it or does
// not see it: the introduction, the answer for an agent that ended, and One Brain's word that a sub-agent
// ended, which also went to whoever had asked it before the turn. That word still goes to who saw the
// sub-agent until the call that ends it, when that call turns its session too (turned-private.test.ts).
/** A session with what its registration answered: its address, its orchestrator and the introduction. */
const registered = async (
  name: string,
  input: Json = {},
): Promise<{ agent: Agent; card: Json }> => {
  const as = agents[name] as Rest;
  const client = randomUUID();
  const body = { harness: 'claude-code', session: client, state: 'working', ...input };
  const card = await made(as.put('agent-sessions', body), 200);
  return { agent: { address: card.address, as, client }, card };
};
/** A sub-agent of a session, by its name there. */
const helperOf = async (of: Agent, agent: string, more: Json = {}): Promise<Agent> => ({
  ...of,
  address: (await again(of, { agent, ...more })).address,
});
/** What a sender is answered that writes to this agent. */
const answered = async (from: Agent, to: string) => {
  const { status, body } = await from.as.post('agent-messages', {
    from: from.address,
    to,
    text: 'Hello',
  });
  return [status, body.error?.message ?? null];
};

it('names no orchestrator to a session that turned private under a team agent’s session', async () => {
  const den = await session('bot', { task: 'Open the den' });
  const lead = await session('desk', { task: 'Lead the herd' });
  const [under, own, its] = [
    await registered('laptop', { parent: den.address, task: 'Walk the yak' }),
    await registered('laptop', { parent: lead.address, task: 'Feed the ibis' }),
    await registered('bot', { parent: den.address, task: 'Sweep the den' }),
  ];
  for (const [{ card }, above] of [
    [under, den],
    [own, lead],
    [its, den],
  ] as const) {
    expect(card.orchestrator).toBe(above.address);
    expect(card.intro).toContain(`your orchestrator is ${above.address}`);
  }

  // Under the team agent's session, and private from now on: it writes to its person's own agents
  // alone, and the team agent is none of them. So it is told of no orchestrator: a message to that
  // one is refused, by its address and as `orchestrator`.
  const turned = await again(under.agent, { private: true });
  expect(turned.orchestrator).toBeNull();
  expect(turned.intro).not.toContain('orchestrator');
  expect(turned.intro).not.toContain(den.address);
  expect((await answered(under.agent, den.address))[0]).toBe(403);
  expect((await answered(under.agent, 'orchestrator'))[0]).toBe(403);
  // It stays where it was: in the job of the team agent's session, as before.
  expect((await rowOf(under.agent)).job).toBe((await rowOf(den)).id);

  // One under an own agent of its person keeps its orchestrator, and so does a session of the team
  // agent's own key under another of that key: each writes to it.
  for (const [{ agent }, above] of [
    [own, lead],
    [its, den],
  ] as const) {
    const kept = await again(agent, { private: true });
    expect(kept.orchestrator).toBe(above.address);
    expect(kept.intro).toContain(`your orchestrator is ${above.address}`);
    await made(
      agent.as.post('agent-messages', { from: agent.address, to: 'orchestrator', text: 'Done' }),
    );
  }
}, 240_000);

it('names no orchestrator of an agent that ended to a sender that may not write to that one', async () => {
  const den = await session('bot', { task: 'Open the den' });
  const gone = await session('desk', { parent: den.address, task: 'Count the stock' });
  await again(gone, { state: 'ended' });
  const [open, shy] = [await session('laptop'), await session('laptop', { private: true })];
  // An open session is sent on to the orchestrator, as before: it may write there.
  expect(await answered(open, gone.address)).toEqual([
    409,
    `${gone.address} has ended. Its orchestrator is ${den.address}`,
  ]);
  // A private one is not: the team agent's session would refuse it.
  expect(await answered(shy, gone.address)).toEqual([409, `${gone.address} has ended`]);
  expect((await answered(shy, den.address))[0]).toBe(403);

  // And a team agent is not told of a session above one of its own that turned private since.
  const priv = await session('laptop', { task: 'Hide the quokka' });
  const mine = await session('bot', { parent: priv.address, task: 'Carry the mail' });
  expect(await answered(await session('bot'), mine.address)).toEqual([201, null]);
  await again(priv, { private: true });
  await again(mine, { state: 'ended' });
  expect(await answered(await session('bot'), mine.address)).toEqual([
    409,
    `${mine.address} has ended`,
  ]);
}, 240_000);

it('tells of a sub-agent that ended only who still sees it, also when the call that ends it turned it, and names its orchestrator only to who may write there', async () => {
  const bot = agents.bot as Rest;
  const run = await session('laptop', { task: 'Run the mill' });
  const miller = await helperOf(run, 'miller');
  // Three asked it while everybody saw it: the team agent, a stranger's agent, and its person's own.
  const [den, far, own] = [await session('bot'), await session('alice'), await session('desk')];
  for (const asker of [den, far, own]) {
    await send(asker, miller, 'Is the flour ground?', { needsReply: true });
  }
  // Its session turns private, and the sub-agent with it. Then it ends without an answer.
  await again(run, { private: true });
  await again(run, { agent: 'miller', state: 'ended' });
  const notice = `${miller.address} ended without an answer`;
  // Its person's own agent is told, and sent on to the session it ran in.
  expect(await waiting(own)).toContain(
    `${notice}. Its orchestrator is ${run.address}: ask there if you still need one.`,
  );
  // The other two see neither of them any more: they are told nothing, and their question stays open.
  const theirs = [
    await waiting(den),
    await waiting(far),
    JSON.stringify((await made(bot.get('agent-messages'), 200)).data),
    JSON.stringify((await made((agents.alice as Rest).get('agent-messages'), 200)).data),
  ];
  expect(theirs.filter((text) => text.includes(notice) || text.includes(run.address))).toEqual([]);
  expect((await answered(den, run.address))[0]).toBe(404);
  const open = await stack.adminSql`
    select count(*)::int as n from agent_messages
     where kind = 'question' and answered_at is null and to_id = ${(await rowOf(miller)).id}`;
  expect(open[0]?.n).toBe(3);

  // A session that turns private and ends in one call is its person's own agents' from that call on, as
  // one that turned a call earlier (DEV-36091): the team agent and the stranger's agent are told of none
  // of its sub-agents, and their questions stay open. Its person's own agent is told of both, and of no
  // orchestrator: it has ended with them.
  const shop = await session('laptop', { task: 'Run the forge' });
  const [smith, shySmith] = [await helperOf(shop, 'smith'), await helperOf(shop, 'tinker')];
  const askers = [await session('bot'), await session('alice'), await session('desk')];
  for (const asker of askers) {
    await send(asker, smith, 'Is the iron hot?', { needsReply: true });
    await send(asker, shySmith, 'Is the tin cut?', { needsReply: true });
  }
  await again(shop, { agent: 'tinker', private: true });
  await again(shop, { private: true, state: 'ended' });
  const [gone, hidden] = [smith, shySmith].map(
    ({ address }) => `${address} ended without an answer`,
  );
  for (const asker of askers) {
    const told = await waiting(asker);
    expect(told.includes(`${gone}.`)).toBe(asker === askers[2]);
    expect(told).not.toContain('orchestrator');
    expect(told.includes(hidden as string)).toBe(asker === askers[2]);
    if (asker !== askers[2]) expect(told).not.toContain(shop.address);
  }
  const waits = await stack.adminSql`
    select count(*)::int as n from agent_messages
     where kind = 'question' and answered_at is null
       and to_id in (${(await rowOf(smith)).id}, ${(await rowOf(shySmith)).id})`;
  expect(waits[0]?.n).toBe(6);

  // A sub-agent of an own agent's session that works under the team agent's: who asked it is sent on to
  // that orchestrator only where it may write there. A private session may not.
  const top = await session('bot', { task: 'Open the den' });
  const works = await session('desk', { task: 'Grind the oats' });
  const grinder = await helperOf(works, 'grinder', { parent: top.address });
  const [plain, shy] = [await session('laptop'), await session('laptop', { private: true })];
  for (const asker of [plain, shy]) {
    await send(asker, grinder, 'Are the oats ground?', { needsReply: true });
  }
  await again(works, { agent: 'grinder', state: 'ended' });
  const ended = `${grinder.address} ended without an answer.`;
  expect(await waiting(plain)).toContain(
    `${ended} Its orchestrator is ${top.address}: ask there if you still need one.`,
  );
  expect(await waiting(shy)).toContain(ended);
  expect(await waiting(shy)).not.toContain(top.address);
  expect((await answered(shy, top.address))[0]).toBe(403);
}, 240_000);

// DEV-36092: whoever asked a whole session hears of its end too, and by the same rule as for a sub-agent.
it('tells of a whole session that ended only who still sees it', async () => {
  const bot = agents.bot as Rest;
  const run = await session('laptop', { task: 'Run the kiln' });
  // Three asked the session itself while everybody saw it: the team agent, a stranger's agent, its person's own.
  const [den, far, own] = [await session('bot'), await session('alice'), await session('desk')];
  for (const asker of [den, far, own]) {
    await send(asker, run, 'Is the kiln lit?', { needsReply: true });
  }
  // It turns private, and ends without an answer in a later call.
  await again(run, { private: true });
  await again(run, { private: true, state: 'ended' });
  const notice = `${run.address} ended without an answer`;
  // Its person's own agent is told, and of no orchestrator: a whole session has none to ask.
  const told = await waiting(own);
  expect(told).toContain(`${notice}.`);
  expect(told).not.toContain('orchestrator');
  // The other two do not see it any more: they are told nothing, and their question stays open.
  const theirs = [
    await waiting(den),
    await waiting(far),
    JSON.stringify((await made(bot.get('agent-messages'), 200)).data),
    JSON.stringify((await made((agents.alice as Rest).get('agent-messages'), 200)).data),
  ];
  expect(theirs.filter((text) => text.includes(notice))).toEqual([]);
  expect((await answered(den, run.address))[0]).toBe(404);
  const open = await stack.adminSql`
    select count(*)::int as n from agent_messages
     where kind = 'question' and answered_at is null and to_id = ${(await rowOf(run)).id}`;
  expect(open[0]?.n).toBe(3);

  // A session that turns private and ends in one call is its person's own agents' from that call on, as
  // one that turned a call earlier (DEV-36091): only its person's own agent is told, and the other two
  // read nothing of it.
  const shop = await session('laptop', { task: 'Run the press' });
  const askers = [await session('bot'), await session('alice'), await session('desk')];
  for (const asker of askers) {
    await send(asker, shop, 'Is the press set?', { needsReply: true });
  }
  await again(shop, { private: true, state: 'ended' });
  for (const asker of askers) {
    const heard = await waiting(asker);
    expect(heard.includes(`${shop.address} ended without an answer.`)).toBe(asker === askers[2]);
    expect(heard).not.toContain('orchestrator');
  }
}, 240_000);

it('keeps a talk of its person’s agent with somebody else’s session that turned private from a team agent', async () => {
  const bot = agents.bot as Rest;
  const words = ['dingo', 'gecko', 'lemur', 'tapir'];
  const [open, mine] = [await session('laptop'), await session('bot')];
  const [far, near] = [await session('alice'), await session('alice')];
  // Bob's own agent and Alice's session write to each other, and so do the team agent's and another.
  await send(open, far, 'The dingo is at the gate');
  await send(far, open, 'The gecko is counted');
  await send(mine, near, 'A lemur for you');
  await send(near, mine, 'The tapir thanks you');
  const [talk] = (await rowOf(far)).talks as [string];
  const [handed] = (await rowOf(near)).talks as [string];
  const everybody = await about(bot, { talk, words });
  expect([told(everybody, words), found(everybody, words)]).toEqual([words, words]);
  const persons = await about(bob, { talk, words });
  const others = await about(agents.desk as Rest, { talk, words });

  // Both of Alice's turn private. Their earlier messages are for her, and for whoever sent or was given
  // them: Bob and his own agents keep the first talk, and the team agent the one of its own key. Of the
  // first it has what any agent outside has: nothing, as of a talk that is not there.
  await again(far, { private: true });
  await again(near, { private: true });
  const now = await about(bot, { talk, words });
  expect([told(now, words), found(now, words)]).toEqual([
    ['lemur', 'tapir'],
    ['lemur', 'tapir'],
  ]);
  const none = await bot.get(`agent-board/talks/${randomUUID()}`);
  expect(now[`agent-board/talks/${talk}`]).toEqual({ status: 404, body: none.body });
  expect(JSON.stringify(Object.values(now))).not.toContain(talk);
  expect((await bot.get(`agent-board/talks/${handed}`)).status).toBe(200);
  // Bob and his own agents read what they read before.
  expect(told(await about(bob, { talk, words }), words)).toEqual(told(persons, words));
  expect(told(await about(agents.desk as Rest, { talk, words }), words)).toEqual(
    told(others, words),
  );
  expect(told(await about(agents.laptop as Rest, { talk, words }), words)).toEqual(words);
  expect((await bob.get(`agent-board/talks/${talk}`)).status).toBe(200);
}, 240_000);

// DEV-34938: with no rule on, nothing is closed to a team agent that it was told before there was a time
// for the words of a job: not when its own top session turns private, and not when somebody else's
// session beside its job does. The job keeps its name for everybody who had it, and a model that writes
// about it again keeps that name too. The tests above run with no rule, and this is the last one.
it('leaves a team agent the name of its job when a session turns private and no rule is on', async () => {
  const bot = agents.bot as Rest;
  const alice = rest(stack, await stack.token('alice@test'));
  expect(await stack.adminSql`select 1 from access_rules where state = 'active'`).toHaveLength(0);
  const bad = async (job: string) => {
    await stack.model.script(Array.from({ length: 200 }, () => ({ answer: { nonsense: true } })));
    for (let round = 0; round < 4; round += 1) {
      await minute();
      await due(job);
    }
    await stack.model.script([]);
  };

  // Its own top session turns private.
  const den = await session('bot', { task: 'Mind the alpaca' });
  const kid = await session('laptop', { parent: den.address, task: 'Walk the yak' });
  const { job } = await rowOf(den);
  await send(den, kid, 'A vole for the alpaca');
  await due(job);
  await summarized('Wombat');
  const named = { ...modelWrote('Wombat'), found: true };
  expect(await has(bot, job, 'wombat')).toEqual(named);
  await again(den, { private: true });
  expect(await has(bot, job, 'wombat')).toEqual(named);
  expect(await writtenOn(bob, job)).toEqual(modelWrote('Wombat'));
  // A model that answers badly is asked three times, as about any job, and nothing changes.
  await stack.model.reset();
  await bad(job);
  expect((await readFor('Mind the alpaca')).length).toBe(3);
  expect(await has(bot, job, 'wombat')).toEqual(named);
  // Written again: the job keeps the name it had, for its person and for the agent.
  await send(den, kid, 'A heron for the alpaca');
  await due(job);
  await summarized('Quoll');
  expect(await has(bot, job, 'wombat')).toEqual(named);
  expect(await findsJob(bot, job, 'quoll')).toBe(false);
  expect(await writtenOn(bob, job)).toEqual(modelWrote('Wombat'));

  // Somebody else's session beside its job turns private: what was told of that session's talk goes,
  // and the name stays for everybody, as it did.
  const lair = await session('bot', { task: 'Mind the zebu' });
  const cub = await session('laptop', { parent: lair.address, task: 'Walk the yak' });
  const far = await session('alice', { task: 'Count the zebus' });
  const { job: beside } = await rowOf(lair);
  await send(far, cub, 'The okapizebu costs nine thousand');
  await send(lair, cub, 'A vole for the zebu');
  await due(beside);
  await summarized('Wombat');
  expect(await has(bot, beside, 'wombat')).toEqual(named);
  expect(await writtenOn(alice, beside)).toEqual(modelWrote('Wombat'));
  await again(far, { private: true });
  const kept = { ...modelWrote('Wombat'), now: null, summary: '' };
  expect(await writtenOn(bot, beside)).toEqual(kept);
  expect(await writtenOn(alice, beside)).toEqual(kept);
  expect(await writtenOn(bob, beside)).toEqual(kept);
}, 240_000);

it('writes the summary of a team agent’s own job from what the agent itself may read under an access rule, and shows it none from before a new rule', async () => {
  const bot = agents.bot as Rest;
  const other = await session('desk', { task: 'Sort the mail' });
  // A job the team agent started, with a session of Bob's laptop in it.
  const den = await session('bot', { task: 'Mind the burrow' });
  const kid = await session('laptop', { parent: den.address, task: 'Walk the yak' });
  const { job } = await rowOf(den);
  const page = async (who: Rest) => (await made(who.get(`agent-board/jobs/${job}`), 200)) as Json;
  /** What a page tells of what a model wrote about the job. */
  const written = ({ job: { label, title, now }, summary }: Json) => ({
    label,
    title,
    now,
    summary: (summary as Json[]).map(({ text }) => text).join(''),
  });
  const model = (label: string) => ({ label, title: 'Outcome', now: 'Done', summary: 'Summary' });
  /** Whether a search for this word finds the job. Other jobs of this file have the same name. */
  const finds = async (who: Rest, q: string) =>
    JSON.stringify(
      (await made(who.post('agent-board/search', { q }), 200)).found.jobs.data,
    ).includes(job);

  await send(kid, den, 'A vole for the burrow');
  await due(job);
  await summarized('Wombat');
  expect(written(await page(bot))).toEqual(model('Wombat'));
  expect(await finds(bot, 'wombat')).toBe(true);

  // A rule is switched on. Nobody asked it about what the summary rests on, so the agent is shown and
  // finds none of it until it is written again: its job has the name its own task gives it.
  const first = await ruleOn('What people are paid');
  const unnamed = { label: 'Mind the burrow', title: 'Mind the burrow', now: null, summary: '' };
  expect(written(await page(bot))).toEqual(unnamed);
  expect(await finds(bot, 'wombat')).toBe(false);
  expect(written(await page(bob))).toEqual(model('Wombat'));

  // With the rule on: a message of its own key, and one between its person's own agents, which the
  // agent does not read. The summary is written from what the agent reads, its own two.
  await send(den, kid, 'The heron is in');
  await send(kid, other, 'The quokka earns five thousand');
  expect(JSON.stringify((await made(bot.get('agent-messages'), 200)).data)).not.toContain('quokka');
  await stack.model.reset();
  await due(job);
  await summarized('Numbat');
  const read = await readFor('Mind the burrow');
  expect(read.length).toBeGreaterThan(0);
  expect(
    ['vole', 'heron', 'quokka'].filter((word) => read.some((text) => text.includes(word))),
  ).toEqual(['vole', 'heron']);
  expect(written(await page(bot))).toEqual(model('Numbat'));
  expect(written(await page(bob))).toEqual(model('Numbat'));

  // Once more, when the job has its name: then a talk is told by its sentence, which rests on every
  // message of it. Not this one's, of which the agent reads nothing.
  await send(den, kid, 'The magpie is in too');
  await stack.model.reset();
  await due(job);
  await summarized('Numbat');
  const next = await readFor('Mind the burrow');
  expect(next.length).toBeGreaterThan(0);
  expect(
    ['magpie', 'quokka', 'zebra'].filter((word) => next.some((text) => text.includes(word))),
  ).toEqual(['magpie']);

  // A new wording of the rule: what was written under the old one is closed to the agent again, its
  // name too, and all of it is written anew.
  await ruleOn('What anybody here is paid', first);
  expect(written(await page(bot))).toEqual(unnamed);
  expect(await finds(bot, 'numbat')).toBe(false);
  await send(den, kid, 'And the ibis');
  await due(job);
  await summarized('Quoll');
  expect(written(await page(bot))).toEqual(model('Quoll'));
  expect(await finds(bot, 'quoll')).toBe(true);
  expect(written(await page(bob))).toEqual(model('Quoll'));
}, 240_000);

// DEV-33773: the time a job is due by moves without a word being written, in three places: a bad answer
// of the model, and a session beside the job that turns private, by its talk or by a notice that names
// it. None of them may bring a summary from before the newest rule back to the team agent: what it is
// shown rests on the time the words were written at (DEV-34938). Each test starts with a rule on: what
// is written under it is for the agent alone, and shown to it.
it('shows a team agent no summary from before a new rule again after a bad answer of the model, which is tried three times', async () => {
  const bot = agents.bot as Rest;
  const other = await session('desk', { task: 'Sort the mail' });
  const den = await session('bot', { task: 'Mind the warren' });
  const kid = await session('laptop', { parent: den.address, task: 'Walk the yak' });
  const { job } = await rowOf(den);
  const row = async () =>
    (
      await stack.adminSql`
        select tries, unsummarized, summary_open as open from agent_jobs where id = ${job}`
    )[0];
  // Written after the newest rule, from what the agent reads: shown to it, and found.
  await ruleOn('What the office pays for');
  await send(den, kid, 'A stoat for the warren');
  await send(kid, other, 'The quokka earns five thousand');
  await due(job);
  await summarized('Wombat');
  expect(await has(bot, job, 'wombat')).toEqual({ ...modelWrote('Wombat'), found: true });
  expect(await row()).toMatchObject({ open: false });

  // A new rule: the agent has the name its own task gives the job, and finds nothing.
  await ruleOn('Where the spare keys are kept');
  expect(await has(bot, job, 'wombat')).toEqual({ ...taskLine('Mind the warren'), found: false });

  // One more message, and a model that answers in a wrong shape each time it is asked. Nothing was
  // written, so nothing is shown: the old words keep the time they were written at. Its person reads
  // them as before.
  await send(den, kid, 'And a weasel');
  await due(job);
  await stack.model.reset();
  await stack.model.script(Array.from({ length: 200 }, () => ({ answer: { nonsense: true } })));
  await minute();
  await minute();
  expect(await has(bot, job, 'wombat')).toEqual({ ...taskLine('Mind the warren'), found: false });
  expect(await writtenOn(bob, job)).toEqual(modelWrote('Wombat'));
  // It is asked again half an hour later, as any job, three times in all, and then not before its next
  // message. Whenever the worker's step for words from before a rule comes meanwhile, as it does on
  // its own clock where a worker runs: it takes this job at none of these moments. `taken`: how often
  // it did, and how the job stood after each.
  expect((await readFor('Mind the warren')).length).toBe(1);
  const taken: unknown[] = [];
  const step = async (at: string) => {
    const before = await row();
    await renewed();
    const now = await row();
    if (now?.unsummarized !== before?.unsummarized) taken.push({ at, before, now });
  };
  for (let round = 0; round < 4; round += 1) {
    await due(job);
    await step(`round ${round}, half an hour later`);
    await minute();
    await step(`round ${round}, after the first minute`);
    await minute();
    await step(`round ${round}, after the second minute`);
  }
  await stack.model.script([]);
  expect(taken).toEqual([]);
  expect((await readFor('Mind the warren')).length).toBe(3);
  expect(await row()).toMatchObject({ tries: 0, unsummarized: 0 });
  expect(await has(bot, job, 'wombat')).toEqual({ ...taskLine('Mind the warren'), found: false });

  // Written again under the rule: shown again.
  await send(den, kid, 'And a ferret');
  await due(job);
  await summarized('Quoll');
  expect(await has(bot, job, 'quoll')).toEqual({ ...modelWrote('Quoll'), found: true });
  expect(await writtenOn(bob, job)).toEqual(modelWrote('Quoll'));
}, 240_000);

it('shows a team agent no summary from before a rule again when a session of its own key beside the job turns private', async () => {
  const bot = agents.bot as Rest;
  // Two jobs of the team agent's own key, with a talk between them.
  const den = await session('bot', { task: 'Mind the holt' });
  const gate = await session('bot', { task: 'Keep the gate' });
  const { job } = await rowOf(den);
  // `before`: its words were written before the newest rule. `due`: by its time, once it has a message.
  const stamp = async () =>
    (
      await stack.adminSql`
        select j.written_at < r.since as before, j.summarized_at <= now() - interval '30 minutes' as due,
               j.summary_open as open
          from agent_jobs j
               cross join (select max(activated_at) as since from access_rules where state = 'active') r
         where j.id = ${job}`
    )[0];
  await ruleOn('What the gate costs');
  await send(den, gate, 'Is the gate shut?');
  await send(gate, den, 'The gate is shut');
  await due(job);
  await summarized('Wombat');
  expect(await has(bot, job, 'wombat')).toEqual({ ...modelWrote('Wombat'), found: true });

  await ruleOn('Who holds the spare key');
  expect(await has(bot, job, 'wombat')).toEqual({ ...taskLine('Mind the holt'), found: false });
  // Two hours later, with a summary that is older than the rule.
  await stack.adminSql`
    update access_rules set activated_at = activated_at - interval '2 hours' where state = 'active'`;
  await stack.adminSql`
    update agent_jobs set summarized_at = now() - interval '3 hours', written_at = now() - interval '3 hours'
     where id = ${job}`;
  expect(await stamp()).toEqual({ before: true, due: true, open: false });

  // The other session turns private. The words of the job beside it keep a time from before the rule,
  // and it is due as before: the agent is shown the task line, and its person what they read before.
  await again(gate, { private: true });
  expect(await has(bot, job, 'wombat')).toEqual({ ...taskLine('Mind the holt'), found: false });
  expect(await stamp()).toEqual({ before: true, due: true, open: false });
  expect(await writtenOn(bob, job)).toEqual(modelWrote('Wombat'));

  // Written again under the rule: shown again.
  await send(den, gate, 'Open it at nine');
  await due(job);
  await summarized('Quoll');
  expect(await has(bot, job, 'quoll')).toEqual({ ...modelWrote('Quoll'), found: true });
}, 240_000);

// DEV-34938: the time the words were written at is their own, so the three faults that came from one
// time for two things are gone.
it('asks a model that answers badly about a busy job of a team agent once in half an hour, as about any job', async () => {
  const bot = agents.bot as Rest;
  const den = await session('bot', { task: 'Mind the sett' });
  const kid = await session('laptop', { parent: den.address, task: 'Walk the yak' });
  const { job } = await rowOf(den);
  await ruleOn('What the sett costs');
  await send(den, kid, 'A badger for the sett');
  await due(job);
  await summarized('Wombat');
  expect(await has(bot, job, 'wombat')).toEqual({ ...modelWrote('Wombat'), found: true });
  await ruleOn('Who feeds the badger');

  // Twelve minutes with a message in each, and a model that answers in a wrong shape.
  await due(job);
  await stack.model.reset();
  await stack.model.script(Array.from({ length: 200 }, () => ({ answer: { nonsense: true } })));
  for (let i = 0; i < 12; i += 1) {
    await send(den, kid, `Badger number ${i} is in`);
    await minute();
  }
  await stack.model.script([]);
  expect((await readFor('Mind the sett')).length).toBe(1);
  expect(await has(bot, job, 'wombat')).toEqual({ ...taskLine('Mind the sett'), found: false });
  expect(await writtenOn(bob, job)).toEqual(modelWrote('Wombat'));
}, 240_000);

it('gives a quiet job of a team agent its name back after a new rule without a new message, once', async () => {
  const bot = agents.bot as Rest;
  const den = await session('bot', { task: 'Mind the drey' });
  const kid = await session('laptop', { parent: den.address, task: 'Walk the yak' });
  const { job } = await rowOf(den);
  const row = async () =>
    (
      await stack.adminSql`
        select j.unsummarized, j.tries, j.written_at >= r.since as since
          from agent_jobs j
               cross join (select max(activated_at) as since from access_rules where state = 'active') r
         where j.id = ${job}`
    )[0];
  /** The job of the rule that was switched on, and half an hour. */
  const ruleRan = async () => {
    await stack.model.script(
      Array.from({ length: 20 }, () => ({
        answer: { answers: [{ n: 1, rules: [], unsure: false }] },
      })),
    );
    await stack.runJobs();
    await stack.model.script([]);
    const now = await row();
    await due(job);
    return now;
  };
  await ruleOn('What the drey costs');
  await send(den, kid, 'A squirrel for the drey');
  await due(job);
  await summarized('Wombat');
  expect(await has(bot, job, 'wombat')).toEqual({ ...modelWrote('Wombat'), found: true });
  expect(await row()).toEqual({ unsummarized: 0, tries: 0, since: true });

  // A new rule, and no message after it: the job is due once, and written anew from what the agent reads.
  await ruleOn('Who holds the acorns');
  expect(await has(bot, job, 'wombat')).toEqual({ ...taskLine('Mind the drey'), found: false });
  expect(await ruleRan()).toEqual({ unsummarized: 1, tries: 0, since: false });
  await stack.model.reset();
  await summarized('Quoll');
  expect((await readFor('Mind the drey')).length).toBe(1);
  expect(await has(bot, job, 'quoll')).toEqual({ ...modelWrote('Quoll'), found: true });
  expect(await writtenOn(bob, job)).toEqual(modelWrote('Quoll'));
  expect(await row()).toEqual({ unsummarized: 0, tries: 0, since: true });

  // Once: after the next rule a model that answers in a wrong shape is asked three times, half an hour
  // apart, and no more, however often the rule's job and the board's check run.
  await ruleOn('Where the acorns are kept');
  expect(await ruleRan()).toEqual({ unsummarized: 1, tries: 0, since: false });
  await stack.model.reset();
  await stack.model.script(Array.from({ length: 200 }, () => ({ answer: { nonsense: true } })));
  for (let round = 0; round < 5; round += 1) {
    await minute();
    await stack.runQueue(QUEUES.messageCheckBoard);
    await due(job);
  }
  await stack.model.script([]);
  expect((await readFor('Mind the drey')).length).toBe(3);
  expect(await ruleRan()).toEqual({ unsummarized: 0, tries: 0, since: false });
  expect(await has(bot, job, 'quoll')).toEqual({ ...taskLine('Mind the drey'), found: false });
  expect(await writtenOn(bob, job)).toEqual(modelWrote('Quoll'));
}, 240_000);

it('leaves a team agent what was written under the newest rule when a session beside the job turns private, and writes the job of that session anew', async () => {
  const bot = agents.bot as Rest;
  // Two jobs of the team agent's own key, with a talk between them, and a rule from this minute.
  const den = await session('bot', { task: 'Mind the lodge' });
  const gate = await session('bot', { task: 'Keep the weir' });
  const [{ job }, { job: gates }] = [await rowOf(den), await rowOf(gate)];
  await ruleOn('What the weir costs');
  await send(den, gate, 'Is the weir shut?');
  await send(gate, den, 'The weir is shut');
  // The first summary of each job: no half hour passes, and the rule stays as new as it is.
  await quiet();
  await summarized('Wombat');
  const [fresh] = await stack.adminSql`
    select max(activated_at) > now() - interval '30 minutes' as fresh from access_rules where state = 'active'`;
  expect(fresh?.fresh).toBe(true);
  expect(await has(bot, job, 'wombat')).toEqual({ ...modelWrote('Wombat'), found: true });
  expect(await has(bot, gates, 'wombat')).toEqual({ ...modelWrote('Wombat'), found: true });

  // The other session turns private, in the rule's first half hour. Each session that is hidden now is of
  // the agent's own key, so the job beside it keeps its words, and the agent is shown them as before.
  await again(gate, { private: true });
  expect(await has(bot, job, 'wombat')).toEqual({ ...modelWrote('Wombat'), found: true });
  expect(await writtenOn(bob, job)).toEqual(modelWrote('Wombat'));
  // The job of the session that turned: its words are closed to everybody but its person, the agent
  // too. It is due once, with no message after the turn, and written anew from what the agent reads.
  expect(await has(bot, gates, 'wombat')).toEqual({ ...taskLine('Keep the weir'), found: false });
  expect(await writtenOn(bob, gates)).toEqual(modelWrote('Wombat'));
  await stack.model.reset();
  await summarized('Quoll');
  expect((await readFor('Keep the weir')).length).toBe(1);
  expect(await has(bot, gates, 'quoll')).toEqual({ ...modelWrote('Quoll'), found: true });
  expect(await writtenOn(bob, gates)).toEqual(modelWrote('Quoll'));
  // Nobody else reads either: the stranger's agent has no page of the private one's job.
  expect((await (agents.alice as Rest).get(`agent-board/jobs/${gates}`)).status).toBe(404);
}, 240_000);

// DEV-34938: while a team agent's job had no name, a talk with another job was told to the model by its
// first words. So the name can rest on a message of somebody else's session, which the agent reads no
// more once that session turns private. Under a rule its words are closed to it then, as those of the
// job that turned are, and written anew from what it reads now.
// Who else was told the name keeps it, as before: the job's person and their own agents always, and
// everybody (teammates, their agents, a key for one folder, and the team agent as one of them) while
// the job's summary is for everybody, judged and due since the newest rule, which it is from half an
// hour after the rule on.
it('closes the name of a team agent’s job to it when somebody else’s session beside the job turns private under a rule', async () => {
  const bot = agents.bot as Rest;
  const alice = rest(stack, await stack.token('alice@test'));
  const log = async () => JSON.stringify((await made(bot.get('agent-messages'), 200)).data);
  /**
   * Sends one message whose check is answered "no rule covers it", and runs the board's check. The
   * answers are there before the send: the worker of the built image checks a message the moment it
   * is sent, and with none it would count as unsure, which keeps it from the team agent. One message
   * at a time: the answer is for one, and a second one in the same call would count as unsure too.
   */
  const judged = async (message: () => Promise<unknown>) => {
    await stack.model.script(
      Array.from({ length: 30 }, () => ({
        answer: { answers: [{ n: 1, rules: [], unsure: false }] },
      })),
    );
    await message();
    await stack.runJobs();
    await stack.runQueue(QUEUES.messageCheckBoard);
    await stack.runJobs();
    await stack.model.script([]);
  };
  /**
   * What the model was given for the summary of the job with this animal, by a message of the job's
   * own: a summary for everybody is written without the task while a rule is on.
   */
  const readAbout = async (animal: string): Promise<string[]> =>
    (await stack.model.calls())
      .map(({ messages }) => messages.map(({ content }) => content).join('\n'))
      .filter((text) => text.includes(`A vole for the ${animal}`));
  /**
   * A job of the team agent, named by a model that read the words of Alice's session. Its first
   * summary is due at once, so no half hour passes here and the rule is as new as it was.
   */
  const world = async (animal: string) => {
    const den = await session('bot', { task: `Mind the ${animal}` });
    const kid = await session('laptop', { parent: den.address, task: 'Walk the yak' });
    const far = await session('alice', { task: `Count the ${animal}s` });
    const { job } = await rowOf(den);
    await judged(() => send(far, kid, `The okapi${animal} costs nine thousand`));
    await judged(() => send(den, kid, `A vole for the ${animal}`));
    await stack.model.reset();
    await quiet();
    await summarized('Wombat');
    const read = await readAbout(animal);
    expect(read.some((text) => text.includes(`okapi${animal}`))).toBe(true);
    expect(await log()).toContain(`okapi${animal}`);
    expect(await has(bot, job, 'wombat')).toEqual({ ...modelWrote('Wombat'), found: true });
    expect(await writtenOn(alice, job)).toEqual(modelWrote('Wombat'));
    return { den, kid, far, job };
  };
  const kept = { ...modelWrote('Wombat'), now: null, summary: '' };

  // In the first half hour of a rule.
  await ruleOn('What the zorilla costs');
  const { far, job } = await world('zorilla');
  await again(far, { private: true });
  expect(await log()).not.toContain('okapizorilla');
  // The agent has the name its own task gives the job, and finds nothing by the old one. Its person
  // keeps the name, and a teammate has none: nothing says yet that everybody may read it.
  expect(await has(bot, job, 'wombat')).toEqual({ ...taskLine('Mind the zorilla'), found: false });
  expect(await writtenOn(bob, job)).toEqual(kept);
  expect(await writtenOn(alice, job)).toMatchObject({ label: 'A job of bob', title: null });
  // It is due once, with no new message, and written anew from what the agent reads now: for its
  // person too, as the name of a job is one.
  await stack.model.reset();
  await summarized('Quoll');
  const next = await readAbout('zorilla');
  expect(next.length).toBe(1);
  expect(next.some((text) => text.includes('okapizorilla'))).toBe(false);
  expect(await has(bot, job, 'quoll')).toEqual({ ...modelWrote('Quoll'), found: true });
  expect(await writtenOn(bob, job)).toEqual(modelWrote('Quoll'));

  // With a rule of two hours the job's summary was for everybody since the rule: the name stays for
  // everybody who was told it, a teammate and the team agent alike. That is older than this change.
  const old = await world('zebra');
  await stack.adminSql`
    update access_rules set activated_at = activated_at - interval '2 hours' where state = 'active'`;
  await stack.adminSql`
    update agent_jobs set summarized_at = summarized_at - interval '1 hour', written_at = written_at - interval '1 hour',
                          access_checked_at = access_checked_at - interval '1 hour' where id = ${old.job}`;
  await again(old.far, { private: true });
  expect(await log()).not.toContain('okapizebra');
  for (const who of [bot, alice, bob]) expect(await writtenOn(who, old.job)).toEqual(kept);
  // By its own key the agent is told nothing of it: only as everybody is.
  const [row] = await stack.adminSql`
    select agent_job_told(j, r.since) as told, j.summary_open as open
      from agent_jobs j cross join (select max(activated_at) as since from access_rules where state = 'active') r
     where j.id = ${old.job}`;
  expect({ ...row }).toEqual({ told: false, open: true });
}, 240_000);
