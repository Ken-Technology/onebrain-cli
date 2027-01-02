// S-tier task 146: every forget blocks reworded statements under the workspace's current model. A
// forget that kept only another model's vector (the workspace switched models before task 127
// shipped) and one kept with no vector (its chunk job had not run) get a vector of the current
// model from the retired memory's text, a batch at a time, from the sweep (catchUpForgotten).
import { log } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { catchUpForgotten } from '../../src/embeddings/reembed.ts';
import { RefusedInputError } from '../../src/embeddings/remote.ts';
import { DomainError } from '../../src/errors.ts';
import { forget } from '../../src/memories/forget.ts';
import { remember } from '../../src/memories/remember.ts';
import type { Embedder, WorkerDeps } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from '../loop/helpers.ts';

const OLD_MODEL = 'old-model';
let fx: LoopFixture;
let asAgent: Caller; // an agent key of a@test
let worker: WorkerDeps;
/** What the current model ('fake', the local one: no settings row) gives each text. */
const fresh = new Map<string, number[]>();
const refusing = new Set<string>();
let calls = 0;
const local: Embedder = {
  modelId: 'fake',
  embed: async (text) => {
    calls += 1;
    if (refusing.has(text)) throw new RefusedInputError(400);
    return fresh.get(text) ?? axisVector(1000);
  },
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
beforeEach(() => {
  calls = 0;
});

/**
 * `text` saved by a@test in clients/acme and forgotten by a@test. With `vector`, its chunk job ran
 * and its forget kept that vector, relabelled as OLD_MODEL's: the workspace used OLD_MODEL then and
 * switched to the local model before the re-embed embedded forgotten memories. Without, the forget
 * came before the chunk job and kept the dedupe key alone.
 */
async function forgotten(text: string, vector?: number[]): Promise<string> {
  const { memory } = await remember(fx.ctx, fx.asA, { text, folder: 'clients/acme' });
  if (vector) {
    await fx.index({ kind: 'memory', id: memory.id });
    await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: memory.id }, vector);
  }
  await forget(fx.ctx, fx.asA, { id: memory.id, reason: 'Not true any more' });
  await fx.index({ kind: 'memory', id: memory.id }); // the forget's chunk job drops the chunk
  if (vector) {
    await fx.sql`update forgotten_memories set model_id = ${OLD_MODEL} where memory_id = ${memory.id}`;
  }
  return memory.id;
}
const kept = async (memoryId: string) =>
  (
    await fx.sql`
      select model_id, embedding is not null as vector from forgotten_memories
       where memory_id = ${memoryId} order by model_id`
  ).map((row) => [row.model_id as string, row.vector as boolean]);
/** An agent's save of `text` in clients/acme, its vector `vector` under the local model. */
const agentSaves = (text: string, vector: number[]) =>
  remember({ ...fx.ctx, embed: async () => ({ embedding: vector, modelId: 'fake' }) }, asAgent, {
    text,
    folder: 'clients/acme',
  });

it('re-embeds a forget that kept another model vector, and then an agent rewording it gets 409 forgotten', async () => {
  const saved = 'Hooli pays its invoices by cheque only.';
  const id = await forgotten(saved, axisVector(600));
  fresh.set(saved, axisVector(700));

  expect(await catchUpForgotten(worker, local)).toEqual({ embedded: 1, skipped: 0 });
  expect(await kept(id)).toEqual([['fake', true]]);
  const attempt = agentSaves('Hooli only settles its invoices by cheque.', axisVector(700, 0.3));
  await expect(attempt).rejects.toBeInstanceOf(DomainError);
  await expect(attempt).rejects.toMatchObject({ code: 'forgotten', extra: { forgottenId: id } });
});

it('gives a forget kept with no vector one under the current model, and then it blocks a rewording', async () => {
  const saved = 'Globex renews its contract every April.';
  const id = await forgotten(saved);
  expect(await kept(id)).toEqual([['', false]]);
  fresh.set(saved, axisVector(740));

  expect(await catchUpForgotten(worker, local)).toEqual({ embedded: 1, skipped: 0 });
  expect(await kept(id)).toEqual([['fake', true]]);
  await expect(
    agentSaves('Every April, Globex renews its contract.', axisVector(740, 0.3)),
  ).rejects.toMatchObject({ code: 'forgotten', extra: { forgottenId: id } });
});

it('embeds a forget whose memory row is gone from the text it kept, skips and counts one whose forget kept no text, and a second run makes no embedder call', async () => {
  const renewal = 'Initech renews every March.';
  const gone = await forgotten(renewal, axisVector(640));
  // A forget kept before forgets kept their text.
  const textless = await forgotten('Initech pays within 30 days.', axisVector(660));
  await fx.sql`update forgotten_memories set text_enc = null where memory_id = ${textless}`;
  // A deleted source or the purge of a deleted folder takes the memory's row and its text: the
  // sweep still visits for the text the first forget kept (task 189).
  await fx.sql`delete from memories where id in (${gone}, ${textless})`;
  fresh.set(renewal, axisVector(760));
  const warned = vi.spyOn(log, 'warn');
  try {
    expect(await catchUpForgotten(worker, local)).toEqual({ embedded: 1, skipped: 1 });
    expect(warned).toHaveBeenCalledWith(
      'Forgotten memories whose forget kept no text keep only their old vector',
      { workspaceId: fx.kenso, modelId: 'fake', count: 1, memoryIds: [textless] },
    );
  } finally {
    warned.mockRestore();
  }
  expect(await kept(gone)).toEqual([['fake', true]]);
  expect(await kept(textless)).toEqual([[OLD_MODEL, true]]);
  expect(calls).toBe(1);
  await expect(
    agentSaves('Every March, Initech renews.', axisVector(760, 0.3)),
  ).rejects.toMatchObject({ code: 'forgotten', extra: { forgottenId: gone } });

  calls = 0;
  expect(await catchUpForgotten(worker, local)).toEqual({ embedded: 0, skipped: 0 });
  expect(calls).toBe(0);
});

it('marks a forget kept with no vector that the endpoint refuses, once it has embedded here, so no later run sends it again', async () => {
  const saved = 'Umbrella signs only on Fridays.';
  const id = await forgotten(saved);
  refusing.add(saved);
  // No vector of this model in the workspace yet: the refusal may be the endpoint's own trouble.
  await fx.sql`delete from chunk_embeddings where workspace_id = ${fx.kenso}`;
  // Each visit counts the refused forget and the one above whose forget kept no text.
  expect(await catchUpForgotten(worker, local)).toEqual({ embedded: 0, skipped: 2 });
  expect(await kept(id)).toEqual([['', false]]);
  expect(calls).toBe(1);

  // A live memory's chunk job stores a vector of the model: the endpoint embeds here.
  const { memory } = await remember(fx.ctx, fx.asA, {
    text: 'Umbrella has a new office in Leeds.',
    folder: 'clients/acme',
  });
  await fx.index({ kind: 'memory', id: memory.id });
  calls = 0;
  expect(await catchUpForgotten(worker, local)).toEqual({ embedded: 0, skipped: 2 });
  expect(await kept(id)).toEqual([['fake', false]]);
  expect(calls).toBe(1);

  calls = 0;
  expect(await catchUpForgotten(worker, local)).toEqual({ embedded: 0, skipped: 0 });
  expect(calls).toBe(0);
});

it('leaves a workspace that re-embeds to its re-embed', async () => {
  const saved = 'Stark buys in bulk every quarter.';
  const id = await forgotten(saved);
  await fx.sql`
    insert into embedding_settings (workspace_id, provider, endpoint, model, model_id, reindexing)
    values (${fx.kenso}, 'local', null, null, 'fake', true)`;
  try {
    expect(await catchUpForgotten(worker, local)).toEqual({ embedded: 0, skipped: 0 });
    expect(await kept(id)).toEqual([['', false]]);
    expect(calls).toBe(0);
  } finally {
    await fx.sql`delete from embedding_settings where workspace_id = ${fx.kenso}`;
  }
});
