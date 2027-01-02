import { randomUUID } from 'node:crypto';
import { type Caller, withLoop, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { decryptField } from '../../src/crypto/index.ts';
import { pgErrorCode } from '../../src/errors.ts';
import { deleteSearchData } from '../../src/lifecycle/revoke.ts';
import { runExtraction } from '../../src/loop/extract.ts';
import { isForgotten } from '../../src/loop/forgotten.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { forget } from '../../src/memories/forget.ts';
import { getMemory } from '../../src/memories/get.ts';
import { remember } from '../../src/memories/remember.ts';
import type { FakeStep } from '../../src/models/fake.ts';
import type { LoopDeps } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from './helpers.ts';

let fx: LoopFixture;
let asAgent: Caller; // an agent key of a@test
let globex = ''; // a second open folder, clients/globex

type Where = { folderId?: string | null; owner?: string };
type Place = { folderNodeId: string | null; ownerPrincipalId: string | null };

beforeAll(async () => {
  fx = await loopFixture();
  const [agent] = await fx.sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a-claude', ${fx.kenso}, 'user', ${fx.a}) returning id`;
  asAgent = testCaller({
    principalId: agent?.id as string,
    kind: 'agent',
    displayName: 'a-claude',
    email: null,
    workspaceId: fx.kenso,
    workspaceSlug: 'kenso',
    role: 'editor',
    ownerPrincipalId: fx.a,
    actsAs: fx.a,
  });
  const [clients] = await fx.sql`
    select id from nodes where workspace_id = ${fx.kenso} and path = 'clients'`;
  const [folder] = await fx.sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                       visibility, access, write_policy)
    values (${fx.kenso}, ${clients?.id}, 'folder', 'globex', 'clients/globex',
            ${`{${clients?.id}}`}::uuid[], ${fx.adminId}, 'workspace', 'open', 'inherit')
    returning id`;
  globex = folder?.id as string;
});
afterAll(() => fx?.close());
beforeEach(() => {
  fx.sent.length = 0;
  fx.provider.calls.length = 0;
  fx.provider.script([]);
  fx.vectors.clear();
});

const literal = (vector: number[]) => `[${vector.join(',')}]`;

/** A memory `by` (a@test) saved through remember in clients/acme, or privately, chunked, with the embedding `vector`. */
async function remembered(
  text: string,
  vector: number[],
  options: { private?: boolean; by?: Caller } = {},
): Promise<string> {
  const { memory } = await remember(
    fx.ctx,
    options.by ?? fx.asA,
    options.private ? { text } : { text, folder: 'clients/acme' },
  );
  await fx.index({ kind: 'memory', id: memory.id });
  await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: memory.id }, vector);
  return memory.id;
}

/** remembered(), then core's forget by `who` (a@test), then the chunk job a forget queues. */
async function forgotten(
  text: string,
  vector: number[],
  options: { private?: boolean; who?: Caller } = {},
): Promise<string> {
  const id = await remembered(text, vector, options);
  await forget(fx.ctx, options.who ?? fx.asA, { id, reason: 'Not true any more' });
  await fx.index({ kind: 'memory', id });
  return id;
}

/** A retired memory of the workspace `other` with a forgotten vector, both written as the owner. */
async function forgottenInOther(): Promise<string> {
  const [memory] = await fx.sql`
    insert into memories (workspace_id, owner_principal_id, text_enc, status, valid_to,
                          author_principal_id, dedupe_key)
    values (${fx.other}, ${fx.a}, '\\x00', 'retired', now(), ${fx.a}, ${randomUUID()})
    returning id, owner_principal_id, dedupe_key`;
  await fx.sql`
    insert into forgotten_memories (workspace_id, memory_id, model_id, embedding, owner_principal_id, dedupe_key)
    values (${fx.other}, ${memory?.id}, 'fake', ${literal(axisVector(580))}::halfvec(1024),
            ${memory?.owner_principal_id}, ${memory?.dedupe_key})`;
  return memory?.id as string;
}

/**
 * A session in `where` (clients/acme unless told otherwise) whose extraction keeps `texts` (each
 * its own quote, kind fact), then the merge job. Answers the model calls the merge made.
 */
async function learn(
  texts: string[],
  options: { where?: Where; merge?: FakeStep[]; deps?: LoopDeps } = {},
) {
  const items = texts.map((text) => ({ text, quote: text, kind: 'fact' }));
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
  const before = fx.provider.calls.length;
  await mergeExtraction(options.deps ?? fx.deps, { workspaceId: fx.kenso, extractionId: id });
  return { sourceId, extractionId: id, calls: fx.provider.calls.slice(before) };
}

const fromSource = async (sourceId: string) =>
  (await fx.sql`select id from memories where source_item_id = ${sourceId}`).map(
    (row) => row.id as string,
  );
/** The model ids of what was kept of a memory. */
const kept = async (memoryId: string) =>
  (
    await fx.sql`select model_id from forgotten_memories where memory_id = ${memoryId} order by model_id`
  ).map((row) => row.model_id as string);
const drops = async (sourceId: string) =>
  (
    await fx.sql`
      select detail::text as raw from audit_events
      where action = 'loop.merge.drop' and resource_id = ${sourceId} order by seq`
  ).map((row) => JSON.parse(row.raw as string));
const extractionRow = (id: string) =>
  fx.one<{ state: string; empty: boolean }>(
    sql`select state, candidates_enc is null as empty from extractions where id = ${id}`,
  );
const codeOf = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
    return 'ok';
  } catch (error) {
    return pgErrorCode(error) ?? String(error);
  }
};

describe('what a forget keeps', () => {
  it("a person's forget keeps the memory's vector with its model and time, and its text encrypted for the kept row, after the chunk job dropped the memory's chunk", async () => {
    const text = 'Hooli pays its invoices by cheque only.';
    const id = await forgotten(text, axisVector(300));
    expect(await kept(id)).toEqual(['fake']);
    const [row] = await fx.sql`
      select f.id, f.text_enc, f.created_at > now() - interval '5 minutes' as recent,
             (f.embedding <=> ${literal(axisVector(300))}::halfvec(1024)) < 0.001 as same
      from forgotten_memories f where f.memory_id = ${id}`;
    expect(row?.same).toBe(true);
    // The drizzle-wrapped client answers timestamps as text, so the time is checked in SQL.
    expect(row?.recent).toBe(true);
    // Task 164: the forget outlives the memory's row with its text.
    expect(
      await fx.admin.transaction((tx) =>
        decryptField(
          tx,
          fx.ctx,
          fx.kenso,
          'forgotten_memories.text_enc',
          row?.id as string,
          row?.text_enc as Buffer,
        ),
      ),
    ).toBe(text);
    const [chunks] = await fx.sql`
      select count(*)::int as n from chunks where owner_kind = 'memory' and owner_id = ${id}`;
    expect(chunks?.n).toBe(0);
    const columns = await fx.sql`
      select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'forgotten_memories'
      order by ordinal_position`;
    expect(columns.map((column) => column.column_name)).toEqual([
      'id',
      'workspace_id',
      'memory_id',
      'model_id',
      'embedding',
      'created_at',
      // Copied from the memory at the forget, so the forget outlives its row (loop task 45).
      'folder_node_id',
      'owner_principal_id',
      'dedupe_key',
      // The memory's text, encrypted for the kept row (task 164).
      'text_enc',
      // Who may know of the forget: the memory's own keys (DEV-32611).
      'access_keys',
    ]);
  });

  it("the loop's corrects and any other retire by the loop agent keep nothing; an agent key's forget keeps the vector like a person's (D16)", async () => {
    // corrects: an agent saved the memory ten days ago (tier 4), so the newer session candidate
    // (tier 3) retires it, with or without task 18's ladder.
    const old = await remembered('Initech renews in May.', axisVector(310), { by: asAgent });
    await fx.sql`update memories set created_at = now() - interval '10 days' where id = ${old}`;
    const fix = 'Initech renews in June, not May.';
    fx.vectors.set(fix, axisVector(310, 0.3));
    await learn([fix], { merge: [{ answer: { decision: 'corrects', memoryId: old } }] });
    const after = await fx.one<{ status: string }>(
      sql`select status from memories where id = ${old}`,
    );
    expect(after.status).toBe('retired');
    // The statement 28's corrects runs, as the loop agent (a deleted source deletes its orphans).
    const orphan = await remembered('Initech pays its invoices net 30.', axisVector(320));
    await withLoop(fx.deps.db, fx.kenso, (tx) =>
      tx.execute(
        sql`update memories set status = 'retired', valid_to = now() where id = ${orphan}`,
      ),
    );
    for (const id of [old, orphan]) expect(await kept(id), id).toEqual([]);
    // An agent key acting for a@test.
    const byAgent = await forgotten('Initech prefers calls on Tuesdays.', axisVector(330), {
      who: asAgent,
    });
    expect(await kept(byAgent)).toEqual(['fake']);
  });

  it('a forget of an archived memory keeps the vector, and the loop then drops a candidate close to it (I16)', async () => {
    const id = await remembered('Initech hosts everything on AWS.', axisVector(340));
    await fx.sql`update memories set status = 'archived', archived_at = now() where id = ${id}`;
    await forget(fx.ctx, asAgent, { id, reason: 'Not true any more' });
    await fx.index({ kind: 'memory', id });
    expect(await kept(id)).toEqual(['fake']);
    const dropped = await withLoop(fx.deps.db, fx.kenso, (tx) =>
      isForgotten(
        tx,
        fx.deps,
        fx.kenso,
        { folderNodeId: fx.folderId, ownerPrincipalId: null },
        { vector: axisVector(340, 0.3), modelId: 'fake' },
      ),
    );
    expect(dropped).toBe(true);
  });

  it('a person who cannot see the memory gets 404 from forget, and nothing is kept', async () => {
    const id = await remembered('Tyrell renews in October.', axisVector(540), { private: true });
    await expect(forget(fx.ctx, fx.asB, { id, reason: 'Not mine' })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(await kept(id)).toEqual([]);
  });
});

describe('merge drops a candidate close to what a person forgot', () => {
  it("a candidate at or above the merge floor to what a person forgot in its place is dropped before any neighbour or model call; the window's other candidate is saved; loop.merge.drop counts one", async () => {
    await forgotten('Globex pays its invoices by bank transfer only.', axisVector(400));
    // A live memory near it too: without the drop the candidate would cost a merge call.
    await remembered('Globex sends its invoices on the first of the month.', axisVector(400, 0.5));
    const again = 'Globex only ever settles invoices by wire transfer.';
    const news = 'Globex moved its head office to Lisbon this year.';
    fx.vectors.set(again, axisVector(400, 0.3)); // cosine 0.958 with the forgotten vector
    fx.vectors.set(news, axisVector(410));
    const { sourceId, extractionId, calls } = await learn([again, news]);
    expect(calls).toEqual([]);
    const saved = await fromSource(sourceId);
    expect(saved).toHaveLength(1);
    expect((await getMemory(fx.ctx, fx.asA, { id: saved[0] as string })).text).toBe(news);
    expect(await drops(sourceId)).toEqual([{ extractionId, droppedForgotten: 1 }]);
    expect(await extractionRow(extractionId)).toEqual({ state: 'done', empty: true });
  });

  it('a candidate under the floor is saved as usual, with no loop.merge.drop event', async () => {
    await forgotten('Soylent ships on Mondays only.', axisVector(420));
    const text = 'Soylent hired a new head of procurement.';
    fx.vectors.set(text, axisVector(420, 1)); // cosine 0.707, under FORGET_SIMILARITY
    const { sourceId } = await learn([text]);
    expect(await fromSource(sourceId)).toHaveLength(1);
    expect(await drops(sourceId)).toEqual([]);
  });

  it("a forget counts in its own place only: not in another folder, not in a private place, and a person's private forget neither for another person nor for a shared folder", async () => {
    await forgotten('Umbrella renews every March.', axisVector(440)); // clients/acme
    await forgotten('Umbrella owes us a reference call.', axisVector(450), { private: true }); // a@test's
    const elsewhere: { text: string; vector: number[]; where: Where }[] = [
      {
        text: 'Umbrella renews each year in March.',
        vector: axisVector(440, 0.3),
        where: { folderId: globex },
      },
      {
        text: 'Umbrella renews in March every year.',
        vector: axisVector(440, 0.3),
        where: { folderId: null, owner: fx.a },
      },
      {
        text: 'Umbrella still owes us a reference call.',
        vector: axisVector(450, 0.3),
        where: { folderId: null, owner: fx.b },
      },
      { text: 'Umbrella promised us a reference call.', vector: axisVector(450, 0.3), where: {} },
    ];
    for (const item of elsewhere) {
      fx.vectors.set(item.text, item.vector);
      const { sourceId } = await learn([item.text], { where: item.where });
      expect(await fromSource(sourceId), item.text).toHaveLength(1);
      expect(await drops(sourceId), item.text).toEqual([]);
    }
    // In its own place each forget drops.
    const own: { text: string; vector: number[]; where: Where }[] = [
      { text: 'Umbrella renews in March.', vector: axisVector(440, 0.2), where: {} },
      {
        text: 'Umbrella has owed us a reference call for weeks.',
        vector: axisVector(450, 0.2),
        where: { folderId: null, owner: fx.a },
      },
    ];
    for (const item of own) {
      fx.vectors.set(item.text, item.vector);
      const { sourceId } = await learn([item.text], { where: item.where });
      expect(await fromSource(sourceId), item.text).toEqual([]);
      expect(await drops(sourceId), item.text).toHaveLength(1);
    }
  });

  it('isForgotten compares under the same embedding model only, at FORGET_SIMILARITY and by the same facts, whatever the merge floor', async () => {
    await forgotten('Hooli renews on the first of June.', axisVector(500));
    const acme: Place = { folderNodeId: fx.folderId, ownerPrincipalId: null };
    const reworded = "Hooli's renewal falls on the first of June.";
    const ask = (
      vector: number[],
      text: string | undefined,
      options: { modelId?: string; place?: Place; deps?: LoopDeps } = {},
    ) =>
      withLoop(fx.deps.db, fx.kenso, (tx) =>
        isForgotten(
          tx,
          options.deps ?? fx.deps,
          fx.kenso,
          options.place ?? acme,
          { vector, modelId: options.modelId ?? 'fake' },
          text,
        ),
      );
    expect(await ask(axisVector(500), reworded)).toBe(true);
    expect(await ask(axisVector(500, 0.5), reworded)).toBe(true); // 0.894
    expect(await ask(axisVector(500, 0.85), reworded)).toBe(true); // 0.762
    expect(await ask(axisVector(500, 1), reworded)).toBe(false); // 0.707
    expect(await ask(axisVector(500, 0.3), 'Hooli renews on the first of July.')).toBe(false); // 0.958
    expect(await ask(axisVector(500), reworded, { modelId: 'other-model' })).toBe(false);
    expect(
      await ask(axisVector(500), reworded, {
        place: { folderNodeId: globex, ownerPrincipalId: null },
      }),
    ).toBe(false);
    expect(
      await ask(axisVector(500), reworded, {
        place: { folderNodeId: null, ownerPrincipalId: fx.a },
      }),
    ).toBe(false);
    const strict = { ...fx.deps, env: { ...fx.deps.env, LOOP_THRESHOLDS: { mergeFloor: 0.95 } } };
    expect(await ask(axisVector(500, 0.5), reworded, { deps: strict })).toBe(true); // 0.894
    // With no text to compare, only the same statement: a vector at FORGOTTEN_VECTOR_ONLY or more.
    expect(await ask(axisVector(500, 0.3), undefined)).toBe(true); // 0.958
    expect(await ask(axisVector(500, 0.5), undefined)).toBe(false); // 0.894
  });

  // Task 164: before, a forget whose memory's row was gone compared the vector alone, at
  // FORGOTTEN_VECTOR_ONLY: a rewording under it was learned again, a correction over it dropped.
  it("a forget whose memory's row is gone compares the facts of the text it kept, as when the row is there", async () => {
    const id = await forgotten('Hooli pays its invoices within 45 days.', axisVector(750));
    await fx.sql`delete from memories where id = ${id}`; // as a deleted source takes it
    const acme: Place = { folderNodeId: fx.folderId, ownerPrincipalId: null };
    const ask = (vector: number[], text: string) =>
      withLoop(fx.deps.db, fx.kenso, (tx) =>
        isForgotten(tx, fx.deps, fx.kenso, acme, { vector, modelId: 'fake' }, text),
      );
    expect(await ask(axisVector(750, 0.5), 'Hooli settles its invoices within 45 days.')).toBe(
      true,
    ); // 0.894, the same facts
    expect(await ask(axisVector(750, 0.3), 'Hooli pays its invoices within 30 days.')).toBe(false); // 0.958, another number
  });

  it('a session that states a correction of the forgotten statement is kept, however close (task 82)', async () => {
    await forgotten('Massive Dynamic pays net 90.', axisVector(620));
    const correction = 'Massive Dynamic pays net 30.';
    fx.vectors.set(correction, axisVector(620, 0.65)); // cosine 0.839, as on the local model
    const { sourceId } = await learn([correction]);
    expect(await fromSource(sourceId)).toHaveLength(1);
    expect(await drops(sourceId)).toEqual([]);
  });

  it('a session that rewords the forgotten statement under DEDUPE_SIMILARITY, with the same facts, is dropped (task 82)', async () => {
    await forgotten('Stark Industries pays its invoices within 45 days.', axisVector(640));
    const reworded = 'Stark Industries settles invoices within 45 days.';
    fx.vectors.set(reworded, axisVector(640, 0.78)); // cosine 0.789, as on the local model
    const { sourceId, extractionId } = await learn([reworded]);
    expect(await fromSource(sourceId)).toEqual([]);
    expect(await drops(sourceId)).toEqual([{ extractionId, droppedForgotten: 1 }]);
  });

  it('a forget made before the chunk job ran keeps only its key, and a session in the same words is dropped (task 82)', async () => {
    const text = 'Wayne Enterprises renews every November.';
    const { memory } = await remember(fx.ctx, fx.asA, { text, folder: 'clients/acme' });
    await forget(fx.ctx, fx.asA, { id: memory.id, reason: 'Not true any more' });
    expect(
      await fx.sql`select model_id, embedding is null as keyless from forgotten_memories where memory_id = ${memory.id}`,
    ).toEqual([{ model_id: '', keyless: true }]);
    const again = 'Wayne  enterprises renews every November.';
    fx.vectors.set(again, axisVector(660));
    const { sourceId, extractionId } = await learn([again]);
    expect(await fromSource(sourceId)).toEqual([]);
    expect(await drops(sourceId)).toEqual([{ extractionId, droppedForgotten: 1 }]);
  });

  // S-tier task 111: a repeat is labelled with no forget check. Saved after its live memory was
  // forgotten, it would put the forgotten dedupe key live again and end the forget everywhere.
  it('a repeat whose live memory a person forgot before the apply is dropped, not saved again', async () => {
    const text = 'Initech moved its office to Austin.';
    const id = await remembered(text, axisVector(680));
    const other = 'Initech hired a new office manager.';
    fx.vectors.set(other, axisVector(690));
    // The repeat needs no embedding; the next candidate's is when the person forgets the memory.
    const forgetting: LoopDeps = {
      ...fx.deps,
      embedder: async (workspaceId) => {
        const embedder = await fx.deps.embedder(workspaceId);
        return {
          ...embedder,
          embed: async (said, kind) => {
            if (said === other) await forget(fx.ctx, fx.asA, { id, reason: 'They did not move' });
            return embedder.embed(said, kind);
          },
        };
      },
    };
    const { sourceId, extractionId } = await learn([text, other], { deps: forgetting });

    const saved = await fromSource(sourceId);
    expect(saved).toHaveLength(1);
    expect((await getMemory(fx.ctx, fx.asA, { id: saved[0] as string })).text).toBe(other);
    expect(await drops(sourceId)).toEqual([{ extractionId, droppedForgotten: 1 }]);
    const place = { folderNodeId: fx.folderId, ownerPrincipalId: null };
    const stillForgotten = await withLoop(fx.deps.db, fx.kenso, (tx) =>
      isForgotten(tx, fx.deps, fx.kenso, place, null, text),
    );
    expect(stillForgotten).toBe(true);
  });

  // S-tier task 111: a candidate labelled `same` against a memory forgotten before the apply finds
  // no live memory there and falls through to `different`. Checked by its key alone, a reworded one
  // would be saved live, restating what the person forgot; its vector catches it.
  it('a reworded candidate labelled same against a memory a person forgot before the apply is dropped', async () => {
    const said = 'Northwind Traders pays its suppliers within 60 days.';
    const id = await remembered(said, axisVector(710));
    const reworded = 'Northwind Traders settles supplier invoices within 60 days.';
    fx.vectors.set(reworded, axisVector(710, 0.5)); // cosine 0.894
    const other = 'Northwind Traders opened a warehouse in Leeds.';
    fx.vectors.set(other, axisVector(730));
    // The reworded candidate is labelled first; the person forgets the memory as the next is embedded.
    const forgetting: LoopDeps = {
      ...fx.deps,
      embedder: async (workspaceId) => {
        const embedder = await fx.deps.embedder(workspaceId);
        return {
          ...embedder,
          embed: async (text, kind) => {
            if (text === other) await forget(fx.ctx, fx.asA, { id, reason: 'They pay in 30 days' });
            return embedder.embed(text, kind);
          },
        };
      },
    };
    const { sourceId, extractionId, calls } = await learn([reworded, other], {
      deps: forgetting,
      merge: [{ answer: { decision: 'same', memoryId: id } }],
    });

    expect(calls).toHaveLength(1);
    const saved = await fromSource(sourceId);
    expect(saved).toHaveLength(1);
    expect((await getMemory(fx.ctx, fx.asA, { id: saved[0] as string })).text).toBe(other);
    expect(await drops(sourceId)).toEqual([{ extractionId, droppedForgotten: 1 }]);
  });

  it('while the workspace re-embeds, a forgotten vector of the old model is not compared and nothing is dropped', async () => {
    const id = await forgotten('Vandelay imports latex only.', axisVector(470));
    await fx.sql`update forgotten_memories set model_id = 'old-model' where memory_id = ${id}`;
    const text = 'Vandelay imports nothing but latex.';
    fx.vectors.set(text, axisVector(470, 0.3));
    const { sourceId } = await learn([text]);
    expect(await fromSource(sourceId)).toHaveLength(1);
    expect(await drops(sourceId)).toEqual([]);
  });
});

describe('taking it back', () => {
  it("a person's remember saves the forgotten text again and is never blocked, and a later rephrasing then merges with it instead of being dropped", async () => {
    const text = 'Stark pays every invoice within 14 days.';
    const old = await forgotten(text, axisVector(520));
    // A person's own save is tier 1: never refused for a forget. This fixture's ctx embeds
    // nothing, so remember compares no vector here; the same text is live again by its key.
    const back = await remember(fx.ctx, fx.asA, { text, folder: 'clients/acme' });
    expect(back.created).toBe(true);
    expect(back.memory.id).not.toBe(old);
    const reworded = await remember(fx.ctx, fx.asA, {
      text: 'Stark settles its bills inside a fortnight.',
      folder: 'clients/acme',
    });
    expect(reworded.created).toBe(true);
    // The same text is live again in its place, so the forget no longer counts.
    await fx.index({ kind: 'memory', id: back.memory.id });
    await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: back.memory.id }, axisVector(520));
    // The same facts (sameFacts): "two weeks" for "14 days" would make the judge's same a corrects.
    const again = 'Stark always pays within 14 days.';
    fx.vectors.set(again, axisVector(520, 0.3));
    const { sourceId, calls } = await learn([again], {
      merge: [{ answer: { decision: 'same', memoryId: back.memory.id } }],
    });
    expect(calls).toHaveLength(1);
    expect(await fromSource(sourceId)).toEqual([]);
    const quotes = await fx.sql`
      select source_item_id from memory_evidence where memory_id = ${back.memory.id}`;
    expect(quotes.map((row) => row.source_item_id)).toEqual([sourceId]);
    expect(await drops(sourceId)).toEqual([]);
  });
});

describe('who reads and deletes a forgotten vector', () => {
  it('the API role and the worker role hold no privilege on forgotten_memories, and the API role is refused a read', async () => {
    const granted = await fx.sql`
      select r.role, p.privilege
      from unnest(array['onebrain_app', 'onebrain_worker']) as r(role)
      cross join unnest(array['select', 'insert', 'update', 'delete', 'truncate']) as p(privilege)
      where has_table_privilege(r.role, 'forgotten_memories', p.privilege)`;
    expect(granted.map((row) => `${row.role} ${row.privilege}`)).toEqual([]);
    expect(
      await codeOf(() =>
        withPrincipal(fx.ctx.db, fx.asAdmin, (tx) =>
          tx.execute(sql`select id from forgotten_memories`),
        ),
      ),
    ).toBe('42501');
  });

  it("the loop role reads its own workspace's forgotten vectors only, and writes or deletes none", async () => {
    await forgotten('Cyberdyne pays upfront.', axisVector(560));
    await forgottenInOther();
    const seen = await withLoop(fx.deps.db, fx.kenso, (tx) =>
      tx.execute<{ workspace_id: string }>(sql`select workspace_id from forgotten_memories`),
    );
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen.map((row) => row.workspace_id))).toEqual(new Set([fx.kenso]));
    const asLoop = (statement: SQL) =>
      codeOf(() => withLoop(fx.deps.db, fx.kenso, (tx) => tx.execute(statement)));
    expect(
      await asLoop(sql`insert into forgotten_memories (workspace_id, memory_id, model_id, embedding)
        select workspace_id, memory_id, 'copy', embedding from forgotten_memories limit 1`),
    ).toBe('42501');
    expect(await asLoop(sql`update forgotten_memories set model_id = 'changed'`)).toBe('42501');
    expect(await asLoop(sql`delete from forgotten_memories`)).toBe('42501');
  });

  // Task 164: a forget keeps its text, and the purge of its deleted folder deletes the folder's text.
  it('deleting a folder for good (the purge) deletes the forgets kept in it, and no other', async () => {
    const [clients] = await fx.sql`
      select id from nodes where workspace_id = ${fx.kenso} and path = 'clients'`;
    const [folder] = await fx.sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                         visibility, access, write_policy)
      values (${fx.kenso}, ${clients?.id}, 'folder', 'vandelay', 'clients/vandelay',
              ${`{${clients?.id}}`}::uuid[], ${fx.adminId}, 'workspace', 'open', 'inherit')
      returning id`;
    const there = randomUUID();
    await fx.sql`
      insert into forgotten_memories
        (workspace_id, memory_id, model_id, embedding, folder_node_id, dedupe_key, text_enc)
      values (${fx.kenso}, ${there}, 'fake', ${literal(axisVector(770))}::halfvec(1024),
              ${folder?.id}, ${randomUUID()}, '\\x00')`;
    const here = await forgotten('Vandelay ships from Newark.', axisVector(780)); // clients/acme

    await fx.sql`delete from nodes where id = ${folder?.id}`; // as purge_deleted does

    expect(await kept(there)).toEqual([]);
    expect(await kept(here)).toEqual(['fake']);
  });

  // Last in the file: it revokes the key of the workspace `other`.
  it("a revoked key's purge deletes the workspace's forgotten vectors, and no other workspace's", async () => {
    const theirs = await forgottenInOther();
    const ours = await forgotten('Cyberdyne ships from Sacramento.', axisVector(600));
    expect(await kept(theirs)).toEqual(['fake']);
    await fx.sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.other}`;
    // The key-revoke job's function; delete_loop_data (76-loop-lifecycle.sql) runs inside it.
    // loopFixture() returns no worker pool, so this runs as the owner: that the worker may call
    // delete_loop_data is revoke-delete.test.ts's test, which must keep passing (Step 6).
    await deleteSearchData(fx.admin, fx.other);
    expect(await kept(theirs)).toEqual([]);
    expect(await kept(ours)).toEqual(['fake']);
  });
});
