import { DomainError } from './errors.ts';

/**
 * Long jobs (an export's snapshot, audit verify) at once per API process: as many as the connections of their
 * pool (ctx.longDb), so a started job never waits for one while holding a slot of the API's gate. One more is
 * 503 busy.
 */
export const MAX_LONG_JOBS = 3;
export const LONG_JOB_RETRY_SECONDS = 30;
let running = 0;

/** Ends a long job's turn. Calling it again does nothing. */
export type EndLongJob = () => void;

/** A long job's turn, or DomainError busy when MAX_LONG_JOBS already run. */
export function startLongJob(): EndLongJob {
  if (running >= MAX_LONG_JOBS) {
    throw new DomainError(
      'busy',
      `${MAX_LONG_JOBS} long jobs (exports, audit checks) are already running; try again in ${LONG_JOB_RETRY_SECONDS} seconds`,
      { retryAfterSeconds: LONG_JOB_RETRY_SECONDS },
    );
  }
  running += 1;
  let held = true;
  return () => {
    if (held) running -= 1;
    held = false;
  };
}
