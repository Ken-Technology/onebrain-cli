// DEV-35560: packages/db/sql/441-deleted-files-no-keys.sql. Every request works out what its caller may
// read, and for that what lies below a deleted node. A deleted file is not asked about: nothing lies
// below one. The set stays the one 30-access.sql's rules give, and its cost stays what it was however
// many files were deleted.
import { readFileSync } from 'node:fs';
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { putFile } from '../src/files/put.ts';
import { deleteNode } from '../src/tree/delete.ts';
import { type Fixture, setup } from './chunks/fixture.ts';
import { addAdmin } from './embeddings/helpers.ts';
import { costOf, testCaller } from './helpers.ts';
import { skillMd } from './skills/fixture.ts';

const FILES = 1_500;
let fx: Fixture;
let admin: Caller;
let callers: [string, Caller][];

const put = (caller: Caller, path: string, body = 'x') =>
  putFile(fx.ctx, caller, { path, body, baseVersion: 0 });
/** The paths a caller's set holds, from the function requests use or from 30-access.sql's. */
const setOf = (caller: Caller, fn: 'readable_node_ids_now' | 'readable_node_ids_30') =>
  withPrincipal(fx.ctx.db, caller, async (tx) => {
    const [row] = await tx.execute<{ ids: string[] }>(
      sql`select array(select unnest(${sql.raw(fn)}()) order by 1) as ids`,
    );
    return row?.ids ?? [];
  });
const pathsOf = async (ids: string[]) =>
  (
    await fx.admin.execute<{ path: string }>(sql`
      select path from nodes where id in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)::uuid)
       order by path`)
  ).map((row) => row.path);
const pages = async (caller: Caller) => {
  await fx.admin.execute(sql`vacuum (analyze) nodes`);
  return withPrincipal(
    fx.ctx.db,
    caller,
    async (tx) => (await costOf(tx, 'select readable_node_ids_now()')).pages,
  );
};

beforeAll(async () => {
  fx = await setup();
  admin = await addAdmin(fx);
  const [agent] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', 'a team agent', ${fx.kenso}, 'workspace') returning id`);
  const teamAgent = testCaller({
    principalId: agent?.id as string,
    actsAs: agent?.id as string,
    kind: 'agent',
    email: null,
    workspaceId: fx.kenso,
    role: null,
    ownerPrincipalId: null,
  });
  callers = [
    ['admin', admin],
    ['member', fx.asA],
    ['team agent', teamAgent],
  ];
  // The set as 30-access.sql computes it, under another name, as readable-once.test.ts takes it.
  const access = readFileSync(new URL('../../db/sql/30-access.sql', import.meta.url), 'utf8');
  const rules = /create or replace function readable_node_ids\(\)[\s\S]*?\$\$;/.exec(access)?.[0];
  if (!rules?.includes('cross join lateral')) throw new Error('30-access.sql has changed shape');
  await fx.admin.execute(sql.raw(rules.replace('readable_node_ids()', 'readable_node_ids_30()')));
  // Requests ask for the set through readable_node_ids(), which keeps it; here each call works it out.
  await fx.admin.execute(
    sql`grant execute on function readable_node_ids_30(), readable_node_ids_now() to onebrain_app`,
  );
  // Vacuumed when a test says, so that the pages it counts are of this change alone.
  await fx.admin.execute(sql`alter table nodes set (autovacuum_enabled = false)`);

  for (const path of ['notes/keep.md', 'notes/gone.md', 'old/a.md', 'old/deep/b.md']) {
    await put(admin, path);
  }
  for (const path of ['closed/keep.md', 'closed/gone.md', 'granted/keep.md', 'granted/gone.md']) {
    await put(admin, path);
  }
  await put(fx.asA, 'me/keep.md');
  await put(fx.asA, 'me/gone.md');
  await put(admin, 'skills/kept/SKILL.md', skillMd('kept'));
  await put(admin, 'skills/dropped/SKILL.md', skillMd('dropped'));
  await fx.admin.execute(
    sql`update nodes set access = 'restricted' where path in ('closed', 'granted')`,
  );
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    select ${fx.kenso}, id, 'principal', ${agent?.id}, 'view' from nodes where path = 'granted'`);
});
afterAll(() => fx?.close());

it('leaves the function as 102-readable-once.sql states it, but for the one condition', async () => {
  const file = readFileSync(new URL('../../db/sql/102-readable-once.sql', import.meta.url), 'utf8');
  const stated =
    /create or replace function readable_node_ids_now\(\)[\s\S]*?as \$\$([\s\S]*?)\$\$;/.exec(
      file,
    )?.[1];
  const [live] = await fx.admin.execute<{ body: string; settings: string[]; definer: boolean }>(sql`
    select prosrc as body, proconfig as settings, prosecdef as definer
      from pg_proc where oid = 'readable_node_ids_now()'::regprocedure`);
  expect(live?.body).toContain(" and n.kind <> 'file'");
  expect(live?.body.replace(" and n.kind <> 'file'", '')).toBe(stated);
  expect(live).toMatchObject({
    definer: true,
    settings: ['search_path=public, pg_temp', 'enable_seqscan=off'],
  });
});

it('gives every caller the set the rules give, with files, folders and a skill deleted', async () => {
  for (const path of [
    'notes/gone.md',
    'closed/gone.md',
    'granted/gone.md',
    'old',
    'skills/dropped',
  ]) {
    await deleteNode(fx.ctx, admin, { path });
  }
  await deleteNode(fx.ctx, fx.asA, { path: 'me/gone.md' });
  // A live file below a deleted folder: what the look below deleted nodes is for.
  await fx.admin.execute(
    sql`update nodes set deleted_at = null where path in ('old/deep/b.md', 'skills/dropped/SKILL.md')`,
  );

  const seen: Record<string, string[]> = {};
  for (const [name, caller] of callers) {
    const now = await setOf(caller, 'readable_node_ids_now');
    expect(now, name).toEqual(await setOf(caller, 'readable_node_ids_30'));
    seen[name] = await pathsOf(now);
  }
  const shared = ['notes', 'notes/keep.md', 'skills', 'skills/kept', 'skills/kept/SKILL.md'];
  const closed = ['closed', 'closed/keep.md', 'granted', 'granted/keep.md'];
  expect(seen).toEqual({
    admin: [...closed, ...shared].sort(),
    member: ['me', 'me/keep.md', ...shared].sort(),
    'team agent': ['granted', 'granted/keep.md'],
  });
});

it('lets nothing in below a file', async () => {
  await expect(put(admin, 'notes/keep.md/below.md')).rejects.toMatchObject({
    code: 'invalid_request',
  });
  // Nor does the database, from code that does not ask: what the function leans on
  // (442-nothing-below-a-file.sql). Without that guard this row stays in the set below a deleted file.
  const raw = withPrincipal(fx.ctx.db, admin, (tx) =>
    tx.execute(sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id)
      select workspace_id, id, 'file', 'below.md', path || '/below.md', ancestors || id, owner_principal_id
        from nodes where path = 'notes/keep.md'`),
  );
  await expect(raw).rejects.toMatchObject({
    cause: { code: '23514', constraint_name: 'nodes_nothing_below_file' },
  });
  const [below] = await fx.admin.execute<{ n: number }>(sql`
    select count(*)::int as n from nodes c join nodes f on f.id = any(c.ancestors) where f.kind = 'file'`);
  expect(below?.n).toBe(0);
});

it(`reads no more pages after ${FILES} files are deleted`, async () => {
  await put(admin, 'import/first.md');
  await fx.admin.execute(sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility)
    select workspace_id, id, 'file', i || '.md', path || '/' || i || '.md', array[id], owner_principal_id, visibility
      from nodes, generate_series(1, ${FILES}::int) i where path = 'import'`);
  const before: Record<string, number> = {};
  for (const [name, caller] of callers) before[name] = await pages(caller);
  await deleteNode(fx.ctx, admin, { path: 'import' });
  for (const [name, caller] of callers) {
    const after = await pages(caller);
    // With a key for each deleted file a set asked the index at least one page a key.
    expect(after, `${name}: ${before[name]} pages before`).toBeLessThan(
      (before[name] as number) + FILES / 5,
    );
    expect(await setOf(caller, 'readable_node_ids_now'), name).toEqual(
      await setOf(caller, 'readable_node_ids_30'),
    );
  }
});
