import { createHash } from 'node:crypto';
import { log, type PgBoss, QUEUES, type QueueName, type WorkOptions } from '@onebrain/core';

// What makes a reader fetch (JOB_PICKUP=notify, DEV-35560): an insert's NOTIFY, the half-second look
// for jobs that are due, and the end of a batch that took its queue's interval. With
// JOB_PICKUP=poll none of this runs, and pg-boss polls every queue by itself (startWorkers).

/**
 * What starts a job of each queue with JOB_PICKUP=notify. A queue added to QUEUES does not compile
 * until it has a line here (test/queue-pickup.test.ts holds the list too).
 *
 * `notify`: its insert sends a NOTIFY and a reader fetches at once, about 14 ms later.
 *
 * `look`: its insert sends none, and the half-second look starts it. memory-verify: a save queues
 * its chunk job and its check together, and the check compares by the vector the chunk job stores,
 * or embeds the text itself when there is none yet (packages/domain/src/verify/memory.ts). Started
 * at once beside the chunk job it always paid for a second embedding; at the half second it had,
 * the vector is there more often than before.
 *
 * `soon`: its insert sends a NOTIFY too, and the readers fetch SOON_MS later. message-check: the
 * messages a workspace sends in that time share one job and one call to the model, and three jobs of
 * a workspace work at once (MESSAGE_CHECKS_AT_ONCE). Started at once, the first three messages of a
 * burst take those three alone and the next ones wait a second for one to end: 20 messages 100 ms
 * apart then cost 7 calls for 5 or 6 (test/message-check-speed.test.ts). Until DEV-38898 pg-boss
 * polled it every half second to that end: 28,800 statements an hour from readers with nothing to do.
 *
 * `poll`: pg-boss polls it by itself in either mode, at its interval (workOptions), and its inserts
 * send no NOTIFY: the timing from before DEV-35560, exactly. key-revoke deletes what was derived from
 * a workspace's content (deleteSearchData), and erasure removes a term from what a workspace holds.
 * Both wait for the transactions that were open at the request by themselves (DEV-37742, DEV-37744),
 * so neither counts on starting late any more, and either could be `notify`.
 *
 * `poll` is for a job that deletes or hides what a request may still write which began before
 * the job's trigger and saw the state from before it, where no lock or check at the write makes one
 * wait for the other. `look` is not enough for it: the look starts a 2-second queue's job within
 * half a second.
 */
export const PICKUP: Record<QueueName, 'notify' | 'soon' | 'look' | 'poll'> = {
  [QUEUES.chunk]: 'notify',
  [QUEUES.rebuildIndex]: 'notify',
  [QUEUES.auditAnchor]: 'notify',
  [QUEUES.keyRevoke]: 'poll',
  [QUEUES.purgeDeleted]: 'notify',
  [QUEUES.originalsSweep]: 'notify',
  [QUEUES.activityRollup]: 'notify',
  [QUEUES.loopTick]: 'notify',
  [QUEUES.loopBatch]: 'notify',
  [QUEUES.loopExtract]: 'notify',
  [QUEUES.loopMerge]: 'notify',
  [QUEUES.loopPropose]: 'notify',
  [QUEUES.loopRun]: 'notify',
  [QUEUES.memoryVerify]: 'look',
  [QUEUES.usageRollup]: 'notify',
  [QUEUES.dreamTick]: 'notify',
  [QUEUES.dreamFolder]: 'notify',
  [QUEUES.qualityJudge]: 'notify',
  [QUEUES.qualityRollup]: 'notify',
  [QUEUES.erasure]: 'poll',
  [QUEUES.digestEmail]: 'notify',
  [QUEUES.chunkContext]: 'notify',
  [QUEUES.loopSettle]: 'notify',
  [QUEUES.recompress]: 'notify',
  [QUEUES.verifierCalibrate]: 'notify',
  [QUEUES.workspaceDelete]: 'notify',
  [QUEUES.transcriptsSweep]: 'notify',
  [QUEUES.transcriptsMove]: 'notify',
  [QUEUES.transcriptExpire]: 'notify',
  [QUEUES.loopSummarize]: 'notify',
  [QUEUES.memoryCounts]: 'notify',
  [QUEUES.folderProfiles]: 'notify',
  [QUEUES.loopSource]: 'notify',
  [QUEUES.accessCheck]: 'notify',
  [QUEUES.messageCheck]: 'soon',
  [QUEUES.messageCheckBoard]: 'notify',
  [QUEUES.messageCheckOlder]: 'notify',
  [QUEUES.accessApply]: 'notify',
  [QUEUES.messageSummaryTick]: 'notify',
  [QUEUES.messageSummary]: 'notify',
  // Every minute, what the worker's own listener did not hear (wakes.ts): it names no row and
  // follows no write, so nothing counts on when in its minute it starts.
  [QUEUES.messageWake]: 'notify',
  // Every minute, and the next run does what one left: nothing counts on when in its minute it starts.
  [QUEUES.wordsSettle]: 'notify',
};

const NAMES = Object.values(QUEUES);
const picked = (how: (typeof PICKUP)[QueueName]) => NAMES.filter((name) => PICKUP[name] === how);
/** The queues pg-boss polls by itself in either mode, and whose inserts send no NOTIFY. */
export const POLLED: ReadonlySet<QueueName> = new Set(picked('poll'));
const SOON: ReadonlySet<string> = new Set(picked('soon'));
const NOTIFIED = [...picked('notify'), ...SOON];
/** The queues a look may start: all but the polled ones. */
const WOKEN = NAMES.filter((name) => !POLLED.has(name));

/**
 * How long a reader sleeps when nothing wakes it, in seconds: pg-boss's own poll, the last resort
 * behind the wakes. All readers take it at the same moment, which fills the pool's ten connections
 * for as long as it keeps an idle one (createQueue), so it is rare.
 */
const BACKSTOP_SECONDS = 300;
/**
 * How long after an insert's NOTIFY the readers of a `soon` queue fetch, in milliseconds. At 150 a
 * burst of 3 messages cost 2.0 calls to the model, where polling made 1.7 to 2.0 and 200 makes 1.3.
 * At 250 a check started 64 ms later on average than with polling, at 200 it is 42 (DEV-38898).
 */
const SOON_MS = 200;
/** How often the worker asks which queues hold a job that is due (wakeDue), in milliseconds. */
const DUE_LOOK_MS = 500;
/** A look that is out for longer is slow: until one answers in time, every queue is polled. */
const LOOK_SLOW_MS = 1_000;
/** A look with no answer for this long counts as failed, as on a connection that went silent. */
const LOOK_LOST_MS = 5_000;
/** A LISTEN that is not up by then counts as failed too, while it goes on trying. */
const LISTEN_LATE_MS = 10_000;

const list = (names: readonly string[]) => `array[${names.map((name) => `'${name}'`).join(', ')}]`;

/**
 * The queues with a job a reader could take now, as pg-boss's fetch decides it: waiting or failed
 * into retry, not blocked, its time come. One probe a queue and state of pg-boss's own index
 * (name, state, blocked, start_after), whatever waits: `order by start_after limit 1` leaves
 * Postgres no cheaper plan than that index. Asked with a plain `exists` it read the whole job
 * table for each queue once 50,000 jobs were due: 798 ms a look, against 0.5 ms.
 */
const dueIn = (state: 'created' | 'retry') => `
  (select true from pgboss.job j
    where j.name = q.name and j.state = '${state}' and not j.blocked
      and j.start_after <= pgboss.job_now()
    order by j.start_after limit 1)`;
export const DUE_QUEUES = `select q.name from unnest(${list(WOKEN)}) q(name)
  where ${dueIn('created')} or ${dueIn('retry')}`;

/**
 * Calls `wake` for each queue that holds a job due now: one statement for all queues. It finds what
 * sent no NOTIFY: a failed job whose retry time came, a job sent for later, the rest of a backlog,
 * a save's check (`look` in PICKUP), and whatever arrived while the worker could not listen.
 */
export async function wakeDue(
  boss: Pick<PgBoss, 'getDb'>,
  wake: (queue: QueueName) => void,
): Promise<void> {
  const { rows } = await boss.getDb().executeSql(DUE_QUEUES);
  for (const { name } of rows as { name: QueueName }[]) wake(name);
}

/**
 * Has the inserts into NOTIFIED send a NOTIFY, or with `poll` none. pg-boss keeps that with each
 * queue, and every process that sends jobs reads it again once a minute. So the worker's setting is
 * the only one: the API follows it without a restart.
 */
export async function setNotify(boss: PgBoss, pickup: 'notify' | 'poll'): Promise<void> {
  const on = pickup === 'notify' ? `(name = any (${list(NOTIFIED)}))` : 'false';
  await boss.getDb().executeSql(`update pgboss.queue set notify = ${on} where notify <> ${on}`);
}

/** pg-boss's channel for its schema (notifyChannelSql in its plans.js). A NOTIFY carries its queue's name. */
const CHANNEL = `pgboss_${createHash('sha224').update('pgboss').digest('hex').slice(0, 24)}`;

/**
 * Listens on a connection of its own until the returned function is called, and tries again for as
 * long as it cannot. pg-boss's own switch (useListenNotify) gives up for good when its first LISTEN
 * fails; its `listen` below reconnects one that was up, and checks it every 10 seconds. Each change
 * between listening and not is logged once, without the connection's error text. While the worker
 * cannot listen, the look starts every job at the pace of polling.
 */
function listenForJobs(boss: PgBoss, wake: (queue: string) => void): () => void {
  let closed = false;
  let listening: boolean | undefined;
  let tries = 0;
  let timer: NodeJS.Timeout | undefined;
  let close: (() => Promise<void>) | undefined;
  const say = (now: boolean) => {
    if (closed || listening === now) return;
    listening = now;
    if (now) log.info('The worker listens for new jobs');
    else log.warn('The worker cannot listen for new jobs: it looks for them every half second');
  };
  const db = boss.getDb();
  // pg-boss tells of a lost listener only by an `error` on the database object it was asked from,
  // like any other connection's. Asked from this one, the errors here are the listener's alone.
  const own = Object.create(db, {
    emit: {
      value: (event: string, error: unknown) => {
        say(false);
        return (db as unknown as { emit(event: string, error: unknown): boolean }).emit(
          event,
          error,
        );
      },
    },
  }) as typeof db;
  const attempt = async () => {
    try {
      const handle = await own.listen?.(CHANNEL, wake, () => say(true));
      close = handle?.close;
      if (closed) await close?.();
    } catch {
      say(false);
      if (closed) return;
      timer = setTimeout(attempt, Math.min(30_000, 1_000 * 2 ** tries));
      tries += 1;
    }
  };
  void attempt();
  const late = setTimeout(() => {
    if (!listening) say(false);
  }, LISTEN_LATE_MS);
  late.unref();
  return () => {
    closed = true;
    clearTimeout(timer);
    clearTimeout(late);
    void close?.();
  };
}

export type Wakes = {
  /** Told that a queue's readers start; answers what boss.work is given on top of its own options. */
  reads(queue: QueueName): Pick<WorkOptions, 'pollingIntervalSeconds'>;
  /** Told when a reader takes a batch; the function it answers, when that batch ended. */
  took(queue: QueueName): () => void;
  /** Starts the listening and the look. Both end when `boss` has stopped. */
  start(): void;
};

/**
 * Wakes the readers of `boss`. A reader fetches when a job is inserted (NOTIFY), or SOON_MS later for
 * a `soon` queue, when the look finds its queue with a job that is due, and at once after a batch
 * that took its queue's interval or longer. The look wakes a queue only once that interval has passed
 * since its readers last began to fetch (`options`, workOptions). So a job that was not just inserted starts as soon as it did
 * with polling, and a backlog drains at the pace it had. While a look fails, gets no answer, or
 * takes over a second, every queue is woken at its interval instead: that is polling, as with
 * JOB_PICKUP=poll. A look is asked one at a time, so without that a look of 4.5 seconds woke a
 * half-second queue once in 4.5 seconds, and 8 jobs took 29 seconds for 3.6.
 */
export function wakeReaders(boss: PgBoss, options: Record<QueueName, WorkOptions>): Wakes {
  // pg-boss's own interval is 2 seconds.
  const every = (queue: QueueName) => (options[queue].pollingIntervalSeconds ?? 2) * 1_000;
  /**
   * When each queue's readers last began to fetch, as pg-boss counts its interval too: from the
   * fetch's start and not its answer, or a slow database would drain a backlog at half its pace.
   * Read on the clock that never goes back.
   */
  const last = new Map<QueueName, number>();
  /** Has a queue's readers fetch now, or right after the batch they work on. */
  const fetchNow = (queue: string, at = performance.now()) => {
    last.set(queue as QueueName, at);
    for (const reader of boss.getWipData()) {
      if (reader.name === queue) boss.notifyWorker(reader.id);
    }
  };
  /** `at` is when the look began: its answers come at uneven times, and half a look is room enough. */
  const wake = (queue: QueueName, at: number) => {
    if (at - (last.get(queue) ?? 0) >= every(queue) - DUE_LOOK_MS / 2) fetchNow(queue, at);
  };
  const wakeAll = (at: number) => {
    for (const queue of WOKEN) wake(queue, at);
  };

  let askedAt: number | null = null;
  /**
   * How the looks go: `slow` once one was out for over a second, `lost` once one failed or had no
   * answer for five. Either lasts until a look answers within the second, and is said once.
   */
  let looks: 'in time' | 'slow' | 'lost' = 'in time';
  /** pg-boss closes its connections a moment before it says that it has stopped. */
  const closed = () => (boss.getDb() as { opened?: boolean }).opened === false;
  const slow = () => {
    if (looks !== 'in time') return;
    looks = 'slow';
    log.warn('A look for due jobs takes over a second: every queue is read at its interval');
  };
  /** A look without an answer: said once, not twice a second while the database is away. */
  const lost = (name: string) => {
    if (looks !== 'lost') log.error('Could not look for due jobs', { name });
    looks = 'lost';
  };
  const look = () => {
    if (closed()) return;
    const now = performance.now();
    if (askedAt !== null && now - askedAt > LOOK_LOST_MS) lost('NoAnswer');
    else if (askedAt !== null && now - askedAt > LOOK_SLOW_MS) slow();
    // Polling, at every look's time, for as long as the looks themselves are of no use.
    if (looks !== 'in time') wakeAll(now);
    // A slow database gets one look at a time.
    if (askedAt !== null) return;
    askedAt = now;
    wakeDue(boss, (queue) => wake(queue, now))
      .then(
        () => {
          if (performance.now() - now <= LOOK_SLOW_MS) looks = 'in time';
          else if (!closed()) {
            slow();
            looks = 'slow'; // it answered, so it is lost no longer
          }
        },
        (error: unknown) => {
          if (closed()) return;
          lost((error as Error).name);
          wakeAll(now);
        },
      )
      .finally(() => {
        askedAt = null;
      });
  };

  return {
    reads(queue) {
      last.set(queue, performance.now());
      return POLLED.has(queue) ? {} : { pollingIntervalSeconds: BACKSTOP_SECONDS };
    },
    took(queue) {
      const began = last.get(queue) ?? performance.now();
      return () => {
        // pg-boss fetches again without a pause after a fetch and work that took the interval, give
        // or take 100 ms. With the backstop as its interval it would sleep, the next job of a backlog
        // waiting.
        if (!POLLED.has(queue) && performance.now() - began > every(queue) - 100) fetchNow(queue);
      };
    },
    start() {
      /** The `soon` queues whose readers are about to fetch: what is inserted until then goes with it. */
      const soon = new Map<string, NodeJS.Timeout>();
      const inserted = (queue: string) => {
        if (!SOON.has(queue)) return fetchNow(queue);
        if (soon.has(queue)) return;
        const fetchSoon = () => {
          soon.delete(queue);
          fetchNow(queue);
        };
        soon.set(queue, setTimeout(fetchSoon, SOON_MS));
      };
      const hush = listenForJobs(boss, inserted);
      const looking = setInterval(look, DUE_LOOK_MS);
      looking.unref();
      boss.once('stopped', () => {
        clearInterval(looking);
        for (const timer of soon.values()) clearTimeout(timer);
        hush();
      });
    },
  };
}
