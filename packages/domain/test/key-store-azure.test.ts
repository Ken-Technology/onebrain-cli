// Task 06: the Azure Key Vault key store. Wrap and unwrap run on lowkey-vault
// (scripts/emulators.sh); the settings and the answer when the vault is down need no emulator.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { TokenCredential } from '@azure/identity';
import { type CryptographyClientOptions, KeyClient } from '@azure/keyvault-keys';
import { loadEnv, log } from '@onebrain/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAzureKeyVault, openAzureKeyVault } from '../src/crypto/azure-key-vault.ts';
import { KEY_SERVICE_LIMITS } from '../src/crypto/key-service.ts';
import { DomainError } from '../src/errors.ts';

const VAULT = (process.env.LOWKEY_VAULT_URL ?? '').replace(/\/$/, '');
// Skipped where the emulators are not running; CI always runs them, so there it fails instead.
if (VAULT === '' && process.env.CI === 'true') {
  throw new Error('LOWKEY_VAULT_URL is not set: CI starts the emulators with scripts/emulators.sh');
}

/** lowkey-vault takes any bearer token; no real vault ever sees this credential. */
const anyToken: TokenCredential = {
  getToken: async () => ({ token: 'lowkey-vault', expiresOnTimestamp: Date.now() + 3_600_000 }),
};
/** The emulator answers the sign-in challenge for its own host, not for the address dialled. */
const EMULATOR = { disableChallengeResourceVerification: true };
const VERSION = '0123456789abcdef0123456789abcdef';
const KEY_ID = `https://acme-vault.vault.azure.net/keys/workspace-kek/${VERSION}`;
const KEY_REF = `azure:acme-vault/workspace-kek/${VERSION}`;

/** A port nothing listens on, and none the system hands out: one just let go may be another process's by then. */
const CLOSED_PORT = 2;

describe('the Azure Key Vault store with no vault to call', () => {
  it('builds its keyRef from AZURE_KEY_VAULT_KEY_ID alone', async () => {
    const env = loadEnv({ KEY_STORE: 'azure', AZURE_KEY_VAULT_KEY_ID: KEY_ID });
    const store = await openAzureKeyVault(env);
    expect(store.keyRef()).toBe(`azure:acme-vault/workspace-kek/${VERSION}`);
  });

  it('refuses a key identifier with no version', async () => {
    const env = loadEnv({
      KEY_STORE: 'azure',
      AZURE_KEY_VAULT_KEY_ID: 'https://acme-vault.vault.azure.net/keys/workspace-kek',
    });
    await expect(openAzureKeyVault(env)).rejects.toThrow(
      "AZURE_KEY_VAULT_KEY_ID must be the key's full identifier, version included",
    );
  });

  // The SDK refuses the first at open with a message that shows the identifier, and sends no call
  // for the second ("The request URL must use HTTPS"), so every read would answer busy forever.
  it.each([
    ['a trailing slash', `${KEY_ID}/`],
    ['http', KEY_ID.replace('https:', 'http:')],
  ])('refuses a key identifier with %s, without showing it', async (_case, keyId) => {
    const env = loadEnv({ KEY_STORE: 'azure', AZURE_KEY_VAULT_KEY_ID: keyId });
    const error = await openAzureKeyVault(env).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(
      /^AZURE_KEY_VAULT_KEY_ID must be the key's full identifier, version included/,
    );
    expect((error as Error).message).not.toContain('workspace-kek');
  });

  it('answers busy (503) when the vault does not answer, and refuses a key that is not 32 bytes', async () => {
    const keyId = `https://127.0.0.1:${CLOSED_PORT}/keys/workspace-kek/${VERSION}`;
    // No memory of the failure, so the unwrap reaches the vault too.
    const store = await createAzureKeyVault(
      keyId,
      anyToken,
      { retryOptions: { maxRetries: 0 } },
      { ...KEY_SERVICE_LIMITS, rememberMs: 0 },
    );
    await expect(store.wrap(randomUUID(), randomBytes(16))).rejects.toThrow(
      'A workspace data key is 32 bytes',
    );
    for (const call of [
      () => store.wrap(randomUUID(), randomBytes(32)),
      () => store.unwrap(randomUUID(), randomBytes(256), store.keyRef()),
    ]) {
      const error = await call().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('busy');
      expect((error as DomainError).extra).toEqual({ retryAfterSeconds: 30 });
    }
  });
});

describe.skipIf(VAULT === '')('the Azure Key Vault store on lowkey-vault', () => {
  let keyId = '';
  let keyRef = '';
  beforeAll(async () => {
    // lowkey-vault's certificate is its own. Only this file's process trusts it, for these tests.
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
    const name = `onebrain-${randomBytes(6).toString('hex')}`;
    // lowkey-vault gives a new key no operations unless asked (a real vault gives it all), the
    // SDK refuses a wrap the key does not list, and lowkey-vault wraps by encrypting.
    const key = await new KeyClient(VAULT, anyToken, EMULATOR).createRsaKey(name, {
      keySize: 2048,
      keyOps: ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey'],
    });
    const version = key.properties.version ?? '';
    keyId = `${VAULT}/keys/${name}/${version}`;
    keyRef = `azure:${new URL(VAULT).hostname.split('.')[0]}/${name}/${version}`;
  });
  afterAll(() => {
    vi.unstubAllEnvs();
  });
  const open = () => createAzureKeyVault(keyId, anyToken, EMULATOR);

  it('wraps and unwraps a data key, under a keyRef that names the key version', async () => {
    const store = await open();
    expect(store.keyRef()).toBe(keyRef);
    const workspaceId = randomUUID();
    const dataKey = randomBytes(32);
    const wrapped = await store.wrap(workspaceId, dataKey);
    expect(wrapped.keyRef).toBe(keyRef);
    expect(Buffer.from(wrapped.wrappedKey).includes(dataKey)).toBe(false);
    const unwrapped = await store.unwrap(workspaceId, wrapped.wrappedKey, wrapped.keyRef);
    expect(Buffer.from(unwrapped).equals(dataKey)).toBe(true);
  });

  it('refuses to unwrap a key for another workspace id', async () => {
    const store = await open();
    const { wrappedKey } = await store.wrap(randomUUID(), randomBytes(32));
    const error = await store
      .unwrap(randomUUID(), wrappedKey, keyRef)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DomainError);
    expect((error as Error).message).toBe('The workspace key was wrapped for another workspace');
  });

  it('refuses a key another key wrapped, naming both', async () => {
    const store = await open();
    const workspaceId = randomUUID();
    const { wrappedKey } = await store.wrap(workspaceId, randomBytes(32));
    await expect(store.unwrap(workspaceId, wrappedKey, 'azure:other/key/1')).rejects.toThrow(
      `The workspace key was wrapped with azure:other/key/1, but AZURE_KEY_VAULT_KEY_ID names ${keyRef}`,
    );
  });
});

/** Response headers as the SDK reads them (their type is in @azure/core-rest-pipeline, not a dependency here). */
function headers(entries: Record<string, string>) {
  const map = new Map(Object.entries(entries).map(([name, value]) => [name.toLowerCase(), value]));
  return {
    get: (name: string) => map.get(name.toLowerCase()),
    has: (name: string) => map.has(name.toLowerCase()),
    set: (name: string, value: string | number) => void map.set(name.toLowerCase(), String(value)),
    delete: (name: string) => void map.delete(name.toLowerCase()),
    toJSON: () => Object.fromEntries(map),
    [Symbol.iterator]: () => map.entries(),
  };
}

/**
 * A vault in memory behind the SDK's real pipeline: it answers the sign-in challenge, refuses the
 * key read (so the SDK sends every operation to the vault), and answers each wrapkey or unwrapkey
 * with `answer`, or never when that is null. `sent` keeps what each of those calls carried.
 */
function stubVault(
  answer: (value: Buffer) => {
    status: number;
    value?: Uint8Array;
    code?: string;
    message?: string;
  } | null,
) {
  const sent: { op: string; alg: string; value: Buffer }[] = [];
  const httpClient: NonNullable<CryptographyClientOptions['httpClient']> = {
    async sendRequest(request) {
      const reply = (status: number, body: unknown, extra: Record<string, string> = {}) => ({
        request,
        status,
        headers: headers({ 'content-type': 'application/json', ...extra }),
        bodyAsText: JSON.stringify(body),
      });
      if (!request.headers.get('authorization')) {
        return reply(
          401,
          {},
          {
            'www-authenticate':
              'Bearer authorization="https://login.microsoftonline.com/t", resource="https://vault.azure.net"',
          },
        );
      }
      if (request.method === 'GET') {
        return reply(403, { error: { code: 'Forbidden', message: 'stub' } });
      }
      const body = JSON.parse(String(request.body)) as { alg: string; value: string };
      const value = Buffer.from(body.value, 'base64url');
      sent.push({ op: new URL(request.url).pathname.split('/').pop() ?? '', alg: body.alg, value });
      const out = answer(value);
      if (!out) return new Promise<never>(() => {}); // a vault that never answers, abort or not
      return out.status === 200
        ? reply(200, { kid: KEY_ID, value: Buffer.from(out.value ?? []).toString('base64url') })
        : reply(out.status, {
            error: { code: out.code ?? 'stub', message: out.message ?? 'stub' },
          });
    },
  };
  return { sent, options: { httpClient, retryOptions: { maxRetries: 0 } } };
}

describe('the Azure Key Vault store against a stubbed vault', () => {
  it('wraps SHA-256 of "onebrain:workspace-key:" and the workspace id, then the key, and unwraps that layout', async () => {
    const vault = stubVault((value) => ({ status: 200, value })); // the "wrapped" bytes are the plaintext
    const store = await createAzureKeyVault(KEY_ID, anyToken, vault.options);
    const workspaceId = randomUUID();
    const dataKey = randomBytes(32);
    const binding = createHash('sha256').update(`onebrain:workspace-key:${workspaceId}`).digest();
    const wrapped = await store.wrap(workspaceId, dataKey);
    expect(wrapped.keyRef).toBe(store.keyRef());
    expect(vault.sent[0]).toEqual({
      op: 'wrapkey',
      alg: 'RSA-OAEP-256',
      value: Buffer.concat([binding, dataKey]),
    });
    const unwrapped = await store.unwrap(workspaceId, wrapped.wrappedKey, wrapped.keyRef);
    expect(vault.sent[1]?.op).toBe('unwrapkey');
    expect(Buffer.from(unwrapped).equals(dataKey)).toBe(true);
  });

  it.each([401, 403, 404, 429, 500, 503])(
    'answers busy when the vault answers %i',
    async (status) => {
      const store = await createAzureKeyVault(
        KEY_ID,
        anyToken,
        stubVault(() => ({ status })).options,
      );
      const error = await store
        .unwrap(randomUUID(), randomBytes(384), store.keyRef())
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('busy');
    },
  );

  it("logs the status, the error's name and the vault's code, and no part of the identifier or the key", async () => {
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      // Azure's messages name the key, so the message is never logged.
      const vault = stubVault(() => ({
        status: 403,
        code: 'Forbidden',
        message: `Operation wrapKey is not permitted on key ${KEY_ID}`,
      }));
      const store = await createAzureKeyVault(KEY_ID, anyToken, vault.options);
      const workspaceId = randomUUID();
      const dataKey = randomBytes(32);
      await expect(store.wrap(workspaceId, dataKey)).rejects.toBeInstanceOf(DomainError);
      expect(warned).toHaveBeenCalledTimes(1);
      expect(warned.mock.calls[0]?.[1]).toEqual({
        status: 403,
        name: 'RestError',
        code: 'Forbidden',
      });
      const logged = JSON.stringify(warned.mock.calls);
      for (const part of [
        'acme-vault',
        'workspace-kek',
        VERSION,
        workspaceId,
        dataKey.toString('hex'),
        dataKey.toString('base64'),
        dataKey.toString('base64url'),
      ]) {
        expect(logged).not.toContain(part);
      }
    } finally {
      warned.mockRestore();
    }
  });

  it('answers a 400, bytes the vault cannot unwrap, as an integrity fault and not busy', async () => {
    const store = await createAzureKeyVault(
      KEY_ID,
      anyToken,
      stubVault(() => ({ status: 400 })).options,
    );
    const error = await store
      .unwrap(randomUUID(), randomBytes(384), store.keyRef())
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DomainError);
    expect((error as Error).message).toBe('Key Vault refused the wrapped key');
  });
});

describe('the Azure Key Vault store when the vault does not answer', () => {
  const elapsed = async (call: () => Promise<unknown>) => {
    const started = performance.now();
    const error = await call().catch((caught: unknown) => caught);
    return { error, ms: performance.now() - started };
  };
  const isBusy = (error: unknown) => error instanceof DomainError && error.code === 'busy';

  it('gives a call up after the limit, then answers busy at once for the memory window without calling the vault', async () => {
    let answer: 'silent' | 'echo' = 'silent';
    const vault = stubVault((value) => (answer === 'silent' ? null : { status: 200, value }));
    const limits = { callMs: 200, signInMs: 200, rememberMs: 1_000 };
    const store = await createAzureKeyVault(KEY_ID, anyToken, vault.options, limits);
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      const first = await elapsed(() => store.wrap(randomUUID(), randomBytes(32)));
      expect(isBusy(first.error)).toBe(true);
      expect(first.ms).toBeGreaterThanOrEqual(190);
      expect(first.ms).toBeLessThan(2_000);
      expect(vault.sent).toHaveLength(1);

      // Within the window: busy at once, the vault is not called, and nothing more is logged.
      const skipped = await elapsed(() => store.unwrap(randomUUID(), randomBytes(384), KEY_REF));
      expect(isBusy(skipped.error)).toBe(true);
      expect((skipped.error as DomainError).extra).toEqual({ retryAfterSeconds: 30 });
      expect(skipped.ms).toBeLessThan(100);
      expect(vault.sent).toHaveLength(1);
      expect(warned).toHaveBeenCalledTimes(1);
      expect(warned.mock.calls[0]?.[1]).toEqual({ status: null, name: 'TimeoutError', code: null });

      // After it, the next call goes to the vault again.
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      answer = 'echo';
      const workspaceId = randomUUID();
      const dataKey = randomBytes(32);
      const wrapped = await store.wrap(workspaceId, dataKey);
      expect(vault.sent).toHaveLength(2);
      const unwrapped = await store.unwrap(workspaceId, wrapped.wrappedKey, wrapped.keyRef);
      expect(Buffer.from(unwrapped).equals(dataKey)).toBe(true);
    } finally {
      warned.mockRestore();
    }
  });

  it('does not remember a refused ciphertext: the next call goes to the vault', async () => {
    const vault = stubVault(() => ({ status: 400 }));
    const store = await createAzureKeyVault(KEY_ID, anyToken, vault.options);
    for (const attempt of [1, 2]) {
      const error = await store
        .unwrap(randomUUID(), randomBytes(384), KEY_REF)
        .catch((caught: unknown) => caught);
      expect(error).not.toBeInstanceOf(DomainError);
      expect((error as Error).message).toBe('Key Vault refused the wrapped key');
      expect(vault.sent).toHaveLength(attempt);
    }
  });

  it('gives the first call after a start, and the first after a failed sign-in, the sign-in limit', async () => {
    // Each token is already out of date, so the SDK signs in inside every call.
    let refuseSignIn = false;
    const credential: TokenCredential = {
      getToken: async () => {
        if (refuseSignIn) throw new Error('the sign-in was refused');
        return { token: 'lowkey-vault', expiresOnTimestamp: Date.now() - 1 };
      },
    };
    const vault = stubVault(() => null);
    const limits = { callMs: 150, signInMs: 1_500, rememberMs: 0 };
    const store = await createAzureKeyVault(KEY_ID, credential, vault.options, limits);
    const wrap = () => elapsed(() => store.wrap(randomUUID(), randomBytes(32)));
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      const afterStart = await wrap();
      expect(isBusy(afterStart.error)).toBe(true);
      expect(afterStart.ms).toBeGreaterThanOrEqual(1_490);
      const next = await wrap();
      expect(isBusy(next.error)).toBe(true);
      expect(next.ms).toBeLessThan(1_000);

      refuseSignIn = true;
      const refused = await wrap();
      expect(isBusy(refused.error)).toBe(true);
      expect(refused.ms).toBeLessThan(1_000);
      refuseSignIn = false;

      const afterRefusal = await wrap();
      expect(isBusy(afterRefusal.error)).toBe(true);
      expect(afterRefusal.ms).toBeGreaterThanOrEqual(1_490);
      const again = await wrap();
      expect(isBusy(again.error)).toBe(true);
      expect(again.ms).toBeLessThan(1_000);
      expect(vault.sent).toHaveLength(4); // the refused sign-in sent nothing
    } finally {
      warned.mockRestore();
    }
  });
});
