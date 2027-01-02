// Web wiring, Stage 3 (web 68): what happens to an original after its upload. A workspace's
// originals are counted for its quota by workspace_original_bytes, and the daily originals-sweep
// job deletes from the originals directory every stored value no file_blobs row points at any
// more: a purged file's and a deleted workspace's. On a database with no file_blobs row it
// deletes nothing and logs an error (packages/db/sql/105-originals-sweep.sql,
// packages/domain/src/originals/sweep.ts). The first part is HTTP and SQL only, so it runs in
// process and against the built image; the second reaches the store through the stack's own
// context, so it runs in process only. No step waits a day: a sweep is given a clock 25 hours ahead.
import { createHash } from 'node:crypto';
import { loadEnv, QUEUES } from '@onebrain/core';
import { closeDb, createDb } from '@onebrain/db';
import { LocalKeyStore, type SweepReport, sweepOriginals } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PDF } from '../../../../packages/domain/test/originals/bytes.ts';
import { jobs } from '../../../worker/src/jobs/index.ts';
import { type Reply, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

const purgeDeleted = jobs[QUEUES.purgeDeleted];

const onImage = Boolean(process.env.ONEBRAIN_ACCEPTANCE_API_URL);
const q = encodeURIComponent;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const A_DAY_ON = () => new Date(Date.now() + 25 * 60 * 60 * 1000);

describe('91. Originals nobody points at leave the disk, and a workspace counts what it holds (web 68)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let kenso = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a } = await setupKenso(stack));
    kenso = (await stack.adminSql`select id from workspaces where slug = 'kenso'`)[0]?.id;
  });
  afterAll(() => stack?.stop());
  afterEach(() => vi.restoreAllMocks());

  const upload = async (
    token: string,
    input: { path: string; baseVersion?: number; bytes?: Uint8Array; workspace?: string },
  ): Promise<Reply> => {
    const form = new FormData();
    form.append('path', input.path);
    form.append('baseVersion', String(input.baseVersion ?? 0));
    form.append('body', 'Quarterly plan');
    form.append(
      'file',
      new File([input.bytes ?? PDF], 'upload', { type: 'application/octet-stream' }),
    );
    const response = await fetch(
      `${stack.url}/v1/workspaces/${input.workspace ?? 'kenso'}/files/original`,
      { method: 'PUT', headers: { Authorization: `Bearer ${token}` }, body: form },
    );
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
  const uploaded = async (token: string, path: string, workspace = 'kenso') => {
    const put = await upload(token, { path, workspace });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
  };
  /** The download, read as bytes: rest() in helpers.ts reads text. */
  const download = async (token: string, path: string) => {
    const response = await fetch(
      `${stack.url}/v1/workspaces/kenso/files/original?path=${q(path)}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) };
  };
  const downloads = async (path: string) => {
    const reply = await download(a, path);
    expect(reply.status).toBe(200);
    expect(sha(reply.bytes)).toBe(sha(PDF));
  };
  /** The store key of the first original of the file at `path`, in the workspace with this slug. */
  const keyOf = async (path: string, slug = 'kenso') =>
    (
      await stack.adminSql`
        select b.store_key from file_blobs b
          join nodes n on n.id = b.node_id join workspaces w on w.id = b.workspace_id
         where n.path = ${path} and w.slug = ${slug} order by b.version limit 1`
    )[0]?.store_key as string;
  /** workspace_original_bytes as the API asks it: onebrain_app, in a transaction of workspace kenso. */
  const usedBytes = async () => {
    const db = createDb(stack.appUrl, { max: 1 });
    try {
      return await db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.workspace_id', ${kenso}, true)`);
        const [row] = await tx.execute<{ bytes: string }>(
          sql`select workspace_original_bytes() as bytes`,
        );
        return Number(row?.bytes);
      });
    } finally {
      await closeDb(db);
    }
  };

  describe('in process and on the built image', () => {
    it('the quota number follows the routes: an upload counts once, through an edit, a restore and a delete', async () => {
      const path = 'notes/quota.pdf';
      expect(await usedBytes()).toBe(0);
      await uploaded(a, path);
      expect(await usedBytes()).toBe(PDF.length);

      const edited = await rest(stack, a).put('files', {
        path,
        body: 'Quarterly plan, edited by hand',
        baseVersion: 1,
      });
      expect(edited.status, JSON.stringify(edited.body)).toBe(200);
      const restored = await rest(stack, a).post('files/restore', { path, version: 1 });
      expect(restored.status, JSON.stringify(restored.body)).toBe(200);
      // The restore's row shares the first row's bytes: two rows, one stored value.
      const rows = await stack.adminSql`
        select b.store_key from file_blobs b join nodes n on n.id = b.node_id where n.path = ${path}`;
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map((row) => row.store_key)).size).toBe(1);
      expect(await usedBytes()).toBe(PDF.length);

      // A deleted file's bytes stay on disk until its purge, so they still count.
      expect((await rest(stack, a).del(`nodes?path=${q(path)}`)).status).toBe(204);
      expect(await usedBytes()).toBe(PDF.length);
    });

    it('the worker may ask which keys have a row and whether any row exists; the API role may ask neither', async () => {
      const key = await keyOf('notes/quota.pdf');
      expect(key).toMatch(/^[0-9a-f-]{36}\/[0-9a-f-]{36}$/);
      const made = `${kenso}/00000000-0000-4000-8000-000000000000`;
      const known = sql`select originals_known(${`{${made},${key}}`}::text[]) as key`;
      const exist = sql`select originals_exist() as present`;

      const worker = createDb(stack.workerUrl, { max: 1 });
      try {
        // Outside any workspace transaction, as the sweep asks.
        expect(await worker.execute<{ key: string }>(known)).toEqual([{ key }]);
        expect(await worker.execute<{ present: boolean }>(exist)).toEqual([{ present: true }]);
        await expect(worker.execute(sql`select workspace_original_bytes()`)).rejects.toMatchObject({
          cause: { code: '42501' },
        });
      } finally {
        await closeDb(worker);
      }
      const app = createDb(stack.appUrl, { max: 1 });
      try {
        await expect(app.execute(known)).rejects.toMatchObject({ cause: { code: '42501' } });
        await expect(app.execute(exist)).rejects.toMatchObject({ cause: { code: '42501' } });
      } finally {
        await closeDb(app);
      }
    });

    it('the originals-sweep job runs in the worker and leaves a live original where it is', async () => {
      await uploaded(a, 'notes/kept.pdf');
      await stack.runQueue(QUEUES.originalsSweep);
      await downloads('notes/kept.pdf');
    });
  });

  describe.skipIf(onImage)('in process, where the test reaches the store', () => {
    const store = () => {
      const files = stack.ctx?.files;
      if (!files) throw new Error('The stack has no originals store');
      return files;
    };
    const listed = async (prefix = '') => {
      const keys: string[] = [];
      for await (const entry of store().list(prefix)) keys.push(entry.key);
      return keys;
    };
    /** One sweep a day ahead, as onebrain_worker. */
    const sweep = async (): Promise<SweepReport | null> => {
      const db = createDb(stack.workerUrl, { max: 1 });
      try {
        return await sweepOriginals({ db, files: store() }, A_DAY_ON());
      } finally {
        await closeDb(db);
      }
    };
    /** The purge-deleted job as the worker runs it: onebrain_worker, the empty payload. */
    const runPurge = async () => {
      const db = createDb(stack.workerUrl, { max: 1 });
      try {
        await purgeDeleted({ db, keys: new LocalKeyStore('/unused'), env: loadEnv({}) }, {});
      } finally {
        await closeDb(db);
      }
    };

    it("a purged file's bytes are gone after the purge and one sweep; a live file still downloads and the audit log verifies", async () => {
      await uploaded(a, 'notes/old.pdf');
      await uploaded(a, 'notes/live.pdf');
      const old = await keyOf('notes/old.pdf');
      expect((await rest(stack, a).del(`nodes?path=${q('notes/old.pdf')}`)).status).toBe(204);

      // Deleted, not yet purged: the row is there, so the bytes stay.
      expect(await sweep()).toMatchObject({ deleted: 0, refused: null });
      expect(await store().get(old)).not.toBeNull();

      await stack.adminSql`update nodes set deleted_at = now() - interval '31 days'
                            where path = 'notes/old.pdf'`;
      // The audit head is anchored first: the purge deletes rows and only adds audit events.
      await stack.anchor();
      await runPurge();
      expect(await stack.adminSql`select 1 from file_blobs where store_key = ${old}`).toHaveLength(
        0,
      );
      // The purge takes rows only: the bytes wait for the sweep.
      expect(await store().get(old)).not.toBeNull();

      expect(await sweep()).toMatchObject({ deleted: 1, failed: 0, refused: null });
      expect(await store().get(old)).toBeNull();
      await downloads('notes/live.pdf');
      const verified = await rest(stack, admin).get('audit/verify');
      expect(verified.status).toBe(200);
      expect(verified.body.status).toBe('ok');
      // The sweep recorded nothing: bookkeeping of the worker, like the purge's cascade.
      const events = await rest(stack, admin).get('audit?limit=100');
      expect(events.status).toBe(200);
      const actions = events.body.data.map((event: { action: string }) => event.action);
      expect(actions).toContain('node.purge');
      expect(actions.filter((action: string) => /sweep/.test(action))).toEqual([]);
    });

    it("a deleted workspace's directory is emptied, and another workspace keeps its originals", async () => {
      const created = await runCli(stack, ['admin', 'workspace', 'create', 'other'], {
        token: admin,
      });
      if (created.code !== 0) throw new Error(created.stderr);
      const other = (await stack.adminSql`select id from workspaces where slug = 'other'`)[0]?.id;
      await uploaded(admin, 'notes/gone.pdf', 'other');
      const gone = await keyOf('notes/gone.pdf', 'other');
      expect(await listed(`${other}/`)).toEqual([gone]);

      // 202, and the worker's workspace-delete job removes the rows (DEV-17155).
      expect((await rest(stack, admin).del('/v1/workspaces/other')).status).toBe(202);
      await stack.runJobs();
      expect(await stack.adminSql`select 1 from file_blobs where store_key = ${gone}`).toHaveLength(
        0,
      );
      expect(await listed(`${other}/`)).toEqual([gone]);

      expect(await sweep()).toMatchObject({ deleted: 1, refused: null });
      expect(await listed(`${other}/`)).toEqual([]);
      await downloads('notes/live.pdf');
    });

    it('the job logs its counts in one line, and no key', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      await stack.runQueue(QUEUES.originalsSweep);
      const lines = log.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('Originals'));
      expect(lines).toHaveLength(1);
      const { time: _time, ...line } = JSON.parse(lines[0] as string);
      expect(line).toEqual({
        level: 'info',
        message: 'Originals swept',
        seen: expect.any(Number),
        young: expect.any(Number),
        kept: expect.any(Number),
        deleted: 0, // every file here was written a moment ago
        skipped: 0,
        failed: 0,
        pruned: 0,
        refused: null,
      });
      expect(line.seen).toBeGreaterThanOrEqual(1);
      expect(line.young).toBe(line.seen);
      expect(lines[0]).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    });

    // Last: it ends workspace kenso, and with it the last file_blobs row of this database.
    it('a database with no file_blobs row loses no stored original: the sweep deletes nothing and logs one error', async () => {
      const live = await keyOf('notes/live.pdf');
      // 202, and the worker's workspace-delete job removes the rows (DEV-17155).
      expect((await rest(stack, admin).del('/v1/workspaces/kenso')).status).toBe(202);
      await stack.runJobs();
      expect(await stack.adminSql`select 1 from file_blobs`).toHaveLength(0);
      const stored = await listed();
      expect(stored).toContain(live);

      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const report = await sweep();
      expect(report).toMatchObject({
        seen: stored.length,
        kept: 0,
        deleted: 0,
        refused: 'no_rows',
      });
      expect(await listed()).toEqual(stored);
      expect(error.mock.calls).toHaveLength(1);
      const { time: _time, ...line } = JSON.parse(String(error.mock.calls[0]?.[0]));
      expect(line).toEqual({
        level: 'error',
        message: 'The originals sweep deleted nothing',
        reason: 'no_rows',
        stored: stored.length,
        orphans: stored.length,
      });
    });
  });
});
