import { fakeEmbedding } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setEmbedding } from '../../../../packages/domain/test/loop/helpers.ts';
import { postSession, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

const session = (line: string) =>
  ['user: Any news on Acme?', `assistant: Yes, ${line}.`, 'user: Good, note it.'].join('\n');
const FIRST_QUOTE = 'Acme pays its invoices by bank transfer only';
const FIRST = 'Acme pays its invoices by bank transfer only.';
const AGAIN_QUOTE = 'Acme only ever settles an invoice with a wire transfer';
const AGAIN = 'Acme only ever settles an invoice with a wire transfer.';

describe('forgotten stays forgotten (step 33, the forget half)', () => {
  let stack: Stack;
  let a = '';
  let b = '';
  let workspaceId = '';
  let forgotten = '';

  // Steps 1 to 3 as task 04 runs them: the loop on in direct mode, and one memory in clients/acme
  // from a first session of $A.
  beforeAll(async () => {
    stack = await startStack();
    const tokens = await setupKenso(stack);
    a = tokens.a;
    b = tokens.b;
    const on = await runCli(
      stack,
      ['admin', 'loop', 'on', '--endpoint', 'fake', '--mode', 'direct', '--cap', '500'],
      { token: tokens.admin },
    );
    if (on.code !== 0) throw new Error(`loop on: ${on.stderr}`);
    await stack.runJobs(); // the first switch-on's loop-run job
    workspaceId = (await stack.adminSql`select id from workspaces where slug = 'kenso'`)[0]?.id;
    await stack.model.script([
      { answer: { items: [{ text: FIRST, quote: FIRST_QUOTE, kind: 'fact' }] } },
    ]);
    const first = await postSession(stack, a, session(FIRST_QUOTE), { folder: 'clients/acme' });
    await stack.tick();
    forgotten = (
      await stack.adminSql`select id from memories where source_item_id = ${first.body.id}`
    )[0]?.id;
    if (!forgotten) throw new Error('the first session left no memory');
  }, 120_000);
  afterAll(() => stack?.stop());

  it('`$A` forgets a memory; a later session that says the same in other words produces no new memory, and the audit event counts one dropped as forgotten.', async () => {
    // The fake embedder hashes the text, so two wordings of one fact are far apart. The memory gets
    // the vector the rephrased candidate will get, as "the same in other words" would.
    await setEmbedding(
      stack.adminSql,
      workspaceId,
      { kind: 'memory', id: forgotten },
      fakeEmbedding(AGAIN),
    );

    // $B cannot see clients/acme: 404, and nothing is kept.
    const refused = await rest(stack, b).post(`memories/${forgotten}/forget`, { reason: 'Wrong' });
    expect(refused.status).toBe(404);
    expect(await stack.adminSql`select 1 from forgotten_memories`).toHaveLength(0);

    const forgot = await rest(stack, a).post(`memories/${forgotten}/forget`, {
      reason: 'Acme pays by card now',
    });
    expect(forgot.status).toBe(200);
    expect(forgot.body.memory).toMatchObject({ id: forgotten, status: 'retired' });
    await stack.runJobs(); // the chunk job drops the retired memory's chunk and its vector
    expect(
      await stack.adminSql`select 1 from chunks where owner_kind = 'memory' and owner_id = ${forgotten}`,
    ).toHaveLength(0);
    expect(
      await stack.adminSql`select model_id from forgotten_memories where memory_id = ${forgotten}`,
    ).toHaveLength(1);

    const memories = async () =>
      (await stack.adminSql`select count(*)::int as n from memories`)[0]?.n;
    const before = await memories();
    const calls = (await stack.model.calls()).length;
    await stack.model.script([
      { answer: { items: [{ text: AGAIN, quote: AGAIN_QUOTE, kind: 'fact' }] } },
    ]);
    const later = await postSession(stack, a, session(AGAIN_QUOTE), { folder: 'clients/acme' });
    expect(later.status).toBe(201);
    await stack.tick();

    // No new memory.
    expect(
      await stack.adminSql`select id from memories where source_item_id = ${later.body.id}`,
    ).toHaveLength(0);
    expect(await memories()).toBe(before);
    // The extraction's one call, and no merge call.
    expect((await stack.model.calls()).slice(calls)).toHaveLength(1);
    const [extraction] = await stack.adminSql`
      select id, state from extractions where source_item_id = ${later.body.id}`;
    expect(extraction?.state).toBe('done');
    // The audit event counts one dropped as forgotten: ids and a count, no text.
    const events = await stack.adminSql`
      select resource_id, detail::text as raw from audit_events
      where action = 'loop.merge.drop' order by seq`;
    expect(
      events.map((event) => ({ resourceId: event.resource_id, detail: JSON.parse(event.raw) })),
    ).toEqual([
      { resourceId: later.body.id, detail: { extractionId: extraction?.id, droppedForgotten: 1 } },
    ]);
    expect(events.map((event) => event.raw).join('\n')).not.toMatch(/Acme|invoice|transfer/);
  });

  it('a person takes it back: remember saves the forgotten text again and is never blocked', async () => {
    const back = await rest(stack, a).post('memories', { text: FIRST, folder: 'clients/acme' });
    expect(back.status).toBe(201);
    expect(back.body).toMatchObject({ text: FIRST, status: 'unreviewed', validTo: null });
    expect(back.body.id).not.toBe(forgotten);
  });
});
