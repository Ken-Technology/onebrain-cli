// S-tier task 127 (I5): a model switch keeps every forget. The re-embed embeds each forgotten
// memory again with the new model from its retired text, or the text its forget kept once its row
// is gone (task 189), so remember's check and the loop's still compare a statement with it; only a
// forget kept before forgets kept their text, whose row is gone, keeps its old vector alone.
import { log } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { reembedWorkspace } from '../../src/embeddings/reembed.ts';
import { DomainError } from '../../src/errors.ts';
import { runExtraction } from '../../src/loop/extract.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { forget } from '../../src/memories/forget.ts';
import { remember } from '../../src/memories/remember.ts';
import type { Embedder, LoopDeps, WorkerDeps } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from '../loop/helpers.ts';

const NEW_MODEL = 'new-model';
let fx: LoopFixture;
let asAgent: Caller; // an agent key of a@test
let worker: WorkerDeps;
/** What the new model gives each text; anything else lands on an axis no test uses. */
const fresh = new Map<string, number[]>();
const embedder: Embedder = {
  modelId: NEW_MODEL,
  embed: async (text) => fresh.get(text) ?? axisVector(1000),
};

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
  worker = { db: fx.database.connect('worker'), keys: fx.keys, env: fx.deps.env };
});
afterAll(() => fx?.close());

/** `text` saved by a@test in clients/acme, chunked with `vector` under the old model, then forgotten by a@test. */
async function forgotten(text: string, vector: number[]): Promise<string> {
  const { memory } = await remember(fx.ctx, fx.asA, { text, folder: 'clients/acme' });
  await fx.index({ kind: 'memory', id: memory.id });
  await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: memory.id }, vector);
  await forget(fx.ctx, fx.asA, { id: memory.id, reason: 'Not true any more' });
  await fx.index({ kind: 'memory', id: memory.id }); // the forget's chunk job drops the chunk
  return memory.id;
}
const keptModels = async (memoryId: string) =>
  (
    await fx.sql`select model_id from forgotten_memories where memory_id = ${memoryId} order by model_id`
  ).map((row) => row.model_id as string);

it('after a model switch and the re-embed, a forgotten fact is still refused by remember as an agent and dropped by the extract path, also once its row is gone; one whose forget kept no text keeps its old vector and is counted', async () => {
  const saved = 'Hooli pays its invoices by cheque only.';
  const learned = 'Globex pays its invoices by bank transfer only.';
  const refused = await forgotten(saved, axisVector(600));
  const dropped = await forgotten(learned, axisVector(620));
  const renewal = 'Initech renews its contract every March.';
  const gone = await forgotten(renewal, axisVector(640));
  // A forget kept before forgets kept their text.
  const textless = await forgotten('Umbrella pays a 2% late fee.', axisVector(660));
  await fx.sql`update forgotten_memories set text_enc = null where memory_id = ${textless}`;
  // A deleted source or the purge of a deleted folder takes the memory's row and its text.
  await fx.sql`delete from memories where id in (${gone}, ${textless})`;
  fresh.set(saved, axisVector(700));
  fresh.set(learned, axisVector(720));
  fresh.set(renewal, axisVector(740));

  // The admin switches the workspace to another model: the re-embed starts.
  await fx.sql`
    insert into embedding_settings (workspace_id, provider, endpoint, model, model_id, reindexing)
    values (${fx.kenso}, 'remote', 'https://203.0.113.10/v1', 'other', ${NEW_MODEL}, true)`;
  const warned = vi.spyOn(log, 'warn');
  try {
    expect(await reembedWorkspace(worker, embedder, fx.kenso, Date.now() + 60_000)).toMatchObject({
      done: true,
    });
    expect(warned).toHaveBeenCalledWith(
      'Forgotten memories whose forget kept no text keep only their old vector',
      { workspaceId: fx.kenso, modelId: NEW_MODEL, count: 1, memoryIds: [textless] },
    );
  } finally {
    warned.mockRestore();
  }
  expect(await keptModels(refused)).toEqual([NEW_MODEL]);
  expect(await keptModels(dropped)).toEqual([NEW_MODEL]);
  expect(await keptModels(gone)).toEqual([NEW_MODEL]);
  expect(await keptModels(textless)).toEqual(['fake']);

  // remember, as an agent, embeds the save with the new model.
  const ctx = {
    ...fx.ctx,
    embed: async () => ({ embedding: axisVector(700, 0.3), modelId: NEW_MODEL }),
  };
  const attempt = remember(ctx, asAgent, {
    text: 'Hooli only settles its invoices by cheque.',
    folder: 'clients/acme',
  });
  await expect(attempt).rejects.toBeInstanceOf(DomainError);
  await expect(attempt).rejects.toMatchObject({
    code: 'forgotten',
    extra: { forgottenId: refused },
  });

  // A forget whose memory's row is gone: re-embedded from the text it kept, it still refuses.
  const renewed = remember(
    { ...fx.ctx, embed: async () => ({ embedding: axisVector(740, 0.3), modelId: NEW_MODEL }) },
    asAgent,
    { text: 'Initech renews the contract each March.', folder: 'clients/acme' },
  );
  await expect(renewed).rejects.toMatchObject({ code: 'forgotten', extra: { forgottenId: gone } });

  // The extract path: a session says it again in other words, and merge drops it.
  const again = 'Globex only ever settles invoices by wire transfer.';
  fresh.set(again, axisVector(720, 0.3)); // cosine 0.958 with the re-embedded forgotten vector
  const sourceId = await fx.addSource(`user: any news?\nassistant: ${again}`);
  await queueExtractions(fx.deps, await fx.state());
  const { id: extractionId } = await fx.one<{ id: string }>(
    sql`select id from extractions where source_item_id = ${sourceId}`,
  );
  fx.provider.script([{ answer: { items: [{ text: again, quote: again, kind: 'fact' }] } }]);
  await runExtraction(fx.deps, { workspaceId: fx.kenso, extractionId });
  const deps: LoopDeps = { ...fx.deps, embedder: async () => embedder };
  await mergeExtraction(deps, { workspaceId: fx.kenso, extractionId });
  expect(await fx.sql`select id from memories where source_item_id = ${sourceId}`).toHaveLength(0);
  const drops = await fx.sql`
    select detail::text as raw from audit_events
    where action = 'loop.merge.drop' and resource_id = ${sourceId}`;
  expect(drops.map((row) => JSON.parse(row.raw as string))).toEqual([
    { extractionId, droppedForgotten: 1 },
  ]);
});
