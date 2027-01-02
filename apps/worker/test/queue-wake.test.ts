// What makes a reader fetch (DEV-35560), on a real pg-boss: an insert's NOTIFY, the half-second
// look for jobs that are due, and the end of a batch that took the queue's interval. The tests count
// fetches and looks among the statements the worker sends. What they time has a bound the other way
// round (a pace that must not get faster), or one 40 times the usual wait (a retry).
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { insertJobs, QUEUES, type QueueName, sendJob } from '@onebrain/core';
import { enqueueChunk } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { costOf } from '../../../packages/domain/test/helpers.ts';
import { DUE_QUEUES, POLLED, wakeDue } from '../src/pickup.ts';
import type { JobHandler } from '../src/work.ts';
import {
  admin,
  backlogOfChecks,
  database,
  fetched,
  folderJob,
  isLook,
  memoryJob,
  open,
  QUEUE_NAMES,
  sender,
  states,
  until,
  work,
} from './queue-wake-fixture.ts';

/** The looks sent between the first fetch of `queue` and its `nth`. */
function looksBetween(sent: string[], queue: QueueName, nth: number): number {
  const fetches = sent.flatMap((text, i) => (fetched(text) === queue ? [i] : []));
  return sent.slice(fetches[0], fetches[nth - 1]).filter(isLook).length;
}

it('fetches nothing while no job arrives, and looks for due jobs with one statement', async () => {
  const sent = await work();
  await sleep(300); // the readers' first fetches have come back
  const from = sent.length;
  await sleep(3_000);
  const quiet = sent.slice(from);
  // Before, each of the 49 readers fetched every 2 seconds or every half second: 118 in 3 seconds.
  // The polled queues still do (PICKUP): the one reader each of key-revoke and erasure, 1 or 2.
  const fetches = quiet.map(fetched).filter((name) => QUEUE_NAMES.has(name ?? ''));
  expect(fetches.filter((name) => !POLLED.has(name as QueueName))).toEqual([]);
  // message-check's four readers were 24 of them until DEV-38898, with no message to check.
  expect(POLLED.has(QUEUES.messageCheck)).toBe(false);
  expect(fetches.length).toBeLessThanOrEqual(2 * POLLED.size);
  expect(quiet.filter(isLook).length).toBeGreaterThanOrEqual(2);
});

it('starts a job when it is inserted, before the next look for due jobs', async () => {
  let ran = 0;
  const sent = await work({
    [QUEUES.dreamFolder]: async () => {
      ran += 1;
    },
  });
  let byInsert = 0;
  for (let i = 0; i < 10; i += 1) {
    await sleep(70 + ((i * 130) % 500)); // at another moment of the half second each time
    const from = sent.length;
    await sendJob(sender, QUEUES.dreamFolder, folderJob());
    await until(() => ran === i + 1);
    const before = sent.slice(from);
    const fetch = before.findIndex((text) => fetched(text) === QUEUES.dreamFolder);
    // Without the NOTIFY only a look wakes the reader, so one always comes before its fetch.
    if (!before.slice(0, fetch).some(isLook)) byInsert += 1;
  }
  // A look may fall in between by chance, on a busy machine half the time. Without the NOTIFY it
  // is none of the ten.
  expect(byInsert).toBeGreaterThanOrEqual(3);
});

it('works a backlog at the pace it had: one fetch each half second, and none to spare', async () => {
  // 8 jobs for a queue read one job at a time, and 100 for the chunk queue, read 20 at a time.
  // Both were read every half second. Only their insert sends a NOTIFY, before the worker is there.
  await backlogOfChecks(8);
  for (let i = 0; i < 100; i += 1)
    await enqueueChunk({ queue: sender }, memoryJob(), { bulk: true });
  const ran: number[] = [];
  const sent = await work({
    [QUEUES.memoryVerify]: async () => {
      ran.push(Date.now());
    },
  });
  // A reader that waited for its own look would take one job a minute.
  await until(async () =>
    [...(await states(QUEUES.memoryVerify)), ...(await states(QUEUES.chunk))].every(
      (job) => job.state === 'completed',
    ),
  );
  await sleep(700); // one more look passes
  const fetches = (name: QueueName) => sent.filter((text) => fetched(text) === name).length;
  // The reader's first fetch takes one job, each look wakes it for the next: seven looks.
  expect((ran.at(-1) as number) - (ran[0] as number)).toBeGreaterThanOrEqual(6 * 250);
  expect(fetches(QUEUES.memoryVerify)).toBeGreaterThanOrEqual(8);
  expect(fetches(QUEUES.memoryVerify)).toBeLessThanOrEqual(10);
  // Five full fetches of 20.
  expect(fetches(QUEUES.chunk)).toBeGreaterThanOrEqual(5);
  expect(fetches(QUEUES.chunk)).toBeLessThanOrEqual(7);
});

it('keeps the half second between two chunk batches with CHUNK_SETS false', async () => {
  // The way back from the chunk sets (work.ts): no fetch at once after a full batch. pg-boss's own
  // wait is not asked for here, so the look holds the pace: 160 jobs are eight batches, and each
  // but the first is fetched when a look wakes the reader.
  for (let i = 0; i < 160; i += 1)
    await enqueueChunk({ queue: sender }, memoryJob(), { bulk: true });
  let batches = 0;
  const chunk: JobHandler = async () => {};
  chunk.batch = () => {
    batches += 1;
    return async () => {};
  };
  const sent = await work({ [QUEUES.chunk]: chunk }, { settings: { CHUNK_SETS: 'false' } });
  await until(() => batches === 8);
  // Looks, not milliseconds: seven lie between the first fetch and the eighth. Fetched at once
  // after each full batch, the eight follow each other within one look. Four leaves room for a
  // machine so busy that a fetch takes the half second by itself and the next follows at once.
  expect(looksBetween(sent, QUEUES.chunk, 8)).toBeGreaterThanOrEqual(4);
});

it.each([0, 300])(
  'wakes the reader of a backlog at every look, not at every other, with fetches %i ms slower',
  async (ms) => {
    await backlogOfChecks(8);
    let ran = 0;
    const handlers = {
      [QUEUES.memoryVerify]: async () => {
        ran += 1;
      },
    };
    const sent = await work(handlers, { opened: await open('answers', ms) });
    await until(() => ran === 8);
    // Looks, not milliseconds: seven of them lie between the first job's fetch and the eighth's.
    const isFetch = (text: string) => fetched(text) === QUEUES.memoryVerify;
    const looks = sent.slice(sent.findIndex(isFetch), sent.findLastIndex(isFetch)).filter(isLook);
    expect(looks.length).toBeLessThanOrEqual(11);
    // A fetch that takes the interval by itself is followed by the next at once, as with polling.
    if (ms === 0) expect(looks.length).toBeGreaterThanOrEqual(7);
  },
);

it('wakes a queue that was read every 2 seconds no more often than that', async () => {
  await insertJobs(
    sender,
    QUEUES.dreamFolder,
    Array.from({ length: 3 }, () => ({ payload: folderJob() })),
  );
  let ran = 0;
  const sent = await work({
    [QUEUES.dreamFolder]: async () => {
      ran += 1;
    },
  });
  await until(() => ran === 3);
  // The reader's first fetch, then the look two seconds after it, and the one two seconds later:
  // eight looks, four to a fetch. Woken at every look it would be two. Counted and not timed, so a
  // first fetch that is slow on a busy machine changes nothing.
  expect(looksBetween(sent, QUEUES.dreamFolder, 3)).toBeGreaterThanOrEqual(4);
});

it('fetches again at once after a job that took the interval, and not after a short one', async () => {
  // Three jobs for each queue, there before the worker is: no NOTIFY reaches it, and its look
  // finds nothing here. memory-verify was read every half second, and its job takes that long.
  for (let i = 0; i < 3; i += 1) {
    const job = { workspaceId: randomUUID(), memoryId: randomUUID() };
    await sendJob(sender, QUEUES.memoryVerify, job, { singletonKey: job.memoryId });
    await sendJob(sender, QUEUES.dreamFolder, folderJob());
  }
  let [slow, short] = [0, 0];
  await work(
    {
      [QUEUES.memoryVerify]: async () => {
        await sleep(500);
        slow += 1;
      },
      [QUEUES.dreamFolder]: async () => {
        short += 1;
      },
    },
    { look: 'blind' },
  );
  // A reader that slept after its job would take the next one five minutes later.
  await until(() => slow === 3, 20_000);
  expect(short).toBe(1); // the next one is the look's to start, 2 seconds later
});

it('starts a failed job again when its retry is due, and a job sent for later at its time', async () => {
  let runs = 0;
  let later = 0;
  await work({
    [QUEUES.dreamFolder]: async () => {
      runs += 1;
      if (runs === 1) throw new Error('once');
    },
    [QUEUES.memoryVerify]: async () => {
      later += 1;
    },
  });
  // Neither sends a NOTIFY when its time comes, and a reader looks by itself only once a minute.
  // The retry is due after 1 second (the queues' own delay is 30 to 60), the other job after 2.
  await sender.send(QUEUES.dreamFolder, folderJob(), { retryDelay: 1, retryBackoff: false });
  await sender.send(
    QUEUES.memoryVerify,
    { workspaceId: randomUUID(), memoryId: randomUUID() },
    { singletonKey: randomUUID(), startAfter: 2 },
  );
  await until(() => runs === 2 && later === 1, 25_000);
  await until(async () =>
    [...(await states(QUEUES.dreamFolder)), ...(await states(QUEUES.memoryVerify))].every(
      (job) => job.state === 'completed',
    ),
  );
  for (const name of [QUEUES.dreamFolder, QUEUES.memoryVerify]) {
    const [job] = await states(name);
    expect(job?.late).toBeGreaterThanOrEqual(0);
    expect(job?.late).toBeLessThan(20); // half a second as a rule
  }
});

it('finds the queues with a job that is due and no other, and reads past no job that waits', async () => {
  const { boss } = await open();
  await sendJob(sender, QUEUES.dreamFolder, folderJob()); // due
  await sender.send(QUEUES.loopRun, { workspaceId: randomUUID() }, { startAfter: 3_600 }); // later
  await sendJob(sender, QUEUES.loopTick, {}); // being worked on
  await sendJob(sender, QUEUES.usageRollup, {}); // failed, its retry is not due
  const check = { workspaceId: randomUUID() }; // due, as when its NOTIFY was lost
  await sendJob(sender, QUEUES.messageCheck, check, { singletonKey: check.workspaceId });
  await sendJob(sender, QUEUES.keyRevoke, check); // due, and its reader looks by itself (POLLED)
  await sendJob(sender, QUEUES.erasure, { ...check, erasureId: randomUUID() }); // the same
  expect(await boss.fetch(QUEUES.loopTick)).toHaveLength(1);
  const [failing] = await boss.fetch(QUEUES.usageRollup);
  await boss.fail(QUEUES.usageRollup, failing?.id as string);
  const woken: string[] = [];
  await wakeDue(boss, (queue) => woken.push(queue));
  expect(woken.sort()).toEqual([QUEUES.dreamFolder, QUEUES.messageCheck].sort());

  // 3,000 chunk jobs that are due and 3,000 that wait for a later time, as after an endpoint
  // failed every one of them: the look probes the index once a queue and state, and reads past
  // no job. A plan that reads the job table for each queue reads it 40 times.
  const many = (startAfter?: number) =>
    Array.from({ length: 3_000 }, () => ({
      data: memoryJob(),
      singletonKey: randomUUID(),
      ...(startAfter ? { startAfter } : {}),
    }));
  await sender.insert(QUEUES.chunk, many());
  await sender.insert(QUEUES.chunk, many(3_600));
  await admin.execute(sql`analyze pgboss.job_common`);
  const worker = database.connect('worker');
  const cost = await worker.transaction((tx) => costOf(tx, DUE_QUEUES));
  expect(cost.pages).toBeLessThan(600); // 2 probes for each of 40 queues: some 200
  expect(cost.rows).toBeLessThan(600);
});
