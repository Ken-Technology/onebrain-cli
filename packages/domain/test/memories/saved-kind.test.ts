import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { savedKind } from '../../src/memories/kind.ts';
import { remember } from '../../src/memories/remember.ts';
import { createSource } from '../../src/sources/create.ts';
import { deleteSource } from '../../src/sources/delete.ts';
import { type Fixture, lifecycleFixture } from '../loop/lifecycle-fixture.ts';

let f: Fixture;
beforeAll(async () => {
  f = await lifecycleFixture();
}, 60_000);
afterAll(() => f?.close());

describe('savedKind and a save with a kind', () => {
  it('answers null for no kind, the kind for a kind, and 400 for a word that is not one', () => {
    expect(savedKind(undefined)).toBeNull();
    expect(savedKind('decision')).toBe('decision');
    expect(() => savedKind('nonsense')).toThrow(
      expect.objectContaining({ code: 'invalid_request' }),
    );
  });

  it('remember stores the kind and answers it', async () => {
    const { memory } = await remember(f.ctx, f.asA, {
      text: 'We chose annual billing for Acme.',
      folder: 'clients/acme',
      kind: 'decision',
    });
    expect(memory.kind).toBe('decision');
    const [row] = await f.seed`select kind from memories where id = ${memory.id}`;
    expect(row?.kind).toBe('decision');
  });

  it('a saved memory with a kind survives the delete of a session that quoted it', async () => {
    const { memory } = await remember(f.ctx, f.asA, {
      text: 'We moved Acme to quarterly invoices.',
      folder: 'clients/acme',
      kind: 'decision',
    });
    const session = await createSource(f.ctx, f.asA, {
      kind: 'session',
      folder: 'clients/acme',
      content: 'user: quarterly invoices for Acme\nassistant: noted.',
    });
    await f.seed`
      insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
      values (${f.ws}, ${memory.id}, ${session.id}, ${Buffer.from([0])})`;
    await deleteSource(f.ctx, f.asA, { id: session.id });
    const [row] = await f.seed`select kind, status from memories where id = ${memory.id}`;
    expect(row).toMatchObject({ kind: 'decision', status: 'unreviewed' });
  });
});
