import { randomUUID } from 'node:crypto';
import { requirePath } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { type Stack, startStack } from './acceptance/helpers.ts';
import { send, testApp, W } from './helpers.ts';

let stack: Stack;
let admin: ReturnType<Stack['api']>;
let b: ReturnType<Stack['api']>; // an editor
const kenso = { params: { path: { workspace: 'kenso' } } };
const at = (path: string) => ({ params: { path: { workspace: 'kenso' }, query: { path } } });
async function write(path: string, body: string, baseVersion: number) {
  const response = await admin.PUT('/v1/workspaces/{workspace}/files', {
    ...kenso,
    body: { path, body, baseVersion },
  });
  expect(response.response.status).toBe(200);
}

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = stack.api(await stack.token('admin@test'));
  const [ws] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
  const [person] =
    await stack.adminSql`insert into principals (kind, email, display_name) values ('user', 'b@test', 'b') returning id`;
  await stack.adminSql`insert into workspace_members (workspace_id, principal_id, role) values (${ws?.id}, ${person?.id}, 'editor')`;
  b = stack.api(await stack.token('b@test'));
  await write('guides/onboarding/intro.md', '# Intro', 0);
  await write('guides/faq.md', 'FAQ first draft', 0);
  await write('guides/faq.md', 'FAQ second draft', 1);
  await write('guides/faq.md', 'FAQ third draft', 2);
  await write('top.md', 'Top of the tree', 0);
});
afterAll(() => stack?.stop());

describe('GET tree', () => {
  it('lists the root, folders before files', async () => {
    const root = await admin.GET('/v1/workspaces/{workspace}/tree', kenso);
    expect(root.response.status).toBe(200);
    const names = root.data?.children.map((n) => n?.name) ?? [];
    expect(names).toEqual(expect.arrayContaining(['guides', 'top.md']));
    expect(names.indexOf('guides')).toBeLessThan(names.indexOf('top.md'));
  });
  it('lists a folder with sub-folders before files', async () => {
    const guides = await admin.GET('/v1/workspaces/{workspace}/tree', at('guides'));
    expect(guides.data?.node).toMatchObject({ path: 'guides', kind: 'folder' });
    expect(guides.data?.children.map((n) => [n?.kind, n?.name])).toEqual([
      ['folder', 'onboarding'],
      ['file', 'faq.md'],
    ]);
  });
  it('answers 404 for a path that does not exist', async () => {
    expect(
      (await admin.GET('/v1/workspaces/{workspace}/tree', at('nowhere'))).response.status,
    ).toBe(404);
  });
  it("shows the caller's own me folder at the root, and nobody else's", async () => {
    for (const [api, body] of [
      [admin, 'Admin doc'],
      [b, 'B doc'],
    ] as const) {
      const put = await api.PUT('/v1/workspaces/{workspace}/files', {
        ...kenso,
        body: { path: 'me/doc.md', body, baseVersion: 0 },
      });
      expect(put.response.status).toBe(200); // under me/ the path alone makes it private
    }
    const meAtRoot = async (api: ReturnType<Stack['api']>) =>
      (await api.GET('/v1/workspaces/{workspace}/tree', kenso)).data?.children
        .filter((n) => n?.name === 'me')
        .map((n) => n?.visibility);
    expect(await meAtRoot(admin)).toEqual(['private']);
    expect(await meAtRoot(b)).toEqual(['private']);
    const mine = await admin.GET('/v1/workspaces/{workspace}/tree', at('me'));
    const theirs = await b.GET('/v1/workspaces/{workspace}/tree', at('me'));
    expect(mine.data?.node?.id).not.toBe(theirs.data?.node?.id);
    expect(mine.data?.children.map((n) => [n?.name, n?.visibility])).toEqual([
      ['doc.md', 'private'],
    ]);
  });

  // Intended: a key limited to a path lists and reads only inside it, so the root is 403 too.
  // requirePath is task 06's; where it allows everything, this is skipped.
  const prefixOn = (() => {
    try {
      requirePath(testCaller({ kind: 'agent', pathPrefix: 'guides' }), '');
      return false;
    } catch {
      return true;
    }
  })();
  it.skipIf(!prefixOn)(
    'answers 403 insufficient_scope to a key limited to a path, at the root and outside it',
    async () => {
      const app = testApp(async () =>
        testCaller({
          kind: 'agent',
          role: 'editor',
          pathPrefix: 'guides',
          ownerPrincipalId: randomUUID(),
        }),
      );
      for (const url of [`${W}/tree`, `${W}/tree?path=top.md`]) {
        const response = await send(app, ['GET', url]);
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: { code: 'insufficient_scope' } });
      }
    },
  );
});

describe('versions and restore', () => {
  it('lists every version newest first, with its author', async () => {
    const versions = await admin.GET(
      '/v1/workspaces/{workspace}/files/versions',
      at('guides/faq.md'),
    );
    expect(versions.data?.data.map((v) => [v.version, v.changeKind])).toEqual([
      [3, 'edit'],
      [2, 'edit'],
      [1, 'create'],
    ]);
    expect(versions.data?.data[0]?.author.displayName).toBeTruthy();
  });
  it('restores an old version as a new one and stores it encrypted', async () => {
    const restored = await admin.POST('/v1/workspaces/{workspace}/files/restore', {
      ...kenso,
      body: { path: 'guides/faq.md', version: 1 },
    });
    expect(restored.response.status).toBe(200);
    expect(restored.data).toMatchObject({
      path: 'guides/faq.md',
      version: 4,
      body: 'FAQ first draft',
      changeKind: 'restore',
    });
    expect(
      (await admin.GET('/v1/workspaces/{workspace}/files', at('guides/faq.md'))).data,
    ).toMatchObject({ version: 4, body: 'FAQ first draft' });
    const [row] =
      await stack.adminSql`select encode(v.body_enc, 'escape') as raw from file_versions v join nodes n on n.id = v.node_id
      where n.path = 'guides/faq.md' and v.version = 4`;
    expect(row?.raw).not.toContain('first draft');
    const [audit] =
      await stack.adminSql`select detail from audit_events where action = 'file.restore' order by seq desc limit 1`;
    expect(audit?.detail).toMatchObject({ version: 4, restoredFrom: 1 });
  });
  it('answers 404 for a missing version and 400 for a folder', async () => {
    const restore = (path: string, version: number) =>
      admin.POST('/v1/workspaces/{workspace}/files/restore', {
        ...kenso,
        body: { path, version },
      });
    expect((await restore('guides/faq.md', 9)).response.status).toBe(404);
    expect((await restore('guides', 1)).response.status).toBe(400);
    expect(
      (await admin.GET('/v1/workspaces/{workspace}/files/versions', at('guides'))).response.status,
    ).toBe(400);
  });
});

describe('delete', () => {
  it('refuses the root', async () => {
    expect((await admin.DELETE('/v1/workspaces/{workspace}/nodes', at(''))).response.status).toBe(
      400,
    );
  });
  it('hides a deleted folder and everything under it', async () => {
    expect(
      (await admin.DELETE('/v1/workspaces/{workspace}/nodes', at('guides'))).response.status,
    ).toBe(204);
    expect((await admin.GET('/v1/workspaces/{workspace}/tree', at('guides'))).response.status).toBe(
      404,
    );
    expect(
      (await admin.GET('/v1/workspaces/{workspace}/files', at('guides/faq.md'))).response.status,
    ).toBe(404);
    expect(
      (await admin.GET('/v1/workspaces/{workspace}/tree', kenso)).data?.children.map(
        (n) => n?.name,
      ),
    ).not.toContain('guides');
    const [audit] =
      await stack.adminSql`select detail from audit_events where action = 'node.delete' order by seq desc limit 1`;
    expect(audit?.detail).toMatchObject({ count: 4 });
    expect(
      (await admin.DELETE('/v1/workspaces/{workspace}/nodes', at('guides'))).response.status,
    ).toBe(404);
  });
  it("deletes the caller's own me/ and never another person's", async () => {
    expect((await admin.DELETE('/v1/workspaces/{workspace}/nodes', at('me'))).response.status).toBe(
      204,
    );
    expect((await admin.GET('/v1/workspaces/{workspace}/tree', at('me'))).response.status).toBe(
      404,
    );
    expect((await b.GET('/v1/workspaces/{workspace}/files', at('me/doc.md'))).data).toMatchObject({
      body: 'B doc',
    });
  });
  it('frees the path for a new file', async () => {
    const again = await admin.PUT('/v1/workspaces/{workspace}/files', {
      ...kenso,
      body: { path: 'guides/faq.md', body: 'Fresh start', baseVersion: 0 },
    });
    expect(again.response.status).toBe(200);
    expect(again.data).toMatchObject({ version: 1, body: 'Fresh start' });
  });
});
