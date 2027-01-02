// Task 10 (cloud, DEV-20381): audit anchors as objects of a store (spec 6.4). The file's own cases
// stay in audit-chain.test.ts; these mirror them for objects, on the memory client.
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryObjectClient, log, type ObjectClient } from '@onebrain/core';
import { auditEvents, type Db, organizations, principals, workspaces } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ANCHOR_DAYS_COMPARED,
  AnchorFileError,
  anchorObjectName,
  MAX_ANCHOR_OBJECT_BYTES,
  MAX_ANCHOR_OBJECTS,
  MAX_LISTED_OBJECTS,
  readAnchorObjects,
} from '../src/audit/anchors.ts';
import { anchorAudit, anchorAuditObject, verifyAudit } from '../src/audit/verify.ts';
import { DomainError } from '../src/errors.ts';
import { MAX_LONG_JOBS, startLongJob } from '../src/long-jobs.ts';
import type { Ctx } from '../src/types.ts';
import { testCaller } from './helpers.ts';

let database: TestDatabase;
let admin: Db;
let worker: Db;
let app: Db;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  worker = database.connect('worker');
  app = database.connect('app');
});
afterAll(() => database?.drop());

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array | null) => new TextDecoder().decode(bytes ?? new Uint8Array());
const namesOf = async (client: ObjectClient) => {
  const names: string[] = [];
  for await (const object of client.list('')) names.push(object.name);
  return names.sort();
};
const tempFile = async () =>
  join(await mkdtemp(join(tmpdir(), 'onebrain-anchors-')), 'audit-anchors.log');

/** As audit-chain.test.ts: a workspace with `events` audit events, seeded as the admin connection. */
async function seedWorkspace(events: number): Promise<{ id: string; actor: string }> {
  const [org] = await admin.insert(organizations).values({ name: 'Org', region: 'eu' }).returning();
  const [workspace] = await admin
    .insert(workspaces)
    .values({ organizationId: org?.id as string, name: 'W', slug: `w-${randomUUID().slice(0, 8)}` })
    .returning();
  const [person] = await admin
    .insert(principals)
    .values({ kind: 'user', displayName: 'Person', email: `${randomUUID()}@test` })
    .returning();
  const id = workspace?.id as string;
  const actor = person?.id as string;
  await addEvents(id, actor, events);
  return { id, actor };
}

async function addEvents(workspaceId: string, actor: string, count: number) {
  for (let i = 0; i < count; i++) {
    await admin.insert(auditEvents).values({
      workspaceId,
      actorPrincipalId: actor,
      action: 'file.write',
      resourceKind: 'file',
      requestId: randomUUID(),
      outcome: 'ok',
      detail: { count: i },
    });
  }
}

/** A seeded workspace and verify as its admin, with `anchors` (and `file` as AUDIT_ANCHOR_FILE). */
async function workspace(events: number) {
  const { id, actor } = await seedWorkspace(events);
  const caller = testCaller({ workspaceId: id, principalId: actor });
  const check = (anchors: ObjectClient | undefined, file?: string) =>
    verifyAudit({ db: app, env: { AUDIT_ANCHOR_FILE: file }, anchors } as unknown as Ctx, caller);
  return { id, actor, check };
}

/** As audit-chain.test.ts: change one row as the owner role, then chain again from it. */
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

const headOf = async (workspaceId: string) => {
  const [head] = await admin.execute<{ seq: string; hash: string }>(
    sql`select seq, hash from audit_events where workspace_id = ${workspaceId} order by seq desc limit 1`,
  );
  return { seq: Number(head?.seq), hash: head?.hash as string };
};

/** The detail of the workspace's newest audit.read: the event verify records. */
const lastRead = async (workspaceId: string) =>
  (
    await admin.execute<{ detail: Record<string, unknown> }>(sql`select detail from audit_events
      where workspace_id = ${workspaceId} and action = 'audit.read' order by seq desc limit 1`)
  )[0]?.detail;

/** One anchor line, as the writers store it. */
const line = (workspaceId: string, seq: number, hash: string, at = '2026-12-08T02:00:00.000Z') =>
  `${JSON.stringify({ at, workspaceId, seq, hash })}\n`;

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
/** The time of the nth daily run, from 2025-01-01: every one of them before today. */
const day = (n: number) => new Date(Date.UTC(2025, 0, 1 + n, 2));
/** The object a run at `at` writes, with one line: `head` of `workspaceId`. */
const putAnchor = (
  anchors: ObjectClient,
  at: Date,
  workspaceId: string,
  head: { seq: number; hash: string },
) =>
  anchors.put(
    anchorObjectName(at),
    encode(line(workspaceId, head.seq, head.hash, at.toISOString())),
  );
/** `client`, with the names it was asked to read in `gets`. */
const counting = (client: ObjectClient) => {
  const gets: string[] = [];
  const counted: ObjectClient = {
    put: (name, bytes, options) => client.put(name, bytes, options),
    get: (name) => {
      gets.push(name);
      return client.get(name);
    },
    delete: (name) => client.delete(name),
    list: (prefix) => client.list(prefix),
  };
  return { counted, gets };
};

describe('anchorAuditObject', () => {
  it('writes one object per run, named by its time, with one line per workspace head', async () => {
    const { id, actor } = await seedWorkspace(2);
    const anchors = createMemoryObjectClient();
    const at = new Date('2026-12-08T02:00:00Z');
    expect(anchorObjectName(at)).toBe('2026-12-08T02-00-00.000Z.jsonl');
    const count = await anchorAuditObject(worker, anchors, at);
    expect(await namesOf(anchors)).toEqual(['2026-12-08T02-00-00.000Z.jsonl']);
    const body = decode(await anchors.get('2026-12-08T02-00-00.000Z.jsonl'));
    expect(body.endsWith('\n')).toBe(true);
    const lines = body
      .trim()
      .split('\n')
      .map((text) => JSON.parse(text));
    expect(lines).toHaveLength(count);
    expect(lines).toContainEqual({
      at: '2026-12-08T02:00:00.000Z',
      workspaceId: id,
      ...(await headOf(id)),
    });

    // The same name again: refused, and the object is as it was.
    await addEvents(id, actor, 1);
    await expect(anchorAuditObject(worker, anchors, at)).rejects.toThrow(
      'The audit anchor 2026-12-08T02-00-00.000Z.jsonl exists already; nothing was written',
    );
    expect(decode(await anchors.get('2026-12-08T02-00-00.000Z.jsonl'))).toBe(body);

    // The next run: a second object.
    await anchorAuditObject(worker, anchors, new Date('2026-12-09T02:00:00Z'));
    expect(await namesOf(anchors)).toEqual([
      '2026-12-08T02-00-00.000Z.jsonl',
      '2026-12-09T02-00-00.000Z.jsonl',
    ]);
  });
});

describe('anchorAudit', () => {
  it('writes the file when AUDIT_ANCHOR_FILE is set, else an object, else nowhere', async () => {
    await seedWorkspace(1);
    const anchors = createMemoryObjectClient();
    const file = await tempFile();
    const at = new Date('2026-12-10T02:00:00Z');
    const toFile = await anchorAudit({ db: worker, env: { AUDIT_ANCHOR_FILE: file }, anchors }, at);
    expect(toFile.where).toBe('file');
    expect(toFile.workspaces).toBeGreaterThan(0);
    expect((await readFile(file, 'utf8')).trim().split('\n')).toHaveLength(toFile.workspaces);
    expect(await namesOf(anchors)).toEqual([]);

    expect(await anchorAudit({ db: worker, env: {}, anchors }, at)).toEqual({
      where: 'objects',
      workspaces: toFile.workspaces,
    });
    expect(await namesOf(anchors)).toEqual([anchorObjectName(at)]);

    expect(await anchorAudit({ db: worker, env: {} }, at)).toEqual({
      where: 'none',
      workspaces: 0,
    });
  });
});

describe('verifyAudit with anchor objects', () => {
  it('answers ok with the cover of the objects, and catches a rewrite up to an anchor', async () => {
    const { id, actor, check } = await workspace(3);
    const anchors = createMemoryObjectClient();
    await anchorAuditObject(worker, anchors, new Date('2026-12-08T02:00:00Z')); // seq 3
    await addEvents(id, actor, 3);
    await anchorAuditObject(worker, anchors, new Date('2026-12-09T02:00:00Z')); // seq 6
    const cover = { checked: 2, lastSeq: 6, lastAt: '2026-12-09T02:00:00.000Z' };
    expect(await check(anchors)).toEqual({ status: 'ok', anchors: cover });
    expect(await lastRead(id)).toEqual({ verify: 'ok', anchors: 2 });

    await forge(id, 2);
    expect(await check(anchors)).toEqual({
      status: 'broken',
      seq: 3,
      reason: 'anchor',
      anchors: cover,
    });
    expect(await lastRead(id)).toEqual({ verify: 'broken', anchors: 2, reason: 'anchor', seq: 3 });
  });

  it('answers anchors null with no object yet, and reads the file, not the objects, when AUDIT_ANCHOR_FILE is set', async () => {
    const { check } = await workspace(2);
    expect(await check(createMemoryObjectClient())).toEqual({ status: 'ok', anchors: null });
    expect(await check(undefined)).toEqual({ status: 'ok', anchors: null });
    const anchors = createMemoryObjectClient();
    await anchorAuditObject(worker, anchors, new Date('2026-12-08T02:00:00Z'));
    // The file is not written yet: nothing is compared, whatever the objects hold.
    expect(await check(anchors, await tempFile())).toEqual({ status: 'ok', anchors: null });
  });

  // Task 32: the objects of the newest ANCHOR_DAYS_COMPARED days, by the times in their names.
  it(`compares every object of the newest ${ANCHOR_DAYS_COMPARED} days, and none older`, async () => {
    const { id, check } = await workspace(2);
    const head = await headOf(id);
    const anchors = createMemoryObjectClient();
    // 450 daily objects. The oldest 50 name seq 1 with a hash it never had; the newest 400 match.
    const older = 50;
    const total = ANCHOR_DAYS_COMPARED + older;
    for (let n = 0; n < total; n++) {
      await putAnchor(anchors, day(n), id, n < older ? { seq: 1, hash: 'f'.repeat(64) } : head);
    }
    expect(await check(anchors)).toEqual({
      status: 'ok',
      anchors: {
        checked: ANCHOR_DAYS_COMPARED,
        lastSeq: head.seq,
        lastAt: day(total - 1).toISOString(),
      },
    });
    // The oldest compared is the first less than 400 days before the newest: day(older - 1) is
    // exactly 400 days before it, and left out.
    const read = await readAnchorObjects(anchors, id);
    expect(read).toHaveLength(ANCHOR_DAYS_COMPARED);
    expect(read?.[0]?.at).toBe(day(older).toISOString());
    // A wrong anchor an hour after the oldest compared one is in the window: caught.
    await putAnchor(anchors, new Date(day(older).getTime() + 60 * MINUTE), id, {
      seq: 1,
      hash: 'f'.repeat(64),
    });
    expect(await check(anchors)).toMatchObject({
      status: 'broken',
      seq: 1,
      reason: 'anchor',
      anchors: { checked: ANCHOR_DAYS_COMPARED + 1 },
    });
  });

  it('still compares the real anchors when someone adds 500 newer objects with heads of a rewritten log', async () => {
    const { id, check } = await workspace(3);
    const real = await headOf(id);
    const anchors = createMemoryObjectClient();
    for (let n = 0; n < ANCHOR_DAYS_COMPARED; n++) await putAnchor(anchors, day(n), id, real);
    expect(await check(anchors)).toMatchObject({
      status: 'ok',
      anchors: { checked: ANCHOR_DAYS_COMPARED },
    });

    // Someone who holds the server's storage identity rewrites the log from seq 2, then adds 500
    // objects written later the day of the last real anchor, each with the rewritten head: the
    // newest 500 names. A reader that kept the newest 400 objects compared only theirs: ok.
    await forge(id, 2);
    const forged = await headOf(id);
    const added = (i: number) =>
      new Date(day(ANCHOR_DAYS_COMPARED - 1).getTime() + 6 * 60 * MINUTE + i * 1000);
    for (let i = 0; i < 500; i++) await putAnchor(anchors, added(i), id, forged);
    expect(await check(anchors)).toEqual({
      status: 'broken',
      seq: real.seq,
      reason: 'anchor',
      anchors: {
        checked: ANCHOR_DAYS_COMPARED + 500,
        lastSeq: forged.seq,
        lastAt: added(499).toISOString(),
      },
    });
  });

  it('refuses an empty anchor object in the window, and leaves one older than the window alone', async () => {
    const { id, check } = await workspace(2);
    const head = await headOf(id);
    const anchors = createMemoryObjectClient();
    // Exactly 400 days before the newest: out of the window, so not read.
    await anchors.put(anchorObjectName(day(0)), new Uint8Array());
    await putAnchor(anchors, day(ANCHOR_DAYS_COMPARED), id, head);
    expect(await check(anchors)).toMatchObject({ status: 'ok', anchors: { checked: 1 } });

    await anchors.put(anchorObjectName(day(1)), new Uint8Array());
    const refused = check(anchors);
    await expect(refused).rejects.toBeInstanceOf(AnchorFileError);
    await expect(refused).rejects.toThrow(
      /^The audit anchor 2025-01-02T02-00-00\.000Z\.jsonl is empty$/,
    );

    // A listed object that the read finds missing (get answers null): the same.
    const missing = createMemoryObjectClient();
    await putAnchor(missing, day(ANCHOR_DAYS_COMPARED), id, head);
    const gone = anchorObjectName(day(ANCHOR_DAYS_COMPARED - 1));
    await missing.put(gone, encode(line(id, head.seq, head.hash)));
    const vanished: ObjectClient = {
      ...missing,
      get: async (name) => (name === gone ? null : missing.get(name)),
    };
    await expect(check(vanished)).rejects.toThrow(
      /^The audit anchor 2026-02-04T02-00-00\.000Z\.jsonl is empty$/,
    );
  });

  it('refuses an anchor object dated tomorrow', async () => {
    const { id, check } = await workspace(2);
    const head = await headOf(id);
    const anchors = createMemoryObjectClient();
    await putAnchor(anchors, new Date(Date.now() - DAY), id, head);
    expect(await check(anchors)).toMatchObject({ status: 'ok', anchors: { checked: 1 } });
    await putAnchor(anchors, new Date(Date.now() + DAY), id, head);
    const refused = check(anchors);
    await expect(refused).rejects.toBeInstanceOf(AnchorFileError);
    await expect(refused).rejects.toThrow(/^The audit anchor \S+\.jsonl is dated in the future$/);
  });

  it('refuses an object with a line that is not an anchor, leaves other names alone, and says when the store cannot be read', async () => {
    const { id, check } = await workspace(2);
    const head = await headOf(id);
    const anchors = createMemoryObjectClient();
    await anchors.put('README.txt', encode('Anchors of the audit log. Do not delete.'));
    await anchors.put(
      anchorObjectName(new Date('2026-12-08T02:00:00Z')),
      encode(line(id, head.seq, head.hash)),
    );
    expect(await check(anchors)).toMatchObject({ status: 'ok', anchors: { checked: 1 } });

    await anchors.put(
      anchorObjectName(new Date('2026-12-09T02:00:00Z')),
      encode(`${line(id, head.seq, head.hash, '2026-12-09T02:00:00.000Z')}not json\n`),
    );
    const refused = check(anchors);
    await expect(refused).rejects.toBeInstanceOf(AnchorFileError);
    await expect(refused).rejects.toThrow(
      /^The audit anchor 2026-12-09T02-00-00\.000Z\.jsonl has a line that is not an anchor \(line 2\)$/,
    );

    // A store that does not answer, at the list or at a read. The message names nothing of it.
    const down = (): AsyncIterable<never> => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          throw new Error('getaddrinfo ENOTFOUND anchors.blob.core.windows.net');
        },
      }),
    });
    const unlisted: ObjectClient = {
      put: async () => true,
      get: async () => null,
      delete: async () => {},
      list: down,
    };
    const unread: ObjectClient = {
      put: (name, bytes, options) => anchors.put(name, bytes, options),
      get: async () => {
        throw new Error('503 Service Unavailable');
      },
      delete: (name) => anchors.delete(name),
      list: (prefix) => anchors.list(prefix),
    };
    // The warning names the error's kind only: never its message, which names the store's host.
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      for (const client of [unlisted, unread]) {
        const failed = check(client);
        await expect(failed).rejects.toBeInstanceOf(AnchorFileError);
        await expect(failed).rejects.toThrow(/^The audit anchors could not be read$/);
      }
      expect(warn.mock.calls).toEqual([
        ['The audit anchors could not be read', { error: 'Error' }],
        ['The audit anchors could not be read', { error: 'Error' }],
      ]);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/ENOTFOUND|503/);
    } finally {
      warn.mockRestore();
    }

    // Each failed read gave its long-job turn back.
    const turns = Array.from({ length: MAX_LONG_JOBS }, () => startLongJob());
    for (const end of turns) end();
  });

  it('answers busy before it reads an anchor when every long-job turn is taken', async () => {
    const { check } = await workspace(2);
    const anchors = createMemoryObjectClient();
    await anchorAuditObject(worker, anchors, new Date('2026-12-08T02:00:00Z'));
    let reads = 0;
    const counted: ObjectClient = {
      put: (name, bytes, options) => anchors.put(name, bytes, options),
      get: (name) => {
        reads += 1;
        return anchors.get(name);
      },
      delete: (name) => anchors.delete(name),
      list: (prefix) => {
        reads += 1;
        return anchors.list(prefix);
      },
    };
    const turns = Array.from({ length: MAX_LONG_JOBS }, () => startLongJob());
    try {
      const refused = check(counted);
      await expect(refused).rejects.toBeInstanceOf(DomainError);
      await expect(refused).rejects.toMatchObject({ code: 'busy' });
      expect(reads).toBe(0);
    } finally {
      for (const end of turns) end();
    }
    expect(await check(counted)).toMatchObject({ status: 'ok', anchors: { checked: 1 } });
    expect(reads).toBe(2);
  });
});

// Task 32: what the worker could not have written is an error; what is not an anchor is left alone.
describe('readAnchorObjects', () => {
  const head = { seq: 1, hash: 'a'.repeat(64) };

  it('refuses a name dated more than an hour after now, and takes one 30 minutes ahead', async () => {
    const workspaceId = randomUUID();
    const now = new Date('2026-12-09T12:00:00Z');
    const anchors = createMemoryObjectClient();
    await putAnchor(anchors, new Date('2026-12-09T02:00:00Z'), workspaceId, head);
    await putAnchor(anchors, new Date(now.getTime() + 30 * MINUTE), workspaceId, head);
    expect(await readAnchorObjects(anchors, workspaceId, now)).toEqual([
      { at: '2026-12-09T02:00:00.000Z', ...head },
      { at: '2026-12-09T12:30:00.000Z', ...head },
    ]);

    await putAnchor(anchors, new Date(now.getTime() + DAY), workspaceId, head);
    const refused = readAnchorObjects(anchors, workspaceId, now);
    await expect(refused).rejects.toBeInstanceOf(AnchorFileError);
    await expect(refused).rejects.toThrow(
      /^The audit anchor 2026-12-10T12-00-00\.000Z\.jsonl is dated in the future$/,
    );
  });

  it(`refuses more than ${MAX_ANCHOR_OBJECTS} objects in the window, before it reads one`, async () => {
    const workspaceId = randomUUID();
    const anchors = createMemoryObjectClient();
    const { counted, gets } = counting(anchors);
    const first = day(0).getTime();
    // Older than the window of the ones below, and empty: never read.
    await anchors.put(
      anchorObjectName(new Date(first - ANCHOR_DAYS_COMPARED * DAY)),
      new Uint8Array(),
    );
    for (let i = 0; i < MAX_ANCHOR_OBJECTS; i++) {
      await putAnchor(anchors, new Date(first + i * MINUTE), workspaceId, head);
    }
    expect(await readAnchorObjects(counted, workspaceId)).toHaveLength(MAX_ANCHOR_OBJECTS);
    expect(gets).toHaveLength(MAX_ANCHOR_OBJECTS);

    gets.length = 0;
    await putAnchor(anchors, new Date(first + MAX_ANCHOR_OBJECTS * MINUTE), workspaceId, head);
    const refused = readAnchorObjects(counted, workspaceId);
    await expect(refused).rejects.toBeInstanceOf(AnchorFileError);
    await expect(refused).rejects.toThrow(
      /^The audit check found more anchor objects than the daily job writes$/,
    );
    expect(gets).toEqual([]);
  });

  it('refuses an object with two lines of the workspace, and takes one line of each of two', async () => {
    const workspaceId = randomUUID();
    const other = randomUUID();
    const anchors = createMemoryObjectClient();
    const at = day(0).toISOString();
    await anchors.put(
      anchorObjectName(day(0)),
      encode(line(workspaceId, 1, head.hash, at) + line(other, 1, head.hash, at)),
    );
    expect(await readAnchorObjects(anchors, workspaceId)).toEqual([{ at, ...head }]);

    // As many lines as the object holds would each be compared, every seq a parameter of one query.
    const twice = day(1).toISOString();
    await anchors.put(
      anchorObjectName(day(1)),
      encode(line(workspaceId, 1, head.hash, twice) + line(workspaceId, 2, head.hash, twice)),
    );
    const refused = readAnchorObjects(anchors, workspaceId);
    await expect(refused).rejects.toBeInstanceOf(AnchorFileError);
    await expect(refused).rejects.toThrow(
      /^The audit anchor 2025-01-02T02-00-00\.000Z\.jsonl has two lines of the workspace$/,
    );
  });

  it(`refuses an object larger than ${MAX_ANCHOR_OBJECT_BYTES} bytes in the window, before it reads one`, async () => {
    const workspaceId = randomUUID();
    const anchors = createMemoryObjectClient();
    const { counted, gets } = counting(anchors);
    await putAnchor(anchors, day(0), workspaceId, head);
    await anchors.put(anchorObjectName(day(1)), new Uint8Array(MAX_ANCHOR_OBJECT_BYTES + 1));
    const refused = readAnchorObjects(counted, workspaceId);
    await expect(refused).rejects.toBeInstanceOf(AnchorFileError);
    await expect(refused).rejects.toThrow(
      /^The audit anchor 2025-01-02T02-00-00\.000Z\.jsonl is larger than the daily job writes$/,
    );
    expect(gets).toEqual([]);
  });

  it('refuses a line whose time is not the time of its object', async () => {
    const workspaceId = randomUUID();
    for (const at of ['not a time', day(5).toISOString(), '2025-01-01T02:00:00Z']) {
      const anchors = createMemoryObjectClient();
      await anchors.put(anchorObjectName(day(0)), encode(line(workspaceId, 1, head.hash, at)));
      const refused = readAnchorObjects(anchors, randomUUID());
      await expect(refused).rejects.toBeInstanceOf(AnchorFileError);
      await expect(refused).rejects.toThrow(
        /^The audit anchor 2025-01-01T02-00-00\.000Z\.jsonl has a line that is not an anchor \(line 1\)$/,
      );
    }
  });

  it(`refuses more than ${MAX_LISTED_OBJECTS} listed objects of any name, and stops listing there`, async () => {
    let listed = 0;
    const many = (count: number): ObjectClient => ({
      put: async () => true,
      get: async () => {
        throw new Error('not read');
      },
      delete: async () => {},
      async *list() {
        for (let i = 0; i < count; i++) {
          listed += 1;
          yield { name: `note-${i}.txt`, size: 1, modifiedAt: new Date(0) };
        }
      },
    });
    expect(await readAnchorObjects(many(MAX_LISTED_OBJECTS), randomUUID())).toBeNull();
    listed = 0;
    const refused = readAnchorObjects(many(2 * MAX_LISTED_OBJECTS), randomUUID());
    await expect(refused).rejects.toBeInstanceOf(AnchorFileError);
    await expect(refused).rejects.toThrow(
      /^The audit check found more objects among the anchors than it lists$/,
    );
    expect(listed).toBe(MAX_LISTED_OBJECTS + 1);
  });

  it('leaves alone names that are not an anchor object, even empty or dated in the future', async () => {
    const workspaceId = randomUUID();
    const anchors = createMemoryObjectClient();
    const { counted, gets } = counting(anchors);
    await putAnchor(anchors, day(0), workspaceId, head);
    // Empty, so a read of any of them would be refused. The last two match the pattern, but no
    // time gives them (February 30), so anchorObjectName never wrote them.
    for (const name of [
      'README.txt',
      '2099-01-01T00-00-00.000Z.json',
      '2099-01-01T00-00-00.000Z.jsonl.bak',
      'old/2099-01-01T00-00-00.000Z.jsonl',
      '2026-02-30T02-00-00.000Z.jsonl',
      '2099-02-30T00-00-00.000Z.jsonl',
    ]) {
      await anchors.put(name, new Uint8Array());
    }
    expect(await readAnchorObjects(counted, workspaceId)).toEqual([
      { at: day(0).toISOString(), ...head },
    ]);
    expect(gets).toEqual([anchorObjectName(day(0))]);
  });
});
