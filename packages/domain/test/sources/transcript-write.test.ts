// Task 17 (cloud): createSource writes a session's body to the transcripts store when the process
// has one, sealed as content_enc would hold it, and leaves content_enc empty. An upload, a process
// with no store, and a store that refuses the write keep the body in content_enc. A duplicate and
// a capture that fails before its commit leave no object behind; an error after the work (a lost
// reply to COMMIT) leaves the object, which the committed row may name. On the memories fixture.
import type { FileStore } from '@onebrain/core';
import { type Db, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bodyRow, type RawBodyColumns, readSourceBody } from '../../src/sources/body.ts';
import { createSource } from '../../src/sources/create.ts';
import { getSource } from '../../src/sources/get.ts';
import { transcriptKey } from '../../src/transcripts/shared.ts';
import { type Fixture, setup } from '../memories/fixture.ts';
import { transcriptStore } from './stored-session.ts';

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
}, 60_000);
afterAll(() => fx?.close());

type Stored = RawBodyColumns & { content_bytes: number | null };
const columns = async (id: string) =>
  (
    await fx.admin.execute<Stored>(sql`
      select content_enc, content_blob, content_removed_at, content_bytes
        from source_items where id = ${id}`)
  )[0] as Stored;
/** Every key the store holds for kenso. */
const keys = async (store: FileStore) => {
  const out: string[] = [];
  for await (const object of store.list(`${fx.kenso}/`)) out.push(object.key);
  return out.sort();
};
const session = (ctx: Parameters<typeof createSource>[0], content: string) =>
  createSource(ctx, fx.asA, { kind: 'session', content });

describe('createSource with a transcripts store', () => {
  it("writes a session's body to the store and leaves content_enc empty", async () => {
    const store = transcriptStore();
    const content = 'Acme asked about the April renewal, kept in the store.';
    const source = await session({ ...fx.ctx, transcripts: store }, content);
    const row = await columns(source.id);
    expect(row).toMatchObject({ content_enc: null, content_blob: expect.any(String) });
    const object = await store.get(transcriptKey(fx.kenso, row.content_blob as string));
    expect(row.content_bytes).toBe(object?.length);
    expect(await keys(store)).toEqual([transcriptKey(fx.kenso, row.content_blob as string)]);
    const text = await withPrincipal(fx.ctx.db, fx.asA, (tx) =>
      readSourceBody(tx, { ...fx.ctx, transcripts: store }, bodyRow(source.id, fx.kenso, row)),
    );
    expect(text).toBe(content);
    const read = await getSource({ ...fx.ctx, transcripts: store }, fx.asA, { id: source.id });
    expect(read.excerpt).toBe(content);
  });

  it('keeps an upload, and a session with no store, in content_enc', async () => {
    const store = transcriptStore();
    const upload = await createSource({ ...fx.ctx, transcripts: store }, fx.asA, {
      kind: 'upload',
      content: 'An upload stays in Postgres.',
    });
    const plain = await session(fx.ctx, 'No transcripts store: Postgres.');
    for (const id of [upload.id, plain.id]) {
      expect(await columns(id)).toMatchObject({
        content_enc: expect.any(Buffer),
        content_blob: null,
        content_bytes: null,
      });
    }
    expect(await keys(store)).toEqual([]);
  });

  it('adds no object for a duplicate', async () => {
    const store = transcriptStore();
    const ctx = { ...fx.ctx, transcripts: store };
    const first = await session(ctx, 'The same session, captured twice.');
    const again = await session(ctx, 'The same session, captured twice.');
    expect(again).toMatchObject({ id: first.id, duplicate: true });
    const row = await columns(first.id);
    expect(await keys(store)).toEqual([transcriptKey(fx.kenso, row.content_blob as string)]);
  });

  it('keeps the body in content_enc when the store refuses the write', async () => {
    const store = transcriptStore();
    const refusing: FileStore = {
      ...store,
      put: async () => {
        throw new Error('The store is down');
      },
    };
    const source = await session(
      { ...fx.ctx, transcripts: refusing },
      'Kept although the store is down.',
    );
    expect(await columns(source.id)).toMatchObject({
      content_enc: expect.any(Buffer),
      content_blob: null,
    });
    expect(await keys(store)).toEqual([]);
  });

  it('leaves no object when the capture fails after the write', async () => {
    const store = transcriptStore();
    const revoking: FileStore = {
      ...store,
      put: async (key, bytes) => {
        await store.put(key, bytes);
        // The key is revoked between the write and the row: the capture fails with 423.
        await fx.admin.execute(
          sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.kenso}`,
        );
      },
    };
    try {
      await expect(
        session({ ...fx.ctx, transcripts: revoking }, 'Never stored.'),
      ).rejects.toMatchObject({ code: 'key_revoked' });
      expect(await keys(store)).toEqual([]);
    } finally {
      await fx.admin.execute(
        sql`update workspace_keys set state = 'active' where workspace_id = ${fx.kenso}`,
      );
    }
  });

  it('keeps the object when the error comes after the work, as a lost reply to COMMIT', async () => {
    const store = transcriptStore();
    // The transaction commits, then the caller sees an error: the connection dropped before the
    // reply to COMMIT reached it.
    const db: Db = Object.create(fx.ctx.db);
    db.transaction = async (...args: Parameters<Db['transaction']>) => {
      await fx.ctx.db.transaction(...args);
      throw new Error('The connection closed before the reply to COMMIT');
    };
    await expect(
      session({ ...fx.ctx, db, transcripts: store }, 'Committed, though the reply was lost.'),
    ).rejects.toThrow('The connection closed before the reply to COMMIT');
    const [key] = await keys(store);
    const blob = (key as string).slice(`${fx.kenso}/`.length);
    const named = await fx.admin.execute<{ id: string }>(
      sql`select id from source_items where workspace_id = ${fx.kenso} and content_blob = ${blob}`,
    );
    expect(named).toHaveLength(1);
    expect(await store.get(key as string)).not.toBeNull();
  });
});
