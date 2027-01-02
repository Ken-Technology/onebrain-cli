// Web wiring, task 10: GET improvements by several statuses, by file and folder, a page at a time
// to the microsecond, and who proposed each (a person, an agent, the loop).
import { randomUUID } from 'node:crypto';
import { type Caller, improvements } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { putFile } from '../../src/files/put.ts';
import { listImprovements } from '../../src/improvements/list.ts';
import { createFolder } from '../../src/tree/folders.ts';
import { testCaller } from '../helpers.ts';
import { type Fixture, setup } from './fixture.ts';

type Status = 'pending' | 'accepted' | 'dismissed' | 'superseded';
type Input = Parameters<typeof listImprovements>[2];
type Failure = { code: string; message: string };

let fx: Fixture;
let boss: Caller; // an admin person
let b: Caller; // an editor with no grant on vault
let loopId = '';
const id: Record<string, string> = {};

const list = (caller: Caller, input: Input) => listImprovements(fx.ctx, caller, input);
const ids = async (caller: Caller, input: Input) =>
  (await list(caller, input)).data.map((item) => item.id);
const failure = async (promise: Promise<unknown>): Promise<Failure> => {
  try {
    await promise;
  } catch (error) {
    return error as Failure;
  }
  throw new Error('Expected the call to fail');
};
/** Follows nextCursor from the first page to the last; every page holds at most `limit`. */
const allPages = async (caller: Caller, input: Input & { limit: number }) => {
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const reply = await list(caller, { ...input, ...(cursor ? { cursor } : {}) });
    expect(reply.data.length).toBeLessThanOrEqual(input.limit);
    seen.push(...reply.data.map((item) => item.id));
    if (reply.nextCursor === null) return seen;
    cursor = reply.nextCursor;
  }
  throw new Error('More than 50 pages');
};
/** An improvement inserted as the loop or a proposer leaves it, with created_at set to the microsecond. */
const add = async (path: string, status: Status, proposedBy: string, createdAt?: string) => {
  const nodeId = await fx.nodeId(path);
  const newId = randomUUID();
  await fx.admin.transaction(async (tx) => {
    const enc = (column: string, text: string) =>
      encryptField(tx, fx.ctx, fx.kenso, column, newId, text);
    await tx.insert(improvements).values({
      id: newId,
      workspaceId: fx.kenso,
      nodeId,
      baseVersion: 1,
      titleEnc: await enc('improvements.title_enc', `Change ${path}`),
      whyEnc: await enc('improvements.why_enc', 'A test proposal'),
      newBodyEnc: await enc('improvements.new_body_enc', 'A new body'),
      status,
      proposedBy,
    });
  });
  if (createdAt) {
    await fx.admin.execute(
      sql`update improvements set created_at = ${createdAt}::timestamptz where id = ${newId}`,
    );
  }
  return newId;
};

beforeAll(async () => {
  fx = await setup();
  const person = async (email: string, role: string) => {
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      with p as (insert into principals (kind, display_name, email) values ('user', ${email}, ${email}) returning id)
      insert into workspace_members (workspace_id, principal_id, role)
      select ${fx.kenso}, p.id, ${role} from p returning principal_id as id`);
    return row?.id as string;
  };
  const base = { workspaceId: fx.kenso, workspaceSlug: 'kenso' };
  boss = testCaller({ ...base, principalId: await person('boss@test', 'admin'), role: 'admin' });
  b = testCaller({ ...base, principalId: await person('b@test', 'editor'), role: 'editor' });
  // The workspace's one-brain agent, as ensure_loop_agent() leaves it.
  const [loop] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', 'one-brain', ${fx.kenso}, 'workspace') returning id`);
  loopId = loop?.id as string;
  await fx.admin.execute(sql`
    insert into loop_settings (workspace_id, agent_id) values (${fx.kenso}, ${loopId})
    on conflict (workspace_id) do update set agent_id = excluded.agent_id`);

  for (const path of ['docs/one.md', 'docs/two.md', 'notes/three.md', 'bulk/f.md']) {
    await putFile(fx.ctx, fx.asA, { path, body: `# ${path}`, baseVersion: 0 });
  }
  await createFolder(fx.ctx, boss, { path: 'vault', access: 'restricted' });
  await putFile(fx.ctx, boss, { path: 'vault/secret.md', body: 'secret', baseVersion: 0 });

  // p1 to p4 within one millisecond; p2 and p3 tie to the microsecond.
  id.p1 = await add('docs/one.md', 'pending', fx.agentId, '2026-01-01 00:00:00.000003+00');
  id.p2 = await add('docs/one.md', 'accepted', fx.a, '2026-01-01 00:00:00.000002+00');
  id.p3 = await add('docs/two.md', 'dismissed', fx.agentId, '2026-01-01 00:00:00.000002+00');
  id.p4 = await add('notes/three.md', 'pending', loopId, '2026-01-01 00:00:00.000001+00');
  id.p5 = await add('notes/three.md', 'superseded', fx.a, '2025-12-31 00:00:00+00');
  id.p6 = await add('vault/secret.md', 'pending', boss.principalId, '2026-01-02 00:00:00+00');
});
afterAll(() => fx?.close());

// p2 and p3 have the same created_at: newest first, then by id.
const tie = () => [id.p2, id.p3].sort() as string[];

describe('status', () => {
  it('lists pending, newest first, when no status is given', async () => {
    const reply = await list(fx.asA, {});
    expect(reply.data.map((item) => item.id)).toEqual([id.p1, id.p4]);
    expect(reply.nextCursor).toBeNull();
  });

  it('takes a comma list and all', async () => {
    expect(await ids(fx.asA, { status: 'pending,dismissed' })).toEqual([id.p1, id.p3, id.p4]);
    expect(await ids(fx.asA, { status: ' accepted , ' })).toEqual([id.p2]);
    expect(await ids(fx.asA, { status: 'all' })).toEqual([id.p1, ...tie(), id.p4, id.p5]);
    expect(await ids(fx.asA, { status: 'pending,all' })).toEqual(
      await ids(fx.asA, { status: 'all' }),
    );
    expect(await ids(fx.asA, { status: ' , ' })).toEqual([id.p1, id.p4]);
  });

  it('refuses a status it does not know', async () => {
    expect(await failure(list(fx.asA, { status: 'pending,open' }))).toMatchObject({
      code: 'invalid_request',
      message:
        'status is pending, accepted, dismissed, superseded, deferred, dropped, a comma list of them, or all',
    });
  });
});

describe('path and folder', () => {
  it('keeps one file, or the files under a folder', async () => {
    expect(await ids(fx.asA, { status: 'all', path: 'docs/one.md' })).toEqual([id.p1, id.p2]);
    expect(await ids(fx.asA, { status: 'all', folder: 'notes' })).toEqual([id.p4, id.p5]);
    expect(await ids(fx.asA, { status: 'all', folder: 'doc' })).toEqual([]);
    expect(await ids(fx.asA, { status: 'all', folder: 'docs', path: 'docs/two.md' })).toEqual([
      id.p3,
    ]);
  });

  it('counts an empty path, folder or cursor as left out', async () => {
    expect(await ids(fx.asA, { status: 'all', path: '', folder: '', cursor: '' })).toEqual(
      await ids(fx.asA, { status: 'all' }),
    );
  });

  it('lists a path the caller cannot read as a missing one: nothing', async () => {
    const hidden = await list(b, { status: 'all', path: 'vault/secret.md' });
    const missing = await list(b, { status: 'all', path: 'vault/nothing.md' });
    expect(hidden).toEqual({ data: [], nextCursor: null });
    expect(missing).toEqual(hidden);
    expect(await list(b, { status: 'all', folder: 'vault' })).toEqual(hidden);
    expect(await ids(boss, { status: 'all', path: 'vault/secret.md' })).toEqual([id.p6]);
  });
});

describe('proposedByKind', () => {
  it('names a person, an agent or the loop', async () => {
    const kinds = Object.fromEntries(
      (await list(fx.asA, { status: 'all' })).data.map((item) => [item.id, item.proposedByKind]),
    );
    expect(kinds).toMatchObject({
      [id.p1 as string]: 'agent',
      [id.p2 as string]: 'user',
      [id.p4 as string]: 'loop',
    });
  });
});

describe('paging', () => {
  it('pages to the microsecond without skipping or repeating', async () => {
    const whole = await ids(fx.asA, { status: 'all' });
    expect(await allPages(fx.asA, { status: 'all', limit: 1 })).toEqual(whole);
    expect(await allPages(fx.asA, { status: 'all', limit: 2 })).toEqual(whole);
  });

  it('refuses a cursor that does not decode', async () => {
    const badId = Buffer.from(JSON.stringify({ us: '1', id: 'nope' })).toString('base64url');
    for (const cursor of ['x', badId]) {
      expect(await failure(list(fx.asA, { status: 'all', cursor }))).toMatchObject({
        code: 'invalid_request',
        message: 'cursor is not valid',
      });
    }
  });

  it('records the statuses asked for, never a path', async () => {
    await list(fx.asA, { status: 'pending,dismissed', path: 'docs/one.md' });
    const [event] = await fx.admin.execute<{ detail: Record<string, unknown> }>(sql`
      select detail from audit_events where action = 'improvement.list' order by seq desc limit 1`);
    expect(event?.detail).toEqual({ count: 1, status: 'pending,dismissed' });
  });

  it('pages past 200, ties of one transaction included', async () => {
    // One transaction: now() is the same for all 201, so only the id orders them.
    const bulkNode = await fx.nodeId('bulk/f.md');
    await fx.admin.transaction(async (tx) => {
      for (let n = 0; n < 201; n += 1) {
        const rowId = randomUUID();
        const enc = (column: string, text: string) =>
          encryptField(tx, fx.ctx, fx.kenso, column, rowId, text);
        await tx.insert(improvements).values({
          id: rowId,
          workspaceId: fx.kenso,
          nodeId: bulkNode,
          baseVersion: 1,
          titleEnc: await enc('improvements.title_enc', `Bulk ${n}`),
          whyEnc: await enc('improvements.why_enc', 'Bulk'),
          newBodyEnc: await enc('improvements.new_body_enc', 'Bulk'),
          status: 'pending',
          proposedBy: fx.agentId,
        });
      }
    });
    const first = await list(fx.asA, { folder: 'bulk' });
    expect(first.data).toHaveLength(200);
    expect(first.nextCursor).not.toBeNull();
    const second = await list(fx.asA, { folder: 'bulk', cursor: first.nextCursor ?? '' });
    expect(second.data).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    const seen = new Set([...first.data, ...second.data].map((item) => item.id));
    expect(seen.size).toBe(201);
  });
});
