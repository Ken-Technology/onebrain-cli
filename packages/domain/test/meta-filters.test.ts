// Web wiring, Stage 3, task 69b: GET tree filtered by tag, sensitivity and review date, and GET
// tags, each listing and counting only what the caller may read.
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getReviewStats } from '../src/analytics/review.ts';
import { putFile } from '../src/files/put.ts';
import { createFolder } from '../src/tree/folders.ts';
import { listTree } from '../src/tree/list.ts';
import { listTags } from '../src/tree/tags.ts';
import { testCaller } from './helpers.ts';
import { type Fixture, setup } from './improvements/fixture.ts';

type Failure = { code: string; message: string };
type Input = Parameters<typeof listTree>[2];

let fx: Fixture;
let boss: Caller; // a workspace admin
let a: Caller; // an editor (fx.asA), owner of me/notes.md
let b: Caller; // an editor with no grant on vault

/** The UTC date `offset` days from now, YYYY-MM-DD: the server's today plus offset. */
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const failure = async (promise: Promise<unknown>): Promise<Failure> => {
  try {
    await promise;
  } catch (error) {
    return error as Failure;
  }
  throw new Error('Expected the call to fail');
};
const paths = async (caller: Caller, input: Input) =>
  (await listTree(fx.ctx, caller, input)).children.map((node) => node.path);
/** Every readable file in the workspace that passes the filters, by path. */
const files = (caller: Caller, query: Omit<Input, 'path'>) =>
  paths(caller, { path: '', recursive: true, kind: 'file', ...query });
/** One node_meta row, written as the database holds it. */
const meta = (path: string, tags: string[], sensitivity: string | null, reviewBy: string | null) =>
  fx.admin.execute(sql`
    insert into node_meta (node_id, workspace_id, tags, sensitivity, review_by, updated_by)
    select id, workspace_id, ${`{${tags.join(',')}}`}::text[], ${sensitivity}, ${reviewBy}::date,
           owner_principal_id
      from nodes where workspace_id = ${fx.kenso} and path = ${path} and deleted_at is null`);
const tags = async (caller: Caller) => (await listTags(fx.ctx, caller)).data;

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
  boss = testCaller({ ...base, principalId: await person('boss@test', 'admin'), role: 'admin' });
  a = fx.asA;
  b = testCaller({ ...base, principalId: await person('b@test', 'editor'), role: 'editor' });
  for (const path of [
    'handbook/pto.md',
    'handbook/travel.md',
    'handbook/old.md',
    'handbook/today.md',
    'handbook/fortnight.md',
    'ops/plan.md',
  ]) {
    await putFile(fx.ctx, boss, { path, body: `# ${path}`, baseVersion: 0 });
  }
  await createFolder(fx.ctx, boss, { path: 'vault', access: 'restricted' });
  await putFile(fx.ctx, boss, { path: 'vault/secret.md', body: 'Secret', baseVersion: 0 });
  await putFile(fx.ctx, a, { path: 'me/notes.md', body: 'Mine', baseVersion: 0 });
  await meta('handbook', ['policy'], null, null);
  await meta('handbook/pto.md', ['hr', 'policy'], 'confidential', day(-1));
  await meta('handbook/travel.md', ['policy'], 'internal', day(7));
  await meta('handbook/today.md', [], null, day(0));
  await meta('handbook/fortnight.md', [], null, day(14));
  await meta('ops/plan.md', ['ops'], 'public', day(30));
  await meta('vault/secret.md', ['hr', 'policy'], 'confidential', day(-3));
  await meta('me/notes.md', ['hr', 'policy'], null, day(-2));
});
afterAll(() => fx?.close());

describe('GET tree with tag, sensitivity and review', () => {
  it('tag=a,b lists the nodes that carry both, and only those the caller may read', async () => {
    expect(await files(b, { tag: 'policy,hr' })).toEqual(['handbook/pto.md']);
    expect(await files(boss, { tag: 'policy,hr' })).toEqual(['handbook/pto.md', 'vault/secret.md']);
    expect(await files(a, { tag: ' hr , policy ,' })).toEqual(['handbook/pto.md', 'me/notes.md']);
    expect(await paths(b, { path: '', recursive: true, tag: 'policy' })).toEqual([
      'handbook',
      'handbook/pto.md',
      'handbook/travel.md',
    ]);
    expect(await paths(b, { path: 'handbook', tag: 'policy' })).toEqual([
      'handbook/pto.md',
      'handbook/travel.md',
    ]);
  });

  it('sensitivity matches any of a comma list', async () => {
    expect(await files(b, { sensitivity: 'confidential,internal' })).toEqual([
      'handbook/pto.md',
      'handbook/travel.md',
    ]);
    expect(await files(b, { sensitivity: 'public' })).toEqual(['ops/plan.md']);
    expect(await files(boss, { sensitivity: 'confidential' })).toEqual([
      'handbook/pto.md',
      'vault/secret.md',
    ]);
  });

  it('review=due lists only readable files past their date; soon is today to 14 days; none has no date', async () => {
    expect(await files(b, { review: 'due' })).toEqual(['handbook/pto.md']);
    expect(await files(boss, { review: 'due' })).toEqual(['handbook/pto.md', 'vault/secret.md']);
    expect(await files(a, { review: 'due' })).toEqual(['handbook/pto.md', 'me/notes.md']);
    expect(await files(b, { review: 'soon' })).toEqual([
      'handbook/fortnight.md',
      'handbook/today.md',
      'handbook/travel.md',
    ]);
    expect(await files(b, { review: 'none' })).toEqual(['handbook/old.md']);
    expect(await files(a, { review: 'none' })).toEqual(['handbook/old.md']);
  });

  it('review= lists files only, as GET analytics/review counts them: a folder with a review date or none is not in it', async () => {
    const all = { path: '', recursive: true } as const;
    const ops = await fx.nodeId('ops');
    await meta('ops', [], null, day(-4));
    try {
      expect(await paths(b, { ...all, review: 'due' })).toEqual(['handbook/pto.md']);
      expect((await getReviewStats(fx.ctx, b, {})).pastDue).toBe(1);
      await fx.admin.execute(
        sql`update node_meta set review_by = ${day(3)}::date where node_id = ${ops}`,
      );
      expect(await paths(b, { ...all, review: 'soon' })).toEqual(
        await files(b, { review: 'soon' }),
      );
      expect(await paths(b, { ...all, review: 'none' })).toEqual(['handbook/old.md']);
    } finally {
      await fx.admin.execute(sql`delete from node_meta where node_id = ${ops}`);
    }
  });

  it('combines filters with each other, with kind, sort and paging, and keeps the listed folder', async () => {
    expect(await files(b, { tag: 'policy', review: 'due' })).toEqual(['handbook/pto.md']);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const reply = await listTree(fx.ctx, b, {
        path: '',
        recursive: true,
        tag: 'policy',
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      expect(reply.children.length).toBeLessThanOrEqual(1);
      seen.push(...reply.children.map((node) => node.path));
      if (!reply.nextCursor) break;
      cursor = reply.nextCursor;
    }
    expect(seen).toEqual(['handbook', 'handbook/pto.md', 'handbook/travel.md']);
    expect((await files(b, { tag: 'policy', sort: 'updated' })).sort()).toEqual([
      'handbook/pto.md',
      'handbook/travel.md',
    ]);
    const level = await listTree(fx.ctx, b, { path: 'handbook', tag: 'nothing-has-this' });
    expect([level.node?.path, level.children]).toEqual(['handbook', []]);
    // counts still counts every readable file under a listed folder, not only the filtered ones.
    const counted = await listTree(fx.ctx, b, { path: '', tag: 'policy', counts: true });
    expect(counted.children.map((node) => [node.path, node.fileCount])).toEqual([['handbook', 5]]);
  });

  it('takes an empty list as no filter', async () => {
    const all = await files(b, {});
    expect(await files(b, { tag: '' })).toEqual(all);
    expect(await files(b, { tag: ' , ', sensitivity: '' })).toEqual(all);
  });

  it('matches a tag spelled null as the word, not as a missing value', async () => {
    const id = await fx.nodeId('handbook/old.md');
    await fx.admin.execute(sql`
      insert into node_meta (node_id, workspace_id, tags, updated_by)
      values (${id}, ${fx.kenso}, '{"null",ops}', ${fx.a})`);
    try {
      expect(await files(b, { tag: 'null' })).toEqual(['handbook/old.md']);
      expect(await files(b, { tag: 'null,ops' })).toEqual(['handbook/old.md']);
    } finally {
      await fx.admin.execute(sql`delete from node_meta where node_id = ${id}`);
    }
  });

  it('answers a filtered listing of a hidden folder as a missing one', async () => {
    const hidden = await failure(
      listTree(fx.ctx, b, { path: 'vault', recursive: true, tag: 'hr' }),
    );
    const missing = await failure(
      listTree(fx.ctx, b, { path: 'nope', recursive: true, tag: 'hr' }),
    );
    expect([hidden.code, hidden.message]).toEqual(['not_found', missing.message]);
  });

  it('refuses a bad tag, more than 10 tags, an unknown sensitivity and an unknown review', async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => `t${i}`).join(',');
    for (const input of [
      { tag: 'Policy' },
      { tag: 'po licy' },
      { tag: eleven },
      { sensitivity: 'secret' },
      { review: 'late' as never },
    ]) {
      const refused = await failure(files(b, input));
      expect([JSON.stringify(input), refused.code]).toEqual([
        JSON.stringify(input),
        'invalid_request',
      ]);
    }
  });
});

describe('GET tags', () => {
  it('counts each tag over the nodes the caller may read, most used first, then by name', async () => {
    expect(await tags(b)).toEqual([
      { tag: 'policy', count: 3 },
      { tag: 'hr', count: 1 },
      { tag: 'ops', count: 1 },
    ]);
    expect(await tags(boss)).toEqual([
      { tag: 'policy', count: 4 },
      { tag: 'hr', count: 2 },
      { tag: 'ops', count: 1 },
    ]);
    expect(await tags(a)).toEqual([
      { tag: 'policy', count: 4 },
      { tag: 'hr', count: 2 },
      { tag: 'ops', count: 1 },
    ]);
    const [event] = await fx.admin.execute<{ detail: unknown; resource_kind: string }>(sql`
      select detail, resource_kind from audit_events
       where workspace_id = ${fx.kenso} and action = 'tag.list'
       order by seq desc limit 1`);
    expect([event?.resource_kind, event?.detail]).toEqual(['tag', { count: 3 }]);
  });

  it('counts only at or under the path prefix of a key that has one', async () => {
    expect(await tags({ ...b, pathPrefix: 'handbook' })).toEqual([
      { tag: 'policy', count: 3 },
      { tag: 'hr', count: 1 },
    ]);
  });

  it('leaves out a deleted node', async () => {
    await fx.admin.execute(
      sql`update nodes set deleted_at = now() where path = 'handbook/travel.md'`,
    );
    try {
      expect((await tags(b))[0]).toEqual({ tag: 'policy', count: 2 });
    } finally {
      await fx.admin.execute(
        sql`update nodes set deleted_at = null where path = 'handbook/travel.md'`,
      );
    }
  });

  it('answers at most 500 tags', async () => {
    const id = await fx.nodeId('ops/plan.md');
    await fx.admin.execute(sql`
      update node_meta set tags = array(select 'tag-' || g from generate_series(1, 501) g) where node_id = ${id}`);
    try {
      const listed = await tags(b);
      expect(listed).toHaveLength(500);
      expect(listed[0]).toEqual({ tag: 'policy', count: 3 });
    } finally {
      await fx.admin.execute(sql`update node_meta set tags = '{ops}' where node_id = ${id}`);
    }
  });
});
