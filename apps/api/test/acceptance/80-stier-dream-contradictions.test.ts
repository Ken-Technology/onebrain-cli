import { closeDb, createDb, type Db } from '@onebrain/db';
import { fakeEmbedding, type LoopDeps, providerFor } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { settleContradictions } from '../../../../packages/domain/src/dream/steps/contradictions.ts';
import { setEmbedding } from '../../../../packages/domain/test/loop/helpers.ts';
import { getEmbedder } from '../../../worker/src/embed.ts';
import { rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

// startStack attaches to the built image's API and worker when this is set. This file calls the
// dream step in this process on the stack's keys (stack.ctx), which the image does not share, so
// it runs in process only (pnpm test), as 31-loop-chain's in-process steps do.
const onImage = Boolean(process.env.ONEBRAIN_ACCEPTANCE_API_URL);

const THIRTY = 'Pricing is $30 monthly.';
const TWENTY_FIVE = 'Pricing is $25 monthly.';

describe.skipIf(onImage)('5. two saves meet the ladder in the dream pass', () => {
  let stack: Stack;
  let loopDb: Db;
  let deps: LoopDeps;
  let a = '';
  let workspaceId = '';
  let folderNodeId = '';
  let person = '';
  let agentSave = '';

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
    loopDb = createDb(stack.loopUrl, { max: 1 });
    deps = {
      db: loopDb,
      keys: ctx.keys,
      env: ctx.env,
      queue: { send: async () => 'job', insert: async () => null } as unknown as LoopDeps['queue'],
      embedder: async () => getEmbedder(ctx.env),
      provider: (endpoint, key) => providerFor(endpoint, key, { allowPrivate: true }),
      now: () => new Date(),
    };

    // a@test says $30 (tier 1: the web app's token, which stack.token stamps as azp, and no
    // X-OneBrain-Via); later a@test's agent says $25 (tier 4).
    const said = await rest(stack, a).post('memories', { text: THIRTY, folder: 'clients/acme' });
    expect(said.status, JSON.stringify(said.body)).toBe(201);
    person = said.body.id;
    const agent = await rest(stack, a).post('agents', { name: 'a-claude', owner: 'a@test' });
    expect(agent.status).toBe(201);
    const key = (await rest(stack, a).post(`agents/${agent.body.id}/keys`, {})).body.key as string;
    const later = await rest(stack, key).post('memories', {
      text: TWENTY_FIVE,
      folder: 'clients/acme',
    });
    expect(later.status, JSON.stringify(later.body)).toBe(201);
    agentSave = later.body.id;
    await stack.runJobs(); // chunks both
    // Both at one vector: the two texts embed almost alike under a real model.
    for (const id of [person, agentSave]) {
      await setEmbedding(
        stack.adminSql,
        workspaceId,
        { kind: 'memory', id },
        fakeEmbedding(THIRTY),
      );
    }
  }, 120_000);
  afterAll(async () => {
    if (loopDb) await closeDb(loopDb);
    await stack?.stop();
  });

  it('keeps the tier 1 statement live and supersedes the tier 4 one', async () => {
    const tiers = await stack.adminSql`
      select id, source_tier from memories where id in (${person}, ${agentSave})`;
    expect(Object.fromEntries(tiers.map((t) => [t.id, t.source_tier]))).toEqual({
      [person]: 1,
      [agentSave]: 4,
    });
    const [runRow] = await stack.adminSql`
      insert into dream_runs (workspace_id, folder_node_id, state, started_at)
      values (${workspaceId}, ${folderNodeId}, 'running', now()) returning id`;
    const runId = runRow?.id as string;
    // person is the older save: it is looked at first, with the agent's save offered. Then the
    // verifier's yes to the statement that stays, which every settle needs (`fake` is calibrated).
    await stack.model.script([
      { answer: { decision: 'corrects', memoryId: agentSave } },
      { answer: { supported: true, confidence: 0.9, reason: 'quoted' } },
    ]);

    expect(
      await settleContradictions(deps, {
        id: runId,
        workspaceId,
        folderNodeId,
        ownerPrincipalId: null,
      }),
    ).toBe(1);

    expect((await rest(stack, a).get(`memories/${person}`)).body).toMatchObject({
      text: THIRTY,
      validTo: null,
      supersedesId: agentSave,
    });
    const gone = (await rest(stack, a).get(`memories/${agentSave}`)).body;
    expect(gone.status).toBe('retired');
    expect(gone.validTo).not.toBeNull();
    const [event] = await stack.adminSql`
      select detail from audit_events where action = 'memory.settle' and resource_id = ${agentSave}`;
    expect(event?.detail).toEqual({ runId, winner: person, loser: agentSave });
    expect(
      await stack.adminSql`select 1 from memory_links where ${person}::uuid in (memory_id, other_id)`,
    ).toHaveLength(0);
  });
});
