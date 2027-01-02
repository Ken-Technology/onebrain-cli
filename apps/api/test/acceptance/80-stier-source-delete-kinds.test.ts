// S-tier acceptance for item 30 (forgetting follows the source) and a save with a kind. Task 36.
// Operations: DELETE sources/{id} for an agent save, DELETE sources (one import batch),
// POST memories with kind.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rest, type Stack, setupKenso, startStack } from './helpers.ts';

const BATCH = '6f0c1a2e-0000-4000-8000-00000000b001';
const OTHER = '6f0c1a2e-0000-4000-8000-00000000b002';

describe('forgetting follows the source (item 30)', () => {
  let stack: Stack;
  let a = '';
  let b = '';

  beforeAll(async () => {
    stack = await startStack();
    const tokens = await setupKenso(stack);
    a = tokens.a;
    b = tokens.b;
  }, 120_000);
  afterAll(() => stack?.stop());

  const alive = async (id: string) =>
    (await stack.adminSql`select 1 from memories where id = ${id}`).length === 1;

  it('DELETE sources/{id} deletes an agent save and the memory only it supported', async () => {
    const saved = await rest(stack, a).post('memories', {
      text: 'Acme wants invoices in euros.',
      folder: 'clients/acme',
    });
    expect(saved.status).toBe(201);
    const [row] =
      await stack.adminSql`select source_item_id from memories where id = ${saved.body.id}`;
    expect((await rest(stack, b).del(`sources/${row?.source_item_id}`)).status).toBe(404);
    expect((await rest(stack, a).del(`sources/${row?.source_item_id}`)).status).toBe(204);
    expect(await alive(saved.body.id)).toBe(false);
  });

  it('DELETE sources?batch= deletes one import run and every memory only it supported', async () => {
    const ids: string[] = [];
    for (const [text, batch, ref] of [
      ['Acme signed in 2024.', BATCH, 'ken-brain-1'],
      ['Acme has 40 seats.', BATCH, 'ken-brain-2'],
      ['Acme uses HubSpot.', OTHER, 'ken-brain-3'],
    ]) {
      const saved = await rest(stack, a).post('memories', {
        text,
        folder: 'clients/acme',
        source: { kind: 'import', ref, batch },
      });
      expect(saved.status).toBe(201);
      ids.push(saved.body.id);
    }
    expect((await rest(stack, b).del(`sources?batch=${BATCH}`)).status).toBe(404);
    const deleted = await rest(stack, a).del(`sources?batch=${BATCH}`);
    expect(deleted.status).toBe(200);
    // remaining: the batch's sources the call left, at most 2,000 a call (DEV-17153).
    expect(deleted.body).toEqual({ sources: 2, memories: 2, remaining: 0 });
    expect(await Promise.all(ids.map(alive))).toEqual([false, false, true]);
    expect((await rest(stack, a).del(`sources?batch=${BATCH}`)).status).toBe(404);
    expect((await rest(stack, a).del('sources?batch=no-such-batch')).status).toBe(404);
  });

  it('POST memories with a kind stores the kind', async () => {
    const saved = await rest(stack, a).post('memories', {
      text: 'We chose annual billing for Acme.',
      folder: 'clients/acme',
      kind: 'decision',
    });
    expect(saved.status).toBe(201);
    expect(saved.body.kind).toBe('decision');
  });
});
