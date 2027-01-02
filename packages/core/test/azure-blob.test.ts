import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { nameTaken, openAzureBlob } from '../src/cloud/azure-blob.ts';
import { createObjectFileStore, type ObjectClient, openStores } from '../src/index.ts';
import { azuriteContainer, azuriteEnv, azuriteUrl } from './azurite.ts';
import { fileStoreContract, objectClientContract } from './file-store-contract.ts';

const url = azuriteUrl();
const BYTES = new Uint8Array([1, 2, 3]);
const all = async <T>(items: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
};
const names = async (client: ObjectClient) =>
  (await all(client.list(''))).map((object) => object.name).sort();

// Azurite has no write-once rules, so BlobImmutableDueToPolicy is checked here, on the errors'
// two shapes: the x-ms-error-code header (details.errorCode) and the error body's code.
describe('nameTaken: which failed puts answer false', () => {
  const failed = (code: string, statusCode = 409) => [
    { statusCode, details: { errorCode: code } },
    { statusCode, code },
  ];

  it('reads a name that exists as taken with ifAbsent, a write-once refusal included', () => {
    for (const code of ['BlobAlreadyExists', 'BlobImmutableDueToPolicy']) {
      for (const error of failed(code)) expect(nameTaken(error, true), code).toBe(true);
    }
    for (const error of failed('ConditionNotMet', 412)) expect(nameTaken(error, true)).toBe(true);
  });

  it('throws every error without ifAbsent, BlobImmutableDueToPolicy included', () => {
    for (const code of ['BlobAlreadyExists', 'ConditionNotMet', 'BlobImmutableDueToPolicy']) {
      for (const error of failed(code)) {
        expect(nameTaken(error, false), code).toBe(false);
        expect(nameTaken(error, undefined), code).toBe(false);
      }
    }
  });

  it('throws any other error, with ifAbsent too', () => {
    for (const code of [
      'BlobImmutableDueToLegalHold',
      'ContainerNotFound',
      'AuthorizationFailure',
    ]) {
      for (const error of failed(code)) expect(nameTaken(error, true), code).toBe(false);
    }
    expect(nameTaken({ statusCode: 409 }, true)).toBe(false); // a status alone is not a code
    expect(nameTaken(new Error('socket hang up'), true)).toBe(false);
    expect(nameTaken(null, true)).toBe(false);
  });
});

describe.skipIf(!url)('Azure Blob Storage on Azurite', () => {
  const azurite = url as string;
  /** openAzureBlob on a new empty container. */
  const fresh = async () => {
    const env = await azuriteEnv(azurite);
    return openAzureBlob(env, env.AZURE_STORAGE_CONTAINER);
  };

  objectClientContract('openAzureBlob', fresh);
  fileStoreContract('openAzureBlob, area originals', async () =>
    createObjectFileStore(await fresh(), 'originals'),
  );

  it('keeps originals, transcripts and anchors in one container, each under its own prefix', async () => {
    const env = await azuriteEnv(azurite);
    const { originals, transcripts, anchors } = await openStores(env);
    if (!originals || !transcripts || !anchors) throw new Error('openStores left out a store');
    const key = `${randomUUID()}/${randomUUID()}`;
    await originals.put(key, BYTES);
    await transcripts.put(key, BYTES);
    expect(await anchors.put('2026-12-08.json', BYTES, { ifAbsent: true })).toBe(true);
    expect(await anchors.put('2026-12-08.json', BYTES, { ifAbsent: true })).toBe(false);
    const raw = await openAzureBlob(env, env.AZURE_STORAGE_CONTAINER);
    expect(await names(raw)).toEqual([
      'anchors/2026-12-08.json',
      `originals/${key}`,
      `transcripts/${key}`,
    ]);
    expect((await all(originals.list(''))).map((entry) => entry.key)).toEqual([key]);
    expect(await originals.free()).toBeNull();
  });

  it('puts anchors in a container of their own with AZURE_STORAGE_ANCHORS_CONTAINER', async () => {
    const anchors = await azuriteContainer(azurite);
    const env = await azuriteEnv(azurite, { AZURE_STORAGE_ANCHORS_CONTAINER: anchors });
    const stores = await openStores(env);
    await stores.anchors?.put('2026-12-08.json', BYTES, { ifAbsent: true });
    expect(await names(await openAzureBlob(env, anchors))).toEqual(['2026-12-08.json']);
    expect(await names(await openAzureBlob(env, env.AZURE_STORAGE_CONTAINER))).toEqual([]);
  });

  it('rejects every call on a container that was never created, never reading it as empty', async () => {
    const env = await azuriteEnv(azurite);
    const missing = await openAzureBlob(env, `t${randomUUID().replaceAll('-', '')}`);
    const notFound = { statusCode: 404, details: { errorCode: 'ContainerNotFound' } };
    await expect(missing.get('originals/x')).rejects.toMatchObject(notFound);
    await expect(missing.put('originals/x', BYTES)).rejects.toMatchObject(notFound);
    await expect(missing.put('anchors/x', BYTES, { ifAbsent: true })).rejects.toMatchObject(
      notFound,
    );
    await expect(all(missing.list(''))).rejects.toMatchObject(notFound);
    await expect(missing.delete('originals/x')).rejects.toMatchObject(notFound);
  });

  it('signs every request: a client with another key is refused with 403', async () => {
    const env = await azuriteEnv(azurite);
    const other = Buffer.from('not the account key, 32 bytes long').toString('base64');
    const wrong = await openAzureBlob(
      { ...env, AZURE_STORAGE_KEY: other },
      env.AZURE_STORAGE_CONTAINER,
    );
    await expect(wrong.get('originals/x')).rejects.toMatchObject({ statusCode: 403 });
  });
});
