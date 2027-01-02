// A queue whose readers fetch a fifth of a second after an insert (`soon` in PICKUP, DEV-38898):
// message-check, on a real pg-boss as queue-wake.test.ts. No reader polls for it, and what is inserted
// within that time shares one job. Where a test says `blind`, the half-second look finds nothing, so
// only the insert's NOTIFY starts a job.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { QUEUES, sendJob } from '@onebrain/core';
import { expect, it, vi } from 'vitest';
import { fetched, type Opened, open, sender, states, until, work } from './queue-wake-fixture.ts';

const isFetch = (text: string) => fetched(text) === QUEUES.messageCheck;
const send = (workspaceId: string = randomUUID()) =>
  sendJob(sender, QUEUES.messageCheck, { workspaceId }, { singletonKey: workspaceId });

/** Waits until each of the four readers has fetched once: from then on it sleeps until it is woken. */
const asleep = ({ boss }: Opened) =>
  until(() => {
    const readers = boss.getWipData().filter(({ name }) => name === QUEUES.messageCheck);
    return readers.length === 4 && readers.every(({ lastFetchedOn }) => lastFetchedOn !== null);
  });

/** A worker that hears the NOTIFYs, each told to `heard` too. Answers when each check began, as it goes. */
async function listening(opened: Opened, heard = () => {}): Promise<number[]> {
  const began: number[] = [];
  const db = opened.boss.getDb();
  const listen = db.listen?.bind(db) as NonNullable<typeof db.listen>;
  let up = false;
  db.listen = (channel, wake, ready) =>
    listen(
      channel,
      (queue) => {
        wake(queue);
        heard();
      },
      () => {
        up = true;
        ready?.();
      },
    );
  const check = async () => {
    began.push(performance.now());
  };
  await work({ [QUEUES.messageCheck]: check }, { opened });
  await until(() => up);
  await asleep(opened);
  return began;
}

it('starts a check a fifth of a second after its insert, and not before', async () => {
  const began = await listening(await open('blind'));
  const waited: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    const at = performance.now();
    await send();
    // Nothing else starts it: a reader looks by itself once in five minutes.
    await until(() => began.length === i + 1);
    waited.push((began[i] as number) - at);
  }
  expect(Math.min(...waited)).toBeGreaterThanOrEqual(190); // a timer may ring a millisecond early
});

it('makes one job of what a workspace sends within a tenth of a second', async () => {
  const began = await listening(await open('blind'));
  let inTime = 0;
  for (let burst = 0; burst < 20 && inTime < 3; burst += 1) {
    const [workspaceId, before, at] = [randomUUID(), began.length, performance.now()];
    // 10 ms apart and none waits for the one before, so slow round trips do not add up. All at once
    // they would be one job also with a fetch at each insert.
    await Promise.all([0, 1, 2, 3, 4].map((i) => sleep(i * 10).then(() => send(workspaceId))));
    const took = performance.now() - at;
    await until(async () =>
      (await states(QUEUES.messageCheck)).every((job) => job.state === 'completed'),
    );
    // On a machine so busy that the five took longer, the first may have started before the last.
    if (took >= 150) continue;
    inTime += 1;
    expect(began.length - before).toBe(1);
  }
  expect(inTime).toBe(3);
});

it('starts a check whose NOTIFY never came: the look finds it', async () => {
  const opened = await open();
  opened.boss.getDb().listen = () => new Promise(() => {});
  let ran = 0;
  const check = async () => {
    ran += 1;
  };
  await work({ [QUEUES.messageCheck]: check }, { opened });
  await asleep(opened);
  await send();
  await until(() => ran === 1); // by itself a reader looks once in five minutes
});

it('fetches nothing for a check that was inserted as the worker stops, and fails at nothing', async () => {
  const opened = await open('blind');
  const { boss, sent } = opened;
  const errors: unknown[] = [];
  boss.on('error', (error) => errors.push(error));
  let from = 0;
  let stopped: Promise<void> | undefined;
  const began = await listening(opened, () => {
    from = sent.length;
    stopped = boss.stop();
  });
  await send();
  await until(() => stopped !== undefined);
  await stopped;
  const wakes = vi.spyOn(boss, 'getWipData'); // what a wake asks first
  await sleep(400);
  expect(wakes).not.toHaveBeenCalled();
  expect(sent.slice(from).filter(isFetch)).toEqual([]);
  expect([began, errors]).toEqual([[], []]);
  // It waits for the next worker.
  expect(await states(QUEUES.messageCheck)).toMatchObject([{ state: 'created' }]);
});
