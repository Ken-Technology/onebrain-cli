// The job list only. Each job has its own test file, which the task that fills the job owns.
import { QUEUES } from '@onebrain/core';
import { expect, it } from 'vitest';
import { jobs } from '../src/jobs/index.ts';

it('has one handler per queue', () => {
  expect(Object.keys(jobs).sort()).toEqual(Object.values(QUEUES).sort());
});
