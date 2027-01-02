// Task 29: a file store that goes silent fails the call, after the retries a dropped connection
// gets, and a transfer that keeps moving is not cut, over HTTP and over HTTPS. An upload counts as
// moving only when it moves about half the kernel's send buffer (a few MB) per limit
// (silence-agent.ts): the slow server here reads STEP every GAP_MS, far more than that.
// Each adapter runs against servers on this machine with short limits: no emulator. The HTTPS cases
// make a self-signed certificate with openssl, in a temp folder they remove.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import {
  createServer as createHttpsServer,
  type Server as HttpsServer,
  request as httpsRequest,
} from 'node:https';
import { type AddressInfo, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createTlsServer, type TLSSocket } from 'node:tls';
import { CRC32C } from '@google-cloud/storage';
import { afterAll, beforeAll, describe, expect, it, type TestContext, vi } from 'vitest';
import { openAzureBlob } from '../src/cloud/azure-blob.ts';
import { openGcs } from '../src/cloud/gcs.ts';
import { openS3 } from '../src/cloud/s3.ts';
import { type SilenceLimits, silenceAgent } from '../src/cloud/silence-agent.ts';
import { loadEnv } from '../src/env.ts';
import type { ObjectClient } from '../src/interfaces/object-client.ts';

/** The limits against the silent store. */
const SILENT: SilenceLimits = { connectMs: 1_000, silenceMs: 400 };
/** The limits against the slow store: far above its gaps, so a stalled event loop cuts nothing. */
const SLOW: SilenceLimits = { connectMs: 1_000, silenceMs: 1_000 };
/** What the slow server reads, or sends, at a time, and how long it waits before the next. */
const STEP = 2 * 1024 * 1024;
const GAP_MS = 100;
/** Far more than the kernel buffers on both ends hold, so the client's write waits on the server. */
const UPLOAD = randomBytes(64 * 1024 * 1024);
/** Sent in 30 parts, GAP_MS apart. */
const DOWNLOAD = randomBytes(30 * 64 * 1024);

type Adapter = {
  name: string;
  open: (url: string, limits: SilenceLimits) => Promise<ObjectClient>;
  /** Requests one call sends to a silent store: the first try and the SDK's retries. */
  tries: number;
  /** The most one call may take on a silent store: its tries and the SDK's waits between them. */
  worstMs: number;
  /** The error a call rejects with when its connection drops. */
  dropped: Record<string, unknown>;
};

const openAzure = (url: string, limits: SilenceLimits) =>
  openAzureBlob(
    loadEnv({
      FILE_STORE: 'azure',
      AZURE_STORAGE_ACCOUNT: 'onebrain',
      AZURE_STORAGE_ENDPOINT: `${url}/onebrain`,
      // Any key: the servers here check no signature.
      AZURE_STORAGE_KEY: randomBytes(32).toString('base64'),
      AZURE_STORAGE_CONTAINER: 'records',
    }),
    'records',
    limits,
  );

const openS3Bucket = (url: string, limits: SilenceLimits) =>
  openS3(
    loadEnv({
      FILE_STORE: 's3',
      S3_BUCKET: 'records',
      S3_REGION: 'us-east-1',
      S3_ENDPOINT: url,
      S3_FORCE_PATH_STYLE: 'true',
    }),
    'records',
    limits,
  );

// Each worst case has about 3 s more than the tries and the waits need, for a loaded machine.
const ADAPTERS: Adapter[] = [
  {
    name: 'S3',
    open: openS3Bucket,
    // The SDK waits under 1 s in all between its 3 tries.
    tries: 3,
    worstMs: 3 * SILENT.silenceMs + 1_000 + 3_000,
    dropped: { name: 'TimeoutError' },
  },
  {
    name: 'Google Cloud Storage',
    open: (url, limits) =>
      openGcs(
        loadEnv({ FILE_STORE: 'gcs', GCS_BUCKET: 'records', GCS_ENDPOINT: url }),
        'records',
        limits,
      ),
    // The client waits about 0.1, 0.5 and 1.5 s between its 4 tries.
    tries: 4,
    worstMs: 4 * SILENT.silenceMs + 2_100 + 1_000 + 3_000,
    dropped: { code: 'ECONNRESET' },
  },
  {
    name: 'Azure Blob Storage',
    open: openAzure,
    // The SDK waits 0, 4 and 12 s between its 4 tries.
    tries: 4,
    worstMs: 4 * SILENT.silenceMs + 16_000 + 2_000 + 3_000,
    dropped: { code: 'ECONNRESET' },
  },
];

const urlOf = (server: Server, protocol = 'http') =>
  `${protocol}://127.0.0.1:${(server.address() as AddressInfo).port}`;
const listen = (server: Server) =>
  new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

const NO_OPENSSL =
  'openssl is not on PATH: the HTTPS cases need it to make a self-signed certificate';
/** The certificate of the HTTPS servers, or null when openssl is missing. */
let certificate: { key: Buffer; cert: Buffer } | null = null;
let certificateDir: string | undefined;

/** The certificate, or, without one, the case skipped with the reason, and failed on CI. */
function certificateFor(context: TestContext): { key: Buffer; cert: Buffer } {
  if (certificate) return certificate;
  if (process.env.CI === 'true') throw new Error(NO_OPENSSL);
  context.skip(NO_OPENSSL);
}

/** Accepts every connection and reads what it is sent, but never answers. */
let connections = 0;
const silent = createServer((socket) => {
  connections++;
  socket.on('error', () => {});
  socket.resume();
});

/**
 * Answers every call, slowly but without a pause as long as the silence limit: a get with
 * DOWNLOAD, STEP bytes every GAP_MS, and a put (S3 and Azure) or an upload (Google) read STEP
 * bytes every GAP_MS. An upload is answered with the metadata of UPLOAD, its checksum included.
 */
const checksum = new CRC32C();
checksum.update(UPLOAD);
function slowly(request: IncomingMessage, response: ServerResponse) {
  if (request.method === 'GET') {
    response.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(DOWNLOAD.length),
      etag: '"1"', // Azure's client refuses a download without one
    });
    let sent = 0;
    const next = () => {
      const end = Math.min(sent + DOWNLOAD.length / 30, DOWNLOAD.length);
      response.write(DOWNLOAD.subarray(sent, end));
      sent = end;
      if (sent < DOWNLOAD.length) setTimeout(next, GAP_MS);
      else response.end();
    };
    next();
    return;
  }
  let read = 0;
  let allowed = STEP;
  request.on('data', (chunk: Buffer) => {
    read += chunk.length;
    if (read < allowed) return;
    request.pause();
    setTimeout(() => {
      allowed += STEP;
      request.resume();
    }, GAP_MS);
  });
  request.on('end', () => {
    if (request.method === 'POST') {
      response.writeHead(200, { 'content-type': 'application/json; charset=UTF-8' });
      response.end(
        JSON.stringify({
          bucket: 'records',
          name: 'originals/a/b',
          size: String(UPLOAD.length),
          crc32c: checksum.toString(),
        }),
      );
    } else {
      response.writeHead(201, { etag: '"1"', 'last-modified': new Date().toUTCString() });
      response.end();
    }
  });
}
const slow = createHttpServer(slowly);
let slowTls: HttpsServer | undefined;

beforeAll(async () => {
  // openS3 signs in with the SDK's own chain, which reads these first.
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'onebrain-test');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'onebrain-test-secret');
  // No proxy: with one, Google's and Azure's clients send through its agent and have no silence
  // limit. Azure's client reads which hosts skip a proxy once, when the first one starts.
  for (const name of ['HTTPS_PROXY', 'ALL_PROXY', 'HTTP_PROXY', 'NO_PROXY']) {
    vi.stubEnv(name, undefined);
    vi.stubEnv(name.toLowerCase(), undefined);
  }
  await listen(silent);
  await listen(slow);
  if (!spawnSync('openssl', ['version']).error) {
    certificateDir = mkdtempSync(join(tmpdir(), 'onebrain-cloud-silence-'));
    const [key, cert] = [join(certificateDir, 'key.pem'), join(certificateDir, 'cert.pem')];
    const request = ['req', '-x509', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1'];
    const ecKey = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256'];
    execFileSync('openssl', [...request, ...ecKey, '-keyout', key, '-out', cert], {
      stdio: 'ignore',
    });
    certificate = { key: readFileSync(key), cert: readFileSync(cert) };
    slowTls = createHttpsServer(certificate, slowly);
    await listen(slowTls);
  }
});
afterAll(async () => {
  vi.unstubAllEnvs();
  for (const server of [slow, slowTls]) {
    if (!server) continue;
    server.closeAllConnections();
    await close(server);
  }
  await close(silent);
  if (certificateDir) rmSync(certificateDir, { recursive: true, force: true });
});

/** A put of UPLOAD and a get of DOWNLOAD on the slow store, each longer than twice the limit. */
async function keepsMoving(client: ObjectClient) {
  let started = performance.now();
  expect(await client.put('originals/a/b', UPLOAD)).toBe(true);
  expect(performance.now() - started).toBeGreaterThan(2 * SLOW.silenceMs);
  started = performance.now();
  const bytes = await client.get('originals/a/b');
  expect(performance.now() - started).toBeGreaterThan(2 * SLOW.silenceMs);
  expect(Buffer.from(bytes ?? []).equals(DOWNLOAD)).toBe(true);
}

describe.each(ADAPTERS)('$name', ({ open, tries, worstMs, dropped }) => {
  it('fails a get and a put on a store that goes silent, as on a dropped connection', {
    timeout: 40_000,
  }, async () => {
    const client = await open(urlOf(silent), SILENT);
    connections = 0;
    const started = performance.now();
    const [get, put] = await Promise.allSettled([
      client.get('originals/a/b'),
      client.put('originals/a/b', randomBytes(1024)),
    ]);
    const ms = performance.now() - started;
    for (const call of [get, put]) {
      expect(call.status).toBe('rejected');
      expect((call as PromiseRejectedResult).reason).toMatchObject(dropped);
    }
    expect(ms).toBeGreaterThanOrEqual(SILENT.silenceMs);
    expect(ms).toBeLessThan(worstMs);
    expect(connections).toBe(2 * tries);
  });

  it('never cuts a put or a get that keeps moving, however long it takes', {
    timeout: 40_000,
  }, async () => {
    await keepsMoving(await open(urlOf(slow), SLOW));
  });

  // Over TLS the socket Node times shows no movement while the upload drains: silence-agent.ts
  // reads the TCP queue beneath it, from a field Node does not document. When this case fails
  // after a Node upgrade, check that the field is still where tcpQueued reads it.
  it('never cuts a put or a get that keeps moving over HTTPS', {
    timeout: 40_000,
  }, async (context) => {
    certificateFor(context);
    const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0'); // the certificate is self-signed
    try {
      await keepsMoving(await open(urlOf(slowTls as HttpsServer, 'https'), SLOW));
    } finally {
      vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', before);
    }
  });
});

describe('S3 with more calls at once than it keeps connections', () => {
  it('opens at most 50, as on main, and a call that waits for one past the connect limit still goes through', async () => {
    // Holds every call until 50 wait, then for 2 s more, past the connect limit and all three
    // tries of a call that times out on it, and then answers them all. Meanwhile the calls past
    // the first 50 wait for a connection to come free. Counts the connections that carry a call:
    // on a busy machine one can take longer than the connect limit, and the client opens another.
    const used = new Set<unknown>();
    let released = false;
    const held: ServerResponse[] = [];
    const answer = (response: ServerResponse) => response.writeHead(204).end();
    const server = createHttpServer((request, response) => {
      request.resume();
      used.add(request.socket);
      if (released) return answer(response);
      held.push(response);
      if (held.length !== 50) return;
      setTimeout(() => {
        released = true;
        for (const waiting of held) answer(waiting);
      }, 2_000);
    });
    await listen(server);
    try {
      const client = await openS3Bucket(urlOf(server), { connectMs: 300, silenceMs: 5_000 });
      const calls = Array.from({ length: 60 }, (_, at) => client.delete(`originals/a/${at}`));
      await Promise.all(calls);
      expect(used.size).toBe(50);
    } finally {
      server.closeAllConnections();
      await close(server);
    }
  });
});

describe('Azure Blob Storage behind a proxy', () => {
  it('sends its calls through the proxy HTTP_PROXY names, not through the silence agent', async () => {
    // A proxy that answers each call itself: no such blob.
    const seen: string[] = [];
    const proxy = createHttpServer((request, response) => {
      seen.push(request.url ?? '');
      request.resume();
      response.writeHead(404, { 'x-ms-error-code': 'BlobNotFound' });
      response.end();
    });
    await listen(proxy);
    vi.stubEnv('HTTP_PROXY', urlOf(proxy));
    try {
      const client = await openAzure(urlOf(slow), SILENT);
      expect(await client.get('originals/a/b')).toBeNull();
      expect(seen).toEqual([`${urlOf(slow)}/onebrain/records/originals/a/b`]);
    } finally {
      vi.stubEnv('HTTP_PROXY', undefined);
      proxy.closeAllConnections();
      await close(proxy);
    }
  });
});

describe('the agent the file stores connect through', () => {
  it('gives a reused socket the silence limit again, whatever Keep-Alive timeout the server sent', async () => {
    // The second answer comes after 1.5 s, past the 1 s Node keeps a socket for Keep-Alive timeout=2.
    let answered = 0;
    const server = createHttpServer((request, response) => {
      request.resume();
      setTimeout(() => response.end('done'), answered++ === 0 ? 0 : 1_500);
    });
    server.keepAliveTimeout = 2_000;
    await listen(server);
    const agent = silenceAgent('http:', { connectMs: 1_000, silenceMs: 3_000 });
    const get = () =>
      new Promise<{ reused: boolean; body: string }>((resolve, reject) => {
        const request = httpRequest(urlOf(server), { agent }, (response) => {
          let body = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => {
            body += chunk;
          });
          response.on('end', () => resolve({ reused: request.reusedSocket, body }));
        });
        request.on('error', reject);
        request.end();
      });
    try {
      expect(await get()).toEqual({ reused: false, body: 'done' });
      expect(await get()).toEqual({ reused: true, body: 'done' });
    } finally {
      agent.destroy();
      server.closeAllConnections();
      await close(server);
    }
  });

  it('cuts an HTTPS upload the store stops reading, after up to about three limits', async (context) => {
    // Completes the TLS handshake, then reads nothing: the upload fills the buffers and stops. A
    // paused socket never sees the client go, so the test closes it.
    const accepted: TLSSocket[] = [];
    const stalled = createTlsServer(certificateFor(context), (socket) => {
      accepted.push(socket);
      socket.on('error', () => {});
      socket.pause();
    });
    await listen(stalled);
    const limits = { connectMs: 1_000, silenceMs: 300 };
    const agent = silenceAgent('https:', limits);
    try {
      const started = performance.now();
      const error = await new Promise<unknown>((resolve) => {
        const request = httpsRequest(
          `${urlOf(stalled, 'https')}/`,
          // The certificate is self-signed and names no address.
          {
            method: 'PUT',
            agent,
            ca: certificateFor(context).cert,
            checkServerIdentity: () => undefined,
          },
          () => resolve(new Error('the stalled store answered')),
        );
        request.on('error', resolve);
        request.end(UPLOAD);
      });
      const ms = performance.now() - started;
      expect(error).toMatchObject({ code: 'ECONNRESET' });
      expect(ms).toBeGreaterThanOrEqual(limits.silenceMs);
      expect(ms).toBeLessThan(6 * limits.silenceMs + 1_000);
    } finally {
      agent.destroy();
      for (const socket of accepted) socket.destroy();
      await close(stalled);
    }
  });
});
