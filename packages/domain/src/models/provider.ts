import type { ModelEndpoint, ModelProvider } from '@onebrain/core';
import { createAnthropicProvider } from './anthropic.ts';
import { createOpenAiProvider, type ProviderOptions } from './openai.ts';

/**
 * The provider that speaks an endpoint's API shape. LoopDeps.provider defaults to this; tests pass
 * their own. The entry's own `timeoutMs` goes before the one of `options`, for its calls alone.
 */
export function providerFor(
  endpoint: ModelEndpoint,
  key: string,
  options?: ProviderOptions,
): ModelProvider {
  const { timeoutMs } = endpoint;
  const own = timeoutMs === undefined ? options : { ...options, timeoutMs };
  return endpoint.shape === 'anthropic'
    ? createAnthropicProvider(endpoint, key, own)
    : createOpenAiProvider(endpoint, key, own);
}
