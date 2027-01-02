// S-tier acceptance, second half of step 6: after an agent forgets a memory, saving it again in
// other words answers 409 forgotten. Task 20.
import { fakeEmbedding } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setEmbedding } from '../../../../packages/domain/test/loop/helpers.ts';
import { rest, type Stack, setupKenso, startStack } from './helpers.ts';

const FIRST = 'Globex pays its invoices by cheque only.';
const OTHER_WORDS = 'Globex only ever settles an invoice with a cheque.';

describe('a forget sticks (acceptance step 6, second half)', () => {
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
  }, 120_000);
  afterAll(() => stack?.stop());

  it("after an agent forgets a memory, saving it again in other words answers 409 forgotten with the forgotten id; $A's own save lifts it", async () => {
    const saved = await rest(stack, key).post('memories', { text: FIRST, folder: 'clients/acme' });
    expect(saved.status).toBe(201);
    const id = saved.body.id as string;
    await stack.runJobs(); // the chunk job indexes it
    // The fake embedder hashes the text, so two wordings are far apart: the memory gets the vector
    // the rephrased save will get, as "the same fact in other words" would.
    await setEmbedding(
      stack.adminSql,
      workspaceId,
      { kind: 'memory', id },
      fakeEmbedding(OTHER_WORDS),
    );

    const forgot = await rest(stack, key).post(`memories/${id}/forget`, {
      reason: 'They pay by card now',
    });
    expect(forgot.status).toBe(200);
    await stack.runJobs();
    expect(
      await stack.adminSql`select 1 from forgotten_memories where memory_id = ${id}`,
    ).toHaveLength(1);

    const again = await rest(stack, key).post('memories', {
      text: OTHER_WORDS,
      folder: 'clients/acme',
    });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: 'forgotten', forgottenId: id });

    // a@test's token is the web app's (stack.token stamps azp = OIDC_WEB_CLIENT_ID) and rest() sends
    // no X-OneBrain-Via: tier 1.
    const person = await rest(stack, a).post('memories', {
      text: OTHER_WORDS,
      folder: 'clients/acme',
    });
    expect(person.status).toBe(201);
    expect(
      await stack.adminSql`select 1 from forgotten_memories where memory_id = ${id}`,
    ).toHaveLength(0);
    const after = await rest(stack, key).post('memories', {
      text: OTHER_WORDS,
      folder: 'clients/acme',
    });
    expect(after.status).toBe(200); // the same text, live again: the existing memory
  });
});
