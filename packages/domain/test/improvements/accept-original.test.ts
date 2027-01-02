// An accepted change writes a text version and no file_blobs row. loadOriginal answers the newest
// row at or below a version, so the file keeps the upload's original: the accept reply names it,
// as a read of the file right after does.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalFileStore } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { putOriginal } from '../../src/originals/put.ts';
import type { Ctx } from '../../src/types.ts';
import { PDF } from '../originals/bytes.ts';
import { type Fixture, setup, storeProposal } from './fixture.ts';

let fx: Fixture;
let ctx: Ctx;
beforeAll(async () => {
  fx = await setup();
  const files = createLocalFileStore(mkdtempSync(join(tmpdir(), 'onebrain-originals-')));
  // As the upload's tests do: no free-space floor, so an upload never depends on the runner's disk.
  ctx = { ...fx.ctx, files, env: { ...fx.ctx.env, ORIGINALS_MIN_FREE_BYTES: 0 } };
});
afterAll(() => fx?.close());

/** A new text the agent proposed for the file, which a@test accepts. */
const proposeAndAccept = async (path: string) => {
  const proposed = await storeProposal(ctx, fx.asAgent, {
    path,
    body: 'The text the agent proposes',
    baseVersion: await fx.currentVersion(path),
  });
  return acceptImprovement(ctx, fx.asA, { id: proposed.improvement.id });
};
const lastAction = async () =>
  (
    await fx.admin.execute<{ action: string }>(sql`
      select action from audit_events where workspace_id = ${fx.kenso} order by seq desc limit 1`)
  )[0]?.action;

describe('accepting a change to a file', () => {
  it("names the upload's original, as a read of the file right after does", async () => {
    const path = 'handbook/plan.pdf';
    await putOriginal(ctx, fx.asA, { path, baseVersion: 0, body: 'The plan', file: PDF });
    const { file } = await proposeAndAccept(path);
    // Loading the original adds no event: the accept's stays the last of its transaction.
    expect(await lastAction()).toBe('improvement.accept');
    expect(file).toMatchObject({ version: 2, changeKind: 'improvement' });
    expect(file?.original).toEqual({
      version: 1,
      mediaType: 'application/pdf',
      sizeBytes: PDF.length,
    });
    expect(file?.original).toEqual((await getFile(ctx, fx.asA, { path })).original);
  });

  it('names none for a file that never had an original', async () => {
    const path = 'handbook/notes.md';
    await putFile(ctx, fx.asA, { path, body: 'Notes', baseVersion: 0 });
    const { file } = await proposeAndAccept(path);
    expect(file?.original).toBeNull();
    expect(await lastAction()).toBe('improvement.accept');
    expect((await getFile(ctx, fx.asA, { path })).original).toBeNull();
  });
});
