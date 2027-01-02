// Task 21 (cloud, DEV-20381): the daily transcript-expire job removes a session's body once the
// workspace's keep time and the 30-day hold have passed and the loop has nothing left to do with
// it, only where TRANSCRIPT_RETENTION is on. It keeps the row, the summary, the extractions, the
// memories and their quotes, and records one source.expire event per body. Runs as
// onebrain_worker, as the job does. Ages are set on the rows, never waited for.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createMemoryObjectClient,
  createObjectFileStore,
  type FileStore,
  loadEnv,
} from '@onebrain/core';
import { type Db, withWorkspaceWorker } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceKey, encryptField, LocalKeyStore } from '../../src/crypto/index.ts';
import { expireTranscripts, type TranscriptExpireOptions } from '../../src/transcripts/expire.ts';
import { transcriptKey } from '../../src/transcripts/shared.ts';
import type { WorkerDeps } from '../../src/types.ts';

let database: TestDatabase;
let admin: Db;
let base: WorkerDeps; // TRANSCRIPT_RETENTION on, no transcripts store
let store: FileStore;
let kenso: string;
let other: string;
let person: string;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  base = {
    db: database.connect('worker'),
    keys: new LocalKeyStore(kekFile),
    env: loadEnv({ TRANSCRIPT_RETENTION: 'on' }),
  };
  const [org] = await admin.execute<{ id: string }>(
    sql`insert into organizations (name, region) values ('Test', 'eu') returning id`,
  );
  const workspace = async (slug: string) => {
    const [row] = await admin.execute<{ id: string }>(
      sql`insert into workspaces (organization_id, name, slug) values (${org?.id}, ${slug}, ${slug}) returning id`,
    );
    const id = row?.id as string;
    await admin.transaction((tx) => createWorkspaceKey(tx, base, id));
    return id;
  };
  kenso = await workspace('kenso');
  other = await workspace('other');
  const [principal] = await admin.execute<{ id: string }>(
    sql`insert into principals (kind, display_name, email, current_workspace_id) values ('user', 'a@test', 'a@test', ${kenso}) returning id`,
  );
  person = principal?.id as string;
}, 120_000);
afterAll(() => database?.drop());

beforeEach(async () => {
  await admin.execute(sql`delete from memories`);
  await admin.execute(sql`delete from source_items`);
  await admin.execute(sql`delete from loop_settings`);
  await admin.execute(sql`update workspace_keys set state = 'active'`);
  // Keep time 180 days, hold started 40 days ago: what acceptance step 5 sets.
  await admin.execute(sql`
    update workspaces
       set transcript_retention_days = 180, transcript_retention_changed_at = null,
           transcript_expire_started_at = now() - interval '40 days', delete_requested_at = null`);
  store = createObjectFileStore(createMemoryObjectClient(), 'transcripts');
});
afterEach(() => vi.restoreAllMocks());

/** The test's store with some of its methods replaced. */
const wrap = (over: Partial<FileStore> = {}): FileStore => ({
  put: (key, bytes) => store.put(key, bytes),
  get: (key) => store.get(key),
  delete: (key) => store.delete(key),
  list: (prefix) => store.list(prefix),
  free: () => store.free(),
  ...over,
});
const run = (
  deps: WorkerDeps = { ...base, transcripts: wrap() },
  options: TranscriptExpireOptions = {},
) => expireTranscripts(deps, options);

const seal = (workspaceId: string, column: string, id: string, text: string) =>
  admin.transaction(async (tx) =>
    Buffer.from(await encryptField(tx, base, workspaceId, column, id, text)),
  );

/**
 * A captured session: it happened `daysAgo` days ago (default 200) and was stored
 * `storedDaysAgo` days ago (default the same), its body in the store unless `inStore` is false,
 * with its summary unless `summary` is false.
 */
const addSession = async (
  o: {
    workspaceId?: string;
    kind?: string;
    daysAgo?: number;
    storedDaysAgo?: number;
    inStore?: boolean;
    summary?: boolean;
  } = {},
) => {
  const workspaceId = o.workspaceId ?? kenso;
  const id = randomUUID();
  const happened = o.daysAgo ?? 200;
  const stored = o.storedDaysAgo ?? happened;
  const body = await seal(workspaceId, 'source_items.content_enc', id, `Session ${id}.`);
  const summary =
    o.summary === false
      ? null
      : await seal(
          workspaceId,
          'source_items.summary_enc',
          id,
          JSON.stringify({ title: 'Renewal email', text: 'Fixed the double send.', refs: [] }),
        );
  const blob = o.inStore === false ? null : randomUUID();
  const key = blob ? transcriptKey(workspaceId, blob) : null;
  if (key) await store.put(key, body);
  await admin.execute(sql`
    insert into source_items (id, workspace_id, kind, owner_principal_id, content_enc, content_hash,
                              content_blob, content_bytes, summary_enc, summary_at, occurred_at,
                              created_at)
    values (${id}, ${workspaceId}, ${o.kind ?? 'session'}, ${person}, ${blob ? null : body},
            ${`hash-${id}`}, ${blob}, ${blob ? body.length : null}, ${summary},
            ${summary ? sql`now()` : sql`null`},
            now() - make_interval(days => ${happened}::int),
            now() - make_interval(days => ${stored}::int))`);
  return { id, workspaceId, key };
};
const loopOn = (workspaceId = kenso) =>
  admin.execute(sql`
    insert into loop_settings (workspace_id, enabled, monthly_cap_cents, enabled_at)
    values (${workspaceId}, true, 1000, now() - interval '400 days')`);
const extraction = (sourceId: string, state: string, ordinal = 0) =>
  admin.execute(sql`
    insert into extractions (workspace_id, source_item_id, ordinal, state)
    select workspace_id, id, ${ordinal}::int, ${state} from source_items where id = ${sourceId}`);
const setWorkspace = (
  o: { days?: number | null; startedDaysAgo?: number | null; changedDaysAgo?: number | null },
  workspaceId = kenso,
) =>
  admin.execute(sql`
    update workspaces
       set transcript_retention_days = ${o.days === undefined ? 180 : o.days},
           transcript_expire_started_at = ${
             o.startedDaysAgo === null
               ? sql`null`
               : sql`now() - make_interval(days => ${o.startedDaysAgo ?? 40}::int)`
           },
           transcript_retention_changed_at = ${
             o.changedDaysAgo == null
               ? sql`null`
               : sql`now() - make_interval(days => ${o.changedDaysAgo}::int)`
           }
     where id = ${workspaceId}`);
const rowOf = async (id: string) =>
  (
    await admin.execute<{
      enc: Buffer | null;
      blob: string | null;
      removed: string | null; // a raw query reads timestamptz as text
      summary: Buffer | null;
    }>(sql`
      select content_enc as enc, content_blob as blob, content_removed_at as removed,
             summary_enc as summary
        from source_items where id = ${id}`)
  )[0];
const removed = async (id: string) => (await rowOf(id))?.removed != null;
const events = (id: string) =>
  admin.execute<{ kind: string; detail: { summary: boolean } }>(sql`
    select resource_kind as kind, detail from audit_events
     where action = 'source.expire' and resource_id = ${id}`);
const started = async (workspaceId = kenso) =>
  (
    await admin.execute<{ at: string | null }>(
      sql`select transcript_expire_started_at as at from workspaces where id = ${workspaceId}`,
    )
  )[0]?.at;
const count = async (table: 'extractions' | 'memories' | 'memory_evidence', sourceId: string) =>
  (
    await admin.execute<{ n: number }>(
      sql`select count(*)::int as n from ${sql.raw(table)} where source_item_id = ${sourceId}`,
    )
  )[0]?.n;

describe('expireTranscripts', () => {
  it('removes nothing, stamps nothing and runs no query while TRANSCRIPT_RETENTION is off', async () => {
    await setWorkspace({ startedDaysAgo: null });
    const s = await addSession({ summary: false });
    expect(await run({ ...base, db: {} as Db, env: loadEnv({}) })).toBeNull();
    expect(await removed(s.id)).toBe(false);
    expect(await store.get(s.key as string)).not.toBeNull();
    expect(await started()).toBeNull();
  });

  it('stamps its first run in a workspace and removes nothing in the 30 days after it', async () => {
    await setWorkspace({ startedDaysAgo: null });
    const s = await addSession({ summary: false });
    expect(await run()).toMatchObject({ outcome: 'done', removed: 0 });
    const first = await started();
    expect(first).toEqual(expect.any(String));
    expect(await removed(s.id)).toBe(false);
    await run();
    expect(await started()).toEqual(first);
  });

  it('removes a due body and keeps the row, its summary, its extractions, memories and quotes', async () => {
    await loopOn();
    const s = await addSession();
    await extraction(s.id, 'done');
    const text = await seal(
      kenso,
      'memories.text_enc',
      randomUUID(),
      'Renewal emails go out once.',
    );
    const [memory] = await admin.execute<{ id: string }>(sql`
      insert into memories (workspace_id, owner_principal_id, text_enc, author_principal_id, dedupe_key, source_item_id)
      values (${kenso}, ${person}, ${text}, ${person}, ${`memory-${s.id}`}, ${s.id}) returning id`);
    const quote = await seal(kenso, 'memory_evidence.quote_enc', randomUUID(), 'went out twice');
    await admin.execute(sql`
      insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
      values (${kenso}, ${memory?.id}, ${s.id}, ${quote})`);
    const before = await rowOf(s.id);

    expect(await run()).toMatchObject({
      outcome: 'done',
      removed: 1,
      withoutSummary: 0,
      objectsLeft: 0,
    });

    const after = await rowOf(s.id);
    expect(after?.enc).toBeNull();
    expect(after?.blob).toBeNull();
    expect(after?.removed).toEqual(expect.any(String));
    expect(after?.summary).toEqual(before?.summary);
    expect(await store.get(s.key as string)).toBeNull();
    expect((await events(s.id)).map((e) => ({ kind: e.kind, detail: e.detail }))).toEqual([
      { kind: 'source', detail: { summary: true } },
    ]);
    expect(await count('extractions', s.id)).toBe(1);
    expect(await count('memories', s.id)).toBe(1);
    expect(await count('memory_evidence', s.id)).toBe(1);
  });

  it('empties the column of a body kept in Postgres, with no transcripts store', async () => {
    // The loop is off here (no loop_settings row), so conditions 1 and 2 alone decide.
    const s = await addSession({ inStore: false });
    expect(await run(base)).toMatchObject({ removed: 1, noStore: 0 });
    const row = await rowOf(s.id);
    expect(row?.enc).toBeNull();
    expect(row?.removed).toEqual(expect.any(String));
  });

  it('keeps a body inside the keep time or inside the 30-day hold', async () => {
    // The loop is off here (no loop_settings row), so conditions 1 and 2 alone decide.
    const recent = await addSession({ daysAgo: 170 }); // inside 180 days
    const imported = await addSession({ daysAgo: 300, storedDaysAgo: 10 }); // stored 10 days ago
    expect(await run()).toMatchObject({ removed: 0 });
    await setWorkspace({ changedDaysAgo: 10 }); // an admin changed the keep time 10 days ago
    const old = await addSession({ daysAgo: 300 });
    expect(await run()).toMatchObject({ removed: 0 });
    await setWorkspace({ days: 150, changedDaysAgo: 31 });
    expect(await run()).toMatchObject({ removed: 2 });
    expect(await removed(recent.id)).toBe(true);
    expect(await removed(old.id)).toBe(true);
    expect(await removed(imported.id)).toBe(false);
  });

  it('waits for the summary while the loop is on, then removes it without one 30 days later', async () => {
    await loopOn();
    await setWorkspace({ startedDaysAgo: 100 });
    const waiting = await addSession({ daysAgo: 200, summary: false }); // due 20 days ago
    const late = await addSession({ daysAgo: 250, summary: false }); // due 70 days ago
    // Both read by the loop, so the missing summary alone holds them.
    await extraction(waiting.id, 'done');
    await extraction(late.id, 'done');
    expect(await run()).toMatchObject({ removed: 1, withoutSummary: 1 });
    expect(await removed(waiting.id)).toBe(false);
    expect(await removed(late.id)).toBe(true);
    expect((await events(late.id)).map((e) => e.detail)).toEqual([{ summary: false }]);
  });

  it('removes at once a session the summary job finished with no summary to write', async () => {
    // Planner's amendment 2: summary_at says the summary job is done with the row, summary_enc
    // stays null where there was nothing to summarize, and the job never takes it again.
    await loopOn();
    const s = await addSession({ summary: false }); // due 20 days ago: well inside the 30 more
    await extraction(s.id, 'done');
    await admin.execute(sql`update source_items set summary_at = now() where id = ${s.id}`);
    expect(await run()).toMatchObject({ removed: 1, withoutSummary: 1 });
    expect(await removed(s.id)).toBe(true);
    expect((await events(s.id)).map((e) => e.detail)).toEqual([{ summary: false }]);
  });

  it('waits while a window waits for extraction, or the tick has yet to queue the session', async () => {
    await loopOn();
    const waiting = [];
    for (const state of ['queued', 'submitted', 'extracted']) {
      const s = await addSession();
      await extraction(s.id, 'done');
      await extraction(s.id, state, 1);
      waiting.push(s);
    }
    const unqueued = await addSession(); // stored after the loop went on, no extraction yet
    const done = await addSession();
    await extraction(done.id, 'done');
    const failed = await addSession();
    await extraction(failed.id, 'failed');
    expect(await run()).toMatchObject({ removed: 2 });
    for (const s of [...waiting, unqueued]) expect(await removed(s.id)).toBe(false);
    expect(await removed(done.id)).toBe(true);
    expect(await removed(failed.id)).toBe(true);
  });

  it('removes a session the loop never read once it has its summary', async () => {
    await admin.execute(sql`
      insert into loop_settings (workspace_id, enabled, monthly_cap_cents, enabled_at)
      values (${kenso}, true, 1000, now() - interval '100 days')`);
    const s = await addSession({ daysAgo: 200 }); // stored before the loop went on
    expect(await run()).toMatchObject({ removed: 1, withoutSummary: 0 });
    expect(await removed(s.id)).toBe(true);
  });

  it('waits for an operator queuing the session, then keeps its body', async () => {
    // transcript_expire locks the row for update, not for no key update, because of
    // queueOldSources (packages/domain/src/loop/old-sources.ts, run by `onebrain admin loop run
    // --sources-since`): it queues the first extraction of sessions stored before the loop went
    // on, which can be due, and its insert's foreign-key check locks the row for key share, which
    // conflicts with for update only. So the job waits for that insert to commit and then finds
    // the row not due. With for no key update it would not wait, and would remove the body of a
    // session the operator is queuing.
    await admin.execute(sql`
      insert into loop_settings (workspace_id, enabled, monthly_cap_cents, enabled_at)
      values (${kenso}, true, 1000, now() - interval '100 days')`);
    const s = await addSession({ daysAgo: 200 }); // stored before the loop went on: due
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inserted = () => {};
    const held = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    // queueOldSources' insert, its transaction held open on the gate.
    const queuing = admin.transaction(async (tx) => {
      await tx.execute(sql`
        insert into extractions (workspace_id, source_item_id, ordinal, state)
        values (${kenso}, ${s.id}, 0, 'queued')`);
      inserted();
      await gate;
    });
    await held;
    let settled = false;
    const job = run().finally(() => {
      settled = true;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(settled).toBe(false);
    } finally {
      release();
      await queuing;
    }
    expect(await job).toMatchObject({ outcome: 'done', removed: 0 });
    expect(await removed(s.id)).toBe(false);
    expect(await events(s.id)).toHaveLength(0);
  });

  it('removes without a summary where the loop is off', async () => {
    const none = await addSession({ summary: false }); // no loop_settings row
    await admin.execute(
      sql`insert into loop_settings (workspace_id, enabled) values (${other}, false)`,
    );
    const off = await addSession({ workspaceId: other, summary: false });
    expect(await run()).toMatchObject({ removed: 2, withoutSummary: 2 });
    expect((await events(none.id)).map((e) => e.detail)).toEqual([{ summary: false }]);
    expect((await events(off.id)).map((e) => e.detail)).toEqual([{ summary: false }]);
  });

  it('keeps everything where the keep time is null, the key is revoked or a delete was requested', async () => {
    const kept = await addSession();
    const revoked = await addSession({ workspaceId: other });
    await setWorkspace({ days: null });
    await admin.execute(
      sql`update workspace_keys set state = 'revoked' where workspace_id = ${other}`,
    );
    expect(await run()).toMatchObject({ workspaces: 0, removed: 0 });
    await setWorkspace({});
    await admin.execute(sql`update workspaces set delete_requested_at = now() where id = ${kenso}`);
    expect(await run()).toMatchObject({ workspaces: 0, removed: 0 });
    expect(await removed(kept.id)).toBe(false);
    expect(await removed(revoked.id)).toBe(false);
  });

  it('removes nothing once the key is revoked after the workspace was listed', async () => {
    // transcript_expire checks the key itself under its lock: a revoke that lands between the
    // list and the removal keeps the body.
    const s = await addSession();
    await admin.execute(
      sql`update workspace_keys set state = 'revoked' where workspace_id = ${kenso}`,
    );
    const [done] = await withWorkspaceWorker(base.db, kenso, (tx) =>
      tx.execute<{ removed: boolean }>(sql`select removed from transcript_expire(${s.id}::uuid)`),
    );
    expect(done?.removed).toBe(false);
    expect(await removed(s.id)).toBe(false);
    expect(await events(s.id)).toHaveLength(0);
  });

  it('leaves uploads, agent saves and imports alone', async () => {
    const kept = [];
    for (const kind of ['upload', 'agent_save', 'import']) {
      kept.push(await addSession({ kind, inStore: false, summary: false }));
    }
    expect(await run()).toMatchObject({ removed: 0 });
    for (const s of kept) expect(await removed(s.id)).toBe(false);
  });

  it('leaves a body in a store this worker does not have', async () => {
    const s = await addSession();
    expect(await run(base)).toMatchObject({ removed: 0, noStore: 1 });
    expect((await rowOf(s.id))?.blob).not.toBeNull();
    expect(await removed(s.id)).toBe(false);
  });

  it('removes the body when its object will not delete, and leaves the object to the sweep', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const s = await addSession();
    const failing = wrap({
      delete: async () => {
        throw Object.assign(new Error(`store down at ${s.key}`), { name: 'StoreError' });
      },
    });
    expect(await run({ ...base, transcripts: failing })).toMatchObject({
      removed: 1,
      objectsLeft: 1,
    });
    expect((await rowOf(s.id))?.blob).toBeNull();
    expect(await store.get(s.key as string)).not.toBeNull();
  });

  it('removes a body once: a second run removes nothing and records no second event', async () => {
    const s = await addSession();
    expect(await run()).toMatchObject({ removed: 1 });
    expect(await run()).toMatchObject({ removed: 0 });
    expect(await events(s.id)).toHaveLength(1);
  });

  it('ends a run whose time is up, walking windows smaller than the workspace', async () => {
    const sessions = [await addSession(), await addSession(), await addSession()];
    expect(await run(undefined, { budgetMs: 0 })).toMatchObject({ outcome: 'budget', removed: 0 });
    expect(await run(undefined, { windowRows: 1 })).toMatchObject({ outcome: 'done', removed: 3 });
    for (const s of sessions) expect(await removed(s.id)).toBe(true);
  });
});
