// Web wiring, Stage 3, task 69a: getNodeMeta, updateNodeMeta and markReviewed, and the tags,
// sensitivity, review date and original every listed Node carries (node_facts_meta).
import { randomUUID } from 'node:crypto';
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { putFile } from '../src/files/put.ts';
import { createFolder, updateFolder } from '../src/tree/folders.ts';
import { listTree } from '../src/tree/list.ts';
import { getNodeMeta, markReviewed, updateNodeMeta } from '../src/tree/meta.ts';
import { moveNode } from '../src/tree/move.ts';
import { testCaller } from './helpers.ts';
import { type Fixture, setup, storeProposal } from './improvements/fixture.ts';

type Failure = { code: string; message: string };
const SECRET = 'Only for the board: the 2027 salary bands';

let fx: Fixture;
let boss: Caller; // a workspace admin, a person
let a: Caller; // an editor (fx.asA)
let b: Caller; // an editor with no grant on vault
let v: Caller; // a viewer
let bossAgent: Caller; // an agent acting for boss: manage everywhere, not a person

const failure = async (promise: Promise<unknown>): Promise<Failure> => {
  try {
    await promise;
  } catch (error) {
    return error as Failure;
  }
  throw new Error('Expected the call to fail');
};
/** The UTC date `offset` days from now, YYYY-MM-DD: the server's today plus offset. */
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const write = (caller: Caller, path: string, body = `# ${path}`, baseVersion = 0) =>
  putFile(fx.ctx, caller, { path, body, baseVersion });
const get = (caller: Caller, path: string) => getNodeMeta(fx.ctx, caller, { path });
const patch = (caller: Caller, input: Parameters<typeof updateNodeMeta>[2]) =>
  updateNodeMeta(fx.ctx, caller, input);
const reviewed = (caller: Caller, path: string) => markReviewed(fx.ctx, caller, { path });
const facts = (caller: Caller, fn: 'node_facts' | 'node_facts_meta', ids: string[]) =>
  withPrincipal(fx.ctx.db, caller, (tx) =>
    tx.execute<Record<string, unknown>>(
      sql`select * from ${sql.raw(fn)}(${`{${ids.join(',')}}`}::uuid[]) order by id`,
    ),
  );
const blob = (nodeId: string, version: number, sizeBytes: number) =>
  fx.admin.execute(sql`
    insert into file_blobs (id, workspace_id, node_id, version, media_type, size_bytes,
                            bytes_hash, store_key, created_by)
    values (gen_random_uuid(), ${fx.kenso}, ${nodeId}, ${version}, 'application/pdf', ${sizeBytes},
            'hash', ${`${fx.kenso}/${randomUUID()}`}, ${boss.principalId})`);
const lastEvent = async (action: string) => {
  const [row] = await fx.admin.execute<{ detail: unknown; resource_id: string }>(sql`
    select detail, resource_id from audit_events
     where workspace_id = ${fx.kenso} and action = ${action} order by seq desc limit 1`);
  return row;
};

beforeAll(async () => {
  fx = await setup();
  const person = async (email: string, role: string) => {
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      with p as (insert into principals (kind, display_name, email) values ('user', ${email}, ${email}) returning id)
      insert into workspace_members (workspace_id, principal_id, role)
      select ${fx.kenso}, p.id, ${role} from p returning principal_id as id`);
    return row?.id as string;
  };
  const base = { workspaceId: fx.kenso, workspaceSlug: 'kenso' };
  const bossId = await person('boss@test', 'admin');
  boss = testCaller({ ...base, principalId: bossId, displayName: 'boss@test', role: 'admin' });
  a = fx.asA;
  b = testCaller({ ...base, principalId: await person('b@test', 'editor'), role: 'editor' });
  v = testCaller({ ...base, principalId: await person('v@test', 'viewer'), role: 'viewer' });
  const [agent] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'boss-claude', ${fx.kenso}, 'user', ${bossId}) returning id`);
  bossAgent = testCaller({
    ...base,
    principalId: agent?.id as string,
    kind: 'agent',
    displayName: 'boss-claude',
    email: null,
    ownerPrincipalId: bossId,
    actsAs: bossId,
    role: 'admin',
  });
  for (const path of [
    'handbook/pto.md',
    'handbook/travel.md',
    'handbook/plan.md',
    'handbook/review.md',
    'handbook/team/onboarding.md',
    'archive/old.md',
  ]) {
    await write(boss, path);
  }
  await createFolder(fx.ctx, boss, { path: 'vault', access: 'restricted' });
  await write(boss, 'vault/secret.md');
  await write(a, 'me/notes.md');
  // An agent's write of a new file in a review folder: a node at version 0.
  await fx.setPolicy('handbook', 'review');
  await storeProposal(fx.ctx, fx.asAgent, {
    path: 'handbook/pending.md',
    body: 'draft',
    baseVersion: 0,
  });
});
afterAll(() => fx?.close());

describe('node_facts_meta and the Node of every listing', () => {
  it('answers for exactly the ids node_facts answers for, with its level and restricted, as each caller', async () => {
    const ids = (
      await fx.admin.execute<{ id: string }>(
        sql`select id from nodes where workspace_id = ${fx.kenso}`,
      )
    ).map((row) => row.id);
    ids.push(randomUUID());
    const pick = (rows: Record<string, unknown>[]) =>
      rows.map(({ id, level, restricted }) => ({ id, level, restricted }));
    for (const caller of [boss, a, b, v, bossAgent]) {
      const plain = pick(await facts(caller, 'node_facts', ids));
      expect(plain.length).toBeGreaterThan(0);
      expect(pick(await facts(caller, 'node_facts_meta', ids))).toEqual(plain);
    }
  });

  it('gives each listed Node the tags, sensitivity and review date of its node_meta row, and none without one', async () => {
    await fx.admin.execute(sql`
      insert into node_meta (node_id, workspace_id, tags, sensitivity, review_by, updated_by)
      values (${await fx.nodeId('handbook/travel.md')}, ${fx.kenso}, '{hr,policy}', 'internal',
              '2027-01-15', ${boss.principalId})`);
    const reply = await listTree(fx.ctx, b, { path: 'handbook' });
    expect(reply.children.find((node) => node.path === 'handbook/travel.md')).toMatchObject({
      tags: ['hr', 'policy'],
      sensitivity: 'internal',
      reviewBy: '2027-01-15',
      original: null,
    });
    expect(reply.node).toMatchObject({
      tags: [],
      sensitivity: null,
      reviewBy: null,
      original: null,
    });
  });

  it('gives a file the original of its current version: the newest one at or below it', async () => {
    const id = await fx.nodeId('handbook/plan.md');
    const original = async () =>
      (await listTree(fx.ctx, boss, { path: 'handbook/plan.md' })).node?.original;
    expect(await original()).toBeNull();
    await blob(id, 1, 100);
    expect(await original()).toEqual({ version: 1, mediaType: 'application/pdf', sizeBytes: 100 });
    await write(boss, 'handbook/plan.md', 'Text only, no new original', 1); // version 2
    await blob(id, 3, 300); // the original of a version that does not exist yet
    expect(await original()).toEqual({ version: 1, mediaType: 'application/pdf', sizeBytes: 100 });
    await write(boss, 'handbook/plan.md', 'Version three', 2);
    expect(await original()).toEqual({ version: 3, mediaType: 'application/pdf', sizeBytes: 300 });
    expect((await listTree(fx.ctx, boss, { path: 'handbook' })).node?.original).toBeNull();
  });

  it('carries the metadata on the Node a folder change and a move return', async () => {
    await fx.admin.execute(sql`
      insert into node_meta (node_id, workspace_id, tags, sensitivity, review_by, updated_by)
      values (${await fx.nodeId('archive')}, ${fx.kenso}, '{old}', 'public', '2027-03-01',
              ${boss.principalId}),
             (${await fx.nodeId('archive/old.md')}, ${fx.kenso}, '{stale}', null, null,
              ${boss.principalId})`);
    const changed = await updateFolder(fx.ctx, boss, { path: 'archive', writePolicy: 'direct' });
    expect(changed).toMatchObject({ tags: ['old'], sensitivity: 'public', reviewBy: '2027-03-01' });
    const moved = await moveNode(fx.ctx, boss, { path: 'archive/old.md', to: 'archive/older.md' });
    expect(moved.node).toMatchObject({ path: 'archive/older.md', tags: ['stale'] });
  });

  it('is a definer function with a fixed search_path, executable by the app role only', async () => {
    const [fn] = await fx.admin.execute<Record<string, unknown>>(sql`
      select prosecdef as definer, proconfig as config, provolatile as volatility
        from pg_proc where oid = 'node_facts_meta(uuid[])'::regprocedure`);
    expect(fn).toEqual({ definer: true, config: ['search_path=public, pg_temp'], volatility: 's' });
    const [grants] = await fx.admin.execute<Record<string, unknown>>(sql`
      select has_function_privilege('public', 'node_facts_meta(uuid[])', 'execute') as everyone,
             has_function_privilege('onebrain_app', 'node_facts_meta(uuid[])', 'execute') as app,
             has_function_privilege('onebrain_worker', 'node_facts_meta(uuid[])', 'execute') as worker,
             has_function_privilege('onebrain_loop', 'node_facts_meta(uuid[])', 'execute') as loop`);
    expect(grants).toEqual({ everyone: false, app: true, worker: false, loop: false });
  });
});

describe('getNodeMeta', () => {
  it('reads a node with no metadata as empty, with what the caller may change', async () => {
    expect(await get(b, 'handbook/pto.md')).toEqual({
      path: 'handbook/pto.md',
      tags: [],
      sensitivity: null,
      description: null,
      reviewBy: null,
      reviewEveryDays: null,
      reviewEvery: null,
      reviewedAt: null,
      reviewedBy: null,
      can: { edit: true, manage: false },
    });
    expect((await get(v, 'handbook/pto.md')).can).toEqual({ edit: false, manage: false });
    expect((await get(boss, 'handbook/pto.md')).can).toEqual({ edit: true, manage: true });
    expect((await get(bossAgent, 'handbook/pto.md')).can).toEqual({ edit: true, manage: false });
    expect((await get(a, 'me/notes.md')).can).toEqual({ edit: true, manage: true });
    expect(await lastEvent('node.meta.read')).toMatchObject({ detail: {} });
  });

  it('answers a hidden node, a missing one and a file at version 0 alike: 404', async () => {
    const hidden = await failure(get(b, 'vault/secret.md'));
    const missing = await failure(get(b, 'vault/none.md'));
    expect(hidden.code).toBe('not_found');
    expect(hidden.message).toBe(missing.message);
    expect((await failure(get(boss, 'handbook/pending.md'))).code).toBe('not_found');
    expect((await failure(get(boss, 'me/notes.md'))).code).toBe('not_found'); // a's private file
  });

  it('refuses the workspace root', async () => {
    expect((await failure(get(boss, '/'))).code).toBe('invalid_request');
  });
});

describe('updateNodeMeta', () => {
  it('lets an editor set tags and a description, stores the description encrypted, and keeps it out of logs, audit and listings', async () => {
    const lines: string[] = [];
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error')].map((spy) =>
      spy.mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      }),
    );
    try {
      const detail = await patch(b, {
        path: 'handbook/pto.md',
        tags: ['policy', 'hr', 'policy'],
        description: `  ${SECRET}  `,
      });
      expect(detail).toMatchObject({ tags: ['hr', 'policy'], description: SECRET });
      expect((await get(v, 'handbook/pto.md')).description).toBe(SECRET);
      const listed = await listTree(fx.ctx, b, { path: 'handbook', recursive: true });
      expect(JSON.stringify(listed)).not.toContain(SECRET);
      expect(listed.children.find((node) => node.path === 'handbook/pto.md')?.tags).toEqual([
        'hr',
        'policy',
      ]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(lines.join('\n')).not.toContain(SECRET);
    const [row] = await fx.admin.execute<{ enc: Uint8Array; updated_by: string }>(sql`
      select description_enc as enc, updated_by from node_meta
       where node_id = ${await fx.nodeId('handbook/pto.md')}`);
    expect(Buffer.from(row?.enc as Uint8Array).toString('utf8')).not.toContain(SECRET);
    expect(row?.updated_by).toBe(b.principalId);
    expect(await lastEvent('node.meta.update')).toMatchObject({
      detail: { fields: ['tags', 'description'] },
    });
    const events = await fx.admin.execute(
      sql`select detail from audit_events where workspace_id = ${fx.kenso}`,
    );
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it('refuses an editor sensitivity and review dates with 403, and writes nothing of that request', async () => {
    for (const field of [
      { sensitivity: 'confidential' as const },
      { reviewBy: day(30) },
      { reviewEveryDays: 90 },
    ]) {
      const refused = await failure(
        patch(b, { path: 'handbook/pto.md', tags: ['other'], ...field }),
      );
      expect(refused.code).toBe('forbidden');
    }
    expect((await get(b, 'handbook/pto.md')).tags).toEqual(['hr', 'policy']);
  });

  it('refuses a viewer every field with 403, and an agent sensitivity whatever its level', async () => {
    for (const field of [
      { tags: ['x'] },
      { description: 'x' },
      { sensitivity: 'public' as const },
    ]) {
      expect((await failure(patch(v, { path: 'handbook/pto.md', ...field }))).code).toBe(
        'forbidden',
      );
    }
    expect(
      (await failure(patch(bossAgent, { path: 'handbook/pto.md', sensitivity: 'public' }))).code,
    ).toBe('forbidden');
    const tagged = await patch(bossAgent, { path: 'handbook/travel.md', tags: ['travel'] });
    expect(tagged.tags).toEqual(['travel']);
  });

  it('lets a manager set and clear sensitivity, review date and cadence; null clears each field', async () => {
    const set = await patch(boss, {
      path: 'handbook/pto.md',
      sensitivity: 'confidential',
      reviewBy: day(-1),
      reviewEveryDays: 30,
    });
    expect(set).toMatchObject({
      sensitivity: 'confidential',
      reviewBy: day(-1),
      reviewEveryDays: 30,
      reviewEvery: { days: 30, from: 'handbook/pto.md' },
      tags: ['hr', 'policy'],
      description: SECRET,
    });
    expect(await lastEvent('node.meta.update')).toMatchObject({
      detail: { fields: ['sensitivity', 'reviewBy', 'reviewEveryDays'] },
    });
    const cleared = await patch(boss, {
      path: 'handbook/pto.md',
      sensitivity: null,
      reviewBy: null,
      reviewEveryDays: null,
      tags: null,
      description: '   ',
    });
    expect(cleared).toMatchObject({
      sensitivity: null,
      reviewBy: null,
      reviewEveryDays: null,
      reviewEvery: null,
      tags: [],
      description: null,
    });
  });

  it('answers a hidden node as a missing one, and refuses bad values before anything else', async () => {
    const hidden = await failure(patch(b, { path: 'vault/secret.md', tags: ['x'] }));
    const missing = await failure(patch(b, { path: 'vault/none.md', tags: ['x'] }));
    expect([hidden.code, hidden.message]).toEqual([missing.code, missing.message]);
    expect(hidden.code).toBe('not_found');
    const bad = [
      { tags: ['Policy'] },
      { tags: ['-policy'] },
      { tags: ['a'.repeat(33)] },
      { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) },
      { description: 'x'.repeat(2001) },
      { sensitivity: 'restricted' as never },
      { reviewBy: '2026-02-30' },
      { reviewBy: '18 Nov 2026' },
      { reviewEveryDays: 0 },
      { reviewEveryDays: 731 },
      { reviewEveryDays: 1.5 },
      {},
    ];
    for (const fields of bad) {
      const refused = await failure(patch(boss, { path: 'handbook/pto.md', ...fields }));
      expect([JSON.stringify(fields), refused.code]).toEqual([
        JSON.stringify(fields),
        'invalid_request',
      ]);
    }
    // Twenty distinct tags, sent with a repeat, are taken.
    const twenty = Array.from({ length: 20 }, (_, i) => `t${String(i).padStart(2, '0')}`);
    const taken = await patch(boss, { path: 'handbook/pto.md', tags: [...twenty, 't00'] });
    expect(taken.tags).toEqual(twenty);
  });

  it('answers a key that may write and not read what it sent and nothing stored (DEV-38181)', async () => {
    const path = 'archive/board.md';
    await write(boss, path);
    await patch(boss, {
      path,
      tags: ['kept'],
      description: SECRET,
      sensitivity: 'confidential',
      reviewBy: day(30),
      reviewEveryDays: 90,
    });
    await reviewed(boss, path);
    const writeOnly: Caller = { ...bossAgent, scopes: ['write'] };
    expect(await failure(get(writeOnly, path))).toMatchObject({ code: 'insufficient_scope' });
    const nothingStored = {
      path,
      sensitivity: null,
      reviewBy: null,
      reviewEveryDays: null,
      reviewEvery: null,
      reviewedAt: null,
      reviewedBy: null,
      can: { edit: true, manage: false },
    };

    const tagged = await patch(writeOnly, { path, tags: ['new'] });

    expect(tagged).toEqual({ ...nothingStored, tags: ['new'], description: null });
    const stored = await get(boss, path);
    expect(stored).toMatchObject({
      tags: ['new'],
      description: SECRET,
      sensitivity: 'confidential',
      reviewEveryDays: 90,
      reviewedBy: { id: boss.principalId },
    });
    const described = await patch(writeOnly, { path, description: 'The board wrote this' });
    expect(described).toEqual({ ...nothingStored, tags: [], description: 'The board wrote this' });
    expect((await get(boss, path)).tags).toEqual(['new']);
    // A key that may read too gets the stored fields, as before.
    const read = await patch(bossAgent, { path, tags: ['again'] });
    expect(read).toEqual(await get(bossAgent, path));
    expect(read).toMatchObject({
      description: 'The board wrote this',
      sensitivity: 'confidential',
    });
  });
});

describe('markReviewed', () => {
  it("moves reviewBy by the nearest folder's cadence, and by the node's own when it has one", async () => {
    await patch(boss, { path: 'handbook', reviewEveryDays: 90 });
    const marked = await reviewed(b, 'handbook/review.md');
    expect(marked).toMatchObject({
      reviewBy: day(90),
      reviewEveryDays: null,
      reviewEvery: { days: 90, from: 'handbook' },
      reviewedBy: { id: b.principalId },
    });
    expect(Date.now() - new Date(marked.reviewedAt as string).getTime()).toBeLessThan(60_000);
    const deeper = await reviewed(b, 'handbook/team/onboarding.md');
    expect(deeper.reviewEvery).toEqual({ days: 90, from: 'handbook' });
    await patch(boss, { path: 'handbook/review.md', reviewEveryDays: 7 });
    expect((await reviewed(b, 'handbook/review.md')).reviewBy).toBe(day(7));
    expect(await lastEvent('node.reviewed')).toMatchObject({ detail: {} });
  });

  it('clears reviewBy when no cadence applies', async () => {
    await patch(boss, { path: 'vault/secret.md', reviewBy: day(-5) });
    expect((await reviewed(boss, 'vault/secret.md')).reviewBy).toBeNull();
  });

  it('refuses a viewer and an agent with 403, and a caller without access with 404', async () => {
    expect((await failure(reviewed(v, 'handbook/review.md'))).code).toBe('forbidden');
    expect((await failure(reviewed(bossAgent, 'handbook/review.md'))).code).toBe('forbidden');
    const hidden = await failure(reviewed(b, 'vault/secret.md'));
    const missing = await failure(reviewed(b, 'vault/none.md'));
    expect([hidden.code, hidden.message]).toEqual(['not_found', missing.message]);
  });

  it('moves reviewBy by the cadence of a restricted folder the editor cannot see, when they edit one file in it', async () => {
    await createFolder(fx.ctx, boss, { path: 'board', access: 'restricted' });
    await write(boss, 'board/minutes.md');
    await patch(boss, { path: 'board', reviewEveryDays: 90 });
    await patch(boss, { path: 'board/minutes.md', reviewBy: day(-5) });
    await fx.admin.execute(sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${fx.kenso}, ${await fx.nodeId('board/minutes.md')}, 'principal', ${b.principalId}, 'edit')`);
    expect((await failure(get(b, 'board'))).code).toBe('not_found');
    expect((await reviewed(b, 'board/minutes.md')).reviewBy).toBe(day(90));
  });

  it('answers reviewEvery null when a folder the caller cannot see sets the cadence, also under a visible folder with its own', async () => {
    await write(boss, 'ops/readme.md');
    await patch(boss, { path: 'ops', reviewEveryDays: 30 });
    await createFolder(fx.ctx, boss, { path: 'ops/vault', access: 'restricted' });
    await write(boss, 'ops/vault/x.md');
    await patch(boss, { path: 'ops/vault', reviewEveryDays: 90 });
    await fx.admin.execute(sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${fx.kenso}, ${await fx.nodeId('ops/vault/x.md')}, 'principal', ${b.principalId}, 'edit')`);

    expect((await get(boss, 'ops/vault/x.md')).reviewEvery).toEqual({
      days: 90,
      from: 'ops/vault',
    });
    expect((await get(b, 'ops/vault/x.md')).reviewEvery).toBeNull();
    expect((await patch(b, { path: 'ops/vault/x.md', tags: ['q3'] })).reviewEvery).toBeNull();
    expect(await reviewed(b, 'ops/vault/x.md')).toMatchObject({
      reviewBy: day(90),
      reviewEvery: null,
    });
    expect((await get(b, 'ops/readme.md')).reviewEvery).toEqual({ days: 30, from: 'ops' });
  });
});

describe('review_cadence', () => {
  const cadence = async (caller: Caller, path: string) => {
    const id = await fx.nodeId(path);
    const [row] = await withPrincipal(fx.ctx.db, caller, (tx) =>
      tx.execute<{ days: number | null }>(sql`select review_cadence(${id}::uuid) as days`),
    );
    return row?.days;
  };

  it('answers the nearest cadence at or above a node, only for a node the caller can read', async () => {
    await write(boss, 'reports/q1/summary.md');
    expect(await cadence(b, 'reports/q1/summary.md')).toBeNull();
    await patch(boss, { path: 'reports', reviewEveryDays: 30 });
    expect(await cadence(b, 'reports/q1/summary.md')).toBe(30);
    await patch(boss, { path: 'reports/q1/summary.md', reviewEveryDays: 5 });
    expect(await cadence(b, 'reports/q1/summary.md')).toBe(5);
    expect(await cadence(b, 'reports/q1')).toBe(30);
    await patch(boss, { path: 'vault', reviewEveryDays: 60 });
    expect(await cadence(boss, 'vault/secret.md')).toBe(60);
    expect(await cadence(b, 'vault/secret.md')).toBeNull();
  });

  it('is a definer function with a fixed search_path, executable by the app role only', async () => {
    const [fn] = await fx.admin.execute<Record<string, unknown>>(sql`
      select prosecdef as definer, proconfig as config, provolatile as volatility,
             has_function_privilege('public', oid, 'execute') as everyone,
             has_function_privilege('onebrain_app', oid, 'execute') as app,
             has_function_privilege('onebrain_worker', oid, 'execute') as worker,
             has_function_privilege('onebrain_loop', oid, 'execute') as loop
        from pg_proc where oid = 'review_cadence(uuid)'::regprocedure`);
    expect({ ...fn }).toEqual({
      definer: true,
      config: ['search_path=public, pg_temp'],
      volatility: 's',
      everyone: false,
      app: true,
      worker: false,
      loop: false,
    });
  });
});
