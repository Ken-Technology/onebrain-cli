import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rest, type Stack, setupKenso, startStack } from './helpers.ts';

// S-tier D24 (task 45): GET digest holds the whole week. a@test saves two memories in
// clients/acme; a dream run, a contradiction between them, their use counts and a judge label are
// planted as the owner role (their jobs are other tasks'), and so are this week's archives of one
// more memory there and three of a@test's private ones (counted from the memories, task 188).
// b@test is outside acme-team and sees none of it.
describe('80. GET digest: merges, archives, contradictions, most used, accuracy, private', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };
  let ws = '';
  let acme = '';
  let aId = '';
  const memories: string[] = [];

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    const [folder] = await stack.adminSql`
      select n.workspace_id, n.id from nodes n join workspaces w on w.id = n.workspace_id
       where w.slug = 'kenso' and n.path = 'clients/acme'`;
    ws = folder?.workspace_id;
    acme = folder?.id;
    const [person] = await stack.adminSql`select id from principals where email = 'a@test'`;
    aId = person?.id;
    for (const text of ['Acme renews in March.', 'Acme renews in April.']) {
      const saved = await rest(stack, tokens.a).post('memories', { text, folder: 'clients/acme' });
      expect(saved.status, JSON.stringify(saved.body)).toBe(201);
      memories.push(saved.body.id);
    }
    const [march, april] = memories as [string, string];
    const [low, high] = [march, april].sort() as [string, string];
    await stack.adminSql`
      insert into dream_runs (workspace_id, folder_node_id, state, merged, finished_at)
      values (${ws}, ${acme}, 'done', 2, now())`;
    const archived: string[] = [];
    for (const body of [
      { text: 'Acme pays by cheque.', folder: 'clients/acme' },
      { text: 'I keep notes short.' },
      { text: 'I file expenses on Fridays.' },
      { text: 'I prefer calls in the morning.' },
    ]) {
      const saved = await rest(stack, tokens.a).post('memories', body);
      expect(saved.status, JSON.stringify(saved.body)).toBe(201);
      archived.push(saved.body.id);
    }
    await stack.adminSql`
      update memories set prior_status = status, status = 'archived', archived_at = now()
       where id in ${stack.adminSql(archived)}`;
    await stack.adminSql`
      insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
      values (${ws}, ${low}, ${high}, 'contradicts', ${aId})`;
    // Six reads this week: the digest counts the week's use events (task 199).
    await stack.adminSql`
      insert into usage_events (workspace_id, item_kind, item_id, principal_id, event)
      select ${ws}, 'memory', ${march}, ${aId}, 'read' from generate_series(1, 6)`;
    await stack.adminSql`
      insert into quality_samples (workspace_id, item_kind, item_id, folder_node_id, label, writer_kind, endpoint)
      values (${ws}, 'memory', ${april}, ${acme}, 'right', 'user', 'fake')`;
  });
  afterAll(() => stack?.stop());

  it('GET digest gives a@test the whole week', async () => {
    const reply = await rest(stack, tokens.a).get('digest');
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(reply.body.merges).toEqual({ count: 2 });
    expect(reply.body.archives).toEqual({ count: 1 });
    expect(reply.body.contradictions).toHaveLength(1);
    expect(reply.body.contradictions[0].memoryId).toBe(memories[1]); // the newer one is kept
    expect(reply.body.contradictions[0].confidence).toBeLessThanOrEqual(0.5);
    expect(reply.body.mostUsed).toEqual([
      { kind: 'memory', id: memories[0], title: 'Acme renews in March.', uses: 6 },
    ]);
    expect(reply.body.accuracy).toEqual({
      sampled: 1,
      right: 1,
      wrong: 0,
      duplicate: 0,
      stale: 0,
      sensitive: 0,
      // The sampled memory is kept at low confidence (contradicted: 0.5 at most).
      byConfidence: [
        { from: 0, to: 0.3, sampled: 0, right: 0 },
        { from: 0.3, to: 0.6, sampled: 1, right: 1 },
        { from: 0.6, to: 0.75, sampled: 0, right: 0 },
        { from: 0.75, to: 1, sampled: 0, right: 0 },
      ],
    });
    expect(reply.body.private).toEqual({
      applied: 0,
      dropped: 0,
      byReason: {},
      archived: 3,
      merges: 0,
      items: [],
    });
  });

  it('GET digest gives b@test none of clients/acme and none of a@test private counts', async () => {
    const reply = await rest(stack, tokens.b).get('digest');
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({
      merges: { count: 0 },
      archives: { count: 0 },
      contradictions: [],
      mostUsed: [],
      accuracy: null,
      private: { applied: 0, dropped: 0, archived: 0 },
    });
  });
});
