// DEV-32584: GET board-people, over the wire with real sign-ins and real keys. Who may set the
// approval is the domain's test (packages/domain/test/identity/board-people.test.ts) and the admin
// page's (admin/people.test.ts): no route sets it.
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { type Reply, type Rest, rest, type Stack, startStack } from './acceptance/helpers.ts';

let stack: Stack;
let owner: Rest; // an admin of kenso and of other
const key: Record<'board' | 'full' | 'edBot' | 'ownerBot' | 'otherBoard', string> = {} as never;
const id: Record<string, string> = {};
const lines: string[] = [];
const answers: string[] = [];

const made = async (reply: Promise<Reply>) => {
  const { status, body } = await reply;
  expect(status, JSON.stringify(body)).toBeLessThan(300);
  return body;
};
/** An agent and a key of it, made by `as`. */
async function keyOf(as: Rest, name: string, owner: string | null, scopes: string[]) {
  const agent = await made(as.post('agents', { name, ...(owner ? { owner } : {}) }));
  return (await made(as.post(`agents/${agent.id}/keys`, { scopes }))).key as string;
}
/** The list as this bearer gets it, of the workspace whose slug is in the path. */
async function ask(bearer: string, workspace = 'kenso'): Promise<Reply> {
  const reply = await rest(stack, bearer, workspace).get('board-people');
  answers.push(JSON.stringify(reply.body));
  return reply;
}
const approve = (email: string, github: string | null, workspace = 'kenso') =>
  stack.adminSql`
    update workspace_members m set board_github = ${github}
      from principals p, workspaces w
     where p.id = m.principal_id and w.id = m.workspace_id
       and p.email = ${email} and w.slug = ${workspace}`;
const KENSO = () => [
  {
    principalId: id.ed,
    email: 'ed@test',
    name: 'Ed',
    github: 'ed.hub@github.test',
    githubId: null,
  },
  { principalId: id.vi, email: 'vi@test', name: 'vi', github: 'vi@github.test', githubId: null },
];

beforeAll(async () => {
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((line) => void lines.push(String(line)));
  }
  stack = await startStack();
  await stack.bootstrap('Kenso', 'owner@test', 'kenso');
  owner = rest(stack, await stack.token('owner@test'));
  const me = await made(owner.get('/v1/me'));
  const organization = me.organizations[0].id as string;
  await made(
    owner.post(`/v1/organizations/${organization}/workspaces`, { name: 'Other', slug: 'other' }),
  );
  const there = rest(stack, await stack.token('owner@test'), 'other');
  for (const [email, role, displayName] of [
    ['ed@test', 'editor', 'Ed'],
    ['vi@test', 'viewer', undefined],
    ['plain@test', 'editor', undefined],
  ] as const) {
    id[email.split('@')[0] as string] = (
      await made(owner.post('members', { email, role, displayName }))
    ).principalId;
  }
  // boss is an admin of other alone. ed is a member there too.
  await made(there.post('members', { email: 'boss@test', role: 'admin' }));
  await made(there.post('members', { email: 'ed@test', role: 'viewer' }));

  key.board = await keyOf(owner, 'board', null, ['write']); // as the board's own keys are
  key.full = await keyOf(owner, 'team-bot', null, ['read', 'write', 'remember']);
  key.ownerBot = await keyOf(owner, 'owner-claude', 'owner@test', ['read', 'write', 'remember']);
  const ed = rest(stack, await stack.token('ed@test'));
  key.edBot = await keyOf(ed, 'ed-claude', 'ed@test', ['read', 'write']);
  key.otherBoard = await keyOf(there, 'board', null, ['write']);

  await approve('vi@test', 'vi@github.test');
  await approve('ed@test', 'ed.hub@github.test');
  // In other, ed is approved with another address, and boss with the one vi has in kenso.
  await approve('ed@test', 'ed@elsewhere.test', 'other');
  await approve('boss@test', 'vi@github.test', 'other');
});
afterAll(async () => {
  vi.restoreAllMocks();
  await stack?.stop();
});

it("answers the workspace's agent, whatever its key's scopes, with the approved members by email", async () => {
  for (const bearer of [key.board, key.full]) {
    expect(await ask(bearer)).toMatchObject({ status: 200, body: { data: KENSO() } });
  }
  const { body } = await ask(key.board);
  expect(Object.keys(body)).toEqual(['data']);
  expect(Object.keys(body.data[0])).toEqual(['principalId', 'email', 'name', 'github', 'githubId']);
});

it('answers a paused key too', async () => {
  const keyId = key.board.split('_')[1] as string;
  const [paused] = await stack.adminSql`
    update agent_keys set paused_at = now(), pause_reason = 'large_deletions'
     where key_id = ${keyId} returning key_id`;
  expect(paused?.key_id).toBe(keyId);
  try {
    expect(await ask(key.board)).toMatchObject({ status: 200, body: { data: KENSO() } });
    // Paused it is: what it writes is refused.
    const write = await rest(stack, key.board).post('folders', { path: 'paused' });
    expect(write.body.error.code).toBe('key_paused');
  } finally {
    await stack.adminSql`
      update agent_keys set paused_at = null, pause_reason = null where key_id = ${keyId}`;
  }
});

it('answers a person who is an admin, and records no event for a read', async () => {
  const events = async () =>
    (await stack.adminSql`select count(*)::int as n from audit_events`)[0]?.n as number;
  const before = await events();
  expect(await ask(await stack.token('owner@test'))).toMatchObject({
    status: 200,
    body: { data: KENSO() },
  });
  expect((await ask(key.board)).status).toBe(200);
  expect(await events()).toBe(before);
});

it("refuses a person's agent, an editor and a viewer with 403 forbidden", async () => {
  const refused: [string, string][] = [
    ["an editor's agent", key.edBot],
    ["an admin's agent", key.ownerBot],
    ['an editor', await stack.token('ed@test')],
    ['an editor nobody approved', await stack.token('plain@test')],
    ['a viewer, approved themselves', await stack.token('vi@test')],
  ];
  for (const [who, bearer] of refused) {
    const { status, body } = await ask(bearer);
    expect([who, status, body.error?.code]).toEqual([who, 403, 'forbidden']);
    expect(JSON.stringify(body)).not.toMatch(/github\.test/);
  }
  expect((await rest(stack, null).get('board-people')).status).toBe(401);
});

it('never answers with the people of another workspace', async () => {
  const OTHER = [
    { email: 'boss@test', github: 'vi@github.test' },
    { email: 'ed@test', github: 'ed@elsewhere.test' },
  ];
  // Each workspace's own key, and its own admin, get its own people.
  expect((await ask(key.otherBoard, 'other')).body.data).toMatchObject(OTHER);
  expect((await ask(await stack.token('boss@test'), 'other')).body.data).toMatchObject(OTHER);
  expect((await ask(key.board)).body.data).toEqual(KENSO());
  // A key of one with the other's slug in the path, and an admin of the other alone.
  for (const [who, bearer, workspace] of [
    ["other's key", key.otherBoard, 'kenso'],
    ["kenso's key", key.board, 'other'],
    ["other's admin", await stack.token('boss@test'), 'kenso'],
  ] as const) {
    const { status, body } = await ask(bearer, workspace);
    expect([who, status]).toEqual([who, expect.toBeOneOf([401, 403, 404])]);
    expect(body).not.toHaveProperty('data');
    expect(JSON.stringify(body)).not.toMatch(/github\.test|elsewhere\.test/);
  }
  // An admin of both gets each by the slug they ask with.
  expect((await ask(await stack.token('owner@test'), 'other')).body.data).toMatchObject(OTHER);
});

it('opens no other door to the approval: PATCH members sets none, and GET members shows none', async () => {
  for (const more of [{ boardGithub: 'door@github.test' }, { board_github: 'door@github.test' }]) {
    await owner.patch(`members/${id.plain}`, { role: 'editor', ...more });
    await rest(stack, key.full).patch(`members/${id.plain}`, { role: 'editor', ...more });
  }
  expect((await ask(key.board)).body.data).toEqual(KENSO());
  const members = await owner.get('members');
  expect(members.status).toBe(200);
  expect(JSON.stringify(members.body)).not.toMatch(/github/i);
  // And the list of members stays closed to every key.
  for (const bearer of [key.board, key.full, key.edBot]) {
    expect((await rest(stack, bearer).get('members')).status).toBe(403);
  }
});

it('drops a person with their membership, also when they are added again', async () => {
  expect((await owner.del(`members/${id.vi}`)).status).toBe(204);
  expect((await ask(key.board)).body.data).toEqual(KENSO().slice(0, 1));
  await made(owner.post('members', { email: 'vi@test', role: 'viewer' }));
  expect((await ask(key.board)).body.data).toEqual(KENSO().slice(0, 1));
});

// The API logs a request only when it is slow or fails, so there may be no line at all.
it('puts no key and no address in a log line, and no key in an answer', () => {
  expect(answers.length).toBeGreaterThan(20);
  const secrets = Object.values(key).map((one) => one.split('_')[2] as string);
  for (const text of [...lines, ...answers]) {
    for (const secret of secrets) expect(text).not.toContain(secret);
  }
  for (const line of lines) expect(line).not.toMatch(/github\.test|elsewhere\.test/);
});
