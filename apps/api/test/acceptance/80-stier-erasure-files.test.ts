// Task 49 (erasure-files, D28; acceptance step 11 for file versions): POST erasure masks the term
// in every version of every file, in proposals, descriptions and skill frontmatter, deletes the
// original of each version that held it, and leaves the masked live version for the sweep to
// index again.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PDF } from '../../../../packages/domain/test/originals/bytes.ts';
import { rest, type Stack, setupKenso, startStack } from './helpers.ts';

const NOTES = 'clients/acme/jane.md';
const CONTRACT = 'clients/acme/contract.pdf';
const q = encodeURIComponent;

describe('80. S-tier: erase a person from the file versions', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };
  let workspaceId: string;

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    const [ws] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
    workspaceId = ws?.id;
  });
  afterAll(() => stack?.stop());

  /** The encrypted columns of the workspace whose text holds `needle`, any case: one entry per row. */
  const holding = async (needle: string) => {
    const rows = await stack.adminSql`
      select 'memories.text_enc' as col, id, text_enc as bytes from memories where workspace_id = ${workspaceId}
      union all select 'source_items.content_enc', id, content_enc from source_items where workspace_id = ${workspaceId}
      union all select 'chunks.text_enc', id, text_enc from chunks where workspace_id = ${workspaceId}
      union all select 'file_versions.body_enc', id, body_enc from file_versions where workspace_id = ${workspaceId}
      union all select 'improvements.title_enc', id, title_enc from improvements where workspace_id = ${workspaceId}
      union all select 'improvements.why_enc', id, why_enc from improvements where workspace_id = ${workspaceId}
      union all select 'improvements.new_body_enc', id, new_body_enc from improvements where workspace_id = ${workspaceId}
      union all select 'improvements.edits_enc', id, edits_enc from improvements
                 where workspace_id = ${workspaceId} and edits_enc is not null
      union all select 'node_meta.description_enc', node_id, description_enc from node_meta
                 where workspace_id = ${workspaceId} and description_enc is not null
      union all select 'skill_versions.frontmatter_enc', id, frontmatter_enc from skill_versions
                 where workspace_id = ${workspaceId}`;
    const found: string[] = [];
    for (const row of rows) {
      const text = await stack.decrypt(workspaceId, row.col, row.id, row.bytes);
      if (text.toLowerCase().includes(needle.toLowerCase())) found.push(row.col);
    }
    return found;
  };
  const upload = async (path: string, body: string) => {
    const form = new FormData();
    form.append('path', path);
    form.append('baseVersion', '0');
    form.append('body', body);
    form.append('file', new File([PDF], 'upload', { type: 'application/octet-stream' }));
    const response = await fetch(`${stack.url}/v1/workspaces/kenso/files/original`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokens.a}` },
      body: form,
    });
    return response.status;
  };
  const original = async (path: string) =>
    (
      await fetch(`${stack.url}/v1/workspaces/kenso/files/original?path=${q(path)}`, {
        headers: { Authorization: `Bearer ${tokens.a}` },
      })
    ).status;

  it('POST erasure for a name leaves no file version containing it, and no original of one that did', async () => {
    const put = (body: string, baseVersion: number) =>
      rest(stack, tokens.a).put('files', { path: NOTES, body, baseVersion });
    expect((await put('# Jane\nJane Doe signed the renewal.', 0)).status).toBe(200);
    expect((await put('# Jane\nJane Doe signed the renewal in May.', 1)).status).toBe(200);
    expect(await upload(CONTRACT, 'Contract signed by Jane Doe.')).toBe(200);
    expect(await original(CONTRACT)).toBe(200);
    const described = await rest(stack, tokens.a).patch('nodes/meta', {
      path: NOTES,
      description: 'Notes kept for Jane Doe.',
    });
    expect(described.status).toBe(200);
    await stack.runJobs(); // the chunk jobs
    const before = await holding('jane doe');
    expect(before).toContain('chunks.text_enc');
    expect(before).toContain('node_meta.description_enc');

    const asked = await rest(stack, tokens.admin).post('erasure', { name: 'Jane Doe' });
    expect(asked.status).toBe(202);
    await stack.runJobs();
    const done = await rest(stack, tokens.admin).get(`erasure/${asked.body.id}`);
    // No loop tick runs here, so no proposal or skill release holds the name; the domain test
    // packages/domain/test/erasure/files.test.ts proves both are masked and counted.
    expect(done.body).toMatchObject({
      state: 'done',
      counts: { fileVersions: 3, improvements: 0, descriptions: 1, skillVersions: 0 },
    });

    expect(await holding('jane doe')).toEqual([]);
    const notes = await rest(stack, tokens.a).get(`files?path=${q(NOTES)}`);
    expect(notes.body).toMatchObject({
      version: 2,
      body: '# Jane\n[erased] signed the renewal in May.',
    });
    expect(await original(CONTRACT)).toBe(404);
    const [blobs] = await stack.adminSql`
      select count(*)::int as n from file_blobs b join nodes n on n.id = b.node_id where n.path = ${CONTRACT}`;
    expect(blobs?.n).toBe(0);
  });

  it('the masked live version has no chunks until the sweep indexes it again', async () => {
    const [row] = await stack.adminSql`
      select fv.id from file_versions fv
        join nodes n on n.id = fv.node_id and fv.version = n.current_version
       where n.path = ${NOTES}`;
    const [chunks] =
      await stack.adminSql`select count(*)::int as n from chunks where owner_id = ${row?.id}`;
    expect(chunks?.n).toBe(0);
    await stack.adminSql`update file_versions set created_at = now() - interval '1 hour' where id = ${row?.id}`;
    const owners = await stack.adminSql`select owner_id from unchunked_owners()`;
    expect(owners.map((owner) => owner.owner_id)).toContain(row?.id);
  });
});
