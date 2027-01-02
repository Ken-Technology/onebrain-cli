// In memory, per worker process, like the chain's failure counts (models/chain.ts): the loop jobs
// that are running right now, by what they work on. Ids only.
const running = new Set<string>();

/**
 * Runs `run` unless this process is already running one for the same key, and answers whether it
 * ran. With LOOP_CONCURRENCY readers on a queue, the tick can send a row's job again while the
 * first one is still out with its model call (a short queue keeps one waiting job per key, and a
 * running job is not waiting), and a second reader would take it: the same window sent, and paid
 * for, twice, for an answer the row takes once. The second job does nothing instead. The first one
 * finishes the row, or leaves it as it was for the tick to send again.
 */
export async function onlyOnce(key: string, run: () => Promise<void>): Promise<boolean> {
  if (running.has(key)) return false;
  running.add(key);
  try {
    await run();
    return true;
  } finally {
    running.delete(key);
  }
}
