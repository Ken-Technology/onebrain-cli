// S-tier acceptance, first half of step 6: saving the same fact in other words returns
// merged: true and the existing id. Task 19.
import { fakeEmbedding } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setEmbedding } from '../../../../packages/domain/test/loop/helpers.ts';
import { rest, type Stack, setupKenso, startStack } from './helpers.ts';

const FIRST = 'Acme renews its contract every March.';
const OTHER_WORDS = "Acme's contract comes up for renewal each March.";

describe('dedupe at write (acceptance step 6, first half)', () => {
  let stack: Stack;
  let a = '';
  let workspaceId = '';

  beforeAll(async () => {
    stack = await startStack();
    a = (await setupKenso(stack)).a;
    workspaceId = (await stack.adminSql`select id from workspaces where slug = 'kenso'`)[0]?.id;
  }, 120_000);
  afterAll(() => stack?.stop());

  it('saving the same fact in other words returns merged: true and the existing id', async () => {
    const first = await rest(stack, a).post('memories', { text: FIRST, folder: 'clients/acme' });
    expect(first.status).toBe(201);
    const id = first.body.id as string;
    await stack.runJobs(); // the chunk job indexes it
    // The fake embedder hashes the text, so two wordings are far apart: the memory gets the vector
    // the rephrased save will get, as "the same fact in other words" would.
    await setEmbedding(
      stack.adminSql,
      workspaceId,
      { kind: 'memory', id },
      fakeEmbedding(OTHER_WORDS),
    );
    const live = async () =>
      (
        await stack.adminSql`
          select count(*)::int as n from memories m join nodes n on n.id = m.folder_node_id
          where n.path = 'clients/acme' and m.valid_to is null`
      )[0]?.n;
    const before = await live();

    const again = await rest(stack, a).post('memories', {
      text: OTHER_WORDS,
      folder: 'clients/acme',
    });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id, merged: true });
    expect(
      await stack.adminSql`select 1 from memory_evidence where memory_id = ${id}`,
    ).toHaveLength(1);
    expect(await live()).toBe(before); // no second memory
  });
});
