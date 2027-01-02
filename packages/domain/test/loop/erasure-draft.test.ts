// S-tier task 200 (D28): a loop draft read the file before an erasure's file pass masked it, so the
// text the model wrote may copy the term back. Every loop write of a proposal (createLoopImprovement)
// and every loop apply (applyGated) checks the terms of the erasures not yet ended, as the dream
// time step does (holdsErasedTerm, loop/erasure-terms.ts). S-tier task 204: an erasure that ends
// between the draft's read and its write took its term with it, so the write refuses a draft read
// before any erasure that ended since (erasureEndedSince).
import { randomUUID } from 'node:crypto';
import { withLoop, withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

// The gate stands in as a stub: the draft's proposal keeps the status it was created with, and this
// file applies it itself.
vi.mock('../../src/loop/gate.ts', () => ({ gateImprovement: vi.fn(async () => 'skipped') }));

import { decryptField, encryptField } from '../../src/crypto/index.ts';
import { eraseFromFiles } from '../../src/erasure/files.ts';
import { applyGated } from '../../src/loop/propose/direct.ts';
import { applyDraft, runDraft } from '../../src/loop/propose/draft.ts';
import type { DraftJob, LoopDeps } from '../../src/types.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';
import { addFile, addMemory, addTarget } from './propose-helpers.ts';

const TERM = 'Dana Whitlock';
const META = {
  endpoint: 'fake',
  model: 'fake-model',
  usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
  batch: false,
};
/** What the model answered from the file as it read before the erasure: its new text names TERM. */
const ANSWER = {
  change: true,
  title: 'Renewal moves to April',
  why: 'The sessions say the renewal moved to April.',
  edits: [
    {
      op: 'replace',
      find: 'Renewal is in March.',
      with: `Renewal is in April, as ${TERM} confirmed.`,
      memories: [1],
    },
  ],
};

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture();
});
afterAll(() => fx?.close());

/** A file in clients/acme that names TERM, a memory waiting on it, and the tick's job. */
async function scene(name: string) {
  const nodeId = await addFile(
    fx,
    `clients/acme/${name}.md`,
    `# Acme\nOur contact is ${TERM}.\nRenewal is in March.\n`,
  );
  const memory = await addMemory(fx, `${name}: the renewal moved to April`);
  await addTarget(fx, memory, nodeId);
  const job: DraftJob = {
    workspaceId: fx.kenso,
    kind: 'edit',
    nodeId,
    privateTo: null,
    memoryIds: [memory],
  };
  return { nodeId, job };
}
/** An erasure of TERM an admin asked for, its job running and not ended. */
async function erasure(): Promise<string> {
  const id = randomUUID();
  const termEnc = await fx.admin.transaction(async (tx) =>
    Buffer.from(await encryptField(tx, fx.ctx, fx.kenso, 'erasures.term_enc', id, TERM)),
  );
  await fx.admin.execute(sql`
    insert into erasures (id, workspace_id, requested_by, term_kind, term_enc, state)
    values (${id}, ${fx.kenso}, ${fx.adminId}, 'name', ${termEnc}, 'running')`);
  return id;
}
const filePass = (erasureId: string) =>
  eraseFromFiles({ db: fx.worker, keys: fx.keys, env: fx.deps.env }, fx.kenso, erasureId, TERM);
/** A short erasure of TERM: its file pass, then its end as runErasure ends it, the term gone. */
async function eraseAndEnd(): Promise<void> {
  const erasureId = await erasure();
  await filePass(erasureId);
  await withWorkspaceWorker(fx.worker, fx.kenso, (tx) =>
    tx.execute(sql`select finish_erasure(${erasureId}::uuid, 'done', '{}'::jsonb)`),
  );
}
/** Applies each open proposal on the node, as the gate would once nothing refuses it. */
async function applyOpen(job: DraftJob): Promise<void> {
  const open = await fx.sql`
    select id from improvements where node_id = ${job.nodeId} and status in ('pending', 'deferred')`;
  for (const row of open) {
    await withLoop(fx.deps.db, fx.kenso, (tx, agentId) =>
      applyGated(tx, fx.deps, agentId, row.id as string, job.memoryIds),
    );
  }
}
/** Every text of the file and of its proposals, decrypted. */
async function textsOf(nodeId: string): Promise<string[]> {
  return fx.admin.transaction(async (tx) => {
    const texts: string[] = [];
    const versions = await tx.execute<{ id: string; body_enc: Buffer }>(
      sql`select id, body_enc from file_versions where node_id = ${nodeId}`,
    );
    for (const row of versions) {
      texts.push(
        await decryptField(tx, fx.ctx, fx.kenso, 'file_versions.body_enc', row.id, row.body_enc),
      );
    }
    const proposals = await tx.execute<{
      id: string;
      title_enc: Buffer;
      why_enc: Buffer;
      new_body_enc: Buffer;
    }>(
      sql`select id, title_enc, why_enc, new_body_enc from improvements where node_id = ${nodeId}`,
    );
    for (const row of proposals) {
      for (const [column, bytes] of [
        ['title_enc', row.title_enc],
        ['why_enc', row.why_enc],
        ['new_body_enc', row.new_body_enc],
      ] as const) {
        texts.push(
          await decryptField(tx, fx.ctx, fx.kenso, `improvements.${column}`, row.id, bytes),
        );
      }
    }
    return texts;
  });
}

it("a draft computed before the erasure's file pass does not write the term back; it is drafted again", async () => {
  const { nodeId, job } = await scene('draft');
  const erasureId = await erasure();
  await filePass(erasureId);
  expect((await textsOf(nodeId)).some((text) => text.includes(TERM))).toBe(false);

  await expect(applyDraft(fx.deps, job, ANSWER, META)).rejects.toMatchObject({ code: 'conflict' });
  expect((await textsOf(nodeId)).some((text) => text.includes(TERM))).toBe(false);
  // Nothing of the draft is kept: its memory still waits, so the next tick drafts it again.
  expect(await fx.sql`select state from memory_targets where node_id = ${nodeId}`).toEqual([
    { state: 'waiting' },
  ]);
  await fx.admin.execute(
    sql`update erasures set state = 'done', term_enc = null where id = ${erasureId}`,
  );
});

it('a proposal the erasure has not masked yet is not applied; once masked it is', async () => {
  const { nodeId, job } = await scene('apply');
  await applyDraft(fx.deps, job, ANSWER, META); // before the erasure: a deferred proposal
  const [proposal] = await fx.sql`select id, status from improvements where node_id = ${nodeId}`;
  expect(proposal?.status).toBe('deferred');
  const erasureId = await erasure();

  const apply = () =>
    withLoop(fx.deps.db, fx.kenso, (tx, agentId) =>
      applyGated(tx, fx.deps, agentId, proposal?.id as string, job.memoryIds),
    );
  expect(await apply()).toEqual({ applied: false, reason: 'erasure' });
  await filePass(erasureId);
  expect(await apply()).toMatchObject({ applied: true });
  expect((await textsOf(nodeId)).some((text) => text.includes(TERM))).toBe(false);
  await fx.admin.execute(
    sql`update erasures set state = 'done', term_enc = null where id = ${erasureId}`,
  );
});

it('a direct draft whose model call outlives a short erasure does not write the term back (task 204)', async () => {
  const { nodeId, job } = await scene('direct');
  fx.provider.script([{ answer: ANSWER }]);
  const complete = fx.provider.complete.bind(fx.provider);
  // The model read the file as it was, naming TERM; the erasure runs and ends while it answers.
  const during: LoopDeps = {
    ...fx.deps,
    provider: () => ({
      ...fx.provider,
      complete: async (request, schema) => {
        await eraseAndEnd();
        return complete(request, schema);
      },
    }),
  };
  await expect(runDraft(during, job)).rejects.toMatchObject({ code: 'conflict' });
  await applyOpen(job);
  expect((await textsOf(nodeId)).some((text) => text.includes(TERM))).toBe(false);
  // Nothing of the draft is kept: its memory still waits, so the job is drafted again.
  expect(await fx.sql`select state from memory_targets where node_id = ${nodeId}`).toEqual([
    { state: 'waiting' },
  ]);
});
