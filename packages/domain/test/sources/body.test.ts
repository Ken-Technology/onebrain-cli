// Task 16 (cloud): one function reads a session's body, from the transcripts store or from
// source_items.content_enc, and none once it was removed at its keep time. GET sources/{id} and
// the export read through it. On the memories fixture: a@test owns every session here.
import { randomBytes, randomUUID } from 'node:crypto';
import { log } from '@onebrain/core';
import { type Caller, type Db, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { strFromU8, unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { encryptField, IntegrityError } from '../../src/crypto/index.ts';
import { exportWorkspace } from '../../src/lifecycle/export.ts';
import {
  bodyRow,
  type RawBodyColumns,
  readSourceBody,
  readSourceSummary,
  SourceBodyMissingError,
  type SourceBodyRow,
} from '../../src/sources/body.ts';
import { getSource } from '../../src/sources/get.ts';
import { transcriptKey } from '../../src/transcripts/shared.ts';
import type { Ctx } from '../../src/types.ts';
import { type Fixture, setup } from '../memories/fixture.ts';
import { addSession, type BodyAt, transcriptStore } from './stored-session.ts';

const TEXT: Record<BodyAt, string> = {
  column: 'Acme asked about the renewal, kept in the column.',
  store: 'Acme asked about the renewal, kept in the store.',
  removed: 'Acme asked about the renewal, since removed.',
};

let fx: Fixture;
const store = transcriptStore();
const ids: Record<BodyAt, string> = { column: '', store: '', removed: '' };

beforeAll(async () => {
  fx = await setup();
  for (const at of ['column', 'store', 'removed'] as const) {
    const added = await addSession(fx.admin, fx.ctx, store, {
      workspaceId: fx.kenso,
      text: TEXT[at],
      at,
      owner: fx.a,
    });
    ids[at] = added.id;
  }
}, 60_000);
afterAll(() => fx?.close());

/** A row's body columns, as a reader selects them. */
const rowOf = async (id: string): Promise<SourceBodyRow> => {
  const [raw] = await fx.admin.execute<RawBodyColumns>(
    sql`select content_enc, content_blob, content_removed_at from source_items where id = ${id}`,
  );
  return bodyRow(id, fx.kenso, raw as RawBodyColumns);
};
const bodyOf = (at: BodyAt) => rowOf(ids[at]);
const withStore = () => ({ ...fx.ctx, transcripts: store });
/** A session of a@test whose body is in the store. */
const stored = () =>
  addSession(fx.admin, fx.ctx, store, {
    workspaceId: fx.kenso,
    text: TEXT.store,
    at: 'store',
    owner: fx.a,
  });
/**
 * The store's get, answering no object for `blob` after removing `id` at its keep time as task 21
 * does: the row's stamp commits first, then the object goes. Other keys read as before.
 */
const removedOnGet = (id: string, blob: string | null) => {
  const get = store.get.bind(store);
  return vi.spyOn(store, 'get').mockImplementation(async (key) => {
    if (key !== transcriptKey(fx.kenso, blob ?? '')) return get(key);
    await fx.admin.execute(sql`
      update source_items set content_enc = null, content_blob = null, content_removed_at = now()
       where id = ${id}`);
    return null;
  });
};
/**
 * The store's get, answering no object for `blob` after an erasure rewrote `id`'s body as `text`,
 * as task 17's does: a new object, the row moved to it and committed, then the old object deleted.
 * Other keys read as before.
 */
const erasedOnGet = (id: string, blob: string | null, text: string) => {
  const get = store.get.bind(store);
  return vi.spyOn(store, 'get').mockImplementation(async (key) => {
    if (key !== transcriptKey(fx.kenso, blob ?? '')) return get(key);
    const next = randomUUID();
    const sealed = await fx.admin.transaction((tx) =>
      encryptField(tx, fx.ctx, fx.kenso, 'source_items.content_enc', id, text),
    );
    await store.put(transcriptKey(fx.kenso, next), sealed);
    await fx.admin.execute(sql`
      update source_items set content_blob = ${next}, content_bytes = ${sealed.length}
       where id = ${id}`);
    await store.delete(key);
    return null;
  });
};
/**
 * erasedOnGet once per text: each get of the object the row names at that moment moves it to a
 * new one holding the next text, as another erasure does, and answers no object (task 33).
 */
const erasedOnEachGet = (id: string, blob: string | null, texts: string[]) => {
  const get = store.get.bind(store);
  let current = blob ?? '';
  const left = [...texts];
  return vi.spyOn(store, 'get').mockImplementation(async (key) => {
    const text = left[0];
    if (key !== transcriptKey(fx.kenso, current) || text === undefined) return get(key);
    left.shift();
    const next = randomUUID();
    const sealed = await fx.admin.transaction((tx) =>
      encryptField(tx, fx.ctx, fx.kenso, 'source_items.content_enc', id, text),
    );
    await store.put(transcriptKey(fx.kenso, next), sealed);
    await fx.admin.execute(sql`
      update source_items set content_blob = ${next}, content_bytes = ${sealed.length}
       where id = ${id}`);
    await store.delete(key);
    current = next;
    return null;
  });
};
const read = (row: SourceBodyRow, ctx: Parameters<typeof readSourceBody>[1] = withStore()) =>
  withPrincipal(fx.ctx.db, fx.asA, (tx) => readSourceBody(tx, ctx, row));

describe('readSourceBody', () => {
  it('reads a body from the column and from the transcripts store', async () => {
    expect(await read(await bodyOf('column'))).toBe(TEXT.column);
    expect(await read(await bodyOf('store'))).toBe(TEXT.store);
  });

  it('answers null for a removed body, and never asks the store for it', async () => {
    const get = vi.spyOn(store, 'get');
    try {
      expect(await read(await bodyOf('removed'))).toBeNull();
      // Removed wins over an object key still on the row.
      expect(await read({ ...(await bodyOf('store')), contentRemovedAt: new Date() })).toBeNull();
      expect(get).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
    }
  });

  it('refuses a missing object, a process with no store, and a row with no body', async () => {
    // An object gone with no removal stamp, and the row still naming it: no commit explains it.
    // Put back after, so the export below reads every row.
    const lost = await stored();
    const key = transcriptKey(fx.kenso, lost.blob as string);
    await store.delete(key);
    try {
      await expect(read(await rowOf(lost.id))).rejects.toBeInstanceOf(SourceBodyMissingError);
    } finally {
      await store.put(key, lost.sealed);
    }
    const inStore = await bodyOf('store');
    await expect(read(inStore, { keys: fx.ctx.keys })).rejects.toBeInstanceOf(
      SourceBodyMissingError,
    );
    await expect(read({ ...inStore, contentBlob: null })).rejects.toBeInstanceOf(
      SourceBodyMissingError,
    );
  });

  it('reads as null a body removed after its row was read, once the store answers no object', async () => {
    const raced = await stored();
    const row = await rowOf(raced.id);
    const get = removedOnGet(raced.id, raced.blob);
    try {
      expect(await read(row)).toBeNull();
      expect(get).toHaveBeenCalledTimes(1);
    } finally {
      get.mockRestore();
    }
  });

  it('reads the new object of a body an erasure rewrote after its row was read', async () => {
    const raced = await stored();
    const row = await rowOf(raced.id);
    const get = erasedOnGet(raced.id, raced.blob, '[erased] asked about the renewal.');
    try {
      expect(await read(row)).toBe('[erased] asked about the renewal.');
      expect(get).toHaveBeenCalledTimes(2);
    } finally {
      get.mockRestore();
    }
  });

  it('does not open an object for another row: the row id is sealed into it', async () => {
    await expect(read({ ...(await bodyOf('store')), id: randomUUID() })).rejects.toBeInstanceOf(
      IntegrityError,
    );
  });
});

describe('readSourceSummary', () => {
  const summary = {
    title: 'Renewal email',
    text: 'Asked to resend the Acme renewal email; it went out once more and the client confirmed.',
    refs: ['apps/api/src/app.ts', 'DEV-20381'],
  };
  const seal = (id: string, value: unknown) =>
    fx.admin.transaction(async (tx) =>
      Buffer.from(
        await encryptField(
          tx,
          fx.ctx,
          fx.kenso,
          'source_items.summary_enc',
          id,
          JSON.stringify(value),
        ),
      ),
    );
  const readSummary = (id: string, summaryEnc: Uint8Array | null) =>
    withPrincipal(fx.ctx.db, fx.asA, (tx) =>
      readSourceSummary(tx, fx.ctx, { id, workspaceId: fx.kenso, summaryEnc }),
    );

  it('answers null for a row with no summary', async () => {
    expect(await readSummary(randomUUID(), null)).toBeNull();
  });

  it('reads a summary sealed as JSON under source_items.summary_enc', async () => {
    const id = randomUUID();
    expect(await readSummary(id, await seal(id, summary))).toEqual(summary);
  });

  it('refuses a stored value that is not a summary', async () => {
    const id = randomUUID();
    await expect(readSummary(id, await seal(id, { title: '' }))).rejects.toThrow();
  });
});

describe('getSource', () => {
  it('answers the excerpt of a body in the store', async () => {
    expect(await getSource(withStore(), fx.asA, { id: ids.store })).toMatchObject({
      excerpt: TEXT.store,
      truncated: false,
    });
  });

  it('answers excerpt null once the body is removed', async () => {
    expect(await getSource(fx.ctx, fx.asA, { id: ids.removed })).toMatchObject({
      excerpt: null,
      truncated: false,
    });
  });

  it('fails for a body in the store when this process has no transcripts store', async () => {
    await expect(getSource(fx.ctx, fx.asA, { id: ids.store })).rejects.toBeInstanceOf(
      SourceBodyMissingError,
    );
  });
});

describe('exportWorkspace', () => {
  /** Each exported source's content, by id. */
  const exported = async (ctx: Ctx, caller: Caller, options: { pageBytes?: number } = {}) => {
    const zip = await exportWorkspace(ctx, caller, options);
    const entries = unzipSync(new Uint8Array(await new Response(zip.stream).arrayBuffer()));
    const lines = strFromU8(entries['sources.jsonl'] ?? new Uint8Array())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { id: string; content: string | null });
    return Object.fromEntries(lines.map((line) => [line.id, line.content]));
  };

  it('writes each body from where it is, and null for a removed one', async () => {
    const content = await exported(withStore(), fx.asA);
    expect(content[ids.column]).toBe(TEXT.column);
    expect(content[ids.store]).toBe(TEXT.store);
    expect(content[ids.removed]).toBeNull();
  });

  it('writes null for a body removed after its page was read, and the export goes on', async () => {
    const raced = await stored();
    // The page's select has read the row by the time the object is fetched: removed in between.
    const get = removedOnGet(raced.id, raced.blob);
    try {
      const content = await exported(withStore(), fx.asA);
      expect(content[raced.id]).toBeNull();
      expect(content[ids.store]).toBe(TEXT.store);
      expect(content[ids.column]).toBe(TEXT.column);
    } finally {
      get.mockRestore();
    }
  });

  it('writes the masked body of a source an erasure rewrote after its page was read', async () => {
    const raced = await stored();
    // The page's select has read the row by the time the object is fetched: erased in between.
    const get = erasedOnGet(raced.id, raced.blob, '[erased] asked about the renewal.');
    const error = vi.spyOn(log, 'error');
    try {
      const content = await exported(withStore(), fx.asA);
      expect(content[raced.id]).toBe('[erased] asked about the renewal.');
      expect(content[ids.store]).toBe(TEXT.store);
      expect(content[ids.column]).toBe(TEXT.column);
      // The body was found where it moved: no line says it is missing (task 33).
      expect(error).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
      error.mockRestore();
    }
  });

  it('fails, as before, when a body an erasure moved after its page was read moved again (task 33)', async () => {
    // Its new object is gone too by the time it is fetched: the body exists, so the try fails
    // rather than export the row with no body. The row names an object that exists after.
    const raced = await stored();
    const get = erasedOnEachGet(raced.id, raced.blob, [
      '[erased] asked about the renewal.',
      '[erased] asked about the renewal once more.',
    ]);
    try {
      await expect(exported(withStore(), fx.asA)).rejects.toBeInstanceOf(SourceBodyMissingError);
      expect(get).toHaveBeenCalledWith(transcriptKey(fx.kenso, raced.blob as string));
    } finally {
      get.mockRestore();
    }
  });

  it('counts a removed body as no bytes when it cuts a page, whatever size its row keeps', async () => {
    // In the other workspace, in id order: a small body, a removed one whose row keeps a size
    // above the page's limit (task 21 leaves content_bytes), and another small body. One page.
    const pageBytes = 1_000;
    const [first, removed, last] = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000001600${n}`);
    const add = (id: string, at: BodyAt, text: string) =>
      addSession(fx.admin, fx.ctx, store, { workspaceId: fx.other, text, at, owner: fx.a, id });
    await add(first as string, 'column', 'A small body.');
    const big = await add(removed as string, 'removed', randomBytes(3_000).toString('base64'));
    expect(big.sealed.length).toBeGreaterThan(pageBytes);
    await add(last as string, 'column', 'Another small body.');
    // The app role's connection, logging every statement the export sends through Drizzle.
    const statements: string[] = [];
    const db = drizzle(fx.ctx.db.$client, {
      casing: 'snake_case',
      logger: { logQuery: (query) => statements.push(query) },
    }) as unknown as Db;
    const content = await exported({ ...withStore(), db }, fx.asAInOther, { pageBytes });
    expect([content[first as string], content[removed as string], content[last as string]]).toEqual(
      ['A small body.', null, 'Another small body.'],
    );
    expect(
      statements.filter((query) => /^\s*with "sized" .*"source_items"/s.test(query)),
    ).toHaveLength(1);
  });
});
