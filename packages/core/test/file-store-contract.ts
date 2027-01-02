import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { FileStore, ObjectClient } from '../src/index.ts';

// What every FileStore and every ObjectClient must do, whatever keeps the bytes. Each adapter's
// test calls these with a `make` that gives an empty store or client of its own before every
// test: a new directory, bucket, container or prefix.

const all = async <T>(items: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
};
const sha = (bytes: Uint8Array | null) =>
  bytes === null ? null : createHash('sha256').update(bytes).digest('hex');
const newKey = (workspace = randomUUID()) => `${workspace}/${randomUUID()}`;
/** Written in the last 10 minutes, by a clock that may be another machine's. */
const recent = (at: Date) => Math.abs(Date.now() - at.getTime()) < 10 * 60_000;

export function fileStoreContract(name: string, make: () => Promise<FileStore>): void {
  describe(`FileStore contract: ${name}`, () => {
    let store: FileStore;
    beforeEach(async () => {
      store = await make();
    });

    it('gives back the bytes it was given, whole', async () => {
      const key = newKey();
      const bytes = randomBytes(300_000);
      await store.put(key, bytes);
      expect(sha(await store.get(key))).toBe(sha(bytes));
    });

    it('answers null for a key nothing was stored under, and deletes twice without an error', async () => {
      const key = newKey();
      expect(await store.get(key)).toBeNull();
      await store.put(key, new Uint8Array([1]));
      await store.delete(key);
      await store.delete(key);
      expect(await store.get(key)).toBeNull();
    });

    it('replaces the bytes of a key that is put again', async () => {
      const key = newKey();
      await store.put(key, new Uint8Array([1, 2, 3]));
      await store.put(key, new Uint8Array([4]));
      expect(sha(await store.get(key))).toBe(sha(new Uint8Array([4])));
    });

    it('lists every key, or one workspace, with its size and a recent time', async () => {
      const a = randomUUID();
      const keys = [newKey(a), newKey(a), newKey()];
      for (const [index, key] of keys.entries()) await store.put(key, new Uint8Array(index + 1));
      const listed = await all(store.list(''));
      expect(listed.map((entry) => entry.key).sort()).toEqual([...keys].sort());
      for (const [index, key] of keys.entries()) {
        const entry = listed.find((item) => item.key === key);
        expect(entry?.size).toBe(index + 1);
        expect(entry && recent(entry.modifiedAt)).toBe(true);
      }
      const one = await all(store.list(`${a}/`));
      expect(one.map((entry) => entry.key).sort()).toEqual(keys.slice(0, 2).sort());
      expect(await all(store.list(`${randomUUID()}/`))).toEqual([]);
    });

    it('refuses a key or a prefix that is not <workspace id>/<blob id>', async () => {
      await expect(store.put('../etc/passwd', new Uint8Array([1]))).rejects.toThrow(
        'Not a file store key',
      );
      await expect(store.get('a/b')).rejects.toThrow('Not a file store key');
      await expect(all(store.list('nope'))).rejects.toThrow('Not a file store prefix');
    });

    it('answers its free space as a whole number of bytes, or null when it cannot tell', async () => {
      const free = await store.free();
      expect(free === null || (Number.isInteger(free) && free >= 0)).toBe(true);
    });
  });
}

export function objectClientContract(name: string, make: () => Promise<ObjectClient>): void {
  describe(`ObjectClient contract: ${name}`, () => {
    let client: ObjectClient;
    beforeEach(async () => {
      client = await make();
    });

    it('gives back the bytes it was given, whole, under a name with slashes, dots and dashes', async () => {
      const name = `originals/${randomUUID()}/${randomUUID()}`;
      const bytes = randomBytes(300_000);
      expect(await client.put(name, bytes)).toBe(true);
      expect(sha(await client.get(name))).toBe(sha(bytes));
      const anchor = 'anchors/2026-12-08T02-00-00.000Z.json';
      expect(await client.put(anchor, new Uint8Array([7]))).toBe(true);
      expect(sha(await client.get(anchor))).toBe(sha(new Uint8Array([7])));
      expect(await client.get('originals/none')).toBeNull();
    });

    it('replaces an object that is put again', async () => {
      await client.put('transcripts/x', new Uint8Array([1, 2]));
      expect(await client.put('transcripts/x', new Uint8Array([3]))).toBe(true);
      expect(sha(await client.get('transcripts/x'))).toBe(sha(new Uint8Array([3])));
    });

    it('writes nothing and answers false with ifAbsent when the name exists', async () => {
      const name = 'anchors/2026-12-08.json';
      expect(await client.put(name, new Uint8Array([1]), { ifAbsent: true })).toBe(true);
      expect(await client.put(name, new Uint8Array([2]), { ifAbsent: true })).toBe(false);
      expect(sha(await client.get(name))).toBe(sha(new Uint8Array([1])));
    });

    it('deletes an object, and one that is not there, without an error', async () => {
      await client.put('originals/gone', new Uint8Array([1]));
      await client.delete('originals/gone');
      await client.delete('originals/gone');
      await client.delete('originals/never');
      expect(await client.get('originals/gone')).toBeNull();
    });

    it('lists exactly the objects under a prefix, with their size and a recent time', async () => {
      await client.put('anchors/a.json', new Uint8Array(1));
      await client.put('anchors/b.json', new Uint8Array(2));
      await client.put('transcripts/c', new Uint8Array(3));
      const anchors = await all(client.list('anchors/'));
      expect(anchors.map((item) => item.name).sort()).toEqual(['anchors/a.json', 'anchors/b.json']);
      expect(anchors.find((item) => item.name === 'anchors/b.json')?.size).toBe(2);
      expect(anchors.every((item) => recent(item.modifiedAt))).toBe(true);
      expect((await all(client.list(''))).map((item) => item.name).sort()).toEqual([
        'anchors/a.json',
        'anchors/b.json',
        'transcripts/c',
      ]);
      expect(await all(client.list('originals/'))).toEqual([]);
    });

    // This proves paging only where the store or its emulator pages below 1,001 names: SeaweedFS
    // answers 1,000 a page, so an S3 adapter that reads only the first page fails here. Azure and
    // Azurite answer 5,000 a page, and fake-gcs-server may answer everything at once, so on them
    // this test fits in one page and proves no paging.
    it('lists past the first page: 1,001 objects under one prefix', async () => {
      const prefix = `transcripts/${randomUUID()}/`;
      const written = Array.from({ length: 1001 }, (_, index) => `${prefix}${index}`);
      for (let at = 0; at < written.length; at += 50) {
        await Promise.all(
          written.slice(at, at + 50).map((name) => client.put(name, new Uint8Array([1]))),
        );
      }
      const listed = (await all(client.list(prefix))).map((item) => item.name);
      expect(listed).toHaveLength(1001);
      expect(new Set(listed)).toEqual(new Set(written));
    }, 60_000);
  });
}
