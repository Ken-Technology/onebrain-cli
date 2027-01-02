// Task 72: GET improvements lists the gate's statuses and shows its fields.
import { randomUUID } from 'node:crypto';
import { type Caller, improvements } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { putFile } from '../../src/files/put.ts';
import { listImprovements } from '../../src/improvements/list.ts';
import { type Fixture, setup } from './fixture.ts';

type Input = Parameters<typeof listImprovements>[2];
type Failure = { code: string; message: string };

let fx: Fixture;
const list = (caller: Caller, input: Input) => listImprovements(fx.ctx, caller, input);
const failure = async (promise: Promise<unknown>): Promise<Failure> => {
  try {
    await promise;
  } catch (error) {
    return error as Failure;
  }
  throw new Error('Expected the call to fail');
};

beforeAll(async () => {
  fx = await setup();
  await putFile(fx.ctx, fx.asA, { path: 'docs/one.md', body: '# One', baseVersion: 0 });
  const nodeId = await fx.nodeId('docs/one.md');
  const newId = randomUUID();
  await fx.admin.transaction(async (tx) => {
    const enc = (column: string, text: string) =>
      encryptField(tx, fx.ctx, fx.kenso, column, newId, text);
    await tx.insert(improvements).values({
      id: newId,
      workspaceId: fx.kenso,
      nodeId,
      baseVersion: 1,
      titleEnc: await enc('improvements.title_enc', 'Change docs/one.md'),
      whyEnc: await enc('improvements.why_enc', 'A test proposal'),
      newBodyEnc: await enc('improvements.new_body_enc', 'A new body'),
      status: 'pending',
      proposedBy: fx.agentId,
    });
  });
});
afterAll(() => fx?.close());

it('lists deferred and dropped proposals with the gate fields', async () => {
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    select id from improvements where workspace_id = ${fx.kenso} order by created_at limit 1`);
  await fx.admin.execute(sql`
    update improvements
       set status = 'dropped', origin = 'draft', drop_reason = 'unsupported', applied_version = null
     where id = ${row?.id}`);
  const page = await list(fx.asA, { status: 'deferred,dropped' });
  expect(page.data.find((improvement) => improvement.id === row?.id)).toMatchObject({
    status: 'dropped',
    origin: 'draft',
    dropReason: 'unsupported',
  });
  expect(await failure(list(fx.asA, { status: 'pending,open' }))).toMatchObject({
    code: 'invalid_request',
    message:
      'status is pending, accepted, dismissed, superseded, deferred, dropped, a comma list of them, or all',
  });
});
