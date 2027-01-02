import { expect, it } from 'vitest';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { send, testApp, W } from './helpers.ts';

it('refuses an unknown provider with 400 before the domain runs', async () => {
  const response = await send(
    testApp(async () => testCaller()),
    ['PUT', `${W}/settings/embeddings`, { provider: 'cloud' }],
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: 'invalid_request' } });
});
