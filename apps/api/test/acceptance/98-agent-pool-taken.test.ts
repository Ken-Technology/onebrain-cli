// DEV-34831, on a running stack: what the code review of pull request 1049 (the wake webhook) changed,
// held for a pool.
//   1. A question the pool gave a member, which that member took, is with that member, though the
//      member's receiver answered 500: no other member is called for it, the member is not skipped,
//      its asker is told nothing, and the next question of its line stays in line.
//   2. Once the worker stops, a pass moves no further question of a pool on and takes no call: in
//      a pass by itself, in the listener and in the minute's job. What was not moved waits for the
//      next worker, which moves all of it.
//
// In this process only (ONEBRAIN_ACCEPTANCE_API_URL is not set, and the stack's ctx is there). No
// listener but in the second test: each test makes its passes itself, as 98-agent-pool-parked.test.ts
// does, so the tests say when a try goes out and when a stop comes.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { QUEUES } from '@onebrain/core';
import { createDb, type Db, type Tx } from '@onebrain/db';
import { beginWakes, tickWakes, type WorkerDeps } from '@onebrain/domain';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { jobs } from '../../../worker/src/jobs/index.ts';
import { startWakes, stopBeside } from '../../../worker/src/wakes.ts';
import { until } from './agent-messages-world.ts';
import { type Json, type Reply, type Rest, rest, type Stack, startStack } from './helpers.ts';

const POOL = 'help-bot';
/** A receiver: what it got, by the ref in the body, what it answers, and whether it waits first. */
type Receiver = {
  server: Server;
  url: string;
  refs: string[];
  status: number;
  hold: Promise<void> | null;
};
type Member = { id: string; key: string; address: string; hook: Receiver };
type Asked = { id: string; ref: string; to: string; member?: string };

let stack: Stack;
let workerDb: Db;
let deps: WorkerDeps;
let ws: string;
let admin: Rest;
let bob: Rest;
let g1: Member;
let g2: Member;
let laptop: Rest; // bob's Claude Code
let askers: [string, string, string]; // three of its sessions

const made = async (reply: Promise<Reply>, status = 201): Promise<Json> => {
  const { status: got, body } = await reply;
  expect(got, JSON.stringify(body)).toBe(status);
  return body;
};
/** What the agent reads of the tool's answer: each text of it. */
const message = async (bearer: string, args: Json): Promise<string[]> => {
  const response = await fetch(`${stack.url}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'message', arguments: args },
    }),
  });
  expect(response.status).toBe(200);
  const { result } = (await response.json()) as Json;
  return result.content.map((item: Json) => item.text as string);
};
const session = async (as: Rest, name: string): Promise<string> =>
  (
    await made(
      as.put('agent-sessions', { harness: 'claude-code', session: name, state: 'working' }),
      200,
    )
  ).address;
/** A question to an address. Answers its id, its ref, and for a pool the member that got it. */
const ask = async (from: string, to: string, text: string): Promise<Asked> =>
  (await made(laptop.post('agent-messages', { from, to, text, needsReply: true }))).data[0];
const receiver = async (): Promise<Receiver> => {
  const one: Receiver = {
    server: undefined as unknown as Server,
    url: '',
    refs: [],
    status: 200,
    hold: null,
  };
  one.server = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on('data', (part: Buffer) => parts.push(part));
    request.on('end', () => {
      one.refs.push(JSON.parse(Buffer.concat(parts).toString('utf8')).ref as string);
      const say = () => response.writeHead(one.status).end();
      if (one.hold) void one.hold.then(say);
      else say();
    });
  });
  await new Promise<void>((ready) => one.server.listen(0, '127.0.0.1', ready));
  one.url = `http://127.0.0.1:${(one.server.address() as AddressInfo).port}/fire`;
  return one;
};
/** An agent of bob's with a key, a fixed address and a wake webhook of its own. */
const member = async (name: string, address: string): Promise<Member> => {
  const { id } = await made(bob.post('agents', { name, owner: 'bob@test' }));
  const { key } = await made(bob.post(`agents/${id}/keys`, {}));
  await made(bob.put(`agents/${id}/address`, { address }), 200);
  const hook = await receiver();
  await made(bob.put(`agents/${id}/webhook`, { url: hook.url, key: `key-of-${name}` }), 200);
  return { id, key, address, hook };
};
const pause = (of: Member, paused: boolean) =>
  made(bob.put(`agent-pools/${POOL}/members/${of.id}`, { paused }), 200);
/** The pool as who may change it reads it, and one member of it by its address. */
const pool = async (): Promise<Json> => made(bob.get(`agent-pools/${POOL}`), 200);
const memberOf = async (address: string): Promise<Json> =>
  (await pool()).members.find((one: Json) => one.address === address);
/** The wake row of a message, read as the superuser. */
const wake = async (messageId: string): Promise<Json> =>
  (
    await stack.adminSql`
      select state, place, tell, attempts, status, fault, closed_at is not null as closed
        from agent_wakes where message_id = ${messageId}`
  )[0] as Json;
const task = async (messageId: string): Promise<Json> =>
  (
    await stack.adminSql`
      select t.state, t.why, a.address as member
        from agent_pool_tasks t left join agent_addresses a on a.id = t.member_id
       where t.message_id = ${messageId}`
  )[0] as Json;
/** How many questions of the workspace's pools are parked. */
const parked = async (): Promise<number> =>
  (await stack.adminSql`select count(*)::int as n from agent_pool_tasks where state = 'move'`)[0]
    ?.n as number;
/** Everything a session was told and has not confirmed, as its agent reads it. */
const heard = async (address: string): Promise<string[]> =>
  (await made(laptop.get(`agent-messages/waiting?session=${address}`), 200)).data.map(
    ({ show }: Json) => show as string,
  );
/** Who answered a question, as the asker reads it in the answer's tag. Null while there is none. */
const answeredBy = async (address: string, ref: string) => {
  const answer = (await heard(address)).find((show) => show.includes(` answer="${ref}"`));
  return answer ? (/^<onebrain-message from="([^"]*)"/.exec(answer)?.[1] ?? '') : null;
};
/** The agent takes what waits. Answers the refs of the questions it was handed. */
const take = async (of: Member): Promise<string[]> => {
  const taken = (await message(of.key, { take: true })).slice(1).join('\n');
  return [...taken.matchAll(/ question="([^"]+)"/g)].map((found) => found[1] as string);
};
const answer = async (of: Member, ref: string) =>
  expect((await message(of.key, { reply_to: ref, text: `Done by ${of.address}` }))[0]).toMatch(
    /^\{"sent":"/,
  );

const dialect = new PgDialect();
/**
 * The worker's database handle, which says when a pass gives a parked question to a member: `then`
 * runs once, inside the transaction of the first one that goes on or back after `arm`.
 */
const watched = () => {
  let then: (() => void) | null = null;
  const own = (target: object, key: string | symbol): unknown => {
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  };
  const db = new Proxy(workerDb, {
    get(target, key) {
      // The connection itself, as it is: the listener listens on it.
      if (key === '$client') return target.$client;
      if (key !== 'transaction') return own(target, key);
      return (run: (tx: Tx) => Promise<unknown>) =>
        target.transaction((tx) =>
          run(
            new Proxy(tx, {
              get(inner, name) {
                if (name !== 'execute') return own(inner, name);
                return (query: SQL) => {
                  const { sql: text } = dialect.sqlToQuery(query);
                  if (/agent_pool_(moved|back)\(/.test(text)) {
                    const now = then;
                    then = null;
                    now?.();
                  }
                  return inner.execute(query);
                };
              },
            }),
          ),
        );
    },
  });
  return {
    deps: { ...deps, db } satisfies WorkerDeps,
    arm: (run: () => void) => {
      then = run;
    },
  };
};

const onImage = Boolean(process.env.ONEBRAIN_ACCEPTANCE_API_URL);

describe.skipIf(onImage)('a pool, a question its member took, and the worker’s stop', () => {
  beforeAll(async () => {
    stack = await startStack();
    if (!stack.ctx) throw new Error('this file needs the stack in this process');
    await stack.bootstrap('Kenso', 'admin@test', 'kenso');
    admin = rest(stack, await stack.token('admin@test'));
    await made(admin.post('members', { email: 'bob@test', role: 'editor' }));
    bob = rest(stack, await stack.token('bob@test'));
    await made(admin.patch('/v1/workspaces/kenso', { agentMessages: true }), 200);
    stack.ctx.env.AGENT_WEBHOOKS_ALLOW_PRIVATE = true;
    ws = (await stack.adminSql`select id from workspaces where slug = 'kenso'`)[0]?.id as string;

    g1 = await member('grok-1', 'help-bot-1');
    g2 = await member('grok-2', 'help-bot-2');
    const { id } = await made(bob.post('agents', { name: 'bob-laptop', owner: 'bob@test' }));
    laptop = rest(stack, (await made(bob.post(`agents/${id}/keys`, {}))).key as string);
    askers = [
      await session(laptop, 'bobs-first'),
      await session(laptop, 'bobs-second'),
      await session(laptop, 'bobs-third'),
    ];
    workerDb = createDb(stack.workerUrl, { max: 4 });
    deps = { db: workerDb, keys: stack.ctx.keys, env: stack.ctx.env };
    await made(bob.put(`agent-pools/${POOL}/members/${g1.id}`, {}), 200);
    await made(bob.put(`agent-pools/${POOL}/members/${g2.id}`, {}), 200);
  }, 240_000);
  afterAll(async () => {
    await workerDb?.$client.end();
    for (const one of [g1, g2]) {
      one?.hook.server.closeAllConnections();
      one?.hook.server.close();
    }
    await stack?.stop();
  });

  it('1. a question its member took stays with it, though the member’s receiver answered 500: no other member is called, the member is not skipped, the asker is told nothing, and the next question stays in line', async () => {
    // Two questions for the first member: the second member is paused while they are sent.
    await pause(g2, true);
    const first = await ask(askers[0], POOL, 'Did the call reach you?');
    const second = await ask(askers[1], POOL, 'And after that one?');
    expect([first.member, second.member]).toEqual(['help-bot-1', 'help-bot-1']);
    await pause(g2, false);
    expect(await memberOf('help-bot-2')).toMatchObject({ takes: true, open: 0, waiting: 0 });

    g1.hook.status = 500;
    let open = (): void => {};
    g1.hook.hold = new Promise<void>((done) => {
      open = done;
    });
    try {
      const run = tickWakes(deps, { retrySeconds: [1, 1], timeoutMs: 60_000 });
      await until('the call for the first question', () => g1.hook.refs.includes(first.ref));
      // The receiver started the agent before it answers: the agent takes the question during the
      // try. Only that one: the second waits for its turn.
      expect(await take(g1)).toEqual([first.ref]);
      g1.hook.hold = null;
      open();
      expect(await run).toMatchObject({ called: 0, failed: 1 });

      // It has reached its member: the call is over, the turn is open, and the pool leaves it there.
      expect(await wake(first.id)).toMatchObject({
        state: 'called',
        attempts: 1,
        status: 500,
        fault: 'status',
        tell: null,
        closed: false,
      });
      expect(await task(first.id)).toEqual({ state: 'at', why: null, member: 'help-bot-1' });
      // The try says nothing about the member: it is not skipped, and nothing of it is parked.
      const its = await memberOf('help-bot-1');
      expect(its).toMatchObject({ takes: true, open: 1, waiting: 1 });
      expect([its.why, its.failingSince]).toEqual([undefined, undefined]);
      expect(await parked()).toBe(0);

      // Later passes, also after the second a failed call waits here for its next try: nothing is
      // called, at this member or at the other, and the other is handed nothing.
      await sleep(1_200);
      for (let n = 0; n < 2; n += 1) {
        expect(await tickWakes(deps, { retrySeconds: [1, 1] })).toMatchObject({
          called: 0,
          failed: 0,
        });
      }
      expect(g1.hook.refs).toEqual([first.ref]);
      expect(g2.hook.refs).toEqual([]);
      expect(await take(g2)).toEqual([]);
      // Whoever asked is told nothing: not that the agent could not be woken, not that nobody of
      // the pool can take the question.
      const told = (await heard(askers[0])).join('\n');
      expect(told).not.toContain('could not be woken');
      expect(told).not.toContain('No agent of');
      // The next question stays in line, behind the one that has its turn, at the same member.
      expect(await wake(second.id)).toMatchObject({ state: 'waiting', place: 2, attempts: 0 });
      expect(await task(second.id)).toEqual({ state: 'at', why: null, member: 'help-bot-1' });
      // The pool counts both in that member's line: a new question goes to the other one.
      const third = await ask(askers[2], POOL, 'For whoever has the shorter line');
      expect(third.member).toBe('help-bot-2');

      // The member answers what it took. Its turn is over: the next of its line is called for,
      // there, and the answer reads as any answer of the pool does.
      g1.hook.status = 200;
      await answer(g1, first.ref);
      expect(await tickWakes(deps, { retrySeconds: [1, 1] })).toMatchObject({
        called: 2,
        failed: 0,
      });
      expect(g1.hook.refs).toEqual([first.ref, second.ref]);
      expect(g2.hook.refs).toEqual([third.ref]);
      expect(await answeredBy(askers[0], first.ref)).toBe(
        'help-bot, member help-bot-1 (another agent of yours)',
      );
      expect(await take(g1)).toEqual([second.ref]);
      await answer(g1, second.ref);
      expect(await take(g2)).toEqual([third.ref]);
      await answer(g2, third.ref);
      await tickWakes(deps);
    } finally {
      g1.hook.status = 200;
      g1.hook.hold = null;
      open();
    }
  }, 180_000);

  it('2. once the worker stops, a pass moves no further question of a pool on and takes no call: in a pass, in the listener and in the minute’s job, and the next worker moves the rest', async () => {
    for (const { hook } of [g1, g2]) hook.refs.length = 0;
    // Twelve questions that wait, as neither member takes a task. Then one member does: a pass
    // gives each of them to it, a question a transaction.
    await pause(g1, true);
    await pause(g2, true);
    const sent: Asked[] = [];
    for (let n = 0; n < 12; n += 1) {
      sent.push(await ask(askers[n % 3] as string, POOL, `Waits ${n}`));
    }
    expect(await parked()).toBe(12);
    await pause(g2, false);
    /** In how many milliseconds a stop is over. */
    const timed = async (stop: Promise<void>): Promise<number> => {
      const startedAt = performance.now();
      await stop;
      return performance.now() - startedAt;
    };
    /** The stops that began, each with how long it took. */
    const stops: { listener?: Promise<number>; job?: Promise<number> } = {};

    // A pass by itself. The stop comes while the first question is given to its member: that one
    // is written, no other is looked at, and no call is taken for it.
    const stopping = new AbortController();
    const alone = watched();
    alone.arm(() => stopping.abort());
    const began = await beginWakes(alone.deps, ws, { signal: stopping.signal });
    expect(began?.calls).toEqual([]);
    expect(await parked()).toBe(11);

    // The listener. It looks for what waits when it starts, and its stop comes as the first.
    const heardBy = watched();
    const listening = startWakes(heardBy.deps, { retrySeconds: [1, 1] });
    heardBy.arm(() => {
      stops.listener = listening.then((listener) =>
        timed(stopBeside(listener, { stop: async () => {} }, new AbortController())),
      );
    });
    expect(
      await until('the listener’s pass gives a question on', () => stops.listener ?? null, 60_000),
    ).toBeLessThan(8_000);
    await sleep(1_000);
    expect(await parked()).toBe(10);

    // The minute's job. The queue's stop waits for a job that runs, and aborts its signal only
    // after 30 seconds: the job hears of the stop by `stopping`, and so does the pool's step in it.
    const jobStopping = new AbortController();
    const inJob = watched();
    const job = jobs[QUEUES.messageWake]({ ...inJob.deps, stopping: jobStopping.signal }, {});
    inJob.arm(() => {
      stops.job = timed(stopBeside(null, { stop: () => job }, jobStopping));
    });
    expect(
      await until('the job’s pass gives a question on', () => stops.job ?? null, 60_000),
    ).toBeLessThan(8_000);
    await sleep(1_000);
    expect(await parked()).toBe(9);
    // Three were given on, one for each stop, and none of them was called for: a pass that was
    // told to stop takes no call.
    expect([g1.hook.refs, g2.hook.refs]).toEqual([[], []]);

    // The next worker: every question that was left goes on, and the member is called for the
    // first of its line, one task at a time.
    expect(await tickWakes(deps, { retrySeconds: [1, 1] })).toMatchObject({ called: 1, failed: 0 });
    expect(await parked()).toBe(0);
    const [at] = await stack.adminSql`
      select count(*)::int as n from agent_pool_tasks t join agent_addresses a on a.id = t.member_id
       where t.state = 'at' and a.address = 'help-bot-2'`;
    expect(at?.n).toBe(12);
    expect(g1.hook.refs).toEqual([]);
    expect(g2.hook.refs).toHaveLength(1);
    expect(sent.map(({ ref }) => ref)).toContain(g2.hook.refs[0]);
    await pause(g1, false);
  }, 240_000);
});
