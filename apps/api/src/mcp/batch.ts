import { log } from '@onebrain/core';
import { busyError, DomainError, isDatabaseAway, pgErrorCode } from '@onebrain/domain';
import { GATE_RETRY_SECONDS, type Release } from '../gate.ts';
import type { McpAccess } from './caller.ts';

/** What stands in the place of an item the server was too busy for. */
const BUSY = {
  error: {
    code: 'busy',
    message: `The server was too busy to answer this one. Ask again for the busy ones only, in ${GATE_RETRY_SECONDS} seconds: the others here are answered.`,
    retryAfterSeconds: GATE_RETRY_SECONDS,
  },
};

/**
 * `work` on each item of one tool call, one after another: the results in the items' order
 * (DEV-32859). Between two items the call gives its request slot back and waits in line for
 * another, so on a full server a single call waits for one item of a batch, never for the whole.
 * An item the server was busy for (no slot by the call's deadline, a deadlock, a serialization
 * failure) is BUSY in its place, so the finished ones are never lost. When it was busy for every
 * item the first error is thrown, as a single call's is. Any other error ends the batch at once.
 */
export async function inOrder<T, R>(
  items: readonly T[],
  access: McpAccess,
  work: (item: T) => Promise<R>,
): Promise<(R | typeof BUSY)[]> {
  const results: (R | typeof BUSY)[] = [];
  const busy: unknown[] = [];
  // The slot taken in line for the item. None for the first: it has the request's own, which the
  // gate gives back.
  let slot: Release | undefined;
  try {
    for (const item of items) {
      try {
        if (results.length > 0 && access.nextSlot) slot = await access.nextSlot(slot);
        results.push(await work(item));
      } catch (error) {
        const known = error instanceof DomainError ? error : busyError(error);
        if (known?.code !== 'busy') throw error;
        busy.push(error);
        results.push({
          error: {
            ...BUSY.error,
            ...(isDatabaseAway(error) ? { message: known.message } : {}),
            ...known.extra,
          },
        });
      }
    }
  } finally {
    slot?.();
  }
  if (busy.length === items.length) throw busy[0];
  for (const error of busy) {
    if (error instanceof DomainError) continue; // the gate logs its own waits
    log[isDatabaseAway(error) ? 'error' : 'warn']('MCP tool met a busy database', {
      requestId: access.caller?.requestId,
      code: pgErrorCode(error),
    });
  }
  return results;
}
