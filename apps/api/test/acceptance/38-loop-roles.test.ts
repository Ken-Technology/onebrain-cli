// Steps 24 and 26 of the loop's acceptance test: the loop's database
// role stays inside its workspace and the worker's stays read-only, and a revoked key stops the
// loop. In process on a dev machine; against the built image in CI.
import { randomUUID } from 'node:crypto';
import { closeDb, createDb } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postSession, rest, type Stack, setupKenso, startStack } from './helpers.ts';

const QUOTE = 'we agreed the Acme renewal moves from March to April';
const SESSION = [
  'user: Any news on Acme?',
  `assistant: Yes, ${QUOTE}.`,
  'user: Good, note it.',
].join('\n');

/** The SQLSTATE of a failed statement: Drizzle wraps the Postgres error in `cause`. */
const code = (error: unknown) =>
  (error as { cause?: { code?: string } }).cause?.code ?? (error as { code?: string }).code;

/** A memory row with placeholder bytes, never decrypted. */
const insertInto = (workspace: string) => sql`
  insert into memories (workspace_id, text_enc, author_principal_id, dedupe_key)
  values (${workspace}::uuid, decode('00', 'hex'), ${randomUUID()}::uuid, ${randomUUID()})`;

describe('38. the loop role, and a revoked key stops the loop (steps 24 and 26)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let kenso = '';
  let other = '';

  const workspaceId = async (slug: string): Promise<string> =>
    (await stack.adminSql`select id from workspaces where slug = ${slug}`)[0]?.id;
  const count = async (table: 'extractions' | 'memory_evidence'): Promise<number> =>
    (
      await stack.adminSql`select count(*)::int as n from ${stack.adminSql(table)}
        where workspace_id = ${kenso}`
    )[0]?.n;
  const calls = async () => (await stack.model.calls()).length;

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a } = await setupKenso(stack));
    await stack.bootstrap('Other', 'other@test', 'other');
    kenso = await workspaceId('kenso');
    other = await workspaceId('other');
  });
  afterAll(() => stack?.stop());

  it("24. Role check. Connected as onebrain_loop: set role onebrain_owner fails, a select without the workspace setting raises an error, and a write to another workspace's memories is refused. Connected as onebrain_worker, an insert into memories is still refused.", async () => {
    const [theirs] = await stack.adminSql`
      insert into memories (workspace_id, text_enc, author_principal_id, dedupe_key)
      values (${other}, decode('00', 'hex'), ${randomUUID()}, ${randomUUID()}) returning id`;

    // One connection, so `reset role` acts on the session that tried `set role`.
    const loop = createDb(stack.loopUrl, { max: 1 });
    try {
      await expect(loop.execute(sql`set role onebrain_owner`)).rejects.toMatchObject({
        cause: { code: '42501' },
      });
      await loop.execute(sql`reset role`);
      const [row] = await loop.execute<{ who: string }>(sql`select current_user as who`);
      expect(row?.who).toBe('onebrain_loop');
      // app_workspace_id() raises OB001 (packages/db/sql/01-settings.sql) rather than counting 0.
      await expect(loop.execute(sql`select count(*) from memories`)).rejects.toMatchObject({
        cause: { code: 'OB001' },
      });
      // Scoped to kenso, as withLoop scopes a loop job.
      const inKenso = (statement: SQL) =>
        loop.transaction(async (tx) => {
          await tx.execute(sql`select set_config('app.workspace_id', ${kenso}, true)`);
          return tx.execute(statement);
        });
      // memories_loop's with check refuses a row of another workspace...
      expect(await inKenso(insertInto(other)).then(() => 'ok', code)).toBe('42501');
      // ...and its using clause hides that workspace's rows, so an update changes nothing.
      const updated = await inKenso(
        sql`update memories set status = 'retired' where id = ${theirs?.id}::uuid returning id`,
      );
      expect(updated).toHaveLength(0);
    } finally {
      await closeDb(loop);
    }
    const [after] = await stack.adminSql`select status from memories where id = ${theirs?.id}`;
    expect(after?.status).toBe('unreviewed');

    const worker = createDb(stack.workerUrl, { max: 1 });
    try {
      const refused = await worker
        .transaction(async (tx) => {
          await tx.execute(sql`select set_config('app.workspace_id', ${kenso}, true)`);
          await tx.execute(insertInto(kenso));
        })
        .then(() => 'ok', code);
      expect(refused).toBe('42501'); // 47-worker-policies.sql revoked the insert
    } finally {
      await closeDb(worker);
    }
  });

  it('26. Key revoke. After POST key/revoke on a workspace, its loop jobs stop and the fake receives nothing more for it.', async () => {
    const as = (token: string) => rest(stack, token);
    const loop = async (mode: 'direct' | 'batch') => {
      const settings = { enabled: true, endpoint: 'fake', mode, monthlyCapCents: 500 };
      expect((await as(admin).put('loop/settings', settings)).status).toBe(200);
    };
    await loop('direct');
    await stack.runJobs(); // the first switch-on's loop-run job

    // Before the revoke the loop runs here: a call, and a memory with its evidence.
    await stack.model.script([
      {
        answer: {
          items: [
            { text: 'The Acme renewal moved from March to April.', quote: QUOTE, kind: 'fact' },
          ],
        },
      },
    ]);
    // Counted before the post, so the tick below is what the count measures.
    const start = await calls();
    expect((await postSession(stack, a, SESSION, { folder: 'clients/acme' })).status).toBe(201);
    await stack.tick();
    expect(await calls()).toBeGreaterThan(start);
    expect(await count('memory_evidence')).toBe(1);

    // A second session waits for the next tick when the key is revoked. It came in batch mode, where the
    // job it sends makes its row and no call: in direct mode the image's worker reads it at once.
    await loop('batch');
    const second = 'user: Acme asks for a discount on the renewal. Note it.';
    expect((await postSession(stack, a, second, { folder: 'clients/acme' })).status).toBe(201);
    await stack.runJobs();
    await loop('direct');
    expect(await count('extractions')).toBe(2);
    const revoked = await as(admin).post('key/revoke');
    expect(revoked.status).toBe(200);
    await stack.runJobs(); // the key-revoke job
    // Counted after the revoke, so only the two ticks below are measured (no scheduled tick runs:
    // the image's loop schedules are deleted when the stack attaches, helpers.ts).
    const atRevoke = await calls();
    await stack.tick();
    await stack.tick();
    expect(await calls()).toBe(atRevoke);

    expect(await count('extractions')).toBe(0);
    expect(await count('memory_evidence')).toBe(0);
    const [settings] = await stack.adminSql`
      select enabled, key_enc is null as no_key from loop_settings where workspace_id = ${kenso}`;
    expect(settings).toEqual({ enabled: false, no_key: true });
  });
});
