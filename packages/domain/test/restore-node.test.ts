// Web wiring, Stage 3, task 65: POST deleted/restore. A delete comes back to the path it had,
// with everything deleted with it, for the people who could delete it
// (packages/db/sql/104-deleted.sql, restore_batch).
import { readFileSync } from 'node:fs';
import type { ChunkJob } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { indexOwner } from '../src/chunks/index-owner.ts';
import { getFile } from '../src/files/get.ts';
import { putFile } from '../src/files/put.ts';
import { DELETED_KEEP_DAYS } from '../src/lifecycle/purge.ts';
import { remember } from '../src/memories/remember.ts';
import { deleteNode } from '../src/tree/delete.ts';
import { listDeleted } from '../src/tree/deleted.ts';
import { createFolder } from '../src/tree/folders.ts';
import { moveNode } from '../src/tree/move.ts';
import { restoreNode } from '../src/tree/restore.ts';
import type { Ctx } from '../src/types.ts';
import { type Fixture, setup } from './chunks/fixture.ts';
import { addAdmin } from './embeddings/helpers.ts';
import { skillMd } from './skills/fixture.ts';
import { brokenNodes } from './tree-invariant.ts';

let fx: Fixture;
let admin: Caller;
let b: Caller; // an editor with no grants
let viewer: Caller;
let agent: Caller; // an agent owned by the admin

// What restoreNode and deleteNode queue: `sent` one job at a time, `inserted` in pages.
const sent: ChunkJob[] = [];
const inserted: ChunkJob[][] = [];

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
/** Ages every row deleted at or under `path` by `days`, as the purge tests do. */
const age = (path: string, days: number) =>
  fx.admin.execute(sql`
    update nodes set deleted_at = deleted_at - make_interval(days => ${days})
     where workspace_id = ${fx.kenso} and deleted_at is not null
       and (path = ${path} or starts_with(path, ${`${path}/`}))`);
const runJobs = async () => {
  const jobs = [...sent.splice(0), ...inserted.splice(0).flat()];
  for (const job of jobs) await indexOwner(fx.deps, job);
};
const deletedId = async (path: string) =>
  (
    await fx.admin.execute<{ id: string }>(sql`
      select id from nodes where workspace_id = ${fx.kenso} and path = ${path}
         and deleted_at is not null order by deleted_at desc limit 1`)
  )[0]?.id as string;
const liveAt = async (path: string) =>
  (
    await fx.admin.execute<{ n: number }>(sql`
      select count(*)::int as n from nodes
       where workspace_id = ${fx.kenso} and path = ${path} and deleted_at is null`)
  )[0]?.n;
const sound = async () => expect(await brokenNodes(fx.admin.$client, fx.kenso)).toEqual([]);
/** The releases of the skill at `path`, oldest first, with the files each pins. */
const releases = async (path: string) =>
  (
    await fx.admin.execute<{ version: number; files: Record<string, string> }>(sql`
      select sv.version, sv.files from skill_versions sv join nodes n on n.id = sv.node_id
       where n.workspace_id = ${fx.kenso} and n.path = ${path} order by sv.version`)
  ).map((row) => ({ version: row.version, files: Object.keys(row.files).sort() }));
const NOT_FOUND = { code: 'not_found', message: 'Nothing to restore with this id' };

beforeAll(async () => {
  fx = await setup();
  fx.ctx.queue = {
    send: async (_name: string, data: ChunkJob) => {
      sent.push(data);
      return 'job-id';
    },
    insert: async (_name: string, jobs: { data: ChunkJob }[]) => {
      inserted.push(jobs.map((job) => job.data));
      return null;
    },
  } as unknown as Ctx['queue'];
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

describe('POST deleted/restore', () => {
  it('brings a file back at the same version with the same body, and queues its chunk job', async () => {
    await write('handbook/pto.md');
    await runJobs();
    const changed = async () =>
      (
        await fx.admin.execute<{ at: string }>(sql`
          select updated_at::text as at from nodes
           where workspace_id = ${fx.kenso} and path = 'handbook/pto.md'`)
      )[0]?.at;
    const before = await changed();
    await deleteNode(fx.ctx, fx.asA, { path: 'handbook/pto.md' });
    await runJobs(); // its chunks are gone
    expect(await fx.chunksOf(await fx.versionId('handbook/pto.md'))).toHaveLength(0);
    const id = await deletedId('handbook/pto.md');
    const { node, restored } = await restoreNode(fx.ctx, fx.asA, { id });
    expect(restored).toBe(1);
    expect(node).toMatchObject({ id, kind: 'file', path: 'handbook/pto.md', currentVersion: 1 });
    expect(await getFile(fx.ctx, fx.asA, { path: 'handbook/pto.md' })).toMatchObject({
      version: 1,
      body: '# handbook/pto.md',
    });
    // A restore is not a change of content.
    expect(await changed()).toBe(before);
    // One ordinary job for the file's current version, as deleteNode queues a file.
    expect(sent).toEqual([
      {
        workspaceId: fx.kenso,
        ownerKind: 'file_version',
        ownerId: await fx.versionId('handbook/pto.md'),
      },
    ]);
    expect(inserted).toEqual([]);
    await runJobs();
    expect(await fx.chunksOf(await fx.versionId('handbook/pto.md'))).toHaveLength(1);
    await sound();
  });

  it('brings a folder back with its files and memories, queued in pages, and leaves an earlier delete inside it deleted', async () => {
    await write('acme/overview.md');
    await write('acme/deals/q3.md');
    await write('acme/gone-before.md');
    const memory = (
      await remember(fx.ctx, fx.asA, { text: 'Acme renews in March', folder: 'acme' })
    ).memory.id;
    await runJobs();
    await deleteNode(fx.ctx, fx.asA, { path: 'acme/gone-before.md' });
    await deleteNode(fx.ctx, admin, { path: 'acme' });
    await runJobs();
    expect(await fx.chunksOf(memory)).toHaveLength(0);
    const id = await deletedId('acme');
    const { node, restored } = await restoreNode(fx.ctx, admin, { id });
    expect(node).toMatchObject({ id, kind: 'folder', path: 'acme' });
    expect(restored).toBe(4); // acme, acme/overview.md, acme/deals, acme/deals/q3.md
    expect(sent).toEqual([]);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]?.map((job) => job.ownerKind)).toEqual([
      'file_version',
      'file_version',
      'memory',
    ]);
    expect(inserted[0]?.at(-1)?.ownerId).toBe(memory);
    expect(await liveAt('acme/gone-before.md')).toBe(0);
    expect(
      (await listDeleted(fx.ctx, admin, { under: 'acme' })).data.map((row) => row.path),
    ).toEqual(['acme/gone-before.md']);
    await runJobs();
    expect(await fx.chunksOf(memory)).toHaveLength(1);
    expect(await fx.chunksOf(await fx.versionId('acme/deals/q3.md'))).toHaveLength(1);
    await sound();
  });

  it('answers the same 404 to everyone who may not restore, and 403 to an agent', async () => {
    await write('team/notes.md');
    await write('team/sub/deep.md');
    await deleteNode(fx.ctx, fx.asA, { path: 'team/notes.md' });
    await deleteNode(fx.ctx, admin, { path: 'team/sub' });
    await write('me/own.md', b);
    await deleteNode(fx.ctx, b, { path: 'me/own.md' });
    const file = await deletedId('team/notes.md');
    const folder = await deletedId('team/sub');
    const mine = await deletedId('me/own.md');
    const live = await fx.nodeId('team');
    const refusals: [string, Caller, string][] = [
      ['a viewer, a file', viewer, file],
      ['an editor without manage, a folder', b, folder],
      ["someone else's private file, as an editor", fx.asA, mine],
      ["someone else's private file, as an admin", admin, mine],
      ['an id nobody has', admin, '00000000-0000-4000-8000-000000000000'],
      ['a live node', admin, live],
      ['not a uuid', admin, 'nope'],
      ['a member of another workspace only', { ...fx.asAInOther, role: 'admin' }, file],
    ];
    for (const [what, caller, id] of refusals) {
      await expect(restoreNode(fx.ctx, caller, { id }), what).rejects.toMatchObject(NOT_FOUND);
    }
    await expect(restoreNode(fx.ctx, agent, { id: file })).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(
      restoreNode(fx.ctx, { ...admin, scopes: ['read'] }, { id: file }),
    ).rejects.toMatchObject({ code: 'insufficient_scope' });
    // The SQL function refuses an agent itself, whoever it acts for: the domain's backstop.
    const outcomeAs = (principalId: string, id: string) =>
      fx.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`
          select set_config('app.workspace_id', ${fx.kenso}, true),
                 set_config('app.principal_id', ${principalId}, true),
                 set_config('app.acts_as', ${admin.principalId}, true)`);
        const [row] = await tx.execute<{ outcome: string }>(
          sql`select outcome from restore_batch(${id}::uuid)`,
        );
        return row?.outcome;
      });
    expect(await outcomeAs(agent.principalId, folder)).toBe('not_found');
    // Nothing came back, and the people who may restore still can.
    expect([
      await liveAt('team/notes.md'),
      await liveAt('team/sub'),
      await liveAt('me/own.md'),
    ]).toEqual([0, 0, 0]);
    expect((await restoreNode(fx.ctx, b, { id: mine })).restored).toBe(1);
    expect((await restoreNode(fx.ctx, b, { id: file })).restored).toBe(1); // an editor edits the file
    expect((await restoreNode(fx.ctx, admin, { id: folder })).restored).toBe(2);
    await sound();
  });

  it('answers 409 path_taken when something else holds the path, and changes nothing', async () => {
    await write('taken/plan.md');
    await deleteNode(fx.ctx, fx.asA, { path: 'taken/plan.md' });
    const id = await deletedId('taken/plan.md');
    await write('taken/plan.md'); // a new file at the same path
    await expect(restoreNode(fx.ctx, fx.asA, { id })).rejects.toMatchObject({
      code: 'conflict',
      extra: { reason: 'path_taken' },
    });
    expect(await liveAt('taken/plan.md')).toBe(1);
    await deleteNode(fx.ctx, fx.asA, { path: 'taken/plan.md' });
    expect((await restoreNode(fx.ctx, fx.asA, { id })).node.id).toBe(id);
  });

  it('answers the 404 of a missing id, not 409, when the caller cannot read what holds the path', async () => {
    await write('hid/box/x.md');
    await deleteNode(fx.ctx, admin, { path: 'hid/box' });
    const id = await deletedId('hid/box');
    // b manages the deleted folder through a grant on the folder itself.
    await fx.admin.execute(sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${fx.kenso}, ${id}, 'principal', ${b.principalId}, 'manage')`);
    expect((await listDeleted(fx.ctx, b, { under: 'hid' })).data.map((row) => row.id)).toEqual([
      id,
    ]);
    await createFolder(fx.ctx, admin, { path: 'hid/box', access: 'restricted' });
    await expect(restoreNode(fx.ctx, b, { id })).rejects.toMatchObject(NOT_FOUND);
    await expect(restoreNode(fx.ctx, admin, { id })).rejects.toMatchObject({
      code: 'conflict',
      extra: { reason: 'path_taken' },
    });
    expect(await liveAt('hid/box/x.md')).toBe(0);
  });

  it('answers 409 name_taken when a live skill holds the name of a skill in the batch', async () => {
    await putFile(fx.ctx, fx.asA, {
      path: 'kits/pricing/SKILL.md',
      body: skillMd('pricing'),
      baseVersion: 0,
    });
    await deleteNode(fx.ctx, admin, { path: 'kits' });
    const id = await deletedId('kits');
    await putFile(fx.ctx, fx.asA, {
      path: 'other-kits/pricing/SKILL.md',
      body: skillMd('pricing'),
      baseVersion: 0,
    });
    await expect(restoreNode(fx.ctx, admin, { id })).rejects.toMatchObject({
      code: 'conflict',
      extra: { reason: 'name_taken' },
    });
    expect(await liveAt('kits')).toBe(0);
    // With the name free again the folder comes back, its skill with the release it had.
    await deleteNode(fx.ctx, admin, { path: 'other-kits' });
    expect((await restoreNode(fx.ctx, admin, { id })).restored).toBe(3);
    expect(await releases('kits/pricing')).toEqual([{ version: 1, files: ['SKILL.md'] }]);
    await sound();
  });

  it('answers 404 while the parent is deleted, and for a row deleted 31 days ago before any purge ran', async () => {
    await write('nest/child/x.md');
    await deleteNode(fx.ctx, admin, { path: 'nest/child' });
    const child = await deletedId('nest/child');
    await deleteNode(fx.ctx, admin, { path: 'nest' });
    await expect(restoreNode(fx.ctx, admin, { id: child })).rejects.toMatchObject(NOT_FOUND);
    await restoreNode(fx.ctx, admin, { id: await deletedId('nest') });
    expect((await restoreNode(fx.ctx, admin, { id: child })).restored).toBe(2);

    await write('stale/old.md');
    await deleteNode(fx.ctx, fx.asA, { path: 'stale/old.md' });
    const old = await deletedId('stale/old.md');
    await age('stale/old.md', DELETED_KEEP_DAYS + 1);
    await expect(restoreNode(fx.ctx, admin, { id: old })).rejects.toMatchObject(NOT_FOUND);
    await age('stale/old.md', -2); // 29 days ago: inside the window again
    expect((await restoreNode(fx.ctx, admin, { id: old })).restored).toBe(1);
    await sound();
  });

  it('never restores a file with no version by its own id', async () => {
    const [parent] = await fx.admin.execute<{ id: string; ancestors: string[] }>(
      sql`select id, ancestors from nodes where workspace_id = ${fx.kenso} and path = 'handbook'`,
    );
    const [empty] = await fx.admin.execute<{ id: string }>(sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                         current_version, deleted_at)
      values (${fx.kenso}, ${parent?.id}, 'file', 'empty.md', 'handbook/empty.md',
              ${`{${[...(parent?.ancestors ?? []), parent?.id].join(',')}}`}::uuid[], ${fx.a}, 0, now())
      returning id`);
    await expect(restoreNode(fx.ctx, admin, { id: empty?.id as string })).rejects.toMatchObject(
      NOT_FOUND,
    );
    expect(await liveAt('handbook/empty.md')).toBe(0);
  });

  it('cuts a release when a file comes back into a live skill, and makes the folder a skill again with its SKILL.md', async () => {
    await putFile(fx.ctx, fx.asA, {
      path: 'kits/quote/SKILL.md',
      body: skillMd('quote'),
      baseVersion: 0,
    });
    await write('kits/quote/tiers.md');
    await deleteNode(fx.ctx, fx.asA, { path: 'kits/quote/tiers.md' });
    const before = await releases('kits/quote');
    expect(before.at(-1)?.files).toEqual(['SKILL.md']);
    await restoreNode(fx.ctx, fx.asA, { id: await deletedId('kits/quote/tiers.md') });
    const after = await releases('kits/quote');
    expect(after).toHaveLength(before.length + 1);
    expect(after.at(-1)?.files).toEqual(['SKILL.md', 'tiers.md']);

    await deleteNode(fx.ctx, fx.asA, { path: 'kits/quote/SKILL.md' });
    const kindOf = async () =>
      (
        await fx.admin.execute<{ kind: string }>(
          sql`select kind from nodes where workspace_id = ${fx.kenso} and path = 'kits/quote' and deleted_at is null`,
        )
      )[0]?.kind;
    expect(await kindOf()).toBe('folder');
    await restoreNode(fx.ctx, fx.asA, { id: await deletedId('kits/quote/SKILL.md') });
    expect(await kindOf()).toBe('skill');
    expect((await releases('kits/quote')).at(-1)?.files).toEqual(['SKILL.md', 'tiers.md']);
  });

  it('answers 409 name_taken for a SKILL.md whose folder lost its name to another skill, and restores nothing', async () => {
    await putFile(fx.ctx, fx.asA, {
      path: 'kits/intake/SKILL.md',
      body: skillMd('intake'),
      baseVersion: 0,
    });
    await deleteNode(fx.ctx, fx.asA, { path: 'kits/intake/SKILL.md' }); // kits/intake is a folder again
    const id = await deletedId('kits/intake/SKILL.md');
    await putFile(fx.ctx, fx.asA, {
      path: 'elsewhere/intake/SKILL.md',
      body: skillMd('intake'),
      baseVersion: 0,
    });
    await expect(restoreNode(fx.ctx, fx.asA, { id })).rejects.toMatchObject({
      code: 'conflict',
      extra: { reason: 'name_taken' },
    });
    expect(await liveAt('kits/intake/SKILL.md')).toBe(0);
  });

  it('answers 409 for a SKILL.md whose folder was renamed after the delete, and restores nothing', async () => {
    await putFile(fx.ctx, fx.asA, {
      path: 'tools/foo/SKILL.md',
      body: skillMd('foo'),
      baseVersion: 0,
    });
    await deleteNode(fx.ctx, fx.asA, { path: 'tools/foo/SKILL.md' }); // tools/foo is a folder again
    const id = await deletedId('tools/foo/SKILL.md');
    await moveNode(fx.ctx, admin, { path: 'tools/foo', to: 'tools/bar' }); // the deleted file moves too
    expect(await deletedId('tools/bar/SKILL.md')).toBe(id);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(restoreNode(fx.ctx, fx.asA, { id })).rejects.toMatchObject({
        code: 'conflict',
        message:
          "The skill's folder was renamed after this file was deleted. Rename the folder back, then restore.",
      });
    }
    expect(await liveAt('tools/bar/SKILL.md')).toBe(0);
    expect(await deletedId('tools/bar/SKILL.md')).toBe(id);
  });

  it('answers 409 for a SKILL.md whose folder moved into another skill after the delete', async () => {
    await putFile(fx.ctx, fx.asA, {
      path: 'tools/inner/SKILL.md',
      body: skillMd('inner'),
      baseVersion: 0,
    });
    await deleteNode(fx.ctx, fx.asA, { path: 'tools/inner/SKILL.md' });
    const id = await deletedId('tools/inner/SKILL.md');
    await putFile(fx.ctx, fx.asA, {
      path: 'tools/SKILL.md',
      body: skillMd('tools'),
      baseVersion: 0,
    }); // tools is a skill now, and tools/inner sits inside it
    await expect(restoreNode(fx.ctx, fx.asA, { id })).rejects.toMatchObject({
      code: 'conflict',
      message: "The skill's folder is inside another skill now. Move the folder out, then restore.",
    });
    expect(await liveAt('tools/inner/SKILL.md')).toBe(0);
  });

  it('leaves the empty file of a superseded proposal deleted when its folder comes back, and brings back a pending one and a deferred one', async () => {
    await write('drafts/kept.md');
    const [folder] = await fx.admin.execute<{ id: string; ancestors: string[] }>(
      sql`select id, ancestors from nodes where workspace_id = ${fx.kenso} and path = 'drafts'`,
    );
    const ancestors = `{${[...(folder?.ancestors ?? []), folder?.id].join(',')}}`;
    /** A version-0 file the loop made for a new-file proposal in `drafts`, with that proposal. */
    const placeholder = async (name: string, status: 'pending' | 'deferred' | 'superseded') => {
      const [node] = await fx.admin.execute<{ id: string }>(sql`
        insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                           current_version)
        values (${fx.kenso}, ${folder?.id}, 'file', ${name}, ${`drafts/${name}`},
                ${ancestors}::uuid[], ${fx.a}, 0)
        returning id`);
      await fx.admin.execute(sql`
        insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc,
                                  new_body_enc, proposed_by, status, deferred_reason)
        values (${fx.kenso}, ${node?.id}, 0, '\\x00'::bytea, '\\x00'::bytea, '\\x00'::bytea,
                ${fx.a}, ${status}, ${status === 'deferred' ? 'gate' : null})`);
      return node?.id as string;
    };
    const ghost = await placeholder('ghost.md', 'superseded');
    const waiting = await placeholder('waiting.md', 'pending');
    const gated = await placeholder('gated.md', 'deferred');

    await deleteNode(fx.ctx, admin, { path: 'drafts' });
    const deletedAt = async (nodeId: string) =>
      (
        await fx.admin.execute<{ at: string | null }>(
          sql`select deleted_at::text as at from nodes where id = ${nodeId}`,
        )
      )[0]?.at;
    expect(await deletedAt(ghost)).not.toBeNull();

    const { restored } = await restoreNode(fx.ctx, admin, { id: await deletedId('drafts') });
    expect(restored).toBe(4); // drafts, kept.md and the files a pending or deferred proposal waits on
    expect(await liveAt('drafts/kept.md')).toBe(1);
    expect(await deletedAt(waiting)).toBeNull();
    expect(await deletedAt(gated)).toBeNull();
    expect(await deletedAt(ghost)).not.toBeNull();
    expect(await liveAt('drafts/ghost.md')).toBe(0);
    await sound();
  });

  it('cuts one release for a folder restored inside a live skill, and none for a restored skill folder', async () => {
    await putFile(fx.ctx, fx.asA, {
      path: 'kits/forms/SKILL.md',
      body: skillMd('forms'),
      baseVersion: 0,
    });
    await write('kits/forms/scripts/fill.md');
    await deleteNode(fx.ctx, admin, { path: 'kits/forms/scripts' });
    const before = await releases('kits/forms');
    expect(before.at(-1)?.files).toEqual(['SKILL.md']);
    await restoreNode(fx.ctx, admin, { id: await deletedId('kits/forms/scripts') });
    const after = await releases('kits/forms');
    expect(after).toHaveLength(before.length + 1);
    expect(after.at(-1)?.files).toEqual(['SKILL.md', 'scripts/fill.md']);

    await deleteNode(fx.ctx, admin, { path: 'kits/forms' });
    const { node, restored } = await restoreNode(fx.ctx, admin, {
      id: await deletedId('kits/forms'),
    });
    expect(node.kind).toBe('skill');
    expect(restored).toBe(4); // the skill, SKILL.md, scripts, scripts/fill.md
    expect(await releases('kits/forms')).toEqual(after);
    await sound();
  });

  it('records node.restore with the count and the delete time', async () => {
    await write('audited/a.md');
    await deleteNode(fx.ctx, fx.asA, { path: 'audited/a.md' });
    const id = await deletedId('audited/a.md');
    const [row] = await fx.admin.execute<{ deleted_at: Date }>(
      sql`select deleted_at from nodes where id = ${id}`,
    );
    const caller = { ...fx.asA, requestId: crypto.randomUUID() };
    await restoreNode(fx.ctx, caller, { id });
    const events = await fx.admin.execute<{
      action: string;
      resource_kind: string;
      resource_id: string;
      detail: Record<string, unknown>;
    }>(
      sql`select action, resource_kind, resource_id, detail from audit_events where request_id = ${caller.requestId}`,
    );
    expect(events.map((event) => ({ ...event }))).toEqual([
      {
        action: 'node.restore',
        resource_kind: 'file',
        resource_id: id,
        detail: { count: 1, deletedAt: new Date(row?.deleted_at as Date).toISOString() },
      },
    ]);
  });

  it('restores all the same when the chunk queue is down', async () => {
    await write('queue-down/a.md');
    await deleteNode(fx.ctx, fx.asA, { path: 'queue-down/a.md' });
    const id = await deletedId('queue-down/a.md');
    const queue = fx.ctx.queue;
    fx.ctx.queue = {
      send: async () => {
        throw new Error('queue is down');
      },
      insert: async () => {
        throw new Error('queue is down');
      },
    } as unknown as Ctx['queue'];
    try {
      expect((await restoreNode(fx.ctx, fx.asA, { id })).restored).toBe(1);
    } finally {
      fx.ctx.queue = queue;
    }
    expect(await liveAt('queue-down/a.md')).toBe(1);
  });

  it('keeps the SQL window and DELETED_KEEP_DAYS together', () => {
    const text = readFileSync(new URL('../../db/sql/104-deleted.sql', import.meta.url), 'utf8');
    expect(DELETED_KEEP_DAYS).toBe(30);
    // deleted_nodes, restore_batch, purge_deleted
    expect(text.match(/interval '30 days'/g)?.length).toBeGreaterThanOrEqual(3);
    expect(text).not.toMatch(/interval '(?!30 days|1 microsecond)[^']*'/);
  });
});
