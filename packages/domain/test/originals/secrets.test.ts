// Task 50 (secrets-originals, D34): when the text of an upload had anything redacted, its
// original is not kept: the version is written, nothing is stored, and the upload answers
// originalKept: false, reason: 'secrets'. A board is kept with the same masks in its JSON
// (DEV-16823), or refused when its JSON cannot show them.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalFileStore, type FileStore } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getFile } from '../../src/files/get.ts';
import { restoreFile, TEXT_ONLY_NOT_RESTORED } from '../../src/files/restore.ts';
import { getOriginal } from '../../src/originals/get.ts';
import { putOriginal } from '../../src/originals/put.ts';
import type { Ctx } from '../../src/types.ts';
import { type Fixture, setup } from '../chunks/fixture.ts';
import { BOARD, PDF } from './bytes.ts';

// As put.test.ts: the quota read answers 0 here.
vi.mock('../../src/originals/blobs.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/originals/blobs.ts')>()),
  workspaceOriginalBytes: async () => 0,
}));

// Built from parts, as packages/domain/test/redaction.test.ts does: no whole token in the source.
const stripe = ['sk', 'live', '51Habc123def456ghi789jkl'].join('_');

let fx: Fixture;
let files: FileStore;
let ctx: Ctx;
beforeAll(async () => {
  fx = await setup();
  files = createLocalFileStore(mkdtempSync(join(tmpdir(), 'onebrain-originals-')));
  ctx = { ...fx.ctx, files, env: { ...fx.ctx.env, ORIGINALS_MIN_FREE_BYTES: 0 } };
});
afterAll(() => fx?.close());

const upload = (path: string, body: string, file: Uint8Array = PDF, baseVersion = 0, on = ctx) =>
  putOriginal(on, fx.asA, { path, baseVersion, body, file });
const stored = async () => {
  let n = 0;
  for await (const _ of files.list('')) n += 1;
  return n;
};
const blobs = async (path: string) =>
  (
    await fx.admin.execute<{ version: number }>(sql`
      select b.version from file_blobs b join nodes n on n.id = b.node_id
       where n.workspace_id = ${fx.kenso} and n.path = ${path} order by b.version`)
  ).map((row) => row.version);
const events = async (path: string) =>
  (
    await fx.admin.execute<{ action: string; raw: string }>(sql`
      select e.action, e.detail::text as raw from audit_events e
        join nodes n on n.id = e.resource_id
       where n.workspace_id = ${fx.kenso} and n.path = ${path} order by e.seq`)
  ).map((row) => ({ action: row.action, detail: JSON.parse(row.raw) }));

describe('an upload whose text had something redacted', () => {
  it('writes the masked text, stores no bytes, and answers originalKept false', async () => {
    const before = await stored();
    const file = await upload('plans/deploy.pdf', `Deploy key is ${stripe}`);
    expect(file).toMatchObject({
      version: 1,
      body: 'Deploy key is [redacted:secret]',
      original: null,
      originalKept: false,
      reason: 'secrets',
    });
    expect(await blobs('plans/deploy.pdf')).toEqual([]);
    expect(await stored()).toBe(before);
    expect(await events('plans/deploy.pdf')).toEqual([
      {
        action: 'file.write',
        detail: { version: 1, changeKind: 'create', redacted: { secret: 1 } },
      },
    ]);
    expect((await getFile(ctx, fx.asA, { path: 'plans/deploy.pdf' })).original).toBeNull();
  });

  it('counts an email address as something redacted too', async () => {
    const file = await upload('plans/contacts.pdf', 'Write to jane@example.com');
    expect(file).toMatchObject({
      body: 'Write to [redacted:email]',
      originalKept: false,
      reason: 'secrets',
    });
    expect(await blobs('plans/contacts.pdf')).toEqual([]);
  });

  it('needs no room on the disk, since nothing is stored', async () => {
    const full = { ...ctx, env: { ...ctx.env, ORIGINALS_MIN_FREE_BYTES: Number.MAX_SAFE_INTEGER } };
    const kept = await upload('plans/full.pdf', `Key ${stripe}`, PDF, 0, full);
    expect(kept).toMatchObject({ originalKept: false, reason: 'secrets' });
    await expect(
      upload('plans/full-clean.pdf', 'Quarterly plan', PDF, 0, full),
    ).rejects.toMatchObject({
      code: 'file_too_large',
      extra: { reason: 'storage_full' },
    });
  });

  it('still names the older original a clean upload of the same file kept', async () => {
    const first = await upload('plans/q3.pdf', 'Quarterly plan');
    expect(first.original).toEqual({
      version: 1,
      mediaType: 'application/pdf',
      sizeBytes: PDF.length,
    });
    const second = await upload('plans/q3.pdf', `Quarterly plan, key ${stripe}`, PDF, 1);
    expect(second).toMatchObject({
      version: 2,
      originalKept: false,
      reason: 'secrets',
      original: { version: 1 },
    });
    expect(await blobs('plans/q3.pdf')).toEqual([1]);
  });

  it('refuses a restore of that version once a later upload is kept: it would show the later bytes beside its text', async () => {
    await upload('plans/later.pdf', `Deploy key is ${stripe}`);
    await upload('plans/later.pdf', 'Quarterly plan', PDF, 1);
    expect(await blobs('plans/later.pdf')).toEqual([2]);
    await expect(
      restoreFile(ctx, fx.asA, { path: 'plans/later.pdf', version: 1 }),
    ).rejects.toMatchObject({ code: 'conflict', message: TEXT_ONLY_NOT_RESTORED });
    expect(await getFile(ctx, fx.asA, { path: 'plans/later.pdf' })).toMatchObject({
      version: 2,
      original: { version: 2 },
    });
    expect(await blobs('plans/later.pdf')).toEqual([2]);
  });
});

describe('an upload with nothing redacted', () => {
  it('keeps the original as before, with no originalKept field', async () => {
    const file = await upload('plans/clean.pdf', 'Quarterly plan');
    expect(file.original).toEqual({
      version: 1,
      mediaType: 'application/pdf',
      sizeBytes: PDF.length,
    });
    expect('originalKept' in file).toBe(false);
    expect('reason' in file).toBe(false);
    expect(await blobs('plans/clean.pdf')).toEqual([1]);
  });
});

describe('a board whose text had something redacted (DEV-16823)', () => {
  const board = (els: object[]) => Buffer.from(JSON.stringify({ v: 1, els }), 'utf8');
  const box = { x: 0, y: 0, w: 200, h: 120 };
  const original = async (path: string) =>
    JSON.parse(Buffer.from((await getOriginal(ctx, fx.asA, { path })).bytes).toString('utf8'));

  it('keeps the save with the same masks in its JSON: the key and the email are gone', async () => {
    const els = [
      { id: 'sticky-1', kind: 'sticky', ...box, text: `Deploy key ${stripe}`, author: 'Ana' },
      {
        id: 'shape-1',
        kind: 'shape',
        ...box,
        label: 'Owner',
        sub: 'jane@example.com',
        tone: 'none',
      },
      { id: 'c-1', kind: 'connector', from: 'sticky-1', to: 'shape-1', style: 'flow' },
    ];
    const body = `# Plan\n\n- Deploy key ${stripe} (Ana)\n- Owner: jane@example.com\n`;
    const file = await upload('boards/keys.board', body, board(els));
    expect(file).toMatchObject({
      body: '# Plan\n\n- Deploy key [redacted:secret] (Ana)\n- Owner: [redacted:email]\n',
      original: { version: 1, mediaType: 'application/vnd.onebrain.board+json' },
    });
    expect('originalKept' in file).toBe(false);
    const kept = await original('boards/keys.board');
    expect(kept).toEqual({
      v: 1,
      els: [
        { ...els[0], text: 'Deploy key [redacted:secret]' },
        { ...els[1], sub: '[redacted:email]' },
        els[2],
      ],
    });
    // The size the reply, the row and the quota count is the stored board's.
    expect(file.original?.sizeBytes).toBe(Buffer.byteLength(JSON.stringify(kept)));
    expect(await blobs('boards/keys.board')).toEqual([1]);
  });

  it('refuses a save whose JSON shows less than its text masked, and stores nothing', async () => {
    const before = await stored();
    // The text joins a shape's label and its sub, "API key: <value>", and masks the value; in the
    // JSON the value stands alone in its string, where no rule finds it.
    const value = ['q7Rk2mXv', '9TpL4wZs8NbY'].join('');
    const split = board([
      { id: 'shape-1', kind: 'shape', ...box, label: 'API key', sub: value, tone: 'none' },
    ]);
    await expect(
      upload('boards/split.board', `# Plan\n\n- API key: ${value}\n`, split),
    ).rejects.toMatchObject({ code: 'invalid_request', extra: { reason: 'secrets' } });
    // An empty board under a text that masked something: nothing in it to mask.
    await expect(
      upload('boards/split.board', 'Sticky: write to jane@example.com', BOARD),
    ).rejects.toMatchObject({ code: 'invalid_request', extra: { reason: 'secrets' } });
    expect(await stored()).toBe(before);
    expect(await blobs('boards/split.board')).toEqual([]);
    await expect(getFile(ctx, fx.asA, { path: 'boards/split.board' })).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('keeps a board whose text had nothing redacted byte for byte', async () => {
    const bytes = board([{ id: 'text-1', kind: 'text', ...box, text: 'Plan', size: 'title' }]);
    await upload('boards/clean.board', '# Plan\n', bytes);
    const got = await getOriginal(ctx, fx.asA, { path: 'boards/clean.board' });
    expect(Buffer.from(got.bytes).equals(bytes)).toBe(true);
  });
});
