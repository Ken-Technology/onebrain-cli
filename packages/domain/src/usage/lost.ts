import { log } from '@onebrain/core';
import { withPrincipal, withPrincipalReading } from '@onebrain/db';
import { pgRefusal } from '../errors.ts';

/** How often a request runs at most. A refusal that is no race comes out after the last, as it did. */
export const USE_TRIES = 3;

/** The requests that may run again: the only names the log line can hold. */
type Route = 'search' | 'memory' | 'file' | 'brief';

/** What Postgres says when usage_events_app_insert (110-stier-tables.sql) or record_file_read refuses a row. */
const REFUSED = 'new row violates row-level security policy for table "usage_events"';

/**
 * Runs `request` (one transaction that reads, then records what it read with recordUse) again when the record
 * was refused: the policy on usage_events admits only items the caller reads at that moment, so a caller who
 * lost one between the read and the write got "You may not change this", which also told them something was
 * taken. The refused transaction is undone whole, the audit event included, and the next run reads without
 * what was lost. The policy still decides, each time.
 *
 * `request` must do nothing that outlasts its transaction. Not for a save: a refused write is the caller's to
 * hear about. A rerun logs one line with the route and the count, never whose request or what was lost.
 */
export async function againWhenLost<T>(route: Route, request: () => Promise<T>): Promise<T> {
  let runs = 1;
  try {
    for (; ; runs += 1) {
      try {
        return await request();
      } catch (error) {
        if (runs >= USE_TRIES || pgRefusal(error) !== REFUSED) throw error;
      }
    }
  } finally {
    if (runs > 1) log.info('A request ran again', { route, runs });
  }
}

/** withPrincipal for a request that reads and then records its use: againWhenLost. */
export function withPrincipalAgain<T>(
  route: Route,
  ...args: Parameters<typeof withPrincipal<T>>
): Promise<T> {
  return againWhenLost(route, () => withPrincipal<T>(...args));
}

/** withPrincipalReading, the same way. */
export function withPrincipalReadingAgain<R, T>(
  route: Route,
  ...args: Parameters<typeof withPrincipalReading<R, T>>
): Promise<T> {
  return againWhenLost(route, () => withPrincipalReading<R, T>(...args));
}
