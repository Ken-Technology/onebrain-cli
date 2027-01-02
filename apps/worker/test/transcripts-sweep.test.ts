// Task 19 (cloud, DEV-20381): the transcripts-sweep job as the worker runs it: strict about its
// payload, nothing on a worker with no transcripts store, and an old orphan goes.
import { randomUUID } from 'node:crypto';
import { createMemoryObjectClient, createObjectFileStore, loadEnv, QUEUES } from '@onebrain/core';
import { createTestDatabase } from '@onebrain/db/testing';
import { LocalKeyStore, type WorkerDeps } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { transcriptKey } from '../../../packages/domain/src/transcripts/shared.ts';
import { jobs } from '../src/jobs/index.ts';
import { stubDeps } from './helpers.ts';

const handle = jobs[QUEUES.transcriptsSweep];

it('takes the empty payload its schedule sends, refuses any other, and sweeps nothing without a store', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  // stubDeps has no transcripts store and no database: a query would throw.
  await expect(handle(stubDeps(), {})).resolves.toBeUndefined();
  await expect(handle(stubDeps(), null)).rejects.toThrow(/expected object/i);
  await expect(handle(stubDeps(), { workspaceId: 'x' })).rejects.toThrow(/unrecognized key/i);
});

it('deletes an object no row names once it is a day old', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const database = await createTestDatabase();
  try {
    const admin = database.connect('admin');
    const transcripts = createObjectFileStore(createMemoryObjectClient(), 'transcripts');
    const deps: WorkerDeps = {
      db: database.connect('worker'),
      keys: new LocalKeyStore('/unused'),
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
    const blob = randomUUID();
    await admin.execute(sql`
      insert into source_items (id, workspace_id, kind, content_hash, content_blob, content_bytes)
      values (${randomUUID()}, ${workspaceId}, 'session', 'hash-live', ${blob}, 1)`);
    const live = transcriptKey(workspaceId, blob);
    const orphan = transcriptKey(workspaceId, randomUUID());
    await transcripts.put(live, Buffer.from('x'));
    await transcripts.put(orphan, Buffer.from('x'));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);

    await handle(deps, {});

    vi.useRealTimers();
    expect(await transcripts.get(live)).not.toBeNull();
    expect(await transcripts.get(orphan)).toBeNull();
  } finally {
    vi.useRealTimers();
    await database.drop();
  }
}, 120_000);
