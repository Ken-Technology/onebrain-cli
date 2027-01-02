import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { dismissImprovement } from '../../src/improvements/dismiss.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { listImprovements } from '../../src/improvements/list.ts';
import { type Fixture, setup, storeProposal } from './fixture.ts';

const PATH = 'clients/acme/overview.md';
let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
  await putFile(fx.ctx, fx.asA, {
    path: PATH,
    body: '# Acme\nRenewal is in March.',
    baseVersion: 0,
  });
  await fx.setPolicy('clients', 'review');
});
afterAll(() => fx?.close());

const propose = async (body: string, path = PATH) =>
  storeProposal(fx.ctx, fx.asAgent, { path, body, baseVersion: await fx.currentVersion(path) });

describe('a stored proposal of an agent in a review folder', () => {
  it('is a pending improvement, encrypted, and leaves the file alone', async () => {
    const result = await storeProposal(fx.ctx, fx.asAgent, {
      path: PATH,
      body: '# Acme\nRenewal is in April.',
      baseVersion: 1,
      title: 'Move the renewal to April',
      why: 'The client said so on the call',
    });
    expect(result).toMatchObject({
      improvement: {
        path: PATH,
        baseVersion: 1,
        status: 'pending',
        title: 'Move the renewal to April',
        why: 'The client said so on the call',
        proposedBy: { id: fx.agentId },
        decidedBy: null,
      },
    });
    expect(await fx.currentVersion(PATH)).toBe(1);
    const [row] = await fx.admin.execute<{ raw: string }>(
      sql`select encode(new_body_enc, 'escape') || encode(title_enc, 'escape') as raw from improvements`,
    );
    expect(row?.raw).not.toContain('April');
  });

  it("gets a default title and supersedes the same agent's earlier proposal", async () => {
    const first = await propose('First try');
    const second = await propose('Second try');
    expect(second.improvement.title).toBe('Update overview.md');
    const detail = await getImprovement(fx.ctx, fx.asA, { id: first.improvement.id });
    expect(detail.status).toBe('superseded');
  });

  it('returns the pending improvement the agent already has for the same body and base version', async () => {
    const count = async () =>
      (await fx.admin.execute<{ n: number }>(sql`select count(*)::int as n from improvements`))[0]
        ?.n;
    const first = await propose('Same body twice');
    const before = await count();
    const again = await propose('Same body twice');
    expect(again.improvement).toMatchObject({ id: first.improvement.id, status: 'pending' });
    expect(await count()).toBe(before);
  });

  it('is never made in a direct folder, where the write applies', async () => {
    await putFile(fx.ctx, fx.asA, { path: 'notes/readme.md', body: 'x', baseVersion: 0 });
    await fx.setPolicy('notes', 'direct');
    const result = await putFile(fx.ctx, fx.asAgent, {
      path: 'notes/readme.md',
      body: 'y',
      baseVersion: 1,
    });
    expect(result).toMatchObject({ version: 2 });
  });

  it('can propose a new file', async () => {
    const { improvement } = await propose('# New', 'clients/acme/new.md');
    expect(improvement).toMatchObject({ path: 'clients/acme/new.md', baseVersion: 0 });
    const { file } = await acceptImprovement(fx.ctx, fx.asA, { id: improvement.id });
    expect(file).toMatchObject({ path: 'clients/acme/new.md', version: 1, body: '# New' });
  });
});

describe('deciding', () => {
  it('a person accepts into a new version, and the chunk job follows', async () => {
    const { improvement } = await propose('# Acme\nRenewal is in April.');
    const base = improvement.baseVersion;
    fx.sent.length = 0;
    const result = await acceptImprovement(fx.ctx, fx.asA, { id: improvement.id });
    expect(result.file).toMatchObject({
      path: PATH,
      version: base + 1,
      changeKind: 'improvement',
      author: { id: fx.agentId },
    });
    expect(result.file?.body).toContain('April');
    expect(result.improvement).toMatchObject({
      status: 'accepted',
      decidedBy: { id: fx.a, email: 'a@test' },
    });
    expect(fx.sent).toEqual([
      {
        name: 'chunk',
        data: { workspaceId: fx.kenso, ownerKind: 'file_version', ownerId: expect.any(String) },
      },
    ]);
    expect(await getImprovement(fx.ctx, fx.asA, { id: improvement.id })).toMatchObject({
      status: 'accepted',
    });
  });

  it('a person accepts with an edited body', async () => {
    const { improvement } = await propose('Agent text');
    const { file } = await acceptImprovement(fx.ctx, fx.asA, {
      id: improvement.id,
      body: 'Edited by a person',
    });
    expect(file?.body).toBe('Edited by a person');
  });

  it('accept answers 409 when the file moved on, and the improvement stays pending', async () => {
    const { improvement } = await propose('Stale proposal');
    const moved = improvement.baseVersion + 1;
    await putFile(fx.ctx, fx.asA, {
      path: PATH,
      body: 'A person edited it',
      baseVersion: improvement.baseVersion,
    });
    await expect(acceptImprovement(fx.ctx, fx.asA, { id: improvement.id })).rejects.toMatchObject({
      code: 'conflict',
      extra: { currentVersion: moved },
    });
    expect((await getImprovement(fx.ctx, fx.asA, { id: improvement.id })).status).toBe('pending');
  });

  it('an agent may not accept or dismiss; a person dismisses once', async () => {
    const { improvement } = await propose('To dismiss');
    await expect(
      acceptImprovement(fx.ctx, fx.asAgent, { id: improvement.id }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      dismissImprovement(fx.ctx, fx.asAgent, { id: improvement.id }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    const dismissed = await dismissImprovement(fx.ctx, fx.asA, {
      id: improvement.id,
      reason: 'Not needed',
    });
    expect(dismissed).toMatchObject({ status: 'dismissed', decidedBy: { id: fx.a } });
    await expect(acceptImprovement(fx.ctx, fx.asA, { id: improvement.id })).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });
});

describe('reading', () => {
  it('lists pending by default and filters by status', async () => {
    const { improvement } = await propose('Listed');
    const pending = await listImprovements(fx.ctx, fx.asA, {});
    expect(pending.data.map((i) => i.status)).toEqual(pending.data.map(() => 'pending'));
    expect(pending.data.map((i) => i.id)).toContain(improvement.id);
    const accepted = await listImprovements(fx.ctx, fx.asA, { status: 'accepted' });
    expect(accepted.data.length).toBeGreaterThan(0);
    expect(accepted.data.every((i) => i.status === 'accepted')).toBe(true);
  });

  it('shows the new body beside the current one, and 404 for an unknown id', async () => {
    const { improvement } = await propose('Proposed body');
    const detail = await getImprovement(fx.ctx, fx.asA, { id: improvement.id });
    expect(detail).toMatchObject({ newBody: 'Proposed body', currentBody: expect.any(String) });
    await expect(
      getImprovement(fx.ctx, fx.asA, { id: '00000000-0000-4000-8000-000000000000' }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});
