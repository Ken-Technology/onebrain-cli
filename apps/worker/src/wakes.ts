import { setTimeout as sleep } from 'node:timers/promises';
import { log } from '@onebrain/core';
import { beginWakes, type WakeDeps, type WakeOptions, wakeWorkspaces } from '@onebrain/domain';

/**
 * Calls the wake webhooks of agents as soon as a message needs one (DEV-34829). A send leaves a row
 * and a NOTIFY with the workspace's id (packages/db/sql/435-agent-webhooks.sql): this hears it on a
 * database connection of its own and makes one pass for that workspace (beginWakes), so a call goes
 * out well within a second of the message. One pass at a time for a workspace: what comes meanwhile
 * makes one more pass after it. A pass decides and starts the calls and does not wait for them, so a
 * receiver that hangs holds no other address up: when the calls of an address are over, a try that
 * failed is made again when it is due, by a timer here, and a turn that ended lets the next pass
 * start the next in line and tell whoever has something to hear: one pass, however many addresses
 * ended meanwhile. A pass also says when a member of a pool can take a task again by time alone,
 * while a question waits for one (DEV-34831): one timer for a workspace comes back then.
 *
 * After an interruption the connection listens again by itself, and what came meanwhile was not
 * heard: each time it starts listening it looks for what waits. The job message-wake does the same
 * every minute, which is all a server gets whose DATABASE_WORKER_URL goes through a pooler that
 * passes no NOTIFY on.
 *
 * STOPPING (the code review of pull request 1049). stop() hears nothing more from its first line on,
 * tells every pass and lane that the worker stops, so none takes another call and a request that is
 * open is cut (WHEN THE WORKER STOPS in packages/domain/src/messages/wake.ts), and then waits for what
 * is still being written, WAKES_STOP_MS at most. A receiver that hangs, however many calls are due
 * for it, holds it up for none of that. A call that was cut comes back through its lease. The pools
 * stop with it (DEV-34831): the timer that comes back for one is cleared, and a pass that is moving
 * the questions of a pool on moves no further one (movePoolTasks), so many of them hold it up for
 * no longer than one takes.
 */

/**
 * The longest stop() takes. Whatever is still out then is left as it is: every row of it is under a
 * lease. The worker stops its queue beside this (stopBeside), and this is less than the seconds that
 * one has, so it adds nothing to the time a stop of the worker may take (STOPPED_MS in index.ts).
 */
export const WAKES_STOP_MS = 3_000;

/**
 * The two parts of the worker that have work out when it stops, side by side: the listener hears
 * nothing from this line on, and the queue's stop waits for no webhook's receiver. `stopping` is what
 * the jobs have (JobDeps in work.ts): the queue waits for a job that runs, and the minute's look at
 * the webhooks calls receivers too.
 */
export async function stopBeside(
  wakes: { stop(): Promise<void> } | null,
  queue: { stop(): Promise<unknown> },
  stopping: AbortController,
): Promise<void> {
  stopping.abort();
  await Promise.all([wakes?.stop(), queue.stop()]);
}

type Began = Awaited<ReturnType<typeof beginWakes>>;

export async function startWakes(
  deps: WakeDeps,
  options: WakeOptions = {},
): Promise<{ stop(): Promise<void> }> {
  /** The workspaces a pass runs for now, each with whether something came for it meanwhile. */
  const running = new Map<string, boolean>();
  const timers = new Set<NodeJS.Timeout>();
  /** For each workspace, when its pass comes back for a pool: the earliest time that was asked for. */
  const pools = new Map<string, { at: number; timer: NodeJS.Timeout }>();
  const passes = new Set<Promise<void>>();
  const stopping = new AbortController();
  const calling: WakeOptions = { ...options, signal: stopping.signal };
  let stopped = false;

  // The minute's job comes back to it. The name alone: a database error holds parameters.
  const failed = (workspaceId: string, error: unknown): void =>
    log.error('Could not look after the wake webhooks of a workspace', {
      workspaceId,
      name: error instanceof Error ? error.name : 'Error',
    });
  /** The calls of one address, once they are written. */
  const ended = (workspaceId: string, calls: NonNullable<Began>['calls'][number]): void => {
    const going = calls
      .then(({ againInMs, moved }) => {
        if (stopped) return;
        if (againInMs !== null) {
          const timer = setTimeout(() => {
            timers.delete(timer);
            wake(workspaceId);
          }, againInMs + 50);
          timer.unref();
          timers.add(timer);
        }
        if (moved) wake(workspaceId);
      })
      .catch((error: unknown) => failed(workspaceId, error))
      .finally(() => passes.delete(going));
    passes.add(going);
  };
  /** Comes back for a pool in `ms`: one timer a workspace, the earlier one of two. */
  const later = (workspaceId: string, ms: number): void => {
    const at = Date.now() + ms;
    const set = pools.get(workspaceId);
    if (set && set.at <= at) return;
    if (set) clearTimeout(set.timer);
    const timer = setTimeout(() => {
      pools.delete(workspaceId);
      wake(workspaceId);
    }, ms + 50);
    timer.unref();
    pools.set(workspaceId, { at, timer });
  };
  const pass = async (workspaceId: string): Promise<void> => {
    do {
      running.set(workspaceId, false);
      try {
        const began = await beginWakes(deps, workspaceId, calling);
        for (const calls of began?.calls ?? []) ended(workspaceId, calls);
        if (began && began.againInMs !== null && !stopped) later(workspaceId, began.againInMs);
      } catch (error) {
        failed(workspaceId, error);
      }
    } while (running.get(workspaceId) && !stopped);
    running.delete(workspaceId);
  };
  const wake = (workspaceId: string): void => {
    if (stopped) return;
    if (running.has(workspaceId)) {
      running.set(workspaceId, true);
      return;
    }
    running.set(workspaceId, false);
    const going = pass(workspaceId).finally(() => passes.delete(going));
    passes.add(going);
  };
  const all = (): void => {
    void wakeWorkspaces(deps).then(
      (workspaces) => workspaces.forEach(wake),
      (error: unknown) =>
        log.error('Could not look for wake webhooks that wait', {
          name: error instanceof Error ? error.name : 'Error',
        }),
    );
  };
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const listening = await deps.db.$client.listen(
    'agent_wakes',
    // Anybody connected to the database can send one: only an id is taken from it.
    (workspaceId) => {
      if (UUID.test(workspaceId)) wake(workspaceId);
    },
    all,
  );
  return {
    stop: async () => {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      for (const { timer } of pools.values()) clearTimeout(timer);
      pools.clear();
      stopping.abort();
      const late = new AbortController();
      await Promise.race([
        (async () => {
          await listening.unlisten().catch(() => {});
          // A pass that ends adds the lanes it began: until none is left.
          while (passes.size > 0) await Promise.allSettled([...passes]);
        })(),
        sleep(WAKES_STOP_MS, undefined, { signal: late.signal }).catch(() => {}),
      ]);
      late.abort();
    },
  };
}
