// Web wiring, Stage 3, task 69a: GET nodes/meta, PATCH nodes/meta and POST nodes/reviewed over
// REST, the Node fields in GET tree, and what a caller without access gets (a missing node's reply).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Reply, rest, type Stack, setupKenso, startStack } from './helpers.ts';

const SECRET = 'Plan for the 2027 price change';
/** The UTC date `offset` days from now, YYYY-MM-DD: the server's today plus offset. */
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

describe('Node metadata over REST (web 69a)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    for (const path of ['notes/plan.md', 'notes/old.md']) {
      const put = await rest(stack, a).put('files', { path, body: `# ${path}`, baseVersion: 0 });
      if (put.status !== 200) throw new Error(`${path}: ${put.status} ${JSON.stringify(put.body)}`);
    }
  });
  afterAll(() => stack?.stop());

  const shown = (reply: Reply, typed: string) =>
    JSON.stringify(reply.body).replaceAll(typed, '<path>');

  it('GET nodes/meta reads an untouched file as empty, with what the caller may change', async () => {
    const reply = await rest(stack, a).get('nodes/meta?path=notes/plan.md');
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(reply.body).toEqual({
      path: 'notes/plan.md',
      tags: [],
      sensitivity: null,
      description: null,
      reviewBy: null,
      reviewEveryDays: null,
      reviewEvery: null,
      reviewedAt: null,
      reviewedBy: null,
      can: { edit: true, manage: false },
    });
  });

  it('PATCH nodes/meta sets tags and a description for an editor, refuses sensitivity, and GET tree shows the tags but never the description', async () => {
    const set = await rest(stack, a).patch('nodes/meta', {
      path: 'notes/plan.md',
      tags: ['pricing', 'plan'],
      description: SECRET,
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body).toMatchObject({ tags: ['plan', 'pricing'], description: SECRET });
    const refused = await rest(stack, a).patch('nodes/meta', {
      path: 'notes/plan.md',
      sensitivity: 'confidential',
    });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('forbidden');
    const tree = await rest(stack, b).get('tree?path=notes');
    expect(tree.status).toBe(200);
    expect(JSON.stringify(tree.body)).not.toContain(SECRET);
    const plan = tree.body.children.find((node: { path: string }) => node.path === 'notes/plan.md');
    expect(plan).toMatchObject({
      tags: ['plan', 'pricing'],
      sensitivity: null,
      reviewBy: null,
      original: null,
    });
    // Every reader of the file reads the description.
    const read = await rest(stack, b).get('nodes/meta?path=notes/plan.md');
    expect(read.body).toMatchObject({ description: SECRET });
  });

  it("POST nodes/reviewed moves the review date by the folder's cadence", async () => {
    const cadence = await rest(stack, admin).patch('nodes/meta', {
      path: 'notes',
      reviewEveryDays: 90,
      sensitivity: 'internal',
    });
    expect(cadence.status, JSON.stringify(cadence.body)).toBe(200);
    expect(cadence.body).toMatchObject({ sensitivity: 'internal', can: { manage: true } });
    const marked = await rest(stack, b).post('nodes/reviewed', { path: 'notes/old.md' });
    expect(marked.status, JSON.stringify(marked.body)).toBe(200);
    expect(marked.body).toMatchObject({
      reviewBy: day(90),
      reviewEvery: { days: 90, from: 'notes' },
      reviewedBy: { displayName: 'b' },
    });
    const tree = await rest(stack, b).get('tree?path=notes');
    const old = tree.body.children.find((node: { path: string }) => node.path === 'notes/old.md');
    expect(old).toMatchObject({ reviewBy: day(90) });
    expect(tree.body.node).toMatchObject({ sensitivity: 'internal' });
  });

  it("answers b's GET nodes/meta, PATCH nodes/meta and POST nodes/reviewed on a restricted file as a missing file's", async () => {
    const hidden = 'clients/acme/overview.md';
    const missing = 'clients/acme/nothing.md';
    const pairs: [Reply, Reply][] = [
      [
        await rest(stack, b).get(`nodes/meta?path=${hidden}`),
        await rest(stack, b).get(`nodes/meta?path=${missing}`),
      ],
      [
        await rest(stack, b).patch('nodes/meta', { path: hidden, tags: ['x'] }),
        await rest(stack, b).patch('nodes/meta', { path: missing, tags: ['x'] }),
      ],
      [
        await rest(stack, b).post('nodes/reviewed', { path: hidden }),
        await rest(stack, b).post('nodes/reviewed', { path: missing }),
      ],
    ];
    for (const [h, m] of pairs) {
      expect(h.status).toBe(404);
      expect(m.status).toBe(404);
      expect(shown(h, hidden)).toBe(shown(m, missing));
    }
    // a, through acme-team's grant, reads it.
    expect((await rest(stack, a).get(`nodes/meta?path=${hidden}`)).status).toBe(200);
  });

  it('refuses a bad tag and the workspace root with 400', async () => {
    const bad = await rest(stack, a).patch('nodes/meta', {
      path: 'notes/plan.md',
      tags: ['Not OK'],
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('invalid_request');
    const root = await rest(stack, a).get('nodes/meta?path=');
    expect(root.status).toBe(400);
    expect(root.body.error.code).toBe('invalid_request');
  });
});
