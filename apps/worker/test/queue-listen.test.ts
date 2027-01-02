// A worker that cannot listen for new jobs, or whose look for due ones fails or is slow, still starts
// them at the pace of polling, keeps trying and says so; the two kinds of queue whose inserts wake
// nobody; and JOB_PICKUP=poll, which is the polling from before DEV-35560. On a real pg-boss, as
// queue-wake.test.ts.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createQueue, loadEnv, QUEUES, type QueueName, sendJob } from '@onebrain/core';
import { LocalKeyStore } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { PICKUP, POLLED, setNotify } from '../src/pickup.ts';
import { runBatch, workOptions } from '../src/work.ts';
import {
  admin,
  allFetched,
  backlogOfChecks,
  database,
  fetched,
  folderJob,
  isLook,
  memoryJob,
  open,
  QUEUE_NAMES,
  READERS,
  running,
  sender,
  timesOf,
  until,
  work,
} from './queue-wake-fixture.ts';

it.each(['fails', 'hangs'] as const)('polls at the old pace when the look %s', async (look) => {
  await backlogOfChecks(4);
  const opened = await open(look);
  // On a connection gone silent the LISTEN gets no answer either.
  if (look === 'hangs') opened.boss.getDb().listen = () => new Promise(() => {});
  const ran: number[] = [];
  const handlers = {
    [QUEUES.memoryVerify]: async () => {
      ran.push(Date.now());
    },
  };
  // A look that hangs is slow first, after a second, and lost after five: each said once.
  const lines = look === 'hangs' ? [SLOW, LOST, CANNOT] : [LOST, LISTENS];
  const said = await linesOf(async (heard) => {
    await work(handlers, { opened });
    // A reader nobody wakes would take the second job after five minutes.
    await until(
      () => ran.length === 4 && lines.every((line) => heard.some((one) => line.test(one))),
    );
    await sleep(1_200); // two more looks: nothing is said twice
  }, /listen|due jobs/);
  expect((ran.at(-1) as number) - (ran[0] as number)).toBeGreaterThanOrEqual(2 * 250);
  expect(said).toHaveLength(lines.length);
  for (const line of lines) expect(said.filter((one) => line.test(one))).toHaveLength(1);
});

it('polls at the old pace while a look takes over a second, says so once, and stops when one is in time', async () => {
  // Eight checks that wait before the worker is there, so only a look or a poll starts the next.
  // `lookMs` is how long each look takes: a look is asked one at a time, so before, a slow one woke
  // a half-second queue once a look, and 8 jobs took 29 seconds with looks of 4.5 for 3.6.
  let lookMs = 0;
  /** The looks that were sent with no delay and have answered. */
  let quick = 0;
  const drain = async (pickup: 'notify' | 'poll') => {
    await admin.execute(sql`delete from pgboss.job`);
    await backlogOfChecks(8);
    const opened = await open();
    const db = opened.boss.getDb();
    const send = db.executeSql.bind(db);
    db.executeSql = (text, values) => {
      if (!isLook(text)) return send(text, values);
      if (lookMs > 0) return sleep(lookMs).then(() => send(text, values));
      return send(text, values).finally(() => {
        quick += 1;
      });
    };
    const ran: number[] = [];
    const handlers = {
      [QUEUES.memoryVerify]: async () => {
        ran.push(Date.now());
      },
    };
    await work(handlers, { opened, pickup });
    await until(() => ran.length === 8, 120_000);
    return { opened, seconds: ((ran.at(-1) as number) - (ran[0] as number)) / 1_000 };
  };
  // The pace of polling, read in the same run: 3.5 seconds on a quiet machine.
  const polled = await drain('poll');
  await polled.opened.boss.stop({ graceful: false });
  lookMs = 3_000;
  let slow = { seconds: 0 } as Awaited<ReturnType<typeof drain>>;
  const said = await linesOf(async () => {
    slow = await drain('notify');
  }, /due jobs/);
  // One job a look of 3 seconds is 21 seconds.
  expect(slow.seconds).toBeLessThan(polled.seconds * 2.5 + 2);
  expect(said).toHaveLength(1);
  expect(said[0]).toMatch(SLOW);

  // Polling reads the idle queues too. Once a look answers in time again, only the polled ones are.
  const { sent } = slow.opened;
  const idle = () => {
    const from = sent.length;
    return sleep(2_500).then(() =>
      sent
        .slice(from)
        .map(fetched)
        .filter((name) => QUEUE_NAMES.has(name ?? '') && !POLLED.has(name as QueueName)),
    );
  };
  expect((await idle()).length).toBeGreaterThan(20); // some 60: 43 readers, most every 2 seconds
  lookMs = 0;
  // The look that is out still takes its 3 seconds. The next one is in time, and ends the polling.
  const before = quick;
  await until(() => quick > before);
  await sleep(300); // what that look's own round of polling woke has fetched
  expect(await idle()).toEqual([]);
}, 240_000);

it('says nothing of a look that falls into the shutdown', async () => {
  const opened = await open();
  const db = opened.boss.getDb() as unknown as { close(): Promise<void> };
  const close = db.close.bind(db);
  // pg-boss has closed its connections and has not said yet that it stopped: longer than a look here.
  db.close = async () => {
    await close();
    await sleep(1_200);
  };
  const said = await linesOf(async () => {
    await work({}, { opened });
    await opened.boss.stop();
  }, /due jobs/);
  expect(said).toEqual([]);
});

it("starts a save's check at the look, half a second after its chunk job at most, and polls nothing for it", async () => {
  let checked = 0;
  const sent = await work({
    [QUEUES.memoryVerify]: async () => {
      checked += 1;
    },
  });
  await sleep(300);
  const from = sent.length;
  await sleep(1_500);
  const isFetch = (text: string) => fetched(text) === QUEUES.memoryVerify;
  expect(sent.slice(from).filter(isFetch)).toEqual([]);
  let byInsert = 0;
  for (let i = 0; i < 8; i += 1) {
    await sleep(600 + ((i * 130) % 500)); // the interval since the last check has passed
    const at = sent.length;
    await backlogOfChecks(1);
    await until(() => checked === i + 1);
    const before = sent.slice(at);
    if (!before.slice(0, before.findIndex(isFetch)).some(isLook)) byInsert += 1;
  }
  expect(byInsert).toBeLessThanOrEqual(2); // a look may have been under way at the insert
});

/** Collects the worker's own lines about listening, or `about` more, while `run` goes on. */
async function linesOf(
  run: (said: string[]) => Promise<void>,
  about = /listen/,
): Promise<string[]> {
  const said: string[] = [];
  const keep = (line: unknown) => {
    if (about.test(String(line))) said.push(String(line));
  };
  const spies = [
    vi.spyOn(console, 'log').mockImplementation(keep),
    vi.spyOn(console, 'error').mockImplementation(keep),
  ];
  try {
    await run(said);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return said;
}
const CANNOT = /cannot listen for new jobs/;
const LOST = /Could not look for due jobs/;
const SLOW = /A look for due jobs takes over a second/;
const LISTENS = /listens for new jobs/;
/** Whether one of ten inserts starts its job before any look: only a NOTIFY does that. */
async function insertWakes(sent: string[]): Promise<boolean> {
  for (let i = 0; i < 10; i += 1) {
    await sleep(70 + ((i * 130) % 500));
    const from = sent.length;
    await sendJob(sender, QUEUES.dreamFolder, folderJob());
    const isFetch = (text: string) => fetched(text) === QUEUES.dreamFolder;
    await until(() => sent.slice(from).some(isFetch));
    const before = sent.slice(from);
    if (!before.slice(0, before.findIndex(isFetch)).some(isLook)) return true;
  }
  return false;
}

it('keeps trying when its first LISTEN fails, works meanwhile, and says each change once', async () => {
  const opened = await open();
  const db = opened.boss.getDb();
  const listen = db.listen?.bind(db);
  let refused = 0;
  db.listen = function (this: typeof db, ...args) {
    if (refused === 2) return (listen as NonNullable<typeof listen>)(...args);
    refused += 1;
    return Promise.reject(new Error('connect ECONNREFUSED 10.1.2.3:5432'));
  };
  let ran = 0;
  const handlers = {
    [QUEUES.dreamFolder]: async () => {
      ran += 1;
    },
  };
  const said = await linesOf(async (lines) => {
    const sent = await work(handlers, { opened });
    await sendJob(sender, QUEUES.dreamFolder, folderJob());
    await until(() => ran === 1);
    await until(() => lines.some((line) => LISTENS.test(line)));
    expect(await insertWakes(sent)).toBe(true);
  });
  expect(refused).toBe(2);
  expect(said).toHaveLength(2);
  expect(said[0]).toMatch(CANNOT);
  expect(said[1]).toMatch(LISTENS);
  expect(said.join()).not.toContain('10.1.2.3');
});

it('says so when its listening connection is lost, and when it is back', async () => {
  const said = await linesOf(async (lines) => {
    const sent = await work();
    await until(() => lines.some((line) => LISTENS.test(line)));
    const cut = await admin.execute(sql`
      select pg_terminate_backend(pid) from pg_stat_activity
       where datname = current_database() and query ~* '^listen "pgboss_'`);
    expect(cut).toHaveLength(1);
    await until(() => lines.length === 3);
    expect(await insertWakes(sent)).toBe(true);
  });
  expect(said).toHaveLength(3);
  expect(said[1]).toMatch(CANNOT);
  expect(said[2]).toMatch(LISTENS);
});

it('has the queues that start at their insert send a NOTIFY and no other, and with JOB_PICKUP=poll none', async () => {
  const { boss } = await open();
  const notifying = async () =>
    (await admin.execute<{ name: string }>(sql`select name from pgboss.queue where notify`)).map(
      (row) => row.name,
    );
  try {
    await setNotify(boss, 'poll');
    expect(await notifying()).toEqual([]);
  } finally {
    await setNotify(boss, 'notify');
  }
  // queue-pickup.test.ts names them: the polled ones and memory-verify.
  const silent = Object.values(QUEUES).filter((name) => ['poll', 'look'].includes(PICKUP[name]));
  expect(silent.length).toBeGreaterThanOrEqual(3);
  expect((await notifying()).sort()).toEqual(
    Object.values(QUEUES)
      .filter((name) => !silent.includes(name))
      .sort(),
  );
});

it.each([QUEUES.keyRevoke, QUEUES.erasure])(
  'polls %s every 2 seconds as before, and an insert brings no fetch of its own',
  async (queue) => {
    let ran = 0;
    const sent = await work({
      [queue]: async () => {
        ran += 1;
      },
    });
    const isFetch = (text: string) => fetched(text) === queue;
    const fetches = () => sent.filter(isFetch).length;
    // Three jobs, each sent 600 ms after a fetch of the reader's own. Started by its insert, or by
    // the look (which starts an idle queue's job within half a second), a job would be fetched
    // then, well before the 2 seconds are over. A reader nobody polls fetches nothing here at all.
    for (let job = 1; job <= 3; job += 1) {
      const before = fetches();
      await until(() => fetches() > before, 10_000);
      await sleep(600);
      const workspaceId = randomUUID();
      if (queue === QUEUES.erasure)
        await sendJob(sender, queue, { workspaceId, erasureId: randomUUID() });
      else await sendJob(sender, queue, { workspaceId });
      await until(() => ran === job, 10_000);
    }
    // When each fetch went out, not when the test saw it.
    const times = timesOf(sent);
    const at = sent.flatMap((text, i) => (isFetch(text) ? [times[i] as number] : []));
    const gaps = at.slice(1).map((time, i) => time - (at[i] as number));
    expect(gaps.length).toBeGreaterThanOrEqual(3);
    // A timer is late on a busy machine and never early; an empty fetch and a job of no work are short.
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(1_500);
  },
);

it('sends with JOB_PICKUP=poll what it sent before: each reader polls its queue, and no more', async () => {
  // The reference is startWorkers as it was before DEV-35560, reading beside the real one.
  const [was, now] = [await open(), await open()];
  const env = loadEnv({ EMBEDDINGS: 'fake' });
  const deps = { db: database.connect('worker'), keys: new LocalKeyStore('/unused'), env };
  const given = vi.spyOn(now.boss, 'work');
  const options = workOptions(env);
  for (const name of Object.values(QUEUES)) {
    await was.boss.work(name, { ...options[name], perJobResults: true }, (batch) =>
      runBatch({ ...deps, queue: was.boss }, name, async () => {}, batch),
    );
  }
  try {
    const said = await linesOf(async () => {
      await work({}, { opened: now, pickup: 'poll' });
    });
    expect(said).toEqual([]); // it does not even try to listen
    expect(given.mock.calls.map(([name, read]) => [name, read])).toEqual(
      Object.values(QUEUES).map((name) => [name, { ...options[name], perJobResults: true }]),
    );
    await allFetched(was.sent);
    const [a, b] = [was.sent.length, now.sent.length];
    await sleep(5_000); // some 200 fetches each
    // The rest is pg-boss's own housekeeping, which the two share out between them.
    const isFetch = (text: string) => QUEUE_NAMES.has(fetched(text) ?? '');
    const [before, after] = [was.sent.slice(a).filter(isFetch), now.sent.slice(b).filter(isFetch)];
    expect(now.sent.filter(isLook)).toEqual([]);
    expect(new Set(after)).toEqual(new Set(before));
    expect(new Set(after.map(fetched))).toEqual(QUEUE_NAMES);
    // Both wait on the same database, so a busy machine slows both. They did not start at the same
    // moment, so of two readers of a queue one may fetch once more in the same five seconds.
    expect(before.length).toBeGreaterThan(READERS);
    expect(Math.abs(after.length - before.length)).toBeLessThanOrEqual(READERS);

    // And no insert sends a NOTIFY any more.
    const api = createQueue(database.appUrl);
    api.on('error', () => {});
    running.push(api);
    await api.start();
    const db = api.getDb();
    const inserts: string[] = [];
    const send = db.executeSql.bind(db);
    db.executeSql = (text, values) => {
      inserts.push(text);
      return send(text, values);
    };
    await sendJob(api, QUEUES.chunk, memoryJob());
    expect(inserts.some((text) => /insert into/i.test(text))).toBe(true);
    expect(inserts.filter((text) => text.includes('pg_notify'))).toEqual([]);
  } finally {
    await setNotify(now.boss, 'notify');
  }
});
