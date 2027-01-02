// Web wiring, Stage 3, task 65: GET deleted. One row per delete, only for a caller who may
// restore it (packages/db/sql/104-deleted.sql, deleted_nodes).
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putFile } from '../src/files/put.ts';
import { DELETED_KEEP_DAYS } from '../src/lifecycle/purge.ts';
import { deleteNode } from '../src/tree/delete.ts';
import { listDeleted } from '../src/tree/deleted.ts';
import { createFolder } from '../src/tree/folders.ts';
import { type Fixture, setup } from './chunks/fixture.ts';
import { addAdmin } from './embeddings/helpers.ts';

let fx: Fixture;
let admin: Caller;
let b: Caller; // an editor with no grants
let viewer: Caller;
let agent: Caller; // an agent owned by the admin

const person = async (email: string, role: 'editor' | 'viewer'): Promise<Caller> => {
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', ${email}, ${email}, ${fx.kenso}) returning id`);
  const id = row?.id as string;
  await fx.admin.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${id}, ${role})`);
  return { ...fx.asA, principalId: id, actsAs: id, displayName: email, email, role };
};
const write = (path: string, by: Caller = fx.asA) =>
  putFile(fx.ctx, by, { path, body: `# ${path}`, baseVersion: 0 });
const paths = async (caller: Caller, under?: string) =>
  (await listDeleted(fx.ctx, caller, under === undefined ? {} : { under })).data.map(
    (row) => row.path,
  );
/** Ages every row deleted at or under `path` by `days`, as the purge tests do. */
const age = (path: string, days: number) =>
  fx.admin.execute(sql`
    update nodes set deleted_at = deleted_at - make_interval(days => ${days})
     where workspace_id = ${fx.kenso} and deleted_at is not null
       and (path = ${path} or starts_with(path, ${`${path}/`}))`);

beforeAll(async () => {
  fx = await setup();
  admin = await addAdmin(fx);
  b = await person('b@test', 'editor');
  viewer = await person('v@test', 'viewer');
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'admin-claude', ${fx.kenso}, 'user', ${admin.principalId}) returning id`);
  agent = {
    ...admin,
    principalId: row?.id as string,
    kind: 'agent',
    displayName: 'admin-claude',
    email: null,
    ownerPrincipalId: admin.principalId,
    actsAs: admin.principalId,
  };
});
afterAll(() => fx?.close());

describe('GET deleted', () => {
  it('lists one row for a deleted folder, with the nodes that went with it and the day it is purged', async () => {
    await write('handbook/old/a.md');
    await write('handbook/old/b.md');
    await deleteNode(fx.ctx, admin, { path: 'handbook/old' });
    const { data, nextCursor } = await listDeleted(fx.ctx, admin, {});
    expect(nextCursor).toBeNull();
    expect(data).toHaveLength(1);
    const [row] = data;
    expect(row).toMatchObject({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      kind: 'folder',
      name: 'old',
      path: 'handbook/old',
      visibility: 'workspace',
      count: 3,
    });
    const kept =
      new Date(row?.purgeAt as string).getTime() - new Date(row?.deletedAt as string).getTime();
    expect(kept).toBe(DELETED_KEEP_DAYS * 24 * 60 * 60 * 1000);
  });

  it('shows a deleted folder to nobody without manage, and a deleted file to nobody without edit', async () => {
    await write('handbook/pto.md');
    await deleteNode(fx.ctx, fx.asA, { path: 'handbook/pto.md' });
    // The admin manages everything shared; an editor edits the file; a viewer and an agent restore nothing.
    expect(await paths(admin)).toEqual(['handbook/pto.md', 'handbook/old']);
    expect(await paths(fx.asA)).toEqual(['handbook/pto.md']);
    expect(await paths(b)).toEqual(['handbook/pto.md']);
    expect(await paths(viewer)).toEqual([]);
    expect(await paths(agent)).toEqual([]);
  });

  it('refuses an agent inside the SQL function too, whoever it acts for', async () => {
    // The domain lists an agent nothing without asking. Asked directly with an agent's settings,
    // deleted_nodes answers nothing as well: access_level would give it its person's level.
    const listedAs = (principalId: string) =>
      fx.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`
          select set_config('app.workspace_id', ${fx.kenso}, true),
                 set_config('app.principal_id', ${principalId}, true),
                 set_config('app.acts_as', ${admin.principalId}, true)`);
        return (await tx.execute(sql`select * from deleted_nodes(null, null, null, 50)`)).length;
      });
    expect(await listedAs(admin.principalId)).toBe(2);
    expect(await listedAs(agent.principalId)).toBe(0);
  });

  it('hides what was deleted in a restricted folder from a member with no grant there', async () => {
    await createFolder(fx.ctx, admin, { path: 'vault', access: 'restricted' });
    await write('vault/secret.md', admin);
    await deleteNode(fx.ctx, admin, { path: 'vault/secret.md' });
    expect(await paths(admin, 'vault')).toEqual(['vault/secret.md']);
    expect(await paths(b, 'vault')).toEqual([]);
    await fx.admin.execute(sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      select ${fx.kenso}, id, 'principal', ${b.principalId}, 'edit' from nodes where path = 'vault'`);
    expect(await paths(b, 'vault')).toEqual(['vault/secret.md']);
  });

  it('lists a private file to its owner alone, an admin included', async () => {
    await write('me/draft.md', b);
    await deleteNode(fx.ctx, b, { path: 'me/draft.md' });
    expect(await paths(b, 'me')).toEqual(['me/draft.md']);
    expect(await paths(admin, 'me')).toEqual([]);
    expect(await paths(fx.asA, 'me')).toEqual([]);
  });

  it('lists a file deleted earlier inside a deleted folder only once the folder is live again', async () => {
    await write('plans/q1.md');
    await write('plans/q2.md');
    await deleteNode(fx.ctx, fx.asA, { path: 'plans/q1.md' });
    await deleteNode(fx.ctx, admin, { path: 'plans' });
    expect(await paths(admin, 'plans')).toEqual(['plans']);
    const [folder] = (await listDeleted(fx.ctx, admin, { under: 'plans' })).data;
    expect(folder?.count).toBe(2); // the folder and q2.md: q1.md has an older stamp
  });

  it('never lists a file with no version, nor anything deleted more than 30 days ago', async () => {
    const [parent] = await fx.admin.execute<{ id: string; ancestors: string[] }>(
      sql`select id, ancestors from nodes where workspace_id = ${fx.kenso} and path = 'handbook'`,
    );
    await fx.admin.execute(sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                         current_version, deleted_at)
      values (${fx.kenso}, ${parent?.id}, 'file', 'empty.md', 'handbook/empty.md',
              ${`{${[...(parent?.ancestors ?? []), parent?.id].join(',')}}`}::uuid[], ${fx.a}, 0, now())`);
    await write('stale/long-gone.md');
    await deleteNode(fx.ctx, fx.asA, { path: 'stale/long-gone.md' });
    await age('stale/long-gone.md', DELETED_KEEP_DAYS + 1);
    const listed = await paths(admin);
    expect(listed).not.toContain('handbook/empty.md');
    expect(listed).not.toContain('stale/long-gone.md');
    await age('stale/long-gone.md', -2); // 29 days ago: inside the window again
    expect(await paths(admin, 'stale')).toEqual(['stale/long-gone.md']);
  });

  it('pages newest first with a cursor, and refuses one that does not parse', async () => {
    for (const name of ['one', 'two', 'three']) {
      await write(`paged/${name}.md`);
      await deleteNode(fx.ctx, fx.asA, { path: `paged/${name}.md` });
    }
    const first = await listDeleted(fx.ctx, admin, { under: 'paged', limit: 2 });
    expect(first.data.map((row) => row.path)).toEqual(['paged/three.md', 'paged/two.md']);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await listDeleted(fx.ctx, admin, {
      under: 'paged',
      limit: 2,
      cursor: first.nextCursor as string,
    });
    expect(second.data.map((row) => row.path)).toEqual(['paged/one.md']);
    expect(second.nextCursor).toBeNull();
    await expect(listDeleted(fx.ctx, admin, { cursor: 'nope' })).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });

  it('records node.deleted.list with the number of rows, and needs the read scope', async () => {
    const caller = { ...admin, requestId: crypto.randomUUID() };
    const { data } = await listDeleted(fx.ctx, caller, { under: 'paged' });
    const [event] = await fx.admin.execute<{ action: string; detail: { count: number } }>(
      sql`select action, detail from audit_events where request_id = ${caller.requestId}`,
    );
    expect(event).toMatchObject({ action: 'node.deleted.list', detail: { count: data.length } });
    await expect(listDeleted(fx.ctx, { ...admin, scopes: ['write'] }, {})).rejects.toMatchObject({
      code: 'insufficient_scope',
    });
  });

  it('counts what a restore brings back: not the empty file of a proposal nobody waits on', async () => {
    await write('drafts2/kept.md');
    const [folder] = await fx.admin.execute<{ id: string; ancestors: string[] }>(
      sql`select id, ancestors from nodes where workspace_id = ${fx.kenso} and path = 'drafts2'`,
    );
    const ancestors = `{${[...(folder?.ancestors ?? []), folder?.id].join(',')}}`;
    /** A version-0 file the loop made for a new-file proposal in `drafts2`, with that proposal. */
    const placeholder = async (name: string, status: 'pending' | 'deferred' | 'superseded') => {
      const [node] = await fx.admin.execute<{ id: string }>(sql`
        insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                           current_version)
        values (${fx.kenso}, ${folder?.id}, 'file', ${name}, ${`drafts2/${name}`},
                ${ancestors}::uuid[], ${fx.a}, 0)
        returning id`);
      await fx.admin.execute(sql`
        insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc,
                                  new_body_enc, proposed_by, status, deferred_reason)
        values (${fx.kenso}, ${node?.id}, 0, '\\x00'::bytea, '\\x00'::bytea, '\\x00'::bytea,
                ${fx.a}, ${status}, ${status === 'deferred' ? 'gate' : null})`);
      return node?.id as string;
    };
    await placeholder('ghost.md', 'superseded');
    await placeholder('waiting.md', 'pending');
    await placeholder('gated.md', 'deferred');
    await deleteNode(fx.ctx, admin, { path: 'drafts2' });
    const row = (await listDeleted(fx.ctx, admin, {})).data.find((r) => r.path === 'drafts2');
    // drafts2, kept.md, waiting.md and gated.md: a file a pending or deferred proposal still waits
    // on comes back too
    expect(row?.count).toBe(4);
  });
});
