// Task 50 (secrets-originals, D34): PUT files/original whose text had a secret answers
// originalKept: false, reason: 'secrets'; nothing is stored, and GET files/original answers 404.
// The same file uploaded again with nothing to redact keeps its original as before.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PDF } from '../../../../packages/domain/test/originals/bytes.ts';
import { rest, type Stack, setupKenso, startStack } from './helpers.ts';

const PLAN = 'clients/acme/deploy.pdf';
const q = encodeURIComponent;
// Built from parts, as packages/domain/test/redaction.test.ts does: no whole token in the source.
const stripe = ['sk', 'live', '51Habc123def456ghi789jkl'].join('_');

describe('80. S-tier: an upload with a secret keeps no original', () => {
  let stack: Stack;
  let a = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ a } = await setupKenso(stack));
  });
  afterAll(() => stack?.stop());

  const upload = async (body: string, baseVersion: number) => {
    const form = new FormData();
    form.append('path', PLAN);
    form.append('baseVersion', String(baseVersion));
    form.append('body', body);
    form.append('file', new File([PDF], 'upload', { type: 'application/octet-stream' }));
    const response = await fetch(`${stack.url}/v1/workspaces/kenso/files/original`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${a}` },
      body: form,
    });
    return { status: response.status, body: await response.json() };
  };
  const original = async () =>
    (
      await fetch(`${stack.url}/v1/workspaces/kenso/files/original?path=${q(PLAN)}`, {
        headers: { Authorization: `Bearer ${a}` },
      })
    ).status;
  const blobCount = async () => {
    const [row] = await stack.adminSql`select count(*)::int as n from file_blobs`;
    return row?.n;
  };

  it('PUT files/original with a secret in its text: originalKept false, reason secrets, nothing stored', async () => {
    const put = await upload(`Deploy key is ${stripe}`, 0);
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({
      version: 1,
      body: 'Deploy key is [redacted:secret]',
      original: null,
      originalKept: false,
      reason: 'secrets',
    });
    expect(await blobCount()).toBe(0);
    expect(await original()).toBe(404);
    const read = await rest(stack, a).get(`files?path=${q(PLAN)}`);
    expect(read.body).toMatchObject({ version: 1, original: null });
  });

  it('the next upload with nothing to redact keeps its original, as before', async () => {
    const put = await upload('Deploy runbook', 1);
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ version: 2, original: { version: 2, sizeBytes: PDF.length } });
    expect(put.body).not.toHaveProperty('originalKept');
    expect(await blobCount()).toBe(1);
    expect(await original()).toBe(200);
  });
});
