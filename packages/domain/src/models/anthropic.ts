import type { ModelEndpoint, ModelProvider, ModelRequest, ModelUsage } from '@onebrain/core';
import {
  anthropicBatchResults,
  cancelAnthropicBatch,
  deleteAnthropicBatch,
  submitAnthropicBatch,
} from './batch-anthropic.ts';
import { BadAnswer } from './errors.ts';
// The same status table as openai.ts: 400, 413 (request_too_large) and 422 are a bad request;
// 404, 402 (billing_error), 529 (overloaded_error) and every other status are endpoint trouble.
import {
  count,
  createProvider,
  DEFAULT_MAX_TOKENS,
  MAX_TOKEN_COUNT,
  type ProviderOptions,
  type ProviderShape,
} from './openai.ts';
import { isObject, schemaInstruction } from './parse.ts';

/** The Messages API version every request sends, unless the entry's headers name another. */
export const ANTHROPIC_VERSION = '2023-06-01';

// What the Messages API's structured output refuses with a 400 (Anthropic's structured-outputs
// docs, 2026-11-14) and requestSchema may leave in. Zod still checks every one on the answer.
const UNSUPPORTED = new Set([
  '$schema',
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'maxItems',
  'uniqueItems',
]);
// Keys whose children are names, not keywords: a property called `pattern` stays.
const NAMED = new Set(['properties', '$defs', 'definitions']);

/**
 * The request's JSON schema as the Messages API accepts it: the keywords above dropped, a
 * minItems above 1 dropped, and oneOf (a Zod discriminated union) sent as anyOf. A copy: the
 * request's own schema is left as it is.
 */
export function anthropicSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(anthropicSchema);
  if (!isObject(node)) return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (UNSUPPORTED.has(key)) continue;
    if (key === 'minItems' && typeof value === 'number' && value > 1) continue;
    if (NAMED.has(key) && isObject(value)) {
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, child]) => [name, anthropicSchema(child)]),
      );
    } else {
      out[key === 'oneOf' ? 'anyOf' : key] = anthropicSchema(value);
    }
  }
  return out;
}

/**
 * The Messages body for a request. Strict structured output unless the entry says strict: false;
 * then the schema restated in the system text. The entry's body fields are merged last, as in
 * chatBody, so an operator can switch thinking off; output_config is merged one level, so an
 * entry's effort sits next to our format. A field set to null is left out.
 */
export function messagesBody(
  endpoint: ModelEndpoint,
  request: ModelRequest,
): Record<string, unknown> {
  const strict = endpoint.strict !== false;
  const system = strict
    ? request.system
    : [request.system, schemaInstruction(request.jsonSchema)].filter(Boolean).join('\n\n');
  const extra = endpoint.body ?? {};
  const config = isObject(extra.output_config) ? extra.output_config : {};
  const body: Record<string, unknown> = {
    model: endpoint.model,
    max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(system ? { system } : {}),
    messages: request.messages,
    ...extra,
    ...(strict
      ? {
          output_config: {
            ...config,
            format: { type: 'json_schema', schema: anthropicSchema(request.jsonSchema) },
          },
        }
      : {}),
  };
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== null));
}

type MessagesAnswer = {
  stop_reason?: unknown;
  content?: unknown;
  usage?: {
    input_tokens?: unknown;
    output_tokens?: unknown;
    cache_read_input_tokens?: unknown;
    cache_creation_input_tokens?: unknown;
  } | null;
};

/**
 * The text and usage of one Messages answer: a direct one, or the message of one result line of
 * a batch (task 07). A refusal is a BadAnswer; so is no text, which is not_json when the answer
 * was cut at max_tokens. Thinking blocks are skipped. The usage is worked out first, as
 * readChatAnswer does: a refused or empty answer was paid for, so its BadAnswer carries it.
 * inputTokens includes cache reads and writes, as ModelUsage defines it; a count that is missing
 * or cannot be stored is estimated (the cache counts as 0), so a call is never metered as free.
 */
export function readMessagesAnswer(
  answer: unknown,
  promptChars = 0,
): { text: string; usage: ModelUsage } {
  const { stop_reason, content, usage } = (answer ?? {}) as MessagesAnswer;
  const blocks = Array.isArray(content) ? (content as { type?: unknown; text?: unknown }[]) : [];
  const text = blocks
    .map((block) => (block?.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .join('');
  const cached = count(usage?.cache_read_input_tokens) ?? 0;
  const input =
    (count(usage?.input_tokens) ?? Math.ceil(promptChars / 4)) +
    (count(usage?.cache_creation_input_tokens) ?? 0) +
    cached;
  const read: ModelUsage = {
    inputTokens: Math.min(input, MAX_TOKEN_COUNT),
    cachedTokens: cached,
    outputTokens: count(usage?.output_tokens) ?? Math.ceil(text.length / 4),
  };
  if (stop_reason === 'refusal') throw new BadAnswer('refused', read);
  if (text.trim() === '') {
    throw new BadAnswer(stop_reason === 'max_tokens' ? 'not_json' : 'empty', read);
  }
  return { text, usage: read };
}

const ANTHROPIC: ProviderShape = {
  path: '/messages',
  headers: (key) => ({
    'anthropic-version': ANTHROPIC_VERSION,
    ...(key ? { 'x-api-key': key } : {}),
  }),
  body: messagesBody,
  read: readMessagesAnswer,
  batch: 'anthropic',
  flow: {
    submit: submitAnthropicBatch,
    results: anthropicBatchResults,
    cancel: cancelAnthropicBatch,
    delete: deleteAnthropicBatch,
  },
};

/** An Anthropic Messages endpoint (createProvider). The key goes in x-api-key and nowhere else. */
export const createAnthropicProvider = (
  endpoint: ModelEndpoint,
  key: string,
  options?: ProviderOptions,
): ModelProvider => createProvider(ANTHROPIC, endpoint, key, options);
