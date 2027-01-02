// DEV-34829, on a running stack: One Brain wakes an agent through a webhook when a message needs it,
// one task at a time. The issue's acceptance criteria, against an HTTP receiver on this machine:
//   1. A question to an agent with a webhook calls it, within a second for 95 of 100, with the bearer
//      key and the message's ref in the body. A note calls nothing.
//   2. Three questions to an agent that takes one task at a time fire one after another, each when
//      the one before is answered, and every asker is told its place.
//   3. A receiver that answers 500 is tried again, with a pause that grows, and then the asker is told.
//   4. An address in a private range is refused when it is set and again when it is called.
//   5. The key is in no log line, no audit event and no API response.
// The sixth, a real Help Bot routine that is woken and answers, cannot run here: it is open.
// Beside them: the time a task has, the text in the body, a webhook that switches itself off after a
// day of failed calls, who may set one, and messages switched off.
// And what the security check of pull request 1049 asked for: only the person an address answers for
// sets its webhook and reads where it calls, the text goes only to an address that person gave, a
// receiver that hangs delays no other address, an agent with no key that can take is not called, and
// a message that an access rule covers since it was sent is not called for.
// And what its code review asked for: a message the agent took is not called for again and its asker
// is told nothing, whatever the receiver answered, and the worker's stop waits for no receiver.
//
// In this process only (ONEBRAIN_ACCEPTANCE_API_URL is not set, and the stack's ctx is there): the
// worker's listener (apps/worker/src/wakes.ts) runs here, on the worker's database role, beside a
// receiver on 127.0.0.1, which a container of the built image cannot reach. The job "Lint, types,
// tests" runs this file (scripts/ci/acceptance-once.sh).
// The call itself, with every range it refuses: packages/domain/test/messages/wake-call.test.ts.
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { QUEUES } from '@onebrain/core';
import { createDb, type Db } from '@onebrain/db';
import {
  notWokenText,
  placeText,
  refusal,
  switchedOffText,
  tickWakes,
  type WorkerDeps,
} from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { jobs } from '../../../worker/src/jobs/index.ts';
import { startWakes, stopBeside } from '../../../worker/src/wakes.ts';
import { until } from './agent-messages-world.ts';
import {
  type Json,
  type Reply,
  type Rest,
  rest,
  runCli,
  type Stack,
  startStack,
} from './helpers.ts';

// Made up for this run, and looked for everywhere afterwards. No dash in them, so each is one word
// wherever it would stand.
const KEY = `wakekey${Math.random().toString(36).slice(2, 12)}`;
const URL_SECRET = `urlsecret${Math.random().toString(36).slice(2, 12)}`;

type Call = { at: number; path: string; headers: IncomingHttpHeaders; body: Json };

let stack: Stack;
let workerDb: Db;
let deps: WorkerDeps;
let wakes: { stop(): Promise<void> };
let server: Server;
let hangs: Server; // a receiver that takes a call and never answers it
let hung: string; // its address
/** The messages it was called for. */
const hanging: string[] = [];
let hook: string; // the receiver's address, with a secret in its path
/** What the receiver got, in order, and what it answers. */
const calls: Call[] = [];
let answerWith = 200;
/** While set, the receiver takes a call and answers it only when this is over. */
let hold: Promise<void> | null = null;

let admin: Rest;
let bob: Rest;
let bobToken: string;
let bobId: string;
let carol: Rest;
let grokId: string;
let grokKey: string; // bob's agent that runs only when it is called
let burstId: string; // another one, which takes every question at once
let laptop: Rest; // bob's Claude Code
let askers: [string, string, string]; // three of its sessions
/** Every line the API and the worker logged, and every body the API answered with. */
const logged: string[] = [];
const answered: string[] = [];

const made = async (reply: Promise<Reply>, status = 201): Promise<Json> => {
  const { status: got, body } = await reply;
  expect(got, JSON.stringify(body)).toBe(status);
  return body;
};
const mcp = async (bearer: string, method: string, params: Json = {}): Promise<Json> => {
  const response = await fetch(`${stack.url}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as Json).result;
};
/** What the agent reads of the tool's answer: each text of it. */
const message = async (bearer: string, args: Json): Promise<string[]> => {
  const result = await mcp(bearer, 'tools/call', { name: 'message', arguments: args });
  return result.content.map((item: Json) => item.text as string);
};
const session = async (as: Rest, name: string): Promise<string> =>
  (
    await made(
      as.put('agent-sessions', { harness: 'claude-code', session: name, state: 'working' }),
      200,
    )
  ).address;
const waiting = async (as: Rest, address: string): Promise<Json[]> =>
  (await made(as.get(`agent-messages/waiting?session=${address}`), 200)).data;
/** A question from one of the laptop's sessions. Answers its id and its ref. */
const ask = async (from: string, to: string, text: string): Promise<{ id: string; ref: string }> =>
  (await made(laptop.post('agent-messages', { from, to, text, needsReply: true }))).data[0];
/** The calls the receiver got for a message, by the id in the body. */
const callsFor = (id: string): Call[] => calls.filter(({ body }) => body.id === id);
const called = (id: string, count = 1, limitMs = 20_000): Promise<Call[]> =>
  until(
    `call ${count} for ${id}`,
    () => (callsFor(id).length >= count ? callsFor(id) : null),
    limitMs,
  );
/** The agent takes what waits and answers a question. */
const answer = async (key: string, ref: string, text: string) =>
  expect((await message(key, { reply_to: ref, text }))[0]).toMatch(/^\{"sent":"/);
const webhook = async (as: Rest = bob, id: string = grokId): Promise<Json> =>
  made(as.get(`agents/${id}/webhook`), 200);
/** The wake row of a message, read as the superuser. */
const wake = async (messageId: string): Promise<Json> => {
  const [row] = await stack.adminSql`
    select state, task, place, tell, attempts, status, fault, closed_why as why,
           closed_at is not null as closed
      from agent_wakes where message_id = ${messageId}`;
  return row as Json;
};
/** What One Brain told a session, by a word of it. */
const told = async (address: string, word: string): Promise<Json[]> =>
  (await waiting(laptop, address)).filter(({ show }) => (show as string).includes(word));

/** Waits until One Brain has told a session something with that word in it, and answers it. */
const hears = (address: string, word: string): Promise<Json> =>
  until(`${address} is told`, async () => (await told(address, word))[0] ?? null);

const onImage = Boolean(process.env.ONEBRAIN_ACCEPTANCE_API_URL);

describe.skipIf(onImage)('a wake webhook', () => {
  beforeAll(async () => {
    // Every line that is logged from here on, by the API and by the worker's listener.
    for (const method of ['log', 'error', 'warn', 'info'] as const) {
      vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => {
        logged.push(parts.map(String).join(' '));
      });
    }
    stack = await startStack();
    if (!stack.ctx) throw new Error('this file needs the stack in this process');
    // Every body the API answers a request of this file with.
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
      const response = await realFetch(...args);
      answered.push(await response.clone().text());
      return response;
    });

    server = createServer((request, response) => {
      const parts: Buffer[] = [];
      request.on('data', (part: Buffer) => parts.push(part));
      request.on('end', () => {
        calls.push({
          at: performance.now(),
          path: request.url ?? '',
          headers: request.headers,
          body: JSON.parse(Buffer.concat(parts).toString('utf8')),
        });
        const say = () => response.writeHead(answerWith).end();
        if (hold) void hold.then(say);
        else say();
      });
    });
    await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
    hook = `http://127.0.0.1:${(server.address() as AddressInfo).port}/routines/${URL_SECRET}/fire`;
    hangs = createServer((request) => {
      const parts: Buffer[] = [];
      request.on('data', (part: Buffer) => parts.push(part));
      request.on('end', () => hanging.push(JSON.parse(Buffer.concat(parts).toString('utf8')).id));
    });
    await new Promise<void>((ready) => hangs.listen(0, '127.0.0.1', ready));
    hung = `http://127.0.0.1:${(hangs.address() as AddressInfo).port}/never`;

    await stack.bootstrap('Kenso', 'admin@test', 'kenso');
    admin = rest(stack, await stack.token('admin@test'));
    const agent = async (as: Rest, name: string, owner: string) => {
      const { id } = await made(as.post('agents', { name, owner }));
      return {
        id: id as string,
        key: (await made(as.post(`agents/${id}/keys`, {}))).key as string,
      };
    };
    await made(admin.post('members', { email: 'bob@test', role: 'editor' }));
    await made(admin.post('members', { email: 'carol@test', role: 'editor' }));
    bobToken = await stack.token('bob@test');
    bob = rest(stack, bobToken);
    bobId = (await made(bob.get('/v1/me'), 200)).principal.id;
    carol = rest(stack, await stack.token('carol@test'));
    ({ id: grokId, key: grokKey } = await agent(bob, 'grok', 'bob@test'));
    ({ id: burstId } = await agent(bob, 'burst', 'bob@test'));
    laptop = rest(stack, (await agent(bob, 'bob-laptop', 'bob@test')).key);
    await made(admin.patch('/v1/workspaces/kenso', { agentMessages: true }), 200);
    askers = [
      await session(laptop, 'bobs-first'),
      await session(laptop, 'bobs-second'),
      await session(laptop, 'bobs-third'),
    ];

    // The worker's half, as apps/worker/src/index.ts starts it: its own database role, and a second
    // between the tries of a failed call in place of 5, 30, 120 and 600.
    stack.ctx.env.AGENT_WEBHOOKS_ALLOW_PRIVATE = true;
    workerDb = createDb(stack.workerUrl, { max: 4 });
    deps = { db: workerDb, keys: stack.ctx.keys, env: stack.ctx.env };
    wakes = await startWakes(deps, { retrySeconds: [1, 1] });
  }, 180_000);
  afterAll(async () => {
    hangs?.closeAllConnections();
    hangs?.close();
    await wakes?.stop();
    await workerDb?.$client.end();
    server?.closeAllConnections();
    server?.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await stack?.stop();
  });

  it('is set by the agent’s owner with the command line, the key from standard input, and shown without it', async () => {
    // A webhook wakes an address: an agent without one has none.
    expect(await bob.put(`agents/${grokId}/webhook`, { url: hook, key: KEY })).toMatchObject({
      status: 409,
      body: { error: { code: 'conflict' } },
    });
    await made(bob.put(`agents/${grokId}/address`, { address: 'help-bot' }), 200);
    expect((await bob.get(`agents/${grokId}/webhook`)).status).toBe(404);

    // The key is no argument: a shell would keep it.
    const none = await runCli(stack, ['admin', 'agents', 'webhook', 'set', 'grok', '--url', hook], {
      token: bobToken,
      stdin: '',
    });
    expect(none.code).toBe(2);
    expect(none.stderr).toContain('give the key on stdin');
    const set = await runCli(
      stack,
      ['admin', 'agents', 'webhook', 'set', 'help-bot', '--url', hook],
      {
        token: bobToken,
        stdin: `${KEY}\n`,
      },
    );
    expect([set.code, set.stderr]).toEqual([0, '']);
    expect(set.stdout).toBe(
      [
        'address           help-bot',
        `url               ${hook}`,
        'webhook           on',
        'one at a time     on (120 minutes for a task)',
        'text in the call  off',
        'questions         0 open, 0 waiting',
        '',
      ].join('\n'),
    );
    answered.push(set.stdout, none.stdout, none.stderr);

    const shown = await webhook();
    expect(shown).toEqual({
      address: 'help-bot',
      url: hook,
      on: true,
      oneAtATime: true,
      taskMinutes: 120,
      sendText: false,
      setAt: expect.any(String),
      open: 0,
      waiting: 0,
      held: false,
      calls: [],
    });
    // An admin of the workspace is not the person bob's agent answers for: they see that it is there
    // and how it does, and never where it calls.
    const { url: _, ...withoutUrl } = shown;
    expect(await made(admin.get(`agents/${grokId}/webhook`), 200)).toEqual(withoutUrl);
    // Another member, the agent itself, a key of the owner's, and a key of the agent for one folder,
    // which is not the address while a key that opens everything is there: nothing, on any route.
    const narrow = (await made(bob.post(`agents/${grokId}/keys`, { pathPrefix: 'narrow' }))).key;
    for (const other of [carol, rest(stack, grokKey), laptop, rest(stack, narrow)]) {
      expect((await other.get(`agents/${grokId}/webhook`)).status).toBe(403);
      expect((await other.put(`agents/${grokId}/webhook`, { on: false })).status).toBe(403);
      expect((await other.put(`agents/${grokId}/webhook`, { url: hook, key: KEY })).status).toBe(
        403,
      );
      expect((await other.del(`agents/${grokId}/webhook`)).status).toBe(403);
    }
    // An address and its key come together: nobody points the stored key at another address.
    for (const body of [{ url: `${hook}?to=mine` }, { key: 'another-key' }]) {
      expect(await bob.put(`agents/${grokId}/webhook`, body)).toMatchObject({
        status: 400,
        body: { error: { code: 'invalid_request' } },
      });
    }
    expect(
      (await bob.put(`agents/${grokId}/webhook`, { url: hook, key: 'two words' })).status,
    ).toBe(400);
    expect(await webhook()).toEqual(shown);
  }, 120_000);

  it('1. a question calls the webhook within a second, with the key as its bearer and the ref in the body. A note calls nothing', async () => {
    const [first] = askers;
    const [note] = (
      await made(laptop.post('agent-messages', { from: first, to: 'help-bot', text: 'No hurry' }))
    ).data;
    const sentAt = performance.now();
    const question = await ask(first, 'help-bot', 'Which port does staging use?');
    const [call] = await called(question.id);
    expect((call as Call).at - sentAt).toBeLessThan(1_000);
    expect(call).toMatchObject({
      path: `/routines/${URL_SECRET}/fire`,
      headers: {
        authorization: `Bearer ${KEY}`,
        'content-type': 'application/json',
        'user-agent': 'OneBrain-Webhook/1',
      },
    });
    // Small, and without the text: ids and names.
    expect((call as Call).body).toEqual({
      event: 'message',
      workspace: 'kenso',
      to: 'help-bot',
      id: question.id,
      kind: 'question',
      ref: question.ref,
      from: { address: first, kind: 'agent' },
    });
    // The note: no call, and nothing written for one.
    await sleep(500);
    expect(callsFor(note.id)).toEqual([]);
    expect(await wake(note.id)).toBeUndefined();
    expect(calls).toHaveLength(1);

    // The agent, woken, takes both with its key and answers.
    const taken = await message(grokKey, { take: true });
    expect(JSON.parse(taken[0] as string)).toEqual({ you: 'help-bot', messages: 2 });
    expect(await wake(question.id)).toMatchObject({ state: 'called', status: 200, closed: false });
    await answer(grokKey, question.ref, 'Port 9090');
    expect(await wake(question.id)).toMatchObject({
      state: 'called',
      closed: true,
      why: 'answered',
    });
    expect((await webhook()).calls).toEqual([
      {
        id: (call as Call).headers['x-onebrain-wake'],
        kind: 'question',
        state: 'called',
        at: expect.any(String),
        calledAt: expect.any(String),
        tries: 1,
        status: 200,
        fault: null,
      },
    ]);
  });

  it('1. of 100 questions, 95 or more are called for within a second', async () => {
    await made(bob.put(`agents/${burstId}/address`, { address: 'burst-bot' }), 200);
    // It takes every question as it comes: the line of the next test would make them wait.
    const burst = `${hook}?agent=burst`;
    expect(
      await made(
        bob.put(`agents/${burstId}/webhook`, { url: burst, key: KEY, oneAtATime: false }),
        200,
      ),
    ).toMatchObject({ address: 'burst-bot', oneAtATime: false });
    const sent: { id: string; ref: string; at: number }[] = [];
    for (let n = 0; n < 100; n += 1) {
      const at = performance.now();
      sent.push({ ...(await ask(askers[n % 3] as string, 'burst-bot', `Question ${n}`)), at });
    }
    await until('every call', () => sent.every(({ id }) => callsFor(id).length > 0), 30_000);
    const took = sent.map(({ id, at }) => (callsFor(id)[0] as Call).at - at);
    expect(took.filter((ms) => ms < 1_000).length).toBeGreaterThanOrEqual(95);
    for (const { id, ref } of sent) {
      const got = callsFor(id);
      // Once each, with the key and the ref.
      expect(got).toHaveLength(1);
      expect(got[0]).toMatchObject({
        path: `/routines/${URL_SECRET}/fire?agent=burst`,
        headers: { authorization: `Bearer ${KEY}` },
        body: { id, ref, kind: 'question', to: 'burst-bot' },
      });
    }
    const shown = await webhook(bob, burstId);
    expect([shown.open, shown.waiting, shown.calls.length]).toEqual([100, 0, 20]);
    // The line is over: its webhook goes, and nobody is told anything, as nothing waited.
    expect((await bob.del(`agents/${burstId}/webhook`)).status).toBe(204);
  }, 120_000);

  it('2. three questions to an agent that takes one task at a time fire one after another, and each asker is told its place', async () => {
    const before = calls.length;
    const one = await ask(askers[0], 'help-bot', 'First: which region?');
    await called(one.id);
    const two = await ask(askers[1], 'help-bot', 'Second: which plan?');
    const three = await ask(askers[2], 'help-bot', 'Third: which owner?');
    // The second and the third wait, and their askers read their place. A notice of One Brain,
    // which does not wake them: they need not do anything.
    const second = await hears(askers[1], two.ref);
    const third = await hears(askers[2], three.ref);
    expect(second).toMatchObject({ kind: 'notice', wake: false });
    expect(second.show).toContain(placeText('help-bot', two.ref, 1, 120));
    expect(placeText('help-bot', two.ref, 1, 120)).toBe(
      `help-bot takes one task at a time, and 1 question is before your question ${two.ref}. It is called for yours once that one is answered, or 2 hours after it began. You need not ask again.`,
    );
    expect(third.show).toContain(placeText('help-bot', three.ref, 2, 120));
    expect(await told(askers[0], one.ref)).toEqual([]);
    expect(await wake(two.id)).toMatchObject({ state: 'waiting', place: 2, tell: null });
    expect(await wake(three.id)).toMatchObject({ state: 'waiting', place: 3, tell: null });
    expect(await webhook()).toMatchObject({ open: 1, waiting: 2 });
    expect(calls.length - before).toBe(1);

    // The agent, woken for the first, is handed that one alone.
    const taken = await message(grokKey, { take: true });
    expect(JSON.parse(taken[0] as string)).toEqual({ you: 'help-bot', messages: 1 });
    expect(taken[2]).toContain('First: which region?');
    expect(taken[2]).not.toContain('Second');

    // An answer to a question of its own is not held back by the task it is on.
    const own = JSON.parse(
      (
        await message(grokKey, { to: askers[0], text: 'Which account?', needs_reply: true })
      )[0] as string,
    ) as { asked: string; id: string };
    expect(own).toMatchObject({ asked: askers[0], id: expect.any(String) });
    const [reply] = (
      await made(
        laptop.post('agent-messages', { from: askers[0], replyTo: own.id, text: 'The main one' }),
      )
    ).data;
    const [answerCall] = await called(reply.id);
    expect((answerCall as Call).body).toMatchObject({ kind: 'answer', ref: own.id });
    expect(JSON.parse((await message(grokKey, { take: true }))[0] as string).messages).toBe(1);
    expect(callsFor(two.id)).toEqual([]);

    // The first is answered: the second is called for, and only then.
    const answeredAt = performance.now();
    await answer(grokKey, one.ref, 'Frankfurt');
    const [secondCall] = await called(two.id);
    expect((secondCall as Call).at - answeredAt).toBeLessThan(1_000);
    expect(callsFor(three.id)).toEqual([]);
    expect(await webhook()).toMatchObject({ open: 1, waiting: 1 });
    const next = await message(grokKey, { take: true });
    expect(JSON.parse(next[0] as string).messages).toBe(1);
    expect(next[2]).toContain('Second: which plan?');
    await answer(grokKey, two.ref, 'The team plan');
    await called(three.id);
    expect((await message(grokKey, { take: true }))[2]).toContain('Third: which owner?');
    await answer(grokKey, three.ref, 'Bob');
    expect(await webhook()).toMatchObject({ open: 0, waiting: 0 });
    // In order, once each.
    expect(calls.slice(before).map(({ body }) => body.id)).toEqual([
      one.id,
      reply.id,
      two.id,
      three.id,
    ]);
  }, 120_000);

  it('a task that got no answer in its time gives its turn to the next', async () => {
    await made(bob.put(`agents/${grokId}/webhook`, { taskMinutes: 90 }), 200);
    const slow = await ask(askers[0], 'help-bot', 'A long one');
    await called(slow.id);
    const next = await ask(askers[1], 'help-bot', 'A short one');
    const place = await hears(askers[1], next.ref);
    expect(place.show).toContain('or 90 minutes after it began');
    await sleep(300);
    expect(callsFor(next.id)).toEqual([]);
    // Ninety minutes later, as the minute's job finds it.
    await stack.adminSql`
      update agent_wakes set opened_at = now() - interval '91 minutes' where message_id = ${slow.id}`;
    await stack.runQueue(QUEUES.messageWake);
    await called(next.id);
    expect(await wake(slow.id)).toMatchObject({ state: 'called', closed: true, why: 'time' });
    // The first is still the agent's to answer.
    expect(JSON.parse((await message(grokKey, { take: true }))[0] as string).messages).toBe(2);
    await answer(grokKey, slow.ref, 'Done');
    await answer(grokKey, next.ref, 'Done too');
    await made(bob.put(`agents/${grokId}/webhook`, { taskMinutes: 120 }), 200);
  }, 60_000);

  it('3. a receiver that answers 500 is tried again with a pause, and then the asker is told', async () => {
    answerWith = 500;
    const question = await ask(askers[2], 'help-bot', 'Are you there?');
    // Three tries here (one, and two more a second apart), where a server makes five.
    const tries = await called(question.id, 3);
    answerWith = 200;
    expect(tries).toHaveLength(3);
    // The same call each time, by its header: a receiver that started on the first can drop the rest.
    expect(new Set(tries.map(({ headers }) => headers['x-onebrain-wake'])).size).toBe(1);
    expect((tries[1] as Call).at - (tries[0] as Call).at).toBeGreaterThanOrEqual(900);
    expect((tries[2] as Call).at - (tries[1] as Call).at).toBeGreaterThanOrEqual(900);

    // The asker is told, as the answer that ends its wait: it wakes.
    const notice = await hears(askers[2], `could not be woken for your question ${question.ref}`);
    expect(notice).toMatchObject({ kind: 'answer', wake: true });
    expect(notice.show).toContain(`answer="${question.ref}"`);
    expect(notice.show).toContain(notWokenText('help-bot', question.ref, false));
    expect(await wake(question.id)).toMatchObject({
      state: 'failed',
      attempts: 3,
      status: 500,
      fault: 'status',
      tell: null,
      closed: true,
      why: 'failed',
    });
    await sleep(1_200);
    expect(callsFor(question.id)).toHaveLength(3);
    expect((await webhook()).calls[0]).toMatchObject({
      state: 'failed',
      tries: 3,
      status: 500,
      fault: 'status',
    });
    expect((await webhook()).failingSince).toEqual(expect.any(String));

    // The question still waits at the address: when the agent next calls, it takes and answers it.
    const taken = await message(grokKey, { take: true });
    expect(taken[2]).toContain('Are you there?');
    await answer(grokKey, question.ref, 'Now I am');
    const reply = await hears(askers[2], 'Now I am');
    expect(reply).toMatchObject({ kind: 'answer', wake: true });
  }, 60_000);

  it('3. a question the agent took is not called for again, though its receiver answered 500: its asker is told nothing, and the next question stays in line. The same for an answer', async () => {
    // By the minute's job, with the listener stopped, so that the test says when each try goes out.
    await wakes.stop();
    let open = (): void => {};
    try {
      const before = calls.length;
      answerWith = 500;
      hold = new Promise<void>((done) => {
        open = done;
      });
      const first = await ask(askers[0], 'help-bot', 'Did the call reach you?');
      // The only try this run makes: when it fails, it gives up.
      const last = tickWakes(deps, { retrySeconds: [], timeoutMs: 60_000 });
      await called(first.id);
      // The receiver started the agent before it answers: the agent takes the question during the try.
      const taken = await message(grokKey, { take: true });
      expect(taken[2]).toContain('Did the call reach you?');
      hold = null;
      open();
      expect(await last).toMatchObject({ called: 0, failed: 1, told: 0 });
      expect(await wake(first.id)).toMatchObject({
        state: 'called',
        attempts: 1,
        status: 500,
        fault: 'status',
        tell: null,
        closed: false,
      });

      // A second question, and the answer to a question of the agent's own.
      const second = await ask(askers[1], 'help-bot', 'And after that one?');
      const own = JSON.parse(
        (
          await message(grokKey, { to: askers[2], text: 'Which branch?', needs_reply: true })
        )[0] as string,
      ) as { id: string };
      const [reply] = (
        await made(
          laptop.post('agent-messages', { from: askers[2], replyTo: own.id, text: 'main' }),
        )
      ).data;
      // One try for the answer, which fails, with a second until the next. The second question is
      // not called for: the first still has its turn.
      expect(await tickWakes(deps, { retrySeconds: [1] })).toMatchObject({ called: 0, failed: 1 });
      expect(callsFor(reply.id)).toHaveLength(1);
      expect(await wake(reply.id)).toMatchObject({ state: 'due', attempts: 1, status: 500 });
      expect(await wake(second.id)).toMatchObject({ state: 'waiting', place: 2 });
      expect((await hears(askers[1], second.ref)).show).toContain(
        placeText('help-bot', second.ref, 1, 120),
      );
      // The agent asks by itself before the next try, and takes the answer.
      expect(JSON.parse((await message(grokKey, { take: true }))[0] as string).messages).toBe(1);
      await sleep(1_100);
      expect(await tickWakes(deps, { retrySeconds: [1] })).toMatchObject({ called: 0, failed: 0 });
      expect(await wake(reply.id)).toMatchObject({
        state: 'dropped',
        attempts: 1,
        status: 500,
        fault: 'status',
        tell: null,
      });

      // One call each and no more, nobody was told that the agent could not be woken, and the
      // second question is still in line.
      await stack.runQueue(QUEUES.messageWake);
      expect(calls.slice(before).map(({ body }) => body.id)).toEqual([first.id, reply.id]);
      expect(await told(askers[0], 'could not be woken')).toEqual([]);
      expect(await wake(second.id)).toMatchObject({ state: 'waiting', attempts: 0 });
      expect(await webhook()).toMatchObject({ open: 1, waiting: 1 });

      // The first is answered: now the second is called for.
      answerWith = 200;
      await answer(grokKey, first.ref, 'It did');
      expect(await tickWakes(deps)).toMatchObject({ called: 1, failed: 0 });
      expect(callsFor(second.id)).toHaveLength(1);
      expect((await message(grokKey, { take: true }))[2]).toContain('And after that one?');
      await answer(grokKey, second.ref, 'Then yours');
    } finally {
      answerWith = 200;
      hold = null;
      open();
      wakes = await startWakes(deps, { retrySeconds: [1, 1] });
    }
  }, 120_000);

  it('4. an address in a private range is refused when it is set, and again when it is called', async () => {
    const env = (stack.ctx as NonNullable<Stack['ctx']>).env;
    const before = await webhook();
    env.AGENT_WEBHOOKS_ALLOW_PRIVATE = false;
    try {
      for (const url of [
        hook, // http, and loopback
        'https://127.0.0.1/fire',
        'https://localhost/fire',
        'https://10.0.0.8/fire',
        'https://172.16.4.1/fire',
        'https://192.168.1.10/fire',
        'https://169.254.169.254/latest/meta-data/',
        'https://[::1]/fire',
        'https://[::ffff:10.0.0.8]/fire',
        'https://[fd00:ec2::254]/fire',
        'https://[fe80::1]/fire',
        'https://2130706433/fire',
        'https://user:pass@example.com/fire',
        'ftp://example.com/fire',
        // Any port but 443: the server asks no port of anybody what listens there.
        'https://8.8.8.8:5432/',
        'https://8.8.8.8:22/',
        'https://example.com:8443/fire',
        // The three IPv6 addresses the security check got through.
        'https://[::ffff:0:127.0.0.1]/fire',
        'https://[3fff::1]/fire',
        'https://[5f00::1]/fire',
      ]) {
        const refused = await bob.put(`agents/${grokId}/webhook`, { url, key: KEY });
        expect([url, refused.status, refused.body.error?.code]).toEqual([
          url,
          400,
          'invalid_request',
        ]);
        // What it says names no address.
        expect(refused.body.error.message).not.toMatch(/127\.|10\.0|169\.254|example\.com/);
      }
      expect(await webhook()).toEqual(before);

      // The address that is set was fine when it was: the same check runs before every call.
      const heard = calls.length;
      const question = await ask(askers[0], 'help-bot', 'Can you hear me?');
      await until('every try', async () => (await wake(question.id))?.state === 'failed');
      expect(await wake(question.id)).toMatchObject({
        attempts: 3,
        status: null,
        fault: 'address',
      });
      expect(calls).toHaveLength(heard);
      await hears(askers[0], `could not be woken for your question ${question.ref}`);
      env.AGENT_WEBHOOKS_ALLOW_PRIVATE = true;
      await message(grokKey, { take: true });
      await answer(grokKey, question.ref, 'Now, yes');
    } finally {
      env.AGENT_WEBHOOKS_ALLOW_PRIVATE = true;
    }
  }, 60_000);

  it('the body holds the text only where the owner asked for it', async () => {
    expect(await made(bob.put(`agents/${grokId}/webhook`, { sendText: true }), 200)).toMatchObject({
      sendText: true,
      url: hook,
    });
    const question = await ask(askers[0], 'help-bot', 'Which colour is the door?');
    const [call] = await called(question.id);
    expect((call as Call).body).toEqual({
      event: 'message',
      workspace: 'kenso',
      to: 'help-bot',
      id: question.id,
      kind: 'question',
      ref: question.ref,
      from: { address: askers[0], kind: 'agent' },
      text: 'Which colour is the door?',
    });
    // A call that was taken ends the count of failures.
    expect((await webhook()).failingSince).toBeUndefined();
    await message(grokKey, { take: true });
    await answer(grokKey, question.ref, 'Green');
    // The security check's three steps. The owner has the text on, an admin gives an address of
    // their own with its key, and the owner switches the text on again without an address. The
    // admin's step is refused now, so the text still goes to the address the owner gave.
    const admins = `${hook}?by=admin`;
    expect(await admin.put(`agents/${grokId}/webhook`, { url: admins, key: KEY })).toMatchObject({
      status: 403,
      body: { error: { code: 'forbidden' } },
    });
    expect(await made(bob.put(`agents/${grokId}/webhook`, { sendText: true }), 200)).toMatchObject({
      sendText: true,
      url: hook,
    });
    const second = await ask(askers[0], 'help-bot', 'TEXTTHREE secret words');
    const [mine] = await called(second.id);
    expect(mine).toMatchObject({
      path: `/routines/${URL_SECRET}/fire`,
      body: { text: 'TEXTTHREE secret words' },
    });
    expect(calls.filter(({ path }) => path.includes('by=admin'))).toEqual([]);
    await message(grokKey, { take: true });
    await answer(grokKey, second.ref, 'Blue');
    await made(bob.put(`agents/${grokId}/webhook`, { sendText: false }), 200);
  });

  it('an admin who is not the agent’s owner switches its webhook off or removes it, and no more', async () => {
    const before = await webhook();
    const theirs = `agents/${grokId}/webhook`;
    // No address of their own, no key, no text, no time of a task, no line, and not on.
    for (const body of [
      { url: `${hook}?by=admin`, key: KEY },
      { url: `${hook}?by=admin`, key: KEY, on: false },
      { sendText: true },
      { sendText: false },
      { taskMinutes: 2_147_483_647 },
      { oneAtATime: false },
      { on: true },
      {},
    ]) {
      const refused = await admin.put(theirs, body);
      expect([body, refused.status, refused.body.error?.message]).toEqual([
        body,
        403,
        'Only the person this address answers for sets its webhook. A workspace admin can switch it off (on: false) or remove it',
      ]);
    }
    expect(await webhook()).toEqual(before);
    // Off: they see that it is, and still not where it calls.
    const off = await made(admin.put(theirs, { on: false }), 200);
    expect(off).toMatchObject({ address: 'help-bot', on: false, sendText: false });
    expect(off.url).toBeUndefined();
    const shown = await runCli(stack, ['admin', 'agents', 'webhook', 'show', 'help-bot'], {
      token: await stack.token('admin@test'),
    });
    expect(shown.stdout).toContain('url               (only who set it reads it)\n');
    expect(shown.stdout).toContain('webhook           off\n');
    expect(shown.stdout).not.toContain(URL_SECRET);
    answered.push(shown.stdout);
    expect((await admin.put(theirs, { on: true })).status).toBe(403);
    // Its owner switches it on again: the address and the key stayed theirs.
    expect(await made(bob.put(theirs, {}), 200)).toMatchObject({ on: true, url: hook });

    // An agent of the workspace nobody was picked for answers for no person: an admin sets its
    // webhook and reads where it calls, as before, and it never sends a text.
    const { id: opsId } = await made(admin.post('agents', { name: 'ops' }));
    await made(admin.put(`agents/${opsId}/address`, { address: 'ops-bot' }), 200);
    const ours = `${hook}?agent=ops`;
    expect(
      await made(admin.put(`agents/${opsId}/webhook`, { url: ours, key: KEY }), 200),
    ).toMatchObject({ address: 'ops-bot', url: ours, sendText: false });
    expect((await admin.put(`agents/${opsId}/webhook`, { sendText: true })).status).toBe(403);
    expect(
      (await admin.put(`agents/${opsId}/webhook`, { url: ours, key: KEY, sendText: true })).status,
    ).toBe(403);
    expect((await bob.get(`agents/${opsId}/webhook`)).status).toBe(403);
    expect((await admin.del(`agents/${opsId}/webhook`)).status).toBe(204);
  });

  it('a receiver that hangs delays no other address, in the listener’s pass or in the minute’s job', async () => {
    // burst-bot calls an address that takes the call and never answers.
    const stuckAt = { url: hung, key: KEY, oneAtATime: false };
    await made(bob.put(`agents/${burstId}/webhook`, stuckAt), 200);
    const stuck = await ask(askers[1], 'burst-bot', 'Hm?');
    await until('the call hangs', () => hanging.includes(stuck.id));
    // While it hangs, for its 10 seconds, questions for help-bot are called for at once.
    for (const text of ['Are you held up?', 'And now?']) {
      const sentAt = performance.now();
      const question = await ask(askers[0], 'help-bot', text);
      const [call] = await called(question.id);
      expect((call as Call).at - sentAt).toBeLessThan(1_000);
      await message(grokKey, { take: true });
      await answer(grokKey, question.ref, 'No');
    }
    expect(await wake(stuck.id)).toMatchObject({ state: 'due', attempts: 1, status: null });
    // And a second question for burst-bot waits behind the first: one address, one lane.
    const behind = await ask(askers[2], 'burst-bot', 'Me too?');
    await sleep(300);
    expect(hanging).not.toContain(behind.id);
    expect(await wake(behind.id)).toMatchObject({ state: 'due', attempts: 0 });

    // The minute's job, which is all a server has whose database address passes no NOTIFY on: with
    // the listener stopped, a second workspace with a receiver that hangs and one that answers.
    // burst-bot's line starts anew for it.
    expect((await bob.del(`agents/${burstId}/webhook`)).status).toBe(204);
    hangs.closeAllConnections();
    await wakes.stop();
    await made(bob.put(`agents/${burstId}/webhook`, stuckAt), 200);
    await stack.bootstrap('Harbor', 'harbor@test', 'harbor');
    const harborToken = await stack.token('harbor@test');
    const harbor = rest(stack, harborToken, 'harbor');
    await made(harbor.patch('/v1/workspaces/harbor', { agentMessages: true }), 200);
    const one = async (name: string, url: string) => {
      const { id } = await made(harbor.post('agents', { name, owner: 'harbor@test' }));
      await made(harbor.post(`agents/${id}/keys`, {}));
      await made(harbor.put(`agents/${id}/address`, { address: `${name}-bot` }), 200);
      await made(harbor.put(`agents/${id}/webhook`, { url, key: KEY }), 200);
    };
    await one('slow', hung);
    await one('quick', `${hook}?workspace=harbor`);
    const { id: deskId } = await made(
      harbor.post('agents', { name: 'desk', owner: 'harbor@test' }),
    );
    const desk = rest(stack, (await made(harbor.post(`agents/${deskId}/keys`, {}))).key, 'harbor');
    const from = (
      await made(
        desk.put('agent-sessions', { harness: 'claude-code', session: 'desk', state: 'working' }),
        200,
      )
    ).address;
    const asks = async (as: Rest, sender: string, to: string): Promise<string> =>
      (await made(as.post('agent-messages', { from: sender, to, text: 'Now?', needsReply: true })))
        .data[0].id;
    try {
      const heard = hanging.length;
      // In each workspace one question for the receiver that hangs, then one for the one that answers.
      const slowHere = await asks(laptop, askers[1], 'burst-bot');
      const quickHere = await ask(askers[0], 'help-bot', 'And by the job?');
      const slowThere = await asks(desk, from, 'slow-bot');
      const quickThere = await asks(desk, from, 'quick-bot');
      const startedAt = performance.now();
      const tick = tickWakes(deps, { timeoutMs: 3_000, retrySeconds: [] });
      // Both that answer are called at once, whichever workspace the job began with.
      const [here] = await called(quickHere.id);
      const [there] = await called(quickThere);
      expect((here as Call).at - startedAt).toBeLessThan(1_000);
      expect((there as Call).at - startedAt).toBeLessThan(1_000);
      expect(there).toMatchObject({ body: { workspace: 'harbor', to: 'quick-bot' } });
      await until('both hang', () => hanging.length >= heard + 2);
      expect(hanging).toEqual(expect.arrayContaining([slowHere, slowThere]));
      const done = await tick;
      expect(done.called).toBeGreaterThanOrEqual(2);
      expect(done.failed).toBeGreaterThanOrEqual(2);
      expect(await wake(slowThere)).toMatchObject({ state: 'failed', fault: 'timeout' });
      await message(grokKey, { take: true });
      await answer(grokKey, quickHere.ref, 'Yes');
    } finally {
      hangs.closeAllConnections();
      // burst-bot's line is over: its webhook goes, and the listener is back.
      expect((await bob.del(`agents/${burstId}/webhook`)).status).toBe(204);
      wakes = await startWakes(deps, { retrySeconds: [1, 1] });
    }
  }, 120_000);

  it('the worker’s stop waits for no receiver, in the listener or in the minute’s job: with 20 calls that hang and 25 more due it is over within its bound, and what was cut is called when its lease is over', async () => {
    // The questions are sent with the listener stopped, so that all are due when it starts, however
    // long sending them takes.
    await wakes.stop();
    let restarted = false;
    try {
      await made(
        bob.put(`agents/${burstId}/webhook`, { url: hung, key: KEY, oneAtATime: false }),
        200,
      );
      const heard = hanging.length;
      const out = () => hanging.length - heard;
      const sent: string[] = [];
      for (let n = 0; n < 45; n += 1) {
        sent.push((await ask(askers[n % 3] as string, 'burst-bot', `Stuck ${n}`)).id);
      }
      type Row = { state: string; attempts: number; status: number | null; leased: boolean };
      const rows = async (): Promise<Row[]> => [
        ...(await stack.adminSql<Row[]>`
          select state, attempts, status, next_at > now() as leased from agent_wakes
           where message_id = any (${sent}::uuid[])`),
      ];
      const tries = async () => (await rows()).reduce((sum, { attempts }) => sum + attempts, 0);
      const leaseOver = () => stack.adminSql`
        update agent_wakes set next_at = now()
         where message_id = any (${sent}::uuid[]) and next_at > now()`;
      /** In how many milliseconds a stop is over, with this in place of the queue's. */
      const stopped = async (
        listener: typeof wakes | null,
        stopping: AbortController,
        queueStop: () => Promise<void>,
      ): Promise<number> => {
        const startedAt = performance.now();
        await stopBeside(listener, { stop: queueStop }, stopping);
        return performance.now() - startedAt;
      };

      // The listener. 20 calls are out, for their 10 seconds, and 25 are due behind them. The code
      // before waited for those, for the 20 that the lane took next, and for the rest.
      const listener = await startWakes(deps, { retrySeconds: [1, 1] });
      await until('20 calls hang', () => out() >= 20);
      const listenerStopsAt = performance.now();
      let queueStopsAt = Number.POSITIVE_INFINITY;
      const listenerTook = await stopped(listener, new AbortController(), async () => {
        queueStopsAt = performance.now();
      });
      expect(listenerTook).toBeLessThan(8_000);
      // The queue's stop began with it, not after it.
      expect(queueStopsAt - listenerStopsAt).toBeLessThan(1_000);
      // No further call was taken, and the ones that were cut are written as nothing: still due,
      // one try counted, and taken until their lease is over.
      await sleep(1_000);
      expect(out()).toBe(20);
      const left = await rows();
      expect(left.map(({ state }) => state)).toEqual(sent.map(() => 'due'));
      const cut = left.filter(({ attempts }) => attempts === 1);
      expect(cut).toHaveLength(20);
      expect(cut.every(({ status, leased }) => status === null && leased)).toBe(true);
      expect(left.filter(({ attempts }) => attempts === 0)).toHaveLength(25);

      // The minute's job, with all of them due again. The queue's stop waits for a job that runs,
      // and aborts its signal only after 30 seconds: the job hears of the stop by `stopping`.
      await leaseOver();
      const stopping = new AbortController();
      const job = jobs[QUEUES.messageWake]({ ...deps, stopping: stopping.signal }, {});
      await until('20 calls of the job hang', () => out() >= 40);
      expect(await stopped(null, stopping, () => job)).toBeLessThan(8_000);
      await sleep(1_000);
      expect(out()).toBe(40);
      expect((await rows()).every(({ state }) => state === 'due')).toBe(true);
      expect(await tries()).toBe(40);

      // The leases are over, as a minute later, and the address answers now: the next worker calls
      // every one of them, once.
      await made(
        bob.put(`agents/${burstId}/webhook`, { url: `${hook}?agent=burst`, key: KEY }),
        200,
      );
      await leaseOver();
      wakes = await startWakes(deps, { retrySeconds: [1, 1] });
      restarted = true;
      await until('every call is written', async () =>
        (await rows()).every(({ state }) => state === 'called'),
      );
      expect(sent.map((id) => callsFor(id).length)).toEqual(sent.map(() => 1));
      expect(await tries()).toBe(85);
    } finally {
      hangs.closeAllConnections();
      if (!restarted) wakes = await startWakes(deps, { retrySeconds: [1, 1] });
      // The line is over: its webhook goes, and nobody is told, as nothing waits.
      expect((await bob.del(`agents/${burstId}/webhook`)).status).toBe(204);
    }
  }, 120_000);

  it('an agent with no key that can take a message is not called: its questions wait, and calls go on when a key works', async () => {
    const before = calls.length;
    // The large-deletion guard paused its one key that opens everything. Its key for one folder is
    // no key of an open address, so nothing can take.
    const [paused] = await stack.adminSql`
      update agent_keys set paused_at = now(), pause_reason = 'large_deletions'
       where agent_principal_id = ${grokId} and path_prefix is null returning key_id as "keyId"`;
    const first = await ask(askers[0], 'help-bot', 'While you are paused?');
    const second = await ask(askers[1], 'help-bot', 'And me?');
    await sleep(700);
    expect(calls).toHaveLength(before);
    expect(await wake(first.id)).toMatchObject({ state: 'new', attempts: 0, tell: null });
    expect(await wake(second.id)).toMatchObject({ state: 'new', attempts: 0, tell: null });
    // As without a webhook: nobody is told anything, and the setting says why nothing is called.
    expect(await told(askers[0], first.ref)).toEqual([]);
    expect(await told(askers[1], second.ref)).toEqual([]);
    expect(await webhook()).toMatchObject({ on: true, held: true, open: 0, waiting: 2 });
    const shown = await runCli(stack, ['admin', 'agents', 'webhook', 'show', 'help-bot'], {
      token: bobToken,
    });
    expect(shown.stdout).toContain(
      'calls             wait: no key of the agent can take a message now (paused, expired or revoked)\n',
    );
    answered.push(shown.stdout);
    // The minute's job leaves them too.
    await stack.runQueue(QUEUES.messageWake);
    expect(calls).toHaveLength(before);

    // An admin lifts the pause: the line starts where it stood, the first question first.
    const resumedAt = performance.now();
    await made(admin.post(`agents/${grokId}/keys/${paused?.keyId}/resume`), 200);
    const [call] = await called(first.id);
    expect((call as Call).at - resumedAt).toBeLessThan(1_000);
    expect(await webhook()).toMatchObject({ held: false, open: 1, waiting: 1 });
    await hears(askers[1], second.ref);
    expect(callsFor(second.id)).toEqual([]);
    await message(grokKey, { take: true });
    await answer(grokKey, first.ref, 'Here again');
    await called(second.id);
    await message(grokKey, { take: true });
    await answer(grokKey, second.ref, 'You too');
    expect(calls.length - before).toBe(2);
  }, 60_000);

  it('a message that an access rule covers since it was sent is not called for, and its sender is told as for a refused one', async () => {
    await made(bob.put(`agents/${grokId}/webhook`, { sendText: true }), 200);
    // carol's agent asks bob's: two people, so the access rules decide what bob's agent may read.
    const { id: hersId } = await made(
      carol.post('agents', { name: 'carols', owner: 'carol@test' }),
    );
    const hers = rest(stack, (await made(carol.post(`agents/${hersId}/keys`, {}))).key);
    const from = await session(hers, 'carols-first');
    const first = await ask(askers[0], 'help-bot', 'What is on the list?');
    await called(first.id);
    const [second] = (
      await made(
        hers.post('agent-messages', {
          from,
          to: 'help-bot',
          text: 'RULETEXT what the rule covers',
          needsReply: true,
        }),
      )
    ).data as { id: string; ref: string }[];
    const own = await ask(askers[2], 'help-bot', 'RULETEXT of my own');
    await until('they wait', async () => (await wake(own.id))?.state === 'waiting');
    expect(await wake((second as { id: string }).id)).toMatchObject({ state: 'waiting', place: 2 });
    // While they wait in line a rule is switched on that admits the admin alone, and the check of
    // older messages finds that it covers both: as it writes that, by hand here.
    const [me] = await stack.adminSql`select id from principals where email = 'admin@test'`;
    const [workspace] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
    const [rule] = await stack.adminSql`
      insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by, activated_at)
      values (${workspace?.id}, '\\x00', 'active', ${[me?.id]}::uuid[], ${me?.id}, now())
      returning id`;
    const { id: secondId, ref: secondRef } = second as { id: string; ref: string };
    await stack.adminSql`
      update agent_messages set access_keys = ${[rule?.id]}::uuid[], access_checked_at = now()
       where id in (${secondId}, ${own.id})`;
    const hersTold = async (word: string): Promise<Json[]> =>
      (await waiting(hers, from)).filter(({ show }) => (show as string).includes(word));
    try {
      // carol's turn comes: bob's agent may not be handed her question now, so nothing is sent for
      // it, the text least of all, and her agent reads what the sender of a refused message reads.
      const before = calls.length;
      await message(grokKey, { take: true });
      await answer(grokKey, first.ref, 'Three things');
      const [notice] = await until('carol’s agent is told', async () => {
        const found = await hersTold('an access rule may cover what it says');
        return found.length > 0 ? found : null;
      });
      expect(notice).toMatchObject({ kind: 'answer', wake: true });
      expect(notice?.show).toContain(`answer="${secondRef}"`);
      expect(notice?.show).toContain(refusal('help-bot', 'covered'));
      expect(await wake(secondId)).toMatchObject({
        state: 'failed',
        attempts: 1,
        status: null,
        fault: 'gone',
        tell: null,
        closed: true,
      });
      // The line goes on behind it. What bob's own agent asked is bob's agent's to read whatever a
      // rule says, as when it takes it: that one is called for, with its text.
      const [mine] = await called(own.id);
      expect(mine).toMatchObject({ body: { text: 'RULETEXT of my own' } });
      expect(callsFor(secondId)).toEqual([]);
      expect(calls.length - before).toBe(1);
      expect(
        calls.filter(({ body }) => JSON.stringify(body).includes('what the rule covers')),
      ).toEqual([]);
      // Told once, and the agent is handed its own person's question and not carol's.
      expect(await hersTold('an access rule may cover')).toHaveLength(1);
      const taken = await message(grokKey, { take: true });
      expect(JSON.parse(taken[0] as string).messages).toBe(1);
      expect(taken[2]).toContain('RULETEXT of my own');
      await answer(grokKey, own.ref, 'Yours, yes');
    } finally {
      await stack.adminSql`
        update agent_messages set access_keys = null where id in (${secondId}, ${own.id})`;
      await stack.adminSql`delete from access_rules where id = ${rule?.id}`;
    }
    // The rule is gone: the question is the agent's again when it next calls.
    expect((await message(grokKey, { take: true }))[2]).toContain('RULETEXT what the rule covers');
    await answer(grokKey, secondRef, 'Now I may say');
    await made(bob.put(`agents/${grokId}/webhook`, { sendText: false }), 200);
  }, 60_000);

  it('a person’s fixed address has a webhook too, set by them alone', async () => {
    await made(bob.put(`members/${bobId}/address`, { address: 'bobs-claude' }), 200);
    const mine = `${hook}?person=bob`;
    expect((await carol.put(`members/${bobId}/webhook`, { url: mine, key: KEY })).status).toBe(403);
    expect((await laptop.put(`members/${bobId}/webhook`, { url: mine, key: KEY })).status).toBe(
      403,
    );
    expect(
      await made(bob.put(`members/${bobId}/webhook`, { url: mine, key: KEY }), 200),
    ).toMatchObject({ address: 'bobs-claude', url: mine, on: true });
    const question = await ask(askers[0], 'bobs-claude', 'Lunch?');
    const [call] = await called(question.id);
    expect(call).toMatchObject({
      path: `/routines/${URL_SECRET}/fire?person=bob`,
      body: { to: 'bobs-claude', ref: question.ref },
    });
    // An admin sees its calls, not where it calls, and sets nothing but off.
    const seen = await made(admin.get(`members/${bobId}/webhook`), 200);
    expect(seen.calls).toHaveLength(1);
    expect(seen.url).toBeUndefined();
    expect((await admin.put(`members/${bobId}/webhook`, { url: mine, key: KEY })).status).toBe(403);
    expect((await admin.put(`members/${bobId}/webhook`, { taskMinutes: 5 })).status).toBe(403);
    expect(await made(admin.put(`members/${bobId}/webhook`, { on: false }), 200)).toMatchObject({
      on: false,
    });
    expect((await bob.del(`members/${bobId}/webhook`)).status).toBe(204);
    expect((await bob.get(`members/${bobId}/webhook`)).status).toBe(404);
  });

  it('a webhook whose calls failed for a day switches itself off, and tells its owner and who waited', async () => {
    // A day of failed calls, as the row says it: the next one that fails is the last.
    answerWith = 500;
    await stack.adminSql`update agent_webhooks h set failing_since = now() - interval '25 hours'
                          from agent_addresses a where a.id = h.address_id and a.address = 'help-bot'`;
    const first = await ask(askers[0], 'help-bot', 'Still there?');
    await until('it is off', async () => (await webhook()).on === false);
    answerWith = 200;
    expect(callsFor(first.id)).toHaveLength(1);
    const off = await webhook();
    expect(off).toMatchObject({ on: false, offWhy: 'failed', offAt: expect.any(String), open: 0 });
    // Whoever asked is told, and the owner, through an agent of theirs that runs.
    const asker = await hears(askers[0], `could not be woken for your question ${first.ref}`);
    expect(asker.show).toContain(notWokenText('help-bot', first.ref, false));
    const owner = await until('the owner is told', async () => {
      for (const address of askers) {
        const [found] = await told(address, 'switched it off');
        if (found) return found;
      }
      return null;
    });
    expect(owner.show).toContain(switchedOffText('help-bot'));
    // One event of One Brain's own, with no address and no key.
    const events = await stack.adminSql`
      select resource_kind as kind, detail from audit_events
       where action = 'agent.webhook' and detail ->> 'why' = 'failed'`;
    expect([...events]).toEqual([
      {
        kind: 'agent_address',
        detail: { on: false, why: 'failed', failingSince: expect.any(String) },
      },
    ]);
    // Off: a question is not called for and waits for the agent's next call, as before DEV-34829.
    const heard = calls.length;
    const later = await ask(askers[1], 'help-bot', 'And now?');
    await sleep(500);
    expect(calls).toHaveLength(heard);
    expect(await wake(later.id)).toBeUndefined();
    expect(JSON.parse((await message(grokKey, { take: true }))[0] as string).messages).toBe(2);
    await answer(grokKey, first.ref, 'Yes');
    await answer(grokKey, later.ref, 'Yes');

    // Its owner switches it on again where it was set: the address and the key stayed.
    const on = await runCli(stack, ['admin', 'agents', 'webhook', 'set', 'grok'], {
      token: bobToken,
    });
    expect([on.code, on.stderr]).toEqual([0, '']);
    expect(on.stdout).toContain('webhook           on\n');
    answered.push(on.stdout);
    const again = await webhook();
    expect(again).toMatchObject({ on: true, url: hook });
    expect(again.offWhy).toBeUndefined();
    expect(again.failingSince).toBeUndefined();
    const question = await ask(askers[0], 'help-bot', 'Back?');
    expect((await called(question.id))[0]).toMatchObject({
      headers: { authorization: `Bearer ${KEY}` },
    });
    await message(grokKey, { take: true });
    await answer(grokKey, question.ref, 'Back');
  }, 60_000);

  it('switched off by its owner, the line is dropped and whoever waited is told. Removed, it is gone with its key', async () => {
    const open = await ask(askers[0], 'help-bot', 'One');
    await called(open.id);
    const waits = await ask(askers[1], 'help-bot', 'Two');
    await until('it waits', async () => (await wake(waits.id))?.state === 'waiting');
    const off = await runCli(stack, ['admin', 'agents', 'webhook', 'off', 'help-bot'], {
      token: bobToken,
    });
    expect([off.code, off.stdout, off.stderr]).toEqual([0, 'off\n', '']);
    const notice = await hears(askers[1], `could not be woken for your question ${waits.ref}`);
    expect(notice.show).toContain(notWokenText('help-bot', waits.ref, true));
    expect(await wake(waits.id)).toMatchObject({ state: 'dropped', why: 'off' });
    expect(callsFor(waits.id)).toEqual([]);
    const shown = await runCli(stack, ['admin', 'agents', 'webhook', 'show', 'help-bot'], {
      token: bobToken,
    });
    expect(shown.stdout).toContain('webhook           off\n');
    answered.push(shown.stdout);
    // Both still wait at the address.
    expect(JSON.parse((await message(grokKey, { take: true }))[0] as string).messages).toBe(2);

    // 5, the stored half: neither the key nor the address is in the row as it was typed.
    const [row] = await stack.adminSql`
      select h.key_enc as key, h.url_enc as url from agent_webhooks h
        join agent_addresses a on a.id = h.address_id where a.address = 'help-bot'`;
    expect(Buffer.from(row?.key).includes(KEY)).toBe(false);
    expect(Buffer.from(row?.url).includes(URL_SECRET)).toBe(false);

    const removed = await runCli(
      stack,
      ['admin', 'agents', 'webhook', 'off', 'help-bot', '--remove'],
      { token: bobToken },
    );
    expect([removed.code, removed.stdout, removed.stderr]).toEqual([0, 'removed\n', '']);
    expect((await bob.get(`agents/${grokId}/webhook`)).status).toBe(404);
    expect((await bob.del(`agents/${grokId}/webhook`)).status).toBe(404);
    const [left] = await stack.adminSql`
      select count(*)::int from agent_webhooks h join workspaces w on w.id = h.workspace_id
       where w.slug = 'kenso'`;
    expect(left?.count).toBe(0);
  }, 60_000);

  it('with messages switched off, every route of a webhook is not found', async () => {
    await made(bob.put(`agents/${grokId}/webhook`, { url: hook, key: KEY }), 200);
    await made(admin.patch('/v1/workspaces/kenso', { agentMessages: false }), 200);
    try {
      expect((await bob.get(`agents/${grokId}/webhook`)).status).toBe(404);
      expect((await bob.put(`agents/${grokId}/webhook`, { on: false })).status).toBe(404);
      expect((await bob.del(`agents/${grokId}/webhook`)).status).toBe(404);
      expect((await bob.get(`members/${bobId}/webhook`)).status).toBe(404);
    } finally {
      await made(admin.patch('/v1/workspaces/kenso', { agentMessages: true }), 200);
    }
    expect((await webhook()).on).toBe(true);
  });

  it('5. the key is in no log line, no audit event and no API response, and the address in no log line or audit event', async () => {
    // What was set and read above, through the routes and the command line: every body the API gave.
    answered.push(
      JSON.stringify((await made(admin.get('agents'), 200)).data),
      JSON.stringify((await made(admin.get('members'), 200)).data),
      JSON.stringify((await made(admin.get('audit?limit=200'), 200)).data),
      JSON.stringify((await made(laptop.get('agent-messages?limit=100'), 200)).data),
    );
    expect(answered.length).toBeGreaterThan(200);
    expect(answered.filter((body) => body.includes(KEY))).toEqual([]);
    // Lines were logged, and none has the key or the address's secret.
    expect(logged.some((line) => line.includes('A wake webhook did not take a call'))).toBe(true);
    expect(logged.filter((line) => line.includes(KEY) || line.includes(URL_SECRET))).toEqual([]);
    // The audit log: who set it and how, never where to or with which key.
    const events = await stack.adminSql`
      select action, resource_kind as kind, detail::text as detail from audit_events
       where action like 'agent.webhook%'`;
    expect(events.length).toBeGreaterThan(10);
    expect(
      events.filter(({ detail }) => /wakekey|urlsecret|127\.0\.0\.1/.test(detail ?? '')),
    ).toEqual([]);
    const [set] = await stack.adminSql`
      select actor_principal_id as actor, resource_id as id, detail from audit_events
       where action = 'agent.webhook' and resource_kind = 'agent' order by occurred_at, id limit 1`;
    expect(set).toEqual({
      actor: bobId,
      id: grokId,
      detail: {
        address: 'help-bot',
        on: true,
        oneAtATime: true,
        taskMinutes: 120,
        sendText: false,
        newUrl: true,
      },
    });
    // What a call left behind: ids, times and numbers.
    const columns = await stack.adminSql`
      select column_name as name from information_schema.columns
       where table_name = 'agent_wakes' and data_type in ('text', 'bytea', 'jsonb')`;
    expect(columns.map(({ name }) => name).sort()).toEqual([
      'closed_why',
      'fault',
      'state',
      'tell',
    ]);
  });
});
