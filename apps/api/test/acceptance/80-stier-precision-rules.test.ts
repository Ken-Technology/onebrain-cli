// S-tier acceptance for D14: the precision bar on POST memories. Task 21.
import { fakeEmbedding } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setEmbedding } from '../../../../packages/domain/test/loop/helpers.ts';
import { rest, type Stack, setupKenso, startStack } from './helpers.ts';

describe('the precision bar on remember (D14)', () => {
  let stack: Stack;
  let a = '';
  let key = ''; // an agent key of $A
  let workspaceId = '';

  beforeAll(async () => {
    stack = await startStack();
    const tokens = await setupKenso(stack);
    a = tokens.a;
    const agent = await rest(stack, a).post('agents', { name: 'a-claude', owner: 'a@test' });
    expect(agent.status).toBe(201);
    key = (await rest(stack, a).post(`agents/${agent.body.id}/keys`, {})).body.key as string;
    workspaceId = (await stack.adminSql`select id from workspaces where slug = 'kenso'`)[0]?.id;
    await stack.runJobs(); // the chunk job indexes clients/acme/overview.md
  }, 120_000);
  afterAll(() => stack?.stop());

  it("refuses an agent's task state and guess with 400 and the reason; a person's own guess is saved", async () => {
    const busy = await rest(stack, key).post('memories', {
      text: 'I am now running the migration on staging.',
      folder: 'clients/acme',
    });
    expect(busy.status).toBe(400);
    expect(busy.body.error).toMatchObject({ code: 'invalid_request', reason: 'task_state' });

    const guess = await rest(stack, key).post('memories', {
      text: 'Maybe Acme renews in March.',
      folder: 'clients/acme',
    });
    expect(guess.status).toBe(400);
    expect(guess.body.error).toMatchObject({ code: 'invalid_request', reason: 'tentative' });

    // a@test's token is the web app's (stack.token stamps azp = OIDC_WEB_CLIENT_ID), no X-OneBrain-Via:
    // via rest, tier 1. The same text with any other token of theirs (via api) would be refused.
    const person = await rest(stack, a).post('memories', {
      text: 'I think Acme renews in March.',
      folder: 'clients/acme',
    });
    expect(person.status).toBe(201);
  });

  it("refuses an agent's correction that is task state, and retires nothing (forget runs the save checks)", async () => {
    const saved = await rest(stack, a).post('memories', {
      text: 'Acme pays net 30.',
      folder: 'clients/acme',
    });
    expect(saved.status).toBe(201);
    const forgot = await rest(stack, key).post(`memories/${saved.body.id}/forget`, {
      reason: 'Changed',
      correction: 'I am now updating the Acme payment terms.',
    });
    expect(forgot.status).toBe(400);
    expect(forgot.body.error).toMatchObject({ code: 'invalid_request', reason: 'task_state' });
    expect((await rest(stack, a).get(`memories/${saved.body.id}`)).body.status).toBe('unreviewed');
  });

  it('refuses a save that clients/acme/overview.md already says with 409 already_known and the file', async () => {
    const text = 'The Acme renewal happens in March.';
    const [version] = await stack.adminSql`
      select fv.id, n.id as node_id from file_versions fv
      join nodes n on n.id = fv.node_id and n.current_version = fv.version
      where n.path = 'clients/acme/overview.md'`;
    // The fake embedder hashes the text: the file's chunk gets the vector the save will get, as
    // "a file already says it" would.
    await setEmbedding(
      stack.adminSql,
      workspaceId,
      { kind: 'file_version', id: version?.id },
      fakeEmbedding(text),
    );
    const known = await rest(stack, key).post('memories', { text, folder: 'clients/acme' });
    expect(known.status).toBe(409);
    expect(known.body.error).toMatchObject({
      code: 'already_known',
      duplicateOf: { kind: 'file', id: version?.node_id, path: 'clients/acme/overview.md' },
    });
  });
});
