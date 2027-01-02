// Task 18 (cloud, DEV-20381): the transcripts-move job as the worker runs it: strict about its
// payload, nothing on a worker with no transcripts store, and a started move moves a body.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryObjectClient, createObjectFileStore, loadEnv, QUEUES } from '@onebrain/core';
import { createTestDatabase } from '@onebrain/db/testing';
import {
  createWorkspaceKey,
  encryptField,
  LocalKeyStore,
  transcriptKey,
  type WorkerDeps,
} from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { jobs } from '../src/jobs/index.ts';
import { stubDeps } from './helpers.ts';

const handle = jobs[QUEUES.transcriptsMove];

it('takes the empty payload its schedule sends, refuses any other, and moves nothing without a store', async () => {
  // stubDeps has no transcripts store and no database: a query would throw.
  await expect(handle(stubDeps(), {})).resolves.toBeUndefined();
  await expect(handle(stubDeps(), null)).rejects.toThrow(/expected object/i);
  await expect(handle(stubDeps(), { workspaceId: 'x' })).rejects.toThrow(/unrecognized key/i);
});

it('moves a stored session once an operator started the move', async () => {
  const database = await createTestDatabase();
  try {
    const admin = database.connect('admin');
    const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
    writeFileSync(kekFile, randomBytes(32).toString('base64'));
    const transcripts = createObjectFileStore(createMemoryObjectClient(), 'transcripts');
    const deps: WorkerDeps = {
      db: database.connect('worker'),
      keys: new LocalKeyStore(kekFile),
      env: loadEnv({}),
      transcripts,
    };
    const [org] = await admin.execute<{ id: string }>(
      sql`insert into organizations (name, region) values ('Test', 'eu') returning id`,
    );
    const [ws] = await admin.execute<{ id: string }>(
      sql`insert into workspaces (organization_id, name, slug) values (${org?.id}, 'kenso', 'kenso') returning id`,
    );
    const workspaceId = ws?.id as string;
    await admin.transaction((tx) => createWorkspaceKey(tx, deps, workspaceId));
    const id = randomUUID();
    const sealed = await admin.transaction(async (tx) =>
      Buffer.from(
        await encryptField(tx, deps, workspaceId, 'source_items.content_enc', id, 'A session.'),
      ),
    );
    await admin.execute(sql`
      insert into source_items (id, workspace_id, kind, content_enc, content_hash)
      values (${id}, ${workspaceId}, 'session', ${sealed}, ${`hash-${id}`})`);
    await admin.execute(sql`select transcripts_move_start()`);

    await handle(deps, {});

    const [row] = await admin.execute<{ enc: Buffer | null; blob: string | null }>(
      sql`select content_enc as enc, content_blob as blob from source_items where id = ${id}`,
    );
    expect(row?.enc).toBeNull();
    const object = await transcripts.get(transcriptKey(workspaceId, row?.blob as string));
    expect(Buffer.from(object as Uint8Array).equals(sealed)).toBe(true);
  } finally {
    await database.drop();
  }
}, 120_000);
