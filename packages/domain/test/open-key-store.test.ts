import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import { afterAll, describe, expect, it } from 'vitest';
import { keyStoreOf, LocalKeyStore, openKeyStore } from '../src/crypto/index.ts';

const dir = mkdtempSync(join(tmpdir(), 'onebrain-kek-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('openKeyStore', () => {
  it('opens the key file on local, the default, and needs ONEBRAIN_KEK_FILE for it', async () => {
    const kek = join(dir, 'kek');
    writeFileSync(kek, randomBytes(32).toString('base64'));
    const keys = await openKeyStore(loadEnv({ ONEBRAIN_KEK_FILE: kek }));
    expect(keys).toBeInstanceOf(LocalKeyStore);
    expect(keys.keyRef()).toMatch(/^local:[0-9a-f]{8}$/);
    expect(await openKeyStore(loadEnv({ ONEBRAIN_KEK_FILE: kek }), 'local')).toBeInstanceOf(
      LocalKeyStore,
    );
    await expect(openKeyStore(loadEnv({}))).rejects.toThrow('ONEBRAIN_KEK_FILE is not set');
  });

  it("asks for a cloud store's setting before it loads the adapter", async () => {
    const env = loadEnv({});
    await expect(openKeyStore(env, 'azure')).rejects.toThrow('AZURE_KEY_VAULT_KEY_ID is not set');
    await expect(openKeyStore(env, 'aws')).rejects.toThrow('AWS_KMS_KEY_ARN is not set');
    await expect(openKeyStore(env, 'gcp')).rejects.toThrow('GCP_KMS_KEY_NAME is not set');
  });
});

describe('keyStoreOf', () => {
  it('reads which store wrapped a key from the start of its keyRef', () => {
    expect(keyStoreOf('azure:acme-vault/onebrain-kek/0123456789abcdef')).toBe('azure');
    expect(keyStoreOf('aws:arn:aws:kms:eu-central-1:111122223333:key/1234')).toBe('aws');
    expect(keyStoreOf('gcp:projects/p/locations/l/keyRings/r/cryptoKeys/k')).toBe('gcp');
    expect(keyStoreOf('local:0123abcd')).toBe('local');
    expect(keyStoreOf('azurex:1')).toBe('local');
    expect(keyStoreOf('')).toBe('local');
  });
});
