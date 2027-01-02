// A revoked key stops the loop (task 17): every loop transaction checks the key in withLoop, and no
// job of the workspace runs, queues or calls a model again. The tests share one fixture and run in
// order: the second revokes its key for good.
import type { ModelProvider } from '@onebrain/core';
import { LoopNotReady, withLoop } from '@onebrain/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runBatches } from '../../src/loop/batches.ts';
import { applyExtraction, prepareExtraction, runExtraction } from '../../src/loop/extract.ts';
import { loadLoopState } from '../../src/loop/guard.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { runLoopJob } from '../../src/loop/run.ts';
import { loopTick } from '../../src/loop/tick.ts';
import type { CallMeta, LoopDeps } from '../../src/types.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';

const QUOTE = 'we agreed the Acme renewal moves from March to April';
const SESSION = [
  'user: Any news on Acme?',
  `assistant: Yes, ${QUOTE}.`,
  'user: Good, note it.',
].join('\n');
const ANSWER = {
  items: [{ text: 'The Acme renewal moved from March to April.', quote: QUOTE, kind: 'fact' }],
};
const META: CallMeta = {
  endpoint: 'fake',
  model: 'fake-model',
  usage: { inputTokens: 20, cachedTokens: 0, outputTokens: 10 },
  batch: false,
};

let fx: LoopFixture;
let deps: LoopDeps;
let extractionId = '';
// The fixture's fake, with every batch poll recorded: a revoked workspace's batch is never polled.
const polls: string[] = [];

beforeAll(async () => {
  fx = await loopFixture();
  const fake = fx.provider;
  const watched: ModelProvider = {
    capabilities: fake.capabilities,
    complete: (request, schema) => fake.complete(request, schema),
    submitBatch: (jobs) => fake.submitBatch(jobs),
    batchResults: (id) => {
      polls.push(id);
      return fake.batchResults(id);
    },
  };
  deps = { ...fx.deps, provider: () => watched };
});
afterAll(() => fx?.close());

/** What revoke_workspace_key (sql/41-lifecycle.sql) does, without an admin caller. */
const revoke = (workspaceId: string) =>
  fx.sql`update workspace_keys set state = 'revoked', wrapped_key = decode('', 'hex')
    where workspace_id = ${workspaceId}`;

/** Rows of kenso in the loop tables it writes, its memories, and its batches' states. */
const kensoRows = async () =>
  (
    await fx.sql`select
      (select count(*)::int from extractions where workspace_id = ${fx.kenso}) as extractions,
      (select count(*)::int from memory_evidence where workspace_id = ${fx.kenso}) as evidence,
      (select count(*)::int from memories where workspace_id = ${fx.kenso}) as memories,
      (select count(*)::int from model_usage where workspace_id = ${fx.kenso}) as usage,
      (select string_agg(state, ',' order by created_at) from loop_batches
        where workspace_id = ${fx.kenso}) as "batchStates"`
  )[0];

describe('a revoked key and the loop', () => {
  it('holds the workspace key for share in every loop transaction that is not read only, so a revoke waits for it', async () => {
    const outcome = await withLoop(deps.db, fx.kenso, () =>
      fx.sql
        .begin(async (tx) => {
          await tx`set local lock_timeout = '200ms'`;
          await tx`update workspace_keys set state = 'revoked' where workspace_id = ${fx.kenso}`;
        })
        .then(
          () => 'revoked',
          (error: { code?: string }) => error.code ?? 'error',
        ),
    );
    expect(outcome).toBe('55P03'); // lock_not_available: the revoke waited for the loop's transaction
    const [key] = await fx.sql`select state from workspace_keys where workspace_id = ${fx.kenso}`;
    expect(key?.state).toBe('active');
  });

  it('takes no key lock in a read-only transaction, which writes and decrypts nothing: a revoke does not wait for it (DEV-17157)', async () => {
    const outcome = await withLoop(
      deps.db,
      fx.kenso,
      () =>
        fx.sql
          .begin(async (tx) => {
            await tx`set local lock_timeout = '200ms'`;
            await tx`update workspace_keys set state = 'revoked' where workspace_id = ${fx.kenso}`;
            throw new Error('roll back'); // the revoke went through; the tests below revoke for real
          })
          .then(
            () => 'committed',
            (error: { code?: string; message?: string }) => error.code ?? error.message ?? 'error',
          ),
      { readOnly: true },
    );
    expect(outcome).toBe('roll back');
    const [key] = await fx.sql`select state from workspace_keys where workspace_id = ${fx.kenso}`;
    expect(key?.state).toBe('active');
  });

  it('writes nothing from an extraction whose model call returns after the revoke', async () => {
    const sourceId = await fx.addSource(SESSION);
    await fx.addSource('user: Acme asks for a discount on the renewal.'); // waits for a tick
    const [row] = await fx.sql`insert into extractions (workspace_id, source_item_id)
      values (${fx.kenso}, ${sourceId}) returning id`;
    extractionId = row?.id;
    // The job's first transaction ran and the call went out; then the key is revoked.
    expect(await prepareExtraction(deps, extractionId)).not.toBeNull();
    const extraction = async () =>
      (
        await fx.sql`select state, attempts, candidates_enc is null as empty
          from extractions where id = ${extractionId}`
      )[0];
    const before = await extraction();
    const rowsBefore = await kensoRows();
    await revoke(fx.kenso);

    await expect(applyExtraction(deps, extractionId, ANSWER, META)).rejects.toBeInstanceOf(
      LoopNotReady,
    );
    expect(await extraction()).toEqual(before);
    expect(await kensoRows()).toEqual(rowsBefore);
  });

  it('refuses every loop transaction of the workspace once its key is revoked, before it runs', async () => {
    let ran = false;
    const refused = await withLoop(deps.db, fx.kenso, async () => {
      ran = true;
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(LoopNotReady);
    // Told apart from a missing agent, and its message holds the workspace id and nothing else.
    expect(refused).toMatchObject({
      reason: 'key_not_active',
      message: `Workspace ${fx.kenso} has no active key`,
    });
    // A read-only one sees the committed revoke the same way, without the lock (DEV-17157).
    const read = await withLoop(
      deps.db,
      fx.kenso,
      async () => {
        ran = true;
      },
      { readOnly: true },
    ).catch((error: unknown) => error);
    expect(read).toBeInstanceOf(LoopNotReady);
    expect(read).toMatchObject({ reason: 'key_not_active' });
    expect(ran).toBe(false);
  });

  it('runs no loop job, queues nothing, polls no batch and calls no model for the workspace after the revoke', async () => {
    // A batch the provider still holds, in batch mode, and the second session, which no tick has seen.
    await fx.sql`update loop_settings set mode = 'batch' where workspace_id = ${fx.kenso}`;
    await fx.sql`insert into loop_batches (workspace_id, provider_batch_id, endpoint, kind, items)
      values (${fx.kenso}, 'batch-revoked', 'fake', 'extract',
              ${JSON.stringify([{ customId: extractionId, kind: 'extract', extractionId }])}::jsonb)`;
    const before = await kensoRows();
    fx.sent.length = 0;

    // Null, and not reported as a missing agent: the tick names those in a warning.
    let noAgent = 0;
    expect(await loadLoopState(deps, fx.kenso, { onNoAgent: () => noAgent++ })).toBeNull();
    expect(noAgent).toBe(0);
    await loopTick(deps);
    await runExtraction(deps, { workspaceId: fx.kenso, extractionId });
    await mergeExtraction(deps, { workspaceId: fx.kenso, extractionId });
    await runBatches(deps);
    await runLoopJob(deps, { workspaceId: fx.kenso });
    await runLoopJob(deps, { workspaceId: fx.kenso, sourcesSince: '2020-01-01' });

    expect(fx.provider.calls).toHaveLength(0);
    expect(polls).toEqual([]);
    expect(fx.sent).toEqual([]);
    expect(await kensoRows()).toEqual(before);
  });
});
