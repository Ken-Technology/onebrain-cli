// Task 24 (cloud): GET sources/{id} and GET sources answer a source's summary and when its body
// was removed; a removed body answers excerpt null; the export writes both. On the memories
// fixture: a@test owns every session here, each private to a@test.
import { setTimeout as sleep } from 'node:timers/promises';
import { type FileStore, log } from '@onebrain/core';
import type { Db } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { strFromU8, unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportWorkspace } from '../../src/lifecycle/export.ts';
import { getSource } from '../../src/sources/get.ts';
import { listSources } from '../../src/sources/list.ts';
import { transcriptKey } from '../../src/transcripts/shared.ts';
import { type Fixture, setup } from '../memories/fixture.ts';
import { addSession, type BodyAt, setSummary, transcriptStore } from './stored-session.ts';

const SUMMARY = {
  title: 'Renewal email',
  text: 'Asked to resend the Acme renewal email; it went out again and the client confirmed.',
  refs: ['apps/api/src/app.ts', 'DEV-20381'],
};
const KEPT = 'Acme asked to resend the renewal email.';
const AN_ISO_TIME = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

let fx: Fixture;
const store = transcriptStore();
const ids = { kept: '', removed: '', plain: '' };

beforeAll(async () => {
  fx = await setup();
  const add = async (text: string, at: BodyAt) =>
    (await addSession(fx.admin, fx.ctx, store, { workspaceId: fx.kenso, text, at, owner: fx.a }))
      .id;
  ids.kept = await add(KEPT, 'store');
  ids.removed = await add('Acme asked about the renewal, since removed.', 'removed');
  ids.plain = await add('A session with no summary yet.', 'column');
  await setSummary(fx.admin, fx.ctx, fx.kenso, ids.kept, SUMMARY);
  await setSummary(fx.admin, fx.ctx, fx.kenso, ids.removed, SUMMARY);
}, 60_000);
afterAll(() => fx?.close());
const ctx = () => ({ ...fx.ctx, transcripts: store });
/** Each line of the export's sources.jsonl, by id. */
const exported = async () => {
  const zip = await exportWorkspace(ctx(), fx.asA);
  const entries = unzipSync(new Uint8Array(await new Response(zip.stream).arrayBuffer()));
  const lines = strFromU8(entries['sources.jsonl'] ?? new Uint8Array())
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return Object.fromEntries(lines.map((line) => [line.id, line]));
};
/** A summarized session of a@test whose body is in the store. */
const storedWithSummary = async () => {
  const added = await addSession(fx.admin, fx.ctx, store, {
    workspaceId: fx.kenso,
    text: KEPT,
    at: 'store',
    owner: fx.a,
  });
  await setSummary(fx.admin, fx.ctx, fx.kenso, added.id, SUMMARY);
  return added;
};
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

describe('getSource', () => {
  it('answers the summary beside the excerpt while the body is kept', async () => {
    expect(await getSource(ctx(), fx.asA, { id: ids.kept })).toMatchObject({
      excerpt: KEPT,
      truncated: false,
      summary: SUMMARY,
      contentRemovedAt: null,
    });
  });

  it('answers excerpt null, the summary and contentRemovedAt once the body is removed', async () => {
    expect(await getSource(ctx(), fx.asA, { id: ids.removed })).toMatchObject({
      excerpt: null,
      truncated: false,
      summary: SUMMARY,
      contentRemovedAt: AN_ISO_TIME,
    });
  });

  it('answers summary null for a source that has none', async () => {
    expect(await getSource(ctx(), fx.asA, { id: ids.plain })).toMatchObject({
      summary: null,
      contentRemovedAt: null,
    });
  });

  it('answers contentRemovedAt for a body removed after its row was read', async () => {
    const raced = await storedWithSummary();
    const get = removedOnGet(raced.id, raced.blob);
    try {
      expect(await getSource(ctx(), fx.asA, { id: raced.id })).toMatchObject({
        excerpt: null,
        truncated: false,
        summary: SUMMARY,
        contentRemovedAt: AN_ISO_TIME,
      });
    } finally {
      get.mockRestore();
    }
  });

  it("answers another person's private session as missing, summary and all", async () => {
    await expect(getSource(ctx(), fx.asB, { id: ids.removed })).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('listSources', () => {
  it('answers each row with its summary and contentRemovedAt', async () => {
    const page = await listSources(ctx(), fx.asA, {});
    const byId = Object.fromEntries(page.data.map((source) => [source.id, source]));
    expect(byId[ids.kept]).toMatchObject({ summary: SUMMARY, contentRemovedAt: null });
    expect(byId[ids.removed]).toMatchObject({ summary: SUMMARY, contentRemovedAt: AN_ISO_TIME });
    expect(byId[ids.plain]).toMatchObject({ summary: null, contentRemovedAt: null });
  });

  it("opens the page's summaries with one key read, and records its audit last", async () => {
    // The app role's connection, logging every statement the list sends through Drizzle.
    const statements: string[] = [];
    const db = drizzle(fx.ctx.db.$client, {
      casing: 'snake_case',
      logger: { logQuery: (query) => statements.push(query) },
    }) as unknown as Db;
    const page = await listSources({ ...ctx(), db }, fx.asA, {});
    expect(page.data.filter((source) => source.summary !== null).length).toBeGreaterThan(1);
    // assertKeyActive, then the summaries' data key: not one read per summary.
    expect(statements.filter((query) => /from "workspace_keys"/.test(query))).toHaveLength(2);
    expect(statements.at(-1)).toMatch(/^\s*insert into "audit_events"/);
  });

  it("lists no other person's private session, nor its summary", async () => {
    const page = await listSources(ctx(), fx.asB, {});
    const seen = page.data.map((source) => source.id);
    expect(seen).not.toContain(ids.kept);
    expect(seen).not.toContain(ids.removed);
    expect(page.data.map((source) => source.summary)).not.toContainEqual(SUMMARY);
  });
});

describe('exportWorkspace', () => {
  it('writes the summary and contentRemovedAt, and content null once removed', async () => {
    const byId = await exported();
    expect(byId[ids.kept]).toMatchObject({
      content: KEPT,
      summary: SUMMARY,
      contentRemovedAt: null,
    });
    expect(byId[ids.removed]).toMatchObject({
      content: null,
      summary: SUMMARY,
      contentRemovedAt: AN_ISO_TIME,
    });
    expect(byId[ids.plain]).toMatchObject({ summary: null, contentRemovedAt: null });
  });

  it('writes contentRemovedAt for a body removed after its page was read', async () => {
    const raced = await storedWithSummary();
    const get = removedOnGet(raced.id, raced.blob);
    try {
      expect((await exported())[raced.id]).toMatchObject({
        content: null,
        summary: SUMMARY,
        contentRemovedAt: AN_ISO_TIME,
      });
    } finally {
      get.mockRestore();
    }
  });

  it('writes a session whose object is missing as a removed one with no removal time, and finishes (task 33)', async () => {
    // Rows restored to a point before an erasure or the expiry deleted their object.
    const lost = await storedWithSummary();
    await store.delete(transcriptKey(fx.kenso, lost.blob as string));
    const warn = vi.spyOn(log, 'warn');
    const error = vi.spyOn(log, 'error');
    try {
      const byId = await exported();
      expect(byId[lost.id]).toMatchObject({
        content: null,
        summary: SUMMARY,
        contentRemovedAt: null,
      });
      expect(byId[ids.kept]).toMatchObject({ content: KEPT });
      expect(byId[ids.plain]).toMatchObject({ content: 'A session with no summary yet.' });
      // The row's line with ids, after the row was read again; one line for the export.
      expect(error.mock.calls).toEqual([
        [
          'A source body is missing',
          { workspaceId: fx.kenso, sourceId: lost.id, reason: 'not_in_store' },
        ],
      ]);
      expect(warn.mock.calls).toEqual([
        [
          'An export wrote sessions whose transcript object is missing without their body',
          { workspaceId: fx.kenso, sessions: 1 },
        ],
      ]);
    } finally {
      warn.mockRestore();
      error.mockRestore();
      await store.put(transcriptKey(fx.kenso, lost.blob as string), lost.sealed);
    }
  });

  it('fetches up to 16 bodies from the store at once, well inside the time one at a time takes (task 33)', async () => {
    // In the other workspace, so this export reads these 64 alone.
    for (let n = 0; n < 64; n++) {
      await addSession(fx.admin, fx.ctx, store, {
        workspaceId: fx.other,
        text: `Session ${n} about the renewal.`,
        at: 'store',
        owner: fx.a,
      });
    }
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
    const started = Date.now();
    const zip = await exportWorkspace({ ...fx.ctx, transcripts: slow }, fx.asAInOther);
    const entries = unzipSync(new Uint8Array(await new Response(zip.stream).arrayBuffer()));
    const took = Date.now() - started;
    const lines = strFromU8(entries['sources.jsonl'] ?? new Uint8Array())
      .trim()
      .split('\n');
    expect(lines).toHaveLength(64);
    expect(lines.map((line) => (JSON.parse(line) as { content: string }).content).sort()).toEqual(
      Array.from({ length: 64 }, (_, n) => `Session ${n} about the renewal.`).sort(),
    );
    expect(most).toBe(16);
    expect(took).toBeLessThan((64 * 50) / 2);
  });
});
