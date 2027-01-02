// DEV-38181: POST files/restore asks for the write scope alone and answered the restored file with
// the old version's text, so a key that may write and not read read any file whose path it knew.
// Such a key now gets the file with an empty body. The restore is written as before, and a caller
// that may read gets what it always got.
import type { Caller } from '@onebrain/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { restoreFile } from '../../src/files/restore.ts';
import { type Fixture, setup } from '../memories/fixture.ts';

const OLD = 'The first text, which the key never sent.';
const NEW = 'A second text of about the same length.';
let fx: Fixture;
let writeOnly: Caller; // a's agent, on a key with the write scope alone

beforeAll(async () => {
  fx = await setup();
  writeOnly = { ...fx.asAgent, scopes: ['write'] };
}, 120_000);
afterAll(() => fx?.close());

/** What a reader gets of the file now, without the `why` only a read answers. */
const read = async (path: string) => ({
  ...(await getFile(fx.ctx, fx.asA, { path })),
  why: undefined,
});

/** A file at version 2, whose version 1 says OLD. */
async function twoVersions(path: string) {
  await putFile(fx.ctx, fx.asA, { path, body: OLD, baseVersion: 0 });
  await putFile(fx.ctx, fx.asA, { path, body: NEW, baseVersion: 1 });
}

describe('a restore by a key that may write and not read', () => {
  it('writes the version and answers the file without its text', async () => {
    const path = 'notes/write-only.md';
    await twoVersions(path);
    await expect(getFile(fx.ctx, writeOnly, { path })).rejects.toMatchObject({
      code: 'insufficient_scope',
    });

    const restored = await restoreFile(fx.ctx, writeOnly, { path, version: 1 });

    const now = await read(path);
    expect(now).toMatchObject({ version: 3, changeKind: 'restore', body: OLD });
    expect(restored).toEqual({ ...now, body: '' });
    expect(JSON.stringify(restored)).not.toContain('first text');
  });
});

describe('a restore by a caller that may read', () => {
  it("answers the restored file with its text, to a person and to an agent's key", async () => {
    const callers: [string, Caller][] = [
      ['person', fx.asA],
      ['agent', fx.asAgent],
      ['read-and-write', { ...fx.asAgent, scopes: ['read', 'write'] }],
    ];
    for (const [name, caller] of callers) {
      const path = `notes/reader-${name}.md`;
      await twoVersions(path);
      const restored = await restoreFile(fx.ctx, caller, { path, version: 1 });
      expect(restored, name).toEqual(await read(path));
      expect(restored, name).toMatchObject({ version: 3, changeKind: 'restore', body: OLD });
    }
  });
});
