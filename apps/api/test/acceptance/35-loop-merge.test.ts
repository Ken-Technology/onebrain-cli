import { fakeEmbedding } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setEmbedding } from '../../../../packages/domain/test/loop/helpers.ts';
import {
  type Json,
  postSession,
  rest,
  runCli,
  type Stack,
  setupKenso,
  startStack,
} from './helpers.ts';

const session = (line: string) =>
  ['user: Any news on Acme?', `assistant: Yes, ${line}.`, 'user: Good, note it.'].join('\n');
const APRIL_QUOTE = 'we agreed the Acme renewal moves from March to April';
const APRIL = 'The Acme renewal moved from March to April.';
const AGAIN_QUOTE = 'Acme renews in April now instead of March';
const AGAIN = 'Acme now renews in April instead of March.';
const MAY_QUOTE = 'the Acme renewal is in May, not April';
const MAY = 'The Acme renewal is in May, not April.';

describe('merge (steps 6 and 7)', () => {
  let stack: Stack;
  let a = '';
  let b = '';
  let workspaceId = '';
  let firstSource = '';
  let april = '';

  // Steps 1 to 3 as the slice runs them: the loop on in direct mode, and one session in
  // clients/acme that became one unreviewed memory saying April.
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
      { answer: { items: [{ text: APRIL, quote: APRIL_QUOTE, kind: 'fact' }] } },
    ]);
    firstSource = (await postSession(stack, a, session(APRIL_QUOTE), { folder: 'clients/acme' }))
      .body.id;
    await stack.tick();
    april = (await stack.adminSql`select id from memories where source_item_id = ${firstSource}`)[0]
      ?.id;
    if (!april) throw new Error('step 3 left no memory');
  }, 120_000);
  afterAll(() => stack?.stop());

  const live = async () =>
    (await stack.adminSql`select id from memories where valid_to is null order by created_at`).map(
      (row) => row.id,
    );

  it('6. merge: a second session saying the same in other words adds a quote to the one live memory', async () => {
    // Fake embeddings put different texts far apart, so the April memory is placed where the
    // new statement lands. The worker embeds the candidate itself.
    await setEmbedding(
      stack.adminSql,
      workspaceId,
      { kind: 'memory', id: april },
      fakeEmbedding(AGAIN),
    );
    const before = (await stack.model.calls()).length;
    await stack.model.script([
      { answer: { items: [{ text: AGAIN, quote: AGAIN_QUOTE, kind: 'fact' }] } },
      // The model answers with the short id the call offered the memory under (DEV-35567).
      { answer: { decision: 'same', memoryId: 'm1' } },
    ]);
    const posted = await postSession(stack, a, session(AGAIN_QUOTE), { folder: 'clients/acme' });
    expect(posted.status).toBe(201);
    await stack.tick();

    expect(await live()).toEqual([april]);
    const evidence = await stack.adminSql`
      select source_item_id from memory_evidence where memory_id = ${april} order by created_at`;
    expect(evidence.map((row) => row.source_item_id)).toEqual([firstSource, posted.body.id]);

    // One extract call and one merge call, which offered the April memory by a short id and its
    // text: the memory's own id is not sent (DEV-35567).
    const calls = (await stack.model.calls()).slice(before);
    expect(calls).toHaveLength(2);
    const merge = (calls[1]?.messages ?? []).map((message: Json) => message.content).join('\n');
    expect(merge).toContain(`<memory id="m1">\n${APRIL}`);
    expect(merge).not.toContain(april);
    expect(merge).toContain(AGAIN);

    // a@test reads it; b@test, outside acme-team, gets 404.
    const read = await rest(stack, a).get(`memories/${april}`);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ text: APRIL, status: 'unreviewed', validTo: null });
    expect((await rest(stack, b).get(`memories/${april}`)).status).toBe(404);
  });

  it('7. correct: a third session says May, not April; the April memory ends and the May memory supersedes it', async () => {
    await setEmbedding(
      stack.adminSql,
      workspaceId,
      { kind: 'memory', id: april },
      fakeEmbedding(MAY),
    );
    await stack.model.script([
      { answer: { items: [{ text: MAY, quote: MAY_QUOTE, kind: 'correction' }] } },
      { answer: { decision: 'corrects', memoryId: april } },
    ]);
    const posted = await postSession(stack, a, session(MAY_QUOTE), { folder: 'clients/acme' });
    expect(posted.status).toBe(201);
    await stack.tick();

    const may = (
      await stack.adminSql`select id from memories where source_item_id = ${posted.body.id}`
    )[0]?.id;
    expect(may).toBeTruthy();
    const old = await rest(stack, a).get(`memories/${april}`);
    expect(old.status).toBe(200);
    expect(old.body.validTo).not.toBeNull();
    expect(old.body.status).toBe('retired');
    const fresh = await rest(stack, a).get(`memories/${may}`);
    expect(fresh.body).toMatchObject({
      text: MAY,
      supersedesId: april,
      validTo: null,
      status: 'unreviewed',
      folder: 'clients/acme',
      author: { displayName: 'one-brain' },
    });
    expect(await live()).toEqual([may]);
    for (const id of [april, may]) {
      expect((await rest(stack, b).get(`memories/${id}`)).status).toBe(404);
    }

    // The retired memory left search with its chunks; the May memory is in it.
    const found = await runCli(stack, ['search', 'acme renewal', '--json'], { token: a });
    expect(found.code, found.stderr).toBe(0);
    const ids = (JSON.parse(found.stdout).data as Json[])
      .filter((hit) => hit.kind === 'memory')
      .map((hit) => hit.id);
    expect(ids).toContain(may);
    expect(ids).not.toContain(april);

    // One loop.merge event per decision, with ids and words only.
    const events = await stack.adminSql`
      select detail, detail::text as raw from audit_events where action = 'loop.merge' order by seq`;
    expect(events.map((event) => event.detail.decision)).toEqual(['new', 'same', 'corrects']);
    expect(events.map((event) => event.raw).join('\n')).not.toMatch(/April|May|renew/);
  });
});
