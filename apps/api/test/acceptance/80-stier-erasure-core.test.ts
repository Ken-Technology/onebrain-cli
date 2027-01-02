// Task 48 (erasure-core, D28; acceptance step 11 for memories, sources and chunks): POST erasure
// and GET erasure/{id}. A workspace admin erases a person by name or by email; the erasure job,
// played from the queue, deletes the memories that hold the term with their chunks and forgotten
// vectors, masks it in every source, and records counts only. Task 49 adds the file versions.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, postSession, rest, type Stack, setupKenso, startStack } from './helpers.ts';

describe('80. S-tier: erase a person (POST erasure, GET erasure/{id})', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };
  let workspaceId: string;

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    const [ws] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
    workspaceId = ws?.id;
  });
  afterAll(() => stack?.stop());

  /** The encrypted columns of the workspace whose text holds `needle`, any case: one entry per row. */
  const holding = async (needle: string) => {
    const rows = await stack.adminSql`
      select 'memories.text_enc' as col, id, text_enc as bytes from memories where workspace_id = ${workspaceId}
      union all select 'source_items.content_enc', id, content_enc from source_items where workspace_id = ${workspaceId}
      union all select 'memory_evidence.quote_enc', id, quote_enc from memory_evidence where workspace_id = ${workspaceId}
      union all select 'extractions.candidates_enc', id, candidates_enc from extractions
                 where workspace_id = ${workspaceId} and candidates_enc is not null
      union all select 'chunks.text_enc', id, text_enc from chunks where workspace_id = ${workspaceId}
      union all select 'file_versions.body_enc', id, body_enc from file_versions where workspace_id = ${workspaceId}`;
    const found: string[] = [];
    for (const row of rows) {
      const text = await stack.decrypt(workspaceId, row.col, row.id, row.bytes);
      if (text.toLowerCase().includes(needle.toLowerCase())) found.push(row.col);
    }
    return found;
  };
  const tally = (found: string[], col: string) => found.filter((c) => c === col).length;
  const save = async (text: string) => {
    const saved = await rest(stack, tokens.a).post('memories', { text, folder: 'clients/acme' });
    expect(saved.status).toBe(201);
    return saved.body.id as string;
  };
  const erase = async (body: Json) => {
    const asked = await rest(stack, tokens.admin).post('erasure', body);
    expect(asked.status).toBe(202);
    await stack.runJobs();
    const read = await rest(stack, tokens.admin).get(`erasure/${asked.body.id}`);
    expect(read.status).toBe(200);
    return { asked: asked.body, done: read.body };
  };

  it('POST erasure by name: the memories that held it are gone, every source and chunk is clean, counts only', async () => {
    const owns = await save('Jane Doe owns the Acme renewal.');
    const forgotten = await save('Jane Doe prefers calls to email.');
    const kept = await save('The renewal is due in March.');
    await stack.runJobs(); // the chunk jobs of the three saves
    const forgot = await rest(stack, tokens.a).post(`memories/${forgotten}/forget`, {
      reason: 'Wrong',
    });
    expect(forgot.status).toBe(200);
    await stack.runJobs(); // whatever the forget queued, so the tally below is what the erasure meets
    const [vector] = await stack.adminSql`
      select count(*)::int as n from forgotten_memories where memory_id = ${forgotten}`;
    expect(vector?.n).toBe(1);
    const session = await postSession(stack, tokens.a, 'Call with Jane Doe about the renewal.', {
      folder: 'clients/acme',
    });
    expect(session.status).toBe(201);
    // Each save keeps its text as an agent_save source too (memories/store.ts insertSource).
    const before = await holding('jane doe');
    expect(tally(before, 'memories.text_enc')).toBe(2);
    expect(tally(before, 'source_items.content_enc')).toBeGreaterThanOrEqual(1);

    expect((await rest(stack, tokens.a).post('erasure', { name: 'Jane Doe' })).status).toBe(403);
    const { asked, done } = await erase({ name: 'Jane Doe' });
    expect(asked).toMatchObject({ state: 'queued', counts: null, finishedAt: null }); // No loop tick runs in this test, so no quote and no pending candidate exists to mask.
    expect(done).toMatchObject({
      id: asked.id,
      state: 'done',
      counts: {
        memories: 2,
        sources: tally(before, 'source_items.content_enc'),
        forgotten: 1,
        chunks: tally(before, 'chunks.text_enc'),
        evidence: 0,
        extractions: 0,
        fileVersions: 0,
        improvements: 0,
        descriptions: 0,
        skillVersions: 0,
        messages: 0,
      },
    });
    expect(done.finishedAt).not.toBeNull();

    expect(await holding('jane doe')).toEqual([]);
    const [words] = await stack.adminSql`
      select count(*)::int as n from chunks
       where workspace_id = ${workspaceId} and search @@ to_tsquery('english', 'jane & doe')`;
    expect(words?.n).toBe(0);
    const left = await stack.adminSql`
      select id from memories where id = ${owns} or id = ${forgotten} or id = ${kept}`;
    expect(left.map((row) => row.id)).toEqual([kept]);
    const [vectorAfter] = await stack.adminSql`
      select count(*)::int as n from forgotten_memories where memory_id = ${forgotten}`;
    expect(vectorAfter?.n).toBe(0);
    const [row] = await stack.adminSql`select term_enc from erasures where id = ${asked.id}`;
    expect(row?.term_enc).toBeNull();
    const events = await stack.adminSql`
      select action, detail::text as raw from audit_events
       where workspace_id = ${workspaceId} and action like 'erasure.%' order by seq`;
    expect(events.map((e) => e.action)).toEqual(['erasure.request', 'erasure.run', 'erasure.read']);
    expect(events.map((e) => e.raw).join('\n')).not.toMatch(/jane|doe/i);
  });

  it('POST erasure for jane@example.com leaves no memory, source text, chunk or file version containing it (step 11)', async () => {
    await save('Send the contract to jane@example.com before Friday.');
    await stack.runJobs();
    // Every save redacts an email address (packages/domain/src/redaction), so none is stored here;
    // the domain test packages/domain/test/erasure/run.test.ts proves an email stored raw goes.
    expect(await holding('jane@example.com')).toEqual([]);
    const { done } = await erase({ email: 'jane@example.com' });
    expect(done).toMatchObject({
      state: 'done',
      counts: {
        memories: 0,
        sources: 0,
        forgotten: 0,
        chunks: 0,
        evidence: 0,
        extractions: 0,
        fileVersions: 0,
        improvements: 0,
        descriptions: 0,
        skillVersions: 0,
        messages: 0,
      },
    });
    expect(await holding('jane@example.com')).toEqual([]);
  });

  it('GET erasure/{id} answers 404 for an id it does not know, and 403 to an editor', async () => {
    const unknown = 'erasure/00000000-0000-4000-8000-000000000000';
    expect((await rest(stack, tokens.admin).get(unknown)).status).toBe(404);
    expect((await rest(stack, tokens.a).get(unknown)).status).toBe(403);
  });
});
