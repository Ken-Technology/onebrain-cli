import type { ModelEndpoint } from '@onebrain/core';
import type { LoopState } from '../loop/guard.ts';
import { thresholds } from '../loop/thresholds.ts';
import type { LoopDeps } from '../types.ts';
import { entryForKind } from './by-kind.ts';
import { findEndpoint, refusedEndpoint, serverKey, withoutThinking } from './endpoints.ts';
import type { UsageRow } from './usage.ts';

type ChainDeps = Pick<LoopDeps, 'env' | 'now'>;
type ChainState = Pick<LoopState, 'workspaceId' | 'endpoint' | 'hasWorkspaceKey' | 'workspaceKey'>;
type PickOptions = {
  evenResting?: boolean;
  restsAs?: (name: string) => string;
  jobKind?: UsageRow['jobKind'];
};

// How long an endpoint with no other to hand over to rests after 429s (DEV-33653): it said "not so
// fast", not that it is broken.
const RATE_LIMIT_REST_MS = 30_000;

// In memory, per worker process, per workspace and endpoint: the failures in a row since the last
// success, how many of the latest in a row were 429s (`limited`), the time of the latest, and the
// latest time a Retry-After among them asked to wait for. A restart forgets them and starts at the
// first entry again, the safe side. Workspace ids, endpoint names, counts and times only, never a key.
type Trouble = { failures: number; limited: number; last: number; askedUntil: number };
const trouble = new Map<string, Trouble>();
const troubleKey = (workspaceId: string, endpointName: string) => `${workspaceId} ${endpointName}`;

/**
 * Whether this entry rests for this workspace: fallbackFailures failures in a row, the latest less
 * than fallbackWindowMs ago. When those were all 429s and the entry is `alone` (no other can take its
 * calls), the rest is RATE_LIMIT_REST_MS, or Retry-After when longer, never over fallbackWindowMs.
 * The count has no window: a lone paused workspace probes once per tick, five minutes apart. Counted
 * per workspace, so one workspace's failing source never moves the chain for another. The clock and
 * thresholds are read only when there is a count (tests pass no clock).
 */
function resting(
  deps: ChainDeps,
  workspaceId: string,
  endpointName: string,
  alone: boolean,
): boolean {
  const seen = trouble.get(troubleKey(workspaceId, endpointName));
  if (!seen) return false;
  const { fallbackFailures, fallbackWindowMs } = thresholds(deps.env);
  if (seen.failures < fallbackFailures) return false;
  const full = seen.last + fallbackWindowMs;
  const short = Math.max(seen.last + RATE_LIMIT_REST_MS, seen.askedUntil);
  const limited = alone && seen.limited > 0 && seen.limited >= fallbackFailures;
  return deps.now().getTime() < (limited ? Math.min(short, full) : full);
}

/**
 * The states a call of this kind may go with: the workspace's one, except for the access rules' check
 * (`access`). That has one per entry MODEL_ACCESS_RULES names, each that entry alone on the server's
 * key, and while one rests the check waits: it never falls back to a model whose rule keeping nobody
 * measured (README "Access rules quality"). Only a workspace with a key of its own keeps its model.
 */
export function statesFor(
  deps: Pick<LoopDeps, 'env'>,
  state: LoopState,
  jobKind: UsageRow['jobKind'] | undefined,
): [LoopState, ...LoopState[]] {
  if (jobKind !== 'access' || state.hasWorkspaceKey) return [state];
  const [first, ...more] = deps.env.MODEL_ACCESS_RULES.map(
    (endpoint): LoopState => ({ ...state, endpoint, workspaceKey: null, apart: true }),
  );
  return first ? [first, ...more] : [state];
}

/** Its trouble is counted apart: the same entry with thinking on may be fine, and decides. */
export const quickName = (name: string) => `${name} (quick look)`;

/**
 * pickEndpoint for the quick look before the models of statesFor (access-rules/quick.ts): the entry
 * MODEL_ACCESS_QUICK names, or the first of those models with thinking off. A workspace with its own
 * key keeps its model here too. Null when none may be called now: the models that decide are asked at
 * once.
 */
export function pickQuick(
  deps: ChainDeps,
  state: LoopState,
): { endpoint: ModelEndpoint; key: string } | null {
  const named = state.hasWorkspaceKey ? undefined : deps.env.MODEL_ACCESS_QUICK;
  const [first] = statesFor(deps, state, 'access');
  const from = named ? { ...state, endpoint: named, workspaceKey: null } : first;
  const picked = pickEndpoint(deps, from, { restsAs: quickName });
  if (!picked || named) return picked;
  return { ...picked, endpoint: withoutThinking(picked.endpoint) };
}

/**
 * The endpoint a call goes to and its key, or null when none may be called now.
 * - The workspace's own choice: that entry only, never another. While it rests the workspace's jobs
 *   wait without calling, and the next call after the rest is the probe. With its own key saved, never
 *   the server's in its place: a state read without the key gets null. With none saved, the server's.
 *   An entry no longer on the server's list is never called.
 * - The default chain: MODEL_DEFAULT in order, server keys only, skipping entries with no key or
 *   resting. With `jobKind`, the entry MODEL_BY_KIND names goes in front (by-kind.ts). An empty chain
 *   stays empty.
 * - An entry on OpenAI's or Anthropic's own API is never answered while
 *   MODEL_ALLOW_OPENAI_ANTHROPIC is off (refusedEndpoint).
 * `evenResting` ignores rests and answers the entry the workspace is on; only "does this workspace
 * batch" (usesBatch) and "does an arriving source get its row" (runSource) ask that, never a call.
 * `restsAs`: the name its trouble is counted under, when not its own.
 */
export function pickEndpoint(
  deps: ChainDeps,
  state: ChainState,
  options: PickOptions = {},
): { endpoint: ModelEndpoint; key: string } | null {
  const rests = (name: string, alone: boolean) =>
    !options.evenResting &&
    resting(deps, state.workspaceId, options.restsAs?.(name) ?? name, alone);
  if (state.endpoint !== null) {
    const endpoint = findEndpoint(deps.env, state.endpoint);
    if (!endpoint || refusedEndpoint(deps.env, endpoint) || rests(endpoint.name, true)) return null;
    const key = state.hasWorkspaceKey ? state.workspaceKey : serverKey(endpoint);
    return key ? { endpoint, key } : null;
  }
  const chain = deps.env.MODEL_DEFAULT;
  const first = chain.length > 0 ? entryForKind(deps.env, options.jobKind) : undefined;
  const names = first ? [first, ...chain.filter((name) => name !== first)] : chain;
  const usable = names.flatMap((name) => {
    const endpoint = findEndpoint(deps.env, name);
    const key = endpoint && !refusedEndpoint(deps.env, endpoint) ? serverKey(endpoint) : undefined;
    return endpoint && key ? [{ endpoint, key }] : [];
  });
  return usable.find(({ endpoint }) => !rests(endpoint.name, usable.length === 1)) ?? null;
}

// Stands in for the workspace's own key where the only question is whether there is one. It goes
// to pickEndpoint and no further: no request is made with it.
const KEY_NOT_READ = 'not-read';

/**
 * The endpoint pickEndpoint would answer, asked with no key read (loadLoopState without `withKey`;
 * `hasWorkspaceKey` says whether one is saved): for the check before a call (assertCanCall) and for
 * code that only needs to know the endpoint. It gives no key, so nothing can be sent with it.
 */
export function endpointWithoutKey(
  deps: ChainDeps,
  state: ChainState,
  options: PickOptions = {},
): ModelEndpoint | null {
  const own = state.hasWorkspaceKey ? (state.workspaceKey ?? KEY_NOT_READ) : null;
  return pickEndpoint(deps, { ...state, workspaceKey: own }, options)?.endpoint ?? null;
}

/**
 * After a call: an endpoint failure counts for the workspace that met it, a success clears its count.
 * A wrong answer (BadAnswer) is never reported. `at` is when it failed (tests only).
 *
 * `startedAt` is when the call went out, given only while LOOP_CONCURRENCY is above 1. A failure then
 * counts only when its call went out at or after the latest counted one: a call already out met the
 * same trouble, so a burst of 16 refusals is one failure in a row, and fallbackFailures still means
 * the trouble outlasted that many calls sent one after another.
 *
 * `retryAfterMs`, for a 429 only (0 when it named none): the longest asked since the last success
 * stands, also from a 429 that is not counted.
 */
export function reportOutcome(
  endpointName: string,
  workspaceId: string,
  ok: boolean,
  at: Date = new Date(),
  startedAt: Date = at,
  retryAfterMs?: number,
): void {
  const id = troubleKey(workspaceId, endpointName);
  if (ok) {
    trouble.delete(id);
    return;
  }
  const seen = trouble.get(id);
  const askedUntil = Math.max(seen?.askedUntil ?? 0, at.getTime() + (retryAfterMs ?? 0));
  if (seen && startedAt.getTime() < seen.last) {
    seen.askedUntil = askedUntil;
    return;
  }
  trouble.set(id, {
    failures: (seen?.failures ?? 0) + 1,
    limited: retryAfterMs === undefined ? 0 : (seen?.limited ?? 0) + 1,
    last: at.getTime(),
    askedUntil,
  });
}
