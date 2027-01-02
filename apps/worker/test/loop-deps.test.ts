import { createMemoryObjectClient, createObjectFileStore, loadEnv } from '@onebrain/core';
import { afterAll, expect, it } from 'vitest';
import { closeLoopDeps, getLoopDeps } from '../src/loop.ts';
import { stubDeps } from './helpers.ts';

// A loop URL nothing listens on: createDb connects on first query, and no test queries.
const env = loadEnv({
  DATABASE_LOOP_URL: 'postgres://onebrain_loop:unused@localhost:1/unused',
  EMBEDDINGS: 'fake',
});
afterAll(() => closeLoopDeps());

it("hands the loop the worker's transcripts store, and none when the worker has none", () => {
  const transcripts = createObjectFileStore(createMemoryObjectClient(), 'transcripts');
  expect(getLoopDeps({ ...stubDeps(), env, transcripts })?.transcripts).toBe(transcripts);
  expect(getLoopDeps({ ...stubDeps(), env })).not.toHaveProperty('transcripts');
});

it.each(['extractionScans', 'checkScans'] as const)(
  'keeps the times of the scans (%s) from one job to the next, and none after a restart',
  async (kind) => {
    const scans = () => getLoopDeps({ ...stubDeps(), env })?.[kind];
    scans()?.set('a workspace', 1);
    expect(scans()).toEqual(new Map([['a workspace', 1]]));
    await closeLoopDeps(); // the worker's shutdown
    expect(scans()).toEqual(new Map());
  },
);
