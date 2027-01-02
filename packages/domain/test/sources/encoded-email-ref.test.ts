// DEV-19194: a page saved with an address in its query written with %40, as most sites write it,
// was stored with that address in its ref and its text. The server masks both, and the same page
// sent again is the same source under the same ref. Made-up addresses only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSource } from '../../src/sources/create.ts';
import { getSource } from '../../src/sources/get.ts';
import { type Fixture, setup } from '../memories/fixture.ts';

const PAGE = 'https://app.example.com/orders/12345?user=ada%40northwind.example&tab=2';
const MASKED = 'https://app.example.com/orders/12345?user=[redacted:email]&tab=2';

let fx: Fixture;

beforeAll(async () => {
  fx = await setup();
});

afterAll(() => fx?.close());

describe('a page whose address holds an email written with %40', () => {
  it('is stored with the address masked in its ref and its text, once', async () => {
    const send = () =>
      createSource(fx.ctx, fx.asA, {
        kind: 'upload',
        externalRef: `page:${PAGE}`,
        content: `# Order 12345\n${PAGE}\n\nShipped to ada%2540northwind.example today.`,
      });
    const first = await send();
    const stored = await getSource(fx.ctx, fx.asA, { id: first.id });
    expect(stored.externalRef).toBe(`page:${MASKED}`);
    expect(stored.excerpt).toBe(`# Order 12345\n${MASKED}\n\nShipped to [redacted:email] today.`);

    const again = await send();
    expect(again).toMatchObject({ id: first.id, duplicate: true });
    expect((await getSource(fx.ctx, fx.asA, { id: first.id })).externalRef).toBe(`page:${MASKED}`);
  });
});
