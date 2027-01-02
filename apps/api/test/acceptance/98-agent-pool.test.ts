// DEV-34831, on a running stack: several agents stand behind one address as a pool, and a question
// to it goes to one of them by load. The issue's acceptance criteria, against HTTP receivers on this
// machine, one for each member:
//   1. Three agents in a pool: nine questions sent at once are taken three at a time, three each.
//   2. A member whose webhook answers 500 gets no task while the other two take all of them, and
//      gets tasks again after a call that was taken.
//   3. A member that says `busy until` a time gets nothing before it.
//   4. A question to a member's own address goes to that member only.
//   5. A sender that may not message one member cannot reach it through the pool.
//   6. `find` shows the pool with each member's open and waiting counts.
// Beside them: a pool of one, who may change a pool, and the answer that names the pool and the member.
//
// In this process only (ONEBRAIN_ACCEPTANCE_API_URL is not set, and the stack's ctx is there): the
// worker's listener runs here beside the receivers on 127.0.0.1, as in 98-wake-webhook.test.ts.
// What the database decides is in packages/db/test/agent-pools.test.ts, and what a key for one
// folder reads of a pool's messages in apps/api/test/mcp/agent-pool-folder-key.test.ts.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDb, type Db } from '@onebrain/db';
import { noMemberText, type WorkerDeps } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startWakes } from '../../../worker/src/wakes.ts';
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

const POOL = 'help-bot';
/** A receiver: what it got, by the ref in the body, and what it answers. */
type Receiver = { server: Server; url: string; refs: string[]; status: number };
type Member = { id: string; key: string; address: string; hook: Receiver };
type Asked = { id: string; ref: string; to: string; member?: string };

let stack: Stack;
let workerDb: Db;
let wakes: { stop(): Promise<void> };
let admin: Rest;
let bob: Rest;
let bobToken: string;
let carol: Rest;
let members: [Member, Member, Member];
let narrow: Member; // bob's agent whose only key is for one folder: a teammate cannot write to it
let laptop: Rest; // bob's Claude Code
let askers: [string, string, string]; // three of its sessions
let carols: Rest; // carol's Claude Code
let carolsAsker: string;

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
const ask = async (from: string, to: string, text: string, as: Rest = laptop): Promise<Asked> =>
  (await made(as.post('agent-messages', { from, to, text, needsReply: true }))).data[0];
/** The pool as who may change it reads it, and one member of it by its address. */
const pool = async (name = POOL): Promise<Json> => made(bob.get(`agent-pools/${name}`), 200);
const memberOf = async (address: string): Promise<Json> =>
  (await pool()).members.find((one: Json) => one.address === address);
/** The agent, woken, takes what waits and answers every question. Answers the refs it answered. */
const work = async (of: Member): Promise<string[]> => {
  const taken = (await message(of.key, { take: true })).slice(1).join('\n');
  const refs = [...taken.matchAll(/ question="([^"]+)"/g)].map((found) => found[1] as string);
  for (const ref of refs) {
    const said = await message(of.key, { reply_to: ref, text: `Done by ${of.address}` });
    expect(said[0]).toMatch(/^\{"sent":"/);
  }
  return refs;
};
/** Everything a session was told and has not confirmed, as its agent reads it. */
const heard = async (address: string, as: Rest = laptop): Promise<string[]> =>
  (await made(as.get(`agent-messages/waiting?session=${address}`), 200)).data.map(
    ({ show }: Json) => show as string,
  );
/** Who answered a question, as the asker reads it in the answer's tag. Null while there is none. */
const answeredBy = async (address: string, ref: string, as: Rest = laptop) => {
  const answer = (await heard(address, as)).find((show) => show.includes(` answer="${ref}"`));
  return answer ? (/^<onebrain-message from="([^"]*)"/.exec(answer)?.[1] ?? '') : null;
};
/** The members work until each of these questions has its answer. Answers who answered each. */
const drain = async (
  asked: { from: string; ref: string; as?: Rest }[],
  by: Member[] = members,
): Promise<string[]> =>
  until(
    'every question is answered',
    async () => {
      for (const one of by) await work(one);
      const from = await Promise.all(
        asked.map(({ from, ref, as }) => answeredBy(from, ref, as ?? laptop)),
      );
      return from.every((who) => who !== null) ? (from as string[]) : null;
    },
    60_000,
  );
const cli = async (...args: string[]) => {
  const ran = await runCli(stack, ['admin', 'agents', 'pool', ...args], { token: bobToken });
  expect([ran.code, ran.stderr], ran.stdout).toEqual([0, '']);
  return ran.stdout;
};
const receiver = async (): Promise<Receiver> => {
  const one: Receiver = { server: undefined as unknown as Server, url: '', refs: [], status: 200 };
  one.server = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on('data', (part: Buffer) => parts.push(part));
    request.on('end', () => {
      one.refs.push(JSON.parse(Buffer.concat(parts).toString('utf8')).ref as string);
      response.writeHead(one.status).end();
    });
  });
  await new Promise<void>((ready) => one.server.listen(0, '127.0.0.1', ready));
  one.url = `http://127.0.0.1:${(one.server.address() as AddressInfo).port}/fire`;
  return one;
};
const named = (member: string | undefined) =>
  members.find(({ address }) => address === member) as Member;

const onImage = Boolean(process.env.ONEBRAIN_ACCEPTANCE_API_URL);

describe.skipIf(onImage)('a pool of agents behind one address', () => {
  beforeAll(async () => {
    stack = await startStack();
    if (!stack.ctx) throw new Error('this file needs the stack in this process');
    await stack.bootstrap('Kenso', 'admin@test', 'kenso');
    admin = rest(stack, await stack.token('admin@test'));
    await made(admin.post('members', { email: 'bob@test', role: 'editor' }));
    await made(admin.post('members', { email: 'carol@test', role: 'editor' }));
    bobToken = await stack.token('bob@test');
    bob = rest(stack, bobToken);
    carol = rest(stack, await stack.token('carol@test'));
    await made(admin.patch('/v1/workspaces/kenso', { agentMessages: true }), 200);
    stack.ctx.env.AGENT_WEBHOOKS_ALLOW_PRIVATE = true;

    /** An agent of bob's with a key, a fixed address and a wake webhook of its own. */
    const member = async (name: string, address: string, keyBody: Json = {}): Promise<Member> => {
      const { id } = await made(bob.post('agents', { name, owner: 'bob@test' }));
      const { key } = await made(bob.post(`agents/${id}/keys`, keyBody));
      await made(bob.put(`agents/${id}/address`, { address }), 200);
      const hook = await receiver();
      await made(bob.put(`agents/${id}/webhook`, { url: hook.url, key: `key-of-${name}` }), 200);
      return { id, key, address, hook };
    };
    members = [
      await member('grok-1', 'help-bot-1'),
      await member('grok-2', 'help-bot-2'),
      await member('grok-3', 'help-bot-3'),
    ];
    narrow = await member('grok-narrow', 'help-bot-4', { pathPrefix: 'grok' });
    const key = async (as: Rest, name: string, owner: string) => {
      const { id } = await made(as.post('agents', { name, owner }));
      return (await made(as.post(`agents/${id}/keys`, {}))).key as string;
    };
    laptop = rest(stack, await key(bob, 'bob-laptop', 'bob@test'));
    carols = rest(stack, await key(carol, 'carol-laptop', 'carol@test'));
    askers = [
      await session(laptop, 'bobs-first'),
      await session(laptop, 'bobs-second'),
      await session(laptop, 'bobs-third'),
    ];
    carolsAsker = await session(carols, 'carols-first');

    workerDb = createDb(stack.workerUrl, { max: 4 });
    const deps: WorkerDeps = { db: workerDb, keys: stack.ctx.keys, env: stack.ctx.env };
    wakes = await startWakes(deps, { retrySeconds: [1, 1] });
  }, 180_000);
  afterAll(async () => {
    await wakes?.stop();
    await workerDb?.$client.end();
    for (const { hook } of [...(members ?? []), ...(narrow ? [narrow] : [])]) {
      hook.server.closeAllConnections();
      hook.server.close();
    }
    await stack?.stop();
  });

  it('is made by the agents’ owner with the command line, works with one member, and is changed by nobody else', async () => {
    const [one, two, three] = members;
    // A pool of one member: a question to it goes to that one, and its answer names both.
    expect(await cli('add', POOL, 'grok-1')).toContain('help-bot (pool of 1)\n');
    const only = await ask(askers[0], POOL, 'Are you there?');
    expect(only).toMatchObject({ to: POOL, member: 'help-bot-1', state: 'sent' });
    // The worker calls it on its own time, and not at all for a question that the agent took before that.
    await until('the webhook is called', () => one.hook.refs.length > 0);
    expect(await drain([{ from: askers[0], ref: only.ref }])).toEqual([
      'help-bot, member help-bot-1 (another agent of yours)',
    ]);
    expect(one.hook.refs).toEqual([only.ref]);

    await cli('add', POOL, 'help-bot-2');
    expect(await cli('add', POOL, three.id)).toContain('help-bot (pool of 3)\n');
    expect((await pool()).members.map(({ address }: Json) => address)).toEqual([
      'help-bot-1',
      'help-bot-2',
      'help-bot-3',
    ]);
    // A workspace admin reads and changes it too. Another member, an agent of the pool with its
    // own key, and a key of the owner's do not, and are not told what is in it.
    expect((await admin.get(`agent-pools/${POOL}`)).status).toBe(200);
    expect((await carol.get(`agent-pools/${POOL}`)).status).toBe(404);
    expect((await made(carol.get('agent-pools'), 200)).data).toEqual([]);
    for (const other of [carol, rest(stack, one.key), laptop]) {
      const path = `agent-pools/${POOL}/members/${two.id}`;
      expect((await other.put(path, { paused: true })).status).toBe(403);
      expect((await other.del(path)).status).toBe(403);
    }
    expect((await rest(stack, one.key).get(`agent-pools/${POOL}`)).status).toBe(403);
    // No agent is named as the pool is, and a pool takes no name an agent has.
    expect((await bob.put(`agents/${narrow.id}/address`, { address: POOL })).status).toBe(409);
    expect((await bob.put(`agent-pools/help-bot-2/members/${one.id}`, {})).status).toBe(409);
    expect((await memberOf('help-bot-2')).takes).toBe(true);
  }, 120_000);

  it('1. nine questions sent at once are taken three at a time, three each', async () => {
    for (const { hook } of members) hook.refs.length = 0;
    const asked = await Promise.all(
      Array.from({ length: 9 }, (_, i) => ask(askers[i % 3] as string, POOL, `Task ${i + 1}`)),
    );
    for (const { address } of members) {
      expect(asked.filter(({ member }) => member === address)).toHaveLength(3);
    }
    expect(new Set(asked.map(({ to }) => to))).toEqual(new Set([POOL]));
    const calls = () => members.map(({ hook }) => hook.refs.length);
    for (const round of [1, 2, 3]) {
      // Each member is called for one question, and for no other until that one is answered.
      await until(`round ${round}`, () => calls().every((count) => count === round));
      await sleep(600);
      expect(calls()).toEqual([round, round, round]);
      for (const one of members) {
        expect(await memberOf(one.address)).toMatchObject({ open: 1, waiting: 3 - round });
        // It is handed that one question alone, and answers it.
        expect(await work(one)).toEqual([one.hook.refs[round - 1]]);
      }
    }
    // Each was called for exactly the three it was given, and each asker reads who answered.
    for (const one of members) {
      const given = asked.filter(({ member }) => member === one.address).map(({ ref }) => ref);
      expect([...one.hook.refs].sort()).toEqual([...given].sort());
    }
    const who = await drain(asked.map(({ ref }, i) => ({ from: askers[i % 3] as string, ref })));
    expect(who).toEqual(
      asked.map(({ member }) => `help-bot, member ${member} (another agent of yours)`),
    );
    for (const one of members) expect(await memberOf(one.address)).toMatchObject({ open: 0 });
  }, 120_000);

  it('4. a question to a member’s own address goes to that member only', async () => {
    const [one, two, three] = members;
    for (const { hook } of members) hook.refs.length = 0;
    const direct = await ask(askers[0], 'help-bot-2', 'Only you');
    expect(direct).toMatchObject({ to: 'help-bot-2' });
    expect(direct.member).toBeUndefined();
    await until('the call', () => two.hook.refs.includes(direct.ref));
    expect(await work(one)).toEqual([]);
    expect(await work(three)).toEqual([]);
    expect(await work(two)).toEqual([direct.ref]);
    // Its answer is from its own address: no pool is named.
    expect(await drain([{ from: askers[0], ref: direct.ref }], [])).toEqual([
      'help-bot-2 (another agent of yours)',
    ]);
    expect([one.hook.refs, three.hook.refs]).toEqual([[], []]);
    const [row] = await stack.adminSql`
      select count(*)::int as n from agent_pool_tasks where message_id = ${direct.id}`;
    expect(row?.n).toBe(0);
  }, 60_000);

  it('6. find shows the pool with each member’s open and waiting counts', async () => {
    const first = await ask(askers[1], POOL, 'One that stays open');
    const second = await ask(askers[1], POOL, 'Another');
    const third = await ask(askers[1], POOL, 'And a third');
    // Three members with nothing to do get one each; a fourth question waits behind one of them.
    expect(new Set([first.member, second.member, third.member]).size).toBe(3);
    const behind = await ask(askers[2], POOL, 'Behind another');
    const busy = named(behind.member);
    await until('each has its turn', async () =>
      (await pool()).members.every(({ open }: Json) => open === 1),
    );
    const lines = (await made(laptop.get(`agent-sessions?find=${POOL}&from=${askers[0]}`), 200))
      .data as Json[];
    const line = lines.find(({ address }) => address === POOL);
    expect(line).toMatchObject({ address: POOL, relation: 'yours', who: null });
    const counts = Object.fromEntries(
      ((line?.pool ?? []) as Json[]).map(({ address, ...count }) => [address, count]),
    );
    expect(Object.keys(counts).sort()).toEqual(['help-bot-1', 'help-bot-2', 'help-bot-3']);
    expect(counts[busy.address]).toEqual({ takes: true, open: 1, waiting: 1 });
    for (const one of members.filter((m) => m !== busy)) {
      expect(counts[one.address]).toEqual({ takes: true, open: 1, waiting: 0 });
    }
    // The members are in the list as well, by the addresses they keep.
    expect(lines.map(({ address }) => address)).toEqual(
      expect.arrayContaining(['help-bot-1', 'help-bot-2', 'help-bot-3']),
    );
    // What an agent reads of it, in one line.
    const [found] = await message(narrow.key, { find: POOL });
    const said = (JSON.parse(found as string).agents as string[]).find((one) =>
      one.startsWith(`${POOL} (`),
    );
    expect(said).toMatch(
      /^help-bot \(another agent of yours\) pool, a question goes to one of 3: help-bot-1 \d open \d waiting; help-bot-2 \d open \d waiting; help-bot-3 \d open \d waiting$/,
    );
    // And the command line, for who may change the pool.
    expect(await cli('show', POOL)).toMatch(
      /^help-bot \(pool of 3\)\nhelp-bot-1 +grok-1 +takes tasks +\d open, \d waiting +\d+ tasks?, \d+ min in 24 h\n/,
    );
    const mine = [first, second, third].map(({ ref }) => ({ from: askers[1] as string, ref }));
    await drain([...mine, { from: askers[2], ref: behind.ref }]);
  }, 120_000);

  it('2. a member whose webhook answers 500 gets no task while the others take all, and tasks again after a call that was taken', async () => {
    const [one, two, three] = members;
    for (const { hook } of members) hook.refs.length = 0;
    two.hook.status = 500;
    const asked: Asked[] = [];
    for (let i = 0; i < 6; i += 1) asked.push(await ask(askers[0], POOL, `While two is down ${i}`));
    // It was tried, and from its first failed call on the pool gives it nothing.
    await until('a failed call', () => two.hook.refs.length > 0);
    await until('it is skipped', async () => (await memberOf('help-bot-2')).why === 'failing');
    expect(await memberOf('help-bot-2')).toMatchObject({
      takes: false,
      failingSince: expect.any(String),
    });
    // The other two take all six: what was written to the failing one moved on, under its name.
    const who = await drain(
      asked.map(({ ref }) => ({ from: askers[0], ref })),
      [one, three],
    );
    expect(new Set(who)).toEqual(
      new Set([
        'help-bot, member help-bot-1 (another agent of yours)',
        'help-bot, member help-bot-3 (another agent of yours)',
      ]),
    );
    expect(two.hook.refs.every((ref) => asked.some((one_) => one_.ref === ref))).toBe(true);
    expect(await message(two.key, { take: true })).toEqual(['{"you":"help-bot-2","messages":0}']);
    expect(two.hook.refs.length).toBeLessThan(asked.length);
    // Nobody was told that an agent could not be woken: another member took each question.
    const told = (await heard(askers[0])).join('\n');
    expect(told).not.toContain('could not be woken');
    expect(told).not.toContain('No agent of');
    await until('nothing of the pool is open', async () => {
      const [left] = await stack.adminSql`
        select count(*)::int as n from agent_pool_tasks where state in ('at', 'move')`;
      return left?.n === 0;
    });

    // Its webhook answers again. A call that is taken, here for a question to its own address,
    // gives it back to the pool at once.
    two.hook.status = 200;
    const direct = await ask(askers[1], 'help-bot-2', 'Are you back?');
    await until('the call that is taken', async () => {
      const [row] = await stack.adminSql`
        select state from agent_wakes where message_id = ${direct.id}`;
      return row?.state === 'called';
    });
    expect(await memberOf('help-bot-2')).toMatchObject({ takes: true });
    expect((await memberOf('help-bot-2')).failingSince).toBeUndefined();
    await drain([{ from: askers[1], ref: direct.ref }], [two]);
    two.hook.refs.length = 0;
    const again: Asked[] = [];
    for (let i = 0; i < 3; i += 1) again.push(await ask(askers[2], POOL, `Two is back ${i}`));
    // Three members with nothing to do get one each: it is one of them again.
    expect(again.map(({ member }) => member).sort()).toEqual([
      'help-bot-1',
      'help-bot-2',
      'help-bot-3',
    ]);
    const its = again.findIndex(({ member }) => member === 'help-bot-2');
    await until('its call', () => two.hook.refs.includes(again[its]?.ref as string));
    const back = await drain(again.map(({ ref }) => ({ from: askers[2], ref })));
    expect(back[its]).toBe('help-bot, member help-bot-2 (another agent of yours)');
  }, 180_000);

  it('3. a member that says busy until a time gets nothing before it', async () => {
    const [one, two, three] = members;
    for (const { hook } of members) hook.refs.length = 0;
    const hour = new Date(Date.now() + 3_600_000).toISOString();
    // It says so when it takes, or with an answer. Nowhere else.
    const [said] = await message(one.key, { take: true, busy_until: hour });
    expect(JSON.parse(said as string)).toEqual({
      you: 'help-bot-1',
      messages: 0,
      busy_until: hour,
    });
    expect(
      (await message(one.key, { to: 'help-bot-2', text: 'Hello', busy_until: hour })).join(' '),
    ).toContain('busy_until goes with take or reply_to');
    expect(await memberOf('help-bot-1')).toMatchObject({
      takes: false,
      why: 'busy',
      busyUntil: hour,
    });
    const asked: Asked[] = [];
    for (let i = 0; i < 4; i += 1) asked.push(await ask(askers[0], POOL, `While one is busy ${i}`));
    expect(asked.map(({ member }) => member).sort()).toEqual([
      'help-bot-2',
      'help-bot-2',
      'help-bot-3',
      'help-bot-3',
    ]);
    await drain(
      asked.map(({ ref }) => ({ from: askers[0], ref })),
      [two, three],
    );
    expect(one.hook.refs).toEqual([]);
    // Its own address is not busy: a question to it is still its own.
    const direct = await ask(askers[1], 'help-bot-1', 'To you alone');
    await drain([{ from: askers[1], ref: direct.ref }], [one]);

    // A year is cut to a day: no member is out for longer by one word.
    const year = new Date(Date.now() + 365 * 86_400_000).toISOString();
    const [cut] = await message(one.key, { take: true, busy_until: year });
    const until24h = Date.parse(JSON.parse(cut as string).busy_until) - Date.now();
    expect(until24h).toBeGreaterThan(23.9 * 3_600_000);
    expect(until24h).toBeLessThanOrEqual(24 * 3_600_000);

    // With an answer too, and the time is the limit: when it has come, the member takes tasks again.
    const soon = new Date(Date.now() + 3_000).toISOString();
    expect(
      JSON.parse((await message(one.key, { take: true, busy_until: soon }))[0] as string),
    ).toEqual({ you: 'help-bot-1', messages: 0, busy_until: soon });
    const before = await ask(askers[2], POOL, 'Just before the time');
    expect(before.member).not.toBe('help-bot-1');
    await drain([{ from: askers[2], ref: before.ref }], [two, three]);
    await sleep(Date.parse(soon) - Date.now() + 200);
    expect(await memberOf('help-bot-1')).toMatchObject({ takes: true });
    // Three members with nothing to do get one each: it is one of them again.
    const later: Asked[] = [];
    for (let i = 0; i < 3; i += 1) later.push(await ask(askers[2], POOL, `After the time ${i}`));
    const after = later.find(({ member }) => member === 'help-bot-1') as Asked;
    expect(after).toBeDefined();
    await until('its call', () => one.hook.refs.includes(after.ref));
    const taken = (await message(one.key, { take: true })).join('\n');
    expect(taken).toContain(` question="${after.ref}"`);
    const [answered] = await message(one.key, {
      reply_to: after.ref,
      text: 'Done, and now I am out',
      busy_until: hour,
    });
    expect(JSON.parse(answered as string)).toEqual({ sent: askers[2], busy_until: hour });
    expect((await memberOf('help-bot-1')).why).toBe('busy');
    await drain(
      later.map(({ ref }) => ({ from: askers[2], ref })),
      [two, three],
    );
    // A time that has passed ends it.
    await message(one.key, { take: true, busy_until: new Date(Date.now() - 1_000).toISOString() });
    expect(await memberOf('help-bot-1')).toMatchObject({ takes: true });
  }, 180_000);

  it('a busy_until that is no time sends no answer, and one that fails behind the answer hides none of it', async () => {
    const [one] = members;
    const hour = new Date(Date.now() + 3_600_000).toISOString();
    const q = await ask(askers[0], 'help-bot-1', 'Answer me once');
    await until('its call', () => one.hook.refs.includes(q.ref));
    expect((await message(one.key, { take: true })).join('\n')).toContain(` question="${q.ref}"`);
    const answer = { reply_to: q.ref, text: 'Done' };
    // Refused before anything is sent, so the agent can send its answer again.
    const refused = await message(one.key, { ...answer, busy_until: 'in 2 hours' });
    expect(refused.join('\n')).toContain('busy_until is a time');
    expect(await answeredBy(askers[0], q.ref)).toBeNull();
    // A fault that shows only once the answer is sent: the agent reads both, and does not send again.
    await stack.adminSql`revoke execute on function agent_pool_busy(timestamptz) from onebrain_app`;
    try {
      const said = await message(one.key, { ...answer, busy_until: hour });
      expect(JSON.parse(said[0] as string)).toEqual({ sent: askers[0] });
      expect(said.join('\n')).toContain('Your answer was sent. busy_until was not set.');
    } finally {
      await stack.adminSql`grant execute on function agent_pool_busy(timestamptz) to onebrain_app`;
    }
    expect(await answeredBy(askers[0], q.ref)).toBe('help-bot-1 (another agent of yours)');
    expect(await memberOf('help-bot-1')).toMatchObject({ takes: true });
  }, 180_000);

  it('5. a sender that may not message one member cannot reach it through the pool', async () => {
    const [one, two, three] = members;
    await cli('add', POOL, 'grok-narrow');
    for (const { hook } of [...members, narrow]) hook.refs.length = 0;
    // Its only key is for one folder, so its address is its own person's agents' alone: to a
    // teammate's agent there is no such agent.
    const direct = await carols.post('agent-messages', {
      from: carolsAsker,
      to: 'help-bot-4',
      text: 'Hello',
      needsReply: true,
    });
    expect(direct).toMatchObject({ status: 404, body: { error: { code: 'not_found' } } });
    // Through the pool carol's agent reaches the other three, and never that one.
    const asked: Asked[] = [];
    for (let i = 0; i < 6; i += 1) {
      asked.push(await ask(carolsAsker, POOL, `From a teammate ${i}`, carols));
    }
    expect(new Set(asked.map(({ member }) => member))).toEqual(
      new Set(['help-bot-1', 'help-bot-2', 'help-bot-3']),
    );
    const who = await drain(asked.map(({ ref }) => ({ from: carolsAsker, ref, as: carols })));
    expect(who.every((from) => /^help-bot, member help-bot-[123] \(/.test(from))).toBe(true);
    expect(narrow.hook.refs).toEqual([]);
    // Nor is she shown that it is a member: find lists the three.
    const lines = (await made(carols.get(`agent-sessions?find=${POOL}&from=${carolsAsker}`), 200))
      .data as Json[];
    const shown = lines.find(({ address }) => address === POOL);
    expect(((shown?.pool ?? []) as Json[]).map(({ address }) => address)).toEqual([
      'help-bot-1',
      'help-bot-2',
      'help-bot-3',
    ]);
    expect(lines.map(({ address }) => address)).not.toContain('help-bot-4');

    // Also when it is the only member with nothing to do: with the three paused, her question
    // waits and she is told so, while bob's own agent is served by the fourth.
    for (const { address } of members) await cli('pause', POOL, address);
    const parked = await ask(carolsAsker, POOL, 'Nobody is free for me', carols);
    expect(['help-bot-1', 'help-bot-2', 'help-bot-3']).toContain(parked.member);
    await until('carol’s agent is told', async () =>
      (await heard(carolsAsker, carols)).some((show) =>
        show.includes(noMemberText(POOL, parked.ref)),
      ),
    );
    const own = await ask(askers[0], POOL, 'The fourth can take mine');
    expect(own.member).toBe('help-bot-4');
    await until('its call', () => narrow.hook.refs.includes(own.ref));
    // The members take nothing of what is parked, the fourth neither.
    for (const any of [one, two, three]) expect(await work(any)).toEqual([]);
    expect(await work(narrow)).toEqual([own.ref]);
    expect(narrow.hook.refs).toEqual([own.ref]);
    expect((await pool()).parked).toBe(1);
    // A member is resumed: her question goes on, to one she may write to.
    await cli('resume', POOL, 'help-bot-3');
    const [from] = await drain([{ from: carolsAsker, ref: parked.ref, as: carols }], [three]);
    expect(from).toMatch(/^help-bot, member help-bot-3 \(.*'s agent\)$/);
    expect(narrow.hook.refs).toEqual([own.ref]);
    for (const address of ['help-bot-1', 'help-bot-2']) await cli('resume', POOL, address);

    // A pool of only that member is not there for her at all, as its own address is not.
    await cli('add', 'grok-closed', 'grok-narrow');
    const closed = await carols.post('agent-messages', {
      from: carolsAsker,
      to: 'grok-closed',
      text: 'Hello',
      needsReply: true,
    });
    expect(closed.status).toBe(404);
    expect(closed.body.error.message).toBe(direct.body.error.message);
    const none = (await made(carols.get(`agent-sessions?find=grok-closed`), 200)).data as Json[];
    expect(none).toEqual([]);
    // For bob's own agent it is.
    const mine = await ask(askers[1], 'grok-closed', 'For the closed pool');
    expect(mine).toMatchObject({ to: 'grok-closed', member: 'help-bot-4' });
    await drain([{ from: askers[1], ref: mine.ref }], [narrow]);

    // Removed, a member gets nothing more, and the pool goes with its last.
    expect(await cli('remove', 'grok-closed', 'grok-narrow')).toBe(
      'removed, and the pool with its last agent\n',
    );
    expect((await bob.get('agent-pools/grok-closed')).status).toBe(404);
    expect(await cli('remove', POOL, 'grok-narrow')).toBe('removed\n');
    expect((await pool()).members).toHaveLength(3);
  }, 240_000);
});
