// DEV-32609: a memory an access rule covers, end to end over HTTP and MCP. Alice and Bob are in the
// group acme, which the rule admits; Carol reads the same folder and is in no group. Alice saves a
// memory: only she finds it until it is decided, then Bob does too, and Carol gets from every read
// what she got before the memory existed. The admin is in no group either: a rule holds for them too.
// What each key means in the database is in packages/db/test/access-keys.test.ts.
import { randomUUID } from 'node:crypto';
import { closeDb, createDb, type Db, withLoop } from '@onebrain/db';
import { type Ctx, decideMemoryAccess, keysOf } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearBriefCache } from '../../../packages/domain/src/brief/cache.ts';
import { dedupeKey, memoryScope } from '../../../packages/domain/src/memories/keys.ts';
import { addRule } from '../../../packages/domain/test/access-rules/helpers.ts';
import { type Json, type Rest, rest, type Stack, startStack } from './acceptance/helpers.ts';

const TEXT = 'The Zephyr contract renews at ninety thousand euros in March';
const QUERY = 'Zephyr contract renewal';
const PEOPLE = ['alice', 'bob', 'carol', 'admin'] as const;
type Name = (typeof PEOPLE)[number];

let stack: Stack;
let adminDb: Db;
let loopDb: Db;
let workspaceId: string;
let folderId: string;
let groupId: string;
let bobId: string;
let ruleId: string;
let hidden: string; // the memory the rule covers
const tokens = {} as Record<Name, string>;
const as = {} as Record<Name, Rest>;
const before = {} as Record<Name, Json>; // each one's answers while the memory did not exist

/** One MCP call: the tool's whole result. */
const tool = async (name: Name, call: string, args: Record<string, unknown>): Promise<Json> => {
  const response = await fetch(`${stack.url}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokens[name]}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: call, arguments: args },
    }),
  });
  const raw = await response.text();
  return JSON.parse(raw.startsWith('{') ? raw : (/^data: (.*)$/m.exec(raw)?.[1] ?? '{}')).result;
};

/** What the five reads that could show the memory answer. Only the brief's clock is left out. */
const reads = async (name: Name): Promise<Json> => {
  const ok = async (reply: Promise<{ status: number; body: Json }>) => {
    const { status, body } = await reply;
    expect(status).toBe(200);
    return body;
  };
  const { generatedAt, cached, ...brief } = await ok(as[name].get('context?scope=team'));
  return {
    search: await ok(as[name].post('search', { query: QUERY })),
    words: await ok(as[name].post('search', { query: QUERY, mode: 'words' })),
    list: await ok(as[name].get('memories?folder=team')),
    brief,
    mcpSearch: await tool(name, 'search', { query: QUERY }),
  };
};
const finds = (answers: Json, id: string) =>
  Object.fromEntries(
    Object.entries(answers).map(([read, answer]) => [read, JSON.stringify(answer).includes(id)]),
  );
const EVERY = { search: true, words: true, list: true, brief: true, mcpSearch: true };
const NONE = { search: false, words: false, list: false, brief: false, mcpSearch: false };

/** The whole answer to GET one memory, as bytes, with the headers that are not the clock's or the request's. */
const getRaw = async (name: Name, id: string) => {
  const response = await fetch(`${stack.url}/v1/workspaces/kenso/memories/${id}`, {
    headers: { Authorization: `Bearer ${tokens[name]}` },
  });
  const headers = Object.fromEntries(response.headers);
  delete headers.date;
  delete headers['x-request-id'];
  return { status: response.status, headers, body: await response.text() };
};

/** The decision the loop writes once the model answered, for the hidden memory unless named. */
const decide = (ruleIds: string[], memoryId = hidden, text = TEXT) =>
  withLoop(loopDb, workspaceId, async (tx) => {
    const verdict = { ruleIds, unsure: false };
    const keys = keysOf(verdict, null);
    await decideMemoryAccess(tx, {
      memoryId,
      verdict,
      personId: null,
      dedupeKey: await dedupeKey(
        tx,
        stack.ctx as Ctx,
        workspaceId,
        memoryScope(folderId, null, keys),
        text,
      ),
    });
  });

beforeAll(async () => {
  stack = await startStack();
  adminDb = createDb(stack.adminUrl, { max: 1 });
  loopDb = createDb(stack.loopUrl, { max: 1 });
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  for (const name of PEOPLE) {
    tokens[name] = await stack.token(`${name}@test`);
    as[name] = rest(stack, tokens[name]);
  }
  const made = async (reply: Promise<{ status: number; body: Json }>) => {
    const { status, body } = await reply;
    expect(status, JSON.stringify(body)).toBe(201);
    return body;
  };
  const ids: Record<string, string> = {};
  for (const name of ['alice', 'bob', 'carol'] as const) {
    const member = await made(as.admin.post('members', { email: `${name}@test`, role: 'editor' }));
    ids[name] = member.principalId;
  }
  bobId = ids.bob as string;
  groupId = (await made(as.admin.post('groups', { name: 'acme' }))).id;
  for (const name of ['alice', 'bob']) {
    await made(as.admin.post(`groups/${groupId}/members`, { email: `${name}@test` }));
  }
  folderId = (await made(as.admin.post('folders', { path: 'team' }))).id;
  const [workspace] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
  workspaceId = workspace?.id;
  // The loop's agent, which decides: made when an admin switches the loop on.
  const loop = { enabled: true, endpoint: 'fake', monthlyCapCents: 500 };
  expect((await as.admin.put('loop/settings', loop)).status).toBe(200);

  // One memory from before the rule, so nobody's answers are empty.
  await made(
    as.alice.post('memories', {
      text: 'The Zephyr contract is kept in the shared drive',
      folder: 'team',
      kind: 'decision',
    }),
  );
  ruleId = await addRule(
    { db: adminDb, keys: (stack.ctx as Ctx).keys },
    { workspaceId, sentence: 'Prices and contracts of Zephyr', groupIds: [groupId] },
  );
  await stack.runJobs();
  for (const name of PEOPLE) before[name] = await reads(name);
  clearBriefCache(); // the API keeps a brief for 10 minutes, which would hide what a new one says

  hidden = (await made(as.alice.post('memories', { text: TEXT, folder: 'team', kind: 'decision' })))
    .id;
  await stack.runJobs(); // its chunk and its vector
});
afterAll(async () => {
  for (const db of [adminDb, loopDb]) if (db) await closeDb(db);
  await stack?.stop();
});

const missing = randomUUID();
/** The person gets what they got before the memory existed, and its id is an id like any other. */
const seesNothing = async (name: Name) => {
  const answers = await reads(name);
  expect(answers, name).toEqual(before[name]);
  expect(finds(answers, hidden), name).toEqual(NONE);
  const one = await getRaw(name, hidden);
  expect(one.status, name).toBe(404);
  expect(one, name).toEqual(await getRaw(name, missing));
  const read = await tool(name, 'read', { id: hidden });
  expect(read.isError, name).toBe(true);
  expect(read, name).toEqual(await tool(name, 'read', { id: missing }));
};
const seesIt = async (name: Name) => {
  expect(finds(await reads(name), hidden), name).toEqual(EVERY);
  const one = await getRaw(name, hidden);
  expect(one.status, name).toBe(200);
  expect(JSON.parse(one.body).text).toBe(TEXT);
};

describe('a memory under an access rule', () => {
  it('shows only to who saved it while it waits for the check', async () => {
    await seesIt('alice');
    await seesNothing('bob');
    await seesNothing('carol');
    await seesNothing('admin');
  });

  it('shows to the people of its rule once it is decided, and to Carol nothing at all', async () => {
    await decide([ruleId]);
    clearBriefCache();
    await seesIt('alice');
    await seesIt('bob');
    await seesNothing('carol');
    await seesNothing('admin');
  });

  it('is gone for Bob the moment they leave the group, from a kept brief too', async () => {
    expect(finds(await reads('bob'), hidden)).toEqual(EVERY); // Bob's brief is kept for 10 minutes
    const left = await as.admin.del(`groups/${groupId}/members/${bobId}`);
    expect(left.status).toBe(204);
    await seesNothing('bob');
    await seesIt('alice');
  });
});

// DEV-32611: a forget with a correction leaves the id of what was forgotten in the new memory twice,
// in supersedesId and in its source's ref. Carol reads the new memory and may not learn of the old.
describe('a memory that corrects a hidden one', () => {
  const OLD = 'The Quokka retainer costs four thousand euros a month';
  const NEW = 'The Quokka retainer is paid each month';
  let older: string;
  let newer: string;
  let file: string;

  beforeAll(async () => {
    const saved = await as.alice.post('memories', { text: OLD, folder: 'team' });
    expect(saved.status).toBe(201);
    older = saved.body.id;
    await decide([ruleId], older, OLD);
    const forgot = await as.alice.post(`memories/${older}/forget`, {
      reason: 'It says the price',
      correction: NEW,
    });
    expect(forgot.status).toBe(200);
    newer = forgot.body.replacement.id;
    await decide([], newer, NEW); // no rule covers the correction: everyone in the folder reads it
    await stack.runJobs();
    const put = await as.admin.put('files', {
      path: 'team/retainers.md',
      body: '# Retainers',
      baseVersion: 0,
    });
    expect(put.status).toBe(200);
    const [node] = await stack.adminSql`
      select id from nodes where workspace_id = ${workspaceId} and path = 'team/retainers.md'`;
    file = node?.id;
    await stack.adminSql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, score)
      values (${workspaceId}, ${newer}, ${file}, 'cited', 0.5)`;
  });

  const routes: [string, (name: Name) => Promise<{ status: number; body: Json }>][] = [
    ['GET memories/{id}', (name) => as[name].get(`memories/${newer}`)],
    ['GET memories', (name) => as[name].get('memories?folder=team')],
    ['POST search', (name) => as[name].post('search', { query: 'Quokka retainer' })],
    ['GET graph/memories', (name) => as[name].get(`graph/memories?node=${file}`)],
  ];
  it.each(routes)('is named by %s to Alice only', async (_route, answer) => {
    const [alices, carols] = [await answer('alice'), await answer('carol')];
    expect([alices.status, carols.status]).toEqual([200, 200]);
    expect(JSON.stringify(alices.body)).toContain(`forget:${older}`);
    expect(JSON.stringify(carols.body)).toContain(newer);
    expect(JSON.stringify(carols.body)).not.toContain(older);
  });

  it('is named by no MCP answer to Carol', async () => {
    for (const [call, args] of [
      ['search', { query: 'Quokka retainer' }],
      ['read', { id: newer }],
    ] as const) {
      const answer = JSON.stringify(await tool('carol', call, args));
      expect(answer, call).toContain(newer);
      expect(answer, call).not.toContain(older);
    }
  });
});
