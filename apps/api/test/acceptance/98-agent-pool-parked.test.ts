// DEV-34831, on a running stack: the questions of a pool that wait because no member can take them
// (parked), after the two security checks of pull request 1074 and the second fix round of 1049.
//   1. Questions that no member can take hold up no other pool: 55 of them, more than the 50 a pass
//      once stopped at, wait in one pool while a question of another pool moves in the next pass.
//      They cost a pass one look at their pool, and no transaction each.
//   2. The member that held a parked question takes tasks again and no other member does: the
//      question goes back to it. While nobody could take it, its asker was told, once.
//   3. In a pool with a member that takes, the questions of a sender that may write to none of those
//      cost a pass no look, and move as soon as a member it may write to takes.
//   4. A member whose webhook was given by somebody who could not give it now gets no task, and
//      what waited with it moves on in the same pass. A webhook that goes because the person its
//      agent answers for changed parks what its pool gave it: the askers are told that no agent of
//      the pool can take it, never that an agent could not be woken, and it moves when one can.
//   5. A question that is parked while a pass is on its way, in a pool that had none parked when the
//      pass began, moves in that pass, and its asker is not told that nobody can take it.
//   6. A member takes tasks again while a pass is on its way to tell the asker: the question goes to
//      it, and nobody is told.
//   7. 150 questions whose only free member has had them cost a pass what none do: no transaction
//      each. A member that stops taking while they move costs one more look and no more. They go
//      back to their member when it takes again.
//   8. A member that asks its own pool gets another member. While only itself takes, its question
//      waits, and costs a pass no look.
//   9. A pool that goes gives what waited in it back: its member is called for it, and where nothing
//      can wake that one, whoever asked is told.
//
// In this process only (ONEBRAIN_ACCEPTANCE_API_URL is not set, and the stack's ctx is there). No
// listener: each test makes its passes itself (beginWakes), as 98-wake-webhook-lives.test.ts does,
// so what moved after which pass does not hang on a timer. The tests build on each other: the 55
// questions of the first stay parked, and older than every question that comes after them.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDb, type Db, type Tx } from '@onebrain/db';
import { beginWakes, movePoolTasks, noMemberText, type WorkerDeps } from '@onebrain/domain';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, type Reply, type Rest, rest, type Stack, startStack } from './helpers.ts';

const POOL = 'help-bot';
type Receiver = { server: Server; url: string; refs: string[] };
type Member = { id: string; key: string; address: string; hook: Receiver | null };
type Asked = { id: string; ref: string; to: string; member?: string };

let stack: Stack;
let workerDb: Db;
let deps: WorkerDeps;
let ws: string;
let admin: Rest;
let ann: Rest; // a second admin, who gives a team agent's webhook
let annId: string;
let patId: string; // an editor, who is picked for a team agent
let bob: Rest;
let mal: Rest;
let g1: Member;
let g2: Member;
let m1: Member; // mal's agent: a fixed address and no webhook
let w1: Member; // two more of mal's, in a pool of their own (6 and 7)
let w2: Member;
let laptop: Rest; // bob's Claude Code
let asker: string;
let malLaptop: Rest;
let malAsker: string;
const receivers: Receiver[] = [];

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
const ask = async (from: string, to: string, text: string, as: Rest = laptop): Promise<Asked> =>
  (await made(as.post('agent-messages', { from, to, text, needsReply: true }))).data[0];
const receiver = async (): Promise<Receiver> => {
  const one: Receiver = { server: undefined as unknown as Server, url: '', refs: [] };
  one.server = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on('data', (part: Buffer) => parts.push(part));
    request.on('end', () => {
      one.refs.push(JSON.parse(Buffer.concat(parts).toString('utf8')).ref as string);
      response.writeHead(200).end();
    });
  });
  await new Promise<void>((ready) => one.server.listen(0, '127.0.0.1', ready));
  one.url = `http://127.0.0.1:${(one.server.address() as AddressInfo).port}/fire`;
  receivers.push(one);
  return one;
};
/** An agent with a key and a fixed address, and a wake webhook that `giver` gives. */
const member = async (
  as: Rest,
  body: Json,
  address: string,
  giver: Rest | null,
  keyBody: Json = {},
): Promise<Member> => {
  const { id } = await made(as.post('agents', body));
  const { key } = await made(as.post(`agents/${id}/keys`, keyBody));
  await made(as.put(`agents/${id}/address`, { address }), 200);
  const hook = giver ? await receiver() : null;
  if (giver && hook) {
    await made(giver.put(`agents/${id}/webhook`, { url: hook.url, key: `key-of-${address}` }), 200);
  }
  return { id, key, address, hook };
};
/** One pass of the worker, and the end of every call it started. */
const pass = async (as: WorkerDeps = deps) => {
  const began = await beginWakes(as, ws, { retrySeconds: [1, 1] });
  await Promise.all(began?.calls ?? []);
  return began;
};
const task = async (messageId: string): Promise<Json> =>
  (
    await stack.adminSql`
      select t.state, t.why, t.told_at is not null as told, a.address as member
        from agent_pool_tasks t left join agent_addresses a on a.id = t.member_id
       where t.message_id = ${messageId}`
  )[0] as Json;
/** The questions of a pool that are parked, and how many of their askers were told. */
const parked = async (pool: string): Promise<Json> =>
  (
    await stack.adminSql`
      select count(*)::int as n, count(t.told_at)::int as told
        from agent_pool_tasks t join agent_addresses a on a.id = t.pool_id
       where a.address = ${pool} and t.state = 'move'`
  )[0] as Json;
const heard = async (address: string, as: Rest = laptop): Promise<string[]> =>
  (await made(as.get(`agent-messages/waiting?session=${address}`), 200)).data.map(
    ({ show }: Json) => show as string,
  );
/** Who answered a question, as the asker reads it in the answer's tag. Null while there is none. */
const answeredBy = async (address: string, ref: string, as: Rest = laptop) => {
  const answer = (await heard(address, as)).find((show) => show.includes(` answer="${ref}"`));
  return answer ? (/^<onebrain-message from="([^"]*)"/.exec(answer)?.[1] ?? '') : null;
};
/** The agent takes what waits and answers every question. Answers the refs it answered. */
const work = async (of: Member): Promise<string[]> => {
  const taken = (await message(of.key, { take: true })).slice(1).join('\n');
  const refs = [...taken.matchAll(/ question="([^"]+)"/g)].map((found) => found[1] as string);
  for (const ref of refs) {
    const said = await message(of.key, { reply_to: ref, text: `Done by ${of.address}` });
    expect(said[0]).toMatch(/^\{"sent":"/);
  }
  return refs;
};
const pause = (of: Member, paused: boolean, pool = POOL) =>
  made(bob.put(`agent-pools/${pool}/members/${of.id}`, { paused }), 200);
/** Puts one of mal's two into their pool, or pauses or resumes it there. */
const stop = (of: Member, paused: boolean) =>
  made(mal.put(`agent-pools/mal-w/members/${of.id}`, { paused }), 200);
const hour = () => new Date(Date.now() + 3_600_000).toISOString();
const past = () => new Date(Date.now() - 1_000).toISOString();

type Seen = { transactions: number; statements: string[] };
const dialect = new PgDialect();
/** What happens in the middle of a pass: once, right after the transaction with such a statement. */
type Meanwhile = { after: string; run: () => Promise<unknown> };
/** The worker's database handle, with every transaction counted and every statement read. */
const watched = (meanwhile?: Meanwhile) => {
  let due = meanwhile;
  const seen: Seen = { transactions: 0, statements: [] };
  const own = (target: object, key: string | symbol): unknown => {
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  };
  const db = new Proxy(workerDb, {
    get(target, key) {
      if (key !== 'transaction') return own(target, key);
      return async (run: (tx: Tx) => Promise<unknown>) => {
        seen.transactions += 1;
        const before = seen.statements.length;
        const answer = await target.transaction((tx) =>
          run(
            new Proxy(tx, {
              get(inner, name) {
                if (name !== 'execute') return own(inner, name);
                return (query: SQL) => {
                  seen.statements.push(dialect.sqlToQuery(query).sql);
                  return inner.execute(query);
                };
              },
            }),
          ),
        );
        const now = due;
        if (now && seen.statements.slice(before).some((one) => one.includes(now.after))) {
          due = undefined;
          await now.run();
        }
        return answer;
      };
    },
  });
  return { deps: { ...deps, db } satisfies WorkerDeps, seen };
};
/** How often a pass asked which member takes one question: once for each question it tried. */
const picks = (seen: Seen) =>
  seen.statements.filter((statement) => statement.includes('agent_pool_pick(')).length;
/** The statements that read a page of parked questions. */
const PAGE = '.created_at::text as at';
const pages = (seen: Seen) =>
  seen.statements.filter((statement) => statement.includes(PAGE)).length;

const onImage = Boolean(process.env.ONEBRAIN_ACCEPTANCE_API_URL);

describe.skipIf(onImage)('the parked questions of a pool', () => {
  beforeAll(async () => {
    stack = await startStack();
    if (!stack.ctx) throw new Error('this file needs the stack in this process');
    await stack.bootstrap('Kenso', 'admin@test', 'kenso');
    admin = rest(stack, await stack.token('admin@test'));
    const person = async (email: string, role: 'admin' | 'editor') => {
      await made(admin.post('members', { email, role }));
      const as = rest(stack, await stack.token(email));
      return { as, id: (await made(as.get('/v1/me'), 200)).principal.id as string };
    };
    ({ as: ann, id: annId } = await person('ann@test', 'admin'));
    ({ id: patId } = await person('pat@test', 'editor'));
    ({ as: bob } = await person('bob@test', 'editor'));
    ({ as: mal } = await person('mal@test', 'editor'));
    await made(admin.patch('/v1/workspaces/kenso', { agentMessages: true }), 200);
    stack.ctx.env.AGENT_WEBHOOKS_ALLOW_PRIVATE = true;
    ws = (await stack.adminSql`select id from workspaces where slug = 'kenso'`)[0]?.id as string;

    g1 = await member(bob, { name: 'grok-1', owner: 'bob@test' }, 'help-bot-1', bob);
    g2 = await member(bob, { name: 'grok-2', owner: 'bob@test' }, 'help-bot-2', bob);
    m1 = await member(mal, { name: 'mal-1', owner: 'mal@test' }, 'mal-bot-1', null);
    const key = async (as: Rest, name: string, owner: string) => {
      const { id } = await made(as.post('agents', { name, owner }));
      return (await made(as.post(`agents/${id}/keys`, {}))).key as string;
    };
    laptop = rest(stack, await key(bob, 'bob-laptop', 'bob@test'));
    malLaptop = rest(stack, await key(mal, 'mal-laptop', 'mal@test'));
    asker = await session(laptop, 'bobs-first');
    malAsker = await session(malLaptop, 'mals-first');
    workerDb = createDb(stack.workerUrl, { max: 4 });
    deps = { db: workerDb, keys: stack.ctx.keys, env: stack.ctx.env };
    await made(bob.put(`agent-pools/${POOL}/members/${g1.id}`, {}), 200);
    await made(bob.put(`agent-pools/${POOL}/members/${g2.id}`, {}), 200);
  }, 240_000);
  afterAll(async () => {
    await workerDb?.$client.end();
    for (const { server } of receivers) {
      server.closeAllConnections();
      server.close();
    }
    await stack?.stop();
  });

  it('1. 55 questions that no member can take hold up no other pool, and cost a pass one look at their pool', async () => {
    // An editor makes a pool of her own agent, which has an address and no webhook: it takes none.
    const own = await made(mal.put(`agent-pools/mal-pool/members/${m1.id}`, {}), 200);
    expect(own.members).toMatchObject([{ address: 'mal-bot-1', takes: false, why: 'no_webhook' }]);
    for (let i = 0; i < 55; i += 1) await ask(malAsker, 'mal-pool', `Parked ${i}`, malLaptop);
    expect(await parked('mal-pool')).toEqual({ n: 55, told: 0 });

    // Each asker is told, once, and a pass comes to all of them a page at a time: here of seven.
    const telling = watched();
    expect(await movePoolTasks(telling.deps, ws, 7)).toMatchObject({ moved: 0, back: 0, told: 55 });
    expect(pages(telling.seen)).toBe(8);
    expect(await parked('mal-pool')).toEqual({ n: 55, told: 55 });
    // From then on they cost a pass no transaction of their own, and no look for a member.
    const quiet = watched();
    expect(await pass(quiet.deps)).toMatchObject({ told: 0 });
    expect(picks(quiet.seen)).toBe(0);
    expect(quiet.seen.transactions).toBeLessThan(20);
    expect(await parked('mal-pool')).toEqual({ n: 55, told: 55 });

    // Another pool of the workspace: its question goes to one member, which then says it is busy.
    const q = await ask(asker, POOL, 'Bob needs this');
    const [held, next] = q.member === g1.address ? [g1, g2] : [g2, g1];
    await pass();
    expect([held.hook?.refs, next.hook?.refs]).toEqual([[q.ref], []]);
    expect(await message(held.key, { take: true, busy_until: hour() })).toHaveLength(1);
    expect(await task(q.id)).toMatchObject({ state: 'move', why: 'busy', member: held.address });
    // The next pass gives it to the other member and calls for it, behind 55 older parked ones.
    const moving = watched();
    await pass(moving.deps);
    expect(await task(q.id)).toMatchObject({ state: 'moved' });
    expect(next.hook?.refs).toEqual([q.ref]);
    expect(picks(moving.seen)).toBe(1);
    expect((await heard(asker)).join('\n')).not.toContain('No agent of');
    expect(await work(held)).toEqual([]);
    expect(await work(next)).toEqual([q.ref]);
    expect(await answeredBy(asker, q.ref)).toBe(
      `help-bot, member ${next.address} (another agent of yours)`,
    );
    await message(held.key, { take: true, busy_until: past() });
    await pass();
    expect(await parked('mal-pool')).toEqual({ n: 55, told: 55 });
  }, 300_000);

  it('2. the member that held a parked question takes tasks again and no other does: the question goes back to it, and its asker was told once meanwhile', async () => {
    for (const { hook } of [g1, g2]) if (hook) hook.refs.length = 0;
    await pause(g2, true);
    const q = await ask(asker, POOL, 'Only one member takes this');
    expect(q.member).toBe(g1.address);
    await pass();
    expect(g1.hook?.refs).toEqual([q.ref]);
    await message(g1.key, { take: true, busy_until: hour() });
    expect(await task(q.id)).toMatchObject({ state: 'move', why: 'busy', told: false });
    // Nobody can take it: its asker is told so, in the first pass and in no later one.
    const notices = async () =>
      (await heard(asker)).filter((show) => show.includes(noMemberText(POOL, q.ref)));
    expect(await pass()).toMatchObject({ told: 1 });
    for (let i = 0; i < 3; i += 1) expect(await pass()).toMatchObject({ told: 0 });
    expect(await notices()).toHaveLength(1);
    expect(await task(q.id)).toMatchObject({ state: 'move', told: true, member: g1.address });
    expect(await work(g1)).toEqual([]);

    // It takes tasks again: the question is its own again, it is called for it and takes it.
    await message(g1.key, { take: true, busy_until: past() });
    await pass();
    expect(await task(q.id)).toMatchObject({ state: 'at', member: g1.address });
    expect(g1.hook?.refs).toEqual([q.ref, q.ref]);
    expect(await work(g1)).toEqual([q.ref]);
    expect(await answeredBy(asker, q.ref)).toBe(
      'help-bot, member help-bot-1 (another agent of yours)',
    );
    expect(await notices()).toHaveLength(1);
    await pause(g2, false);
    await pass();
  }, 180_000);

  it('3. the questions of a sender that may write to no member that takes cost a pass no look, and move when one it may write to takes', async () => {
    // A member whose only key is for one folder: its address is its own person's agents' alone.
    const narrow = await member(
      bob,
      { name: 'grok-narrow', owner: 'bob@test' },
      'help-bot-4',
      bob,
      { pathPrefix: 'grok' },
    );
    await made(bob.put(`agent-pools/${POOL}/members/${narrow.id}`, {}), 200);
    await pause(g1, true);
    await pause(g2, true);
    // The pool has a member that takes, and a teammate's agent may write to the two that do not.
    const asked: Asked[] = [];
    for (let i = 0; i < 5; i += 1) {
      asked.push(await ask(malAsker, POOL, `From a teammate ${i}`, malLaptop));
    }
    expect(asked.map(({ member: to }) => to).every((to) => to !== 'help-bot-4')).toBe(true);
    expect(await pass()).toMatchObject({ told: 5 });
    // Told, they are left out by the statement that reads the parked ones.
    const again = watched();
    expect(await pass(again.deps)).toMatchObject({ told: 0 });
    expect(picks(again.seen)).toBe(0);
    expect(narrow.hook?.refs).toEqual([]);

    // A member she may write to takes tasks again: all five go to it in that pass.
    await pause(g1, false);
    await pass();
    for (const { id } of asked) expect(await task(id)).toMatchObject({ state: 'moved' });
    expect(await parked(POOL)).toEqual({ n: 0, told: 0 });
    expect(await parked('mal-pool')).toEqual({ n: 55, told: 55 });
    expect(narrow.hook?.refs).toEqual([]);
    await pause(g2, false);
    await made(bob.del(`agent-pools/${POOL}/members/${narrow.id}`), 200);
  }, 180_000);

  it('4. a member whose webhook’s giver could not give it now gets no task and what waited with it moves on at once; a webhook that goes parks what its pool gave it, and the askers read that no agent of the pool can take it', async () => {
    // Two agents of the workspace in a pool of their own. A second admin gives the first one's
    // webhook, the first admin the other's.
    const ops1 = await member(admin, { name: 'ops-1' }, 'ops-bot-1', ann);
    const ops2 = await member(admin, { name: 'ops-2' }, 'ops-bot-2', admin);
    await made(admin.put(`agent-pools/ops-pool/members/${ops1.id}`, {}), 200);
    await made(admin.put(`agent-pools/ops-pool/members/${ops2.id}`, {}), 200);
    const first = await ask(asker, 'ops-pool', 'One');
    const second = await ask(asker, 'ops-pool', 'Two');
    expect([first.member, second.member]).toEqual(['ops-bot-1', 'ops-bot-2']);

    // The second admin is an editor now: she could not give that webhook any more.
    await made(admin.patch(`members/${annId}`, { role: 'editor' }), 200);
    const shown = (await made(admin.get('agent-pools/ops-pool'), 200)).members as Json[];
    expect(shown.map(({ address, takes, why }) => [address, takes, why ?? null])).toEqual([
      ['ops-bot-1', false, 'no_webhook'],
      ['ops-bot-2', true, null],
    ]);
    // A new question goes to the other member, though both have one question in line.
    const third = await ask(asker, 'ops-pool', 'Three');
    expect(third.member).toBe('ops-bot-2');
    // One pass: what waited with the first moves to the second, and nothing is called where the
    // second admin said.
    await pass();
    expect(await task(first.id)).toMatchObject({ state: 'moved', why: 'no_webhook' });
    expect(ops1.hook?.refs).toEqual([]);
    expect(ops2.hook?.refs).toEqual([second.ref]);
    expect((await heard(asker)).join('\n')).not.toContain('No agent of ops-pool');

    // Somebody is picked for the second agent: its webhook goes at once, whoever gave it. What the
    // pool gave it and it did not take is parked, the question it was called for too.
    await stack.adminSql`update principals set person_principal_id = ${patId} where id = ${ops2.id}`;
    expect((await admin.get(`agents/${ops2.id}/webhook`)).status).toBe(404);
    expect(await parked('ops-pool')).toEqual({ n: 3, told: 0 });
    // No member can take them: each asker is told that, once, and not that an agent could not be
    // woken, which a question to the agent's own address would be told.
    expect(await pass()).toMatchObject({ told: 3 });
    expect(await pass()).toMatchObject({ told: 0 });
    const told = (await heard(asker)).join('\n');
    for (const { ref } of [first, second, third]) {
      expect(told).toContain(noMemberText('ops-pool', ref));
    }
    expect(told).not.toContain('could not be woken');
    expect(await parked('ops-pool')).toEqual({ n: 3, told: 3 });
    expect(await work(ops2)).toEqual([]);

    // An admin gives the first agent a webhook again. The two questions that were never its own go
    // to it. The one that left it stays parked: a member holds one question of a name from one
    // asker (agent_messages_ref_unique), so a question does not go back to a member it moved from.
    await made(
      admin.put(`agents/${ops1.id}/webhook`, { url: ops1.hook?.url, key: 'key-of-admin' }),
      200,
    );
    const answered: string[] = [];
    for (let i = 0; i < 6 && answered.length < 2; i += 1) {
      await pass();
      answered.push(...(await work(ops1)));
    }
    expect([...answered].sort()).toEqual([second.ref, third.ref].sort());
    for (const { ref } of [second, third]) {
      expect(await answeredBy(asker, ref)).toMatch(/^ops-pool, member ops-bot-1 \(/);
    }
    expect(await parked('ops-pool')).toEqual({ n: 1, told: 1 });
    // Nobody is picked for the second agent any more, and an admin gives it a webhook: the
    // question that waited goes to it.
    await stack.adminSql`update principals set person_principal_id = null where id = ${ops2.id}`;
    await made(
      admin.put(`agents/${ops2.id}/webhook`, { url: ops2.hook?.url, key: 'key-of-admin' }),
      200,
    );
    for (let i = 0; i < 6 && answered.length < 3; i += 1) {
      await pass();
      answered.push(...(await work(ops2)));
    }
    expect(answered.at(-1)).toBe(first.ref);
    expect(await answeredBy(asker, first.ref)).toMatch(/^ops-pool, member ops-bot-2 \(/);
    expect(await parked('ops-pool')).toEqual({ n: 0, told: 0 });
    // Told once each, however many passes there were.
    const all = (await heard(asker)).join('\n');
    for (const { ref } of [first, second, third]) {
      expect(all.split(noMemberText('ops-pool', ref))).toHaveLength(2);
    }
  }, 240_000);

  it('5. a question that is parked while a pass is on its way moves in that pass, and its asker is not told that nobody can take it', async () => {
    // The 55 of the first test are parked, so there is a pass, and none of this pool is.
    expect(await parked('mal-pool')).toEqual({ n: 55, told: 55 });
    expect(await parked(POOL)).toEqual({ n: 0, told: 0 });
    const q = await ask(asker, POOL, 'Parked during a pass');
    const held = [g1, g2].find(({ address }) => address === q.member) ?? null;
    if (!held) throw new Error(`went to ${q.member}`);
    // Once the pass has looked which pools have a parked question, the member is paused.
    const running = watched({ after: 'agent_pool_tasks', run: () => pause(held, true) });
    expect(await movePoolTasks(running.deps, ws)).toMatchObject({ moved: 1, told: 0 });
    expect(await task(q.id)).toMatchObject({ state: 'moved', why: 'paused', told: false });
    expect((await heard(asker)).join('\n')).not.toContain(noMemberText(POOL, q.ref));
    await pause(held, false);
  }, 180_000);

  it('6. a member that takes tasks again while a pass is on its way to tell the asker gets the question, and nobody is told', async () => {
    w1 = await member(mal, { name: 'mw-1', owner: 'mal@test' }, 'mal-w-1', mal);
    w2 = await member(mal, { name: 'mw-2', owner: 'mal@test' }, 'mal-w-2', mal);
    await stop(w1, true);
    await stop(w2, true);
    const q = await ask(malAsker, 'mal-w', 'Nobody takes this yet', malLaptop);
    expect(await task(q.id)).toMatchObject({ state: 'move', why: 'paused', told: false });
    // The page with the question is read, and then one of the two is resumed.
    const running = watched({ after: PAGE, run: () => stop(w2, false) });
    const { moved, back, told } = await movePoolTasks(running.deps, ws);
    expect([moved + back, told]).toEqual([1, 0]);
    expect((await heard(malAsker, malLaptop)).join('\n')).not.toContain(
      noMemberText('mal-w', q.ref),
    );
    await pass();
    expect(await work(w2)).toEqual([q.ref]);
  }, 180_000);

  it('7. 150 questions whose only free member has had them cost a pass no transaction each, and go back to their member when it takes again', async () => {
    const MANY = 150;
    // All go to the first member, then to the second, and then only the first takes tasks.
    await stop(w1, false);
    await stop(w2, true);
    const asked: Asked[] = [];
    for (let i = 0; i < MANY; i += 10) {
      asked.push(
        ...(await Promise.all(
          Array.from({ length: 10 }, (_, j) => ask(malAsker, 'mal-w', `Q ${i + j}`, malLaptop)),
        )),
      );
    }
    expect(new Set(asked.map(({ member: to }) => to))).toEqual(new Set([w1.address]));
    await stop(w2, false);
    await stop(w1, true);
    expect(await movePoolTasks(deps, ws)).toMatchObject({ moved: MANY, told: 0 });
    await stop(w1, false);
    await stop(w2, true);
    expect(await parked('mal-w')).toEqual({ n: MANY, told: 0 });
    // The first pass tells each asker, once.
    expect(await movePoolTasks(deps, ws)).toMatchObject({ moved: 0, back: 0, told: MANY });

    // From then on: whether any is parked, one page, and when a member can take again.
    const quiet = watched();
    expect(await movePoolTasks(quiet.deps, ws)).toMatchObject({ moved: 0, back: 0, told: 0 });
    expect([quiet.seen.transactions, picks(quiet.seen)]).toEqual([3, 0]);
    const whole = watched();
    expect(await pass(whole.deps)).toMatchObject({ told: 0 });
    expect(whole.seen.transactions).toBeLessThan(20);

    // The second member takes again, and stops right behind the page that names all of them: the
    // first question finds that out, for the others too.
    await stop(w2, false);
    const late = watched({ after: PAGE, run: () => stop(w2, true) });
    expect(await movePoolTasks(late.deps, ws)).toMatchObject({ moved: 0, back: 0, told: 0 });
    expect([late.seen.transactions, pages(late.seen)]).toEqual([5, 2]);
    expect(await parked('mal-w')).toEqual({ n: MANY, told: MANY });

    // It takes again, and all are its own again.
    await stop(w2, false);
    expect(await movePoolTasks(deps, ws)).toMatchObject({ moved: 0, back: MANY, told: 0 });
    expect(await parked('mal-w')).toEqual({ n: 0, told: 0 });
  }, 300_000);

  it('8. a member that asks its own pool gets another member, and its question waits for that one when only itself takes', async () => {
    const asks = async (text: string): Promise<{ asked: string; member: string; id: string }> =>
      JSON.parse((await message(g1.key, { to: POOL, text, needs_reply: true }))[0] as string);
    // What the tests before left in the lines of both members is answered first.
    for (let left = 1; left > 0; ) {
      await pass();
      left = [...(await work(g1)), ...(await work(g2))].length;
    }
    for (const { hook } of [g1, g2]) if (hook) hook.refs.length = 0;
    expect(await asks('A second opinion')).toMatchObject({ asked: POOL, member: g2.address });
    await pause(g2, true);
    const late = await asks('And another');
    expect(late).toMatchObject({ asked: POOL, member: g2.address });
    // It is told that nobody can take them, once, and they cost a pass no look from then on.
    expect(await pass()).toMatchObject({ told: 2 });
    const quiet = watched();
    expect(await pass(quiet.deps)).toMatchObject({ told: 0 });
    expect(picks(quiet.seen)).toBe(0);
    expect(await parked(POOL)).toEqual({ n: 2, told: 2 });
    expect(g1.hook?.refs).not.toContain(late.id);

    await pause(g2, false);
    const answered: string[] = [];
    for (let i = 0; i < 4 && answered.length < 2; i += 1) {
      await pass();
      answered.push(...(await work(g2)));
    }
    expect(answered).toContain(late.id);
    expect((await message(g1.key, { take: true })).join('\n')).toContain(` answer="${late.id}"`);
  }, 180_000);

  it('9. a pool that goes gives what waited in it back to the member it was written to, which is called for it; where nothing can wake that one, whoever asked is told', async () => {
    await made(bob.put(`agent-pools/gone-pool/members/${g1.id}`, { paused: true }), 200);
    const q = await ask(asker, 'gone-pool', 'My pool goes');
    expect(await pass()).toMatchObject({ told: 1 });
    expect(await task(q.id)).toMatchObject({ state: 'move', why: 'paused', told: true });
    if (g1.hook) g1.hook.refs.length = 0;
    expect(await made(bob.del(`agent-pools/gone-pool/members/${g1.id}`), 200)).toEqual({
      removed: 'pool',
    });
    await pass();
    expect(g1.hook?.refs).toEqual([q.ref]);
    expect(await work(g1)).toEqual([q.ref]);
    expect(await answeredBy(asker, q.ref)).toBe('help-bot-1 (another agent of yours)');

    // The pool of the first test: its one member has no webhook, and 55 askers read that they wait.
    await pass();
    expect(await parked('mal-pool')).toEqual({ n: 55, told: 55 });
    expect(await made(mal.del(`agent-pools/mal-pool/members/${m1.id}`), 200)).toEqual({
      removed: 'pool',
    });
    expect(await pass()).toMatchObject({ told: 55 });
    expect(await pass()).toMatchObject({ told: 0 });
    const [notices] = await stack.adminSql`
      select count(*)::int as n from agent_messages n join agent_messages q on q.id = n.reply_to
        join agent_addresses a on a.session_id = q.to_id
       where n.kind = 'notice' and a.address = 'mal-bot-1'`;
    expect(notices?.n).toBe(55);
  }, 180_000);
});
