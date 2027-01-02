// Task 04: the S3 object client. The contract suites run on SeaweedFS (scripts/emulators.sh); the
// checks of what the client sends, and of which errors it reads, run on a local server that
// records each request, with no emulator.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openS3 } from '../src/cloud/s3.ts';
import { loadEnv } from '../src/env.ts';
import { createObjectFileStore } from '../src/stores.ts';
import { fileStoreContract, objectClientContract } from './file-store-contract.ts';

const SEAWEED = (process.env.SEAWEED_S3_URL ?? '').replace(/\/$/, '');
// Skipped where the emulators are not running; CI always runs them, so there it fails instead.
if (SEAWEED === '' && process.env.CI === 'true') {
  throw new Error('SEAWEED_S3_URL is not set: CI starts the emulators with scripts/emulators.sh');
}

// SeaweedFS runs with authentication off, so any key works; the SDK still needs one to sign with.
const KEY_ID = 'onebrain-test';
const SECRET = 'onebrain-test-secret';
const REGION = 'us-east-1';
const BYTES = new Uint8Array([1, 2, 3]);

const all = async <T>(items: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
};

/** The settings of a server on FILE_STORE=s3 against `endpoint`. */
const envFor = (endpoint: string, bucket: string) =>
  loadEnv({
    FILE_STORE: 's3',
    S3_BUCKET: bucket,
    S3_REGION: REGION,
    S3_ENDPOINT: endpoint,
    S3_FORCE_PATH_STYLE: 'true',
  });

beforeAll(() => {
  // openS3 signs in with the SDK's own chain, which reads these first.
  vi.stubEnv('AWS_ACCESS_KEY_ID', KEY_ID);
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', SECRET);
});
afterAll(() => {
  vi.unstubAllEnvs();
});

describe('openS3 against a server that records each request', () => {
  type Seen = { method: string; url: string; headers: IncomingHttpHeaders };
  const seen: Seen[] = [];
  /** The S3 error the server answers every request with, or undefined: it answers success. */
  let failure: { status: number; code: string } | undefined;
  /** The ListObjectsV2 page the server answers a listing with. */
  let listing = '';
  const server = createServer((request, response) => {
    seen.push({ method: request.method ?? '', url: request.url ?? '', headers: request.headers });
    request.resume();
    request.on('end', () => {
      if (failure) {
        response.writeHead(failure.status, { 'content-type': 'application/xml' });
        response.end(
          `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${failure.code}</Code><Message>Refused by the test</Message></Error>`,
        );
      } else if (request.url?.includes('list-type=2')) {
        response.writeHead(200, { 'content-type': 'application/xml' });
        response.end(listing);
      } else if (request.method === 'GET') {
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': '3',
        });
        response.end(Buffer.from(BYTES));
      } else {
        response.writeHead(200, { etag: '"0"' });
        response.end();
      }
    });
  });
  let endpoint = '';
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
    failure = undefined;
    listing = '';
  });
  /** The names of the checksum headers a request carried. */
  const checksums = (headers: IncomingHttpHeaders) =>
    Object.keys(headers).filter(
      (name) =>
        name.startsWith('x-amz-checksum') ||
        name === 'x-amz-sdk-checksum-algorithm' ||
        name === 'x-amz-trailer',
    );

  it('sends no checksum and asks for none, path-style, as S3-compatible stores need', async () => {
    const client = await openS3(envFor(endpoint, 'records'), 'records');
    expect(await client.put('originals/a/b', BYTES)).toBe(true);
    expect([...((await client.get('originals/a/b')) ?? [])]).toEqual([...BYTES]);
    const [put, get] = seen;
    expect(put?.method).toBe('PUT');
    expect(put?.url).toMatch(/^\/records\/originals\/a\/b(\?|$)/);
    expect(checksums(put?.headers ?? {})).toEqual([]);
    expect(get?.method).toBe('GET');
    expect(checksums(get?.headers ?? {})).toEqual([]);
  });

  it('keeps the SDK checksums without S3_ENDPOINT: on AWS, an Object Lock bucket needs them', async () => {
    // The SDK's own endpoint variable stands in for AWS, so the put still reaches this server.
    vi.stubEnv('AWS_ENDPOINT_URL_S3', endpoint);
    try {
      const env = loadEnv({
        FILE_STORE: 's3',
        S3_BUCKET: 'anchors',
        S3_REGION: REGION,
        S3_FORCE_PATH_STYLE: 'true',
      });
      const client = await openS3(env, 'anchors');
      expect(await client.put('a', BYTES, { ifAbsent: true })).toBe(true);
    } finally {
      // Not unstubAllEnvs: that would also drop the access keys the later tests sign with.
      vi.stubEnv('AWS_ENDPOINT_URL_S3', undefined);
    }
    expect(seen[0]?.url).toMatch(/^\/anchors\/a(\?|$)/);
    expect(seen[0]?.headers['x-amz-sdk-checksum-algorithm']).toBe('CRC32');
    expect(seen[0]?.headers['x-amz-checksum-crc32']).toBeDefined();
  });

  it('puts with If-None-Match: * only when asked, and answers false on 412', async () => {
    const client = await openS3(envFor(endpoint, 'records'), 'records');
    expect(await client.put('anchors/one', new Uint8Array([1]), { ifAbsent: true })).toBe(true);
    failure = { status: 412, code: 'PreconditionFailed' };
    expect(await client.put('anchors/one', new Uint8Array([1]), { ifAbsent: true })).toBe(false);
    failure = undefined;
    expect(await client.put('anchors/one', new Uint8Array([1]))).toBe(true);
    expect(seen.map((request) => request.headers['if-none-match'])).toEqual(['*', '*', undefined]);
  });

  it('reads only NoSuchKey as no object: a 404 for a missing bucket is thrown by every call', async () => {
    const client = await openS3(envFor(endpoint, 'records'), 'records');
    failure = { status: 404, code: 'NoSuchKey' };
    expect(await client.get('originals/a/b')).toBeNull();
    await client.delete('originals/a/b');
    failure = { status: 404, code: 'NoSuchBucket' };
    const notFound = { name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } };
    await expect(client.get('originals/a/b')).rejects.toMatchObject(notFound);
    await expect(client.delete('originals/a/b')).rejects.toMatchObject(notFound);
    await expect(client.put('anchors/one', BYTES, { ifAbsent: true })).rejects.toMatchObject(
      notFound,
    );
    await expect(all(client.list(''))).rejects.toMatchObject(notFound);
    // A permission refused is thrown too, never read as an object that is not there.
    failure = { status: 403, code: 'AccessDenied' };
    await expect(client.get('originals/a/b')).rejects.toMatchObject({ name: 'AccessDenied' });
  });

  it('lists an entry with no time as new, and throws on a truncated page with no token', async () => {
    const client = await openS3(envFor(endpoint, 'records'), 'records');
    const page = (truncated: boolean) =>
      `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>records</Name><Prefix>originals/</Prefix><KeyCount>1</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>${truncated}</IsTruncated><Contents><Key>originals/a/b</Key><Size>3</Size></Contents></ListBucketResult>`;
    // The originals sweep deletes only what is a day old, so no time must never read as 1970.
    listing = page(false);
    const before = Date.now();
    const [entry] = await all(client.list('originals/'));
    expect(entry?.name).toBe('originals/a/b');
    expect(entry?.modifiedAt.getTime()).toBeGreaterThanOrEqual(before);
    // Half a listing must never pass for all of it.
    listing = page(true);
    await expect(all(client.list('originals/'))).rejects.toThrow(/no continuation token/);
  });
});

describe.skipIf(SEAWEED === '')('openS3 on SeaweedFS', () => {
  const newName = () => `onebrain-${randomBytes(6).toString('hex')}`;
  /** A new, empty bucket for each client, so every contract test starts from nothing. */
  const newBucket = async (): Promise<string> => {
    const bucket = newName();
    const admin = new S3Client({
      region: REGION,
      endpoint: SEAWEED,
      forcePathStyle: true,
      credentials: { accessKeyId: KEY_ID, secretAccessKey: SECRET },
    });
    await admin.send(new CreateBucketCommand({ Bucket: bucket }));
    admin.destroy();
    return bucket;
  };
  const open = async () => {
    const bucket = await newBucket();
    return openS3(envFor(SEAWEED, bucket), bucket);
  };

  objectClientContract('openS3 on SeaweedFS', open);
  fileStoreContract('createObjectFileStore over openS3 on SeaweedFS', async () =>
    createObjectFileStore(await open(), 'originals'),
  );

  it('rejects every call on a bucket that was never created, never reading it as empty', async () => {
    const bucket = newName();
    const missing = await openS3(envFor(SEAWEED, bucket), bucket);
    const notFound = { name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } };
    await expect(missing.get('originals/x')).rejects.toMatchObject(notFound);
    await expect(all(missing.list(''))).rejects.toMatchObject(notFound);
    await expect(missing.delete('originals/x')).rejects.toMatchObject(notFound);
    // S3 answers a put to a missing bucket with 404 NoSuchBucket; SeaweedFS with 403 AccessDenied.
    // Either is thrown, never read as a name taken, and the put makes no bucket.
    const refused = { name: expect.stringMatching(/^(NoSuchBucket|AccessDenied)$/) };
    await expect(missing.put('originals/x', BYTES)).rejects.toMatchObject(refused);
    await expect(missing.put('anchors/x', BYTES, { ifAbsent: true })).rejects.toMatchObject(
      refused,
    );
    await expect(missing.get('originals/x')).rejects.toMatchObject(notFound);
  });
});
