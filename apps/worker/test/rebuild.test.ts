// Task 12 owns this file. The rebuild and the sweep are tested in packages/domain/test/chunks.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { LocalKeyStore } from '@onebrain/domain';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { handle as chunk } from '../src/jobs/chunk.ts';
import { handle, sweepMarks } from '../src/jobs/rebuild.ts';
import type { JobDeps } from '../src/work.ts';
import { ID, stubDeps } from './helpers.ts';

let database: TestDatabase;
let deps: JobDeps;
beforeAll(async () => {
  database = await createTestDatabase();
  const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  deps = {
    db: database.connect('worker'),
    keys: new LocalKeyStore(kekFile),
    env: loadEnv({ EMBEDDINGS: 'fake' }),
    queue: stubDeps().queue,
  };
});
afterAll(() => database?.drop());

it('refuses any payload but a workspace id, a forced rebuild, a re-embed or the sweep', async () => {
  await expect(handle(stubDeps(), { workspaceId: ID, extra: 1 })).rejects.toMatchObject({
    name: 'ZodError',
  });
  await expect(handle(stubDeps(), { workspaceId: ID, force: false })).rejects.toMatchObject({
    name: 'ZodError',
  });
  await expect(handle(stubDeps(), { sweep: false })).rejects.toMatchObject({ name: 'ZodError' });
  await expect(handle(stubDeps(), {})).rejects.toMatchObject({ name: 'ZodError' });
});

it('rebuilds an unknown workspace as nothing, and sweeps an empty database', async () => {
  await expect(handle(deps, { workspaceId: randomUUID() })).resolves.toBeUndefined();
  await expect(handle(deps, { workspaceId: randomUUID(), force: true })).resolves.toBeUndefined();
  await expect(handle(deps, { sweep: true })).resolves.toBeUndefined();
});

it('keeps the marks of a clean sweep for the next, until a chunk job fails', async () => {
  await handle(deps, { sweep: true });
  const first = { ...sweepMarks };
  const mark = expect.any(String);
  expect(first).toEqual({ owners: mark, day: mark, fills: mark });
  await handle(deps, { sweep: true });
  expect(sweepMarks.owners).not.toBe(first.owners);

  // A job that ends well, here for an owner that is not there, leaves them alone.
  const job = { workspaceId: randomUUID(), ownerKind: 'memory', ownerId: randomUUID(), bulk: true };
  const kept = { ...sweepMarks };
  await chunk(deps, job);
  expect(sweepMarks).toEqual(kept);

  // The owner of one that fails may be from before the mark (a file restored hours after it was
  // written): the next sweep looks at the whole day again, and finds it.
  const down = { transaction: () => Promise.reject(new Error('down')) } as unknown as JobDeps['db'];
  await expect(chunk({ ...deps, db: down }, job)).rejects.toThrow('down');
  expect(sweepMarks).toEqual({ day: kept.day, fills: kept.fills });
});
