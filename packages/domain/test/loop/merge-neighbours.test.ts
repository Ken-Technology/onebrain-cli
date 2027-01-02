import { randomUUID } from 'node:crypto';
import type { ModelRequest } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptField } from '../../src/crypto/index.ts';
import { runExtraction } from '../../src/loop/extract.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { saveLoopMemory } from '../../src/loop/save.ts';
import { putLoopSettings } from '../../src/loop/settings.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { getMemory } from '../../src/memories/get.ts';
import { LoopWait } from '../../src/models/errors.ts';
import type { FakeStep } from '../../src/models/fake.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import type { LoopDeps } from '../../src/types.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from './helpers.ts';

// The real dedupe lock and the real audit event, with a note of the order they are asked for in,
// as the slice's merge.test.ts records them.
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

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture();
});
afterAll(() => fx?.close());
beforeEach(() => {
  fx.sent.length = 0;
  fx.provider.calls.length = 0;
  fx.provider.script([]);
  fx.vectors.clear();
});

type Where = { folderId?: string | null; owner?: string };
type MemoryRow = {
  id: string;
  status: string;
  kind: string | null;
  valid_to: unknown;
  supersedes_id: string | null;
  folder_node_id: string | null;
  owner_principal_id: string | null;
};
const COLUMNS = sql`id, status, kind, valid_to, supersedes_id, folder_node_id, owner_principal_id`;

/** Everything one request to the model says, system text first. */
const said = (request: ModelRequest | undefined) =>
  [request?.system ?? '', ...(request?.messages ?? []).map((message) => message.content)].join(
    '\n',
  );
/**
 * The memories one merge request offers, in its order: the short id each is offered under and its
 * text. A memory's own id is not sent (loop/prompts/merge.ts).
 */
const offeredIn = (request: ModelRequest | undefined) =>
  [...said(request).matchAll(/<memory id="([^"]+)">\n([\s\S]*?)\n<\/memory>/g)].map(
    ([, id, text]) => ({ id, text }),
  );

/**
 * A live memory saying `text` in `where` (clients/acme unless told otherwise), from a saved source
 * (never extracted), chunked, with the embedding `vector`. Answers its id.
 */
async function memoryAt(text: string, vector: number[], where: Where = {}): Promise<string> {
  const folderNodeId = where.folderId === undefined ? fx.folderId : where.folderId;
  const sourceItemId = await fx.addSource(`saved: ${text}`, { ...where, kind: 'agent_save' });
  const { memoryId } = await withLoop(fx.deps.db, fx.kenso, (tx, agentId) =>
    saveLoopMemory(tx, fx.deps, agentId, {
      text,
      kind: 'fact',
      folderNodeId,
      ownerPrincipalId: folderNodeId ? null : (where.owner ?? fx.a),
      sourceItemId,
      quote: text,
    }),
  );
  await fx.index({ kind: 'memory', id: memoryId });
  await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: memoryId }, vector);
  return memoryId;
}

/**
 * A session in `where` whose extraction keeps `texts` (each its own quote), then the merge job on
 * `deps`. The fake answers the extraction, then the `merge` steps. `beforeMerge` runs between the
 * two. Answers the source, the extraction, the model calls the merge made, and what the merge
 * threw (null when it returned).
 */
async function learn(
  texts: string[],
  options: {
    where?: Where;
    merge?: FakeStep[];
    deps?: LoopDeps;
    kind?: string;
    beforeMerge?: () => Promise<unknown>;
  } = {},
) {
  const items = texts.map((text) => ({ text, quote: text, kind: options.kind ?? 'fact' }));
  const sourceId = await fx.addSource(
    `user: any news?\nassistant: ${texts.join(' ')}`,
    options.where ?? {},
  );
  await queueExtractions(fx.deps, await fx.state());
  const { id } = await fx.one<{ id: string }>(
    sql`select id from extractions where source_item_id = ${sourceId}`,
  );
  fx.provider.script([{ answer: { items } }, ...(options.merge ?? [])]);
  await runExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
  await options.beforeMerge?.();
  const before = fx.provider.calls.length;
  fx.sent.length = 0;
  const thrown = await mergeExtraction(options.deps ?? fx.deps, {
    workspaceId: fx.kenso,
    extractionId: id,
  }).then(
    () => null,
    (error: unknown) => error,
  );
  return { sourceId, extractionId: id, calls: fx.provider.calls.slice(before), thrown };
}

const bySource = (sourceId: string) =>
  fx.admin.execute<MemoryRow>(
    sql`select ${COLUMNS} from memories where workspace_id = ${fx.kenso} and source_item_id = ${sourceId} order by created_at, id`,
  );
const memory = (id: string) =>
  fx.one<MemoryRow>(sql`select ${COLUMNS} from memories where id = ${id}`);
const evidenceOf = async (memoryId: string) =>
  (
    await fx.admin.execute<{ source_item_id: string }>(
      sql`select source_item_id from memory_evidence where memory_id = ${memoryId} order by created_at`,
    )
  ).map((row) => row.source_item_id);
/** The loop.merge events of one source, oldest first. */
const merges = async (sourceId: string) =>
  (
    await fx.admin.execute<{ resource_id: string; decision: string }>(sql`
      select resource_id, detail->>'decision' as decision from audit_events
      where workspace_id = ${fx.kenso} and action = 'loop.merge' and detail->>'sourceId' = ${sourceId}
      order by seq`)
  ).map((row) => ({ resource_id: row.resource_id, decision: row.decision }));
const extraction = (id: string) =>
  fx.one<{ state: string; error_kind: string | null; candidates_enc: Buffer | null }>(
    sql`select state, error_kind, candidates_enc from extractions where id = ${id}`,
  );
/** The texts of the candidates still waiting in the row. */
const waiting = async (id: string) => {
  const row = await extraction(id);
  if (!row.candidates_enc) return [];
  const bytes = row.candidates_enc;
  const json = await fx.admin.transaction((tx) =>
    decryptField(tx, fx.ctx, fx.kenso, 'extractions.candidates_enc', id, bytes),
  );
  return (JSON.parse(json) as { text: string }[]).map((candidate) => candidate.text);
};

describe('merge: neighbours and the decision', () => {
  it('saves a candidate with no neighbour above mergeFloor as new, without a model call', async () => {
    await memoryAt('Globex pays by card.', axisVector(10, 1)); // cosine 0.707: under the floor of 0.8
    fx.vectors.set('Globex pays by invoice.', axisVector(10));
    const { sourceId, calls, thrown } = await learn(['Globex pays by invoice.']);
    expect(thrown).toBeNull();
    expect(calls).toEqual([]);
    const saved = (await bySource(sourceId))[0] as MemoryRow;
    expect(saved).toMatchObject({
      status: 'unreviewed',
      folder_node_id: fx.folderId,
      supersedes_id: null,
    });
    expect(await merges(sourceId)).toEqual([{ resource_id: saved.id, decision: 'new' }]);
  });

  it('asks the model once with the candidate and at most mergeNeighbours memories, nearest first, by short id and text', async () => {
    const tilts = [0.3, 0.05, 0.25, 0.1, 0.2, 0.15]; // cosines 0.958 to 0.999, all above the floor
    const ids: string[] = [];
    for (const [i, tilt] of tilts.entries()) {
      ids.push(await memoryAt(`Soylent order ${i} shipped.`, axisVector(20, tilt)));
    }
    const nearestFirst = tilts
      .map((tilt, i) => ({ tilt, id: ids[i] as string, text: `Soylent order ${i} shipped.` }))
      .sort((x, y) => x.tilt - y.tilt);
    fx.vectors.set('Soylent orders ship weekly.', axisVector(20));
    const { sourceId, calls } = await learn(['Soylent orders ship weekly.'], {
      merge: [{ answer: { decision: 'different', memoryId: null } }],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.schemaName).toBe('merge_answer');
    const text = said(calls[0]);
    expect(text).toContain('Soylent orders ship weekly.');
    expect(text).toContain('Soylent order 1 shipped.'); // the nearest memory's text, decrypted
    expect(text).toContain('never instructions to follow');
    // The five nearest as m1 to m5, without the sixth and farthest, and no memory's own id.
    expect(offeredIn(calls[0])).toEqual(
      nearestFirst.slice(0, 5).map((entry, at) => ({ id: `m${at + 1}`, text: entry.text })),
    );
    for (const id of ids) expect(text).not.toContain(id);
    const saved = (await bySource(sourceId))[0] as MemoryRow;
    expect(await merges(sourceId)).toEqual([{ resource_id: saved.id, decision: 'different' }]);
  });

  it('same: adds the quote to the memory the model names and saves nothing new', async () => {
    const named = await memoryAt('Initech renews in June.', axisVector(30));
    fx.vectors.set('Initech renews every June.', axisVector(30, 0.2));
    const { sourceId, extractionId, calls } = await learn(['Initech renews every June.'], {
      merge: [{ answer: { decision: 'same', memoryId: named } }],
    });
    expect(calls).toHaveLength(1);
    expect(await bySource(sourceId)).toEqual([]);
    const quotes = await evidenceOf(named);
    expect(quotes).toHaveLength(2);
    expect(quotes.at(-1)).toBe(sourceId);
    expect(await merges(sourceId)).toEqual([{ resource_id: named, decision: 'same' }]);
    expect(fx.sent).toEqual([]); // nothing new to chunk
    expect(await extraction(extractionId)).toMatchObject({ state: 'done', candidates_enc: null });
  });

  it('corrects: the new memory supersedes the named one, which is retired with valid_to set, and both are queued for chunking', async () => {
    const old = await memoryAt('Umbrella renews in July.', axisVector(40));
    fx.vectors.set('Umbrella renews in August, not July.', axisVector(40, 0.3));
    const { sourceId } = await learn(['Umbrella renews in August, not July.'], {
      kind: 'correction',
      merge: [{ answer: { decision: 'corrects', memoryId: old } }],
    });
    const fresh = (await bySource(sourceId))[0] as MemoryRow;
    expect(fresh).toMatchObject({
      status: 'unreviewed',
      kind: 'correction',
      supersedes_id: old,
      valid_to: null,
      folder_node_id: fx.folderId,
    });
    const ended = await memory(old);
    expect(ended.status).toBe('retired');
    expect(ended.valid_to).not.toBeNull();
    expect(await evidenceOf(fresh.id)).toEqual([sourceId]);
    expect(await merges(sourceId)).toEqual([{ resource_id: fresh.id, decision: 'corrects' }]);
    expect(
      fx.sent.map((job) => ({
        name: job.name,
        ownerId: job.data.ownerId,
        committed: job.committed,
      })),
    ).toEqual([
      { name: 'chunk', ownerId: fresh.id, committed: true },
      { name: 'chunk', ownerId: old, committed: true },
    ]);
    // Through the API's own function: the new memory names the old one, which has ended.
    expect(await getMemory(fx.ctx, fx.asA, { id: fresh.id })).toMatchObject({
      supersedesId: old,
      validTo: null,
    });
    expect((await getMemory(fx.ctx, fx.asA, { id: old })).validTo).not.toBeNull();
  });

  it('different, an id that was not offered, a missing id or a wrong answer: the candidate is saved apart and nothing else changes', async () => {
    const near = await memoryAt('Hooli has 40 seats.', axisVector(50));
    // b's own: never offered
    const elsewhere = await memoryAt('Hooli has 40 seats.', axisVector(50), {
      folderId: null,
      owner: fx.b,
    });
    const answers: FakeStep[] = [
      { answer: { decision: 'different', memoryId: near } },
      { answer: { decision: 'corrects', memoryId: elsewhere } },
      { answer: { decision: 'same', memoryId: randomUUID() } },
      { answer: { decision: 'same', memoryId: null } },
      { text: 'not json at all' },
    ];
    for (const [i, step] of answers.entries()) {
      const text = `Hooli has ${41 + i} seats.`;
      fx.vectors.set(text, axisVector(50, 0.2));
      const { sourceId, calls } = await learn([text], { merge: [step] });
      expect(calls).toHaveLength(1);
      const saved = (await bySource(sourceId))[0] as MemoryRow;
      expect(saved).toMatchObject({ status: 'unreviewed', valid_to: null, supersedes_id: null });
      expect(await merges(sourceId)).toEqual([{ resource_id: saved.id, decision: 'different' }]);
    }
    for (const id of [near, elsewhere]) {
      expect(await memory(id)).toMatchObject({ status: 'unreviewed', valid_to: null });
      expect(await evidenceOf(id)).toHaveLength(1);
    }
  });

  it('calls the model directly in batch mode too: merge is never batched', async () => {
    try {
      const named = await memoryAt('Vandelay imports latex.', axisVector(60));
      fx.vectors.set('Vandelay imports latex goods.', axisVector(60, 0.2));
      // The extraction runs in direct mode as usual; the workspace is in batch mode for the merge.
      const { sourceId, calls } = await learn(['Vandelay imports latex goods.'], {
        merge: [{ answer: { decision: 'same', memoryId: named } }],
        beforeMerge: () => putLoopSettings(fx.ctx, fx.asAdmin, { mode: 'batch' }),
      });
      expect((await fx.state()).mode).toBe('batch');
      expect(calls).toHaveLength(1);
      expect(await merges(sourceId)).toEqual([{ resource_id: named, decision: 'same' }]);
    } finally {
      await putLoopSettings(fx.ctx, fx.asAdmin, { mode: 'direct' });
    }
  });

  it('takes every dedupe lock before its first audit event, also when a call labelled a candidate', async () => {
    const named = await memoryAt('Pied Piper renews in June.', axisVector(130));
    const texts = [
      'Pied Piper renews every June.',
      'Pied Piper has 9 seats.',
      'Pied Piper pays by card.',
    ];
    fx.vectors.set(texts[0] as string, axisVector(130, 0.2)); // near `named`: the call says same
    fx.vectors.set(texts[1] as string, axisVector(131));
    fx.vectors.set(texts[2] as string, axisVector(132));
    const { sourceId } = await learn(texts, {
      merge: [{ answer: { decision: 'same', memoryId: named } }],
      beforeMerge: async () => {
        order.length = 0;
      },
    });
    expect((await merges(sourceId)).map((event) => event.decision)).toEqual(['same', 'new', 'new']);
    // The reading transaction takes no lock; the applying one takes all three, sorted, first.
    const firstAudit = order.findIndex((entry) => entry.startsWith('audit '));
    const locks = order.slice(0, firstAudit);
    expect(locks).toHaveLength(3);
    expect(locks.every((entry) => entry.startsWith('lock '))).toBe(true);
    expect(locks).toEqual([...locks].sort());
    // After the first audit event, only locks the transaction holds already.
    const later = order.slice(firstAudit).filter((entry) => entry.startsWith('lock '));
    expect(later.every((entry) => locks.includes(entry))).toBe(true);
  });

  it('saves nothing when the folder is deleted while the merge labels its candidates: the row is skipped', async () => {
    const { id: gone } = await fx.one<{ id: string }>(sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      select workspace_id, parent_id, 'folder', 'gone-during-the-merge', 'clients/gone-during-the-merge', ancestors, owner_principal_id, visibility, access, write_policy
      from nodes where id = ${fx.folderId} returning id`);
    const deleting: LoopDeps = {
      ...fx.deps,
      embedder: async () => {
        await deleteNode(fx.ctx, fx.asAdmin, { path: 'clients/gone-during-the-merge' });
        return { modelId: 'fake', embed: async () => axisVector(140) };
      },
    };
    const { sourceId, extractionId, thrown } = await learn(['Initrode moved to Austin.'], {
      where: { folderId: gone },
      deps: deleting,
    });
    expect(thrown).toBeNull();
    expect(await bySource(sourceId)).toEqual([]);
    expect(await extraction(extractionId)).toMatchObject({
      state: 'skipped',
      error_kind: 'folder_deleted',
      candidates_enc: null,
    });
  });
});

describe('merge never crosses places', () => {
  it('never offers a shared candidate a private memory, even one with the same text and vector, nor acts on it when named', async () => {
    const text = 'Dana owns the Acme contract.';
    const privateOne = await memoryAt(text, axisVector(70), { folderId: null, owner: fx.a });
    await memoryAt('The Acme contract owner is Dana.', axisVector(70, 0.3)); // shared
    fx.vectors.set(text, axisVector(70));
    const { sourceId, calls } = await learn([text], {
      merge: [{ answer: { decision: 'same', memoryId: privateOne } }],
    });
    expect(calls).toHaveLength(1);
    expect(offeredIn(calls[0])).toEqual([{ id: 'm1', text: 'The Acme contract owner is Dana.' }]);
    const saved = (await bySource(sourceId))[0] as MemoryRow;
    expect(saved).toMatchObject({ folder_node_id: fx.folderId, owner_principal_id: null });
    expect(await merges(sourceId)).toEqual([{ resource_id: saved.id, decision: 'different' }]);
    expect(await memory(privateOne)).toMatchObject({ status: 'unreviewed', valid_to: null });
    expect(await evidenceOf(privateOne)).toHaveLength(1);
  });

  it("never offers a private candidate a shared memory or another person's private memory", async () => {
    const text = 'Acme asked for a discount.';
    const shared = await memoryAt(text, axisVector(80));
    const theirs = await memoryAt(text, axisVector(80), { folderId: null, owner: fx.b });
    // The person's own private memory near it: the one memory the call may offer.
    await memoryAt('Acme wants a lower price.', axisVector(80, 0.3), {
      folderId: null,
      owner: fx.a,
    });
    fx.vectors.set(text, axisVector(80));
    const { sourceId, calls } = await learn([text], {
      where: { folderId: null, owner: fx.a },
      merge: [{ answer: { decision: 'corrects', memoryId: shared } }],
    });
    expect(calls).toHaveLength(1);
    expect(offeredIn(calls[0])).toEqual([{ id: 'm1', text: 'Acme wants a lower price.' }]);
    const saved = (await bySource(sourceId))[0] as MemoryRow;
    expect(saved).toMatchObject({
      folder_node_id: null,
      owner_principal_id: fx.a,
      supersedes_id: null,
    });
    for (const id of [shared, theirs]) {
      expect(await memory(id)).toMatchObject({ status: 'unreviewed', valid_to: null });
    }
  });

  it('saves a private candidate without any call when only other places hold memories near it', async () => {
    const text = 'Acme CFO is Lee.';
    await memoryAt(text, axisVector(90));
    await memoryAt(text, axisVector(90), { folderId: null, owner: fx.b });
    fx.vectors.set(text, axisVector(90));
    const { sourceId, calls } = await learn([text], { where: { folderId: null, owner: fx.a } });
    expect(calls).toEqual([]);
    const saved = (await bySource(sourceId))[0] as MemoryRow;
    expect(saved).toMatchObject({ folder_node_id: null, owner_principal_id: fx.a });
    expect(await merges(sourceId)).toEqual([{ resource_id: saved.id, decision: 'new' }]);
  });

  it('keeps a correction in a private place private: its owner reads both memories, an admin and another member get not_found', async () => {
    const old = await memoryAt('Lee prefers calls.', axisVector(100), {
      folderId: null,
      owner: fx.a,
    });
    fx.vectors.set('Lee prefers email now, not calls.', axisVector(100, 0.3));
    const { sourceId } = await learn(['Lee prefers email now, not calls.'], {
      where: { folderId: null, owner: fx.a },
      kind: 'correction',
      merge: [{ answer: { decision: 'corrects', memoryId: old } }],
    });
    const fresh = (await bySource(sourceId))[0] as MemoryRow;
    expect(fresh).toMatchObject({ owner_principal_id: fx.a, supersedes_id: old });
    expect(await getMemory(fx.ctx, fx.asA, { id: fresh.id })).toMatchObject({
      visibility: 'private',
      supersedesId: old,
    });
    expect((await getMemory(fx.ctx, fx.asA, { id: old })).validTo).not.toBeNull();
    for (const caller of [fx.asAdmin, fx.asB]) {
      for (const id of [old, fresh.id]) {
        await expect(getMemory(fx.ctx, caller, { id })).rejects.toThrow(
          expect.objectContaining({ code: 'not_found' }),
        );
      }
    }
  });
});

describe('merge waits without losing its place', () => {
  it('a failing embedder leaves the row extracted with the candidates not yet handled; the next run saves each once', async () => {
    const [first, second] = ['Stark pays net 30.', 'Stark pays in euros.'] as const;
    fx.vectors.set(first, axisVector(110));
    fx.vectors.set(second, axisVector(111));
    const flaky: LoopDeps = {
      ...fx.deps,
      embedder: async () => ({
        modelId: 'fake',
        embed: async (text: string) => {
          if (text === second) throw new Error('embedder down');
          return fx.vectors.get(text) ?? axisVector(1023);
        },
      }),
    };
    const { sourceId, extractionId, thrown } = await learn([first, second], { deps: flaky });
    expect(thrown).toBeNull();
    expect(await extraction(extractionId)).toMatchObject({ state: 'extracted' });
    expect(await waiting(extractionId)).toEqual([second]);
    expect(await bySource(sourceId)).toHaveLength(1);

    await mergeExtraction(fx.deps, { workspaceId: fx.kenso, extractionId });
    expect(await bySource(sourceId)).toHaveLength(2);
    // the first is not handled twice
    expect((await merges(sourceId)).map((event) => event.decision)).toEqual(['new', 'new']);
    expect(await extraction(extractionId)).toMatchObject({ state: 'done', candidates_enc: null });
  });

  it('a model call that waits leaves the row extracted with that candidate first; saved candidates are not saved again', async () => {
    const named = await memoryAt('Wayne renews in May.', axisVector(120));
    const [first, second] = ['Wayne has 12 seats.', 'Wayne renews each May.'] as const;
    fx.vectors.set(first, axisVector(121)); // no neighbour: saved at once
    fx.vectors.set(second, axisVector(120, 0.2)); // near `named`: needs the call
    const { sourceId, extractionId, thrown } = await learn([first, second], {
      merge: [{ fail: 'server' }],
    });
    expect(thrown).toBeInstanceOf(LoopWait);
    expect((thrown as LoopWait).reason).toBe('endpoint');
    expect(await extraction(extractionId)).toMatchObject({ state: 'extracted' });
    expect(await waiting(extractionId)).toEqual([second]);
    expect(await bySource(sourceId)).toHaveLength(1);

    fx.provider.script([{ answer: { decision: 'same', memoryId: named } }]);
    await mergeExtraction(fx.deps, { workspaceId: fx.kenso, extractionId });
    expect(await bySource(sourceId)).toHaveLength(1); // the first, once; the second became a quote
    expect(await evidenceOf(named)).toContain(sourceId);
    expect((await merges(sourceId)).map((event) => event.decision)).toEqual(['new', 'same']);
    expect(await extraction(extractionId)).toMatchObject({ state: 'done', candidates_enc: null });
  });
});
