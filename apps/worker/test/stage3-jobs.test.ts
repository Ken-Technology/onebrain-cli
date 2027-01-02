// The originals-sweep job: registered, and strict about its payload.
import { QUEUES } from '@onebrain/core';
import { expect, it } from 'vitest';
import { jobs } from '../src/jobs/index.ts';
import { stubDeps } from './helpers.ts';

it.each([QUEUES.originalsSweep])(
  '%s takes the empty payload its schedule sends and refuses any other',
  async (queue) => {
    await expect(jobs[queue](stubDeps(), {})).resolves.toBeUndefined();
    await expect(jobs[queue](stubDeps(), null)).rejects.toThrow(/expected object/i);
    await expect(jobs[queue](stubDeps(), { workspaceId: 'x' })).rejects.toThrow(
      /unrecognized key/i,
    );
  },
);
