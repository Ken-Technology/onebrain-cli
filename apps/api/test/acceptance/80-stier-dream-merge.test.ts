import { closeDb, createDb, type Db } from '@onebrain/db';
import { fakeEmbedding, type LoopDeps, providerFor } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mergeDuplicates } from '../../../../packages/domain/src/dream/steps/merge.ts';
import { setEmbedding } from '../../../../packages/domain/test/loop/helpers.ts';
import { getEmbedder } from '../../../worker/src/embed.ts';
import { rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

// startStack attaches to the built image's API and worker when this is set. The step runs here with
// the stack's own key store and settings, which only a stack in this process has (as 31-loop-chain).
const onImage = Boolean(process.env.ONEBRAIN_ACCEPTANCE_API_URL);

const FIRST = 'Acme pays its invoices within 30 days.';
const SECOND = 'Acme pays invoices in 30 days.';

describe.skipIf(onImage)('the dream pass merges near-duplicates inside a folder', () => {
  let stack: Stack;
  let loopDb: Db;
  let deps: LoopDeps;
  let a = '';
  let workspaceId = '';
  let folderNodeId = '';
  let first = '';
  let second = '';
  let runId = '';

  beforeAll(async () => {
    stack = await startStack();
    const ctx = stack.ctx;
    if (!ctx) throw new Error('this test needs the stack in this process');
    const tokens = await setupKenso(stack);
    a = tokens.a;
    const on = await runCli(
      stack,
      ['admin', 'loop', 'on', '--endpoint', 'fake', '--mode', 'direct', '--cap', '500'],
      { token: tokens.admin },
    );
    if (on.code !== 0) throw new Error(`loop on: ${on.stderr}`);
    await stack.runJobs();
    workspaceId = (await stack.adminSql`select id from workspaces where slug = 'kenso'`)[0]?.id;
    folderNodeId = (
      await stack.adminSql`select id from nodes where workspace_id = ${workspaceId} and path = 'clients/acme'`
    )[0]?.id;
    // The worker's loop side, in this process (apps/worker/src/loop.ts getLoopDeps).
    loopDb = createDb(stack.loopUrl, { max: 1 });
    deps = {
      db: loopDb,
      keys: ctx.keys,
      env: ctx.env,
      queue: {
        send: async () => 'job',
        insert: async () => null,
      } as unknown as LoopDeps['queue'],
      embedder: async () => getEmbedder(ctx.env),
      provider: (endpoint, key) => providerFor(endpoint, key, { allowPrivate: true }),
      now: () => new Date(),
    };

    // Two saves of one fact by a@test; the second set to tier 4 by hand, as an agent's would be.
    first = (await rest(stack, a).post('memories', { text: FIRST, folder: 'clients/acme' })).body
      .id;
    second = (await rest(stack, a).post('memories', { text: SECOND, folder: 'clients/acme' })).body
      .id;
    await stack.adminSql`update memories set source_tier = 4 where id = ${second}`;
    await stack.runJobs(); // chunks them
    for (const id of [first, second]) {
      await setEmbedding(stack.adminSql, workspaceId, { kind: 'memory', id }, fakeEmbedding(FIRST));
    }
    runId = (
      await stack.adminSql`
        insert into dream_runs (workspace_id, folder_node_id, state, started_at)
        values (${workspaceId}, ${folderNodeId}, 'running', now())
        returning id`
    )[0]?.id;
  }, 120_000);
  afterAll(async () => {
    if (loopDb) await closeDb(loopDb);
    await stack?.stop();
  });

  const run = () => ({ id: runId, workspaceId, folderNodeId, ownerPrincipalId: null });

  it("keeps the person's save, retires the tier 4 twin into it, and records one merge", async () => {
    const verifies = async () =>
      (
        await stack.adminSql`
          select count(*)::int as n from model_usage
          where workspace_id = ${workspaceId} and job_kind = 'verify'`
      )[0]?.n as number;
    const verifiedBefore = await verifies();
    // The merge answer (second, the newer, is offered first), then the verifier's yes to the
    // statement that stays (`fake` is calibrated).
    await stack.model.script([
      { answer: { decision: 'same', memoryId: first } },
      { answer: { supported: true, confidence: 0.9, reason: 'quoted' } },
    ]);
    expect(await mergeDuplicates(deps, run())).toBe(1);
    expect((await rest(stack, a).get(`memories/${first}`)).body).toMatchObject({
      validTo: null,
      supersedesId: second,
    });
    const gone = await rest(stack, a).get(`memories/${second}`);
    expect(gone.body.status).toBe('retired');
    const [event] = await stack.adminSql`
      select detail from audit_events where action = 'memory.merge' and resource_id = ${second}`;
    expect(event?.detail).toEqual({ runId, into: first });
    const [usage] = await stack.adminSql`
      select count(*)::int as n from model_usage where workspace_id = ${workspaceId} and job_kind = 'dream'`;
    expect(usage?.n).toBe(1);
    expect(await verifies()).toBe(verifiedBefore + 1);
  });

  it('a second run of the step finds nothing left to merge and calls no model', async () => {
    const before = (await stack.model.calls()).length;
    expect(await mergeDuplicates(deps, run())).toBe(0);
    expect((await stack.model.calls()).length).toBe(before);
  });
});
