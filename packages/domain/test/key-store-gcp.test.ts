// Task 08: the Google Cloud KMS key store. Cloud KMS has no emulator, so the store runs on a fake
// of its client that binds the additional authenticated data as Cloud KMS does. One test runs the
// real client offline, where its sign-in fails.
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { loadEnv, log } from '@onebrain/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createGcpKms, type GcpKmsClient, openGcpKms } from '../src/crypto/gcp-kms.ts';
import { KEY_SERVICE_LIMITS } from '../src/crypto/key-service.ts';
import { DomainError } from '../src/errors.ts';

const NAME = 'projects/onebrain/locations/europe-west1/keyRings/onebrain/cryptoKeys/workspace-kek';
const OTHER = 'projects/onebrain/locations/europe-west1/keyRings/onebrain/cryptoKeys/old-kek';

type Call = { method: 'encrypt' | 'decrypt'; name: string; aad: string; timeout: number };

/**
 * A stand-in for KeyManagementServiceClient: AES-256-GCM under a key it never shows, with the
 * additional authenticated data bound to the ciphertext. Like Cloud KMS it answers a wrong one,
 * or bytes it did not make, with gRPC's INVALID_ARGUMENT (3). down(code) makes every later call
 * fail with that code, as an unreachable or overloaded service does; silent(true) makes every
 * later call wait for good, its timeout ignored.
 */
function fakeKms() {
  const key = randomBytes(32);
  const calls: Call[] = [];
  let failWith: number | null = null;
  let waits = false;
  const grpcError = (code: number) => Object.assign(new Error(`${code}: fake Cloud KMS`), { code });
  const record = async (method: Call['method'], name: string, aad: Uint8Array, timeout: number) => {
    calls.push({ method, name, aad: Buffer.from(aad).toString(), timeout });
    if (waits) await new Promise<never>(() => {});
    if (failWith !== null) throw grpcError(failWith);
  };
  const client: GcpKmsClient = {
    async encrypt(request, options) {
      await record('encrypt', request.name, request.additionalAuthenticatedData, options.timeout);
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(request.additionalAuthenticatedData);
      const sealed = Buffer.concat([cipher.update(request.plaintext), cipher.final()]);
      return [{ ciphertext: Buffer.concat([iv, cipher.getAuthTag(), sealed]) }];
    },
    async decrypt(request, options) {
      await record('decrypt', request.name, request.additionalAuthenticatedData, options.timeout);
      const bytes = Buffer.from(request.ciphertext);
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
        decipher.setAAD(request.additionalAuthenticatedData);
        decipher.setAuthTag(bytes.subarray(12, 28));
        return [
          { plaintext: Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]) },
        ];
      } catch {
        throw grpcError(3);
      }
    },
  };
  return {
    client,
    calls,
    down(code: number) {
      failWith = code;
    },
    silent(on: boolean) {
      waits = on;
    },
  };
}

describe('the Google Cloud KMS store', () => {
  it('builds its keyRef from GCP_KMS_KEY_NAME alone', async () => {
    const store = await openGcpKms(loadEnv({ KEY_STORE: 'gcp', GCP_KMS_KEY_NAME: NAME }));
    expect(store.keyRef()).toBe(`gcp:${NAME}`);
  });

  it('answers busy on the real client when sign-in fails, and does not crash the process', async () => {
    // No credentials file and no metadata server: the real client's sign-in fails offline.
    vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', '/nonexistent/creds.json');
    vi.stubEnv('METADATA_SERVER_DETECTION', 'none');
    try {
      // No memory of the failure, so the second call reaches the client too.
      const store = await openGcpKms(loadEnv({ KEY_STORE: 'gcp', GCP_KMS_KEY_NAME: NAME }), {
        ...KEY_SERVICE_LIMITS,
        rememberMs: 0,
      });
      // Twice: after the failed sign-in, the second call starts a new client and fails the same way.
      for (let attempt = 0; attempt < 2; attempt++) {
        const error = await store
          .wrap(randomUUID(), randomBytes(32))
          .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(DomainError);
        expect((error as DomainError).code).toBe('busy');
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses a setting that is not a crypto key name', async () => {
    const keyRing = 'projects/onebrain/locations/europe-west1/keyRings/onebrain';
    for (const name of [`${NAME}/cryptoKeyVersions/1`, keyRing, 'workspace-kek']) {
      await expect(
        openGcpKms(loadEnv({ KEY_STORE: 'gcp', GCP_KMS_KEY_NAME: name })),
      ).rejects.toThrow('GCP_KMS_KEY_NAME must be a crypto key name');
    }
  });

  it('wraps and unwraps a data key on the key named, the workspace id bound, 10 s the first call and 3 s each after', async () => {
    const kms = fakeKms();
    const store = createGcpKms(NAME, kms.client);
    const workspaceId = randomUUID();
    const dataKey = randomBytes(32);
    const wrapped = await store.wrap(workspaceId, dataKey);
    expect(wrapped.keyRef).toBe(`gcp:${NAME}`);
    expect(Buffer.from(wrapped.wrappedKey).includes(dataKey)).toBe(false);
    const unwrapped = await store.unwrap(workspaceId, wrapped.wrappedKey, wrapped.keyRef);
    expect(Buffer.from(unwrapped).equals(dataKey)).toBe(true);
    // The first call after a start may sign in first: it gets 10 s.
    expect(kms.calls).toEqual([
      { method: 'encrypt', name: NAME, aad: workspaceId, timeout: 10_000 },
      { method: 'decrypt', name: NAME, aad: workspaceId, timeout: 3_000 },
    ]);
  });

  it('refuses to unwrap a key for another workspace id', async () => {
    const store = createGcpKms(NAME, fakeKms().client);
    const { wrappedKey, keyRef } = await store.wrap(randomUUID(), randomBytes(32));
    const error = await store
      .unwrap(randomUUID(), wrappedKey, keyRef)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DomainError);
    expect((error as Error).message).toBe(
      'Cloud KMS refused the wrapped key: it belongs to another workspace or another key',
    );
  });

  it('refuses a key another key wrapped, naming both, without calling Cloud KMS', async () => {
    const kms = fakeKms();
    const store = createGcpKms(NAME, kms.client);
    const workspaceId = randomUUID();
    const { wrappedKey } = await store.wrap(workspaceId, randomBytes(32));
    await expect(store.unwrap(workspaceId, wrappedKey, `gcp:${OTHER}`)).rejects.toThrow(
      `The workspace key was wrapped with gcp:${OTHER}, but GCP_KMS_KEY_NAME names gcp:${NAME}`,
    );
    expect(kms.calls).toHaveLength(1);
  });

  it('answers busy (503) when Cloud KMS does not answer, and refuses a key that is not 32 bytes', async () => {
    const kms = fakeKms();
    // No memory of the failure, so each code reaches the client.
    const store = createGcpKms(NAME, kms.client, { ...KEY_SERVICE_LIMITS, rememberMs: 0 });
    await expect(store.wrap(randomUUID(), randomBytes(16))).rejects.toThrow(
      'A workspace data key is 32 bytes',
    );
    const workspaceId = randomUUID();
    const { wrappedKey, keyRef } = await store.wrap(workspaceId, randomBytes(32));
    for (const { code, call } of [
      { code: 14, call: () => store.wrap(randomUUID(), randomBytes(32)) }, // UNAVAILABLE
      { code: 4, call: () => store.unwrap(workspaceId, wrappedKey, keyRef) }, // DEADLINE_EXCEEDED
      { code: 9, call: () => store.unwrap(workspaceId, wrappedKey, keyRef) }, // key version disabled
    ]) {
      kms.down(code);
      const error = await call().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('busy');
      expect((error as DomainError).extra).toEqual({ retryAfterSeconds: 30 });
    }
  });
});

describe('the Google Cloud KMS store when Cloud KMS does not answer', () => {
  const elapsed = async (call: () => Promise<unknown>) => {
    const started = performance.now();
    const error = await call().catch((caught: unknown) => caught);
    return { error, ms: performance.now() - started };
  };
  const isBusy = (error: unknown) => error instanceof DomainError && error.code === 'busy';

  it('gives a call up after the limit, then answers busy at once for the memory window without calling Cloud KMS', async () => {
    const kms = fakeKms();
    const store = createGcpKms(NAME, kms.client, { callMs: 200, signInMs: 200, rememberMs: 1_000 });
    const workspaceId = randomUUID();
    const dataKey = randomBytes(32);
    const wrapped = await store.wrap(workspaceId, dataKey);
    kms.silent(true);
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      const first = await elapsed(() => store.wrap(randomUUID(), randomBytes(32)));
      expect(isBusy(first.error)).toBe(true);
      expect(first.ms).toBeGreaterThanOrEqual(190);
      expect(first.ms).toBeLessThan(2_000);
      expect(kms.calls).toHaveLength(2);

      // Within the window: busy at once, Cloud KMS is not called, and nothing more is logged.
      const skipped = await elapsed(() =>
        store.unwrap(workspaceId, wrapped.wrappedKey, wrapped.keyRef),
      );
      expect(isBusy(skipped.error)).toBe(true);
      expect((skipped.error as DomainError).extra).toEqual({ retryAfterSeconds: 30 });
      expect(skipped.ms).toBeLessThan(100);
      expect(kms.calls).toHaveLength(2);
      expect(warned).toHaveBeenCalledTimes(1);
      expect(warned.mock.calls[0]?.[1]).toEqual({ name: 'TimeoutError', code: null });

      // After it, the next call goes to Cloud KMS again.
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      kms.silent(false);
      const unwrapped = await store.unwrap(workspaceId, wrapped.wrappedKey, wrapped.keyRef);
      expect(Buffer.from(unwrapped).equals(dataKey)).toBe(true);
      expect(kms.calls).toHaveLength(3);
    } finally {
      warned.mockRestore();
    }
  });

  it('gives a call that starts while the first after a start is still out only what is left of the sign-in limit', async () => {
    const kms = fakeKms();
    kms.silent(true);
    const store = createGcpKms(NAME, kms.client, { callMs: 150, signInMs: 1_200, rememberMs: 0 });
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      const first = elapsed(() => store.wrap(randomUUID(), randomBytes(32)));
      await new Promise((resolve) => setTimeout(resolve, 600));
      const second = await elapsed(() => store.wrap(randomUUID(), randomBytes(32)));
      const { error, ms } = await first;
      expect(isBusy(error) && isBusy(second.error)).toBe(true);
      expect(ms).toBeGreaterThanOrEqual(1_190);
      // The second ends about when the first does, not 1.2 s after it started.
      expect(second.ms).toBeLessThan(1_000);
      expect(kms.calls[0]?.timeout).toBe(1_200);
      expect(kms.calls[1]?.timeout).toBeGreaterThanOrEqual(150);
      expect(kms.calls[1]?.timeout).toBeLessThan(1_000);
    } finally {
      warned.mockRestore();
    }
  });

  it('does not remember a refused ciphertext: the next call goes to Cloud KMS', async () => {
    const kms = fakeKms();
    const store = createGcpKms(NAME, kms.client);
    for (const attempt of [1, 2]) {
      const error = await store
        .unwrap(randomUUID(), randomBytes(60), `gcp:${NAME}`)
        .catch((caught: unknown) => caught);
      expect(error).not.toBeInstanceOf(DomainError);
      expect((error as Error).message).toBe(
        'Cloud KMS refused the wrapped key: it belongs to another workspace or another key',
      );
      expect(kms.calls).toHaveLength(attempt);
    }
  });
});

describe('the Google Cloud KMS store when its access token does not come', () => {
  /**
   * The client module, faked: a client that starts, then fetches its access token as `token` says
   * (on every call too, as the real one does before it sends), and whose calls never answer.
   */
  let token: 'ok' | 'refused' | 'never' = 'ok';
  const accessToken = () =>
    token === 'ok'
      ? Promise.resolve('fake-access-token')
      : token === 'refused'
        ? Promise.reject(new Error('the token fetch was refused'))
        : new Promise<never>(() => {});
  beforeAll(() => {
    vi.doMock('@google-cloud/kms', () => ({
      KeyManagementServiceClient: class {
        auth = { getAccessToken: accessToken };
        async initialize() {}
        async encrypt() {
          await accessToken();
          return new Promise<never>(() => {});
        }
      },
    }));
  });
  afterAll(() => {
    vi.doUnmock('@google-cloud/kms');
  });
  const limits = { callMs: 150, signInMs: 1_000, rememberMs: 0 };
  const open = () => openGcpKms(loadEnv({ KEY_STORE: 'gcp', GCP_KMS_KEY_NAME: NAME }), limits);
  const wrapOn = (store: Awaited<ReturnType<typeof open>>) => async () => {
    const started = performance.now();
    const error = await store
      .wrap(randomUUID(), randomBytes(32))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe('busy');
    return performance.now() - started;
  };

  it('gives up a fetch that never ends at the limit', async () => {
    token = 'never';
    const wrap = wrapOn(await open());
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      const afterStart = await wrap();
      expect(afterStart).toBeGreaterThanOrEqual(990);
      expect(afterStart).toBeLessThan(2_000);
      expect(await wrap()).toBeLessThan(900);
    } finally {
      warned.mockRestore();
    }
  });

  it('gives the first call after a refused fetch the sign-in limit, the client already started', async () => {
    token = 'ok';
    const wrap = wrapOn(await open());
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      expect(await wrap()).toBeGreaterThanOrEqual(990);
      expect(await wrap()).toBeLessThan(900);
      token = 'refused';
      expect(await wrap()).toBeLessThan(900);
      token = 'ok';
      expect(await wrap()).toBeGreaterThanOrEqual(990);
      expect(await wrap()).toBeLessThan(900);
    } finally {
      warned.mockRestore();
    }
  });
});
