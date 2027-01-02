import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { indexOwner } from '../../src/chunks/index-owner.ts';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { getMemory } from '../../src/memories/get.ts';
import { search } from '../../src/search/search.ts';
import { getSkill } from '../../src/skills/get.ts';
import type { Feedback } from '../../src/types.ts';
import { giveFeedback } from '../../src/usage/feedback.ts';
import { type Fixture, setup } from '../chunks/fixture.ts';

let fx: Fixture;
let memoryId = '';
let fileId = '';
let skillFileId = '';
let privateFileId = '';

beforeAll(async () => {
  fx = await setup();
  await putFile(fx.ctx, fx.asA, { path: 'notes/plan.md', body: 'Ship in May.', baseVersion: 0 });
  await putFile(fx.ctx, fx.asA, { path: 'me/mine.md', body: 'Private.', baseVersion: 0 });
  // Writing a SKILL.md with its frontmatter makes the folder a node of kind skill, and the file a
  // file node under it (skills/release.ts; search/query.ts:18-19).
  await putFile(fx.ctx, fx.asA, {
    path: 'tools/deploy/SKILL.md',
    body: '---\nname: deploy\ndescription: Deploy on Fridays.\n---\nDeploy on Fridays.\n',
    baseVersion: 0,
  });
  fileId = await fx.nodeId('notes/plan.md');
  privateFileId = await fx.nodeId('me/mine.md');
  skillFileId = await fx.nodeId('tools/deploy/SKILL.md');
  memoryId = await fx.addMemory('Acme renews in March', await fx.nodeId('notes'));
  // Its chunks, so a full text search finds it (fx.ctx.embed answers null).
  await indexOwner(fx.deps, { workspaceId: fx.kenso, ownerKind: 'memory', ownerId: memoryId });
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.admin.execute(sql`delete from usage_events`);
});

const events = () =>
  fx.admin.execute<{ item_kind: string; item_id: string; principal_id: string; event: string }>(
    sql`select item_kind, item_id, principal_id, event from usage_events order by at, id`,
  );
const lastAudit = async () =>
  (
    await fx.admin.execute<{ action: string; resource_id: string; detail: unknown }>(
      sql`select action, resource_id, detail from audit_events order by seq desc limit 1`,
    )
  )[0];

describe('giveFeedback', () => {
  it('records one event per verdict, under the caller, and audits feedback.give', async () => {
    const verdicts: Feedback['verdict'][] = ['useful', 'wrong', 'not_relevant'];
    for (const verdict of verdicts) {
      await giveFeedback(fx.ctx, fx.asA, { kind: 'memory', id: memoryId, verdict });
    }
    expect((await events()).map((row) => ({ ...row }))).toEqual(
      ['feedback_useful', 'feedback_wrong', 'feedback_not_relevant'].map((event) => ({
        item_kind: 'memory',
        item_id: memoryId,
        principal_id: fx.a,
        event,
      })),
    );
    expect(await lastAudit()).toMatchObject({
      action: 'feedback.give',
      resource_id: memoryId,
      detail: { kind: 'memory', verdict: 'not_relevant' },
    });
  });

  it('records a file under file and a skill file under skill, whichever kind was sent', async () => {
    await giveFeedback(fx.ctx, fx.asA, { kind: 'skill', id: fileId, verdict: 'useful' });
    await giveFeedback(fx.ctx, fx.asA, { kind: 'file', id: skillFileId, verdict: 'wrong' });
    expect((await events()).map((row) => [row.item_kind, row.item_id, row.event])).toEqual([
      ['file', fileId, 'feedback_useful'],
      ['skill', skillFileId, 'feedback_wrong'],
    ]);
  });

  it('records a skill folder, as the brief and a skill read name it, under skill', async () => {
    const skillId = await fx.nodeId('tools/deploy');
    await giveFeedback(fx.ctx, fx.asA, { kind: 'file', id: skillId, verdict: 'useful' });
    expect((await events()).map((row) => [row.item_kind, row.item_id, row.event])).toEqual([
      ['skill', skillId, 'feedback_useful'],
    ]);
  });

  it("records feedback on the caller's own private file and private memory", async () => {
    const privateMemoryId = await fx.addMemory('My own note', null); // private to a
    await giveFeedback(fx.ctx, fx.asA, { kind: 'file', id: privateFileId, verdict: 'useful' });
    await giveFeedback(fx.ctx, fx.asA, { kind: 'memory', id: privateMemoryId, verdict: 'wrong' });
    expect((await events()).map((row) => [row.item_kind, row.item_id, row.event])).toEqual([
      ['file', privateFileId, 'feedback_useful'],
      ['memory', privateMemoryId, 'feedback_wrong'],
    ]);
  });

  it('answers a hidden item exactly as a missing one, and records nothing', async () => {
    const missing = await giveFeedback(fx.ctx, fx.asA, {
      kind: 'memory',
      id: randomUUID(),
      verdict: 'useful',
    }).catch((error: unknown) => error);
    expect(missing).toMatchObject({ code: 'not_found' });
    const hidden: [typeof fx.asA, Feedback][] = [
      [fx.asAInOther, { kind: 'memory', id: memoryId, verdict: 'useful' }],
      [fx.asAInOther, { kind: 'file', id: fileId, verdict: 'useful' }],
      [
        { ...fx.asA, pathPrefix: 'ops' },
        { kind: 'memory', id: memoryId, verdict: 'useful' },
      ],
      [
        { ...fx.asA, pathPrefix: 'ops' },
        { kind: 'file', id: fileId, verdict: 'useful' },
      ],
      [
        { ...fx.asA, pathPrefix: 'ops' },
        { kind: 'file', id: privateFileId, verdict: 'useful' },
      ],
      [fx.asA, { kind: 'memory', id: fileId, verdict: 'useful' }], // a node id is no memory
      [fx.asA, { kind: 'file', id: memoryId, verdict: 'useful' }], // a memory id is no file
      [fx.asA, { kind: 'file', id: await fx.nodeId('notes'), verdict: 'useful' }], // a folder
      [fx.asA, { kind: 'memory', id: 'not-a-uuid', verdict: 'useful' }],
    ];
    for (const [caller, feedback] of hidden) {
      const error = await giveFeedback(fx.ctx, caller, feedback).catch((e: unknown) => e);
      expect(error).toEqual(missing);
    }
    expect(await events()).toHaveLength(0);
  });

  it('refuses a verdict or a kind it does not know', async () => {
    for (const feedback of [
      { kind: 'memory', id: memoryId, verdict: 'maybe' },
      { kind: 'person', id: memoryId, verdict: 'useful' },
    ]) {
      await expect(
        giveFeedback(fx.ctx, fx.asA, feedback as unknown as Feedback),
      ).rejects.toMatchObject({ code: 'invalid_request' });
    }
  });

  it('answers 423 key_revoked once the workspace key is revoked, and records nothing', async () => {
    await putFile(fx.ctx, fx.asAInOther, {
      path: 'notes/other.md',
      body: 'Other.',
      baseVersion: 0,
    });
    const [node] = await fx.admin.execute<{ id: string }>(
      sql`select id from nodes where workspace_id = ${fx.other} and path = 'notes/other.md'`,
    );
    const feedback: Feedback = { kind: 'file', id: node?.id as string, verdict: 'useful' };
    await fx.admin.execute(
      sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.other}`,
    );
    try {
      await expect(giveFeedback(fx.ctx, fx.asAInOther, feedback)).rejects.toMatchObject({
        code: 'key_revoked',
      });
      expect(await events()).toHaveLength(0);
    } finally {
      await fx.admin.execute(
        sql`update workspace_keys set state = 'active' where workspace_id = ${fx.other}`,
      );
    }
  });

  it('POST feedback refuses a paused key with 403 key_paused and records nothing', async () => {
    const paused = { ...fx.asA, keyPausedAt: new Date().toISOString() };
    for (const verdict of ['useful', 'wrong', 'not_relevant'] as const) {
      await expect(
        giveFeedback(fx.ctx, paused, { kind: 'memory', id: memoryId, verdict }),
      ).rejects.toMatchObject({ code: 'key_paused', extra: { pausedAt: paused.keyPausedAt } });
    }
    expect(await events()).toHaveLength(0);
  });

  it('a paused key reads with a verdict as it would without it, and records no verdict', async () => {
    // A paused key keeps the read scope: the verdict it sends along is dropped, the read answers.
    const paused = { ...fx.asA, keyPausedAt: new Date().toISOString() };
    const memory = await getMemory(fx.ctx, paused, { id: memoryId, feedback: 'wrong' });
    expect(memory.id).toBe(memoryId);
    const file = await getFile(fx.ctx, paused, { path: 'notes/plan.md', feedback: 'useful' });
    expect(file.id).toBe(fileId);
    const skill = await getSkill(fx.ctx, paused, { name: 'deploy', feedback: 'not_relevant' });
    expect(skill.name).toBe('deploy');
    expect((await events()).map((row) => [row.item_kind, row.item_id, row.event])).toEqual([
      ['memory', memoryId, 'read'],
      ['file', fileId, 'read'],
    ]);
  });

  it('the same reads from an active key record the verdict as before', async () => {
    const skillId = await fx.nodeId('tools/deploy');
    await getMemory(fx.ctx, fx.asA, { id: memoryId, feedback: 'wrong' });
    await getFile(fx.ctx, fx.asA, { path: 'notes/plan.md', feedback: 'useful' });
    await getSkill(fx.ctx, fx.asA, { name: 'deploy', feedback: 'not_relevant' });
    const rows = (await events()).map((row) => [row.item_kind, row.item_id, row.event]);
    expect(rows.filter((row) => row[2] !== 'read')).toEqual([
      ['memory', memoryId, 'feedback_wrong'],
      ['file', fileId, 'feedback_useful'],
      ['skill', skillId, 'feedback_not_relevant'],
    ]);
    expect(rows.filter((row) => row[2] === 'read')).toHaveLength(2);
  });

  it('a paused key searches with a verdict as it would without it, and records no verdict', async () => {
    const paused = { ...fx.asA, keyPausedAt: new Date().toISOString() };
    const found = await search(fx.ctx, paused, {
      query: 'acme renews',
      feedback: { kind: 'memory', id: memoryId, verdict: 'wrong' },
    });
    expect(found.data.map((item) => item.id)).toContain(memoryId);
    expect((await events()).filter((row) => row.event.startsWith('feedback_'))).toEqual([]);
  });

  it('the same search from an active key records the verdict as before', async () => {
    const found = await search(fx.ctx, fx.asA, {
      query: 'acme renews',
      feedback: { kind: 'memory', id: memoryId, verdict: 'wrong' },
    });
    expect(found.data.map((item) => item.id)).toContain(memoryId);
    const rows = (await events()).map((row) => [row.item_kind, row.item_id, row.event]);
    expect(rows.filter((row) => String(row[2]).startsWith('feedback_'))).toEqual([
      ['memory', memoryId, 'feedback_wrong'],
    ]);
  });

  it('needs only the read scope', async () => {
    const reader = { ...fx.asA, scopes: ['read' as const] };
    await giveFeedback(fx.ctx, reader, { kind: 'file', id: fileId, verdict: 'useful' });
    await expect(
      giveFeedback(
        fx.ctx,
        { ...fx.asA, scopes: ['remember' as const] },
        {
          kind: 'file',
          id: fileId,
          verdict: 'useful',
        },
      ),
    ).rejects.toMatchObject({ code: 'insufficient_scope' });
  });
});
