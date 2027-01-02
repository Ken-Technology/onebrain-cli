// Web wiring, task 06: GET tree lists recursively, by kind, sorted by change, a page at a time,
// and with the number of readable files under each folder of a level.
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putFile } from '../src/files/put.ts';
import { createFolder } from '../src/tree/folders.ts';
import { listTree } from '../src/tree/list.ts';
import { testCaller } from './helpers.ts';
import { type Fixture, setup, storeProposal } from './improvements/fixture.ts';

type Failure = { code: string; message: string; extra: Record<string, unknown> };
type Input = Parameters<typeof listTree>[2];

let fx: Fixture;
let boss: Caller; // an admin person
let b: Caller; // an editor with no grant on vault

const list = (caller: Caller, input: Input) => listTree(fx.ctx, caller, input);
const paths = async (caller: Caller, input: Input) =>
  (await list(caller, input)).children.map((node) => node.path);
const failure = async (promise: Promise<unknown>): Promise<Failure> => {
  try {
    await promise;
  } catch (error) {
    return error as Failure;
  }
  throw new Error('Expected the call to fail');
};
/** Follows nextCursor from the first page to the last; every page holds at most `limit`. */
const allPages = async (caller: Caller, input: Input & { limit: number }) => {
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const reply = await list(caller, { ...input, ...(cursor ? { cursor } : {}) });
    expect(reply.children.length).toBeLessThanOrEqual(input.limit);
    seen.push(...reply.children.map((node) => node.path));
    if (reply.nextCursor === null) return seen;
    cursor = reply.nextCursor;
  }
  throw new Error('More than 50 pages');
};
const write = (caller: Caller, path: string, body = `# ${path}`) =>
  putFile(fx.ctx, caller, { path, body, baseVersion: 0 });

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
  b = testCaller({ ...base, principalId: await person('b@test', 'editor'), role: 'editor' });

  for (const path of ['docs/a.md', 'docs/b.md', 'docs/guides/c.md', 'docs/guides/deep/d.md']) {
    await write(boss, path);
  }
  await createFolder(fx.ctx, boss, { path: 'vault', access: 'restricted' });
  await write(boss, 'vault/secret.md');
  await write(fx.asA, 'me/notes.md');
  // An agent's write of a new file in a review folder: a node at version 0.
  await fx.setPolicy('docs', 'review');
  await storeProposal(fx.ctx, fx.asAgent, {
    path: 'docs/pending.md',
    body: 'draft',
    baseVersion: 0,
  });
  // 501 folders under big, by SQL: more than one page.
  await createFolder(fx.ctx, boss, { path: 'big' });
  await fx.admin.execute(sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                       visibility, access, write_policy)
    select p.workspace_id, p.id, 'folder', 'f' || lpad(g::text, 3, '0'),
           'big/f' || lpad(g::text, 3, '0'), array[p.id], p.owner_principal_id, 'workspace',
           'open', 'inherit'
      from nodes p, generate_series(1, 501) as g
     where p.workspace_id = ${fx.kenso} and p.path = 'big' and p.deleted_at is null`);
});
afterAll(() => fx?.close());

describe('one level, as before', () => {
  it('lists the children, folders first, then files by name, with no cursor and no counts', async () => {
    const reply = await list(boss, { path: 'docs' });
    expect(reply.node?.path).toBe('docs');
    expect(reply.node?.fileCount).toBeNull();
    expect(reply.children.map((node) => node.name)).toEqual(['guides', 'a.md', 'b.md']);
    expect(reply.children.map((node) => node.fileCount)).toEqual([null, null, null]);
    expect(reply.nextCursor).toBeNull();
  });

  it('answers a whole level of 501 when no paging parameter is given', async () => {
    const reply = await list(boss, { path: 'big' });
    expect(reply.children).toHaveLength(501);
    expect(reply.nextCursor).toBeNull();
  });

  it('pages a level when a limit is given, and never more than 500 a page', async () => {
    const first = await list(boss, { path: 'big', limit: 500 });
    expect(first.children).toHaveLength(500);
    expect(first.children.at(-1)?.name).toBe('f500');
    expect(first.nextCursor).not.toBeNull();
    const second = await list(boss, { path: 'big', limit: 500, cursor: first.nextCursor ?? '' });
    expect(second.children.map((node) => node.name)).toEqual(['f501']);
    expect(second.nextCursor).toBeNull();
    const capped = await list(boss, { path: 'big', recursive: true, limit: 900 });
    expect(capped.children).toHaveLength(500);
  });

  it('filters a level by kind', async () => {
    expect(await paths(boss, { path: 'docs', kind: 'folder' })).toEqual(['docs/guides']);
    expect(await paths(boss, { path: 'docs', kind: 'file' })).toEqual(['docs/a.md', 'docs/b.md']);
  });
});

describe('recursive', () => {
  it('lists everything under a folder by path, and leaves out a file at version 0', async () => {
    expect(await paths(boss, { path: 'docs', recursive: true })).toEqual([
      'docs/a.md',
      'docs/b.md',
      'docs/guides',
      'docs/guides/c.md',
      'docs/guides/deep',
      'docs/guides/deep/d.md',
    ]);
    expect(await paths(boss, { path: 'docs', recursive: true, kind: 'file' })).toEqual([
      'docs/a.md',
      'docs/b.md',
      'docs/guides/c.md',
      'docs/guides/deep/d.md',
    ]);
    expect(await paths(boss, { path: 'docs', recursive: true, kind: 'folder' })).toEqual([
      'docs/guides',
      'docs/guides/deep',
    ]);
  });

  it('lists from the root only what each caller may read', async () => {
    const asB = await allPages(b, { path: '', recursive: true, limit: 500 });
    expect(asB).toContain('docs/guides/deep/d.md');
    expect(asB.filter((path) => path.startsWith('vault') || path.startsWith('me'))).toEqual([]);
    const asA = await allPages(fx.asA, { path: '', recursive: true, limit: 500 });
    expect(asA).toEqual(expect.arrayContaining(['me', 'me/notes.md']));
    expect(asA.filter((path) => path.startsWith('vault'))).toEqual([]);
    const asBoss = await allPages(boss, { path: '', recursive: true, limit: 500 });
    expect(asBoss).toEqual(expect.arrayContaining(['vault', 'vault/secret.md']));
    expect(asBoss.filter((path) => path.startsWith('me'))).toEqual([]);
  });

  it('pages without skipping or repeating a node', async () => {
    const whole = await paths(boss, { path: 'docs', recursive: true });
    expect(await allPages(boss, { path: 'docs', recursive: true, limit: 2 })).toEqual(whole);
    const rootWhole = await allPages(boss, { path: '', recursive: true, limit: 500 });
    expect(rootWhole).toHaveLength(new Set(rootWhole).size);
    expect(await allPages(boss, { path: '', recursive: true, limit: 97 })).toEqual(rootWhole);
  });

  it('answers a hidden folder as a missing one', async () => {
    const hidden = await failure(list(b, { path: 'vault', recursive: true }));
    const missing = await failure(list(b, { path: 'nothing-here', recursive: true }));
    expect(hidden.code).toBe('not_found');
    expect(hidden.message).toBe('Not found');
    expect(JSON.stringify(hidden.extra).replaceAll('vault', '<path>')).toBe(
      JSON.stringify(missing.extra).replaceAll('nothing-here', '<path>'),
    );
  });

  it('records the listing with recursive: true and no path', async () => {
    const reply = await list(boss, { path: 'docs', recursive: true });
    const [event] = await fx.admin.execute<{ detail: Record<string, unknown> }>(sql`
      select detail from audit_events where action = 'tree.list' order by seq desc limit 1`);
    expect(event?.detail).toEqual({ count: reply.children.length, recursive: true });
  });
});

describe('sort by last change', () => {
  it('orders newest first, ties by id, to the microsecond, across pages', async () => {
    await fx.admin.execute(sql`
      update nodes set updated_at = case path
          when 'docs/guides/deep/d.md' then timestamptz '2026-02-01 00:00:00+00'
          when 'docs/a.md' then timestamptz '2026-01-01 00:00:00.000002+00'
          else timestamptz '2026-01-01 00:00:00.000001+00' end
       where workspace_id = ${fx.kenso} and kind = 'file' and path like 'docs/%'`);
    const expected = (
      await fx.admin.execute<{ path: string }>(sql`
        select path from nodes
         where workspace_id = ${fx.kenso} and kind = 'file' and path like 'docs/%'
           and current_version > 0 and deleted_at is null
         order by updated_at desc, id`)
    ).map((row) => row.path);
    expect(expected.slice(0, 2)).toEqual(['docs/guides/deep/d.md', 'docs/a.md']);
    const input = { path: 'docs', recursive: true, kind: 'file', sort: 'updated' } as const;
    expect(await paths(boss, input)).toEqual(expected);
    expect(await allPages(boss, { ...input, limit: 1 })).toEqual(expected);
  });

  it('refuses a cursor made for another order, and one that does not decode', async () => {
    const byChange = await list(boss, { path: 'docs', recursive: true, sort: 'updated', limit: 1 });
    const wrongOrder = await failure(
      list(boss, { path: 'docs', recursive: true, limit: 1, cursor: byChange.nextCursor ?? '' }),
    );
    expect(wrongOrder).toMatchObject({ code: 'invalid_request', message: 'cursor is not valid' });
    const garbage = await failure(list(boss, { path: 'docs', recursive: true, cursor: 'nope' }));
    expect(garbage).toMatchObject({ code: 'invalid_request', message: 'cursor is not valid' });
  });
});

describe('counts', () => {
  const counts = async (caller: Caller, path: string) =>
    Object.fromEntries(
      (await list(caller, { path, counts: true })).children.map((node) => [
        node.path,
        node.fileCount,
      ]),
    );

  it('counts the readable files under each folder of the level, for each caller', async () => {
    expect(await counts(boss, '')).toEqual({ big: 0, docs: 4, vault: 1 });
    expect(await counts(b, '')).toEqual({ big: 0, docs: 4 });
    expect(await counts(fx.asA, '')).toEqual({ big: 0, docs: 4, me: 1 });
    expect(await counts(boss, 'docs')).toEqual({
      'docs/guides': 2,
      'docs/a.md': null,
      'docs/b.md': null,
    });
    // The listed node itself has no count.
    expect((await list(boss, { path: 'docs', counts: true })).node?.fileCount).toBeNull();
  });

  it('is for one level only', async () => {
    expect(await failure(list(boss, { path: '', recursive: true, counts: true }))).toMatchObject({
      code: 'invalid_request',
      message: 'counts is for one level: leave out recursive',
    });
  });
});
