import { setTimeout as sleep } from 'node:timers/promises';

/**
 * The worker's stop, in the order that keeps search whole (DEV-35560). The jobs end first: the
 * queue gives a running one 30 seconds, and `batchesEnded` waits for those it told to stop. Only
 * then does /embed close, so the API's searches have vectors for as long as a job takes
 * to end. Closed first, as before, every search of those 30 to 40 seconds ran on full text alone.
 *
 * The close waits for what /embed is answering, `serverMs` at most: a connection the API keeps
 * alive would hold it for 5 seconds more, and the container has 40 in all.
 *
 * That wait is taken from the time the jobs left of `jobsMs`, theirs to end in. When they used all
 * of it the close waits for nothing, so the longest stop is as long as it was before: 0.5 seconds
 * more of it reached the 40 the container has, and held a deploy that waits for the worker.
 *
 * With `serverMs` 0 (WORKER_EMBED_DRAIN_MS=0) it is the stop from before, line for line: /embed
 * closes first.
 */
export async function stopWorker(parts: {
  queue: { stop(): Promise<void> };
  batchesEnded(): Promise<void>;
  server: { close(): Promise<void> };
  serverMs: number;
  jobsMs: number;
}): Promise<void> {
  if (parts.serverMs <= 0) {
    await parts.server.close();
    await parts.queue.stop();
    await parts.batchesEnded();
    return;
  }
  const began = performance.now();
  await parts.queue.stop();
  await parts.batchesEnded();
  const left = parts.jobsMs - (performance.now() - began);
  const wait = Math.max(0, Math.min(parts.serverMs, left));
  const timer = new AbortController();
  await Promise.race([
    parts.server.close(),
    sleep(wait, undefined, { signal: timer.signal }).catch(() => {}),
  ]);
  timer.abort();
}
