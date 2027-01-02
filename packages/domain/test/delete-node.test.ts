// Task 30, fix I: a delete keeps search and skills in step. The deleted files' chunks go once the
// queued jobs run, and a skill the node sat in gets a release that no longer lists it. Task 38,
// fix B: a folder's cleanup is queued in bulk, 1,000 owners to an insert.
import { randomUUID } from 'node:crypto';
import {
  BULK_PRIORITY,
  type ChunkJob,
  type JobInserter,
  type PgBoss,
  QUEUES,
} from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { indexOwner } from '../src/chunks/index-owner.ts';
import { rebuildIndex } from '../src/chunks/rebuild.ts';
import { encryptField } from '../src/crypto/index.ts';
import { putFile } from '../src/files/put.ts';
import { remember } from '../src/memories/remember.ts';
import { getSkill } from '../src/skills/get.ts';
import { listSkills } from '../src/skills/list.ts';
import { deleteNode } from '../src/tree/delete.ts';
import type { Ctx } from '../src/types.ts';
import { type Fixture, setup } from './chunks/fixture.ts';
import { addAdmin } from './embeddings/helpers.ts';
import { skillMd } from './skills/fixture.ts';

let fx: Fixture;
const queued: ChunkJob[] = [];
beforeAll(async () => {
  fx = await setup();
  // Records what deleteNode and putFile queue, so the test can run it as the worker would.
  fx.ctx.queue = {
    send: async (_name: string, data: ChunkJob) => {
      queued.push(data);
      return 'job-id';
    },
    insert: async (_name: string, jobs: { data: ChunkJob }[]) => {
      queued.push(...jobs.map((job) => job.data));
      return null;
    },
  } as unknown as Ctx['queue'];
});
afterAll(() => fx?.close());

// A workspace admin, added once: a folder delete needs manage.
let admin: Promise<Caller> | undefined;
const asAdmin = () => {
  admin ??= addAdmin(fx);
  return admin;
};
const runJobs = async () => {
  for (let job = queued.shift(); job; job = queued.shift()) await indexOwner(fx.deps, job);
};
const write = (path: string, body: string) =>
  putFile(fx.ctx, fx.asA, { path, body, baseVersion: 0 });
const chunksAt = async (path: string) => {
  const [row] = await fx.admin.execute<{ n: number }>(sql`
    select count(*)::int as n from chunks c join nodes n on n.id = c.node_id where n.path = ${path}`);
  return row?.n;
};

describe('deleting a file', () => {
  it('drops its chunks once the queued jobs run', async () => {
    await write('notes/renewal.md', '# Acme\nRenewal is in March.');
    await write('notes/old/plan.md', '# Plan\nRenewal plan.');
    await runJobs();
    expect([await chunksAt('notes/renewal.md'), await chunksAt('notes/old/plan.md')]).toEqual([
      1, 1,
    ]);

    await deleteNode(fx.ctx, fx.asA, { path: 'notes/renewal.md' });
    expect(queued).toHaveLength(1);
    await runJobs();
    expect(await chunksAt('notes/renewal.md')).toBe(0);
    expect(await chunksAt('notes/old/plan.md')).toBe(1);
  });
});

describe('deleting a folder', () => {
  it('drops the chunks of the memories in it and below, and no rebuild or sweep brings them back', async () => {
    const admin = await asAdmin();
    await write('acme/overview.md', '# Acme\nRenewal is in March.');
    await write('acme/deals/q3.md', '# Q3\nRenewal deal.');
    await write('beta/notes.md', '# Beta\nKickoff.');
    const memory = async (text: string, folder: string) =>
      (await remember(fx.ctx, fx.asA, { text, folder })).memory.id;
    const top = await memory('Acme renews in March', 'acme');
    const below = await memory('The Q3 renewal deal closed', 'acme/deals');
    const kept = await memory('Beta renews in May', 'beta');
    await runJobs();
    const chunks = async () =>
      Promise.all([top, below, kept].map(async (id) => (await fx.chunksOf(id)).length));
    expect(await chunks()).toEqual([1, 1, 1]);

    await deleteNode(fx.ctx, admin, { path: 'acme' });
    const memoryJobs = queued.filter((job) => job.ownerKind === 'memory');
    expect(memoryJobs.map((job) => job.ownerId).sort()).toEqual([top, below].sort());
    await runJobs();
    expect(await chunks()).toEqual([0, 0, 1]);

    // A rebuild (after a restore, say) queues neither memory, and drops a chunk of one as an orphan.
    const [folder] = await fx.admin.execute<{ id: string }>(
      sql`select id from nodes where workspace_id = ${fx.kenso} and path = 'acme'`,
    );
    await fx.admin.execute(sql`
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      values (${fx.kenso}, 'memory', ${top}, ${folder?.id}, 0, '\\x00', to_tsvector('english', 'acme'))`);
    const rebuilt: ChunkJob[] = [];
    const queue = {
      insert: async (_name: string, jobs: { data: ChunkJob }[]) => {
        rebuilt.push(...jobs.map((job) => job.data));
      },
    } as unknown as JobInserter;
    await rebuildIndex({ db: fx.deps.db, queue }, fx.kenso);
    const rebuiltIds = rebuilt.map((job) => job.ownerId);
    expect([top, below, kept].map((id) => rebuiltIds.includes(id))).toEqual([false, false, true]);
    expect(await chunks()).toEqual([0, 0, 1]);

    // Nor does the sweep, once both are old enough for it.
    await fx.age('memories', top);
    await fx.age('memories', below);
    const unchunked = await fx.admin.execute<{ owner_id: string }>(
      sql`select owner_id from unchunked_owners()`,
    );
    const listed = unchunked.map((row) => row.owner_id);
    expect([top, below].filter((id) => listed.includes(id))).toEqual([]);
  });
});

describe('deleting a folder an import filled', () => {
  it('queues 2,500 memories and its files in 3 bulk inserts, behind a later ordinary write, and leaves no chunk or vector once they run', async () => {
    const admin = await asAdmin();
    for (const path of ['import/a.md', 'import/b.md', 'import/deep/c.md']) {
      await write(path, `# ${path}\nImported renewal notes.`);
    }
    await runJobs(); // the files' chunks and vectors
    const [folder] = await fx.admin.execute<{ id: string }>(
      sql`select id from nodes where workspace_id = ${fx.kenso} and path = 'import'`,
    );
    const folderId = folder?.id as string;
    // 2,500 memories in it, as an import leaves them, each with a chunk and a vector. One
    // ciphertext for every row, sealed for a row that does not exist: nothing here decrypts them
    // (the folder is deleted before any job reads one).
    const enc = (column: string, text: string) =>
      fx.admin.transaction(async (tx) =>
        Buffer.from(await encryptField(tx, fx.ctx, fx.kenso, column, randomUUID(), text)),
      );
    const textEnc = await enc('memories.text_enc', 'An imported renewal fact');
    const chunkEnc = await enc('chunks.text_enc', 'An imported renewal fact');
    await fx.admin.execute(sql`
      insert into memories (workspace_id, folder_node_id, text_enc, status, valid_from, author_principal_id, dedupe_key)
      select ${fx.kenso}, ${folderId}, ${textEnc}, 'unreviewed', now(), ${fx.a}, 'import-' || n
        from generate_series(1, 2500) n`);
    await fx.admin.execute(sql`
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select workspace_id, 'memory', id, folder_node_id, 0, ${chunkEnc}, to_tsvector('english', 'renewal')
        from memories where folder_node_id = ${folderId}`);
    await fx.admin.execute(sql`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
      select workspace_id, id, node_id, 'fake',
             ('[' || array_to_string(array_fill(0.5::real, array[1024]), ',') || ']')::halfvec
        from chunks where owner_kind = 'memory' and node_id = ${folderId}`);
    // The chunks and vectors of everything under import/, files included.
    const left = async () =>
      (
        await fx.admin.execute<{ chunks: number; vectors: number }>(sql`
          with under as (
            select id from nodes where workspace_id = ${fx.kenso}
              and (id = ${folderId} or ${folderId}::uuid = any(ancestors)))
          select (select count(*) from chunks where node_id in (select id from under))::int as chunks,
                 (select count(*) from chunk_embeddings where node_id in (select id from under))::int as vectors`)
      )[0];
    expect(await left()).toEqual({ chunks: 2503, vectors: 2503 });

    // As the API sends, counting the statements.
    const app = await fx.queue('app');
    const worker = await fx.queue('worker');
    const calls = { send: 0, insert: 0 };
    const ctx: Ctx = {
      ...fx.ctx,
      queue: {
        send: (...args: Parameters<PgBoss['send']>) => {
          calls.send += 1;
          return app.send(...args);
        },
        insert: (...args: Parameters<PgBoss['insert']>) => {
          calls.insert += 1;
          return app.insert(...args);
        },
      } as Ctx['queue'],
    };
    await deleteNode(ctx, admin, { path: 'import' });
    expect(calls).toEqual({ send: 0, insert: 3 });
    const deleted = await fx.waiting();
    expect(deleted).toHaveLength(2503);
    expect(deleted.every((job) => job.priority === BULK_PRIORITY && job.data.bulk)).toBe(true);

    // A write after the delete is fetched first.
    await putFile(ctx, fx.asA, { path: 'notes/after.md', body: 'Written after', baseVersion: 0 });
    const after = await fx.versionId('notes/after.md');
    // Fetched best first, as the worker fetches, 500 at a time and run 3 at once (the pool's size).
    const ran: string[] = [];
    for (;;) {
      const batch = await worker.fetch<ChunkJob>(QUEUES.chunk, { batchSize: 500 });
      if (batch.length === 0) break;
      for (let at = 0; at < batch.length; at += 3) {
        const some = batch.slice(at, at + 3);
        ran.push(...some.map((job) => job.data.ownerId));
        await Promise.all(some.map((job) => indexOwner(fx.deps, job.data)));
      }
      await worker.complete(
        QUEUES.chunk,
        batch.map((job) => job.id),
      );
    }
    expect(ran).toHaveLength(2504);
    expect(ran[0]).toBe(after);
    expect(await left()).toEqual({ chunks: 0, vectors: 0 });
  }, 180_000);
});

describe('deleting a file inside a skill', () => {
  it('records a release that no longer lists it', async () => {
    await write('skills/reply/SKILL.md', skillMd('reply'));
    await write('skills/reply/REFERENCE.md', '# Reference');
    const releases = async () =>
      fx.admin.execute<{ version: number; files: Record<string, string> }>(sql`
        select s.version, s.files from skill_versions s join nodes n on n.id = s.node_id
        where n.path = 'skills/reply' order by s.version`);
    const before = await releases();
    expect(Object.keys(before.at(-1)?.files ?? {}).sort()).toEqual(['REFERENCE.md', 'SKILL.md']);

    await deleteNode(fx.ctx, fx.asA, { path: 'skills/reply/REFERENCE.md' });
    const after = await releases();
    expect(after).toHaveLength(before.length + 1);
    expect(Object.keys(after.at(-1)?.files ?? {})).toEqual(['SKILL.md']);
  });
});

describe("deleting a skill's SKILL.md", () => {
  const names = async () => (await listSkills(fx.ctx, fx.asA)).data.map((s) => s.name);

  it('ends the skill, and a new SKILL.md makes it a skill again', async () => {
    await write('skills/gone/SKILL.md', skillMd('gone'));
    await write('skills/gone/REFERENCE.md', '# Reference');
    expect(await names()).toContain('gone');

    await deleteNode(fx.ctx, fx.asA, { path: 'skills/gone/SKILL.md' });
    expect(await names()).not.toContain('gone');
    await expect(getSkill(fx.ctx, fx.asA, { name: 'gone' })).rejects.toMatchObject({
      code: 'not_found',
    });
    // The folder is a plain folder again: the name is free and nothing pins a release for it.
    const [folder] = await fx.admin.execute<{ kind: string }>(
      sql`select kind from nodes where path = 'skills/gone' and deleted_at is null`,
    );
    expect(folder?.kind).toBe('folder');

    await write('skills/gone/SKILL.md', skillMd('gone'));
    expect(await names()).toContain('gone');
    const skill = await getSkill(fx.ctx, fx.asA, { name: 'gone' });
    expect(skill.files.map((f) => f.path)).toEqual(['REFERENCE.md', 'SKILL.md']);
  });
});
