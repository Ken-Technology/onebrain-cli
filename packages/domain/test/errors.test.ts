// fromDatabaseError over the errors Postgres really raises, so a change in their wording shows up.
import { randomUUID } from 'node:crypto';
import { type Db, groups, nodes, type Tx, workspaceKeys } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  fromDatabaseError,
  pgErrorCode,
  SQLSTATE_FOLDER_CHANGED,
  SQLSTATE_FORBIDDEN,
} from '../src/index.ts';

let database: TestDatabase;
let app: Db;

beforeAll(async () => {
  database = await createTestDatabase();
  app = database.connect('app');
});
afterAll(() => database?.drop());

const caught = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the statement to fail');
};

/** A transaction scoped to a workspace, as withPrincipal sets it. */
const inWorkspace = (fn: (tx: Tx) => Promise<unknown>) =>
  app.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.workspace_id', ${randomUUID()}, true)`);
    return fn(tx);
  });

describe('fromDatabaseError on real Postgres errors', () => {
  it('is forbidden for a row-level security refusal', async () => {
    const error = await caught(
      inWorkspace((tx) => tx.insert(groups).values({ workspaceId: randomUUID(), name: 'x' })),
    );
    expect(pgErrorCode(error)).toBe('42501');
    expect(fromDatabaseError(error)).toMatchObject({ code: 'forbidden' });
  });

  it('is forbidden for a refusal our own SQL raises as OB403', async () => {
    const error = await caught(
      inWorkspace((tx) =>
        tx.execute(
          sql`do $$ begin raise exception 'Only an admin can do this' using errcode = 'OB403'; end $$`,
        ),
      ),
    );
    expect(pgErrorCode(error)).toBe(SQLSTATE_FORBIDDEN);
    expect(fromDatabaseError(error)).toMatchObject({
      code: 'forbidden',
      message: 'You may not change this',
    });
  });

  it('is conflict for a node whose folder moved or was deleted, raised as OB409', async () => {
    const error = await caught(
      inWorkspace((tx) =>
        tx.execute(
          sql`do $$ begin raise exception 'the folder changed while this was written' using errcode = 'OB409'; end $$`,
        ),
      ),
    );
    expect(pgErrorCode(error)).toBe(SQLSTATE_FOLDER_CHANGED);
    expect(fromDatabaseError(error)).toMatchObject({
      code: 'conflict',
      message: 'That folder was moved or deleted while you were saving. Try again.',
    });
  });

  it('is null for a missing grant, which the API answers with 500', async () => {
    const error = await caught(inWorkspace((tx) => tx.delete(workspaceKeys)));
    expect(pgErrorCode(error)).toBe('42501');
    expect(fromDatabaseError(error)).toBeNull();
  });

  it('is null for a query without its workspace, raised as OB001', async () => {
    const viaDrizzle = await caught(app.select().from(nodes));
    const viaClient = await caught(app.$client`select count(*) from nodes`);
    expect([pgErrorCode(viaDrizzle), pgErrorCode(viaClient)]).toEqual(['OB001', 'OB001']);
    expect([fromDatabaseError(viaDrizzle), fromDatabaseError(viaClient)]).toEqual([null, null]);
  });
});
