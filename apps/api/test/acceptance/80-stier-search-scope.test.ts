import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, type Stack, setupKenso, startStack } from './helpers.ts';

// Task 29 (D20, D10): POST search takes scope and includeArchived. This file ends the 501 of the
// probed-elsewhere entries for POST search with scope and with includeArchived.
describe('80. stier: POST search with scope and includeArchived', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };
  let memoryId: string;

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    const a = rest(stack, tokens.a);
    for (const [path, body] of [
      ['clients/globex/notes.md', 'Globex renewal is in May.'],
      ['handbook/renewals.md', 'How renewal reminders go out.'],
    ]) {
      const put = await a.put('files', { path, body, baseVersion: 0 });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
    }
    const saved = await a.post('memories', {
      text: 'The Acme renewal owner is Dana',
      folder: 'clients/acme',
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    memoryId = saved.body.id;
    await stack.runJobs();
  });
  afterAll(() => stack?.stop());

  const find = (body: Json) => rest(stack, tokens.a).post('search', { mode: 'words', ...body });
  const pathsOf = (reply: { body: Json }) =>
    (reply.body.data as Json[]).map((r) => r.path as string | null).sort();

  it('POST search with scope keeps only what lies under it', async () => {
    const reply = await find({ query: 'renewal', scope: ['clients/acme'] });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(pathsOf(reply)).toEqual(['clients/acme', 'clients/acme/overview.md']);
  });

  it('adds the workspace globalPaths to every scope, and filters nothing without one', async () => {
    const set = await rest(stack, tokens.admin).patch('/v1/workspaces/kenso', {
      globalPaths: ['handbook'],
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const scoped = await find({ query: 'renewal', scope: ['clients/acme'] });
    expect(pathsOf(scoped)).toEqual([
      'clients/acme',
      'clients/acme/overview.md',
      'handbook/renewals.md',
    ]);
    const all = await find({ query: 'renewal' });
    expect(pathsOf(all)).toContain('clients/globex/notes.md');
  });

  it('refuses a scope of more than 20 paths', async () => {
    const reply = await find({
      query: 'renewal',
      scope: Array.from({ length: 21 }, (_, i) => `f${i}`),
    });
    expect(reply.status).toBe(400);
  });

  it('POST search with includeArchived finds an archived memory, and only then', async () => {
    await stack.adminSql`
      update memories set prior_status = status, status = 'archived', archived_at = now()
      where id = ${memoryId}`;
    const plain = await find({ query: 'renewal owner Dana' });
    expect(plain.status).toBe(200);
    expect((plain.body.data as Json[]).map((r) => r.id)).not.toContain(memoryId);
    const withArchived = await find({ query: 'renewal owner Dana', includeArchived: true });
    expect(withArchived.status, JSON.stringify(withArchived.body)).toBe(200);
    expect((withArchived.body.data as Json[]).map((r) => r.id)).toContain(memoryId);
  });
});
