import type {
  BatchJob,
  BatchStatus,
  ModelAnswer,
  ModelEndpoint,
  ModelProvider,
  ModelRequest,
  ModelUsage,
} from '@onebrain/core';
import type { z } from 'zod';
import { assertPublic } from '../embeddings/remote.ts';
import { DEFAULT_THRESHOLDS } from '../loop/thresholds.ts';
import {
  type BatchWire,
  cancelOpenAiBatch,
  deleteOpenAiBatch,
  openAiBatchResults,
  submitOpenAiBatch,
} from './batch-openai.ts';
import { BadAnswer, EndpointTrouble, type RateLimits } from './errors.ts';
import { parseAnswer, schemaInstruction } from './parse.ts';

/** ModelRequest.maxTokens when a request leaves it out. */
export const DEFAULT_MAX_TOKENS = 2_000;

/** The length of what a request sends the model: the system text and every message. */
export const promptChars = (request: ModelRequest): number =>
  (request.system ?? '').length +
  request.messages.reduce((sum, message) => sum + message.content.length, 0);

/**
 * What a call may cost when the request left and no answer was read: a timeout, or a body that
 * broke off after a 200. Whether a provider bills a request the client gave up on is not known for
 * every provider, and the cap must never be passed, so it counts the prompt by the fake's rule (a
 * token is four characters) and a whole answer of maxTokens. An estimate, like the one
 * readChatAnswer makes for a 200 that names no usage.
 */
export function timeoutUsage(request: ModelRequest): ModelUsage {
  return {
    inputTokens: Math.ceil(promptChars(request) / 4),
    cachedTokens: 0,
    outputTokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
  };
}

/**
 * The request with the longest answer that is really asked for: an entry's own `max_tokens` (for a
 * model that thinks) goes over the request's, and the estimate of a timeout has to count it.
 */
export function asSent(endpoint: ModelEndpoint, request: ModelRequest): ModelRequest {
  const own = endpoint.body?.max_tokens;
  return typeof own === 'number' ? { ...request, maxTokens: own } : request;
}

/**
 * The Chat Completions body for a request. The system text goes first. Strict structured output
 * unless the entry says strict: false; then JSON mode, with the schema restated in the system
 * text. The entry's body fields are merged last, so an operator can set a service tier or switch
 * reasoning off; a field the entry sets to null is left out (max_tokens, for models that refuse it).
 */
export function chatBody(endpoint: ModelEndpoint, request: ModelRequest): Record<string, unknown> {
  const strict = endpoint.strict !== false;
  const system = strict
    ? request.system
    : [request.system, schemaInstruction(request.jsonSchema)].filter(Boolean).join('\n\n');
  const body: Record<string, unknown> = {
    model: endpoint.model,
    messages: [...(system ? [{ role: 'system', content: system }] : []), ...request.messages],
    max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    response_format: strict
      ? {
          type: 'json_schema',
          json_schema: { name: request.schemaName, strict: true, schema: request.jsonSchema },
        }
      : { type: 'json_object' },
    ...endpoint.body,
  };
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== null));
}

type ChatAnswer = {
  choices?: {
    message?: { content?: unknown; refusal?: unknown } | null;
    finish_reason?: unknown;
  }[];
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_tokens_details?: { cached_tokens?: unknown } | null;
    completion_tokens_details?: { reasoning_tokens?: unknown } | null;
  } | null;
};

// The token columns of model_usage are `integer`. A count that does not fit one would make the
// usage insert fail, and the call would then not be counted at all.
export const MAX_TOKEN_COUNT = 2_147_483_647;

/** A token count as the endpoint reported it, or null when it is no whole number from 0 to MAX_TOKEN_COUNT: the estimate is used then. */
export const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_TOKEN_COUNT
    ? value
    : null;

/**
 * The text and usage of one Chat Completions answer: a direct one, or the body of one line of a
 * batch's output (task 07). A refusal, or no text at all (a model that spent the answer thinking),
 * is a BadAnswer. So is an answer cut off while the model still thought, whatever its text: Melious
 * puts a scrap of the thinking there, which must never pass for what the model decided. Missing
 * usage is estimated by the fake's rule, so the cap still counts the call; promptChars is the
 * prompt's length for that estimate (0 when the caller does not know it). inputTokens includes
 * cachedTokens, as OpenAI's prompt_tokens does.
 */
export function readChatAnswer(
  answer: unknown,
  promptChars = 0,
): { text: string; usage: ModelUsage } {
  const { choices, usage } = (answer ?? {}) as ChatAnswer;
  const choice = Array.isArray(choices) ? choices[0] : undefined;
  const message = choice?.message;
  const text = typeof message?.content === 'string' ? message.content : '';
  // Worked out before the checks: a refusal and an empty answer were paid for like any other, so
  // the BadAnswer carries what they cost and callModel counts it.
  const read: ModelUsage = {
    inputTokens: count(usage?.prompt_tokens) ?? Math.ceil(promptChars / 4),
    cachedTokens: count(usage?.prompt_tokens_details?.cached_tokens) ?? 0,
    outputTokens: count(usage?.completion_tokens) ?? Math.ceil(text.length / 4),
  };
  if (typeof message?.refusal === 'string' && message.refusal.trim() !== '') {
    throw new BadAnswer('refused', read);
  }
  const thought = count(usage?.completion_tokens_details?.reasoning_tokens) ?? 0;
  const onlyThought = thought > 0 && thought >= read.outputTokens;
  if (text.trim() === '' || (choice?.finish_reason === 'length' && onlyThought)) {
    throw new BadAnswer('empty', read);
  }
  return { text, usage: read };
}

/**
 * What a status other than 200 means. 400, 413 and 422 are this request's fault: the same request
 * fails the same way again, so it is a BadAnswer and the source spends an attempt. 413 is among
 * them because a source too large for the endpoint would otherwise wait forever and pause its
 * whole workspace. 404 stays endpoint trouble on purpose: it means the operator's entry has a
 * wrong address or model name. No source is at fault, and every source must keep its retries
 * until the entry is fixed. Everything else is the endpoint's trouble too.
 * A 504 or a 408 ran out of time after the request left (a gateway gave up on the model, or the
 * server on the request), and the provider may bill it as it may a timeout: with the request
 * given, it carries timeoutUsage, as a timeout does. Its kind stays `server`; callModel waits on
 * it as on a timeout, because it carries that estimate (models/call.ts).
 * `limits` is what the refusal's headers said (readLimits).
 */
export function statusError(
  status: number,
  request?: ModelRequest,
  limits?: RateLimits,
): BadAnswer | EndpointTrouble {
  if (status === 400 || status === 413 || status === 422) return new BadAnswer('bad_request');
  if (status === 401 || status === 403) {
    return new EndpointTrouble('unauthorized', status, undefined, limits);
  }
  if (status === 429) return new EndpointTrouble('rate_limited', status, undefined, limits);
  const late = request !== undefined && (status === 504 || status === 408);
  return new EndpointTrouble('server', status, late ? timeoutUsage(request) : undefined, limits);
}

// The rate limit headers providers are known to send. No other name: a name is their text too.
const LIMIT_NAME = /^x-ratelimit-(limit|remaining|reset)(-(requests|tokens))?$/;
// A number ("400", "1.5") or a duration ("6m0s", "20ms"): digits, dots and units, so no text.
const LIMIT_VALUE = /^\d[\d.hms]{0,19}$/;

/**
 * Retry-After and the numbers of a refusal's rate limit headers (LIMIT_NAME, RateLimits).
 * Retry-After is seconds or an HTTP date; a date in the past is 0, and what is neither is as none.
 */
export function readLimits(headers: Headers): RateLimits {
  const asked = headers.get('retry-after')?.trim() ?? '';
  const ms = /^\d+(\.\d+)?$/.test(asked) ? Number(asked) * 1_000 : Date.parse(asked) - Date.now();
  return {
    retryAfterMs: Number.isFinite(ms) ? Math.max(0, Math.ceil(ms)) : null,
    headers: Object.fromEntries(
      [...headers].filter(([name, value]) => LIMIT_NAME.test(name) && LIMIT_VALUE.test(value)),
    ),
  };
}

/**
 * What fetch or reading the body threw, as endpoint trouble. Where it was raised tells whether the
 * request may be billed. A body that broke off came after a 200, and a timeout is the client
 * giving up on a request it handed over: both carry timeoutUsage. (A timeout during a connect that
 * hangs sent nothing and is counted all the same: the cap errs on the side of counting.) Anything
 * else thrown before a status, such as a refused connection, sent nothing and carries none. A
 * connection reset before a status carries none either: fetch does not say whether the whole
 * body went out before it, so the reset cannot be told from one that sent nothing.
 */
export function sendError(error: unknown, status: number, request: ModelRequest): EndpointTrouble {
  const timedOut = error instanceof Error && error.name === 'TimeoutError';
  const sent = timedOut || status === 200;
  return new EndpointTrouble(
    timedOut ? 'timeout' : 'network',
    null,
    sent ? timeoutUsage(request) : undefined,
  );
}

/** The most bytes of a 200 body that are read. A Chat Completions answer of 2,000 tokens is a few kilobytes. */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;

/** The body as text, or null when it is longer than maxBytes. Reading stops there. */
export async function readCapped(response: Response, maxBytes: number): Promise<string | null> {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    return null;
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export type ProviderOptions = {
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** MODEL_ALLOW_PRIVATE: http and private addresses are allowed (a self-hosted model, the fake model). */
  allowPrivate?: boolean;
};

/** What makes a provider of one API shape: its route, its own headers, its body and its reader. */
export type ProviderShape = {
  path: string;
  headers(key: string): Record<string, string>;
  body(endpoint: ModelEndpoint, request: ModelRequest): Record<string, unknown>;
  read(answer: unknown, promptChars?: number): { text: string; usage: ModelUsage };
  batch: ModelEndpoint['batch'];
  flow: {
    submit(endpoint: ModelEndpoint, wire: BatchWire, jobs: BatchJob[]): Promise<string>;
    results(endpoint: ModelEndpoint, wire: BatchWire, id: string): Promise<BatchStatus>;
    cancel(endpoint: ModelEndpoint, wire: BatchWire, id: string): Promise<void>;
    delete(endpoint: ModelEndpoint, wire: BatchWire, id: string): Promise<boolean>;
  };
};

/**
 * A model behind an endpoint from the server's list. One try per call, at most timeoutMs
 * (60 seconds by default), redirects refused, at most MAX_BODY_BYTES read. Before every request
 * the address the endpoint's name resolves to is checked (assertPublic, as the embedder does),
 * unless allowPrivate: the start-up check reads the URL's text only, and a name can point inside
 * the network later. It logs nothing, and none of its errors holds the prompt, the answer or the
 * key. A BadAnswer for an answer that came back 200 carries the call's usage.
 */
export function createProvider(
  shape: ProviderShape,
  endpoint: ModelEndpoint,
  key: string,
  options: ProviderOptions = {},
): ModelProvider {
  const url = `${endpoint.url.replace(/(?<!\/)\/+$/, '')}${shape.path}`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_THRESHOLDS.callTimeoutMs;
  const post = options.fetch ?? fetch;
  const allowPrivate = options.allowPrivate ?? false;
  // Header names are case-insensitive: an entry's header replaces ours whatever its case.
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...shape.headers(key),
  };
  for (const [name, value] of Object.entries(endpoint.headers ?? {})) {
    headers[name.toLowerCase()] = value;
  }
  const wire: BatchWire = {
    headers, // batchCall leaves the content-type out and sets its own
    body: (request) => shape.body(endpoint, request),
    read: (answer) => shape.read(answer), // no prompt length here: usage the answer leaves out counts as 0 input tokens
    timeoutMs,
    fetch: post,
    allowPrivate,
  };
  return {
    capabilities: {
      strictSchema: endpoint.strict !== false,
      batch: endpoint.batch === shape.batch,
    },
    async complete<T>(request: ModelRequest, schema: z.ZodType<T>): Promise<ModelAnswer<T>> {
      try {
        await assertPublic(new URL(url), allowPrivate);
      } catch {
        // Not https, a name that does not resolve, or one that resolves inside the network.
        throw new EndpointTrouble('network', null);
      }
      let status = 0;
      let raw: string | null = '';
      let limits: RateLimits | undefined;
      try {
        const response = await post(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(shape.body(endpoint, request)),
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        status = response.status;
        if (status !== 200) limits = readLimits(response.headers);
        if (status === 200) raw = await readCapped(response, MAX_BODY_BYTES);
        else await response.body?.cancel();
      } catch (error) {
        throw sendError(error, status, asSent(endpoint, request));
      }
      if (status !== 200) throw statusError(status, asSent(endpoint, request), limits);
      // The endpoint answered 200: the call counts from here on, whatever the body holds. A body
      // that names no usage is counted by the prompt's length, the fake's rule.
      const chars = promptChars(request);
      const unread: ModelUsage = {
        inputTokens: Math.ceil(chars / 4),
        cachedTokens: 0,
        outputTokens: 0,
      };
      if (raw === null) throw new BadAnswer('wrong_shape', unread);
      let answer: unknown;
      try {
        answer = JSON.parse(raw);
      } catch {
        throw new BadAnswer('not_json', unread);
      }
      const { text, usage } = shape.read(answer, chars);
      return { value: parseAnswer(text, schema, usage), usage, model: endpoint.model };
    },
    submitBatch: (jobs) => shape.flow.submit(endpoint, wire, jobs),
    batchResults: (id) => shape.flow.results(endpoint, wire, id),
    cancelBatch: (id) => shape.flow.cancel(endpoint, wire, id),
    deleteBatch: (id) => shape.flow.delete(endpoint, wire, id),
  };
}

const OPENAI: ProviderShape = {
  path: '/chat/completions',
  headers: (key): Record<string, string> => (key ? { authorization: `Bearer ${key}` } : {}),
  body: chatBody,
  read: readChatAnswer,
  batch: 'openai',
  flow: {
    submit: submitOpenAiBatch,
    results: openAiBatchResults,
    cancel: cancelOpenAiBatch,
    delete: deleteOpenAiBatch,
  },
};

/** An OpenAI Chat Completions endpoint (createProvider). */
export const createOpenAiProvider = (
  endpoint: ModelEndpoint,
  key: string,
  options?: ProviderOptions,
): ModelProvider => createProvider(OPENAI, endpoint, key, options);
