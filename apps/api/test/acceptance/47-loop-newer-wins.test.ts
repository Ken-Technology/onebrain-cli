import { fakeEmbedding } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setEmbedding } from '../../../../packages/domain/test/loop/helpers.ts';
import {
  type Json,
  postSession,
  type Reply,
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
const MAY_QUOTE = 'the Acme renewal is in May, not April';
const MAY = 'The Acme renewal is in May, not April.';
const LATE_QUOTE = 'the Acme renewal is set for April';
const LATE = 'The Acme renewal is set for April.';
const DAY = 86_400_000;

/** postSession with the time the session took place, as `onebrain capture` sends it (the transcript's last write). */
async function postSessionAt(
  stack: Stack,
  token: string,
  content: string,
  occurredAt: string,
): Promise<Reply> {
  const form = new FormData();
  form.append('kind', 'session');
  form.append('folder', 'clients/acme');
  form.append('occurredAt', occurredAt);
  form.append('content', new File([content], 'session.txt', { type: 'text/plain' }));
  const response = await fetch(`${stack.url}/v1/workspaces/kenso/sources`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  return { status: response.status, body: await response.json(), headers: response.headers };
}

describe('newer wins (step 29)', () => {
  let stack: Stack;
  let a = '';
  let b = '';
  let workspaceId = '';
  let firstSource = '';
  let maySource = '';
  let mayCapturedAt = '';
  let april = '';
  let may = '';

  // Steps 1 to 3 and 7 as tasks 04 and 10 run them: the loop on in direct mode, an April memory
  // from a first session, then a May session that corrects it. Neither session sends occurredAt,
  // so each took place when it was captured, and the May session is the newer.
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
    const third = await postSession(stack, a, session(MAY_QUOTE), { folder: 'clients/acme' });
    maySource = third.body.id;
    mayCapturedAt = third.body.createdAt;
    await stack.tick();
    may = (await stack.adminSql`select id from memories where source_item_id = ${maySource}`)[0]
      ?.id;
    if (!may) throw new Error('step 7 left no memory');
  }, 120_000);
  afterAll(() => stack?.stop());

  const live = async () =>
    (await stack.adminSql`select id from memories where valid_to is null order by created_at`).map(
      (row) => row.id,
    );

  it('7. (setup) the newer May session still retires the April memory and supersedes it', async () => {
    const old = await rest(stack, a).get(`memories/${april}`);
    expect(old.body.status).toBe('retired');
    expect(old.body.validTo).not.toBeNull();
    expect((await rest(stack, a).get(`memories/${may}`)).body).toMatchObject({
      text: MAY,
      supersedesId: april,
      validTo: null,
      status: 'unreviewed',
    });
    expect(await live()).toEqual([may]);
  });

  it('29. late capture: a session that took place before the May session says April; the May memory stays live and the April statement is saved retired', async () => {
    // The May memory sits where the late statement lands; the worker embeds the candidate itself.
    await setEmbedding(
      stack.adminSql,
      workspaceId,
      { kind: 'memory', id: may },
      fakeEmbedding(LATE),
    );
    const before = (await stack.model.calls()).length;
    await stack.model.script([
      { answer: { items: [{ text: LATE, quote: LATE_QUOTE, kind: 'fact' }] } },
      { answer: { decision: 'corrects', memoryId: may } },
    ]);
    // It took place a day before the May session, and is captured after it.
    const tookPlace = new Date(Date.parse(mayCapturedAt) - DAY).toISOString();
    const posted = await postSessionAt(stack, a, session(LATE_QUOTE), tookPlace);
    expect(posted.status).toBe(201);
    await stack.tick();

    // The May memory is still live, and nothing about it changed.
    const kept = await rest(stack, a).get(`memories/${may}`);
    expect(kept.status).toBe(200);
    expect(kept.body).toMatchObject({
      text: MAY,
      status: 'unreviewed',
      validTo: null,
      supersedesId: april,
    });
    const mayQuotes =
      await stack.adminSql`select source_item_id from memory_evidence where memory_id = ${may}`;
    expect(mayQuotes.map((row) => row.source_item_id)).toEqual([maySource]);

    // The April statement is saved, with its quote, and with valid_to set.
    const late = (
      await stack.adminSql`select id from memories where source_item_id = ${posted.body.id}`
    )[0]?.id;
    expect(late).toBeTruthy();
    const saved = await rest(stack, a).get(`memories/${late}`);
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({
      text: LATE,
      status: 'retired',
      supersedesId: null,
      folder: 'clients/acme',
    });
    expect(saved.body.validTo).not.toBeNull();
    const lateQuotes =
      await stack.adminSql`select source_item_id from memory_evidence where memory_id = ${late}`;
    expect(lateQuotes.map((row) => row.source_item_id)).toEqual([posted.body.id]);
    expect(await live()).toEqual([may]);

    // The label came from a real merge call that offered the May memory, under the new prompt.
    const calls = (await stack.model.calls()).slice(before);
    expect(calls).toHaveLength(2);
    const merge = (calls[1]?.messages ?? []).map((message: Json) => message.content).join('\n');
    expect(merge).toContain(`<memory id="m1">\n${MAY}`);
    expect(merge).toContain(LATE);
    expect(merge).toContain('These are not corrections');

    // b@test, outside acme-team, gets 404; a@test does not find the retired statement in search.
    expect((await rest(stack, b).get(`memories/${late}`)).status).toBe(404);
    const found = await runCli(stack, ['search', 'acme renewal', '--json'], { token: a });
    expect(found.code, found.stderr).toBe(0);
    const ids = (JSON.parse(found.stdout).data as Json[])
      .filter((hit) => hit.kind === 'memory')
      .map((hit) => hit.id);
    expect(ids).toContain(may);
    expect(ids).not.toContain(late);

    // One loop.merge event per decision: which side stayed and which memory was named, no text.
    const events = await stack.adminSql`
      select detail::text as raw from audit_events where action = 'loop.merge' order by seq`;
    expect(events.map((event) => JSON.parse(event.raw))).toEqual([
      { decision: 'new', sourceId: firstSource },
      { decision: 'corrects', sourceId: maySource, kept: 'new', memoryId: april },
      { decision: 'corrects', sourceId: posted.body.id, kept: 'existing', memoryId: may },
    ]);
    // No text and no time: an ISO date never fits a uuid's groups, so this cannot hit an id.
    expect(events.map((event) => event.raw).join('\n')).not.toMatch(
      /April|May|renew|\d{4}-\d\d-\d\dT/,
    );
  });
});
