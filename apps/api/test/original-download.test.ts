// GET files/original (web 60b): the bytes always leave as a download that a browser never
// renders. getOriginal is stood in for, so this stays true after the stub is filled.
import { expect, it, vi } from 'vitest';
import { send, testApp, W } from './helpers.ts';

const original = vi.hoisted(() => ({
  bytes: new TextEncoder().encode('%PDF-1.7 not really a PDF'),
  name: "Q3 plan (final) - Dana's.pdf",
}));
vi.mock('@onebrain/domain', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getOriginal: async () => original,
}));

it('serves an original as an attachment of no named type, never cached, with its name encoded', async () => {
  const response = await send(testApp(), ['GET', `${W}/files/original?path=notes/plan.pdf`]);
  expect(response.status).toBe(200);
  expect(Object.fromEntries(response.headers)).toMatchObject({
    'content-type': 'application/octet-stream',
    'content-disposition':
      "attachment; filename*=UTF-8''Q3%20plan%20%28final%29%20-%20Dana%27s.pdf",
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'content-length': String(original.bytes.byteLength),
  });
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(original.bytes);
});
