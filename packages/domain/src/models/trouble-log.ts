import { log } from '@onebrain/core';
import type { EndpointTrouble } from './errors.ts';

// The short rest after 429s (chain.ts), so a burst of refused calls is one line and not one per call.
const LINE_EVERY_MS = 30_000;

// In memory, per worker process, per workspace, endpoint, kind of error and status: when its last
// line was logged, and the calls that failed since. Ids, names, counts and times only.
const lines = new Map<string, { last: number; failed: number }>();

/**
 * Logs a model call that failed at its endpoint (DEV-33653): the first at once, then one line in
 * LINE_EVERY_MS for the same workspace, endpoint, kind and status, with the count of those that
 * failed in between and got none (failedSinceLastLine). At most 120 lines an hour for each. Ids,
 * the endpoint's name and numbers only: never the request, the answer, a key or a header's text
 * (`limits` holds numbers and durations, RateLimits in errors.ts).
 */
export function logTrouble(
  call: { workspaceId: string; jobKind: string },
  endpoint: string,
  error: EndpointTrouble,
  now = Date.now(),
): void {
  const key = [call.workspaceId, endpoint, error.kind, error.status].join(' ');
  const seen = lines.get(key);
  if (seen && now - seen.last < LINE_EVERY_MS) {
    seen.failed += 1;
    return;
  }
  lines.set(key, { last: now, failed: 0 });
  const retryAfterMs = error.limits?.retryAfterMs ?? null;
  log.warn('A model call failed at its endpoint', {
    workspaceId: call.workspaceId,
    endpoint,
    jobKind: call.jobKind,
    kind: error.kind,
    status: error.status,
    retryAfterSeconds: retryAfterMs === null ? null : Math.ceil(retryAfterMs / 1_000),
    rateLimits: error.limits?.headers ?? {},
    failedSinceLastLine: seen?.failed ?? 0,
  });
}
