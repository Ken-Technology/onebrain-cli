// DEV-34829, on a running stack: what the second security check of pull request 1049 found.
//   1. A webhook lives only while whoever gave where it calls could give it now. The admin who set
//      the webhook of a team agent is demoted, or removed from the workspace: nothing is called
//      where they said any more, and the webhook is removed as a removal by hand removes it.
//   2. The person picked for a team agent is unpicked: the webhook they gave is gone, so no admin
//      reads where it called. And one who stops being an admin gets no call, and no text.
//   3. A giver who lost the right between the worker's look and its take: the call is not taken.
//   4. Many addresses whose calls fail: the worker tells once a pass, not once for each of them.
//   5. More askers to tell than the worker reads at a time (50), which the third check found told
//      late: one pass tells them all, a page after another, and not the minute's job 50 a minute.
//   6. The database fails while a pass looks for more calls: the calls that started are written,
//      the failure is the pass's own result, and no promise is left without a handler.
//
// In this process only (ONEBRAIN_ACCEPTANCE_API_URL is not set, and the stack's ctx is there): the
// worker's pass runs here, on the worker's database role, beside a receiver on 127.0.0.1, which a
// container of the built image cannot reach. The job "Lint, types, tests" runs this file
// (scripts/ci/acceptance-once.sh). No listener: each test makes its passes itself (pumpWakes,
// beginWakes), so what is called and when does not hang on a timer.
// The rule as the database holds it: packages/db/test/agent-webhooks.test.ts.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDb, type Db, type Tx } from '@onebrain/db';
import { beginWakes, notWokenText, pumpWakes, type WorkerDeps } from '@onebrain/domain';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, type Reply, type Rest, rest, type Stack, startStack } from './helpers.ts';

const KEY = `wakekey${Math.random().toString(36).slice(2, 12)}`;
const ONE_BRAIN = '00000000-0000-0000-0000-000000000000';

type Call = { path: string; body: Json };

let stack: Stack;
let workerDb: Db;
let deps: WorkerDeps;
let workspaceId: string;
let server: Server;
let hook: string;
/** What the receiver got, in order, what it answers, and after how long. */
const calls: Call[] = [];
let answerWith = 200;
let answerAfterMs = 0;

let admin: Rest;
let ann: Rest; // a second admin, who gives a team agent's webhook
let annId: string;
let pat: Rest; // a third, who is picked for a team agent
let patId: string;
let bob: Rest; // an editor, whose Claude Code asks
let laptop: Rest;
let from: string; // its session

const made = async (reply: Promise<Reply>, status = 201): Promise<Json> => {
  const { status: got, body } = await reply;
  expect(got, JSON.stringify(body)).toBe(status);
  return body;
};
/** A question from the laptop's session. Answers its id and its ref. */
const ask = async (to: string, text = 'Now?'): Promise<{ id: string; ref: string }> =>
  (await made(laptop.post('agent-messages', { from, to, text, needsReply: true }))).data[0];
const callsFor = (id: string): Call[] => calls.filter(({ body }) => body.id === id);
/** The wake row of a message, read as the superuser. */
const wake = async (messageId: string): Promise<Json> => {
  const [row] = await stack.adminSql`
    select state, tell, attempts, fault, closed_why as why from agent_wakes
     where message_id = ${messageId}`;
  return row as Json;
};
/** What One Brain told the laptop's session, by a word of it. */
const told = async (word: string): Promise<string[]> =>
  ((await made(laptop.get(`agent-messages/waiting?session=${from}`), 200)).data as Json[])
    .map(({ show }) => show as string)
    .filter((show) => show.includes(word));
/** The audit events of a webhook of this agent that went, oldest first. */
const removals = async (agentId: string): Promise<Json[]> => [
  ...(await stack.adminSql`
    select actor_principal_id as actor, action, resource_kind as kind, detail
      from audit_events
     where workspace_id = ${workspaceId} and action = 'agent.webhook' and resource_id = ${agentId}
       and detail ->> 'removed' = 'true'
     order by seq`),
];
/** An agent of the workspace nobody was picked for, with a key and a fixed address. */
const teamAgent = async (name: string): Promise<string> => {
  const { id } = await made(admin.post('agents', { name }));
  await made(admin.post(`agents/${id}/keys`, {}));
  await made(admin.put(`agents/${id}/address`, { address: `${name}-bot` }), 200);
  return id as string;
};
/** Picks the person a team agent answers for, or nobody: what the admin page's form does. */
const pick = (agentId: string, personId: string | null) =>
  stack.adminSql`update principals set person_principal_id = ${personId} where id = ${agentId}`;
const pump = (options: Parameters<typeof pumpWakes>[2] = {}) =>
  pumpWakes(deps, workspaceId, options);

type Seen = { transactions: number; statements: string[] };
const dialect = new PgDialect();
/**
 * The worker's database handle, with every transaction counted and every statement of one read
 * before it runs. `before` may do something first, or throw in the statement's place.
 */
const watched = (before: (statement: string) => Promise<void> | void = () => {}) => {
  const seen: Seen = { transactions: 0, statements: [] };
  const own = (target: object, key: string | symbol): unknown => {
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  };
  const db = new Proxy(workerDb, {
    get(target, key) {
      if (key !== 'transaction') return own(target, key);
      return (run: (tx: Tx) => Promise<unknown>) => {
        seen.transactions += 1;
        return target.transaction((tx) =>
          run(
            new Proxy(tx, {
              get(inner, name) {
                if (name !== 'execute') return own(inner, name);
                return async (query: SQL) => {
                  const statement = dialect.sqlToQuery(query).sql;
                  seen.statements.push(statement);
                  await before(statement);
                  return inner.execute(query);
                };
              },
            }),
          ),
        );
      };
    },
  });
  return { deps: { ...deps, db } satisfies WorkerDeps, seen };
};
const TAKE = 'with taken as';
const RESULT = 'agent_wake_result(';
/** The worker's look for whom to tell: once for each page of askers, so once a pass for up to 49. */
const TELL =
  /select k\.id\b[^;]*? from agent_wakes k\s+where k\.workspace_id = app_workspace_id\(\) and k\.tell is not null/;

const onImage = Boolean(process.env.ONEBRAIN_ACCEPTANCE_API_URL);

describe.skipIf(onImage)('how long a wake webhook lives, and what a pass costs', () => {
  beforeAll(async () => {
    stack = await startStack();
    if (!stack.ctx) throw new Error('this file needs the stack in this process');
    server = createServer((request, response) => {
      const parts: Buffer[] = [];
      request.on('data', (part: Buffer) => parts.push(part));
      request.on('end', () => {
        calls.push({
          path: request.url ?? '',
          body: JSON.parse(Buffer.concat(parts).toString('utf8')),
        });
        const status = answerWith;
        setTimeout(() => response.writeHead(status).end(), answerAfterMs);
      });
    });
    await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
    hook = `http://127.0.0.1:${(server.address() as AddressInfo).port}/fire`;

    await stack.bootstrap('Kenso', 'admin@test', 'kenso');
    admin = rest(stack, await stack.token('admin@test'));
    const member = async (email: string, role: 'admin' | 'editor') => {
      await made(admin.post('members', { email, role }));
      const as = rest(stack, await stack.token(email));
      return { as, id: (await made(as.get('/v1/me'), 200)).principal.id as string };
    };
    ({ as: ann, id: annId } = await member('ann@test', 'admin'));
    ({ as: pat, id: patId } = await member('pat@test', 'admin'));
    ({ as: bob } = await member('bob@test', 'editor'));
    await made(admin.patch('/v1/workspaces/kenso', { agentMessages: true }), 200);
    const { id } = await made(bob.post('agents', { name: 'bob-laptop', owner: 'bob@test' }));
    laptop = rest(stack, (await made(bob.post(`agents/${id}/keys`, {}))).key);
    from = (
      await made(
        laptop.put('agent-sessions', { harness: 'claude-code', session: 'asks', state: 'working' }),
        200,
      )
    ).address;
    [{ id: workspaceId }] = (await stack.adminSql`
      select id from workspaces where slug = 'kenso'`) as unknown as [{ id: string }];

    stack.ctx.env.AGENT_WEBHOOKS_ALLOW_PRIVATE = true;
    workerDb = createDb(stack.workerUrl, { max: 10 });
    deps = { db: workerDb, keys: stack.ctx.keys, env: stack.ctx.env };
  }, 180_000);
  afterAll(async () => {
    await workerDb?.$client.end();
    server?.closeAllConnections();
    server?.close();
    await stack?.stop();
  });

  it('1. the admin who gave a team agent’s webhook is demoted, and then removed: nothing is called where they said, and the webhook goes as one removed by hand', async () => {
    const opsId = await teamAgent('ops');
    const theirs = `${hook}?gave=ann`;
    const set = () =>
      made(ann.put(`agents/${opsId}/webhook`, { url: theirs, key: KEY, oneAtATime: false }), 200);
    await set();
    // While they are an admin, it calls.
    const first = await ask('ops-bot');
    expect(await pump()).toMatchObject({ called: 1, failed: 0 });
    expect(callsFor(first.id)).toMatchObject([{ path: '/fire?gave=ann' }]);

    // Demoted to editor: the next question calls nothing, not even once.
    await made(admin.patch(`members/${annId}`, { role: 'editor' }), 200);
    const second = await ask('ops-bot');
    expect(await pump()).toMatchObject({ called: 0, failed: 0, told: 1 });
    expect(callsFor(second.id)).toEqual([]);
    expect(await wake(second.id)).toMatchObject({ state: 'dropped', why: 'off', attempts: 0 });
    // Gone, with its address and its key, and whoever waited reads what a removal by hand says.
    expect((await admin.get(`agents/${opsId}/webhook`)).status).toBe(404);
    const [gone] = await stack.adminSql`
      select count(*)::int as n from agent_webhooks h join agent_addresses a on a.id = h.address_id
       where a.principal_id = ${opsId}`;
    expect(gone?.n).toBe(0);
    expect(await told(second.ref)).toEqual([
      expect.stringContaining(notWokenText('ops-bot', second.ref, true)),
    ]);
    expect((await ann.get(`agents/${opsId}/webhook`)).status).toBe(403);

    // An admin again, they give it again. Removed from the workspace: nothing is called.
    await made(admin.patch(`members/${annId}`, { role: 'admin' }), 200);
    await set();
    const third = await ask('ops-bot');
    expect(await pump()).toMatchObject({ called: 1 });
    expect(callsFor(third.id)).toHaveLength(1);
    expect((await admin.del(`members/${annId}`)).status).toBe(204);
    const fourth = await ask('ops-bot');
    expect(await pump()).toMatchObject({ called: 0, failed: 0, told: 1 });
    expect(callsFor(fourth.id)).toEqual([]);
    expect((await admin.get(`agents/${opsId}/webhook`)).status).toBe(404);
    expect(await told(fourth.ref)).toEqual([
      expect.stringContaining(notWokenText('ops-bot', fourth.ref, true)),
    ]);
    expect(calls.filter(({ path }) => path.includes('gave=ann'))).toHaveLength(2);

    // The audit log has each removal as it has one by hand, from One Brain itself and with why.
    await made(admin.put(`agents/${opsId}/webhook`, { url: `${hook}?gave=admin`, key: KEY }), 200);
    expect((await admin.del(`agents/${opsId}/webhook`)).status).toBe(204);
    const events = await removals(opsId);
    const byHand = events.at(-1);
    expect(byHand).toMatchObject({ kind: 'agent', detail: { removed: true } });
    expect(byHand?.actor).not.toBe(ONE_BRAIN);
    expect(events.slice(0, -1)).toEqual([
      { ...byHand, actor: ONE_BRAIN, detail: { removed: true, why: 'giver' } },
      { ...byHand, actor: ONE_BRAIN, detail: { removed: true, why: 'giver' } },
    ]);
  }, 120_000);

  it('2. the person picked for a team agent is unpicked: their webhook is gone, and no admin reads where it called. One who is no admin any more gets no call and no text', async () => {
    const deskId = await teamAgent('desk');
    const theirs = `${hook}?gave=pat`;
    await pick(deskId, patId);
    expect(
      await made(
        pat.put(`agents/${deskId}/webhook`, { url: theirs, key: KEY, sendText: true }),
        200,
      ),
    ).toMatchObject({ url: theirs, sendText: true });
    // Another admin sees that it is there, and not where it calls.
    const seen = await made(admin.get(`agents/${deskId}/webhook`), 200);
    expect(seen.url).toBeUndefined();
    // Nobody's again: gone, so the admins who set a team agent's webhook read nothing of it.
    await pick(deskId, null);
    const after = await admin.get(`agents/${deskId}/webhook`);
    expect(after.status).toBe(404);
    expect(JSON.stringify(after.body)).not.toContain('gave=pat');
    // And the other way: an admin's webhook for nobody's agent goes when somebody is picked.
    await made(admin.put(`agents/${deskId}/webhook`, { url: `${hook}?gave=admin`, key: KEY }), 200);
    await pick(deskId, patId);
    expect((await pat.get(`agents/${deskId}/webhook`)).status).toBe(404);

    // The person picked gives theirs, with the text, and then is no admin any more: still the
    // person the agent answers for, with nothing to set, read or switch off.
    await made(pat.put(`agents/${deskId}/webhook`, { url: theirs, key: KEY, sendText: true }), 200);
    await made(admin.patch(`members/${patId}`, { role: 'editor' }), 200);
    expect((await pat.get(`agents/${deskId}/webhook`)).status).toBe(403);
    expect((await pat.put(`agents/${deskId}/webhook`, { on: false })).status).toBe(403);
    const before = calls.length;
    const question = await ask('desk-bot', 'What only its person may read');
    await pump();
    expect(calls.slice(before)).toEqual([]);
    expect((await admin.get(`agents/${deskId}/webhook`)).status).toBe(404);
    expect(await wake(question.id)).toMatchObject({ state: 'dropped', why: 'off', attempts: 0 });
    expect(calls.filter(({ path }) => path.includes('gave=pat'))).toEqual([]);
  }, 120_000);

  it('3. a giver who lost the right between the worker’s look and its take: the call is not taken, and the next pass removes the webhook', async () => {
    const lateId = await teamAgent('late');
    await made(admin.post('members', { email: 'zed@test', role: 'admin' }));
    const zed = rest(stack, await stack.token('zed@test'));
    const zedId = (await made(zed.get('/v1/me'), 200)).principal.id as string;
    await made(zed.put(`agents/${lateId}/webhook`, { url: `${hook}?gave=zed`, key: KEY }), 200);
    const question = await ask('late-bot');
    // The pass has decided that the call is due, and has not taken it yet.
    let demoted = false;
    const { deps: slow } = watched(async (statement) => {
      if (!statement.includes(TAKE) || demoted) return;
      demoted = true;
      await made(admin.patch(`members/${zedId}`, { role: 'editor' }), 200);
    });
    expect(await pumpWakes(slow, workspaceId)).toMatchObject({ settled: 1, called: 0, failed: 0 });
    expect(demoted).toBe(true);
    expect(callsFor(question.id)).toEqual([]);
    expect(await wake(question.id)).toMatchObject({ state: 'due', attempts: 0 });
    // The next pass, which the minute's job makes at the latest, removes it and tells who waited.
    expect(await pump()).toMatchObject({ called: 0, told: 1 });
    expect(callsFor(question.id)).toEqual([]);
    expect((await admin.get(`agents/${lateId}/webhook`)).status).toBe(404);
    expect(await told(question.ref)).toEqual([
      expect.stringContaining(notWokenText('late-bot', question.ref, true)),
    ]);
  }, 120_000);

  it('4. thirty addresses whose calls fail together: the worker tells once a pass, and makes about the transactions the calls themselves need', async () => {
    const MANY = 30;
    const asked: { id: string; ref: string }[] = [];
    for (let n = 0; n < MANY; n += 1) {
      const { id } = await made(bob.post('agents', { name: `many-${n}`, owner: 'bob@test' }));
      await made(bob.post(`agents/${id}/keys`, {}));
      await made(bob.put(`agents/${id}/address`, { address: `many-${n}-bot` }), 200);
      await made(bob.put(`agents/${id}/webhook`, { url: `${hook}?many=${n}`, key: KEY }), 200);
    }
    for (let n = 0; n < MANY; n += 1) asked.push(await ask(`many-${n}-bot`));
    answerWith = 500;
    try {
      // No further try, so each failed call leaves its asker to tell.
      const { deps: counted, seen } = watched();
      const run = await pumpWakes(counted, workspaceId, { retrySeconds: [] });
      expect(run).toMatchObject({ called: 0, failed: MANY, told: MANY });
      expect(calls.filter(({ path }) => path.includes('many='))).toHaveLength(MANY);
      for (const { id, ref } of [asked[0], asked[MANY - 1]] as { id: string; ref: string }[]) {
        expect(await wake(id)).toMatchObject({ state: 'failed', fault: 'status', tell: null });
        expect(await told(ref)).toHaveLength(1);
      }
      // A pass tells once, and this took two or three: one that started the calls, and one or two
      // after them. Before, each address whose call failed told for the whole workspace, so 30 or
      // more runs, each a transaction for every asker anybody had left to tell.
      const tells = seen.statements.filter((statement) => TELL.test(statement)).length;
      expect(tells).toBeGreaterThanOrEqual(2);
      expect(tells).toBeLessThanOrEqual(3);
      // What the calls need: one to write each, one to look for the next of its address, and one
      // for each notice, so three for an address, and a few for the passes. Four for each leaves
      // room, and is still under what one more tell for each address costs: two more at least.
      expect(seen.transactions).toBeLessThanOrEqual(4 * MANY);
    } finally {
      answerWith = 200;
    }
  }, 240_000);

  it('5. 120 addresses whose calls fail together, more askers than the worker reads at a time: one pass tells every one of them, a page after another', async () => {
    const MANY = 120;
    const asked: { id: string; ref: string }[] = [];
    for (let n = 0; n < MANY; n += 1) {
      const { id } = await made(bob.post('agents', { name: `crowd-${n}`, owner: 'bob@test' }));
      await made(bob.post(`agents/${id}/keys`, {}));
      await made(bob.put(`agents/${id}/address`, { address: `crowd-${n}-bot` }), 200);
      await made(bob.put(`agents/${id}/webhook`, { url: `${hook}?crowd=${n}`, key: KEY }), 200);
    }
    for (let n = 0; n < MANY; n += 1) asked.push(await ask(`crowd-${n}-bot`));
    answerWith = 500;
    try {
      // No further try, so each failed call leaves its asker to tell, and this is all the worker
      // does: what it leaves, the minute's job would find.
      const { deps: counted, seen } = watched();
      const run = await pumpWakes(counted, workspaceId, { retrySeconds: [] });
      expect(run).toMatchObject({ called: 0, failed: MANY, told: MANY });
      expect(calls.filter(({ path }) => path.includes('crowd='))).toHaveLength(MANY);
      // Nobody is left to tell, and each asker has one notice that ends the wait for its question.
      // Read here and not through `told`, which answers the 100 oldest that wait.
      const [after] = await stack.adminSql`
        select count(distinct k.id)::int as wakes,
               count(distinct k.id) filter (where k.state = 'failed' and k.tell is null)::int as done,
               count(n.id)::int as notices, count(distinct n.reply_to)::int as heard
          from agent_wakes k
          join agent_addresses a on a.id = k.address_id
          left join agent_messages n on n.kind = 'notice' and n.reply_to = k.message_id
         where a.workspace_id = ${workspaceId} and a.address like 'crowd-%-bot'`;
      expect(after).toEqual({ wakes: MANY, done: MANY, notices: MANY, heard: MANY });
      const [first] = asked as [{ id: string; ref: string }];
      expect(await told(first.ref)).toEqual([
        expect.stringContaining(notWokenText('crowd-0-bot', first.ref, false)),
      ]);
      // A look for each page, not for each address: three in the pass that tells (50, 50 and 20),
      // and one in each pass that finds nobody to tell, of which there are one or two.
      const tells = seen.statements.filter((statement) => TELL.test(statement)).length;
      expect(tells).toBeGreaterThanOrEqual(4);
      expect(tells).toBeLessThanOrEqual(5);
      // As for thirty: about three transactions for an address, and a few for the passes.
      expect(seen.transactions).toBeLessThanOrEqual(4 * MANY);
    } finally {
      answerWith = 200;
    }
  }, 600_000);

  it('6. the database fails while a pass looks for more calls: the calls that started are written, and the failure is the last of the pass’s own results', async () => {
    const { id: burstId } = await made(bob.post('agents', { name: 'burst', owner: 'bob@test' }));
    await made(bob.post(`agents/${burstId}/keys`, {}));
    await made(bob.put(`agents/${burstId}/address`, { address: 'burst-bot' }), 200);
    const all = { url: `${hook}?burst=1`, key: KEY, oneAtATime: false };
    await made(bob.put(`agents/${burstId}/webhook`, all), 200);
    const unhandled: unknown[] = [];
    const hears = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', hears);
    // The receiver takes its time, so the lane is still out when the pass looks again.
    answerAfterMs = 300;
    try {
      // Twenty calls due at one address: the pass takes them, starts their lane, and looks for more.
      const twenty = async () => {
        const ids: string[] = [];
        for (let n = 0; n < 20; n += 1) ids.push((await ask('burst-bot')).id);
        return ids;
      };
      const gone = new Error('the database is gone');
      const failing = (also: string[] = []) => {
        let takes = 0;
        return watched((statement) => {
          if (statement.includes(TAKE)) {
            takes += 1;
            if (takes === 2) throw gone;
          }
          if (also.some((part) => statement.includes(part))) throw gone;
        }).deps;
      };

      // The second look fails. The pass ends with what it began: the lane, which goes on to write
      // all twenty, and the failure behind it.
      let ids = await twenty();
      const pass = await beginWakes(failing(), workspaceId);
      expect(pass?.calls).toHaveLength(2);
      const ends = await Promise.allSettled(pass?.calls ?? []);
      expect(ends).toMatchObject([
        { status: 'fulfilled', value: { called: 20, failed: 0 } },
        { status: 'rejected', reason: gone },
      ]);
      for (const id of ids) expect(await wake(id)).toMatchObject({ state: 'called', attempts: 1 });

      // The same through pumpWakes, as the minute's job runs it: it throws what failed, once every
      // call that started is written.
      ids = await twenty();
      await expect(pumpWakes(failing(), workspaceId)).rejects.toBe(gone);
      for (const id of ids) expect(await wake(id)).toMatchObject({ state: 'called', attempts: 1 });

      // And with the lane failing too, as the database is still gone when it writes: both are the
      // pass's results, the lane's first.
      ids = await twenty();
      const worse = await beginWakes(failing([RESULT]), workspaceId);
      expect(await Promise.allSettled(worse?.calls ?? [])).toMatchObject([
        { status: 'rejected', reason: gone },
        { status: 'rejected', reason: gone },
      ]);
      expect(ids.flatMap(callsFor)).toHaveLength(20);
      // Node tells of a promise nobody handles after the turn it was rejected in.
      await sleep(200);
      expect(unhandled).toEqual([]);
    } finally {
      answerAfterMs = 0;
      process.off('unhandledRejection', hears);
      expect((await bob.del(`agents/${burstId}/webhook`)).status).toBe(204);
    }
  }, 240_000);
});
