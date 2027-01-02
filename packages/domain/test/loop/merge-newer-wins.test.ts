import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runExtraction } from '../../src/loop/extract.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { addEvidence, saveLoopMemory } from '../../src/loop/save.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { getMemory } from '../../src/memories/get.ts';
import { remember } from '../../src/memories/remember.ts';
import type { FakeStep } from '../../src/models/fake.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from './helpers.ts';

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

const DAY = 86_400_000;
/** An ISO time `days` before now; a negative number is after now. */
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

type Where = { folderId?: string | null; owner?: string };
type MemoryRow = {
  id: string;
  status: string;
  kind: string | null;
  valid_to: unknown;
  valid_from: unknown;
  supersedes_id: string | null;
  folder_node_id: string | null;
  owner_principal_id: string | null;
};
const COLUMNS = sql`id, status, kind, valid_to, valid_from, supersedes_id, folder_node_id, owner_principal_id`;

/** Sets when a source took place and, if given, when it was captured. */
const setTimes = (sourceId: string, times: { occurredAt?: string; createdAt?: string }) =>
  fx.sql`update source_items set
           occurred_at = coalesce(${times.occurredAt ?? null}::timestamptz, occurred_at),
           created_at = coalesce(${times.createdAt ?? null}::timestamptz, created_at)
         where id = ${sourceId}`;

/** A live extracted memory (kind fact, tier 3 unless told otherwise) saying `text`, with one quote from a saved source that took place at `occurredAt` (default: now). Chunked, with the embedding `vector`. */
async function memoryAt(
  text: string,
  vector: number[],
  options: { where?: Where; occurredAt?: string; tier?: number } = {},
) {
  const where = options.where ?? {};
  const folderNodeId = where.folderId === undefined ? fx.folderId : where.folderId;
  const sourceItemId = await fx.addSource(`saved: ${text}`, { ...where, kind: 'agent_save' });
  if (options.occurredAt) await setTimes(sourceItemId, { occurredAt: options.occurredAt });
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
  // Level with the conversation candidates learn() makes, so time decides unless a test says otherwise.
  await fx.sql`update memories set source_tier = ${options.tier ?? 3} where id = ${memoryId}`;
  await fx.index({ kind: 'memory', id: memoryId });
  await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: memoryId }, vector);
  return memoryId;
}

/**
 * A memory saved through remember in clients/acme (no evidence row for its own source: saved, not
 * extracted), saved `daysAgo` days ago, chunked, with `vector`. remember makes a person's save
 * tier 1; `tier` overrides it, so a test about time can put it level with a conversation (3).
 */
async function remembered(text: string, vector: number[], daysAgo: number, tier = 1) {
  const { memory } = await remember(fx.ctx, fx.asAdmin, { text, folder: 'clients/acme' });
  await fx.sql`update memories set created_at = ${ago(daysAgo)}::timestamptz, source_tier = ${tier}
                where id = ${memory.id}`;
  await fx.index({ kind: 'memory', id: memory.id });
  await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: memory.id }, vector);
  return memory.id;
}

/** One more quote for `memoryId` from a session that took place at `occurredAt`. */
async function quoteFrom(memoryId: string, occurredAt: string) {
  const sourceId = await fx.addSource(
    'user: what did we say?\nassistant: the same thing as before.',
    { kind: 'agent_save' },
  );
  await setTimes(sourceId, { occurredAt });
  await withLoop(fx.deps.db, fx.kenso, (tx) =>
    addEvidence(tx, fx.deps, memoryId, sourceId, 'the same thing as before'),
  );
}

/**
 * A session in `where` (clients/acme unless told otherwise) whose extraction keeps `texts` (each
 * its own quote, kind correction), then the merge job. After the extraction, which reads only
 * sources captured since the switch-on, the source is given the times asked for.
 */
async function learn(
  texts: string[],
  options: { where?: Where; merge?: FakeStep[]; occurredAt?: string; createdAt?: string } = {},
) {
  const items = texts.map((text) => ({ text, quote: text, kind: 'correction' }));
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
  await setTimes(sourceId, { occurredAt: options.occurredAt, createdAt: options.createdAt });
  fx.sent.length = 0;
  const before = fx.provider.calls.length;
  await mergeExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
  return { sourceId, extractionId: id, calls: fx.provider.calls.slice(before) };
}

const corrects = (memoryId: string): FakeStep => ({ answer: { decision: 'corrects', memoryId } });
const bySource = (sourceId: string) =>
  fx.admin.execute<MemoryRow>(
    sql`select ${COLUMNS} from memories where source_item_id = ${sourceId} order by created_at, id`,
  );
const memory = (id: string) =>
  fx.one<MemoryRow>(sql`select ${COLUMNS} from memories where id = ${id}`);
const evidenceOf = async (memoryId: string) =>
  (
    await fx.sql`select source_item_id from memory_evidence where memory_id = ${memoryId} order by created_at`
  ).map((row) => row.source_item_id);
/** The loop.merge events of one source, oldest first, with their whole detail. */
const merges = async (sourceId: string) =>
  (
    await fx.sql`
      select resource_id, detail::text as raw from audit_events
      where workspace_id = ${fx.kenso} and action = 'loop.merge' and detail->>'sourceId' = ${sourceId}
      order by seq`
  ).map((row) => ({ resourceId: row.resource_id, detail: JSON.parse(row.raw) }));
/** Live by the rule every loop task selects memories with (targets, drafts, clusters, the first pass). */
const isLive = async (id: string) =>
  (
    await fx.sql`select 1 from memories m where m.id = ${id}
      and m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now())`
  ).length === 1;
const chunksOf = async (id: string) =>
  (
    await fx.sql`select count(*)::int as n from chunks where owner_kind = 'memory' and owner_id = ${id}`
  )[0]?.n;

describe('corrects: the statement made later stays live', () => {
  it("a candidate whose session took place after the memory's source supersedes it, though the memory was saved later; the event says the new one stayed", async () => {
    // The memory was saved just now, from a session ten days old: its time is the session's.
    const old = await memoryAt('Umbrella renews in July.', axisVector(200), {
      occurredAt: ago(10),
    });
    fx.vectors.set('Umbrella renews in August, not July.', axisVector(200, 0.3));
    const { sourceId, calls } = await learn(['Umbrella renews in August, not July.'], {
      merge: [corrects(old)],
      occurredAt: ago(2),
    });
    expect(calls).toHaveLength(1);
    const fresh = (await bySource(sourceId))[0] as MemoryRow;
    expect(fresh).toMatchObject({
      status: 'unreviewed',
      valid_to: null,
      supersedes_id: old,
      kind: 'correction',
    });
    expect(await memory(old)).toMatchObject({ status: 'retired' });
    expect((await memory(old)).valid_to).not.toBeNull();
    expect(await merges(sourceId)).toEqual([
      {
        resourceId: fresh.id,
        detail: { decision: 'corrects', sourceId, kept: 'new', memoryId: old },
      },
    ]);
    expect(fx.sent.map((job) => job.data.ownerId)).toEqual([fresh.id, old]);
  });

  it("a candidate whose session took place before the memory's is saved already retired with its quote; the memory is untouched", async () => {
    const kept = await memoryAt('Initech renews in May.', axisVector(210), { occurredAt: ago(1) });
    const keptBefore = await memory(kept);
    const keptQuotes = await evidenceOf(kept);
    fx.vectors.set('Initech renews in April.', axisVector(210, 0.3));
    // Captured now, after the memory, but it took place five days ago.
    const { sourceId, extractionId, calls } = await learn(['Initech renews in April.'], {
      merge: [corrects(kept)],
      occurredAt: ago(5),
    });
    expect(calls).toHaveLength(1);

    const late = (await bySource(sourceId))[0] as MemoryRow;
    expect(late).toMatchObject({
      status: 'retired',
      supersedes_id: null,
      kind: 'correction',
      folder_node_id: fx.folderId,
      owner_principal_id: null,
    });
    expect(late.valid_to).not.toBeNull();
    expect(String(late.valid_to)).toBe(String(late.valid_from));
    expect(await evidenceOf(late.id)).toEqual([sourceId]);

    expect(await memory(kept)).toEqual(keptBefore);
    expect(await evidenceOf(kept)).toEqual(keptQuotes);
    expect(await merges(sourceId)).toEqual([
      {
        resourceId: late.id,
        detail: { decision: 'corrects', sourceId, kept: 'existing', memoryId: kept },
      },
    ]);
    expect(fx.sent).toEqual([]); // nothing to chunk: the candidate never was live
    expect(
      await fx.one<{ state: string }>(
        sql`select state from extractions where id = ${extractionId}`,
      ),
    ).toEqual({ state: 'done' });

    // Never live, so no target, no neighbour and no search: the chunk job leaves it without chunks.
    expect(await isLive(late.id)).toBe(false);
    await fx.index({ kind: 'memory', id: late.id });
    expect(await chunksOf(late.id)).toBe(0);
  });

  it('a tie on tier and time keeps the candidate live, retires the memory and links the two as contradicting', async () => {
    const at = ago(3);
    const old = await memoryAt('Soylent ships on Mondays.', axisVector(220), { occurredAt: at });
    fx.vectors.set('Soylent ships on Tuesdays, not Mondays.', axisVector(220, 0.3));
    const { sourceId } = await learn(['Soylent ships on Tuesdays, not Mondays.'], {
      merge: [corrects(old)],
      occurredAt: at,
    });
    const fresh = (await bySource(sourceId))[0] as MemoryRow;
    expect(fresh).toMatchObject({ status: 'unreviewed', valid_to: null, supersedes_id: old });
    expect(await memory(old)).toMatchObject({ status: 'retired' });
    const links = await fx.sql`
      select memory_id, other_id, type, created_by from memory_links
      where memory_id in (${old}, ${fresh.id}) or other_id in (${old}, ${fresh.id})`;
    const [first, second] = [old, fresh.id].sort();
    expect(links).toEqual([
      { memory_id: first, other_id: second, type: 'contradicts', created_by: await fx.agentId() },
    ]);
    const linked = await fx.sql`
      select resource_id, detail::text as raw from audit_events
      where workspace_id = ${fx.kenso} and action = 'memory.link' and resource_id = ${fresh.id}`;
    expect(linked.map((row) => JSON.parse(row.raw))).toEqual([
      { otherId: old, type: 'contradicts' },
    ]);
    // The loop.merge event keeps its shape: the candidate stayed.
    expect((await merges(sourceId)).map((event) => event.detail)).toEqual([
      { decision: 'corrects', sourceId, kept: 'new', memoryId: old },
    ]);
  });

  it("the memory's time is its newest source: a quote from a later session makes it newer than the candidate", async () => {
    const kept = await memoryAt('Hooli has 40 seats.', axisVector(230), { occurredAt: ago(9) });
    await quoteFrom(kept, ago(1));
    fx.vectors.set('Hooli has 35 seats, not 40.', axisVector(230, 0.3));
    // Newer than the memory's first source (nine days), older than its last (one day).
    const { sourceId } = await learn(['Hooli has 35 seats, not 40.'], {
      merge: [corrects(kept)],
      occurredAt: ago(4),
    });
    expect((await bySource(sourceId))[0]).toMatchObject({ status: 'retired' });
    expect(await memory(kept)).toMatchObject({ status: 'unreviewed', valid_to: null });
  });

  it('an occurred_at after the capture counts as the capture time', async () => {
    const kept = await memoryAt('Vandelay pays in dollars.', axisVector(240));
    fx.vectors.set('Vandelay pays in euros, not dollars.', axisVector(240, 0.3));
    // Captured an hour before the memory's source, claiming a date a year ahead.
    const { sourceId } = await learn(['Vandelay pays in euros, not dollars.'], {
      merge: [corrects(kept)],
      occurredAt: ago(-365),
      createdAt: ago(1 / 24),
    });
    expect((await bySource(sourceId))[0]).toMatchObject({ status: 'retired' });
    expect(await memory(kept)).toMatchObject({ status: 'unreviewed', valid_to: null });
  });
});

describe("a memory a person or an agent saved, on the candidate's tier", () => {
  it('counts from when it was saved: a session after that retires it, one before it does not', async () => {
    const older = await remembered('Globex pays by card.', axisVector(250), 3, 3);
    fx.vectors.set('Globex pays by invoice now, not card.', axisVector(250, 0.3));
    const newer = await learn(['Globex pays by invoice now, not card.'], {
      merge: [corrects(older)],
      occurredAt: ago(1),
    });
    expect((await bySource(newer.sourceId))[0]).toMatchObject({
      status: 'unreviewed',
      supersedes_id: older,
    });
    expect(await memory(older)).toMatchObject({ status: 'retired' });

    const recent = await remembered('Stark renews in June.', axisVector(251), 1, 3);
    fx.vectors.set('Stark renews in July, not June.', axisVector(251, 0.3));
    const late = await learn(['Stark renews in July, not June.'], {
      merge: [corrects(recent)],
      occurredAt: ago(3),
    });
    expect((await bySource(late.sourceId))[0]).toMatchObject({
      status: 'retired',
      supersedes_id: null,
    });
    expect(await memory(recent)).toMatchObject({
      status: 'unreviewed',
      valid_to: null,
      kind: null,
    });
  });

  it('is not made older by a quote from an older session', async () => {
    const saved = await remembered('Wayne has 12 seats.', axisVector(260), 0, 3);
    await quoteFrom(saved, ago(10));
    fx.vectors.set('Wayne has 15 seats, not 12.', axisVector(260, 0.3));
    const { sourceId } = await learn(['Wayne has 15 seats, not 12.'], {
      merge: [corrects(saved)],
      occurredAt: ago(5),
    });
    expect((await bySource(sourceId))[0]).toMatchObject({ status: 'retired' });
    expect(await memory(saved)).toMatchObject({ status: 'unreviewed', valid_to: null });
  });
});

describe('decisions that stick', () => {
  it('an accepted memory is never retired by an older session, and is retired by a newer one', async () => {
    const accepted = await memoryAt('Pied Piper renews in March.', axisVector(270), {
      occurredAt: ago(2),
    });
    await fx.sql`update memories set status = 'accepted' where id = ${accepted}`;
    fx.vectors.set('Pied Piper renews in February, not March.', axisVector(270, 0.3));
    const older = await learn(['Pied Piper renews in February, not March.'], {
      merge: [corrects(accepted)],
      occurredAt: ago(4),
    });
    expect((await bySource(older.sourceId))[0]).toMatchObject({ status: 'retired' });
    expect(await memory(accepted)).toMatchObject({ status: 'accepted', valid_to: null });

    fx.vectors.set('Pied Piper renews in April, not March.', axisVector(270, 0.2));
    const newer = await learn(['Pied Piper renews in April, not March.'], {
      merge: [corrects(accepted)],
    });
    expect((await bySource(newer.sourceId))[0]).toMatchObject({
      status: 'unreviewed',
      supersedes_id: accepted,
    });
    expect(await memory(accepted)).toMatchObject({ status: 'retired' });
  });

  it('two older candidates of one window that correct the same memory are both saved retired, and the memory stays live', async () => {
    const kept = await memoryAt('Initrode is in Austin.', axisVector(280));
    const texts = ['Initrode is in Dallas, not Austin.', 'Initrode moved to Dallas from Austin.'];
    fx.vectors.set(texts[0] as string, axisVector(280, 0.3));
    fx.vectors.set(texts[1] as string, axisVector(280, 0.2));
    const { sourceId, calls } = await learn(texts, {
      merge: [corrects(kept), corrects(kept)],
      occurredAt: ago(1),
    });
    expect(calls).toHaveLength(2);
    const saved = await bySource(sourceId);
    expect(saved.map((row) => row.status)).toEqual(['retired', 'retired']);
    expect(await memory(kept)).toMatchObject({ status: 'unreviewed', valid_to: null });
    expect((await merges(sourceId)).map((event) => event.detail.kept)).toEqual([
      'existing',
      'existing',
    ]);
  });

  it('in a private place the older statement stays private: its owner reads it retired, an admin and another member get not_found', async () => {
    const mine = { folderId: null, owner: fx.a };
    const kept = await memoryAt('Lee prefers calls.', axisVector(290), {
      where: mine,
      occurredAt: ago(1),
    });
    fx.vectors.set('Lee prefers email, not calls.', axisVector(290, 0.3));
    const { sourceId } = await learn(['Lee prefers email, not calls.'], {
      where: mine,
      merge: [corrects(kept)],
      occurredAt: ago(3),
    });
    const late = (await bySource(sourceId))[0] as MemoryRow;
    expect(late).toMatchObject({
      status: 'retired',
      folder_node_id: null,
      owner_principal_id: fx.a,
    });
    const read = await getMemory(fx.ctx, fx.asA, { id: late.id });
    expect(read).toMatchObject({ visibility: 'private', status: 'retired', supersedesId: null });
    expect(read.validTo).not.toBeNull();
    for (const caller of [fx.asAdmin, fx.asB]) {
      await expect(getMemory(fx.ctx, caller, { id: late.id })).rejects.toThrow(
        expect.objectContaining({ code: 'not_found' }),
      );
    }
    expect(await memory(kept)).toMatchObject({ status: 'unreviewed', valid_to: null });
  });
});

describe('the ladder decides before time', () => {
  it("a person's own save (tier 1) stays live against a newer conversation; the candidate is saved retired", async () => {
    const saved = await remembered('Massive Dynamic renews in May.', axisVector(600), 5);
    fx.vectors.set('Massive Dynamic renews in June, not May.', axisVector(600, 0.3));
    const { sourceId } = await learn(['Massive Dynamic renews in June, not May.'], {
      merge: [corrects(saved)],
      occurredAt: ago(1),
    });
    expect((await bySource(sourceId))[0]).toMatchObject({ status: 'retired', supersedes_id: null });
    expect(await memory(saved)).toMatchObject({ status: 'unreviewed', valid_to: null });
    expect((await merges(sourceId)).map((event) => event.detail.kept)).toEqual(['existing']);
  });

  it("an agent's save (tier 4) is retired by an older conversation (tier 3), and keeps its status in prior_status", async () => {
    const saved = await remembered('Cyberdyne has 80 seats.', axisVector(610), 0, 4);
    await fx.sql`update memories set status = 'accepted' where id = ${saved}`;
    fx.vectors.set('Cyberdyne has 60 seats, not 80.', axisVector(610, 0.3));
    const { sourceId } = await learn(['Cyberdyne has 60 seats, not 80.'], {
      merge: [corrects(saved)],
      occurredAt: ago(6),
    });
    expect((await bySource(sourceId))[0]).toMatchObject({
      status: 'unreviewed',
      valid_to: null,
      supersedes_id: saved,
    });
    const [row] = await fx.sql`select status, prior_status from memories where id = ${saved}`;
    expect(row).toEqual({ status: 'retired', prior_status: 'accepted' });
    expect(
      await fx.sql`select 1 from memory_links where memory_id = ${saved} or other_id = ${saved}`,
    ).toHaveLength(0);
  });

  it('a candidate with no stored tier counts as a conversation (3)', async () => {
    // A memory at tier 2 (tool output): a tier 3 candidate made later still loses.
    const kept = await memoryAt('Oscorp ships from Newark.', axisVector(620), {
      occurredAt: ago(8),
      tier: 2,
    });
    fx.vectors.set('Oscorp ships from Boston, not Newark.', axisVector(620, 0.3));
    const { sourceId } = await learn(['Oscorp ships from Boston, not Newark.'], {
      merge: [corrects(kept)],
      occurredAt: ago(1),
    });
    expect((await bySource(sourceId))[0]).toMatchObject({ status: 'retired' });
    expect(await memory(kept)).toMatchObject({ status: 'unreviewed', valid_to: null });
  });

  it('a saved memory that has a kind is still saved: its saving time counts, an older quote does not make it older', async () => {
    const saved = await remembered('Aperture has 20 seats.', axisVector(630), 0, 3);
    await fx.sql`update memories set kind = 'decision' where id = ${saved}`;
    await quoteFrom(saved, ago(10));
    fx.vectors.set('Aperture has 25 seats, not 20.', axisVector(630, 0.3));
    const { sourceId } = await learn(['Aperture has 25 seats, not 20.'], {
      merge: [corrects(saved)],
      occurredAt: ago(5),
    });
    expect((await bySource(sourceId))[0]).toMatchObject({ status: 'retired' });
    expect(await memory(saved)).toMatchObject({
      status: 'unreviewed',
      valid_to: null,
      kind: 'decision',
    });
  });
});
