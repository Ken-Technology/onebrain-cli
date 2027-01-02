// Task 16 owns this file: the audit-anchor job handler.
import { createMemoryObjectClient, QUEUES } from '@onebrain/core';
import type { Db } from '@onebrain/db';
import { expect, it } from 'vitest';
import { jobs } from '../src/jobs/index.ts';
import { ID, stubDeps } from './helpers.ts';

const handle = jobs[QUEUES.auditAnchor];

it('accepts the empty payload the daily schedule sends, and nothing else', async () => {
  await expect(handle(stubDeps(), {})).resolves.toBeUndefined();
  await expect(handle(stubDeps(), null)).rejects.toThrow();
  await expect(handle(stubDeps(), { workspaceId: 'x' })).rejects.toThrow();
});

it('writes one anchor object when the server has an anchors store and no AUDIT_ANCHOR_FILE', async () => {
  const anchors = createMemoryObjectClient();
  const head = { workspace_id: ID, seq: '7', hash: 'a'.repeat(64) };
  const db = { execute: async () => [head] } as unknown as Db;
  await handle({ ...stubDeps(), db, anchors }, {});
  const names: string[] = [];
  for await (const object of anchors.list('')) names.push(object.name);
  expect(names).toHaveLength(1);
  expect(names[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z\.jsonl$/);
  const body = new TextDecoder().decode((await anchors.get(names[0] as string)) ?? undefined);
  expect(JSON.parse(body)).toEqual({
    at: expect.any(String),
    workspaceId: ID,
    seq: 7,
    hash: 'a'.repeat(64),
  });
});
