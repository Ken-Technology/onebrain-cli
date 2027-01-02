import type { Env, ModelEndpoint } from '@onebrain/core';

type ModelEnv = Pick<Env, 'MODEL_ENDPOINTS'>;

/** The operator's list. An endpoint that is not on it is never called. */
export const listEndpoints = (env: ModelEnv): ModelEndpoint[] => env.MODEL_ENDPOINTS;

export const findEndpoint = (env: ModelEnv, name: string): ModelEndpoint | undefined =>
  env.MODEL_ENDPOINTS.find((endpoint) => endpoint.name === name);

// OpenAI's and Anthropic's own APIs. No call goes there until an operator allows it (S-tier D8).
const REFUSED_HOSTS = new Set(['api.openai.com', 'api.anthropic.com']);

/**
 * True when no call may go to this endpoint: it is on api.openai.com or api.anthropic.com and
 * MODEL_ALLOW_OPENAI_ANTHROPIC is not true. pickEndpoint (chain.ts) never answers such an entry: a
 * workspace that chose it waits, and the default chain passes over it as over one without a key.
 */
export function refusedEndpoint(
  env: Partial<Pick<Env, 'MODEL_ALLOW_OPENAI_ANTHROPIC'>>,
  endpoint: Pick<ModelEndpoint, 'url'>,
): boolean {
  if (env.MODEL_ALLOW_OPENAI_ANTHROPIC === true) return false;
  return REFUSED_HOSTS.has(new URL(endpoint.url).hostname.replace(/\.$/, ''));
}

/** The server's key for an endpoint, read from the environment at call time. Never stored, never logged. */
export function serverKey(endpoint: Pick<ModelEndpoint, 'keyEnv'>): string | undefined {
  const value = endpoint.keyEnv ? process.env[endpoint.keyEnv] : undefined;
  return value ? value : undefined;
}

/**
 * An entry with thinking off, for the quick look at old memories (access-rules/quick.ts): the fields of
 * its `body` that say how a model thinks say no, and what thinking needs goes, a longer answer
 * (`max_tokens`) and a longer wait (`timeoutMs`). An entry with none of these fields is as it was: a
 * field its model does not know would have every call refused.
 */
export function withoutThinking(endpoint: ModelEndpoint): ModelEndpoint {
  const { timeoutMs: _, body: given = {}, ...entry } = endpoint;
  const body = { ...given };
  if ('reasoning_effort' in body) body.reasoning_effort = 'none';
  if ('thinking' in body) body.thinking = { type: 'disabled' };
  if (typeof body.max_tokens === 'number') delete body.max_tokens;
  return { ...entry, body };
}

/**
 * What the API may show of an endpoint: never its URL, headers, body fields or the name of its key
 * variable. calibrated is the caller's isCalibrated() answer (verify/calibration.ts), so this file
 * needs no threshold.
 */
export function publicEndpoint(endpoint: ModelEndpoint, calibrated = false) {
  const { name, shape, model, batch } = endpoint;
  return {
    name,
    shape,
    model,
    batch,
    hasServerKey: serverKey(endpoint) !== undefined,
    verifierCalibrated: calibrated,
  };
}
