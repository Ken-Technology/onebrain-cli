import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Json,
  postSession,
  type Reply,
  rest,
  type Stack,
  setupKenso,
  startStack,
} from './helpers.ts';

// Step 6 of the hardening acceptance test (AMEM-101): One Brain's own agent keys are masked.
describe('63. One Brain agent keys are masked (hardening step 6)', () => {
  let stack: Stack;
  let admin = '';
  let b = '';
  beforeAll(async () => {
    stack = await startStack();
    ({ admin, b } = await setupKenso(stack));
  });
  afterAll(() => stack?.stop());

  it('6. a key of b-claude pasted into a memory, a file and a session is stored masked and never sent back', async () => {
    // As 02-kenso.test.ts makes its agents: the owner creates the agent and mints its key.
    const agent = await rest(stack, b).post('agents', { name: 'b-claude', owner: 'b@test' });
    expect(agent.status).toBe(201);
    const minted = await rest(stack, b).post(`agents/${agent.body.id}/keys`, {});
    expect(minted.status).toBe(201);
    const K: string = minted.body.key; // $K. The mint reply is the one reply that holds it.
    const as = rest(stack, K);
    const replies: Reply[] = [];
    const kept = (reply: Reply) => {
      replies.push(reply);
      return reply;
    };

    const memory = kept(await as.post('memories', { text: `my key is ${K} ok` }));
    expect(memory.status).toBe(201);
    expect(memory.body.text).toBe('my key is [redacted:secret] ok');
    const file = kept(await as.put('files', { path: 'me/keys.md', body: K, baseVersion: 0 }));
    expect(file.status).toBe(200);
    expect(file.body.body).toBe('[redacted:secret]');
    const session = kept(await postSession(stack, K, `key ${K}`));
    expect(session.status).toBe(201);
    // No route reads a session. The masked text posted again to the same place is the same source.
    const again = kept(await postSession(stack, K, 'key [redacted:secret]'));
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: session.body.id, duplicate: true });
    await stack.runJobs();

    const readMemory = kept(await as.get(`memories/${memory.body.id}`));
    expect(readMemory.status).toBe(200);
    expect(readMemory.body.text).toBe('my key is [redacted:secret] ok');
    const readFile = kept(await as.get(`files?path=${encodeURIComponent('me/keys.md')}`));
    expect(readFile.status).toBe(200);
    expect(readFile.body.body).toBe('[redacted:secret]');
    const found = kept(await as.post('search', { query: 'ok' }));
    expect(found.status).toBe(200);
    const hit = found.body.data.find((item: Json) => item.id === memory.body.id);
    expect(hit, JSON.stringify(found.body)).toBeDefined();
    expect(hit.snippet).toContain('[redacted:secret]');

    for (const reply of replies) expect(JSON.stringify(reply.body)).not.toContain(K);

    const audit = await rest(stack, admin).get('audit?action=memory.create');
    expect(audit.status).toBe(200);
    const event = audit.body.data.find((item: Json) => item.resourceId === memory.body.id);
    expect(event?.detail.redacted).toEqual({ secret: 1 });
  });
});
