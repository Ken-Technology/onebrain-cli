import { fakeEmbedding } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setEmbedding } from '../../../../packages/domain/test/loop/helpers.ts';
import { type Reply, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

const LOW = 'Pricing is $25 monthly.';
const HIGH = 'Pricing is $30 monthly.';
const HIGH_QUOTE = 'Pricing is $30 monthly for every seat';
const DAY = 86_400_000;

/** An upload to clients/acme with the time the document was written, as occurredAt. */
async function uploadAt(
  stack: Stack,
  token: string,
  content: string,
  occurredAt: string,
): Promise<Reply> {
  const form = new FormData();
  form.append('kind', 'upload');
  form.append('folder', 'clients/acme');
  form.append('occurredAt', occurredAt);
  form.append('content', new File([content], 'pricing.md', { type: 'text/markdown' }));
  const response = await fetch(`${stack.url}/v1/workspaces/kenso/sources`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  return { status: response.status, body: await response.json(), headers: response.headers };
}

describe('the ladder in merge (step 5)', () => {
  let stack: Stack;
  let a = '';
  let workspaceId = '';
  let low = '';
  let lowStatus = '';
  let high = '';
  let uploadId = '';

  // The loop on in direct mode. A tier 4 memory saying $25, saved now; then an upload (tier 1)
  // whose document was written a day earlier says $30. Newer-wins would keep $25; the ladder keeps $30.
  beforeAll(async () => {
    stack = await startStack();
    const tokens = await setupKenso(stack);
    a = tokens.a;
    const on = await runCli(
      stack,
      ['admin', 'loop', 'on', '--endpoint', 'fake', '--mode', 'direct', '--cap', '500'],
      { token: tokens.admin },
    );
    if (on.code !== 0) throw new Error(`loop on: ${on.stderr}`);
    await stack.runJobs(); // the first switch-on's loop-run job
    workspaceId = (await stack.adminSql`select id from workspaces where slug = 'kenso'`)[0]?.id;

    // The tier 4 memory: a@test's save set to tier 4 by hand, so no verifier job (task 15) takes
    // one of the answers scripted below.
    const saved = await rest(stack, a).post('memories', { text: LOW, folder: 'clients/acme' });
    expect(saved.status).toBe(201);
    low = saved.body.id;
    await stack.adminSql`update memories set source_tier = 4 where id = ${low}`;
    lowStatus = (await stack.adminSql`select status from memories where id = ${low}`)[0]?.status;
    await stack.runJobs(); // chunks it
    // The fake embedder hashes the exact text: put the $25 memory where the $30 candidate will look.
    await setEmbedding(
      stack.adminSql,
      workspaceId,
      { kind: 'memory', id: low },
      fakeEmbedding(HIGH),
    );

    await stack.model.script([
      { answer: { items: [{ text: HIGH, quote: HIGH_QUOTE, kind: 'fact' }] } },
      { answer: { decision: 'corrects', memoryId: low } },
    ]);
    const posted = await uploadAt(
      stack,
      a,
      `# Pricing\n\n${HIGH_QUOTE}.\n`,
      new Date(Date.now() - DAY).toISOString(),
    );
    expect(posted.status).toBe(201);
    uploadId = posted.body.id;
    await stack.tick();
    high = (await stack.adminSql`select id from memories where source_item_id = ${uploadId}`)[0]
      ?.id;
    if (!high) throw new Error('the upload left no memory');
  }, 120_000);
  afterAll(() => stack?.stop());

  it('5. the tier 1 statement is live though it is older, and the tier 4 one is superseded', async () => {
    const kept = await rest(stack, a).get(`memories/${high}`);
    expect(kept.status).toBe(200);
    expect(kept.body).toMatchObject({
      text: HIGH,
      supersedesId: low,
      validTo: null,
      sourceTier: 1,
    });
    const gone = await rest(stack, a).get(`memories/${low}`);
    expect(gone.body.status).toBe('retired');
    expect(gone.body.validTo).not.toBeNull();
    const live = await stack.adminSql`
      select id from memories where folder_node_id = (select id from nodes where path = 'clients/acme')
        and valid_to is null and status in ('unreviewed', 'accepted')`;
    expect(live.map((row) => row.id)).toEqual([high]);
  });

  it('5. the merge event says the new statement stayed, and the retired one keeps its status', async () => {
    const events = await stack.adminSql`
      select detail from audit_events where action = 'loop.merge' and detail->>'sourceId' = ${uploadId}`;
    expect(events.map((row) => row.detail)).toEqual([
      { decision: 'corrects', sourceId: uploadId, kept: 'new', memoryId: low },
    ]);
    const [row] = await stack.adminSql`select prior_status from memories where id = ${low}`;
    expect(row?.prior_status).toBe(lowStatus);
    expect(
      await stack.adminSql`select 1 from memory_links where memory_id = ${low} or other_id = ${low}`,
    ).toHaveLength(0);
  });
});
