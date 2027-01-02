import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptField } from '../../src/crypto/index.ts';
import { runExtraction } from '../../src/loop/extract.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { forget } from '../../src/memories/forget.ts';
import { getMemory } from '../../src/memories/get.ts';
import { remember } from '../../src/memories/remember.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from './helpers.ts';

// The real dedupe lock and the real audit event, with a note of the order they are asked for in.
const order = vi.hoisted(() => [] as string[]);
vi.mock('../../src/memories/store.ts', async (original) => {
  const real = await original<typeof import('../../src/memories/store.ts')>();
  const lockKey: typeof real.lockKey = (tx, key) => {
    order.push(`lock ${key}`);
    return real.lockKey(tx, key);
  };
  return { ...real, lockKey };
});
vi.mock('../../src/audit/record.ts', async (original) => {
  const real = await original<typeof import('../../src/audit/record.ts')>();
  const recordAudit: typeof real.recordAudit = (tx, caller, event) => {
    order.push(`audit ${event.action}`);
    return real.recordAudit(tx, caller, event);
  };
  return { ...real, recordAudit };
});

const QUOTE = 'the Acme renewal moves to April';
const TEXT = 'The Acme renewal moved to April.';

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture();
});
afterAll(() => fx?.close());
beforeEach(() => {
  fx.sent.length = 0;
});

/** A session that holds QUOTE, extracted with the fake answering `items`, then merged. Answers the source id. */
async function learn(
  items: { text: string; quote: string; kind: string }[],
  where: { folderId?: string | null; owner?: string } = {},
  session = `user: news?\nassistant: ${QUOTE}.\n${Math.random()}`,
) {
  const sourceId = await fx.addSource(session, where);
  await queueExtractions(fx.deps, await fx.state());
  const { id } = await fx.one<{ id: string }>(
    sql`select id from extractions where source_item_id = ${sourceId}`,
  );
  fx.provider.script([{ answer: { items } }]);
  await runExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
  fx.sent.length = 0;
  await mergeExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
  return { sourceId, extractionId: id };
}
type MemoryRow = {
  id: string;
  status: string;
  kind: string | null;
  folder_node_id: string | null;
  owner_principal_id: string | null;
  author_principal_id: string;
  on_behalf_of: string | null;
  source_item_id: string;
  text_enc: Buffer;
};
const memories = () =>
  fx.admin.execute<MemoryRow>(
    sql`select * from memories where workspace_id = ${fx.kenso} order by created_at, id`,
  );
const evidence = (memoryId: string) =>
  fx.admin.execute<{ id: string; source_item_id: string; quote_enc: Buffer }>(
    sql`select id, source_item_id, quote_enc from memory_evidence where memory_id = ${memoryId} order by created_at`,
  );
const plain = (column: string, rowId: string, bytes: Buffer) =>
  fx.admin.transaction((tx) => decryptField(tx, fx.ctx, fx.kenso, column, rowId, bytes));
const lastMerge = async () => {
  const [event] = await fx.admin.execute<{
    detail: unknown;
    resource_id: string;
    actor_principal_id: string;
    on_behalf_of: string | null;
  }>(
    sql`select detail, resource_id, actor_principal_id, on_behalf_of from audit_events
        where workspace_id = ${fx.kenso} and action = 'loop.merge' order by seq desc limit 1`,
  );
  return event;
};

describe('mergeExtraction', () => {
  it('saves a candidate as an unreviewed memory where its source is, by one-brain, with its quote, and queues its chunk job after the commit', async () => {
    const { sourceId, extractionId } = await learn([
      { text: TEXT, quote: QUOTE, kind: 'decision' },
    ]);
    const memory = (await memories())[0] as MemoryRow;
    expect(memory).toMatchObject({
      status: 'unreviewed',
      kind: 'decision',
      folder_node_id: fx.folderId,
      owner_principal_id: null,
      author_principal_id: await fx.agentId(),
      on_behalf_of: null,
      source_item_id: sourceId,
    });
    expect(memory.text_enc.includes('April')).toBe(false);
    const [row] = await evidence(memory.id);
    expect(row?.source_item_id).toBe(sourceId);
    expect(row?.quote_enc.includes('April')).toBe(false);
    expect(
      await plain('memory_evidence.quote_enc', row?.id as string, row?.quote_enc as Buffer),
    ).toBe(QUOTE);
    expect(fx.sent).toEqual([
      {
        name: 'chunk',
        data: { workspaceId: fx.kenso, ownerKind: 'memory', ownerId: memory.id },
        options: expect.anything(),
        committed: true,
      },
    ]);
    const [done] = await fx.admin.execute<{ state: string; candidates_enc: Buffer | null }>(
      sql`select state, candidates_enc from extractions where id = ${extractionId}`,
    );
    expect(done).toMatchObject({ state: 'done', candidates_enc: null });
    expect(await lastMerge()).toMatchObject({
      detail: { decision: 'new', sourceId },
      resource_id: memory.id,
      actor_principal_id: await fx.agentId(),
      on_behalf_of: null,
    });

    // A member of the workspace reads it through the API's own function, with the loop as its author.
    const read = await getMemory(fx.ctx, fx.asA, { id: memory.id });
    expect(read).toMatchObject({
      text: TEXT,
      status: 'unreviewed',
      folder: 'clients/acme',
      author: { displayName: 'one-brain' },
      source: { kind: 'session' },
    });

    // Running the merge again changes nothing.
    await mergeExtraction(fx.deps, { workspaceId: fx.kenso, extractionId });
    expect(await memories()).toHaveLength(1);
  });

  it('adds evidence, not a memory, when a second source says the same thing in the same place', async () => {
    const before = await memories();
    const { sourceId } = await learn([
      { text: '  the acme   RENEWAL moved to April. ', quote: QUOTE, kind: 'fact' },
    ]);
    expect(await memories()).toHaveLength(before.length);
    const rows = await evidence((before[0] as MemoryRow).id);
    expect(rows.map((row) => row.source_item_id)).toContain(sourceId);
    expect(rows).toHaveLength(2);
    expect(fx.sent).toEqual([]); // nothing new to chunk
    expect((await lastMerge())?.detail).toEqual({ decision: 'same', sourceId });
  });

  // E3 of the second review. An audit event takes the workspace's audit lock to the end of the
  // transaction. A merge that asked for a candidate's dedupe lock after its first event waited
  // for it with the audit lock held, while a remember of that text held the dedupe lock and
  // waited for the audit lock: a deadlock.
  it('takes the dedupe lock of every candidate first, in one order, before it writes a memory or an audit event', async () => {
    const texts = ['Zeta', 'Alpha', 'Mu', 'Omega', 'Beta'].map(
      (name) => `${name} signed for two more years.`,
    );
    const sourceId = await fx.addSource(`assistant: ${QUOTE}. five things at once`);
    await queueExtractions(fx.deps, await fx.state());
    const { id } = await fx.one<{ id: string }>(
      sql`select id from extractions where source_item_id = ${sourceId}`,
    );
    fx.provider.script([
      { answer: { items: texts.map((text) => ({ text, quote: QUOTE, kind: 'fact' })) } },
    ]);
    await runExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
    const count = (await memories()).length;
    order.length = 0;

    await mergeExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
    expect(await memories()).toHaveLength(count + texts.length);
    // First every lock, sorted by key, so two merges of the same texts ask in the same order.
    const first = order.slice(0, texts.length);
    expect(first.every((entry) => entry.startsWith('lock '))).toBe(true);
    expect(new Set(first).size).toBe(texts.length);
    expect(first).toEqual([...first].sort());
    // Then each memory in turn: its own lock again (held already), then its audit event.
    expect(order.slice(texts.length).map((entry) => entry.split(' ')[0])).toEqual(
      texts.flatMap(() => ['lock', 'audit']),
    );
    expect(new Set(order.filter((entry) => entry.startsWith('lock '))).size).toBe(texts.length);
  });

  it('shares its dedupe key with remember: a statement a person already saved there gets evidence', async () => {
    const saved = await remember(fx.ctx, fx.asA, {
      text: 'Acme pays yearly.',
      folder: 'clients/acme',
    });
    const count = (await memories()).length;
    await learn([{ text: 'Acme pays yearly.', quote: QUOTE, kind: 'fact' }]);
    expect(await memories()).toHaveLength(count);
    expect(await evidence(saved.memory.id)).toHaveLength(1);
  });

  it('never crosses places: the same statement from a private session is a second, private memory', async () => {
    const count = (await memories()).length;
    await learn([{ text: TEXT, quote: QUOTE, kind: 'fact' }], { folderId: null, owner: fx.a });
    const all = await memories();
    expect(all).toHaveLength(count + 1);
    const mine = all.at(-1) as MemoryRow;
    expect(mine).toMatchObject({
      folder_node_id: null,
      owner_principal_id: fx.a,
      on_behalf_of: fx.a,
      author_principal_id: await fx.agentId(),
    });
    expect(await lastMerge()).toMatchObject({ detail: { decision: 'new' }, on_behalf_of: fx.a });

    // Private is private: its owner reads it, an admin and another member get not_found (404).
    expect((await getMemory(fx.ctx, fx.asA, { id: mine.id })).visibility).toBe('private');
    for (const caller of [fx.asAdmin, fx.asB]) {
      await expect(getMemory(fx.ctx, caller, { id: mine.id })).rejects.toThrow(
        expect.objectContaining({ code: 'not_found' }),
      );
    }
  });

  it('saves nothing into a folder that was deleted after the extraction: the row is skipped and its candidates go', async () => {
    const { id: gone } = await fx.one<{ id: string }>(sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      select workspace_id, parent_id, 'folder', 'gone-before-the-merge', 'clients/gone-before-the-merge', ancestors, owner_principal_id, visibility, access, write_policy
      from nodes where id = ${fx.folderId} returning id`);
    const sourceId = await fx.addSource(`assistant: ${QUOTE}. in a folder that goes`, {
      folderId: gone,
    });
    await queueExtractions(fx.deps, await fx.state());
    const { id } = await fx.one<{ id: string }>(
      sql`select id from extractions where source_item_id = ${sourceId}`,
    );
    fx.provider.script([
      { answer: { items: [{ text: 'Acme moved its renewal.', quote: QUOTE, kind: 'fact' }] } },
    ]);
    await runExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
    await deleteNode(fx.ctx, fx.asAdmin, { path: 'clients/gone-before-the-merge' });
    const count = (await memories()).length;
    fx.sent.length = 0;

    await mergeExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
    expect(await memories()).toHaveLength(count);
    expect(
      await fx.one(sql`select state, error_kind, candidates_enc from extractions where id = ${id}`),
    ).toMatchObject({ state: 'skipped', error_kind: 'folder_deleted', candidates_enc: null });
    expect(fx.sent).toEqual([]);
    const [event] = await fx.admin.execute<{ detail: Record<string, unknown> }>(sql`
      select detail from audit_events
      where workspace_id = ${fx.kenso} and action = 'loop.extract' and resource_id = ${sourceId}
      order by seq desc limit 1`);
    expect(event?.detail).toMatchObject({ extractionId: id, skipped: 'folder_deleted' });
  });

  it('does nothing when the loop is off, or for a row that is not extracted', async () => {
    const sourceId = await fx.addSource(`assistant: ${QUOTE}. once more`);
    await queueExtractions(fx.deps, await fx.state());
    const { id } = await fx.one<{ id: string }>(
      sql`select id from extractions where source_item_id = ${sourceId}`,
    );
    const count = (await memories()).length;
    await mergeExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id }); // still queued
    expect(await memories()).toHaveLength(count);

    // Extracted, with the loop switched off: the candidates wait.
    fx.provider.script([
      { answer: { items: [{ text: 'Acme has a new owner.', quote: QUOTE, kind: 'fact' }] } },
    ]);
    await runExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
    await fx.admin.execute(
      sql`update loop_settings set enabled = false where workspace_id = ${fx.kenso}`,
    );
    await mergeExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
    expect(await memories()).toHaveLength(count);
    await fx.admin.execute(
      sql`update loop_settings set enabled = true where workspace_id = ${fx.kenso}`,
    );
    await mergeExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
    expect(await memories()).toHaveLength(count + 1);
  });
});

describe('the embedding helpers', () => {
  it('axisVector is a unit vector, and its tilt sets the cosine', () => {
    const dot = (x: number[], y: number[]) =>
      x.reduce((sum, value, i) => sum + value * (y[i] as number), 0);
    expect(axisVector(3)).toHaveLength(1024);
    expect(dot(axisVector(3, 0.5), axisVector(3, 0.5))).toBeCloseTo(1, 6);
    expect(dot(axisVector(3), axisVector(3, 0.5))).toBeCloseTo(1 / Math.sqrt(1.25), 6);
    expect(dot(axisVector(3), axisVector(7))).toBe(0);
  });

  it('setEmbedding gives an indexed memory the vector the test chose, and refuses one that was never indexed', async () => {
    const [memory] = await memories();
    const owner = { kind: 'memory' as const, id: (memory as MemoryRow).id };
    await expect(setEmbedding(fx.sql, fx.kenso, owner, axisVector(5))).rejects.toThrow(
      /has no chunks/,
    );
    await fx.index(owner);
    await setEmbedding(fx.sql, fx.kenso, owner, axisVector(5));
    const [row] = await fx.admin.execute<{ model_id: string; node_id: string; distance: number }>(
      sql`
      select e.model_id, e.node_id, e.embedding <=> ${`[${axisVector(5).join(',')}]`}::halfvec(1024) as distance
      from chunk_embeddings e join chunks c on c.id = e.chunk_id where c.owner_id = ${owner.id}`,
    );
    expect(row?.model_id).toBe('fake');
    expect(row?.node_id).toBe(fx.folderId);
    expect(Number(row?.distance)).toBeCloseTo(0, 3);
  });
});

describe('an exact repeat and a person forgetting what it repeats, at once', () => {
  /** Resolves when `n` backends of this test's database wait for a lock. Polls; never sleeps on a guess. */
  async function untilWaiting(n: number): Promise<void> {
    for (let tries = 0; tries < 400; tries++) {
      const [row] = await fx.admin.execute<{ n: number }>(sql`
        select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`);
      if ((row?.n ?? 0) >= n) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Fewer than ${n} backends waited for a lock`);
  }
  const settled = (promise: Promise<unknown>) =>
    promise.then(
      () => ({ ok: true }),
      (error: { code?: string; cause?: { code?: string } }) => ({
        ok: false,
        code: error.code ?? error.cause?.code,
      }),
    );

  // Loop task 46, from the second review of the fix wave: a repeat carries no memory id, so the
  // merge did not lock the memory it repeats; it added the quote after its first audit event and
  // waited for the row, while a person's forget held the row and waited for the audit lock.
  it('the merge takes the memory before the audit lock, so the forget and the merge both finish', async () => {
    const repeated = 'Acme pays by card from June.';
    const fresh = 'The Acme kickoff is on a Tuesday.';
    fx.vectors.set(fresh, axisVector(77)); // near nothing, forgotten nowhere: a new memory, no call
    const { memory } = await remember(fx.ctx, fx.asA, { text: repeated, folder: 'clients/acme' });
    const sourceId = await fx.addSource(
      `user: news?\nassistant: ${QUOTE}. ${repeated}\n${Math.random()}`,
    );
    await queueExtractions(fx.deps, await fx.state());
    const { id } = await fx.one<{ id: string }>(
      sql`select id from extractions where source_item_id = ${sourceId}`,
    );
    // The new candidate first: its audit event comes before the repeat adds its quote.
    fx.provider.script([
      {
        answer: {
          items: [
            { text: fresh, quote: QUOTE, kind: 'fact' },
            { text: repeated, quote: repeated, kind: 'fact' },
          ],
        },
      },
    ]);
    await runExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });

    // A third session holds the memory, so the forget waits for it first and the merge after.
    let held!: () => void;
    let release!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const holder = fx.admin.transaction(async (tx) => {
      await tx.execute(sql`select id from memories where id = ${memory.id} for update`);
      held();
      await gate;
    });
    await holding;
    const forgetting = settled(
      forget(fx.ctx, fx.asA, { id: memory.id, reason: 'The client changed it' }),
    );
    await untilWaiting(1);
    const merging = settled(mergeExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id }));
    await untilWaiting(2);
    release();
    await holder;
    expect(await forgetting).toEqual({ ok: true });
    expect(await merging).toEqual({ ok: true });
    const [row] = await fx.admin.execute<{ status: string }>(
      sql`select status from memories where id = ${memory.id}`,
    );
    expect(row?.status).toBe('retired');
    const [done] = await fx.admin.execute<{ state: string }>(
      sql`select state from extractions where id = ${id}`,
    );
    expect(done?.state).toBe('done');
  });
});
