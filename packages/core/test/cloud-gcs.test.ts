// Task 05: the Google Cloud Storage object client. The contract suites run on fake-gcs-server
// (scripts/emulators.sh); the other checks run on a local server that records what the client
// sends and answers as Cloud Storage does.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CRC32C } from '@google-cloud/storage';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openGcs } from '../src/cloud/gcs.ts';
import { loadEnv } from '../src/env.ts';
import { createObjectFileStore } from '../src/stores.ts';
import { fileStoreContract, objectClientContract } from './file-store-contract.ts';

const FAKE_GCS = (process.env.FAKE_GCS_URL ?? '').replace(/\/$/, '');
// Skipped where the emulators are not running; CI always runs them, so there it fails instead.
if (FAKE_GCS === '' && process.env.CI === 'true') {
  throw new Error('FAKE_GCS_URL is not set: CI starts the emulators with scripts/emulators.sh');
}

/** The settings of a server on FILE_STORE=gcs against `endpoint`. */
const envFor = (endpoint: string, bucket: string) =>
  loadEnv({ FILE_STORE: 'gcs', GCS_BUCKET: bucket, GCS_ENDPOINT: endpoint });
const all = async <T>(items: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
};

describe('openGcs with GCS_ENDPOINT set, against a server that records each request', () => {
  type Seen = { method: string; url: string; headers: IncomingHttpHeaders; body: Buffer };
  type Answer = { status: number; type: string; body: string };
  const seen: Seen[] = [];
  /** An error as Cloud Storage's JSON API sends it. */
  const failed = (status: number, message: string, reason: string): Answer => ({
    status,
    type: 'application/json; charset=UTF-8',
    body: JSON.stringify({
      error: { code: status, message, errors: [{ message, domain: 'global', reason }] },
    }),
  });
  /**
   * A 404 as storage.googleapis.com sends it (checked on 2026-12-08): plain text for a download
   * (alt=media), the JSON error for any other call. The message is all that tells a missing
   * object from a missing bucket.
   */
  const notFound =
    (message: string) =>
    (url: URL): Answer =>
      url.searchParams.get('alt') === 'media'
        ? { status: 404, type: 'text/html; charset=UTF-8', body: message }
        : failed(404, message, 'notFound');
  // An upload whose precondition failed, unless a test answers otherwise.
  const preconditionFailed = () =>
    failed(
      412,
      'At least one of the pre-conditions you specified did not hold.',
      'conditionNotMet',
    );
  let answer: (url: URL) => Answer = preconditionFailed;
  let endpoint = '';
  const unavailable = () => failed(503, 'Backend Error', 'backendError');
  /** 503 to the first request, then `then` to every other. */
  const unavailableOnce = (then: Answer) => {
    let first = true;
    return () => {
      if (!first) return then;
      first = false;
      return unavailable();
    };
  };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      seen.push({
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body,
      });
      const answered = answer(new URL(request.url ?? '/', endpoint));
      response.writeHead(answered.status, { 'content-type': answered.type });
      response.end(answered.body);
    });
  });
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(() => {
    seen.length = 0;
    answer = preconditionFailed;
  });
  const upload = () => {
    const request = seen.find((one) => one.method === 'POST');
    return { request, url: new URL(request?.url ?? '/', endpoint) };
  };

  it('sends no Google credential, uploads create-only, and answers false on 412', async () => {
    const client = await openGcs(envFor(endpoint, 'records'), 'records');
    expect(await client.put('anchors/one', new Uint8Array([1]), { ifAbsent: true })).toBe(false);
    expect(seen).toHaveLength(1);
    const { request, url } = upload();
    expect(url.pathname).toBe('/upload/storage/v1/b/records/o');
    expect(url.searchParams.get('name')).toBe('anchors/one');
    expect(url.searchParams.get('uploadType')).toBe('multipart');
    expect(url.searchParams.get('ifGenerationMatch')).toBe('0');
    expect(request?.headers.authorization).toBeUndefined();
  });

  it('puts without a precondition when ifAbsent is not asked, and throws what the store answers', async () => {
    const client = await openGcs(envFor(endpoint, 'records'), 'records');
    await expect(client.put('originals/a/b', new Uint8Array([1]))).rejects.toThrow();
    expect(upload().url.searchParams.has('ifGenerationMatch')).toBe(false);
  });

  it('reads "No such object" as a missing object, in one request per call', async () => {
    answer = notFound('No such object: records/originals/x');
    const client = await openGcs(envFor(endpoint, 'records'), 'records');
    expect(await client.get('originals/x')).toBeNull();
    await client.delete('originals/x');
    expect(seen.map((one) => `${one.method} ${new URL(one.url, endpoint).pathname}`)).toEqual([
      'GET /storage/v1/b/records/o/originals%2Fx',
      'DELETE /storage/v1/b/records/o/originals%2Fx',
    ]);
  });

  it('rejects a get and a delete on a bucket that does not exist, never reading it as no object', async () => {
    answer = notFound('The specified bucket does not exist.');
    const client = await openGcs(envFor(endpoint, 'gone'), 'gone');
    const missing = { code: 404, message: 'The specified bucket does not exist.' };
    await expect(client.get('originals/x')).rejects.toMatchObject(missing);
    await expect(client.delete('originals/x')).rejects.toMatchObject(missing);
  });

  // SDK 9.0.0's own retry settings never stop retrying, so every test here has a short timeout:
  // without the adapter's retry options, it fails by timing out instead of holding the run.
  it('gives up on a 503 after at most 4 requests: get, list and a create-only put', {
    timeout: 20_000,
  }, async () => {
    answer = unavailable;
    const client = await openGcs(envFor(endpoint, 'records'), 'records');
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['get', () => client.get('originals/x')],
      ['list', () => all(client.list(''))],
      ['create-only put', () => client.put('anchors/x', new Uint8Array([1]), { ifAbsent: true })],
    ];
    for (const [call, run] of calls) {
      seen.length = 0;
      await expect(run(), call).rejects.toMatchObject({ code: 503 });
      expect(seen.length, call).toBeGreaterThan(1);
      expect(seen.length, call).toBeLessThanOrEqual(4);
    }
  });

  it('gives up on a 503 after at most 4 requests: a plain put and a delete', {
    timeout: 20_000,
  }, async () => {
    answer = unavailable;
    const client = await openGcs(envFor(endpoint, 'records'), 'records');
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['put', () => client.put('originals/a/b', new Uint8Array([1]))],
      ['delete', () => client.delete('originals/a/b')],
    ];
    for (const [call, run] of calls) {
      seen.length = 0;
      await expect(run(), call).rejects.toMatchObject({ code: 503 });
      expect(seen.length, call).toBeLessThanOrEqual(4);
    }
  });

  it('retries a plain put, a delete and a get once the store answers again', {
    timeout: 20_000,
  }, async () => {
    const client = await openGcs(envFor(endpoint, 'records'), 'records');
    const bytes = Buffer.from('sealed bytes of task 05');

    // The object's metadata, with the checksum the client compares to what it sent.
    const checksum = new CRC32C();
    checksum.update(bytes);
    const crc32c = checksum.toString();
    answer = unavailableOnce({
      status: 200,
      type: 'application/json; charset=UTF-8',
      body: JSON.stringify({
        bucket: 'records',
        name: 'originals/a/b',
        size: String(bytes.length),
        crc32c,
      }),
    });
    expect(await client.put('originals/a/b', bytes)).toBe(true);
    // The second attempt sends the whole object again, not an emptied stream.
    expect(seen.map((one) => one.body.includes(bytes))).toEqual([true, true]);

    seen.length = 0;
    answer = unavailableOnce({ status: 204, type: 'text/plain', body: '' });
    await client.delete('originals/a/b');
    expect(seen.map((one) => one.method)).toEqual(['DELETE', 'DELETE']);

    seen.length = 0;
    answer = unavailableOnce({ status: 200, type: 'application/octet-stream', body: 'stored' });
    expect(Buffer.from((await client.get('originals/a/b')) ?? [])).toEqual(Buffer.from('stored'));
    expect(seen).toHaveLength(2);
  });

  it('rejects a call on an address nothing listens on, within seconds', {
    timeout: 20_000,
  }, async () => {
    // Not a port just let go: on a busy machine another process may have it by then. No system hands out 2.
    const client = await openGcs(envFor('http://127.0.0.1:2', 'records'), 'records');
    const started = Date.now();
    await expect(client.get('originals/x')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe.skipIf(FAKE_GCS === '')('openGcs on fake-gcs-server', () => {
  /** A new, empty bucket for each client, so every contract test starts from nothing. */
  const newBucket = async (): Promise<string> => {
    const bucket = `onebrain-${randomBytes(6).toString('hex')}`;
    // Cloud Storage's own call to make a bucket; the emulator ignores the project.
    const made = await fetch(`${FAKE_GCS}/storage/v1/b?project=onebrain`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: bucket }),
    });
    if (!made.ok) throw new Error(`fake-gcs-server did not make the bucket: ${made.status}`);
    return bucket;
  };
  const open = async () => {
    const bucket = await newBucket();
    return openGcs(envFor(FAKE_GCS, bucket), bucket);
  };

  objectClientContract('openGcs on fake-gcs-server', open);
  fileStoreContract('createObjectFileStore over openGcs on fake-gcs-server', async () =>
    createObjectFileStore(await open(), 'originals'),
  );

  // fake-gcs-server answers a bare 'Not Found' for a missing object and a missing bucket alike,
  // so here the bucket listing tells them apart.
  it('rejects every call on a bucket that was never created, never reading it as empty', async () => {
    const bucket = `onebrain-${randomBytes(6).toString('hex')}`;
    const missing = await openGcs(envFor(FAKE_GCS, bucket), bucket);
    const notFound = { code: 404 };
    await expect(missing.get('originals/x')).rejects.toMatchObject(notFound);
    await expect(missing.put('originals/x', new Uint8Array([1]))).rejects.toMatchObject(notFound);
    await expect(
      missing.put('anchors/x', new Uint8Array([1]), { ifAbsent: true }),
    ).rejects.toMatchObject(notFound);
    await expect(all(missing.list(''))).rejects.toMatchObject(notFound);
    await expect(missing.delete('originals/x')).rejects.toMatchObject(notFound);
  });
});
