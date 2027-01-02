// DEV-33744: what a person is asked to decide about, on the page "To decide" (access-rules/decide.ts,
// packages/db/sql/379-to-decide.sql): whose memories it lists and finds, whom they may keep one to, and
// that a choice made on an old page changes nothing. Who may overrule a memory is overrule.test.ts.
import { randomUUID } from 'node:crypto';
import { type Caller, type Db, withLoop, withPrincipal } from '@onebrain/db';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createWorkspaceKey } from '../../src/crypto/index.ts';
import {
  type Circle,
  decideMemory,
  decideMemoryAccess,
  EVERYONE,
  forget,
  getMemory,
  listToDecide,
  memoryPerson,
  moveMemories,
  overruleMemory,
  type RuleVerdict,
  rejectMemory,
  remember,
  restoreMemory,
  setAgentPerson,
} from '../../src/index.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import { testCaller } from '../helpers.ts';
import { type Fixture, lifecycleFixture } from '../loop/lifecycle-fixture.ts';
import { addRule } from './helpers.ts';

let fx: Fixture;
let admin: Db;
let bot: Caller; // a team agent; A is its person
let ours: string; // the rule that admits A and B
let theirs: string; // admits B alone
const page = (caller: Caller): Caller => ({ ...caller, via: 'rest' });

const rule = (sentence: string, principalIds: string[], groupIds: string[] = []) =>
  addRule(
    { db: admin, keys: fx.ctx.keys },
    { workspaceId: fx.ws, sentence, principalIds, groupIds },
  );

beforeAll(async () => {
  fx = await lifecycleFixture();
  admin = fx.database.connect('admin');
  const [row] = await fx.seed`
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', 'release-bot', ${fx.ws}, 'workspace') returning id`;
  bot = testCaller({
    principalId: row?.id,
    actsAs: row?.id,
    kind: 'agent',
    displayName: 'release-bot',
    email: null,
    workspaceId: fx.ws,
    role: null,
    ownerPrincipalId: null,
  });
  await fx.grant('notes', 'principal', bot.principalId, 'edit');
  await person(fx.asA);
  ours = await rule('Salaries', [fx.asA.principalId, fx.asB.principalId]);
  theirs = await rule('The merger', [fx.asB.principalId]);
});
afterAll(() => fx?.close());
const later: string[] = [];
afterEach(async () => {
  for (const id of later.splice(0)) await fx.seed`delete from access_rules where id = ${id}`;
  await fx.seed`update memories set status = 'retired', valid_to = now() where workspace_id = ${fx.ws}`;
  await person(fx.asA);
});

const person = (who: Caller | null) =>
  setAgentPerson(fx.ctx, fx.asAdmin, {
    agentId: bot.principalId,
    personId: who?.principalId ?? null,
  });
let said = 0;
/** A memory as its caller saves it while a rule is on: it waits. */
const saved = async (caller: Caller = fx.asA, folder = 'notes', text = `Worth keeping ${++said}`) =>
  (await remember(fx.ctx, caller, { text, folder })).memory.id;
/** And what the chunk job writes of it, for the words half of search. */
const indexed = async (caller: Caller, text: string) => {
  const id = await saved(caller, 'notes', text);
  await fx.seed`
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
    values (${fx.ws}, 'memory', ${id}, ${await fx.nodeId('notes')}, 0, ${Buffer.alloc(40)},
            to_tsvector('english', ${text}))`;
  return id;
};
/** The loop's answer about it. */
const answer = async (id: string, verdict: Partial<RuleVerdict>) => {
  await withLoop(fx.loop, fx.ws, async (tx) =>
    decideMemoryAccess(tx, {
      memoryId: id,
      verdict: { ruleIds: [], unsure: false, ...verdict },
      personId: await memoryPerson(tx, id),
      dedupeKey: randomUUID(),
    }),
  );
  return id;
};
const list = (caller: Caller, input?: Parameters<typeof listToDecide>[2]) =>
  listToDecide(fx.ctx, page(caller), input);
const ids = async (caller: Caller, input?: Parameters<typeof listToDecide>[2]) =>
  (await list(caller, input)).data.map(({ id }) => id);
/** What the page shows of one memory. */
const shown = async (caller: Caller, id: string) => (await list(caller, { find: id })).data[0];
/** Nothing at all: the same answer as for an id that is none. */
const nothing = async (caller: Caller, id: string) => {
  const data = [...(await ids(caller)), ...(await ids(caller, { find: id }))];
  expect(data.filter((one) => one === id)).toEqual([]);
};
const decide = async (caller: Caller, id: string, choice: string, version?: string) =>
  decideMemory(fx.ctx, page(caller), {
    id,
    choice,
    version: version ?? (await shown(caller, id))?.version ?? '',
  });
/** `count` memories more like this one, saved in one go, so that each has waited as long. */
const copies = (id: string, count: number) => fx.seed`
  insert into memories
  select copy.* from generate_series(1, ${count}) as n cross join memories m
   cross join lateral jsonb_populate_record(
     m, jsonb_build_object('n', n, 'id', gen_random_uuid(), 'dedupe_key', gen_random_uuid())) copy
   where m.id = ${id}`;
/** The database statements the API sends for a call. */
const asked = async (call: () => Promise<unknown>) => {
  const { options } = fx.app.$client as unknown as { options: { debug?: unknown } };
  const sent: string[] = [];
  options.debug = (_connection: number, statement: string) => sent.push(statement);
  try {
    await call().catch(() => {});
  } finally {
    options.debug = undefined;
  }
  return sent;
};
const reads = (caller: Caller, id: string) =>
  getMemory(fx.ctx, caller, { id }).then(
    () => true,
    () => false,
  );

describe('listToDecide: what it lists', () => {
  it("lists the caller's own and their agent's, waiting and unsure, the oldest first", async () => {
    const own = await saved(fx.asA, 'notes', 'Ada earns 90 thousand');
    const agents = await saved(bot);
    const unsure = await answer(await saved(fx.asAgent), { unsure: true }); // acts for A
    const { data, next } = await list(fx.asA);
    expect(data.map(({ id, agent, folder, sees }) => ({ id, agent, folder, sees }))).toEqual([
      { id: own, agent: null, folder: 'notes', sees: 'you' },
      { id: agents, agent: 'release-bot', folder: 'notes', sees: 'you' },
      { id: unsure, agent: null, folder: 'notes', sees: 'you' },
    ]);
    expect(data[0]?.text).toBe('Ada earns 90 thousand');
    expect(next).toBeNull();
  });

  it('lists nothing that is decided, forgotten, or in a private folder', async () => {
    await answer(await saved(), {});
    await answer(await saved(), { ruleIds: [ours] });
    const chosen = await saved();
    await overruleMemory(fx.ctx, fx.asA, chosen, { open: true });
    await forget(fx.ctx, fx.asA, { id: await saved(), reason: 'wrong' });
    await remember(fx.ctx, fx.asA, { text: 'Mine alone', visibility: 'private' });
    const moved = await saved();
    await withPrincipal(fx.app, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'me/notes'));
    await moveMemories(fx.ctx, fx.asA, { ids: [moved], to: 'me/notes' });
    expect(await ids(fx.asA)).toEqual([]);
    await nothing(fx.asA, moved);
  });

  it('tells nobody else of one: not an admin, a teammate, or a person of another workspace', async () => {
    const own = await saved();
    const agents = await saved(bot);
    // Somebody of both workspaces, who asks in the other one.
    await admin.transaction((tx) => createWorkspaceKey(tx, fx.ctx, fx.otherWs));
    await fx.seed`insert into workspace_members (workspace_id, principal_id, role)
                  values (${fx.otherWs}, ${fx.asA.principalId}, 'editor')`;
    const stranger = { ...fx.asA, workspaceId: fx.otherWs };
    for (const caller of [fx.asAdmin, fx.asB, fx.asC, stranger]) {
      await nothing(caller, own);
      await nothing(caller, agents);
    }
    // An admin who may overrule it, once they see it, is still not asked about it.
    await answer(own, {});
    expect(await reads(fx.asAdmin, own)).toBe(true);
    await nothing(fx.asAdmin, own);
  });

  it("follows the agent's person", async () => {
    const id = await saved(bot);
    await person(fx.asB);
    await nothing(fx.asA, id);
    expect(await ids(fx.asB)).toEqual([id]);
    await person(null);
    await nothing(fx.asB, id);
  });

  it('leaves out one that a rule they do not pass hides from them, and one in a folder they do not read', async () => {
    // The person chose, and the model is unsure about a rule that came later.
    const id = await saved();
    await overruleMemory(fx.ctx, fx.asA, id, { ruleIds: [ours] });
    later.push(await rule('A later one', []));
    await answer(id, { unsure: true });
    expect(await ids(fx.asA)).toEqual([id]);
    await fx.seed`update memories set access_keys = access_keys || ${theirs}::uuid where id = ${id}`;
    await nothing(fx.asA, id);

    const acme = await saved(fx.asA, 'clients/acme');
    expect(await ids(fx.asA)).toEqual([acme]);
    await fx.seed`delete from group_members where principal_id = ${fx.asA.principalId}`;
    await nothing(fx.asA, acme);
    await fx.seed`insert into group_members (workspace_id, group_id, principal_id)
                  values (${fx.ws}, ${fx.teamId}, ${fx.asA.principalId})`;
  });

  it('gives 20 at a time, and what comes after', async () => {
    const all: string[] = [];
    for (let i = 0; i < 21; i++) all.push(await saved(i % 2 ? fx.asA : bot));
    const first = await list(fx.asA);
    expect(first.data.map(({ id }) => id)).toEqual(all.slice(0, 20));
    const second = await list(fx.asA, { after: first.next ?? '' });
    expect([second.data.map(({ id }) => id), second.next]).toEqual([all.slice(20), null]);
    await expect(list(fx.asA, { after: 'nonsense' })).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });

  it('has no row left for one that is forgotten or rejected, and one again when it is restored', async () => {
    const rows = async (id: string) => [
      ...(await fx.seed`select state, person_id from memory_access where memory_id = ${id}`),
    ];
    const pending = await saved(bot);
    const unsure = await answer(await saved(), { unsure: true });
    const chosen = await saved();
    await overruleMemory(fx.ctx, fx.asA, chosen, { ruleIds: [ours] });
    for (const id of [pending, unsure, chosen]) {
      await forget(fx.ctx, fx.asA, { id, reason: 'wrong' });
    }
    const rejected = await saved();
    await rejectMemory(fx.ctx, fx.asA, { id: rejected });
    for (const id of [pending, unsure, rejected]) expect(await rows(id)).toEqual([]);

    for (const id of [pending, unsure, chosen]) await restoreMemory(fx.ctx, page(fx.asA), id);
    expect(await ids(fx.asA)).toEqual([pending, unsure]);
    expect(await rows(pending)).toEqual([{ state: 'pending', person_id: bot.principalId }]);
    expect(await rows(unsure)).toEqual([{ state: 'pending', person_id: fx.asA.principalId }]);
    // What a person decided holds when the memory comes back.
    expect(await rows(chosen)).toEqual([{ state: 'overruled', person_id: fx.asA.principalId }]);
    expect(await reads(fx.asC, chosen)).toBe(false);
  });

  it('looks at 10,000 that wait and leads on from there, and names none it left out', async () => {
    const hidden = await saved(fx.asA, 'clients/acme');
    await copies(hidden, 10_001);
    const seen = await saved();
    await fx.seed`delete from group_members where principal_id = ${fx.asA.principalId}`;
    try {
      const first = await list(fx.asA);
      expect(first.data).toEqual([]);
      // The place it stopped at is a hidden memory: neither its id nor its time is to be read there.
      const cursor = Buffer.from(first.next ?? '', 'base64url').toString('latin1');
      expect(cursor).not.toBe('');
      expect(cursor).not.toMatch(/[0-9a-f]{8}-|\d{4}-\d\d/);
      const { data, next } = await list(fx.asA, { after: first.next ?? '' });
      expect([data.map(({ id }) => id), next]).toEqual([[seen], null]);
      // Nor is somebody else's cursor of use to them.
      await expect(list(fx.asB, { after: first.next ?? '' })).rejects.toMatchObject({
        code: 'invalid_request',
      });
    } finally {
      await fx.seed`insert into group_members (workspace_id, group_id, principal_id)
                    values (${fx.ws}, ${fx.teamId}, ${fx.asA.principalId})`;
    }
  });

  it('is for a person on the page alone', async () => {
    const id = await saved();
    for (const caller of [
      page(fx.asAgent),
      page(bot),
      { ...fx.asA, via: 'cli' as const },
      { ...fx.asA, via: 'mcp' as const },
    ]) {
      await expect(listToDecide(fx.ctx, caller)).rejects.toMatchObject({ code: 'forbidden' });
      await expect(
        decideMemory(fx.ctx, caller, { id, version: '', choice: EVERYONE }),
      ).rejects.toMatchObject({ code: 'forbidden' });
    }
  });
});

describe('listToDecide: the search', () => {
  it('finds theirs by words and by id, also the decided ones, with who sees each now', async () => {
    const open = await answer(await indexed(fx.asA, 'Zebra crossing in Oslo'), {});
    const kept = await answer(await indexed(bot, 'Zebra crossing in Rome'), {
      ruleIds: [ours],
    });
    const waits = await indexed(fx.asA, 'Zebra crossing in Bern');
    await answer(await indexed(fx.asB, 'Zebra crossing in Kyiv'), {}); // A reads it, B's
    const found = (await list(fx.asA, { find: 'zebra' })).data;
    expect(new Map(found.map(({ id, sees }) => [id, sees]))).toEqual(
      new Map([
        [open, 'everyone'],
        [kept, 'circles'],
        [waits, 'you'],
      ]),
    );
    expect(found.find(({ id }) => id === kept)?.within).toMatchObject([
      { me: true, people: [{ name: 'b', email: 'b@test' }] },
    ]);
    expect(await ids(fx.asA, { find: ` ${kept} ` })).toEqual([kept]);
    expect(await ids(fx.asA, { find: randomUUID() })).toEqual([]);
    expect(await ids(fx.asA, { find: 'giraffe' })).toEqual([]);
  });

  // To say who sees it takes some milliseconds, which would tell a hidden one from none at all.
  it('does the same for the id of a memory that is hidden from them as for one of none', async () => {
    const id = await answer(await saved(), { ruleIds: [theirs] });
    const choice = { version: '', choice: EVERYONE };
    const finds = (find: string) => asked(() => list(fx.asA, { find }));
    const saves = (find: string) =>
      asked(() => decideMemory(fx.ctx, page(fx.asA), { id: find, ...choice }));
    for (const call of [finds, saves]) {
      const sent = await call(id);
      expect(sent.length).toBeGreaterThan(1);
      expect(sent).toEqual(await call(randomUUID()));
      expect(sent.join()).not.toContain('access_decidable');
    }
  });

  it('finds nothing that is forgotten', async () => {
    const id = await indexed(fx.asA, 'Zebra crossing in Lima');
    await forget(fx.ctx, fx.asA, { id, reason: 'wrong' });
    expect(await ids(fx.asA, { find: 'zebra' })).toEqual([]);
    expect(await ids(fx.asA, { find: id })).toEqual([]);
  });
});

describe('whom the caller may keep a memory to', () => {
  it('names the people of each rule they pass, and nothing of any other', async () => {
    later.push(await rule('By group', [], [fx.teamId]));
    later.push(
      await rule('The same people as the first', [fx.asA.principalId, fx.asB.principalId]),
    );
    const bare = (circles: Circle[]) =>
      circles.map(({ me, people, groups }) => ({ me, people, groups }));
    expect(bare((await list(fx.asA)).circles)).toEqual([
      { me: true, people: [{ name: 'b', email: 'b@test' }], groups: [] },
      { me: false, people: [], groups: [{ name: 'acme-team', size: 1 }] },
    ]);
    expect((await list(fx.asAdmin)).circles).toEqual([]);
    expect((await list(fx.asC)).circles).toEqual([]);
  });

  it("leaves out another workspace's group that a rule they pass names", async () => {
    // Nothing in the database stops such a rule: access_rules.group_ids has no foreign key.
    const [away] = await fx.seed`
      with w as (
        insert into workspaces (organization_id, name, slug)
        select organization_id, 'away', 'away' from workspaces where id = ${fx.ws} returning id)
      insert into groups (workspace_id, name) select id, 'away' from w returning id, workspace_id`;
    try {
      await fx.seed`insert into group_members (workspace_id, group_id, principal_id)
                    values (${away?.workspace_id}, ${away?.id}, ${fx.asB.principalId})`;
      later.push(await rule('Two groups', [fx.asA.principalId], [away?.id, fx.teamId]));
      const { circles } = await list(fx.asA);
      expect(circles[1]?.groups).toEqual([{ name: 'acme-team', size: 1 }]);
    } finally {
      await fx.seed`delete from workspaces where id = ${away?.workspace_id}`;
    }
  });

  it('tells two choices apart by who is in them, also when their names are the same', async () => {
    const sam = async (email: string) => {
      const [row] = await fx.seed`
        insert into principals (kind, display_name, email) values ('user', 'Sam', ${email})
        returning id`;
      await fx.seed`insert into workspace_members (workspace_id, principal_id, role)
                    values (${fx.ws}, ${row?.id}, 'viewer')`;
      later.push(await rule(`With ${email}`, [fx.asA.principalId, row?.id]));
      return { ...fx.asC, principalId: row?.id, actsAs: row?.id };
    };
    const [one, other] = [await sam('sam.one@test'), await sam('sam.other@test')];
    const id = await saved();
    const { circles } = await list(fx.asA);
    expect(circles.map(({ people }) => people.map(({ email }) => email))).toEqual([
      ['b@test'],
      ['sam.one@test'],
      ['sam.other@test'],
    ]);
    await decide(fx.asA, id, circles[2]?.key ?? '');
    expect([await reads(one, id), await reads(other, id)]).toEqual([false, true]);
    expect((await shown(fx.asA, id))?.within.map(({ key }) => key)).toEqual([circles[2]?.key]);
  });

  it('is another choice once somebody else is in its group, of the same size', async () => {
    later.push(await rule('By group', [], [fx.teamId]));
    const swap = async (out: Caller, into: Caller) => {
      await fx.seed`delete from group_members where principal_id = ${out.principalId}`;
      await fx.seed`insert into group_members (workspace_id, group_id, principal_id)
                    values (${fx.ws}, ${fx.teamId}, ${into.principalId})`;
      return (await list(fx.asA)).circles[1];
    };
    const before = await swap(fx.asC, fx.asC);
    const after = await swap(fx.asC, fx.asB);
    await fx.seed`delete from group_members where principal_id = ${fx.asB.principalId}`;
    expect(after?.groups).toEqual(before?.groups);
    expect(after?.key).not.toBe(before?.key);
  });
});

describe('decideMemory', () => {
  it('opens one to everyone who reads the folder, and it leaves the list', async () => {
    const id = await saved(bot);
    expect(await reads(fx.asB, id)).toBe(false);
    expect(await decide(fx.asA, id, EVERYONE)).toMatchObject({ folder: 'notes', circle: null });
    expect(await reads(fx.asB, id)).toBe(true);
    expect(await ids(fx.asA)).toEqual([]);
    expect(await shown(fx.asA, id)).toMatchObject({ sees: 'everyone', within: [] });
  });

  it('keeps an open one to the people of a rule they pass', async () => {
    const id = await answer(await saved(), {});
    const [circle] = (await list(fx.asA)).circles;
    expect((await decide(fx.asA, id, circle?.key ?? '')).circle?.key).toBe(circle?.key);
    expect([await reads(fx.asB, id), await reads(fx.asC, id), await reads(fx.asAdmin, id)]).toEqual(
      [true, false, false],
    );
  });

  it('says so when the same words are there for these people already', async () => {
    const text = 'The office moves in May';
    const [first, second] = [await saved(fx.asA, 'notes', text), await saved(bot, 'notes', text)];
    await decide(fx.asA, first, EVERYONE);
    await expect(decide(fx.asA, second, EVERYONE)).rejects.toThrow(
      'The same words are already saved in notes for the people you chose, so nothing changed',
    );
  });

  it("refuses somebody else's as one that is not there", async () => {
    const id = await answer(await saved(fx.asB), {});
    const none = await decide(fx.asA, randomUUID(), EVERYONE).catch((error) => error);
    for (const caller of [fx.asA, fx.asAdmin]) {
      const error = await decide(caller, id, EVERYONE).catch((error) => error);
      expect([error.code, error.message]).toEqual([none.code, none.message]);
    }
    expect(none.code).toBe('not_found');
  });

  it('changes nothing for a choice made on an old page', async () => {
    const mine = await rule('Bonuses', [fx.asA.principalId]);
    later.push(mine);
    const id = await saved();
    const old = await shown(fx.asA, id);
    const key = (await list(fx.asA)).circles[1]?.key ?? '';
    const refused = async (choice: string, version?: string) =>
      expect(decide(fx.asA, id, choice, version)).rejects.toMatchObject({ code: 'conflict' });
    // The check came to it meanwhile, and a rule covers it.
    await answer(id, { ruleIds: [ours] });
    await refused(EVERYONE, old?.version);
    // A rule they do not pass answers as one that is not there.
    await refused((await list(fx.asB)).circles[1]?.key ?? '');
    await refused('nonsense');
    // The rule lets in somebody else since, and then it ended.
    await fx.seed`update access_rules set principal_ids = ${[fx.asA.principalId, fx.asC.principalId]}
                   where id = ${mine}`;
    await refused(key);
    const now = (await list(fx.asA)).circles[1]?.key ?? '';
    await fx.seed`update access_rules set state = 'removed' where id = ${mine}`;
    await refused(now);
    expect([await reads(fx.asB, id), await reads(fx.asC, id)]).toEqual([true, false]);
    // Forgotten meanwhile: as one that is not there.
    await forget(fx.ctx, fx.asA, { id, reason: 'wrong' });
    await expect(decide(fx.asA, id, EVERYONE, old?.version)).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});
