// The three ways a model call ends without an answer. Each takes a kind (a BadAnswer and an
// EndpointTrouble also the token counts of the call), so no message can hold prompt or answer
// text: a job's error is stored and logged.
import type { ModelUsage } from '@onebrain/core';

export type EndpointTroubleKind =
  | 'unauthorized'
  | 'rate_limited'
  | 'server'
  | 'timeout'
  | 'network';

/**
 * What the headers of a refusal say about the endpoint's limits: how long Retry-After asks the
 * caller to wait (null: it named none), and the known x-ratelimit headers (LIMIT_NAME in openai.ts)
 * whose value is a number or a duration. Never any other header or text: these are logged
 * (trouble-log.ts).
 */
export type RateLimits = { retryAfterMs: number | null; headers: Record<string, string> };

/**
 * The endpoint could not be used: 401, 403, 429, 5xx, a timeout or a failed connection. The job
 * waits. `usage` is set when the request left and may be billed with no answer read (a timeout,
 * or a body that broke off after a 200): an estimate that callModel counts, as for a BadAnswer.
 * `limits` is set when a direct call was answered with a status.
 */
export class EndpointTrouble extends Error {
  readonly kind: EndpointTroubleKind;
  readonly status: number | null;
  readonly usage?: ModelUsage;
  readonly limits?: RateLimits;

  constructor(
    kind: EndpointTroubleKind,
    status: number | null = null,
    usage?: ModelUsage,
    limits?: RateLimits,
  ) {
    super(`The model endpoint is in trouble: ${kind}${status === null ? '' : ` (${status})`}`);
    this.name = 'EndpointTrouble';
    this.kind = kind;
    this.status = status;
    if (usage) this.usage = usage;
    if (limits) this.limits = limits;
  }
}

export type BadAnswerKind = 'empty' | 'not_json' | 'wrong_shape' | 'refused' | 'bad_request';

/**
 * The endpoint answered, and the answer cannot be used. A failed call, never a half result.
 * `usage` is set when the endpoint answered 200 and the answer then failed (empty, not_json,
 * wrong_shape, refused): that call was paid for, so callModel counts it. A request the endpoint
 * refused (bad_request) has none.
 */
export class BadAnswer extends Error {
  readonly kind: BadAnswerKind;
  readonly usage?: ModelUsage;

  constructor(kind: BadAnswerKind, usage?: ModelUsage) {
    super(`The model answer cannot be used: ${kind}`);
    this.name = 'BadAnswer';
    this.kind = kind;
    if (usage) this.usage = usage;
  }
}

export type LoopWaitReason = 'cap' | 'endpoint' | 'no_endpoint';

/**
 * The job leaves its row as it is and returns: no failure, no retry spent. The tick queues it
 * again. `trouble` is the kind of endpoint trouble the call met, for reason `endpoint`: the
 * extraction's wait (loop/extract.ts) tells a row's own trouble from the endpoint's by it.
 */
export class LoopWait extends Error {
  readonly reason: LoopWaitReason;
  readonly trouble?: EndpointTroubleKind;

  constructor(reason: LoopWaitReason, trouble?: EndpointTroubleKind) {
    super(`The loop waits: ${reason}`);
    this.name = 'LoopWait';
    this.reason = reason;
    if (trouble) this.trouble = trouble;
  }
}
