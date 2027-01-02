// Stage 3's new fields on shapes that exist (web 60b): sent in every reply, empty where there is
// nothing to say. Nothing here has a tag, an original or a reviewer, so this stays true after the
// tasks that fill the fields land. No later task needs to edit this file.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Stack, startStack } from './acceptance/helpers.ts';

let stack: Stack;
let admin: ReturnType<Stack['api']>;
const kenso = { params: { path: { workspace: 'kenso' } } };
const at = (path: string) => ({ params: { path: { workspace: 'kenso' }, query: { path } } });

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  const token = await stack.token('admin@test');
  admin = stack.api(token);
  const written = await admin.PUT('/v1/workspaces/{workspace}/files', {
    ...kenso,
    body: { path: 'handbook/pto.md', body: 'Twenty days a year', baseVersion: 0 },
  });
  expect(written.response.status).toBe(200);
  expect(written.data).toMatchObject({ original: null });
  await stack.propose(token, {
    path: 'handbook/pto.md',
    body: 'Twenty-five days a year',
    baseVersion: 1,
    propose: true,
  });
});
afterAll(() => stack?.stop());

it('sends a node its four new fields empty: at the path, among the children, and from a folder write', async () => {
  const empty = { original: null, tags: [], sensitivity: null, reviewBy: null };
  const tree = await admin.GET('/v1/workspaces/{workspace}/tree', at('handbook'));
  expect(tree.data?.node).toMatchObject(empty);
  expect(tree.data?.children).toEqual([expect.objectContaining({ name: 'pto.md', ...empty })]);
  const folder = await admin.POST('/v1/workspaces/{workspace}/folders', {
    ...kenso,
    body: { path: 'handbook/old' },
  });
  expect(folder.data).toMatchObject(empty);
});

it('sends a file its original as null, and a listed improvement its reviewers as an empty list', async () => {
  const file = await admin.GET('/v1/workspaces/{workspace}/files', at('handbook/pto.md'));
  expect(file.data).toMatchObject({ version: 1, original: null });
  const pending = await admin.GET('/v1/workspaces/{workspace}/improvements', kenso);
  expect(pending.data?.data).toEqual([
    expect.objectContaining({ path: 'handbook/pto.md', reviewers: [] }),
  ]);
});
