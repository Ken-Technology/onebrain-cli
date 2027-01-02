import { closeDb, createDb } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rest, type Stack, startStack } from './helpers.ts';

describe('19. the app role cannot leave row-level security', () => {
  let stack: Stack;
  beforeAll(async () => {
    stack = await startStack();
    // One node, so the count below has a row to check the policy on: on an empty table the planner
    // may pick a scan that never asks for the workspace, and the count is 0 whatever the policy says.
    await stack.bootstrap('Kenso', 'admin@test', 'kenso');
    const put = await rest(stack, await stack.token('admin@test')).put('files', {
      path: 'notes/roles.md',
      body: '# Roles\nThe app role reads nothing without a workspace.',
      baseVersion: 0,
    });
    expect(put.status).toBe(200);
  });
  afterAll(() => stack?.stop());

  it('cannot become the owner, stays itself, and reads nothing without settings', async () => {
    expect((await stack.adminSql`select count(*)::int as n from nodes`)[0]?.n).toBeGreaterThan(0);
    // One connection, so `reset role` acts on the session that tried `set role`.
    const db = createDb(stack.appUrl, { max: 1 });
    try {
      // Drizzle wraps the Postgres error; its cause holds the SQLSTATE.
      await expect(db.execute(sql`set role onebrain_owner`)).rejects.toMatchObject({
        cause: { code: '42501' },
      });
      await db.execute(sql`reset role`);
      const [row] = await db.execute<{ who: string }>(sql`select current_user as who`);
      expect(row?.who).toBe('onebrain_app');
      // app_workspace_id() raises OB001 (packages/db/sql/01-settings.sql) rather than counting 0.
      await expect(db.execute(sql`select app_workspace_id()`)).rejects.toMatchObject({
        cause: { code: 'OB001' },
      });
      await expect(db.execute(sql`select count(*) from nodes`)).rejects.toMatchObject({
        cause: { code: 'OB001' },
      });
    } finally {
      await closeDb(db);
    }
  });
});
