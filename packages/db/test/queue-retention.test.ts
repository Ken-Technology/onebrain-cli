import { createQueue, installQueues, QUEUES } from '@onebrain/core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Db } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

// The queues that keep a finished job one day: a job per memory, per window, per merge, per
// session summary, per stored source, per access check, per message to a teammate's agent and per
// summary on the message board, per ten minutes of older messages, the hourly chunk-context, the every-minute recompress,
// transcripts-move, message-check-board, message-summary-tick, message-wake and
// words-settle and the memory-counts job, every 5 minutes.
// pg-boss keeps every other queue's seven days.
const ONE_DAY = [
  'access-apply',
  'access-check',
  'chunk',
  'chunk-context',
  'loop-batch',
  'loop-extract',
  'loop-merge',
  'loop-propose',
  'loop-run',
  'loop-settle',
  'loop-source',
  'loop-summarize',
  'loop-tick',
  'memory-counts',
  'memory-verify',
  'message-check',
  'message-check-board',
  'message-check-older',
  'message-summary',
  'message-summary-tick',
  'message-wake',
  'recompress',
  'transcripts-move',
  'words-settle',
];

let database: TestDatabase;
let admin: Db;
beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
});
afterAll(() => database?.drop());

const kept = async () =>
  (await admin.$client`select name, deletion_seconds from pgboss.queue order by name`).map(
    (row) => ({ ...row }),
  );
const expected = Object.values(QUEUES)
  .sort()
  .map((name) => ({ name, deletion_seconds: ONE_DAY.includes(name) ? 86_400 : 604_800 }));

it('keeps a finished job of the busy queues one day and of the others seven, also on a queue made before', async () => {
  expect(await kept()).toEqual(expected);

  // A queue made before this change has pg-boss's seven days; the migrate step of the next deploy
  // (installQueues) sets the day.
  await admin.$client`update pgboss.queue set deletion_seconds = 604800`;
  await installQueues(database.url);
  expect(await kept()).toEqual(expected);

  // A job takes its queue's number when it is sent: pg-boss deletes it by the job's own.
  const sender = createQueue(database.appUrl);
  await sender.start();
  try {
    await sender.send(QUEUES.loopTick, {});
    await sender.send(QUEUES.keyRevoke, { workspaceId: '00000000-0000-4000-8000-000000000000' });
  } finally {
    await sender.stop({ graceful: false });
  }
  const jobs = await admin.$client`
    select name, deletion_seconds from pgboss.job order by name`;
  expect(jobs.map((row) => ({ ...row }))).toEqual([
    { name: 'key-revoke', deletion_seconds: 604_800 },
    { name: 'loop-tick', deletion_seconds: 86_400 },
  ]);
});
