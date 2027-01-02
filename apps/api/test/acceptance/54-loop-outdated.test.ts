import { fakeEmbedding } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setEmbedding } from '../../../../packages/domain/test/loop/helpers.ts';
import { postSession, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

const OVERVIEW = 'clients/acme/overview.md';
const PLAN = 'clients/acme/plan.md';
const BODY = '# Acme\nRenewal is in March.'; // both files
const q = (path: string) => encodeURIComponent(path);
const session = (line: string) =>
  ['user: Any news on Acme?', `assistant: Yes, ${line}.`, 'user: Good, note it.'].join('\n');
const APRIL_QUOTE = 'we agreed the Acme renewal moves from March to April';
const APRIL = 'The Acme renewal moved from March to April.';
const MAY_QUOTE = 'the Acme renewal is in May, not April';
const MAY = 'The Acme renewal is in May, not April.';
const OUTDATED = 'A memory this proposal rests on was corrected or forgotten';

// The loop makes no change any more (DEV-32643), so both here are stored as it left them. Set to
// pending, as an older one stands, a person's accept of it answers 409 outdated.
describe('loop: a proposal does not outlive the memories it rests on (task 38)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let workspaceId = '';
  let april = '';
  let notes = 0;
  /** Each file's stored change, and the memory of it the case corrects or forgets. */
  const change = { [OVERVIEW]: '', [PLAN]: '' };
  let gone = '';

  const as = (token: string) => rest(stack, token);
  const versionOf = async (path: string): Promise<number> =>
    (await as(a).get(`files?path=${q(path)}`)).body.version;
  const statusOf = async (id: string): Promise<string> =>
    (await as(a).get(`improvements/${id}`)).body.status;
  /** A memory $A saves in clients/acme. */
  const saved = async (topic: string): Promise<string> => {
    notes += 1;
    const reply = await as(a).post('memories', {
      text: `${topic} (note ${notes})`,
      folder: 'clients/acme',
    });
    expect(reply.status).toBe(201);
    return reply.body.id;
  };
  /**
   * What a person who may change the file gets for a change whose memory is gone, before and after
   * a tick, which leaves the change to them (DEV-32643).
   */
  const acceptRefused = async (path: keyof typeof change) => {
    const id = change[path];
    const refused = await as(a).post(`improvements/${id}/accept`, {});
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatchObject({
      code: 'invalid_request',
      message: 'The improvement is deferred',
    });
    await stack.adminSql`
      update improvements set status = 'pending', deferred_reason = null where id = ${id}`;
    for (const tick of [false, true]) {
      if (tick) await stack.tick();
      const outdated = await as(a).post(`improvements/${id}/accept`, {});
      expect(outdated.status).toBe(409);
      expect(outdated.body.error).toEqual({ code: 'outdated', message: OUTDATED });
      expect(await statusOf(id)).toBe('pending');
      expect(await versionOf(path)).toBe(1); // nothing was published
    }
  };

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a } = await setupKenso(stack));
    const on = await runCli(
      stack,
      ['admin', 'loop', 'on', '--endpoint', 'fake', '--mode', 'direct', '--cap', '500'],
      { token: admin },
    );
    expect(on.code, on.stderr).toBe(0);
    workspaceId = (await stack.adminSql`select id from workspaces where slug = 'kenso'`)[0]?.id;
    const plan = await as(a).put('files', { path: PLAN, body: BODY, baseVersion: 0 });
    expect(plan.status).toBe(200);
    await stack.runJobs();
    // The April memory, from a first session.
    await stack.model.script([
      { answer: { items: [{ text: APRIL, quote: APRIL_QUOTE, kind: 'fact' }] } },
    ]);
    const first = await postSession(stack, a, session(APRIL_QUOTE), { folder: 'clients/acme' });
    expect(first.status).toBe(201);
    await stack.tick();
    april = (
      await stack.adminSql`select id from memories where source_item_id = ${first.body.id}`
    )[0]?.id;
    if (!april) throw new Error('the first session left no memory');

    // One waiting change on each file: the overview's rests on the April memory, the plan's on notes.
    gone = await saved('The April renewal is in the plan');
    const edit = { find: 'Renewal is in March.', with: 'Renewal is in April.' };
    change[OVERVIEW] = await stack.loopChange({
      path: OVERVIEW,
      ...edit,
      memoryIds: [april, await saved('Acme moves its renewal to April')],
    });
    change[PLAN] = await stack.loopChange({
      path: PLAN,
      ...edit,
      memoryIds: [gone, await saved('Acme plans the renewal for April')],
    });
  }, 180_000);
  afterAll(() => stack?.stop());

  it('a session says May and the merge corrects the cited April memory: nobody may accept the change, and a pending one answers 409 outdated', async () => {
    // The April memory sits where the May statement lands; the worker embeds the candidate itself.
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
    const second = await postSession(stack, a, session(MAY_QUOTE), { folder: 'clients/acme' });
    expect(second.status).toBe(201);
    await stack.tick();
    const may = (
      await stack.adminSql`select id from memories where source_item_id = ${second.body.id}`
    )[0]?.id;
    expect(may, 'the May session left no memory').toBeTruthy();
    expect((await as(a).get(`memories/${april}`)).body.status).toBe('retired');
    expect((await as(a).get(`memories/${may}`)).body).toMatchObject({
      supersedesId: april,
      validTo: null,
    });

    await acceptRefused(OVERVIEW);
  });

  it('a person forgets a cited memory: nobody may accept the change, and a pending one answers 409 outdated', async () => {
    const forgotten = await as(a).post(`memories/${gone}/forget`, { reason: 'Not true any more' });
    expect(forgotten.status).toBe(200);

    await acceptRefused(PLAN);
  });
});
