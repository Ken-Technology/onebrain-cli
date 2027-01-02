// DEV-34617: a new workspace shares what sessions teach with the whole team from the start, however
// it was made. That recall then answers with it is in acceptance/100-memory-only.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postSession, rest, runCli, type Stack, startStack } from './acceptance/helpers.ts';

let stack: Stack;
let admin: string;
beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'first');
  admin = await stack.token('admin@test');
  const made = await runCli(stack, ['admin', 'workspace', 'create', 'second'], { token: admin });
  expect([made.code, made.stderr]).toEqual([0, '']);
});
afterAll(() => stack?.stop());

const foldersOf = async (slug: string) =>
  (
    await stack.adminSql`
      select n.path, n.kind, n.access, n.visibility, n.write_policy as "writePolicy"
        from nodes n join workspaces w on w.id = n.workspace_id where w.slug = ${slug}`
  ).map((row) => ({ ...row }));

describe.each([
  ['bootstrap', 'first'],
  ['the API', 'second'],
])('a workspace made by %s', (_how, slug) => {
  const as = (token: string) => rest(stack, token, slug);

  it('has an open folder for sessions, and its audit log starts with both', async () => {
    expect(await foldersOf(slug)).toEqual([
      {
        path: 'sessions',
        kind: 'folder',
        access: 'open',
        visibility: 'workspace',
        writePolicy: 'inherit',
      },
    ]);
    const events = await stack.adminSql`
      select e.action, e.actor_principal_id = p.id as "byOwner", e.detail
        from audit_events e join workspaces w on w.id = e.workspace_id
             join principals p on p.email = 'admin@test'
       where w.slug = ${slug} order by e.seq limit 2`;
    expect(events.map((row) => ({ ...row }))).toEqual([
      { action: 'workspace.create', byOwner: true, detail: {} },
      {
        action: 'folder.create',
        byOwner: true,
        detail: { access: 'open', writePolicy: 'inherit', visibility: 'workspace' },
      },
    ]);
  });

  it('shows a session to the team, a private one to nobody else, and any under a rule to its person', async () => {
    for (const email of ['a@test', 'b@test']) {
      const added = await as(admin).post('members', { email, role: 'editor' });
      expect(added.status).toBe(201);
    }
    const [a, b] = [await stack.token('a@test'), await stack.token('b@test')];
    const send = async (content: string, more = {}) =>
      (await postSession(stack, a, content, { workspace: slug, ...more })).body;
    const shared = await send('We deploy on Tuesdays.');
    const kept = await send('My landlord raises the rent.', { private: true });
    expect([shared.folder, kept.folder]).toEqual(['sessions', null]);
    const reads = async (token: string) =>
      Promise.all(
        [shared, kept].map(async ({ id }) => (await as(token).get(`sources/${id}`)).status),
      );
    expect([await reads(a), await reads(b)]).toEqual([
      [200, 200],
      [200, 404],
    ]);
    // The rule for sessions of DEV-32612: with an active access rule, their person's alone.
    await stack.adminSql`
      insert into access_rules (workspace_id, sentence_enc, state, created_by)
      select w.id, '\\x00', 'active', p.id from workspaces w, principals p
       where w.slug = ${slug} and p.email = 'admin@test'`;
    expect([await reads(a), await reads(b)]).toEqual([
      [200, 200],
      [404, 404],
    ]);
  });

  it('keeps what an admin chose when bootstrap runs again, also none', async () => {
    const captureFolder = async () =>
      (await stack.adminSql`select capture_folder from workspaces where slug = ${slug}`)[0]
        ?.capture_folder;
    expect(await captureFolder()).toBe('sessions');
    for (const chosen of ['calls', null]) {
      const set = await as(admin).patch(`/v1/workspaces/${slug}`, { captureFolder: chosen });
      expect(set.status).toBe(200);
      await stack.bootstrap('Kenso', 'admin@test', slug);
      expect(await captureFolder()).toBe(chosen);
    }
    expect(await foldersOf(slug)).toHaveLength(1);
  });
});
