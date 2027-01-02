// DEV-20542: GET memories/counts, GET tree's memoryCount and the agentsMayWiden setting. On the
// memories fixture: a@test and b@test are editors; clients/secret is restricted with no grant, so
// neither reads it; a@test's private memory is a@test's alone. The tests run in order: the later
// ones change rows the earlier ones read. The last part has a fixture of its own, with access rules
// (DEV-32610): for each of three people the count, and GET tree's, is the length of the list, whatever
// is hidden.
import { type Caller, withLoop, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decideMemoryAccess, memoryPerson } from '../../src/access-rules/index.ts';
import { getWorkspace } from '../../src/identity/workspaces.ts';
import { updateWorkspace } from '../../src/lifecycle/update.ts';
import { countMemories } from '../../src/memories/counts.ts';
import { forget } from '../../src/memories/forget.ts';
import { listMemories } from '../../src/memories/list.ts';
import { moveMemories } from '../../src/memories/move.ts';
import { remember } from '../../src/memories/remember.ts';
import { listTree } from '../../src/tree/list.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import { addRule } from '../access-rules/helpers.ts';
import { type Fixture as LoopFixture, lifecycleFixture } from '../loop/lifecycle-fixture.ts';
import { type Fixture, setup } from './fixture.ts';

type Input = Parameters<typeof countMemories>[2];

let fx: Fixture;
let boss: Caller; // b@test once an admin: reads the restricted folder too
const ids: Record<string, string> = {};

beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
    for (const path of ['clients/acme', 'clients/secret', 'notes']) {
      await ensureFolder(tx, fx.asA, path);
    }
  });
  const save = async (name: string, text: string, folder: string | null, kind?: 'decision') => {
    const input = { text, ...(folder ? { folder } : {}), ...(kind ? { kind } : {}) };
    ids[name] = (await remember(fx.ctx, fx.asA, input)).memory.id;
  };
  await save('clients', 'Clients pay net 30', 'clients');
  await save('acme1', 'Acme renews in April', 'clients/acme');
  await save('acme2', 'Acme wants a quote by Friday', 'clients/acme', 'decision');
  await save('notes', 'Standup moved to ten', 'notes');
  await save('secret', 'The secret project is called Kite', 'clients/secret');
  await save('mine', 'I prefer short replies', null);
  await fx.admin.execute(
    sql`update nodes set access = 'restricted' where workspace_id = ${fx.kenso} and path = 'clients/secret'`,
  );
  await fx.admin.execute(
    sql`update workspace_members set role = 'admin' where workspace_id = ${fx.kenso} and principal_id = ${fx.b}`,
  );
  boss = { ...fx.asB, role: 'admin' };
}, 60_000);
afterAll(() => fx?.close());

const count = (caller: Caller, input: Input = {}) => countMemories(fx.ctx, caller, input);
const failure = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (error) {
    const { code, message } = error as { code: string; message: string };
    return { code, message };
  }
  throw new Error('It did not fail');
};
/** How many memories GET memories lists for the same question: what a count must equal. */
const listed = async (caller: Caller, input: Input = {}) => {
  let cursor: string | undefined;
  let total = 0;
  for (let pages = 0; pages < 20; pages++) {
    const page = await listMemories(fx.ctx, caller, { ...input, ...(cursor ? { cursor } : {}) });
    total += page.data.length;
    if (page.nextCursor === null) return total;
    cursor = page.nextCursor;
  }
  throw new Error('More than 20 pages');
};

describe('countMemories', () => {
  it('counts what the caller may read, by folder, with their own last', async () => {
    expect(await count(fx.asA)).toEqual({
      total: 5,
      counting: false,
      places: [
        { folder: 'clients', count: 1 },
        { folder: 'clients/acme', count: 2 },
        { folder: 'notes', count: 1 },
        { folder: null, count: 1 },
      ],
    });
  });

  it('never counts a folder the caller cannot read, or another person’s own', async () => {
    // An editor with no grant: the restricted folder and a@test's private memory are not theirs.
    const asEditor = { ...fx.asB, role: 'editor' as const };
    await fx.admin.execute(
      sql`update workspace_members set role = 'editor' where workspace_id = ${fx.kenso} and principal_id = ${fx.b}`,
    );
    expect(await count(asEditor)).toEqual({
      total: 4,
      counting: false,
      places: [
        { folder: 'clients', count: 1 },
        { folder: 'clients/acme', count: 2 },
        { folder: 'notes', count: 1 },
      ],
    });
    await fx.admin.execute(
      sql`update workspace_members set role = 'admin' where workspace_id = ${fx.kenso} and principal_id = ${fx.b}`,
    );
    // The admin reads the restricted folder, and still not a@test's own.
    const all = await count(boss);
    expect(all.total).toBe(5);
    expect(all.places).toContainEqual({ folder: 'clients/secret', count: 1 });
    expect(all.places.some((place) => place.folder === null)).toBe(false);
  });

  it('says the same number GET memories lists, for each caller and filter', async () => {
    for (const caller of [fx.asA, boss, fx.asAgent]) {
      for (const input of [{}, { folder: 'clients' }, { kind: 'decision' as const }]) {
        expect((await count(caller, input)).total).toBe(await listed(caller, input));
      }
    }
  });

  it('takes a folder with every folder under it, and answers a hidden one as a missing one', async () => {
    expect(await count(fx.asA, { folder: 'clients' })).toEqual({
      total: 3,
      counting: false,
      places: [
        { folder: 'clients', count: 1 },
        { folder: 'clients/acme', count: 2 },
      ],
    });
    expect(await count(fx.asA, { folder: '/clients/acme/' })).toEqual({
      total: 2,
      counting: false,
      places: [{ folder: 'clients/acme', count: 2 }],
    });
    const hidden = await failure(count(fx.asA, { folder: 'clients/secret' }));
    const missing = await failure(count(fx.asA, { folder: 'clients/nowhere' }));
    expect(hidden).toEqual({ code: 'not_found', message: 'Not found' });
    expect(missing).toEqual(hidden);
  });

  it('filters by kind, a memory with no kind as a fact', async () => {
    expect((await count(fx.asA, { kind: 'decision' })).places).toEqual([
      { folder: 'clients/acme', count: 1 },
    ]);
    expect((await count(fx.asA, { kind: 'fact' })).total).toBe(4);
    expect(await count(fx.asA, { kind: 'event' })).toEqual({
      total: 0,
      counting: false,
      places: [],
    });
    expect(await failure(count(fx.asA, { kind: 'nonsense' as never }))).toMatchObject({
      code: 'invalid_request',
    });
  });

  it('keeps a key inside its path prefix, their own with no folder left out', async () => {
    const scoped = { ...fx.asAgent, pathPrefix: 'clients/acme' };
    expect(await count(scoped)).toEqual({
      total: 2,
      counting: false,
      places: [{ folder: 'clients/acme', count: 2 }],
    });
    expect(await failure(count(scoped, { folder: 'notes' }))).toMatchObject({
      code: 'insufficient_scope',
    });
  });

  it('needs the read scope and records one event with numbers only', async () => {
    expect(await failure(count({ ...fx.asA, scopes: ['remember'] }))).toMatchObject({
      code: 'insufficient_scope',
    });
    await count(fx.asA, { folder: 'clients' });
    const [event] = await fx.admin.execute<{ action: string; detail: unknown }>(sql`
      select action, detail from audit_events
       where workspace_id = ${fx.kenso} order by seq desc limit 1`);
    expect(event).toEqual({
      action: 'memory.count',
      detail: { total: 3, places: 2, statuses: ['unreviewed', 'accepted'] },
    });
  });

  it('counts by status, and stops counting a forgotten memory as live', async () => {
    await forget(fx.ctx, fx.asA, { id: ids.acme1 as string, reason: 'No longer true' });
    expect((await count(fx.asA, { folder: 'clients/acme' })).total).toBe(1);
    expect(await count(fx.asA, { status: 'retired' })).toEqual({
      total: 1,
      counting: false,
      places: [{ folder: 'clients/acme', count: 1 }],
    });
    expect((await count(fx.asA, { status: 'retired, accepted,unreviewed' })).total).toBe(5);
    expect(await failure(count(fx.asA, { status: 'gone' }))).toMatchObject({
      code: 'invalid_request',
    });
  });

  it('leaves out the memories of a deleted folder', async () => {
    await fx.admin.execute(
      sql`update nodes set deleted_at = now() where workspace_id = ${fx.kenso} and path = 'notes'`,
    );
    expect((await count(fx.asA)).places.map((place) => place.folder)).toEqual([
      'clients',
      'clients/acme',
      null,
    ]);
    expect((await count(fx.asA)).total).toBe(await listed(fx.asA));
    await fx.admin.execute(
      sql`update nodes set deleted_at = null where workspace_id = ${fx.kenso} and path = 'notes'`,
    );
  });
});

describe('GET tree with counts', () => {
  const memoryCounts = async (caller: Caller, path: string) =>
    Object.fromEntries(
      (await listTree(fx.ctx, caller, { path, counts: true })).children.map((node) => [
        node.name,
        node.memoryCount,
      ]),
    );

  it('gives each folder its live memories at any depth, in folders the caller reads', async () => {
    // acme1 was forgotten above: clients holds 1 and clients/acme 1 for an editor.
    expect(await memoryCounts(fx.asA, '')).toMatchObject({ clients: 2, notes: 1 });
    expect(await memoryCounts(boss, '')).toMatchObject({ clients: 3, notes: 1 });
    expect(await memoryCounts(fx.asA, 'clients')).toEqual({ acme: 1 });
    expect(await memoryCounts(boss, 'clients')).toEqual({ acme: 1, secret: 1 });
  });

  it('answers null without counts, and for the node at the path', async () => {
    const plain = await listTree(fx.ctx, fx.asA, { path: 'clients' });
    expect(plain.node?.memoryCount).toBeNull();
    expect(plain.children.map((node) => node.memoryCount)).toEqual([null]);
    const counted = await listTree(fx.ctx, fx.asA, { path: 'clients', counts: true });
    expect(counted.node?.memoryCount).toBeNull();
  });
});

describe('agentsMayWiden', () => {
  it('is off until an admin turns it on, and every caller reads it', async () => {
    expect((await getWorkspace(fx.ctx, fx.asAgent)).agentsMayWiden).toBe(false);
    const updated = await updateWorkspace(fx.ctx, boss, { agentsMayWiden: true });
    expect(updated.agentsMayWiden).toBe(true);
    expect((await getWorkspace(fx.ctx, fx.asAgent)).agentsMayWiden).toBe(true);
    const [event] = await fx.admin.execute<{ action: string; detail: unknown }>(sql`
      select action, detail from audit_events
       where workspace_id = ${fx.kenso} and action = 'workspace.update' order by seq desc limit 1`);
    expect(event?.detail).toEqual({ agentsMayWiden: true });
    expect((await updateWorkspace(fx.ctx, boss, { agentsMayWiden: false })).agentsMayWiden).toBe(
      false,
    );
  });

  it('is not an editor’s or an agent’s to set', async () => {
    expect(await failure(updateWorkspace(fx.ctx, fx.asA, { agentsMayWiden: true }))).toMatchObject({
      code: 'forbidden',
    });
    expect(
      await failure(updateWorkspace(fx.ctx, fx.asAgent, { agentsMayWiden: true })),
    ).toMatchObject({ code: 'forbidden' });
    expect(await failure(updateWorkspace(fx.ctx, boss, {}))).toEqual({
      code: 'invalid_request',
      message:
        'Give captureFolder, name, globalPaths, transcriptRetentionDays, agentsMayWiden, agentMessages, captureSessions or captureQuietMinutes',
    });
  });
});

describe('while the first count of the memories a workspace held runs', () => {
  it('says so, in GET memories/counts and GET tree, until it is done', async () => {
    await fx.admin.execute(sql`
      insert into memory_count_fills (workspace_id) values (${fx.kenso})
      on conflict (workspace_id) do update set done_at = null, cursor_id = null`);
    expect((await count(fx.asA)).counting).toBe(true);
    expect((await count(fx.asA, { folder: 'clients' })).counting).toBe(true);
    expect((await listTree(fx.ctx, fx.asA, { path: '', counts: true })).countingMemories).toBe(
      true,
    );
    // Without counts the tree says nothing about memories.
    expect((await listTree(fx.ctx, fx.asA, { path: '' })).countingMemories).toBeUndefined();

    await fx.admin.execute(
      sql`update memory_count_fills set done_at = now() where workspace_id = ${fx.kenso}`,
    );
    expect((await count(fx.asA)).counting).toBe(false);
    expect((await listTree(fx.ctx, fx.asA, { path: '', counts: true })).countingMemories).toBe(
      false,
    );
    // Another workspace's fill is not this one's.
    await fx.admin.execute(sql`
      insert into memory_count_fills (workspace_id) values (${fx.other})
      on conflict (workspace_id) do update set done_at = null`);
    expect((await count(fx.asA)).counting).toBe(false);
    await fx.admin.execute(sql`delete from memory_count_fills where workspace_id = ${fx.other}`);
  });
});

describe('with access rules', () => {
  let rx: LoopFixture;
  let alice: Caller; // both rules admit Alice
  let bob: Caller; // the rule about pay admits Bob, through a group
  let carol: Caller; // no rule admits Carol
  let pay: string;
  let acme: string;
  const id: Record<string, string> = {};

  const save = async (name: string, text: string, folder = 'notes', by = alice) => {
    id[name] = (await remember(rx.ctx, by, { text, folder })).memory.id;
  };
  const decide = (name: string, ruleIds: string[], unsure = false) =>
    withLoop(rx.loop, rx.ws, async (tx) => {
      const memoryId = id[name] as string;
      const personId = await memoryPerson(tx, memoryId);
      const dedupeKey = `${name} ${ruleIds.join()} ${unsure}`;
      return decideMemoryAccess(tx, {
        memoryId,
        verdict: { ruleIds, unsure },
        personId,
        dedupeKey,
      });
    });
  const rule = (sentence: string, groupIds: string[]) =>
    addRule(
      { db: rx.database.connect('admin'), keys: rx.ctx.keys },
      { workspaceId: rx.ws, sentence, principalIds: [alice.principalId], groupIds },
    );
  /** GET tree's memoryCount of each folder in `path`, after checking it against the caller's list. */
  const tree = async (caller: Caller, path = '') => {
    const { children } = await listTree(rx.ctx, caller, { path, counts: true });
    const { data } = await listMemories(rx.ctx, caller, {});
    const folders = children.filter((node) => node.kind !== 'file');
    const under = (place: string) =>
      data.filter(({ folder }) => folder === place || folder?.startsWith(`${place}/`)).length;
    const memoryCounts = Object.fromEntries(folders.map((node) => [node.path, node.memoryCount]));
    expect(memoryCounts).toEqual(
      Object.fromEntries(folders.map((node) => [node.path, under(node.path)])),
    );
    return memoryCounts;
  };
  /** The count for each of the three, after checking it, folder by folder, against their list. */
  const counts = async (input: Input = {}) => {
    const totals: number[] = [];
    for (const caller of [alice, bob, carol]) {
      const counted = await countMemories(rx.ctx, caller, input);
      const { data, nextCursor } = await listMemories(rx.ctx, caller, input);
      expect(nextCursor).toBeNull();
      const places = new Map<string | null, number>();
      for (const { folder } of data) places.set(folder, (places.get(folder) ?? 0) + 1);
      expect(new Map(counted.places.map((place) => [place.folder, place.count]))).toEqual(places);
      expect(counted.total).toBe(data.length);
      totals.push(counted.total);
      await tree(caller);
    }
    return totals;
  };

  beforeAll(async () => {
    rx = await lifecycleFixture();
    [alice, bob, carol] = [rx.asA, rx.asB, rx.asC];
    await save('open', 'Standup moved to ten');
    await save('ruled', 'Bob is paid more than Carol');
    await save('overruled', 'The office is paid until May');
  }, 60_000);
  afterAll(() => rx?.close());

  it('says the same as the list while there is no rule', async () => {
    expect(await counts()).toEqual([3, 3, 3]);
  });

  it('counts a waiting, a ruled and an overruled memory for who can list it, once', async () => {
    const [group] = await rx.seed`
      insert into groups (workspace_id, name) values (${rx.ws}, 'pay') returning id`;
    await rx.seed`
      insert into group_members (workspace_id, group_id, principal_id)
      values (${rx.ws}, ${group?.id}, ${bob.principalId})`;
    pay = await rule('What people are paid', [group?.id]);
    acme = await rule('Anything about Acme', []);
    await save('pending', 'Acme wants a quote by Friday');
    await decide('ruled', [pay]);
    await decide('overruled', [pay]);
    // One is open, one waits for its check with Alice, and two are for Alice and Bob.
    expect(await counts()).toEqual([4, 3, 1]);

    // A person overrules it: open to all, and its memory_access row stays.
    await rx.seed`
      update memory_access set state = 'overruled', rule_ids = '{}',
             overruled_rules = array[${pay}]::uuid[] where memory_id = ${id.overruled as string}`;
    await rx.seed`update memories set access_keys = '{}' where id = ${id.overruled as string}`;
    expect(await counts()).toEqual([4, 3, 2]);
  });

  it('moves with each decision, in both ways', async () => {
    await decide('pending', [acme]); // Alice alone
    expect(await counts()).toEqual([4, 3, 2]);
    await decide('pending', []); // everybody
    expect(await counts()).toEqual([4, 4, 3]);
    await decide('pending', [], true); // whom it came from
    expect(await counts()).toEqual([4, 3, 2]);
    await decide('pending', [pay, acme]);
    expect(await counts()).toEqual([4, 3, 2]);
  });

  it('keeps to the folder, the status and the kind that were asked', async () => {
    expect(await counts({ folder: 'notes' })).toEqual([4, 3, 2]);
    expect(await counts({ folder: 'clients' })).toEqual([0, 0, 0]);
    expect(await counts({ kind: 'fact' })).toEqual([4, 3, 2]);
    expect(await counts({ kind: 'event' })).toEqual([0, 0, 0]);
    await rx.seed`update memories set kind = 'event' where id = ${id.ruled as string}`;
    expect(await counts({ kind: 'event' })).toEqual([1, 1, 0]);
    expect(await counts({ status: 'retired' })).toEqual([0, 0, 0]);
    await rx.seed`update memories set status = 'accepted' where id = ${id.ruled as string}`;
    expect(await counts({ status: 'accepted' })).toEqual([1, 1, 0]);
    const inClients = { ...alice, pathPrefix: 'clients' };
    expect((await countMemories(rx.ctx, inClients, {})).total).toBe(0);
  });

  it('follows a hidden memory to another folder, and into a private one', async () => {
    const ids = [id.ruled as string];
    await moveMemories(rx.ctx, alice, { ids, to: 'clients' });
    expect(await counts()).toEqual([4, 3, 2]);
    expect(await counts({ folder: 'clients' })).toEqual([1, 1, 0]);
    await withPrincipal(rx.ctx.db, alice, (tx) => ensureFolder(tx, alice, 'me/drafts'));
    await moveMemories(rx.ctx, alice, { ids: [id.pending as string], to: 'me/drafts' });
    expect(await counts()).toEqual([4, 3, 2]);
    expect(await counts({ folder: 'notes' })).toEqual([2, 2, 2]);
  });

  it('opens to everybody when its rule is removed, and a delete leaves the rest', async () => {
    await rx.seed`update access_rules set state = 'removed' where id = ${pay}`;
    expect(await counts()).toEqual([4, 3, 3]);
    await rx.seed`delete from memories where id = ${id.ruled as string}`;
    expect(await counts()).toEqual([3, 2, 2]);
  });

  it('gives each their own number in GET tree, and the others no sign of the rest', async () => {
    await withPrincipal(rx.ctx.db, alice, (tx) => ensureFolder(tx, alice, 'plans/spring'));
    await save('offsite', 'The offsite is in Lisbon', 'plans');
    await decide('offsite', []); // everybody
    const merger = await rule('Anything about the merger', []);
    const plans = async () => {
      const numbers: unknown[] = [];
      for (const caller of [alice, bob, carol]) {
        numbers.push([(await tree(caller)).plans, (await tree(caller, 'plans'))['plans/spring']]);
      }
      return numbers;
    };
    const seen = (caller: Caller) => listTree(rx.ctx, caller, { path: '', counts: true });
    const [toBob, toCarol] = [await seen(bob), await seen(carol)];
    const [one, two] = [
      [1, 0],
      [2, 1],
    ];
    expect(await plans()).toEqual([one, one, one]);

    await save('merger', 'The merger closes in June', 'plans/spring', bob);
    expect(await plans()).toEqual([one, two, one]); // it waits for its check with Bob
    expect(await seen(carol)).toEqual(toCarol);
    await decide('merger', [merger]);
    expect(await plans()).toEqual([two, one, one]);
    expect([await seen(bob), await seen(carol)]).toEqual([toBob, toCarol]);
    await rx.seed`update access_rules set state = 'removed' where id = ${merger}`;
    expect(await plans()).toEqual([two, two, two]);
  });
});
