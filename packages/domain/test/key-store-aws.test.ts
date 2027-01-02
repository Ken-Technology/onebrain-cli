// Task 07: the AWS KMS key store. Encrypt and decrypt run on local-kms (scripts/emulators.sh); the
// settings and the answer when KMS is down need no emulator.
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  CreateKeyCommand,
  DecryptCommand,
  DisableKeyCommand,
  EnableKeyCommand,
  KMSClient,
} from '@aws-sdk/client-kms';
import { loadEnv, log } from '@onebrain/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openAwsKms } from '../src/crypto/aws-kms.ts';
import { KEY_SERVICE_LIMITS } from '../src/crypto/key-service.ts';
import { DomainError } from '../src/errors.ts';

const KMS = (process.env.LOCAL_KMS_URL ?? '').replace(/\/$/, '');
// Skipped where the emulators are not running; CI always runs them, so there it fails instead.
if (KMS === '' && process.env.CI === 'true') {
  throw new Error('LOCAL_KMS_URL is not set: CI starts the emulators with scripts/emulators.sh');
}

/** A key ARN in AWS's own example account: no such key exists anywhere. */
const ARN = 'arn:aws:kms:eu-west-2:111122223333:key/6f1c2b8e-4d0a-4c39-9a51-2f7d3e8b9c10';
const envFor = (arn: string, endpoint: string) =>
  loadEnv({ KEY_STORE: 'aws', AWS_KMS_KEY_ARN: arn, AWS_KMS_ENDPOINT: endpoint });

beforeAll(() => {
  // The SDK signs every call, so it needs a key to sign with; local-kms checks none.
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'onebrain-test');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'onebrain-test-secret');
});
afterAll(() => {
  vi.unstubAllEnvs();
});

/** A port nothing listens on, and none the system hands out: one just let go may be another process's by then. */
const CLOSED_PORT = 2;

describe('the AWS KMS store with no KMS to call', () => {
  it('builds its keyRef from AWS_KMS_KEY_ARN alone', async () => {
    const store = await openAwsKms(envFor(ARN, `http://127.0.0.1:${CLOSED_PORT}`));
    expect(store.keyRef()).toBe(`aws:${ARN}`);
  });

  it('refuses a setting that is not a key ARN', async () => {
    for (const arn of ['alias/onebrain', 'arn:aws:kms:eu-west-2:111122223333:alias/onebrain']) {
      await expect(openAwsKms(loadEnv({ KEY_STORE: 'aws', AWS_KMS_KEY_ARN: arn }))).rejects.toThrow(
        'AWS_KMS_KEY_ARN must be a KMS key ARN',
      );
    }
  });

  it('answers busy (503) when KMS does not answer, and refuses a key that is not 32 bytes', async () => {
    // No memory of the failure, so the unwrap reaches KMS too.
    const store = await openAwsKms(envFor(ARN, `http://127.0.0.1:${CLOSED_PORT}`), {
      ...KEY_SERVICE_LIMITS,
      rememberMs: 0,
    });
    await expect(store.wrap(randomUUID(), randomBytes(16))).rejects.toThrow(
      'A workspace data key is 32 bytes',
    );
    for (const call of [
      () => store.wrap(randomUUID(), randomBytes(32)),
      () => store.unwrap(randomUUID(), randomBytes(184), store.keyRef()),
    ]) {
      const error = await call().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('busy');
      expect((error as DomainError).extra).toEqual({ retryAfterSeconds: 30 });
    }
  });
});

describe.skipIf(KMS === '')('the AWS KMS store on local-kms', () => {
  /** Calls KMS directly, as an operator or another program would. */
  let admin: KMSClient;
  /** The key the store under test holds, and a second key for a key it does not hold. */
  let arn = '';
  let otherArn = '';
  beforeAll(async () => {
    admin = new KMSClient({ region: 'eu-west-2', endpoint: KMS });
    const create = async () =>
      (await admin.send(new CreateKeyCommand({ Description: 'onebrain test' }))).KeyMetadata?.Arn ??
      '';
    arn = await create();
    otherArn = await create();
  });
  afterAll(() => {
    admin.destroy();
  });
  const open = () => openAwsKms(envFor(arn, KMS));

  it('encrypts and decrypts a data key under aws:<key ARN>', async () => {
    const store = await open();
    expect(store.keyRef()).toBe(`aws:${arn}`);
    const workspaceId = randomUUID();
    const dataKey = randomBytes(32);
    const wrapped = await store.wrap(workspaceId, dataKey);
    expect(wrapped.keyRef).toBe(`aws:${arn}`);
    expect(Buffer.from(wrapped.wrappedKey).includes(dataKey)).toBe(false);
    const unwrapped = await store.unwrap(workspaceId, wrapped.wrappedKey, wrapped.keyRef);
    expect(Buffer.from(unwrapped).equals(dataKey)).toBe(true);
  });

  it('refuses to unwrap a key for another workspace id', async () => {
    const store = await open();
    const { wrappedKey, keyRef } = await store.wrap(randomUUID(), randomBytes(32));
    const error = await store
      .unwrap(randomUUID(), wrappedKey, keyRef)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DomainError);
    expect((error as Error).message).toBe(
      'AWS KMS refused the wrapped key: it belongs to another workspace or another key',
    );
  });

  it('refuses a key another key wrapped, naming both', async () => {
    const store = await open();
    const workspaceId = randomUUID();
    const { wrappedKey } = await store.wrap(workspaceId, randomBytes(32));
    await expect(store.unwrap(workspaceId, wrappedKey, `aws:${ARN}`)).rejects.toThrow(
      `The workspace key was wrapped with aws:${ARN}, but AWS_KMS_KEY_ARN names aws:${arn}`,
    );
  });

  it('refuses a key another KMS key wrapped, even under its own keyRef', async () => {
    const other = await openAwsKms(envFor(otherArn, KMS));
    const store = await open();
    const workspaceId = randomUUID();
    const { wrappedKey } = await other.wrap(workspaceId, randomBytes(32));
    const error = await store
      .unwrap(workspaceId, wrappedKey, store.keyRef())
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DomainError);
    expect((error as Error).message).toBe(
      'AWS KMS refused the wrapped key: it belongs to another workspace or another key',
    );
  });

  it('answers busy (503) while the key is disabled, and opens the key again once enabled', async () => {
    // No memory of the failure, so the unwrap right after the key is enabled reaches KMS.
    const store = await openAwsKms(envFor(arn, KMS), { ...KEY_SERVICE_LIMITS, rememberMs: 0 });
    const workspaceId = randomUUID();
    const dataKey = randomBytes(32);
    const { wrappedKey, keyRef } = await store.wrap(workspaceId, dataKey);
    // KMS answers a disabled key with DisabledException and HTTP 400, as it does a bad ciphertext.
    await admin.send(new DisableKeyCommand({ KeyId: arn }));
    try {
      const error = await store
        .unwrap(workspaceId, wrappedKey, keyRef)
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('busy');
      expect((error as DomainError).extra).toEqual({ retryAfterSeconds: 30 });
    } finally {
      await admin.send(new EnableKeyCommand({ KeyId: arn }));
    }
    const unwrapped = await store.unwrap(workspaceId, wrappedKey, keyRef);
    expect(Buffer.from(unwrapped).equals(dataKey)).toBe(true);
  });

  it('binds the wrapped key to the context { workspaceId }, so KMS opens it with that context', async () => {
    // Every key already stored on an AWS install was wrapped with this exact context: renaming
    // it would leave them all unopenable.
    const store = await open();
    const workspaceId = randomUUID();
    const dataKey = randomBytes(32);
    const { wrappedKey } = await store.wrap(workspaceId, dataKey);
    const { Plaintext } = await admin.send(
      new DecryptCommand({
        KeyId: arn,
        CiphertextBlob: wrappedKey,
        EncryptionContext: { workspaceId },
      }),
    );
    expect(Buffer.from(Plaintext ?? new Uint8Array()).equals(dataKey)).toBe(true);
  });
});

describe('the AWS KMS store when KMS does not answer', () => {
  /**
   * KMS's JSON API on a local server: silent (it never answers), ok (Encrypt gives 64 bytes,
   * Decrypt 32), or refused (InvalidCiphertextException). `requests` counts what reached it.
   */
  let answer: 'silent' | 'ok' | 'refused' = 'silent';
  let requests = 0;
  const server = createHttpServer((request, response) => {
    requests++;
    request.resume();
    request.on('end', () => {
      if (answer === 'silent') return;
      const json = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/x-amz-json-1.1' });
        response.end(JSON.stringify(body));
      };
      if (answer === 'refused') {
        json(400, { __type: 'InvalidCiphertextException', message: 'refused by the test' });
      } else if (String(request.headers['x-amz-target']).endsWith('.Encrypt')) {
        json(200, { KeyId: ARN, CiphertextBlob: randomBytes(64).toString('base64') });
      } else {
        json(200, { KeyId: ARN, Plaintext: randomBytes(32).toString('base64') });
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
  const elapsed = async (call: () => Promise<unknown>) => {
    const started = performance.now();
    const error = await call().catch((caught: unknown) => caught);
    return { error, ms: performance.now() - started };
  };
  const isBusy = (error: unknown) => error instanceof DomainError && error.code === 'busy';

  it('gives a call up after the limit, then answers busy at once for the memory window without calling KMS', async () => {
    answer = 'silent';
    requests = 0;
    const store = await openAwsKms(envFor(ARN, endpoint), {
      callMs: 200,
      signInMs: 200,
      rememberMs: 1_000,
    });
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      const first = await elapsed(() => store.wrap(randomUUID(), randomBytes(32)));
      expect(isBusy(first.error)).toBe(true);
      expect(first.ms).toBeGreaterThanOrEqual(190);
      expect(first.ms).toBeLessThan(2_000);
      expect(requests).toBe(1);

      // Within the window: busy at once, KMS is not called, and nothing more is logged.
      const skipped = await elapsed(() =>
        store.unwrap(randomUUID(), randomBytes(184), store.keyRef()),
      );
      expect(isBusy(skipped.error)).toBe(true);
      expect((skipped.error as DomainError).extra).toEqual({ retryAfterSeconds: 30 });
      expect(skipped.ms).toBeLessThan(100);
      expect(requests).toBe(1);
      expect(warned).toHaveBeenCalledTimes(1);
      expect(warned.mock.calls[0]?.[1]).toEqual({ name: 'TimeoutError', status: null });

      // After it, the next call goes to KMS again.
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      answer = 'ok';
      const wrapped = await store.wrap(randomUUID(), randomBytes(32));
      expect(wrapped.wrappedKey).toHaveLength(64);
      expect(requests).toBe(2);
    } finally {
      warned.mockRestore();
    }
  });

  it('does not remember a refused ciphertext: the next call goes to KMS', async () => {
    answer = 'refused';
    requests = 0;
    const store = await openAwsKms(envFor(ARN, endpoint));
    for (const attempt of [1, 2]) {
      const error = await store
        .unwrap(randomUUID(), randomBytes(184), store.keyRef())
        .catch((caught: unknown) => caught);
      expect(error).not.toBeInstanceOf(DomainError);
      expect((error as Error).message).toBe(
        'AWS KMS refused the wrapped key: it belongs to another workspace or another key',
      );
      expect(requests).toBe(attempt);
    }
  });

  it('gives the first call after a start, and the first after the credentials failed to load, the sign-in limit', async () => {
    answer = 'silent';
    requests = 0;
    const limits = { callMs: 150, signInMs: 1_500, rememberMs: 0 };
    const wrapOn = (store: Awaited<ReturnType<typeof openAwsKms>>) => () =>
      elapsed(() => store.wrap(randomUUID(), randomBytes(32)));
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      const wrap = wrapOn(await openAwsKms(envFor(ARN, endpoint), limits));
      const afterStart = await wrap();
      expect(isBusy(afterStart.error)).toBe(true);
      expect(afterStart.ms).toBeGreaterThanOrEqual(1_490);
      const next = await wrap();
      expect(isBusy(next.error)).toBe(true);
      expect(next.ms).toBeLessThan(1_000);
      expect(requests).toBe(2);

      // A store opened with no keys anywhere the SDK looks: loading them fails, nothing is sent.
      const nowhere = '/nonexistent/onebrain-task-29';
      vi.stubEnv('AWS_ACCESS_KEY_ID', undefined);
      vi.stubEnv('AWS_SECRET_ACCESS_KEY', undefined);
      vi.stubEnv('AWS_PROFILE', undefined);
      vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', `${nowhere}/credentials`);
      vi.stubEnv('AWS_CONFIG_FILE', `${nowhere}/config`);
      vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true');
      const signingIn = wrapOn(await openAwsKms(envFor(ARN, endpoint), limits));
      let refused: { error: unknown; ms: number };
      try {
        refused = await signingIn();
      } finally {
        vi.stubEnv('AWS_ACCESS_KEY_ID', 'onebrain-test');
        vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'onebrain-test-secret');
      }
      expect(isBusy(refused.error)).toBe(true);
      expect(warned.mock.calls.at(-1)?.[1]).toMatchObject({ name: 'CredentialsProviderError' });
      expect(requests).toBe(2);

      const afterRefusal = await signingIn();
      expect(isBusy(afterRefusal.error)).toBe(true);
      expect(afterRefusal.ms).toBeGreaterThanOrEqual(1_490);
      const again = await signingIn();
      expect(isBusy(again.error)).toBe(true);
      expect(again.ms).toBeLessThan(1_000);
      expect(requests).toBe(4);
    } finally {
      warned.mockRestore();
    }
  });
});
