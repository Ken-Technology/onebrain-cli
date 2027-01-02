// DEV-35179: a kept connection is made to an address that was checked, and a name is looked up only
// where one is made. The name server here is ours: it answers what each test says.
import { EventEmitter } from 'node:events';
import type { ClientRequest } from 'node:http';
import { beforeEach, expect, it, vi } from 'vitest';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('node:dns/promises', () => ({ lookup }));
/** What the next request goes out on in place of a connection, when a test says so. */
const instead = vi.hoisted(() => ({ next: null as (() => ClientRequest) | null }));
vi.mock('node:https', async (original) => {
  const https = await original<typeof import('node:https')>();
  const request = (...args: Parameters<typeof https.request>) => {
    const { next } = instead;
    instead.next = null;
    return next ? next() : https.request(...args);
  };
  return { ...https, request };
});
const { createRemoteEmbedder } = await import('../../src/embeddings/remote.ts');

const embed = () =>
  createRemoteEmbedder({
    endpoint: 'https://models.example/v1',
    model: 'test-model',
    apiKey: null,
    allowPrivate: false,
    timeoutMs: 300,
  }).embed('acme', 'query');
const named = (...addresses: string[]) =>
  lookup.mockResolvedValue(addresses.map((address) => ({ address, family: 4 })));
beforeEach(() => {
  lookup.mockReset();
});

it('refuses a name when any of its addresses is private, whatever it answered before', async () => {
  named('203.0.113.10'); // nothing answers there: the connection is tried until the time is up
  await expect(embed()).rejects.toThrow('did not answer within 300 ms');
  for (const addresses of [['10.0.0.5'], ['203.0.113.10', '127.0.0.1'], ['169.254.169.254']]) {
    named(...addresses);
    await expect(embed()).rejects.toThrow(
      'The endpoint host models.example resolves to a private address',
    );
  }
});

it('says when a name has no address', async () => {
  named();
  await expect(embed()).rejects.toThrow('resolves to a private address');
  lookup.mockRejectedValue(new Error('ENOTFOUND'));
  await expect(embed()).rejects.toThrow('The endpoint host models.example does not resolve');
});

it('looks a name up once for a connection, so what was checked is what it goes to', async () => {
  named('203.0.113.10');
  await expect(embed()).rejects.toThrow('did not answer within 300 ms');
  expect(lookup.mock.calls).toEqual([['models.example', { all: true }]]);
});

it('checks the address again for the second try, which goes out on a new connection', async () => {
  // A kept connection that the endpoint closes as the request goes out on it.
  let hungUp = 0;
  instead.next = () => {
    const sent = Object.assign(new EventEmitter(), {
      reusedSocket: true,
      end: () => {
        hungUp += 1;
        sent.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
      },
    });
    return sent as unknown as ClientRequest;
  };
  named('203.0.113.10', '10.0.0.5');
  await expect(embed()).rejects.toThrow(
    'The endpoint host models.example resolves to a private address',
  );
  expect(hungUp).toBe(1);
  expect(lookup.mock.calls).toEqual([['models.example', { all: true }]]);
});
