// DEV-33779: the two queues of the message board's summaries.
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  JOB_PAYLOADS,
  type MessageSummaryJob,
  messageSummaryJob,
  messageSummaryKey,
  messageSummaryTickJob,
  QUEUE_OPTIONS,
  QUEUE_POLICIES,
  QUEUES,
} from '../src/index.ts';

const workspaceId = randomUUID();
const id = randomUUID();
const since = '2026-12-25T10:30:00.123456Z';
const CASES: [job: MessageSummaryJob, key: string][] = [
  [{ workspaceId, talkId: id }, id],
  [{ workspaceId, jobId: id }, id],
  [{ workspaceId, personId: id, since, talkIds: [randomUUID()] }, `${id}:${since}`],
];

it('takes a talk, a job or a visit of one reader, and nothing else', () => {
  expect(JOB_PAYLOADS[QUEUES.messageSummary]).toBe(messageSummaryJob);
  for (const [job] of CASES) {
    expect(messageSummaryJob.parse(job)).toEqual(job);
    for (const wrong of [
      { ...job, text: 'Round only the total' },
      { ...job, workspaceId: 'acme' },
      { workspaceId },
    ]) {
      expect(() => messageSummaryJob.parse(wrong)).toThrow();
    }
  }
  const visit = { workspaceId, personId: id, since, talkIds: [id] };
  for (const wrong of [
    { talkIds: [] },
    { talkIds: Array.from({ length: 41 }, () => id) },
    { talkIds: ['Invoices'] },
    { since: 'this morning' },
  ]) {
    expect(() => messageSummaryJob.parse({ ...visit, ...wrong })).toThrow();
  }
  expect(() => messageSummaryJob.parse({ workspaceId, talkId: id, jobId: id })).toThrow();
});

it('the minute has no payload', () => {
  expect(JOB_PAYLOADS[QUEUES.messageSummaryTick]).toBe(messageSummaryTickJob);
  expect(messageSummaryTickJob.parse({})).toEqual({});
  expect(() => messageSummaryTickJob.parse({ workspaceId })).toThrow();
});

it('one job waits for a talk, for a job and for a visit', () => {
  for (const [job, key] of CASES) expect(messageSummaryKey(job)).toBe(key);
  expect(QUEUE_POLICIES[QUEUES.messageSummary]).toBe('short');
  expect(QUEUE_POLICIES[QUEUES.messageSummaryTick]).toBe('exclusive');
});

it('each has 15 minutes, two retries and one day of history', () => {
  for (const queue of [QUEUES.messageSummaryTick, QUEUES.messageSummary]) {
    expect(QUEUE_OPTIONS[queue]).toEqual({
      retryLimit: 2,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 900,
      deleteAfterSeconds: 86_400,
    });
  }
});
