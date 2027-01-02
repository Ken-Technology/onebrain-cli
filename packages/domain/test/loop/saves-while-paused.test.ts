import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgErrorCode } from '../../src/errors.ts';
import { putFile } from '../../src/files/put.ts';
import { remember } from '../../src/memories/remember.ts';
import { search } from '../../src/search/search.ts';
import { createSource } from '../../src/sources/create.ts';
import { type MeteringFixture, meteringFixture } from './metering-fixture.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('remember, write, capture and search while the loop is paused at its cap', () => {
  let fx: MeteringFixture;
  beforeAll(async () => {
    fx = await meteringFixture();
    // Over the cap and paused, as the cap check leaves a workspace.
    await fx.spend(20_000);
    await fx.admin.execute(sql`update loop_settings set monthly_cap_cents = 1, paused_reason = 'cap'
      where workspace_id = ${fx.workspaceId}`);
    // In this file's own database only: the API role loses every right on the two tables, so any
    // read of them by remember, write, capture or search fails with 42501.
    await fx.admin.execute(sql`revoke all on loop_settings, model_usage from onebrain_app`);
  });
  afterAll(() => fx?.close());

  it('the API role cannot read either table in this database', async () => {
    for (const table of ['loop_settings', 'model_usage']) {
      const code = await withPrincipal(fx.app, fx.asAdmin, (tx) =>
        tx.execute(sql.raw(`select 1 from ${table} limit 1`)),
      ).then(
        () => 'ok',
        (error) => pgErrorCode(error),
      );
      expect(code, table).toBe('42501');
    }
  });

  it('remember returns a memory id', async () => {
    const { memory, created } = await remember(fx.ctx, fx.asEditor, {
      text: 'Acme prefers invoices by email',
    });
    expect(created).toBe(true);
    expect(memory.id).toMatch(UUID);
  });

  it('a file write makes a version', async () => {
    const file = await putFile(fx.ctx, fx.asEditor, {
      path: 'me/acme.md',
      body: 'Renewal is in March.',
      baseVersion: 0,
    });
    expect(file).toMatchObject({ path: 'me/acme.md', version: 1 });
  });

  it('a capture stores the session', async () => {
    const source = await createSource(fx.ctx, fx.asEditor, {
      kind: 'session',
      visibility: 'private',
      content: 'user: When does Acme renew?\nassistant: In April.',
    });
    expect(source).toMatchObject({ kind: 'session', visibility: 'private' });
  });

  it('search answers', async () => {
    const found = await search(fx.ctx, fx.asEditor, { query: 'acme invoices' });
    expect(Array.isArray(found.data)).toBe(true);
  });
});
