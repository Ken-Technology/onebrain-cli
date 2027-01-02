import { randomUUID } from 'node:crypto';
import { BlobServiceClient, StorageSharedKeyCredential } from '@azure/storage-blob';
import { type Env, loadEnv } from '../src/index.ts';

/**
 * Azurite's blob endpoint from scripts/emulators.sh, or undefined: the tests are skipped. In CI
 * (CI=true) it must be set, so a missing emulator fails the run instead of skipping the tests.
 */
export function azuriteUrl(): string | undefined {
  const url = process.env.AZURITE_URL;
  if (!url && process.env.CI === 'true') {
    throw new Error('AZURITE_URL is not set: CI starts the emulators with scripts/emulators.sh up');
  }
  return url;
}

/**
 * Azurite's account and key. scripts/emulators.sh makes the key up on `up` and prints both with
 * `env`: no key is written into the repository, not even Azurite's published development one.
 */
export function azuriteAccount(): { account: string; key: string } {
  const account = process.env.AZURITE_ACCOUNT;
  const key = process.env.AZURITE_KEY;
  if (!account || !key) {
    throw new Error(
      'AZURITE_ACCOUNT and AZURITE_KEY are not set: eval "$(scripts/emulators.sh env)"',
    );
  }
  return { account, key };
}

/** A new empty container on Azurite, by name. The adapter never creates one: the deploy does. */
export async function azuriteContainer(url: string): Promise<string> {
  const { account, key } = azuriteAccount();
  const name = `t${randomUUID().replaceAll('-', '')}`;
  const service = new BlobServiceClient(url, new StorageSharedKeyCredential(account, key));
  await service.getContainerClient(name).create();
  return name;
}

/** The settings of FILE_STORE=azure on Azurite, with a new empty container of their own. */
export async function azuriteEnv(url: string, extra: NodeJS.ProcessEnv = {}): Promise<Env> {
  const { account, key } = azuriteAccount();
  return loadEnv({
    FILE_STORE: 'azure',
    AZURE_STORAGE_ACCOUNT: account,
    AZURE_STORAGE_ENDPOINT: url,
    AZURE_STORAGE_KEY: key,
    AZURE_STORAGE_CONTAINER: await azuriteContainer(url),
    ...extra,
  });
}
