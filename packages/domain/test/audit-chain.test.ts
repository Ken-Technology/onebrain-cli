import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditEvents, type Db, organizations, principals, workspaces } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ANCHORS_COMPARED, AnchorFileError } from '../src/audit/anchors.ts';
import { anchorAuditHeads, verifyAudit } from '../src/audit/verify.ts';
import { ERROR_STATUS } from '../src/errors.ts';
import type { Ctx } from '../src/types.ts';
import { testCaller } from './helpers.ts';

let database: TestDatabase;
let admin: Db;
let worker: Db;
let app: Db;

beforeAll(async () => {
  database = await createTestDatabase();
  // Small pools (at most 3 connections each); database.drop() closes them.
  admin = database.connect('admin');
  worker = database.connect('worker');
  app = database.connect('app');
});

afterAll(() => database?.drop());

// Seeds as the admin connection. The trigger sets seq, prev_hash and hash.
async function seedWorkspace(events: number): Promise<string> {
  const [org] = await admin.insert(organizations).values({ name: 'Org', region: 'eu' }).returning();
  const [workspace] = await admin
    .insert(workspaces)
    .values({ organizationId: org?.id as string, name: 'W', slug: `w-${randomUUID().slice(0, 8)}` })
    .returning();
  const [person] = await admin
    .insert(principals)
    .values({ kind: 'user', displayName: 'Person', email: `${randomUUID()}@test` })
    .returning();
  for (let i = 0; i < events; i++) {
    await admin.insert(auditEvents).values({
      workspaceId: workspace?.id as string,
      actorPrincipalId: person?.id as string,
      action: 'file.read',
      resourceKind: 'file',
      requestId: randomUUID(),
      outcome: 'ok',
      detail: { count: i },
    });
  }
  return workspace?.id as string;
}

const seqs = async (workspaceId: string) =>
  (
    await admin.execute<{ seq: string }>(
      sql`select seq from audit_events where workspace_id = ${workspaceId} order by seq`,
    )
  ).map((row) => Number(row.seq));

async function verify(workspaceId: string): Promise<number | null> {
  const [row] = await admin.execute<{ seq: string | null }>(
    sql`select audit_verify(${workspaceId}::uuid) as seq`,
  );
  const value = row?.seq ?? null;
  return value === null ? null : Number(value);
}

describe('audit_verify', () => {
  it('returns null for an untouched chain', async () => {
    expect(await verify(await seedWorkspace(3))).toBeNull();
  });

  it('returns the seq of a row whose detail was changed', async () => {
    const id = await seedWorkspace(4);
    const [, , third] = await seqs(id);
    await admin.execute(
      sql`update audit_events set detail = '{"count":99}'::jsonb where workspace_id = ${id} and seq = ${third}`,
    );
    expect(await verify(id)).toBe(third);
  });

  it('returns the first seq after a deleted row', async () => {
    const id = await seedWorkspace(4);
    const [, second, third] = await seqs(id);
    await admin.execute(
      sql`delete from audit_events where workspace_id = ${id} and seq = ${second}`,
    );
    expect(await verify(id)).toBe(third);
  });

  it('checks only the workspace it is given', async () => {
    const broken = await seedWorkspace(2);
    const intact = await seedWorkspace(2);
    const [first] = await seqs(broken);
    await admin.execute(
      sql`update audit_events set action = 'file.write' where workspace_id = ${broken} and seq = ${first}`,
    );
    expect(await verify(intact)).toBeNull();
    expect(await verify(broken)).toBe(first);
  });
});

describe('audit anchor', () => {
  it('lets onebrain_worker read the heads, and not onebrain_app', async () => {
    await seedWorkspace(1);
    const heads = await worker.execute(sql`select * from audit_heads()`);
    expect(heads.length).toBeGreaterThan(0);
    await expect(app.execute(sql`select * from audit_heads()`)).rejects.toThrow();
  });

  it('appends one line per workspace with its head seq and hash', async () => {
    const id = await seedWorkspace(2);
    const file = join(
      await mkdtemp(join(tmpdir(), 'onebrain-anchor-')),
      'anchors',
      'audit-heads.jsonl',
    );
    const first = await anchorAuditHeads(worker, file, new Date('2026-11-13T03:00:00Z'));
    const [head] = await admin.execute<{ seq: string; hash: string }>(
      sql`select seq, hash from audit_events where workspace_id = ${id} order by seq desc limit 1`,
    );
    const lines = (await readFile(file, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(lines).toHaveLength(first);
    expect(lines).toContainEqual({
      at: '2026-11-13T03:00:00.000Z',
      workspaceId: id,
      seq: Number(head?.seq),
      hash: head?.hash,
    });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const second = await anchorAuditHeads(worker, file, new Date('2026-11-14T03:00:00Z'));
    expect((await readFile(file, 'utf8')).trim().split('\n')).toHaveLength(first + second);
  });
});

// GET audit/verify with the daily anchors (hardening 22). Each test seeds its own workspace and
// writes its own anchor file; lines of other workspaces in it are skipped.
describe('verifyAudit with the anchor file', () => {
  const tempFile = async () =>
    join(await mkdtemp(join(tmpdir(), 'onebrain-anchors-')), 'audit-anchors.log');

  /** A seeded workspace, its person as an admin caller, and verify with `file` as AUDIT_ANCHOR_FILE. */
  async function workspace(events: number) {
    const id = await seedWorkspace(events);
    const [first] = await admin.execute<{ actor: string }>(
      sql`select actor_principal_id as actor from audit_events where workspace_id = ${id} limit 1`,
    );
    const actor = first?.actor as string;
    const caller = testCaller({ workspaceId: id, principalId: actor });
    const check = (file: string | undefined) =>
      verifyAudit({ db: app, env: { AUDIT_ANCHOR_FILE: file } } as unknown as Ctx, caller);
    return { id, actor, check };
  }

  async function addEvents(workspaceId: string, actor: string, count: number) {
    for (let i = 0; i < count; i++) {
      await admin.insert(auditEvents).values({
        workspaceId,
        actorPrincipalId: actor,
        action: 'file.write',
        resourceKind: 'file',
        requestId: randomUUID(),
        detail: { count: i },
      });
    }
  }

  /** As 62-hostile-db.test.ts does: change one row as the owner role, then chain again from it. */
  async function forge(workspaceId: string, seq: number) {
    await admin.transaction(async (tx) => {
      await tx.execute(sql`set local role onebrain_owner`);
      await tx.execute(sql`update audit_events set detail = '{"forged":true}'::jsonb
        where workspace_id = ${workspaceId} and seq = ${seq}`);
      const rows = await tx.execute<{ seq: string }>(sql`select seq from audit_events
        where workspace_id = ${workspaceId} and seq >= ${seq} order by seq`);
      for (const row of rows) {
        const before = Number(row.seq) - 1;
        await tx.execute(sql`
          with prev as (
            select coalesce((select hash from audit_events
                              where workspace_id = ${workspaceId} and seq = ${before}), '') as hash)
          update audit_events e
             set prev_hash = prev.hash,
                 hash = encode(sha256(convert_to(prev.hash || audit_canonical(e), 'UTF8')), 'hex')
            from prev
           where e.workspace_id = ${workspaceId} and e.seq = ${row.seq}`);
      }
    });
  }

  /** The detail of the workspace's newest audit.read: the event verify records. */
  const lastRead = async (workspaceId: string) =>
    (
      await admin.execute<{ detail: Record<string, unknown> }>(sql`select detail from audit_events
        where workspace_id = ${workspaceId} and action = 'audit.read' order by seq desc limit 1`)
    )[0]?.detail;

  /** One anchor line, as anchorAuditHeads writes it. */
  const line = (workspaceId: string, seq: number, hash: string, at = '2026-11-13T02:00:00.000Z') =>
    `${JSON.stringify({ at, workspaceId, seq, hash })}\n`;

  const headOf = async (workspaceId: string) => {
    const [head] = await admin.execute<{ seq: string; hash: string }>(
      sql`select seq, hash from audit_events where workspace_id = ${workspaceId} order by seq desc limit 1`,
    );
    return { seq: Number(head?.seq), hash: head?.hash as string };
  };

  it('answers ok with the count, the last seq and its time when every anchor matches', async () => {
    const { id, actor, check } = await workspace(2);
    const file = await tempFile();
    await anchorAuditHeads(worker, file, new Date('2026-11-13T02:00:00Z')); // seq 2
    await addEvents(id, actor, 2);
    await anchorAuditHeads(worker, file, new Date('2026-11-14T02:00:00Z')); // seq 4
    expect(await check(file)).toEqual({
      status: 'ok',
      anchors: { checked: 2, lastSeq: 4, lastAt: '2026-11-14T02:00:00.000Z' },
    });
    expect(await lastRead(id)).toEqual({ verify: 'ok', anchors: 2 });
  });

  it('answers ok with anchors null when the server has no anchor file', async () => {
    const { id, check } = await workspace(2);
    // The file is not written yet.
    expect(await check(await tempFile())).toEqual({ status: 'ok', anchors: null });
    expect(await lastRead(id)).toEqual({ verify: 'ok', anchors: null });
    // AUDIT_ANCHOR_FILE is unset.
    expect(await check(undefined)).toEqual({ status: 'ok', anchors: null });
  });

  it('catches a rewrite at or before an anchored seq that computes the chain again: broken at the first anchor from it on, reason anchor', async () => {
    const { id, actor, check } = await workspace(3);
    const file = await tempFile();
    await anchorAuditHeads(worker, file, new Date('2026-11-13T02:00:00Z')); // seq 3
    await addEvents(id, actor, 3);
    await anchorAuditHeads(worker, file, new Date('2026-11-14T02:00:00Z')); // seq 6
    const cover = { checked: 2, lastSeq: 6, lastAt: '2026-11-14T02:00:00.000Z' };
    await forge(id, 2);
    expect(await verify(id)).toBeNull(); // the chain alone holds
    expect(await check(file)).toEqual({
      status: 'broken',
      seq: 3,
      reason: 'anchor',
      anchors: cover,
    });
    expect(await lastRead(id)).toEqual({ verify: 'broken', anchors: 2, reason: 'anchor', seq: 3 });

    // A row between the two anchors: the later one shows it.
    const second = await workspace(3);
    const other = await tempFile();
    await anchorAuditHeads(worker, other, new Date('2026-11-13T02:00:00Z')); // seq 3
    await addEvents(second.id, second.actor, 3);
    await anchorAuditHeads(worker, other, new Date('2026-11-14T02:00:00Z')); // seq 6
    await forge(second.id, 5);
    expect(await verify(second.id)).toBeNull();
    expect(await second.check(other)).toEqual({
      status: 'broken',
      seq: 6,
      reason: 'anchor',
      anchors: cover,
    });
  });

  it('names a break of the chain itself first, reason chain', async () => {
    const { id, check } = await workspace(3);
    const file = await tempFile();
    await anchorAuditHeads(worker, file); // seq 3
    await admin.execute(
      sql`update audit_events set detail = '{"count":99}'::jsonb where workspace_id = ${id} and seq = 2`,
    );
    expect(await check(file)).toEqual({
      status: 'broken',
      seq: 2,
      reason: 'chain',
      anchors: { checked: 1, lastSeq: 3, lastAt: expect.any(String) },
    });
    expect(await lastRead(id)).toEqual({ verify: 'broken', anchors: 1, reason: 'chain', seq: 2 });
  });

  it('names the break of the chain, in the answer and in the event, when an earlier anchor does not match either', async () => {
    const { id, actor, check } = await workspace(2);
    const file = await tempFile();
    await anchorAuditHeads(worker, file, new Date('2026-11-13T02:00:00Z')); // seq 2
    await addEvents(id, actor, 3);
    const cover = { checked: 1, lastSeq: 2, lastAt: '2026-11-13T02:00:00.000Z' };
    // The first fault alone: the chain holds, and the anchor at seq 2 does not match.
    await forge(id, 1);
    expect(await verify(id)).toBeNull();
    expect(await check(file)).toEqual({
      status: 'broken',
      seq: 2,
      reason: 'anchor',
      anchors: cover,
    });
    // The second one, behind it: the chain breaks at seq 4.
    await admin.execute(
      sql`update audit_events set detail = '{"count":99}'::jsonb where workspace_id = ${id} and seq = 4`,
    );
    expect(await check(file)).toEqual({
      status: 'broken',
      seq: 4,
      reason: 'chain',
      anchors: cover,
    });
    expect(await lastRead(id)).toEqual({ verify: 'broken', anchors: 1, reason: 'chain', seq: 4 });
  });

  it('KNOWN LIMIT: does not catch a rewrite after the last anchor, which the chain alone covers', async () => {
    // The remaining limit, pinned here: events since the last daily anchor (up to a day of them)
    // are covered by the hash chain only, which a database writer computes again. The next
    // anchor takes the rewritten head, so only a copy of the log from before shows it.
    const { id, actor, check } = await workspace(2);
    const file = await tempFile();
    await anchorAuditHeads(worker, file, new Date('2026-11-13T02:00:00Z')); // seq 2
    await addEvents(id, actor, 2);
    await forge(id, 3);
    expect(await check(file)).toEqual({
      status: 'ok',
      anchors: { checked: 1, lastSeq: 2, lastAt: '2026-11-13T02:00:00.000Z' },
    });
  });

  it('answers broken for an anchor whose seq no longer exists', async () => {
    const { id, check } = await workspace(4);
    const file = await tempFile();
    await anchorAuditHeads(worker, file); // seq 4
    // The last two rows deleted: what is left still chains.
    await admin.transaction(async (tx) => {
      await tx.execute(sql`set local role onebrain_owner`);
      await tx.execute(sql`delete from audit_events where workspace_id = ${id} and seq >= 3`);
    });
    expect(await verify(id)).toBeNull();
    expect(await check(file)).toMatchObject({ status: 'broken', seq: 4, reason: 'anchor' });
  });

  it('skips a partial last line, and refuses a whole line that is not an anchor', async () => {
    const { id, check } = await workspace(2);
    const head = await headOf(id);
    const whole = line(id, head.seq, head.hash);
    const file = await tempFile();
    // The worker is still appending the last line.
    await writeFile(file, `${whole}${whole.slice(0, 40)}`);
    expect(await check(file)).toMatchObject({ status: 'ok', anchors: { checked: 1 } });

    const broken = await tempFile();
    await writeFile(broken, `${whole}not json\n${whole}`);
    const refused = check(broken);
    await expect(refused).rejects.toBeInstanceOf(AnchorFileError);
    await expect(refused).rejects.toThrow(
      /^The audit anchor file has a line that is not an anchor \(line 2\)$/,
    );
    // A line that lacks a field is not an anchor either, whichever workspace it names.
    const { hash: _hash, ...noHash } = JSON.parse(whole) as Record<string, unknown>;
    await writeFile(
      broken,
      `${JSON.stringify({ ...noHash, workspaceId: randomUUID() })}\n${whole}`,
    );
    await expect(check(broken)).rejects.toThrow('not an anchor (line 1)');
    // A path that exists and cannot be read as a file. The message names no path.
    const folder = await tempFile();
    await mkdir(folder);
    const unreadable = check(folder);
    await expect(unreadable).rejects.toBeInstanceOf(AnchorFileError);
    await expect(unreadable).rejects.toThrow(/^The audit anchor file could not be read$/);
  });

  it(`compares only the newest ${ANCHORS_COMPARED} anchors of the workspace`, async () => {
    const { id, check } = await workspace(2);
    const head = await headOf(id);
    const file = await tempFile();
    // The oldest line names seq 1 with a hash it never had; every later line matches.
    await writeFile(file, line(id, 1, 'f'.repeat(64)));
    await appendFile(file, line(id, head.seq, head.hash).repeat(ANCHORS_COMPARED - 1));
    expect(await check(file)).toMatchObject({ status: 'broken', seq: 1, reason: 'anchor' });
    await appendFile(file, line(id, head.seq, head.hash, '2026-11-14T02:00:00.000Z'));
    expect(await check(file)).toEqual({
      status: 'ok',
      anchors: { checked: ANCHORS_COMPARED, lastSeq: head.seq, lastAt: '2026-11-14T02:00:00.000Z' },
    });
  });
});

// DEV-17154: verify walks the whole log of a workspace, so only one runs per workspace at a time,
// in any API process: a second answers 409 conflict at once instead of walking it again.
describe('verifyAudit, one at a time per workspace', () => {
  /**
   * The app role's pool, with each statement that `match` picks held back until `letGo()`: a
   * verify that reaches it stays in its transaction, as a long one does. Drizzle sends each
   * statement through the client's unsafe(), and a transaction's through the client begin() hands
   * it, so both are wrapped.
   */
  function holding(match: RegExp) {
    let letGo = () => {};
    const gate = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    let held = 0;
    type Fn = (...args: unknown[]) => unknown;
    const wrap = <T extends object>(target: T): T =>
      new Proxy(target, {
        get(object, prop) {
          const value: unknown = Reflect.get(object, prop);
          if (typeof value !== 'function') return value;
          const call = (...args: unknown[]) => (value as Fn).apply(object, args);
          if (prop === 'begin') {
            return (...args: unknown[]) => {
              const inside = args.pop() as (tx: object) => unknown;
              return call(...args, (tx: object) => inside(wrap(tx)));
            };
          }
          if (prop !== 'unsafe') return call;
          return (query: string, ...rest: unknown[]) => {
            if (!match.test(query)) return call(query, ...rest);
            held += 1;
            const later = (values: boolean) =>
              gate.then(() => {
                const pending = call(query, ...rest) as { values: () => unknown };
                return values ? pending.values() : pending;
              });
            return {
              // biome-ignore lint/suspicious/noThenProperty: stands in for postgres.js's query, which is awaited
              then: (ok: Fn, fail: Fn) => later(false).then(ok, fail),
              values: () => later(true),
            };
          };
        },
      });
    const db = drizzle(wrap(database.connect('app').$client), {
      casing: 'snake_case',
    }) as unknown as Db;
    return { db, letGo, held: () => held };
  }

  const callerOf = async (workspaceId: string) => {
    const [first] = await admin.execute<{ actor: string }>(
      sql`select actor_principal_id as actor from audit_events where workspace_id = ${workspaceId} limit 1`,
    );
    return testCaller({ workspaceId, principalId: first?.actor as string });
  };
  const ctxOf = (db: Db) => ({ db, env: {} }) as unknown as Ctx;

  it('answers a second verify of the workspace 409 conflict while the first runs, and verifies another workspace meanwhile', async () => {
    const one = await callerOf(await seedWorkspace(3));
    const other = await callerOf(await seedWorkspace(2));
    const slow = holding(/audit_verify\(/);
    const first = verifyAudit(ctxOf(slow.db), one);
    try {
      await vi.waitFor(() => expect(slow.held()).toBe(1), 10_000);
      const second = verifyAudit(ctxOf(app), one);
      await expect(second).rejects.toMatchObject({
        code: 'conflict',
        extra: { reason: 'already_running' },
      });
      await expect(second).rejects.toThrow('already running');
      expect(ERROR_STATUS.conflict).toBe(409);
      // The lock is per workspace: another one is checked at once.
      expect(await verifyAudit(ctxOf(app), other)).toEqual({ status: 'ok', anchors: null });
    } finally {
      slow.letGo();
    }
    expect(await first).toEqual({ status: 'ok', anchors: null });
    // The lock ended with the first one's transaction: the next verify runs.
    expect(await verifyAudit(ctxOf(app), one)).toEqual({ status: 'ok', anchors: null });
  });
});
