import type { ModelEndpoint } from '@onebrain/core';
import { expect, it, vi } from 'vitest';
import { providerFor } from '../../src/models/provider.ts';

vi.mock('../../src/models/openai.ts', () => ({
  createOpenAiProvider: (...args: unknown[]) => ({ made: 'openai', args }),
}));
vi.mock('../../src/models/anthropic.ts', () => ({
  createAnthropicProvider: (...args: unknown[]) => ({ made: 'anthropic', args }),
}));

it('picks the provider by the shape of the endpoint, and passes the key and the options on', () => {
  const endpoint = (shape: ModelEndpoint['shape']) => ({ shape }) as ModelEndpoint;
  const options = { timeoutMs: 5 };
  expect(providerFor(endpoint('openai'), 'k', options)).toEqual({
    made: 'openai',
    args: [endpoint('openai'), 'k', options],
  });
  expect(providerFor(endpoint('anthropic'), 'k')).toMatchObject({ made: 'anthropic' });
});

it("gives an endpoint its own time limit, over the loop's, and leaves the other options", () => {
  const options = { timeoutMs: 5, allowPrivate: true };
  for (const shape of ['openai', 'anthropic'] as const) {
    const slow = { shape, timeoutMs: 240_000 } as ModelEndpoint;
    expect(providerFor(slow, 'k', options)).toMatchObject({
      args: [slow, 'k', { timeoutMs: 240_000, allowPrivate: true }],
    });
  }
  expect(options.timeoutMs).toBe(5);
});
