import {
  codeOf,
  errorBody,
  errorOf,
  type OneBrainError,
  type Reply,
  retryAfterOf,
} from './errors.ts';
import type { components } from './schema.ts';

type Source = components['schemas']['Source'];

/** Which part of a session a post carries. */
export type Part = { n: number; of: number };
/** Posts the whole session, or with `part` one part of it, as its own source. */
export type PostSource = (content: Uint8Array, part?: Part) => Promise<Reply<Source>>;

/** What happened to one part of a session over the cap (`maxBytes`), as it happens. */
export type PartOutcome = { part: Part; bytes: number; maxBytes: number } & (
  | { stored: Source }
  | { refused: OneBrainError }
  | { rateLimited: OneBrainError }
);

/**
 * What uploadSession did. `whole`: the server answered the whole session with something other than
 * "too large", success or not, or refused for another reason (busy, 429, 5xx) a request that asked
 * for its largest source (that reply). `parts`: it was over the largest source the server stores
 * (`maxBytes`), so it was sent in parts.
 */
export type UploadOutcome =
  | { whole: Reply<Source> }
  | {
      maxBytes: number;
      /** Every part, in order. */
      parts: number;
      stored: Source[];
      /** How many of the stored parts had been stored before. */
      duplicates: number;
      /** A part still busy after its retries is the last one here: the parts after it were not sent. */
      refused: { part: Part; bytes: number; error: OneBrainError }[];
      /** The part a second 429 stopped at, and that 429; the parts from it on were not sent. */
      rateLimited: { part: Part; error: OneBrainError } | null;
      notSent: number;
    };

/** The largest source the server stores, from a 413 source_too_large; else null. */
function capFrom(reply: Reply): number | null {
  const error = errorBody(reply);
  return reply.response.status === 413 &&
    error.code === 'source_too_large' &&
    typeof error.maxBytes === 'number'
    ? error.maxBytes
    : null;
}

/**
 * The cap when the server refused the whole session as too large; else the reply uploadSession
 * answers as `whole`: the whole session's own, or a probe's refusal that is neither a size nor
 * payload_too_large, such as a busy one after its retries, a 429 or a 5xx (the cap is then
 * unknown for that reason, not because the session is too large). A probe answered 2xx gives the
 * whole session's reply. A 413 source_too_large carries the cap. A session over the request body
 * limit gets payload_too_large, which does not: then a body of spaces half as long, and half
 * again, asks for it. The server checks the size before anything else and refuses spaces as
 * empty, so a probe stores nothing.
 */
async function capOf(
  whole: Reply<Source>,
  size: number,
  post: PostSource,
): Promise<number | Reply<Source>> {
  let reply = whole;
  for (let probe = Math.floor(size / 2); ; probe = Math.floor(probe / 2)) {
    const cap = capFrom(reply);
    if (cap !== null) return cap;
    // A probe that was stored (no server stores blanks today) never stands in for the session.
    if (codeOf(reply) !== 'payload_too_large') return reply.response.ok ? whole : reply;
    if (probe === 0) return whole;
    reply = await post(new Uint8Array(probe).fill(0x20));
    if (codeOf(reply) === 'invalid_request') return probe; // under the cap: a part this size fits
  }
}

/** The byte offsets after each line end, and the end: where a session of JSON lines may be cut. */
export function lineEnds(bytes: Uint8Array): number[] {
  const ends: number[] = [];
  for (let at = 0; at < bytes.length; ) {
    const newline = bytes.indexOf(0x0a, at);
    at = newline === -1 ? bytes.length : newline + 1;
    ends.push(at);
  }
  return ends;
}

/**
 * The session in parts of at most `maxBytes` bytes, each cut only at one of `ends` (increasing
 * byte offsets where a message ends; by default after each line end, as for a transcript of one
 * JSON record per line). Joined, the parts give back the session byte for byte. A message longer
 * than `maxBytes` is a part of its own.
 */
export function splitSession(
  bytes: Uint8Array,
  maxBytes: number,
  ends: readonly number[] = lineEnds(bytes),
): Uint8Array[] {
  const parts: Uint8Array[] = [];
  let start = 0; // where the current part starts
  let end = 0; // where its last whole message ends
  for (const next of [...ends, bytes.length]) {
    if (next <= end || next > bytes.length) continue;
    if (next - start > maxBytes && end > start) {
      parts.push(bytes.subarray(start, end));
      start = end;
    }
    end = next;
  }
  if (end > start) parts.push(bytes.subarray(start, end));
  return parts;
}

/**
 * What every part of a session after the first starts with: a Codex rollout file's first line when
 * it is its session_meta. Codex writes that record once, first, and it says whether a person types
 * into the session (`codex exec` says no one does), so each part, read on its own, is read as the
 * session it is of. Of a Gemini CLI session, what its first line says of whose it is: a part with
 * only a prompt in it says that nowhere else. Empty for any other session, and for a first line over
 * half of `maxBytes`, which would leave a part little room for the session.
 */
export function partHead(bytes: Uint8Array, maxBytes: number): Uint8Array {
  const none = new Uint8Array(0);
  const end = bytes.indexOf(0x0a) + 1;
  if (end === 0 || end * 2 > maxBytes) return none;
  const first = bytes.subarray(0, end);
  try {
    const record: unknown = JSON.parse(new TextDecoder().decode(first));
    const { type, payload, sessionId, projectHash } = (record ?? {}) as Record<string, unknown>;
    if (typeof sessionId === 'string' && typeof projectHash === 'string') {
      return new TextEncoder().encode(`${JSON.stringify({ sessionId, projectHash })}\n`);
    }
    const isObject = typeof payload === 'object' && payload !== null && !Array.isArray(payload);
    return type === 'session_meta' && isObject ? first : none;
  } catch {
    return none;
  }
}

/** `head`, then `part`. */
function headed(head: Uint8Array, part: Uint8Array): Uint8Array {
  const joined = new Uint8Array(head.length + part.length);
  joined.set(head);
  joined.set(part, head.length);
  return joined;
}

/** Resolves after `seconds`; rejects with `signal`'s reason as soon as it aborts. */
const wait = (seconds: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, seconds * 1000);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/**
 * Times a request answered 503 busy is sent again: the server's line was full, or the database
 * ended the request as a deadlock victim, and nothing was changed either way.
 */
const BUSY_RETRIES = 3;
/** The longest wait before one, whatever Retry-After says. */
const BUSY_MAX_WAIT_SECONDS = 10;

/** Whether a reply is 503 busy. */
const isBusy = (reply: Reply) => reply.response.status === 503 && codeOf(reply) === 'busy';

/**
 * What ends sendAgainWhileBusy early. `signal`: when it aborts, it rejects at once with the
 * signal's reason, mid-wait or mid-request. `deadline` (a Date.now() time): a wait that would end
 * after it is not started, so the last busy is answered, and a request still out at it is aborted
 * (it rejects with a TimeoutError, as it does at once, sending nothing, when the deadline has
 * already passed). Only a request sent with the signal `send` gets can be aborted.
 */
export type BusyLimits = { signal?: AbortSignal; deadline?: number };

/**
 * What `send` answers, sent again after a 503 busy up to BUSY_RETRIES times, each after
 * Retry-After (1 second when the answer has none, at most BUSY_MAX_WAIT_SECONDS). It answers the
 * first other reply, or the last busy. uploadSession sends every post through it, and
 * createOneBrain its workspace lookup, there within `limits`.
 */
export async function sendAgainWhileBusy<R extends Reply>(
  send: (signal?: AbortSignal) => Promise<R>,
  limits: BusyLimits = {},
): Promise<R> {
  const { deadline } = limits;
  limits.signal?.throwIfAborted();
  if (deadline !== undefined && Date.now() >= deadline) {
    throw new DOMException('The deadline passed', 'TimeoutError'); // nothing is sent
  }
  // A timer of its own, not AbortSignal.timeout: it is cleared when this returns.
  const late = deadline === undefined ? null : new AbortController();
  const timer =
    late &&
    setTimeout(
      () => late.abort(new DOMException('The deadline passed', 'TimeoutError')),
      Math.max(0, (deadline as number) - Date.now()),
    );
  const signals = [limits.signal, late?.signal].filter((one) => one !== undefined);
  const stop = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  try {
    let reply = await send(stop);
    for (let retry = 0; retry < BUSY_RETRIES && isBusy(reply); retry++) {
      const seconds = Math.min(retryAfterOf(reply) ?? 1, BUSY_MAX_WAIT_SECONDS);
      if (deadline !== undefined && Date.now() + seconds * 1000 >= deadline) break;
      await wait(seconds, stop);
      reply = await send(stop);
    }
    return reply;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** `post`, sent again after a 503 busy (sendAgainWhileBusy). */
function retryingBusy(post: PostSource): PostSource {
  return (content, part) => sendAgainWhileBusy(() => post(content, part));
}

/**
 * Posts a session as a source: whole first, and when that is over the largest source the server
 * stores, again in parts that fit, one after another, each its own source (`post` names its ref,
 * `<ref>#part-<n>`). Every part after the first starts with the session's partHead (as a Codex
 * session's session_meta), so the parts are cut that much shorter. On a 429 it waits for
 * Retry-After once (1 second when none is given) and sends that part again; a second 429 stops it,
 * and the parts left are not sent. Every post answered 503 busy is sent again up to 3 times, each
 * after Retry-After (1 second when none is given, at most 10). A part busy a fourth time is reported
 * as refused and stops it: the parts after it are not sent, so a full server gets no more of them
 * (DEV-17725). A part refused for another reason is reported and the rest are still sent. `onPart`
 * hears of each part as it is answered; nothing it hears holds content.
 */
export async function uploadSession(options: {
  bytes: Uint8Array;
  post: PostSource;
  /** Where a part may end; by default after each line end. */
  ends?: readonly number[];
  onPart?: (outcome: PartOutcome) => void;
}): Promise<UploadOutcome> {
  const { bytes } = options;
  const post = retryingBusy(options.post);
  const whole = await post(bytes);
  const maxBytes = await capOf(whole, bytes.length, post);
  if (typeof maxBytes !== 'number') return { whole: maxBytes };

  const head = partHead(bytes, maxBytes);
  const parts = splitSession(bytes, maxBytes - head.length, options.ends).map((part, index) =>
    index === 0 || head.length === 0 ? part : headed(head, part),
  );
  const stored: Source[] = [];
  const refused: { part: Part; bytes: number; error: OneBrainError }[] = [];
  let duplicates = 0;
  let waited = false;
  let rateLimited: { part: Part; error: OneBrainError } | null = null;
  for (const [index, content] of parts.entries()) {
    const part = { n: index + 1, of: parts.length };
    const about = { part, bytes: content.length, maxBytes };
    let reply = await post(content, part);
    if (reply.response.status === 429 && !waited) {
      waited = true;
      await wait(retryAfterOf(reply) ?? 1);
      reply = await post(content, part);
    }
    if (reply.response.status === 429) {
      rateLimited = { part, error: errorOf(reply) };
      options.onPart?.({ ...about, rateLimited: rateLimited.error });
      break;
    }
    if (reply.data && reply.response.ok) {
      stored.push(reply.data);
      if (reply.data.duplicate) duplicates += 1;
      options.onPart?.({ ...about, stored: reply.data });
      continue;
    }
    const error = errorOf(reply);
    refused.push({ part, bytes: content.length, error });
    options.onPart?.({ ...about, refused: error });
    if (isBusy(reply)) break;
  }
  return {
    maxBytes,
    parts: parts.length,
    stored,
    duplicates,
    refused,
    rateLimited,
    notSent: parts.length - stored.length - refused.length,
  };
}
