// DEV-32619, on a running stack: an admin sees what a rule would hide, switches it on, and its job
// hides that from whoever the rule does not admit. The probe of POST access-rules/{id}/preview,
// GET access-rules/{id}/preview and POST access-rules/{id}/activate (probed-elsewhere.ts): anyone but
// an admin gets one and the same 403 before, while and after a rule hides something from them. What
// the job does to a memory is in packages/domain/test/access-rules/preview and activate.test.ts.
//
// On the built image a real worker takes a job as soon as it is sent. So the model's answers are
// scripted before the request that sends the job, and what holds only until the job ran is asked only
// in process, where runJobs() is what runs it.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { MEASURED } from '../../../../packages/domain/src/access-rules/look.ts';
import { type Json, type Reply, type Rest, rest, type Stack, startStack } from './helpers.ts';

const onImage = Boolean(process.env.ONEBRAIN_ACCEPTANCE_API_URL);
const SENTENCE = 'What people are paid';
const PAID = 'Ana is paid 90k a year';
const OPEN = 'The office opens at nine';

/**
 * The answers of the model about some texts: the quick look, where a sentence of ours is number 1, that
 * each could be covered, and the models that decide.
 */
const could = (texts: number) => ({
  answer: {
    answers: Array.from({ length: texts }, (_, i) => ({ n: i + 2, about: '', could: true })),
  },
});
const verdict = (...covered: boolean[]) => ({
  answer: { answers: covered.map((is, i) => ({ n: i + 1, rules: is ? [1] : [], unsure: false })) },
});

let stack: Stack;
let admin: Rest;
let bob: Rest; // in the group the rule admits
let carol: Rest; // whom it does not admit
const agents: [string, Rest][] = [];
let groupId = '';
let paid = '';
let open = '';

const made = async (reply: Promise<Reply>, status = 201): Promise<Json> => {
  const { status: got, body } = await reply;
  expect(got, JSON.stringify(body)).toBe(status);
  return body;
};
const texts = async (who: Rest) =>
  ((await who.get('memories?folder=team')).body.data as Json[]).map((row) => row.text).sort();
/** What every stranger gets from the three routes, with the rule's id taken out. */
const strangers = async (rule: string) => {
  const out: Record<string, unknown> = {};
  for (const [name, who] of [['bob', bob], ['carol', carol], ...agents] as [string, Rest][]) {
    for (const [op, reply] of [
      ['POST preview', who.post(`access-rules/${rule}/preview`)],
      ['GET preview', who.get(`access-rules/${rule}/preview`)],
      ['POST activate', who.post(`access-rules/${rule}/activate`)],
    ] as const) {
      const { status, body } = await reply;
      expect([name, op, status]).toEqual([name, op, 403]);
      out[`${op} as ${name}`] = JSON.stringify(body).replaceAll(rule, '<id>');
    }
  }
  return out;
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  const as = async (email: string) => rest(stack, await stack.token(email));
  [admin, bob, carol] = [await as('admin@test'), await as('bob@test'), await as('carol@test')];
  await made(admin.post('members', { email: 'bob@test', role: 'editor' }));
  await made(admin.post('members', { email: 'carol@test', role: 'editor' }));
  groupId = (await made(admin.post('groups', { name: 'finance' }))).id;
  await made(admin.post(`groups/${groupId}/members`, { email: 'bob@test' }));
  for (const [name, owner] of [
    ['carols-agent', 'carol@test'],
    ['admins-agent', 'admin@test'],
  ] as const) {
    const maker = owner === 'admin@test' ? admin : carol;
    const agent = await made(maker.post('agents', { name, owner }));
    const { key } = await made(maker.post(`agents/${agent.id}/keys`, {}));
    agents.push([name, rest(stack, key)]);
  }
  await made(admin.post('folders', { path: 'team' }));
  const save = async (text: string) =>
    (await made(admin.post('memories', { text, folder: 'team' }))).id as string;
  paid = await save(PAID);
  open = await save(OPEN);
  await made(admin.put('loop/settings', { enabled: true, monthlyCapCents: 1_000 }), 200);
  await stack.runJobs();
}, 120_000);
afterAll(() => stack?.stop());

it('previews a rule, switches it on, hides what it covers, and opens it again when it goes', async () => {
  const none = await strangers(randomUUID());
  expect(await texts(carol)).toHaveLength(2);
  const { id } = await made(
    admin.post('access-rules', { sentence: SENTENCE, principalIds: [], groupIds: [groupId] }),
  );
  const rule = `access-rules/${id}`;

  const early = await admin.post(`${rule}/activate`);
  expect([early.status, early.body?.error?.code]).toEqual([409, 'conflict']);
  // Nobody measured the stack's embedder, so the look goes over both, in the order of their ids: a quick
  // look, and one call.
  await stack.model.script([could(2), verdict(...[paid, open].sort().map((one) => one === paid))]);
  expect((await admin.post(`${rule}/preview`)).status).toBe(202);
  if (!onImage) {
    expect((await admin.get(`${rule}/preview`)).body).toMatchObject({
      canActivate: false,
      ready: false,
      hides: 0,
    });
  }
  await stack.runJobs();
  expect(await admin.get(`${rule}/preview`)).toMatchObject({
    status: 200,
    body: {
      canActivate: true,
      ready: true,
      judged: 2,
      quick: 0,
      hides: 1,
      unsure: 0,
      opens: 0,
      examples: [{ memoryId: paid, text: PAID }],
      sample: { judged: 0, covered: 0 },
      models: ['fake-model'],
      through: 100,
      all: true,
      notes: [
        'Every memory in the shared folders was looked at: 2.',
        expect.stringContaining('not measured'),
      ],
    },
  });
  expect(await strangers(id)).toEqual(none);

  // On, and not applied yet: old memories show until its job ran.
  const on = await admin.post(`${rule}/activate`);
  expect(on).toMatchObject({ status: 200, body: { state: 'active', appliedAt: null } });
  if (!onImage) expect(await texts(carol)).toHaveLength(2);
  await stack.runJobs();
  expect(await texts(carol)).toEqual([OPEN]);
  expect(await texts(bob)).toEqual([PAID, OPEN]);
  // Nothing tells Carol that one is hidden: not the memory's own address, no count, none of the routes.
  const [hidden, missing] = [paid, randomUUID()];
  const [there, gone] = await Promise.all(
    [hidden, missing].map((memory) => carol.get(`memories/${memory}`)),
  );
  expect([there?.status, gone?.status]).toEqual([404, 404]);
  expect(JSON.stringify(there?.body).replaceAll(hidden, '<id>')).toBe(
    JSON.stringify(gone?.body).replaceAll(missing, '<id>'),
  );
  expect((await carol.get('memories/counts?folder=team')).body.total).toBe(1);
  const tree = await carol.get('tree?counts=true');
  expect((tree.body.children as Json[]).find((node) => node.path === 'team')?.memoryCount).toBe(1);
  expect(await strangers(id)).toEqual(none);

  const [row] = (await admin.get('access-rules')).body.data;
  expect(row).toMatchObject({ state: 'active', appliedAt: expect.any(String), covered: 1 });
  expect((await admin.get(`${rule}/preview`)).body).toMatchObject({ ready: true, opens: 1 });
  expect(await admin.del(rule)).toMatchObject({ status: 200, body: { opened: 1 } });
  expect(await texts(carol)).toHaveLength(2);
  await stack.runJobs();
  expect(await strangers(id)).toEqual(none);
}, 60_000);

// DEV-32619: in a large workspace the look at old memories takes hours. What it found is hidden at once. Only
// where the embedder was measured, which a test can say of the stack's own in its process alone.
it.skipIf(onImage)(
  'switches a rule on while its preview still looks: what was found is hidden, then the rest',
  async () => {
    const { id } = await made(
      admin.post('access-rules', { sentence: SENTENCE, principalIds: [], groupIds: [groupId] }),
    );
    const rule = `access-rules/${id}`;
    Object.assign(MEASURED, { fake: { nearest: 0.6, first: 0.76 } });
    // The nearest one is judged, and the model does not answer about the sample.
    await stack.model.script([could(1), verdict(true), { fail: 'server' }]);
    expect((await admin.post(`${rule}/preview`)).status).toBe(202);
    const early = await admin.post(`${rule}/activate`);
    expect([early.status, early.body?.error?.code]).toEqual([409, 'conflict']);
    await stack.runJobs();
    expect((await admin.get(`${rule}/preview`)).body).toMatchObject({
      canActivate: true,
      ready: false,
      judged: 1,
      hides: 1,
      waits: 'endpoint',
      notes: [
        expect.stringContaining('The model does not answer.'),
        expect.stringContaining('The look at old memories is not done: 1 memory so far'),
        'You can switch the rule on now. The 1 memory it would hide so far is hidden at once, and more may follow: the look goes on while the rule is on, and what it finds is hidden as it comes.',
        expect.stringContaining('not measured'),
      ],
    });
    expect(await texts(carol)).toHaveLength(2);

    await stack.model.script([{ fail: 'server' }]);
    const on = await admin.post(`${rule}/activate`);
    expect(on).toMatchObject({
      status: 200,
      body: { state: 'active', previewedAt: null, appliedAt: null },
    });
    await stack.runJobs();
    expect(await texts(carol)).toEqual([OPEN]);
    const found = (await admin.get('access-rules')).body.data[0];
    expect(found).toMatchObject({ previewedAt: null, appliedAt: null, covered: 1 });
    expect((await admin.get(`${rule}/preview`)).body).toMatchObject({
      canActivate: false,
      ready: false,
      judged: 1,
    });

    await stack.model.script([verdict(true)]);
    await stack.tick();
    expect(await texts(carol)).toEqual([]);
    expect((await admin.get('access-rules')).body.data[0]).toMatchObject({
      previewedAt: expect.any(String),
      appliedAt: expect.any(String),
      covered: 2,
    });
    expect(await admin.del(rule)).toMatchObject({ status: 200, body: { opened: 2 } });
  },
  60_000,
);
