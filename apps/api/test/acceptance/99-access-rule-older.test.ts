// DEV-34665, on a running stack: 2,000 messages between the agents of three people in 300 talks, and then an
// admin switches a rule on that covers 100 of them. From that moment a teammate who is in none of the talks
// reads nothing; after the job of the older messages they read the other 1,900 on the board, in the search and
// in the log, and their board is what it was before the 100 were sent. Then the same with the worker killed in
// the middle, with a second rule switched on while it works, and with the rule removed while it works.
// Every talk and every job has what a model wrote about it, before and after (`summarized`): a title, a name
// or a summary from a covered message would give it away as its text would, and so would a hit of the search.
// So the teammate's view holds each job's name, title and summary and how many talks and jobs each word finds.
// In the first test the covered word stands in the titles of 15 talks, in the names of three jobs that began
// with them and in the summaries of the jobs beside them. In the later ones in the talks' titles: what was
// written about a job under a rule stays until the job's next message.
// What the job does with one message is in packages/domain/test/messages/older.test.ts.
//
// In this process only: the API and the jobs are given a model of this file's own here, the jobs run when a
// test says so (stack.runJobs), and one of them is killed in the middle. The built image has its model from its
// start, and its worker takes a job the moment it is sent. The tests are skipped there by
// ONEBRAIN_ACCEPTANCE_API_URL, and the job "Lint, types, tests" runs this file (scripts/ci/acceptance-once.sh).
import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { loadEnv, QUEUES } from '@onebrain/core';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { type Json, type Reply, type Rest, rest, type Stack, startStack } from './helpers.ts';
import { MOVE, PAY, PLAIN, startModel } from './older-model.ts';

const onImage = Boolean(process.env.ONEBRAIN_ACCEPTANCE_API_URL);
const TALKS = 300;
const COVERED_TALKS = 15;
const MESSAGES = 2_000;
const COVERED = 100;
const PEOPLE = ['alice', 'bob', 'carol'] as const;
/** Sessions of each person: 11 by 11 pairs between any two of them, so there are pairs enough for a talk each. */
const EACH = 11;
const JOBS = PEOPLE.length * EACH;
/** One more session of each person that is in covered talks alone: its job gets its first name from them. */
const LATE = PEOPLE.length;
const LOOKING = 'Still looking at old messages: more may follow.';

let stack: Stack;
let model: Awaited<ReturnType<typeof startModel>>;
let admin: Rest;
let dora: Rest; // the teammate: in no talk, and no rule admits them
let team = ''; // the group of the three
let workspaceId = '';
const people: Record<string, Rest> = {};
const agents: Record<string, { address: string; as: Rest }[]> = {};
const late: Record<string, { address: string; as: Rest }> = {};
let child: ChildProcess | undefined;

const made = async (reply: Promise<Reply>, status = 201): Promise<Json> => {
  const { status: got, body } = await reply;
  expect(got, JSON.stringify(body)).toBe(status);
  return body;
};
/** `run` for each of `all`, twelve at a time. */
const each = async <T, R>(all: T[], run: (one: T) => Promise<R>): Promise<R[]> => {
  const out: R[] = [];
  const next = all.entries();
  const work = async () => {
    for (const [i, one] of next) out[i] = await run(one);
  };
  await Promise.all(Array.from({ length: 12 }, work));
  return out;
};

type Talk = { from: { address: string; as: Rest }; to: { address: string; as: Rest } };
/** `count` messages in the talk of these two: a question, its answer, and notes to and fro. */
const talkOf = async ({ from, to }: Talk, word: string, name: string, count: number) => {
  const send = async (one: Talk['from'], body: Json) =>
    (await made(one.as.post('agent-messages', { from: one.address, ...body }))).data[0];
  const asked = await send(from, {
    to: to.address,
    needsReply: true,
    text: `Which ${word} is ${name} about?`,
  });
  await send(to, { replyTo: asked.ref, text: `The ${word} of ${name}, line 1` });
  for (let i = 2; i < count; i += 1) {
    const [one, other] = i % 2 === 0 ? [from, to] : [to, from];
    await send(one, { to: other.address, text: `The ${word} of ${name}, line ${i}` });
  }
};

/** Every page of a list. */
const pages = async (get: (after: string) => Promise<{ rows: Json[]; next: string | null }>) => {
  const all: Json[] = [];
  for (let next: string | null = ''; next !== null; ) {
    const page = await get(next);
    all.push(...page.rows);
    next = page.next;
  }
  return all;
};
const list = (who: Rest, path: string) =>
  pages(async (cursor) => {
    const more = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const body = await made(who.get(`${path}${more}`), 200);
    return { rows: body.data, next: body.nextCursor };
  });
const log = (who: Rest) =>
  pages(async (before) => {
    const { data } = await made(
      who.get(`agent-messages?limit=100${before ? `&before=${before}` : ''}`),
      200,
    );
    return { rows: data, next: data.length === 100 ? data.at(-1).id : null };
  });

/**
 * All that somebody reads of the messages: the log, every list of the board with each job it names opened, the
 * search, and the talks it opens: every one, or those of `open`.
 */
async function view(who: Rest, open?: string[]) {
  // A list names the jobs of its talks beside them: that is where a job's name and title stand.
  const named = new Map<string, Json>();
  const talkList = pages(async (cursor) => {
    const more = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const body = await made(who.get(`agent-board/talks?list=all&limit=100${more}`), 200);
    for (const job of body.jobs) named.set(job.id, job);
    return { rows: body.data, next: body.nextCursor };
  });
  const [first, talks, notes, messages] = await Promise.all([
    made(who.get('agent-board'), 200),
    talkList,
    list(who, 'agent-board/jobs?limit=100'),
    log(who),
  ]);
  for (const job of first.jobs) named.set(job.id, job);
  const inTalks = await each(
    open ?? talks.map(({ id }) => id as string),
    async (id) =>
      (await made(who.get(`agent-board/talks/${id}`), 200)).messages.map(
        ({ text }: Json) => text,
      ) as string[],
  );
  // Each job opened: what a model wrote about it, and how much the page says there is.
  const jobs = await each(
    [...named.keys()].sort(),
    async (id) => (await who.get(`agent-board/jobs/${id}`)).body as Json,
  );
  // What a model wrote about a talk or a job is found by its words: 'agreed' is in every title of a talk, and
  // 'works' in every title of a job.
  const words = [PAY, MOVE, PLAIN, 'line 1', 'talk7x', 'talk123x', 'agreed', 'works', 'office'];
  const search = await each(words, async (q) => {
    const { found } = await made(who.post('agent-board/search', { q }), 200);
    const { talks: some, jobs: those, notes: lines } = found;
    const hits = [some, those, lines].map(({ data, more }: Json) => [data.length, more]);
    return [
      q,
      ...hits,
      some.data.map(({ talk }: Json) => talk.id),
      those.data.map(({ job }: Json) => job).sort(),
    ];
  });
  const told = (job: Json): string =>
    (job.summary ?? []).map(({ text }: Json) => text as string).join('');
  return {
    olderMessages: first.olderMessages as string | null,
    everything: JSON.stringify([first, talks, [...named.values()], jobs, notes, messages, inTalks]),
    log: messages.map(({ text }) => text as string),
    onBoard: inTalks.flat(),
    /** How many messages the lists say there are in all talks. */
    counted: talks.reduce((sum, talk) => sum + talk.messages, 0),
    /** How many talks and jobs have a title that a model wrote, and how many jobs a summary. */
    titled: [
      talks.filter(({ title }) => String(title).startsWith('They agreed on the ')).length,
      [...named.values()].filter(({ title }) => String(title).startsWith('Works on the ')).length,
      jobs.filter((job) => told(job).startsWith('It wrote about the ')).length,
    ],
    /** What stands where, and how much of it: what would tell that something else is there. */
    shape: {
      talks: talks.map(({ id, title, detail, state, messages: n, jobs: of }) => [
        id,
        title,
        detail,
        state,
        n,
        of,
      ]),
      names: [...named.values()]
        .map(({ id, person, label, title, now, state }) => [id, person, label, title, now, state])
        .sort(),
      jobs: jobs.map((page) => [
        page.job?.id,
        page.job?.label,
        page.job?.title,
        page.job?.now,
        told(page),
        page.summaryMessages,
        page.messages,
        page.notes,
        page.talks?.count,
        page.talks?.more,
      ]),
      counts: ['needs', 'waiting', 'between', 'inside', 'notes'].map((name) => [
        name,
        first[name].count,
        first[name].more,
      ]),
      search,
    },
  };
}
const about = (of: Awaited<ReturnType<typeof view>>, at: number) =>
  of.shape.jobs.filter((job) => String(job[at]).includes(PAY)).length;
/** How many talks and jobs the search finds by `word`: ten at most. */
const hits = (of: Awaited<ReturnType<typeof view>>, word: string): number[] =>
  (of.shape.search.find(([q]) => q === word) as Json[]).slice(1, 3).map(([n]: Json) => n);
const has = (texts: string[], word: string) => texts.filter((text) => text.includes(word)).length;

/** A rule as an admin makes one: written, previewed and switched on. Its own job runs with runJobs. */
const draft = async (sentence: string): Promise<string> => {
  const { id } = await made(
    admin.post('access-rules', { sentence, principalIds: [], groupIds: [team] }),
  );
  await made(admin.post(`access-rules/${id}/preview`), 202);
  await stack.runJobs();
  return id;
};
const activate = async (id: string) =>
  made(admin.post(`access-rules/${id}/activate`), 200) as Promise<Json>;
const remove = async (id: string) => made(admin.del(`access-rules/${id}`), 200) as Promise<Json>;
/** The rule is on and applied, and the job of the older messages is what comes next: nobody ran it yet. */
const applied = async (id: string) => {
  await activate(id);
  expect(await log(dora)).toEqual([]);
};
/** What each text was asked for since the last look: how often. */
const asked = () => {
  const times = new Map<string, number>();
  for (const text of model.state.calls.splice(0).flat())
    times.set(text, (times.get(text) ?? 0) + 1);
  return times;
};
/** The minute's job, and all that it sends. */
const minute = () => stack.runQueue(QUEUES.messageCheckBoard);
/**
 * Every talk and job gets what a model writes about it, as after a quiet half hour: the tick takes 100 of each
 * at a time, jobs first. The times it goes by are put back, so a list shows what it showed.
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

let before: Awaited<ReturnType<typeof view>>; // the teammate's board without the 100
let covered: string[] = []; // the talks with the 100
const all: Record<string, string[]> = {}; // the log of each of the three, with them
const PAID = 'What people are paid';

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
  team = (await made(admin.post('groups', { name: 'team' }))).id;
  for (const name of [...PEOPLE, 'dora']) {
    await made(admin.post('members', { email: `${name}@test`, role: 'editor' }));
    const person = rest(stack, await stack.token(`${name}@test`));
    if (name === 'dora') {
      dora = person;
      continue;
    }
    people[name] = person;
    await made(admin.post(`groups/${team}/members`, { email: `${name}@test` }));
    const agent = await made(
      person.post('agents', { name: `${name}-laptop`, owner: `${name}@test` }),
    );
    const { key } = await made(person.post(`agents/${agent.id}/keys`, {}));
    agents[name] = [];
    const as = rest(stack, key);
    await made(admin.patch('/v1/workspaces/kenso', { agentMessages: true }), 200);
    for (let i = 0; i <= EACH; i += 1) {
      const body = { harness: 'claude-code', session: randomUUID(), state: 'working' };
      const { address } = await made(as.put('agent-sessions', body), 200);
      if (i < EACH) agents[name].push({ address, as });
      else late[name] = { address, as };
    }
  }
  await made(admin.post('folders', { path: 'team' }));
  await made(admin.post('memories', { text: 'The office opens at nine', folder: 'team' }));
  await made(admin.put('loop/settings', { enabled: true, monthlyCapCents: 100_000 }), 200);
  const [row] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
  workspaceId = row?.id;

  const pairs = [
    [0, 1],
    [1, 2],
    [2, 0],
  ].flatMap(([one, other]) =>
    Array.from({ length: EACH * EACH }, (_, i) => ({
      from: agents[PEOPLE[one as number] as string]?.[i % EACH] as Talk['from'],
      to: agents[PEOPLE[other as number] as string]?.[Math.floor(i / EACH)] as Talk['to'],
    })),
  );
  // Spread over the three pairs of people.
  const spread = pairs
    .map((pair, i) => ({ pair, at: (i * 7) % pairs.length }))
    .sort((a, b) => a.at - b.at);
  const talks = spread.slice(0, TALKS).map(({ pair }, i) => ({ pair, i }));
  const sizes = (count: number, messages: number) =>
    Array.from({ length: count }, (_, i) => Math.floor(((i + 1) * messages) / count)).map(
      (sum, i, sums) => sum - (sums[i - 1] ?? 0),
    );
  const plain = talks.slice(COVERED_TALKS);
  const few = sizes(plain.length, MESSAGES - COVERED);
  // Two of a pair of sessions never write at once, but a session does with two others.
  await each(plain, ({ pair, i }) =>
    talkOf(
      pair,
      i < COVERED_TALKS + 5 ? MOVE : PLAIN,
      `talk${i}x`,
      few[i - COVERED_TALKS] as number,
    ),
  );
  await stack.runJobs();
  await summarized();
  before = await view(dora);
  expect(before.log).toHaveLength(MESSAGES - COVERED);
  // Each talk and each job has its title from the model, and none is about pay yet.
  expect(before.titled).toEqual([TALKS - COVERED_TALKS, JOBS, JOBS]);
  expect(before.everything).not.toContain(PAY);
  const paid = sizes(COVERED_TALKS, COVERED);
  // The first three are between the late sessions, each with the next person's.
  const lates = PEOPLE.map((name, i) => ({
    from: late[name] as Talk['from'],
    to: late[PEOPLE[(i + 1) % LATE] as string] as Talk['to'],
  }));
  await each(talks.slice(0, COVERED_TALKS), ({ pair, i }) =>
    talkOf(lates[i] ?? pair, PAY, `talk${i}x`, paid[i] as number),
  );
  await stack.runJobs();
  await summarized();
  const now = await view(dora, []);
  expect(has(now.log, PAY)).toBe(COVERED);
  // With no rule the teammate reads what was written about them too: the titles of the 15 talks, the names of
  // the three jobs that began with them, the summary of each job that is in one, and finds talks and jobs by
  // that word. A job that had its name before keeps it, so only its summary tells.
  expect(now.titled).toEqual([TALKS, JOBS + LATE, JOBS + LATE]);
  expect(now.shape.talks.filter(([, title]) => String(title).includes(PAY))).toHaveLength(
    COVERED_TALKS,
  );
  // A job's title stands at 2 of its row, its summary at 4.
  expect(about(now, 2)).toBe(LATE);
  expect(about(now, 4)).toBeGreaterThan(LATE);
  expect(hits(before, PAY)).toEqual([0, 0]);
  expect(hits(now, PAY)).toEqual([10, 10]);
  const known = new Set(before.shape.talks.map(([id]) => id));
  covered = now.shape.talks.map(([id]) => id).filter((id) => !known.has(id));
  expect(covered).toHaveLength(COVERED_TALKS);
  for (const name of PEOPLE) all[name] = (await log(people[name] as Rest)).map(({ text }) => text);
}, 300_000);
afterEach(() => {
  model.state.before = async () => {};
  model.state.calls.length = 0;
});
afterAll(async () => {
  child?.kill('SIGKILL');
  model?.stop();
  await stack?.stop();
});

type Shape = Awaited<ReturnType<typeof view>>['shape'];
/**
 * A board without what a model wrote about the jobs' second matter. A rule that came and went took the names
 * that told of it: a name stays as it was written under both rules, and a summary until the job's next message.
 */
const lessMove = (shape: Shape): Shape => {
  const less = (cell: unknown) =>
    typeof cell === 'string' ? cell.replace(`${MOVE} and `, '') : cell;
  return {
    ...shape,
    names: shape.names.map((row) => row.map(less)),
    jobs: shape.jobs.map((row) => row.map(less)),
    search: shape.search.map((row) =>
      row[0] === MOVE ? [...row.slice(0, 2), null, ...row.slice(3, 5), null] : row,
    ),
  };
};
/**
 * What the teammate reads once the rule about pay judged everything: their board of before the 100, with every
 * title, name, summary and hit of the search. `second`: a second rule was on meanwhile, and is gone.
 */
const expectJudged = async (second = false) => {
  await summarized();
  const now = await view(dora);
  expect(now.olderMessages).toBeNull();
  expect(now.everything).not.toContain(PAY);
  expect(now.log).toEqual(before.log);
  expect(now.onBoard).toHaveLength(MESSAGES - COVERED);
  expect(new Set(now.onBoard)).toEqual(new Set(before.onBoard));
  expect(now.titled).toEqual(before.titled);
  if (second) expect(lessMove(now.shape)).toEqual(lessMove(before.shape));
  else expect(now.shape).toEqual(before.shape);
  // Who is in the talks, and whom the rule admits, sees what they always saw.
  for (const name of PEOPLE) {
    const theirs = await view(people[name] as Rest, covered);
    expect([name, theirs.log]).toEqual([name, all[name]]);
    expect([name, theirs.counted, has(theirs.onBoard, PAY)]).toEqual([name, MESSAGES, COVERED]);
  }
};
const expectAll = async () => {
  await summarized();
  const now = await view(dora, covered);
  expect(now.olderMessages).toBeNull();
  expect(now.log).toEqual(all.alice);
  expect([now.counted, has(now.onBoard, PAY)]).toEqual([MESSAGES, COVERED]);
  // Every talk has its title again. A job whose name went with the rule gets one at its next message.
  expect(now.titled).toEqual([TALKS, JOBS, JOBS]);
  expect(hits(now, PAY)[0]).toBe(10);
};

it.skipIf(onImage)(
  'opens what the rule does not cover to the teammate, and nothing tells of the rest',
  async () => {
    const id = await draft(PAID);
    asked();
    await applied(id);
    expect((await made(dora.get('agent-board'), 200)).olderMessages).toBe(LOOKING);
    // While it is being looked at each of the three reads what they sent and got, as before.
    const own = all.alice?.length as number;
    const alices = await log(people.alice as Rest);
    expect(alices.length).toBeGreaterThan(0);
    expect(alices.length).toBeLessThan(own);
    await stack.runJobs();
    await expectJudged();
    const times = asked();
    expect(times.size).toBe(MESSAGES);
    expect([...new Set(times.values())]).toEqual([1]);
    // Nothing is left for the minute.
    await minute();
    expect(asked().size).toBe(0);
    await remove(id);
    await stack.runJobs();
    await expectAll();
  },
  180_000,
);

it.skipIf(onImage)(
  'goes on after its worker was killed, and asks again only about what was out then',
  async () => {
    const id = await draft(PAID);
    asked();
    await activate(id);
    // The rule's own job, and not the one it sends: that one is a process of its own.
    await stack.adminSql`update workspaces set agent_messages = false where id = ${workspaceId}`;
    await stack.runJobs();
    await stack.adminSql`update workspaces set agent_messages = true where id = ${workspaceId}`;
    expect(await log(dora)).toEqual([]);
    const env = stack.ctx?.env as Json;
    const running = spawn(
      process.execPath,
      [fileURLToPath(new URL('older-worker.ts', import.meta.url)), workspaceId],
      {
        env: {
          PATH: process.env.PATH,
          FAKE_MODEL_KEY: process.env.FAKE_MODEL_KEY,
          ...model.env,
          DATABASE_URL: stack.workerUrl,
          DATABASE_WORKER_URL: stack.workerUrl,
          DATABASE_LOOP_URL: stack.loopUrl,
          ONEBRAIN_KEK_FILE: env.ONEBRAIN_KEK_FILE,
          PUBLIC_URL: stack.url,
          EMBEDDINGS: 'fake',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    child = running;
    let said = '';
    running.stdout.on('data', (data) => {
      said += data;
    });
    running.stderr.on('data', (data) => {
      said += data;
    });
    model.state.before = async (call) => {
      if (call === 40) running.kill('SIGKILL');
    };
    const [code, signal] = await once(running, 'exit');
    expect([code, signal, said]).toEqual([null, 'SIGKILL', expect.any(String)]);
    model.state.before = async () => {};
    const read = (await log(dora)).map(({ text }) => text as string);
    expect(read.length).toBeGreaterThan(0);
    expect(read.length).toBeLessThan(MESSAGES - COVERED);
    expect(has(read, PAY)).toBe(0);
    // The minute finds what is left.
    await minute();
    await expectJudged();
    const times = asked();
    expect(times.size).toBe(MESSAGES);
    const twice = [...times.values()].filter((n) => n > 1);
    expect(twice.length).toBeLessThanOrEqual(8 * 20);
    expect(twice.every((n) => n === 2)).toBe(true);
    await remove(id);
    await stack.runJobs();
    await expectAll();
  },
  180_000,
);

it.skipIf(onImage)(
  'goes by a second rule that is switched on while it works',
  async () => {
    const id = await draft(PAID);
    const second = await draft('Where the office may move to');
    await activate(id);
    asked();
    model.state.before = async (call) => {
      if (call === 40) await activate(second);
    };
    await stack.runJobs();
    model.state.before = async () => {};
    await minute();
    const now = await view(dora);
    expect(now.olderMessages).toBeNull();
    expect(now.everything).not.toContain(PAY);
    expect(now.everything).not.toContain(MOVE);
    const others = before.log.filter((text) => !text.includes(MOVE));
    expect(now.log).toEqual(others);
    expect(now.onBoard).toHaveLength(others.length);
    for (const name of PEOPLE) {
      const theirs = (await log(people[name] as Rest)).map(({ text }) => text);
      expect([name, theirs]).toEqual([name, all[name]]);
    }
    // The second one goes, and with it all that it alone kept.
    await remove(second);
    await stack.runJobs();
    await minute();
    await expectJudged(true);
    await remove(id);
    await stack.runJobs();
    await expectAll();
  },
  180_000,
);

it.skipIf(onImage)(
  'ends when the rule is removed while it works, and everything opens',
  async () => {
    const id = await draft(PAID);
    await activate(id);
    asked();
    model.state.before = async (call) => {
      if (call === 40) await remove(id);
    };
    await stack.runJobs();
    expect(asked().size).toBeLessThan(MESSAGES);
    await expectAll();
    await minute();
    expect(asked().size).toBe(0);
  },
  180_000,
);
