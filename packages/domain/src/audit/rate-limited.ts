import { log } from '@onebrain/core';
import { type Caller, type Db, withPrincipal } from '@onebrain/db';
import { pgErrorCode } from '../errors.ts';
import { recordAudit } from './record.ts';

/**
 * Records key.rate_limited for a 429, in its own transaction: the refused call opened none. Called for the
 * first refusal of a subject and kind in 10 minutes, so a looping agent does not fill the log. A failure to
 * record is logged, never thrown.
 */
export async function recordRateLimited(
  db: Db,
  caller: Caller,
  detail: { keyId?: string; kind: 'write' | 'search'; limit: number },
): Promise<void> {
  try {
    await withPrincipal(db, caller, (tx) =>
      recordAudit(tx, caller, {
        action: 'key.rate_limited',
        resourceKind: 'agent_key',
        outcome: 'denied',
        detail,
      }),
    );
  } catch (error) {
    log.warn('Could not record a rate limit', {
      requestId: caller.requestId,
      name: (error as Error).name,
      code: pgErrorCode(error),
    });
  }
}
