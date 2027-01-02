import { createHash } from 'node:crypto';
import {
  type Env,
  type FileStore,
  type ObjectClient,
  openFileStore,
  openObjectClient,
} from '@onebrain/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { azuriteEnv, azuriteUrl } from '../../../core/test/azurite.ts';
import { getOriginal } from '../../src/originals/get.ts';
import { putOriginal } from '../../src/originals/put.ts';
import type { Ctx } from '../../src/types.ts';
import { type Fixture, setup } from '../chunks/fixture.ts';
import { PDF } from './bytes.ts';

// Acceptance step 2 without the real account: the functions PUT and GET files/original call, with
// FILE_STORE=azure on Azurite (scripts/emulators.sh).
const url = azuriteUrl();
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

describe.skipIf(!url)('originals on Azure Blob Storage (Azurite)', () => {
  let fx: Fixture;
  let env: Env;
  let ctx: Ctx;
  let raw: ObjectClient;
  beforeAll(async () => {
    fx = await setup();
    env = await azuriteEnv(url as string, { EMBEDDINGS: 'fake' });
    const files = (await openFileStore(env, 'originals')) as FileStore;
    ctx = { ...fx.ctx, env, files };
    raw = await openObjectClient(env, 'azure');
  });
  afterAll(() => fx?.close());

  it('seals an upload into originals/<workspace id>/ and gives the same bytes back', async () => {
    const reply = await putOriginal(ctx, fx.asA, {
      path: 'notes/acceptance.pdf',
      baseVersion: 0,
      body: 'The text of the acceptance PDF',
      file: PDF,
    });
    expect(reply).toMatchObject({ original: { version: 1, sizeBytes: PDF.length } });
    expect(reply).not.toHaveProperty('originalKept');

    const objects: { name: string; size: number }[] = [];
    for await (const object of raw.list(`originals/${fx.kenso}/`)) objects.push(object);
    expect(objects).toHaveLength(1);
    const [object] = objects;
    expect(object?.size).toBe(PDF.length + 31); // sealed: encryptBytes adds 31 bytes
    const sealed = (await raw.get(object?.name ?? '')) as Uint8Array;
    expect(Buffer.from(sealed.subarray(0, 4)).toString('latin1')).not.toBe('%PDF');
    expect(Buffer.from(sealed).includes(Buffer.from('%%EOF'))).toBe(false);

    const got = await getOriginal(ctx, fx.asA, { path: 'notes/acceptance.pdf' });
    expect(sha(got.bytes)).toBe(sha(PDF));
    expect(got.name).toBe('acceptance.pdf');
  });

  it('answers free space unknown, so the free-space floor does not apply', async () => {
    expect(await ctx.files?.free()).toBeNull();
  });
});
