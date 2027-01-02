// Tasks 16 and 17 (cloud): the erasure job reads each source's body through readSourceBody. A
// body in the transcripts store that holds no term stays where it is; one that holds it is written
// as a new object and the old one deleted once the page commits, or the new one deleted when the
// page fails before its commit (task 17); a removed body leaves
// only its ref to mask; a body in the column is masked as before. erase_set_source and
// erase_set_source_object refuse to write over a body that moved since the job read it.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { type FileStore, log } from '@onebrain/core';
import { withWorkspaceWorker } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { decryptField, encryptField } from '../../src/crypto/index.ts';
import { runErasure } from '../../src/erasure/run.ts';
import { pgErrorCode } from '../../src/errors.ts';
import {
  readSourceBody,
  readSourceSummary,
  SourceBodyMissingError,
} from '../../src/sources/body.ts';
import { transcriptKey } from '../../src/transcripts/shared.ts';
import { type Fixture, setup } from '../chunks/fixture.ts';
import { addSession, type BodyAt, setSummary, transcriptStore } from '../sources/stored-session.ts';

let fx: Fixture;
const store = transcriptStore();
beforeAll(async () => {
  fx = await setup();
}, 60_000);
afterAll(() => fx?.close());

const one = async <T>(query: SQL) => (await fx.admin.execute(query))[0] as T;
/** An erasure row as requestErasure leaves it: queued, the term encrypted. */
const ask = async (term: string) => {
  const id = randomUUID();
  const termEnc = await fx.admin.transaction(async (tx) =>
    Buffer.from(await encryptField(tx, fx.ctx, fx.kenso, 'erasures.term_enc', id, term)),
  );
  await fx.admin.execute(sql`
    insert into erasures (id, workspace_id, requested_by, term_kind, term_enc)
    values (${id}, ${fx.kenso}, ${fx.a}, 'name', ${termEnc})`);
  return id;
};
const run = (erasureId: string, deps: Fixture['deps'] = { ...fx.deps, transcripts: store }) =>
  runErasure(deps, { workspaceId: fx.kenso, erasureId });
const ended = (id: string) =>
  one<{ state: string; counts: Record<string, number> | null }>(
    sql`select state, counts from erasures where id = ${id}`,
  );
const session = (at: BodyAt, text: string, externalRef: string | null = null) =>
  addSession(fx.admin, fx.ctx, store, {
    workspaceId: fx.kenso,
    owner: fx.a,
    at,
    text,
    externalRef,
  });
const columns = (id: string) =>
  one<{ content_enc: Buffer | null; content_blob: string | null; external_ref: string | null }>(
    sql`select content_enc, content_blob, external_ref from source_items where id = ${id}`,
  );
const object = async (blob: string | null) =>
  Buffer.from((await store.get(transcriptKey(fx.kenso, blob ?? ''))) ?? new Uint8Array());

describe('the erasure job and the transcripts store', () => {
  it('masks only the ref of a body in the store that holds the term in its ref', async () => {
    const s = await session(
      'store',
      'The renewal call went well.',
      'claude-code:call with Mallory Quist',
    );
    const id = await ask('Mallory Quist');
    await run(id);
    expect(await ended(id)).toMatchObject({ state: 'done', counts: { sources: 1 } });
    expect(await columns(s.id)).toEqual({
      content_enc: null,
      content_blob: s.blob,
      external_ref: 'claude-code:call with [erased]',
    });
    expect(await object(s.blob)).toEqual(Buffer.from(s.sealed));
  });

  it('masks the ref of a removed body and reads no object', async () => {
    const s = await session('removed', 'Gone.', 'claude-code:call with Nadia Okafor');
    // A removed row that still names an object: removed wins, so the store is never asked for it.
    const blob = randomUUID();
    await fx.admin.execute(sql`update source_items set content_blob = ${blob} where id = ${s.id}`);
    const get = vi.spyOn(store, 'get');
    try {
      const id = await ask('Nadia Okafor');
      await run(id);
      expect(await ended(id)).toMatchObject({ state: 'done', counts: { sources: 1 } });
      expect(get).not.toHaveBeenCalledWith(transcriptKey(fx.kenso, blob));
    } finally {
      get.mockRestore();
    }
    expect(await columns(s.id)).toMatchObject({
      content_enc: null,
      external_ref: 'claude-code:call with [erased]',
    });
  });

  it('masks a body in the column as before', async () => {
    const s = await session('column', 'Oskar Lindqvist asked for the April renewal.');
    const id = await ask('Oskar Lindqvist');
    await run(id);
    const row = await columns(s.id);
    const text = await fx.admin.transaction((tx) =>
      decryptField(
        tx,
        fx.ctx,
        fx.kenso,
        'source_items.content_enc',
        s.id,
        row.content_enc as Buffer,
      ),
    );
    expect(text).toBe('[erased] asked for the April renewal.');
  });

  it('writes a masked body in the store as a new object and drops the old one', async () => {
    const s = await session('store', 'Priya Raman asked for the April renewal.');
    const id = await ask('Priya Raman');
    await run(id);
    expect(await ended(id)).toMatchObject({ state: 'done', counts: { sources: 1 } });
    const row = await one<{
      content_enc: Buffer | null;
      content_blob: string;
      content_bytes: number;
    }>(sql`select content_enc, content_blob, content_bytes from source_items where id = ${s.id}`);
    expect(row.content_enc).toBeNull();
    expect(row.content_blob).not.toBe(s.blob);
    expect(await store.get(transcriptKey(fx.kenso, s.blob as string))).toBeNull();
    const object = await store.get(transcriptKey(fx.kenso, row.content_blob));
    expect(row.content_bytes).toBe(object?.length);
    const text = await withWorkspaceWorker(fx.deps.db, fx.kenso, (tx) =>
      readSourceBody(
        tx,
        { ...fx.deps, transcripts: store },
        {
          id: s.id,
          workspaceId: fx.kenso,
          contentEnc: null,
          contentBlob: row.content_blob,
          contentRemovedAt: null,
        },
      ),
    );
    expect(text).toBe('[erased] asked for the April renewal.');
  });

  it('keeps the rows and the old objects when the page does not commit, and drops its new ones', async () => {
    // The workspace's two lowest ids, so one page reads both: the first is written as a new
    // object and its row moved to it, then the store refuses the second and the page rolls back.
    const [first, second] = [
      await addSession(fx.admin, fx.ctx, store, {
        workspaceId: fx.kenso,
        owner: fx.a,
        at: 'store',
        text: 'Rhea Tanaka asked for the April renewal.',
        id: '00000000-0000-4000-8000-000000017001',
      }),
      await addSession(fx.admin, fx.ctx, store, {
        workspaceId: fx.kenso,
        owner: fx.a,
        at: 'store',
        text: 'Rhea Tanaka asked for the May renewal.',
        id: '00000000-0000-4000-8000-000000017002',
      }),
    ];
    const id = await ask('Rhea Tanaka');
    const written: string[] = [];
    const failing: FileStore = {
      ...store,
      put: async (key, bytes) => {
        if (written.length > 0) throw new Error('The store is down');
        await store.put(key, bytes);
        written.push(key);
      },
    };
    await expect(run(id, { ...fx.deps, transcripts: failing })).rejects.toThrow(
      'The store is down',
    );
    for (const s of [first, second]) {
      expect(await columns(s.id)).toMatchObject({ content_enc: null, content_blob: s.blob });
      expect(await object(s.blob)).toEqual(Buffer.from(s.sealed));
    }
    // The first's new object, which no row names now, is gone.
    expect(written).toHaveLength(1);
    expect(await store.get(written[0] as string)).toBeNull();
  });

  it('fails when a body is in the store and this process has no transcripts store', async () => {
    await session('store', 'Held in the store.');
    const id = await ask('Quentin Marsh');
    await expect(run(id, fx.deps)).rejects.toBeInstanceOf(SourceBodyMissingError);
  });
});

describe('erase_set_source', () => {
  it('refuses to write over a body that moved since the job read it', async () => {
    const erasure = await ask('Nobody Moved');
    await fx.admin.execute(sql`update erasures set state = 'running' where id = ${erasure}`);
    const inColumn = await session('column', 'In the column.');
    const inStore = await session('store', 'In the store.');
    const set = (id: string, content: Buffer | null) =>
      withWorkspaceWorker(fx.deps.db, fx.kenso, (tx) =>
        tx.execute(
          sql`select erase_set_source(${erasure}::uuid, ${id}::uuid, ${content}::bytea, ${'ref'})`,
        ),
      ).catch((error: unknown) => error);
    // Bytes for a body that is in the store now, and none for one that is in the column.
    expect(pgErrorCode(await set(inStore.id, Buffer.from('x')))).toBe('40001');
    expect(pgErrorCode(await set(inColumn.id, null))).toBe('40001');
    // None for a body in the store: only the ref changes.
    expect(await set(inStore.id, null)).not.toBeInstanceOf(Error);
    expect(await columns(inStore.id)).toEqual({
      content_enc: null,
      content_blob: inStore.blob,
      external_ref: 'ref',
    });
  });
});

// Before erase_set_source_object's test: it moves a row to an object it never writes, and an
// erasure job run after it finds that row's object missing (task 33) and logs it.
describe('the erasure job and summaries (task 24)', () => {
  /** The summary a source holds now, read back as readers read it. */
  const summaryOf = async (id: string) => {
    const row = await one<{ summary_enc: Buffer | null }>(
      sql`select summary_enc from source_items where id = ${id}`,
    );
    return withWorkspaceWorker(fx.deps.db, fx.kenso, (tx) =>
      readSourceSummary(tx, fx.deps, { id, workspaceId: fx.kenso, summaryEnc: row.summary_enc }),
    );
  };

  it('masks the term in a summary and keeps it within the summary limits', async () => {
    const s = await session('removed', 'Gone.');
    await setSummary(fx.admin, fx.ctx, fx.kenso, s.id, {
      title: `${'x'.repeat(194)} Jo Ng`,
      text: 'Jo Ng asked for the April renewal.',
      refs: ['DEV-20381'],
    });
    const id = await ask('Jo Ng');
    await run(id);
    expect(await ended(id)).toMatchObject({ state: 'done', counts: { sources: 1 } });
    const summary = await summaryOf(s.id);
    // '[erased]' is longer than the term: the title is cut back to 200 characters.
    expect(summary?.title).toHaveLength(200);
    expect(summary).toEqual({
      title: `${'x'.repeat(194)} [eras`,
      text: '[erased] asked for the April renewal.',
      refs: ['DEV-20381'],
    });
  });

  it('masks again a term that a cut leaves whole at the end of a string', async () => {
    // Each string exactly at its limit, ending in a word that starts with the term. The first mask
    // pushes it right, and the cut back to the limit leaves 'Kimberly' as 'Kim'.
    const near = (max: number) => `Kim ${'y'.repeat(max - 13)} Kimberly`;
    const s = await session('removed', 'Gone.');
    await setSummary(fx.admin, fx.ctx, fx.kenso, s.id, {
      title: near(200),
      text: near(1500),
      refs: [near(300)],
    });
    const id = await ask('Kim');
    await run(id);
    expect(await ended(id)).toMatchObject({ state: 'done', counts: { sources: 1 } });
    const cut = (max: number) => `[erased] ${'y'.repeat(max - 13)} [er`;
    expect(await summaryOf(s.id)).toEqual({ title: cut(200), text: cut(1500), refs: [cut(300)] });
  });

  it('masks a term only a summary ref holds, and counts each source once', async () => {
    const inRef = await session('column', 'The renewal call went well.');
    await setSummary(fx.admin, fx.ctx, fx.kenso, inRef.id, {
      title: 'Renewal call',
      text: 'The renewal call went well.',
      refs: ['DEV-20381', 'call with Ines Duarte'],
    });
    // Its external ref and its summary both hold the term: still one source.
    const twice = await session('removed', 'Gone.', 'claude-code:call with Ines Duarte');
    await setSummary(fx.admin, fx.ctx, fx.kenso, twice.id, {
      title: 'Ines Duarte call',
      text: 'Asked for the April renewal.',
      refs: [],
    });
    const id = await ask('Ines Duarte');
    await run(id);
    expect(await ended(id)).toMatchObject({ state: 'done', counts: { sources: 2 } });
    expect(await summaryOf(inRef.id)).toEqual({
      title: 'Renewal call',
      text: 'The renewal call went well.',
      refs: ['DEV-20381', 'call with [erased]'],
    });
    expect(await summaryOf(twice.id)).toMatchObject({ title: '[erased] call' });
    expect(await columns(twice.id)).toMatchObject({
      external_ref: 'claude-code:call with [erased]',
    });
  });

  it('leaves erase_set_source_summary to the worker', async () => {
    const id = await ask('Nobody Summarized');
    await fx.admin.execute(sql`update erasures set state = 'running' where id = ${id}`);
    const asApp = await fx.ctx.db
      .execute(
        sql`select erase_set_source_summary(${id}::uuid, ${randomUUID()}::uuid, '\\x00'::bytea)`,
      )
      .catch((error: unknown) => error);
    expect(pgErrorCode(asApp)).toBe('42501');
  });
});

describe('erase_set_source_object', () => {
  it('refuses a row that no longer names the object the job read, and the app role', async () => {
    const erasure = await ask('Nobody Moved Twice');
    await fx.admin.execute(sql`update erasures set state = 'running' where id = ${erasure}`);
    const s = await session('store', 'In the store.');
    const call = (old: string) =>
      sql`select erase_set_source_object(${erasure}::uuid, ${s.id}::uuid, ${old}::uuid,
                                         ${randomUUID()}::uuid, ${10}::integer, ${null}::text)`;
    const asWorker = (old: string) =>
      withWorkspaceWorker(fx.deps.db, fx.kenso, (tx) => tx.execute(call(old))).catch(
        (error: unknown) => error,
      );
    expect(pgErrorCode(await asWorker(randomUUID()))).toBe('40001');
    expect(
      pgErrorCode(await fx.ctx.db.execute(call(s.blob as string)).catch((error: unknown) => error)),
    ).toBe('42501');
    expect(await asWorker(s.blob as string)).not.toBeInstanceOf(Error);
    expect(await columns(s.id)).toMatchObject({ content_enc: null, external_ref: null });
    expect((await columns(s.id)).content_blob).not.toBe(s.blob);
  });
});

// Task 33: in the other workspace, so each erasure here reads these sessions alone.
describe('the erasure job and a missing object or a slow store (task 33)', () => {
  const askOther = async (term: string) => {
    const id = randomUUID();
    const termEnc = await fx.admin.transaction(async (tx) =>
      Buffer.from(await encryptField(tx, fx.ctx, fx.other, 'erasures.term_enc', id, term)),
    );
    await fx.admin.execute(sql`
      insert into erasures (id, workspace_id, requested_by, term_kind, term_enc)
      values (${id}, ${fx.other}, ${fx.a}, 'name', ${termEnc})`);
    return id;
  };
  const runOther = (erasureId: string, transcripts: FileStore = store) =>
    runErasure({ ...fx.deps, transcripts }, { workspaceId: fx.other, erasureId });
  const stored = (text: string, externalRef: string | null = null, id?: string) =>
    addSession(fx.admin, fx.ctx, store, {
      workspaceId: fx.other,
      owner: fx.a,
      at: 'store',
      text,
      externalRef,
      ...(id ? { id } : {}),
    });
  /** The body a session holds now, read as readers read it. */
  const bodyOf = async (id: string) => {
    const row = await columns(id);
    return withWorkspaceWorker(fx.deps.db, fx.other, (tx) =>
      readSourceBody(
        tx,
        { ...fx.deps, transcripts: store },
        {
          id,
          workspaceId: fx.other,
          contentEnc: row.content_enc,
          contentBlob: row.content_blob,
          contentRemovedAt: null,
        },
      ),
    );
  };

  /**
   * The store, with each get of the object `id` names at that moment first doing what another
   * erasure of the workspace does, once per text: a new object holding the text, the row moved to
   * it (erase_set_source_object) and committed, then the old object deleted. That get answers no
   * object; every other key reads as before.
   */
  const movedOnGet = async (id: string, blob: string, texts: string[]): Promise<FileStore> => {
    const mover = await askOther('Nobody Else');
    await fx.admin.execute(sql`update erasures set state = 'running' where id = ${mover}`);
    let current = blob;
    const left = [...texts];
    return {
      ...store,
      get: async (key) => {
        const text = left[0];
        if (key !== transcriptKey(fx.other, current) || text === undefined) return store.get(key);
        left.shift();
        const next = randomUUID();
        const sealed = await fx.admin.transaction((tx) =>
          encryptField(tx, fx.ctx, fx.other, 'source_items.content_enc', id, text),
        );
        await store.put(transcriptKey(fx.other, next), sealed);
        await withWorkspaceWorker(fx.deps.db, fx.other, (tx) =>
          tx.execute(sql`
            select erase_set_source_object(${mover}::uuid, ${id}::uuid, ${current}::uuid,
                                           ${next}::uuid, ${sealed.length}::integer, ${null}::text)`),
        );
        await store.delete(key);
        current = next;
        return null;
      },
    };
  };

  // Before the missing-object test below, which leaves a row whose object is gone: these expect
  // no warn line.
  it('reads a body another erasure moved after the page was read, never as missing, and masks it on the next try', async () => {
    const s = await stored('Ulla Nyberg asked for the April renewal.');
    const moving = await movedOnGet(s.id, s.blob as string, [
      'Ulla Nyberg asked for the moved renewal.',
    ]);
    const id = await askOther('Ulla Nyberg');
    const warn = vi.spyOn(log, 'warn');
    const error = vi.spyOn(log, 'error');
    try {
      // The body is read from the object it moved to and holds the term, so the erasure writes
      // it; erase_set_source_object refuses, as the row no longer names the object the page read,
      // and the try fails to run again. Nothing counts the row as missing.
      expect(pgErrorCode(await runOther(id, moving).catch((e: unknown) => e))).toBe('40001');
      expect(await ended(id)).toMatchObject({ state: 'running' });
      await runOther(id);
      expect(warn).not.toHaveBeenCalled();
      // The failed try's own line, and none that says a body is missing.
      expect(error.mock.calls).toEqual([
        ['Could not erase', expect.objectContaining({ erasureId: id, code: '40001' })],
      ]);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
    expect(await ended(id)).toMatchObject({ state: 'done', counts: { sources: 1 } });
    expect(await bodyOf(s.id)).toBe('[erased] asked for the moved renewal.');
  });

  it('fails the try, as before, when a body moved again before its new object was read', async () => {
    const s = await stored('Viggo Holm asked for the April renewal.');
    const moving = await movedOnGet(s.id, s.blob as string, [
      'Viggo Holm asked for the May renewal.',
      'Viggo Holm asked for the June renewal.',
    ]);
    const id = await askOther('Viggo Holm');
    await expect(runOther(id, moving)).rejects.toBeInstanceOf(SourceBodyMissingError);
    expect(await ended(id)).toMatchObject({ state: 'running' });
    // Not passed over as missing: the term is still in the object the row names, for the next try.
    expect(await bodyOf(s.id)).toBe('Viggo Holm asked for the June renewal.');
  });

  it('masks the ref and the summary of a session whose object is missing, the bodies around it, and ends done', async () => {
    const [first, lost, last] = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000003300${n}`);
    await stored('Lena Vogt asked for the April renewal.', null, first);
    const gone = await stored(
      'Lena Vogt asked for the May renewal.',
      'claude-code:call with Lena Vogt',
      lost,
    );
    await stored('Lena Vogt asked for the June renewal.', null, last);
    await setSummary(fx.admin, fx.ctx, fx.other, lost as string, {
      title: 'Lena Vogt call',
      text: 'Lena Vogt asked for the May renewal.',
      refs: [],
    });
    // Rows restored to a point before an erasure or the expiry deleted the object.
    await store.delete(transcriptKey(fx.other, gone.blob as string));
    const id = await askOther('Lena Vogt');
    const warn = vi.spyOn(log, 'warn');
    const error = vi.spyOn(log, 'error');
    try {
      await runOther(id);
      expect(warn.mock.calls).toEqual([
        [
          'An erasure found sessions whose transcript object is missing; it masked the rest',
          { workspaceId: fx.other, erasureId: id, sessions: 1 },
        ],
      ]);
      expect(error).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
    expect(await ended(id)).toMatchObject({ state: 'done', counts: { sources: 3 } });
    expect(await bodyOf(first as string)).toBe('[erased] asked for the April renewal.');
    expect(await bodyOf(last as string)).toBe('[erased] asked for the June renewal.');
    expect(await columns(lost as string)).toEqual({
      content_enc: null,
      content_blob: gone.blob,
      external_ref: 'claude-code:call with [erased]',
    });
    const [row] = await fx.admin.execute<{ summary_enc: Buffer }>(
      sql`select summary_enc from source_items where id = ${lost}`,
    );
    const summary = await withWorkspaceWorker(fx.deps.db, fx.other, (tx) =>
      readSourceSummary(tx, fx.deps, {
        id: lost as string,
        workspaceId: fx.other,
        summaryEnc: row?.summary_enc ?? null,
      }),
    );
    expect(summary).toEqual({
      title: '[erased] call',
      text: '[erased] asked for the May renewal.',
      refs: [],
    });
  });

  it('still fails the try when the store cannot be reached', async () => {
    await stored('Held in the store.');
    const down: FileStore = {
      ...store,
      get: async () => {
        throw new Error('The store is down');
      },
    };
    const id = await askOther('Moritz Brandt');
    await expect(runOther(id, down)).rejects.toThrow('The store is down');
    expect(await ended(id)).toMatchObject({ state: 'running' });
  });

  it('fetches up to 16 bodies at once, well inside the time one at a time takes', async () => {
    for (let n = 0; n < 64; n++) await stored(`Session ${n} about the renewal.`);
    let open = 0;
    let most = 0;
    const slow: FileStore = {
      ...store,
      get: async (key) => {
        open += 1;
        most = Math.max(most, open);
        try {
          await sleep(50);
          return await store.get(key);
        } finally {
          open -= 1;
        }
      },
    };
    const id = await askOther('Nobody Here');
    const started = Date.now();
    await runOther(id, slow);
    const took = Date.now() - started;
    expect(await ended(id)).toMatchObject({ state: 'done' });
    expect(most).toBe(16);
    expect(took).toBeLessThan((64 * 50) / 2);
  });
});
