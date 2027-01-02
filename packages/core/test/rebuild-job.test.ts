import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { rebuildJob } from '../src/index.ts';

it('takes a re-embed payload of ids only, next to the rebuild and the sweep', () => {
  const workspaceId = randomUUID();
  expect(rebuildJob.parse({ workspaceId, reembed: true })).toEqual({ workspaceId, reembed: true });
  expect(rebuildJob.parse({ workspaceId })).toEqual({ workspaceId });
  expect(rebuildJob.parse({ sweep: true })).toEqual({ sweep: true });
  // The nightly sweep, which looks at every owner and chunk, not only the last day's.
  expect(rebuildJob.parse({ sweep: true, full: true })).toEqual({ sweep: true, full: true });
  expect(() => rebuildJob.parse({ sweep: true, full: false })).toThrow();
  expect(() => rebuildJob.parse({ workspaceId, reembed: false })).toThrow();
  expect(() => rebuildJob.parse({ workspaceId, reembed: true, model: 'x' })).toThrow();
});
