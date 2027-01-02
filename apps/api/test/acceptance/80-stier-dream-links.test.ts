// S-tier memory, the dream pass's links step (task 39, D12): the same fact in two folders is linked
// `duplicate` and never merged, so a person who reads one folder still cannot read the other's
// memory. The step is called directly, without the pass that calls it (task 37). In
// process on a dev machine, against the built image in CI, where the keys come from the stack's
// key file.
import { loadEnv } from '@onebrain/core';
import { closeDb, createDb, type Db } from '@onebrain/db';
import { fakeEmbedding, LocalKeyStore, type LoopDeps } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { linkDuplicates } from '../../../../packages/domain/src/dream/steps/links.ts';
import { setEmbedding } from '../../../../packages/domain/test/loop/helpers.ts';
import { getEmbedder } from '../../../worker/src/embed.ts';
import { rest, type Stack, setupKenso, startStack } from './helpers.ts';

const FACT = 'Acme and Globex share one billing contact.';

describe('the dream pass links duplicates across folders and never merges them', () => {
  let stack: Stack;
  let loopDb: Db | undefined;
  let deps: LoopDeps;
  let tokens: { admin: string; a: string; b: string };
  let workspaceId = '';
  let inAcme = '';
  let inClients = '';

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    // Switching the loop on creates the one-brain agent that withLoop acts as.
    const on = await rest(stack, tokens.admin).put('loop/settings', {
      enabled: true,
      mode: 'direct',
      endpoint: 'fake',
      monthlyCapCents: 500,
    });
    if (on.status !== 200) throw new Error(`loop on: ${on.status} ${JSON.stringify(on.body)}`);
    await stack.runJobs();
    workspaceId = (await stack.adminSql`select id from workspaces where slug = 'kenso'`)[0]?.id;
    const env = stack.ctx?.env ?? loadEnv({ EMBEDDINGS: 'fake' });
    loopDb = createDb(stack.loopUrl, { max: 1 });
    deps = {
      db: loopDb,
      keys: stack.ctx?.keys ?? new LocalKeyStore(process.env.ONEBRAIN_KEK_FILE ?? ''),
      env,
      queue: { send: async () => 'job', insert: async () => null } as unknown as LoopDeps['queue'],
      // The worker's local embedder (EMBEDDINGS=fake on the stack and on the image): model `fake`.
      embedder: async () => getEmbedder(env),
      provider: () => {
        throw new Error('the links step calls no model');
      },
      now: () => new Date(),
    };
    // The same fact in the restricted clients/acme (a@test) and in the open clients (the admin).
    const acme = await rest(stack, tokens.a).post('memories', {
      text: FACT,
      folder: 'clients/acme',
    });
    if (acme.status !== 201) throw new Error(`acme: ${acme.status} ${JSON.stringify(acme.body)}`);
    inAcme = acme.body.id;
    const clients = await rest(stack, tokens.admin).post('memories', {
      text: FACT,
      folder: 'clients',
    });
    if (clients.status !== 201) {
      throw new Error(`clients: ${clients.status} ${JSON.stringify(clients.body)}`);
    }
    inClients = clients.body.id;
    await stack.runJobs();
    for (const id of [inAcme, inClients]) {
      await setEmbedding(stack.adminSql, workspaceId, { kind: 'memory', id }, fakeEmbedding(FACT));
    }
    // A save links its twin in another folder once the twin has a vector. On the built
    // image the worker can embed the acme memory before the second save, so the save writes this
    // link first and the step finds nothing to add. This test checks the dream step on its own, so
    // it drops the save's link. The save records no memory.link event (its memory.create is last).
    await stack.adminSql`
      delete from memory_links where memory_id = least(${inAcme}::uuid, ${inClients}::uuid)
        and other_id = greatest(${inAcme}::uuid, ${inClients}::uuid) and type = 'duplicate'`;
  }, 120_000);
  afterAll(async () => {
    if (loopDb) await closeDb(loopDb);
    await stack?.stop();
  });

  /** A running dream pass of clients/acme. */
  async function newRun() {
    const [folder] = await stack.adminSql`
      select id from nodes where workspace_id = ${workspaceId} and path = 'clients/acme'`;
    const [runRow] = await stack.adminSql`
      insert into dream_runs (workspace_id, folder_node_id, state, started_at)
      values (${workspaceId}, ${folder?.id}, 'running', now()) returning id`;
    return { id: runRow?.id, workspaceId, folderNodeId: folder?.id, ownerPrincipalId: null };
  }
  const linksBetween = (x: string, y: string) => stack.adminSql`
    select type from memory_links where memory_id = least(${x}::uuid, ${y}::uuid)
      and other_id = greatest(${x}::uuid, ${y}::uuid)`;

  it('links the pair once, keeps both live, and b@test still cannot read the acme one', async () => {
    const before = (await stack.model.calls()).length;
    const run = await newRun();

    expect(await linkDuplicates(deps, run)).toBe(1);
    expect(await linkDuplicates(deps, run)).toBe(0);

    expect(await linksBetween(inAcme, inClients)).toEqual([{ type: 'duplicate' }]);
    for (const [token, id] of [
      [tokens.a, inAcme],
      [tokens.admin, inClients],
    ] as const) {
      const memory = await rest(stack, token).get(`memories/${id}`);
      expect(memory.status).toBe(200);
      expect(memory.body).toMatchObject({ id, validTo: null });
    }
    expect((await rest(stack, tokens.b).get(`memories/${inAcme}`)).status).toBe(404);
    const events = await stack.adminSql`
      select detail from audit_events where action = 'memory.link' and resource_id = ${inAcme}`;
    expect(events.map((event) => event.detail)).toEqual([
      { otherId: inClients, type: 'duplicate' },
    ]);
    expect((await stack.model.calls()).length).toBe(before);
  });

  it('the same fact saved in two folders ends with one duplicate link, whichever path wrote it', async () => {
    const fact = 'Initech and Umbrella share one legal contact.';
    // Each save waits for its vector, so the second save sees the first and links it at save time.
    const save = async (token: string, folder: string): Promise<string> => {
      const saved = await rest(stack, token).post('memories', { text: fact, folder });
      if (saved.status !== 201) throw new Error(`${folder}: ${saved.status}`);
      await stack.runJobs();
      const id = { kind: 'memory', id: saved.body.id } as const;
      await setEmbedding(stack.adminSql, workspaceId, id, fakeEmbedding(fact));
      return saved.body.id;
    };
    const acmeTwin = await save(tokens.a, 'clients/acme');
    const clientsTwin = await save(tokens.admin, 'clients');
    await linkDuplicates(deps, await newRun());
    expect(await linksBetween(acmeTwin, clientsTwin)).toEqual([{ type: 'duplicate' }]);
  });
});
