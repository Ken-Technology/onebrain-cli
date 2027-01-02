// Task 21 (cloud, DEV-20381): the transcript-expire job as the worker runs it: strict about its
// payload, nothing at all where TRANSCRIPT_RETENTION is off, and a due body removed where it is on.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv, QUEUES } from '@onebrain/core';
import { createTestDatabase } from '@onebrain/db/testing';
import { createWorkspaceKey, encryptField, LocalKeyStore, type WorkerDeps } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { jobs } from '../src/jobs/index.ts';
import { stubDeps } from './helpers.ts';

const handle = jobs[QUEUES.transcriptExpire];

it('takes the empty payload its schedule sends, refuses any other, and does nothing while the switch is off', async () => {
  // stubDeps has TRANSCRIPT_RETENTION off and no database: a query would throw.
  await expect(handle(stubDeps(), {})).resolves.toBeUndefined();
  await expect(handle(stubDeps(), null)).rejects.toThrow(/expected object/i);
  await expect(handle(stubDeps(), { workspaceId: 'x' })).rejects.toThrow(/unrecognized key/i);
});

it('removes a due body where TRANSCRIPT_RETENTION is on', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const database = await createTestDatabase();
  try {
    const admin = database.connect('admin');
    const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
    writeFileSync(kekFile, randomBytes(32).toString('base64'));
    const deps: WorkerDeps = {
      db: database.connect('worker'),
      keys: new LocalKeyStore(kekFile),
      env: loadEnv({ TRANSCRIPT_RETENTION: 'on' }),
    };
    const [org] = await admin.execute<{ id: string }>(
      sql`insert into organizations (name, region) values ('Test', 'eu') returning id`,
    );
    const [ws] = await admin.execute<{ id: string }>(sql`
      insert into workspaces (organization_id, name, slug, transcript_expire_started_at)
      values (${org?.id}, 'kenso', 'kenso', now() - interval '40 days') returning id`);
    const workspaceId = ws?.id as string;
    await admin.transaction((tx) => createWorkspaceKey(tx, deps, workspaceId));
    const id = randomUUID();
    const body = await admin.transaction(async (tx) =>
      Buffer.from(
        await encryptField(tx, deps, workspaceId, 'source_items.content_enc', id, 'A session.'),
      ),
    );
    // The loop is off here (no loop_settings row): the body goes at its keep time.
    await admin.execute(sql`
      insert into source_items (id, workspace_id, kind, content_enc, content_hash, occurred_at, created_at)
      values (${id}, ${workspaceId}, 'session', ${body}, ${`hash-${id}`},
              now() - interval '200 days', now() - interval '200 days')`);

    await handle(deps, {});

    // A raw query reads timestamptz as text.
    const [row] = await admin.execute<{ enc: Buffer | null; removed: string | null }>(sql`
      select content_enc as enc, content_removed_at as removed from source_items where id = ${id}`);
    expect(row?.enc).toBeNull();
    expect(row?.removed).toEqual(expect.any(String));
  } finally {
    await database.drop();
  }
}, 120_000);
