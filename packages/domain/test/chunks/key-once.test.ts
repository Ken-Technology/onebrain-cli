// DEV-37495: a chunk job and a fill batch read the workspace's key row once for all their pieces, not
// once for each. A revoke, a chunk that does not open and a key store that is down end them as before.
import { log } from '@onebrain/core';
import { createDb, type Db } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type IndexDeps, indexOwner } from '../../src/chunks/index-owner.ts';
import { cachedKeyCount } from '../../src/crypto/fields.ts';
import { decryptField } from '../../src/crypto/index.ts';
import { fillEmbeddings } from '../../src/embeddings/reembed.ts';
import { putFile } from '../../src/files/put.ts';
import { deleteSearchData } from '../../src/lifecycle/revoke.ts';
import { wire } from '../wire.ts';
import { basis, type Fixture, setup } from './fixture.ts';

const KEY = /from "?workspace_keys"?/;
let fx: Fixture;
let through: Awaited<ReturnType<typeof wire>>;
let db: Db;
let deps: IndexDeps; // the worker's, over a connection that writes down what Postgres gets

beforeAll(async () => {
  fx = await setup();
  through = await wire(fx.workerUrl);
  db = createDb(through.url, { max: 1 });
  deps = { ...fx.deps, db };
  // Opens the pool's one connection, and has the driver ask once for the types it does not know.
  await indexOwner(deps, (await written('A first file')).job);
});
afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  through?.close();
  await fx?.close();
});
beforeEach(async () => {
  await fx.admin.execute(sql`delete from chunks`);
  fx.embedded.length = 0;
});
afterEach(async () => {
  through.after();
  vi.restoreAllMocks();
  await state('active');
});

const state = (to: string) =>
  fx.admin.execute(sql`update workspace_keys set state = ${to} where workspace_id = ${fx.kenso}`);
/** A file of `n` pieces, those in `edited` with other words. */
const body = (n: number, edited: number[] = []) =>
  Array.from(
    { length: n },
    (_, i) => `## Part ${i}\n\nRenewal of client ${i}${edited.includes(i) ? ', signed' : ''}.`,
  ).join('\n\n');
let files = 0;
/** Writes a version of a file, a new one without `path`, and answers its chunk job. */
const written = async (text: string, path = `notes/${++files}.md`, baseVersion = 0) => {
  await putFile(fx.ctx, fx.asA, { path, body: text, baseVersion });
  const ownerId = await fx.versionId(path);
  return { path, job: { workspaceId: fx.kenso, ownerKind: 'file_version' as const, ownerId } };
};
/** `n` chunks that wait for the fill. */
const backlog = async (n: number) => {
  const { job } = await written(body(n));
  await indexOwner(fx.deps, { ...job, bulk: true });
};
const fill = (given = deps) =>
  fillEmbeddings(given, { modelId: 'fake', embed: given.embed }, fx.kenso, { settleMs: 0 });

/** What `work` sends to Postgres, without BEGIN and COMMIT, and how much of it reads the key's row. */
const cost = async <T>(work: () => Promise<T>) => {
  through.reset();
  const answer = await work();
  const sent = through.sent().filter((text) => !/^(begin|commit)/.test(text));
  return { answer, statements: sent.length, keys: sent.filter((text) => KEY.test(text)).length };
};
/** The key's row as it is stored: what a revoke overwrites, and a test puts back. */
const keyRow = async () => {
  const [row] = await fx.admin.execute<{ wrapped_key: Buffer; key_ref: string }>(
    sql`select wrapped_key, key_ref from workspace_keys where workspace_id = ${fx.kenso}`,
  );
  return row as { wrapped_key: Buffer; key_ref: string };
};
const total = async (table: 'chunks' | 'chunk_embeddings') =>
  (
    await fx.admin.execute<{ n: number }>(
      sql`select count(*)::int as n from ${sql.identifier(table)}`,
    )
  )[0]?.n;
/** Runs `then` when Postgres ran the `nth` statement that matches and the worker does not know it yet. */
const behind = (match: RegExp, nth: number, then: () => unknown) => {
  let seen = 0;
  through.after(async (statement) => {
    if (match.test(statement) && ++seen === nth) await then();
    return undefined;
  });
};

describe('the statements of a chunk job', () => {
  it.each([
    { name: 'an ordinary one', kind: {}, statements: 21 },
    { name: 'a bulk one', kind: { bulk: true as const }, statements: 15 },
  ])('$name: as many for a new file of 64 pieces as of 1', async ({ kind, statements }) => {
    for (const n of [1, 64]) {
      const { job } = await written(body(n));
      const ran = await cost(() => indexOwner(deps, { ...job, ...kind }));
      expect(ran, `${n} pieces`).toEqual({ answer: { chunks: n }, statements, keys: 3 });
    }
  });

  it('as many for an edit of 10 pieces as of 1, and no read of the key for a piece when none changed', async () => {
    const { path, job } = await written(body(12));
    await indexOwner(fx.deps, job);
    const edits = [
      { text: body(12, [4]), statements: 23, keys: 4 },
      { text: body(12, [0, 1, 2, 3, 5, 6, 7, 8, 9, 10]), statements: 23, keys: 4 },
      { text: `${body(12, [0, 1, 2, 3, 5, 6, 7, 8, 9, 10])}\n\n`, statements: 15, keys: 3 },
    ];
    for (const [i, { text, ...sent }] of edits.entries()) {
      const next = await written(text, path, i + 1);
      const ran = await cost(() => indexOwner(deps, next.job));
      expect(ran, `edit ${i}`).toEqual({ answer: { chunks: 12 }, ...sent });
    }
  });

  it('of a memory, and of a blank file', async () => {
    const ownerId = await fx.addMemory('Acme renews in March', null);
    const memory = { workspaceId: fx.kenso, ownerKind: 'memory' as const, ownerId };
    expect(await cost(() => indexOwner(deps, memory))).toEqual({
      answer: { chunks: 1 },
      statements: 20,
      keys: 3,
    });
    const blank = await written('');
    expect(await cost(() => indexOwner(deps, blank.job))).toEqual({
      answer: { chunks: 0 },
      statements: 14,
      keys: 3,
    });
  });
});

describe('the statements of a fill', () => {
  it('are as many for 64 chunks as for 1, and 3 when no chunk waits', async () => {
    for (const n of [1, 64]) {
      await backlog(n);
      expect(await cost(() => fill()), `${n} chunks`).toEqual({
        answer: { embedded: n, complete: true },
        statements: 13,
        keys: 4,
      });
    }
    expect(await cost(() => fill())).toEqual({
      answer: { embedded: 0, complete: true },
      statements: 3,
      keys: 1,
    });
  });
});

describe('a revoke', () => {
  it('behind any read of the key but the last look sends no text and stores no vector', async () => {
    await backlog(12);
    for (const nth of [1, 2]) {
      behind(KEY, nth, () => state('revoked'));
      await expect(fill(), `read ${nth}`).rejects.toMatchObject({ code: 'key_revoked' });
      await state('active');
    }
    expect(fx.embedded).toEqual([]);
    expect(await total('chunk_embeddings')).toBe(0);
  });

  // Every process keeps a key it used for up to 5 minutes. A read that sees the revoke drops it.
  it('between the key read of a fill and its last look leaves no key of the workspace in the worker', async () => {
    await backlog(12);
    const { wrapped_key } = await keyRow();
    const held = cachedKeyCount(); // with this workspace's: the chunk job above has just used it
    // What revoke_workspace_key (41-lifecycle.sql) does, without an admin caller: another connection
    // commits it while the fill's transaction is open.
    behind(KEY, 2, () =>
      fx.admin.execute(sql`
        update workspace_keys set state = 'revoked', wrapped_key = ''::bytea
         where workspace_id = ${fx.kenso}`),
    );
    const ended = await fill().catch((error: unknown) => error);
    const left = cachedKeyCount();
    await fx.admin.execute(sql`
      update workspace_keys set state = 'active', wrapped_key = ${wrapped_key}
       where workspace_id = ${fx.kenso}`);
    expect(ended).toMatchObject({ code: 'key_revoked' });
    expect(fx.embedded).toEqual([]);
    expect(await total('chunk_embeddings')).toBe(0);
    expect(left).toBe(held - 1);
    // It is this workspace's key that went: the next fill has to ask the key store for it.
    const unwrap = vi.spyOn(fx.deps.keys, 'unwrap');
    expect(await fill()).toEqual({ embedded: 12, complete: true });
    expect(unwrap.mock.calls.map(([workspaceId]) => workspaceId)).toEqual([fx.kenso]);
  });

  // The texts are on their way then, as they were behind the read for the last piece.
  it('behind the last look, right before the texts leave, still stores no vector', async () => {
    await backlog(12);
    behind(KEY, 3, () => state('revoked'));
    expect(await fill()).toEqual({ embedded: 0, complete: false });
    expect(fx.embedded).toHaveLength(12);
    expect(await total('chunk_embeddings')).toBe(0);
  });

  it('behind the key read of a chunk write waits until every piece is committed', async () => {
    const { job } = await written(body(12));
    let there: Promise<number | undefined> | undefined;
    const waits = async () => {
      for (let tries = 0; tries < 800; tries++) {
        const [row] = await fx.admin.execute<{ n: number }>(sql`
          select count(*)::int as n from pg_stat_activity
           where datname = current_database() and wait_event_type = 'Lock'`);
        if (row?.n) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    // The third read: the job's first look, the file's body, then the pieces.
    behind(KEY, 3, async () => {
      there = state('revoked').then(() => total('chunks'));
      await Promise.race([there, waits()]);
    });
    expect(await indexOwner(deps, { ...job, bulk: true })).toEqual({ chunks: 12 });
    expect(await there).toBe(12);
    await deleteSearchData(fx.deps.db, fx.kenso);
    expect(await total('chunks')).toBe(0);
    // The next job reads the key anew: nothing of the row it held is left.
    expect(await indexOwner(deps, { ...job, bulk: true })).toEqual({ chunks: 0 });
    expect(await total('chunks')).toBe(0);
  });
});

describe('a batch that cannot go on', () => {
  it('sends nothing when one of its chunks does not open', async () => {
    await backlog(12);
    await fx.admin.execute(sql`
      update chunks set text_enc = set_byte(text_enc, 20, get_byte(text_enc, 20) # 1) where ordinal = 7`);
    vi.spyOn(log, 'error').mockImplementation(() => {});
    await expect(fill()).rejects.toMatchObject({ name: 'IntegrityError', reason: 'bad_tag' });
    expect(fx.embedded).toEqual([]);
    expect(await total('chunk_embeddings')).toBe(0);
  });

  it('writes nothing and sends nothing when the key store is down', async () => {
    const down = Object.assign(Object.create(fx.deps.keys), {
      unwrap: async () => {
        throw new Error('The key store does not answer');
      },
    });
    // From then on the key this process holds is too old to use (TTL_MS, crypto/fields.ts).
    const expire = () => vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000);
    const { job } = await written(body(12));
    behind(/^delete from chunks/, 1, expire);
    await expect(indexOwner({ ...deps, keys: down }, job)).rejects.toThrow('does not answer');
    vi.restoreAllMocks();
    expect(await total('chunks')).toBe(0);

    await backlog(12);
    behind(/from chunks c where/, 1, expire);
    await expect(fill({ ...deps, keys: down })).rejects.toThrow('does not answer');
    vi.restoreAllMocks();
    expect(fx.embedded).toEqual([]);
    expect(await total('chunk_embeddings')).toBe(0);
  });
});

describe('the copies of the key a fill takes', () => {
  /** Collects each copy of the workspace's key made from here on. dataKey makes its own with Uint8Array.from. */
  const copies = async () => {
    const { wrapped_key, key_ref } = await keyRow();
    const key = await fx.deps.keys.unwrap(fx.kenso, wrapped_key, key_ref);
    const taken: Uint8Array[] = [];
    const from = Uint8Array.from;
    vi.spyOn(Uint8Array, 'from').mockImplementation((...given: unknown[]) => {
      const made = Reflect.apply(from, Uint8Array, given);
      if (Buffer.compare(made, key) === 0) taken.push(made);
      return made;
    });
    return { taken, readable: () => taken.filter((copy) => copy.some((byte) => byte !== 0)) };
  };

  it('are zeroed before the first text leaves', async () => {
    await backlog(12);
    const { taken, readable } = await copies();
    const atSend: number[] = [];
    const embed = async () => {
      atSend.push(readable().length);
      return basis(1);
    };
    expect(await fill({ ...deps, embed })).toEqual({ embedded: 12, complete: true });
    expect(taken.length).toBeGreaterThan(0);
    expect(atSend).toEqual(Array(12).fill(0));
    expect(readable()).toEqual([]);
  });

  it('are zeroed when a chunk does not open', async () => {
    await backlog(12);
    await fx.admin.execute(sql`
      update chunks set text_enc = set_byte(text_enc, 20, get_byte(text_enc, 20) # 1) where ordinal = 7`);
    vi.spyOn(log, 'error').mockImplementation(() => {});
    const { taken, readable } = await copies();
    await expect(fill()).rejects.toMatchObject({ name: 'IntegrityError', reason: 'bad_tag' });
    expect(taken.length).toBeGreaterThan(0);
    expect(readable()).toEqual([]);
  });
});

describe('two workspaces at once on one pool', () => {
  it('each write and open their own chunks alone', async () => {
    const sides = [
      { workspaceId: fx.kenso, caller: fx.asA, name: 'Kenso' },
      { workspaceId: fx.other, caller: fx.asAInOther, name: 'Other' },
    ];
    const jobs = [];
    for (const { workspaceId, caller, name } of sides) {
      for (const i of [1, 2, 3]) {
        const path = `both/${i}.md`;
        const text = body(8).replaceAll('client', `${name} client`);
        await putFile(fx.ctx, caller, { path, body: text, baseVersion: 0 });
        const ownerId = await fx.versionId(path, workspaceId);
        jobs.push({ workspaceId, ownerKind: 'file_version' as const, ownerId });
      }
    }
    const shared = Object.freeze({ ...fx.deps }); // a key's row put on it throws
    await Promise.all(jobs.map((job) => indexOwner(shared, { ...job, bulk: true })));
    const texts = await Promise.all(
      sides.map(async ({ workspaceId }) => {
        const seen: string[] = [];
        const embed = async (text: string) => {
          seen.push(text);
          return basis(1);
        };
        await fillEmbeddings(shared, { modelId: 'fake', embed }, workspaceId, { settleMs: 0 });
        return seen;
      }),
    );
    vi.spyOn(log, 'error').mockImplementation(() => {});
    for (const [i, { workspaceId, name }] of sides.entries()) {
      expect(texts[i]).toHaveLength(24);
      expect(texts[i]?.every((text) => text.includes(`${name} client`))).toBe(true);
      const rows = await fx.admin.execute<{ id: string; text_enc: Buffer }>(
        sql`select id, text_enc from chunks where workspace_id = ${workspaceId}`,
      );
      expect(rows).toHaveLength(24);
      const other = sides[1 - i]?.workspaceId as string;
      await fx.admin.transaction(async (tx) => {
        for (const { id, text_enc } of rows) {
          const open = (by: string) =>
            decryptField(tx, fx.ctx, by, 'chunks.text_enc', id, text_enc);
          expect(await open(workspaceId)).toContain(`${name} client`);
          await expect(open(other)).rejects.toMatchObject({ reason: 'bad_tag' });
        }
      });
    }
  });
});
