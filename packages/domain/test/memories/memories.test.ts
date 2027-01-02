import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashField } from '../../src/crypto/index.ts';
import { forget } from '../../src/memories/forget.ts';
import { getMemory } from '../../src/memories/get.ts';
import { remember } from '../../src/memories/remember.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'clients/acme'));
});
afterAll(() => fx?.close());

const lastAudit = async (resourceId: string) =>
  (
    await fx.admin.execute<{ action: string; detail: Record<string, unknown> }>(
      sql`select action, detail from audit_events where resource_id = ${resourceId} order by seq desc limit 1`,
    )
  )[0];

describe('remember', () => {
  it('stores an unreviewed memory with its source, encrypted, and queues it after the commit', async () => {
    fx.sent.length = 0;
    const { memory, created } = await remember(fx.ctx, fx.asAgent, {
      text: 'Acme moved its renewal to April',
      folder: 'clients/acme',
    });
    expect(created).toBe(true);
    expect(memory).toMatchObject({
      text: 'Acme moved its renewal to April',
      folder: 'clients/acme',
      visibility: 'workspace',
      status: 'unreviewed',
      validTo: null,
      supersedesId: null,
      source: { kind: 'agent_save', ref: null },
      author: { id: fx.agentId },
      onBehalfOf: { id: fx.a },
    });
    const [row] = await fx.admin.execute<{ text_enc: Buffer; content_enc: Buffer }>(
      sql`select m.text_enc, s.content_enc from memories m join source_items s on s.id = m.source_item_id where m.id = ${memory.id}`,
    );
    expect(Buffer.from(row?.text_enc ?? []).toString('latin1')).not.toContain('renewal');
    expect(Buffer.from(row?.content_enc ?? []).toString('latin1')).not.toContain('renewal');
    expect(fx.sent).toEqual([
      {
        name: 'chunk',
        data: { workspaceId: fx.kenso, ownerKind: 'memory', ownerId: memory.id },
        committed: true,
      },
    ]);
    const audit = await lastAudit(memory.id);
    expect(audit?.action).toBe('memory.create');
    expect(JSON.stringify(audit?.detail)).not.toContain('renewal');
    // The dedupe key is the workspace-keyed HMAC of scope and normalized text, not a plain hash.
    const [stored] = await fx.admin.execute<{ dedupe_key: string; folder_node_id: string }>(
      sql`select dedupe_key, folder_node_id from memories where id = ${memory.id}`,
    );
    const expected = await fx.admin.transaction((tx) =>
      hashField(
        tx,
        fx.ctx,
        fx.kenso,
        `folder:${stored?.folder_node_id}\nacme moved its renewal to april`,
      ),
    );
    expect(stored?.dedupe_key).toBe(expected);
  });

  it('returns the existing memory for the same normalized text in the same folder', async () => {
    const first = await remember(fx.ctx, fx.asA, {
      text: 'Pricing tier is Growth',
      folder: 'clients/acme',
    });
    fx.sent.length = 0;
    const again = await remember(fx.ctx, fx.asAgent, {
      text: '  pricing   tier is GROWTH ',
      folder: 'clients/acme',
    });
    expect(again).toMatchObject({ created: false, memory: { id: first.memory.id } });
    expect(fx.sent).toEqual([]);
    const elsewhere = await remember(fx.ctx, fx.asA, {
      text: 'Pricing tier is Growth',
      folder: 'clients',
    });
    expect(elsewhere.created).toBe(true);
  });

  it('keeps a memory with no folder private to the person the caller acts for', async () => {
    const { memory } = await remember(fx.ctx, fx.asAgent, { text: 'I prefer short replies' });
    expect(memory).toMatchObject({ folder: null, visibility: 'private' });
    const [row] = await fx.admin.execute<{
      owner_principal_id: string;
      folder_node_id: string | null;
    }>(sql`select owner_principal_id, folder_node_id from memories where id = ${memory.id}`);
    expect(row).toEqual({ owner_principal_id: fx.a, folder_node_id: null });
  });

  it("saves under me/ into the caller's own private folder, and refuses a visibility that contradicts the folder", async () => {
    await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'me')); // the path makes it private
    const { memory } = await remember(fx.ctx, fx.asA, { text: 'Only for me', folder: 'me' });
    expect(memory).toMatchObject({ folder: 'me', visibility: 'private' });
    for (const input of [
      { text: 'Meant for everyone', folder: 'me', visibility: 'workspace' },
      { text: 'Meant for me', folder: 'clients/acme', visibility: 'private' },
      { text: 'Meant for everyone', visibility: 'workspace' },
    ] as const) {
      await expect(remember(fx.ctx, fx.asA, input)).rejects.toMatchObject({
        code: 'invalid_request',
      });
    }
    // me means b@test's own folder to b@test, and b@test has none yet: a@test's folder is never found.
    await expect(remember(fx.ctx, fx.asB, { text: 'x', folder: 'me' })).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('takes the source kind and ref from the request', async () => {
    const { memory } = await remember(fx.ctx, fx.asA, {
      text: 'Imported fact',
      folder: 'clients/acme',
      source: { kind: 'import', ref: 'kb-123' },
    });
    expect(memory.source).toEqual({ kind: 'import', ref: 'kb-123' });
  });

  it('rejects empty text and a folder that does not exist', async () => {
    await expect(remember(fx.ctx, fx.asA, { text: '   ' })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(remember(fx.ctx, fx.asA, { text: 'x', folder: 'nowhere' })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      remember(fx.ctx, fx.asA, {
        text: 'x',
        folder: 'clients/acme',
        source: { kind: 'session', ref: null },
      }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });
});

describe('getMemory', () => {
  it('reads a memory and records memory.read', async () => {
    const { memory } = await remember(fx.ctx, fx.asA, {
      text: 'Read me back',
      folder: 'clients/acme',
    });
    expect(await getMemory(fx.ctx, fx.asB, { id: memory.id })).toMatchObject(memory);
    expect((await lastAudit(memory.id))?.action).toBe('memory.read');
  });

  it('answers 404 for an unknown id, a malformed id and another workspace', async () => {
    const { memory } = await remember(fx.ctx, fx.asA, {
      text: 'Only in kenso',
      folder: 'clients/acme',
    });
    for (const [caller, id] of [
      [fx.asA, '00000000-0000-4000-8000-000000000000'],
      [fx.asA, 'not-a-uuid'],
      [fx.asAInOther, memory.id],
    ] as const) {
      await expect(getMemory(fx.ctx, caller, { id })).rejects.toMatchObject({ code: 'not_found' });
    }
  });
});

describe('forget', () => {
  it('retires a memory and creates the correction that supersedes it', async () => {
    const { memory } = await remember(fx.ctx, fx.asA, {
      text: 'Renewal is in March',
      folder: 'clients/acme',
    });
    fx.sent.length = 0;
    const result = await forget(fx.ctx, fx.asAgent, {
      id: memory.id,
      reason: 'The client moved it',
      correction: 'Renewal is in April',
    });
    expect(result.memory).toMatchObject({ id: memory.id, status: 'retired' });
    expect(result.memory.validTo).not.toBeNull();
    expect(result.replacement).toMatchObject({
      text: 'Renewal is in April',
      status: 'unreviewed',
      supersedesId: memory.id,
      folder: 'clients/acme',
      source: { kind: 'agent_save', ref: `forget:${memory.id}` },
    });
    const owners = fx.sent.map((s) => (s.data as { ownerId: string }).ownerId).sort();
    expect(owners).toEqual([memory.id, result.replacement?.id].sort());
    const [audit] = await fx.admin.execute<{ action: string }>(
      sql`select action from audit_events where resource_id = ${memory.id} order by seq desc limit 1`,
    );
    expect(audit?.action).toBe('memory.forget');
  });

  it('retires without a correction, refuses a second forget, and lets the text be saved again', async () => {
    const { memory } = await remember(fx.ctx, fx.asA, { text: 'Old fact', folder: 'clients/acme' });
    expect(
      (await forget(fx.ctx, fx.asA, { id: memory.id, reason: 'Wrong' })).replacement,
    ).toBeNull();
    await expect(forget(fx.ctx, fx.asA, { id: memory.id, reason: 'Again' })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    const again = await remember(fx.ctx, fx.asA, { text: 'Old fact', folder: 'clients/acme' });
    expect(again.created).toBe(true);
    expect(again.memory.id).not.toBe(memory.id);
  });

  it('answers 404 for a memory in another workspace', async () => {
    const { memory } = await remember(fx.ctx, fx.asA, {
      text: 'Not yours',
      folder: 'clients/acme',
    });
    await expect(
      forget(fx.ctx, fx.asAInOther, { id: memory.id, reason: 'x' }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('remember and forget answer with the confidence of each memory they return (task 198)', async () => {
    const confident = { confidence: expect.any(Number) };
    const first = await remember(fx.ctx, fx.asA, {
      text: 'Acme pays by card',
      folder: 'clients/acme',
    });
    expect(first).toMatchObject({ created: true, memory: confident });
    const again = await remember(fx.ctx, fx.asA, {
      text: 'Acme pays by card',
      folder: 'clients/acme',
    });
    expect(again).toMatchObject({ created: false, memory: { id: first.memory.id, ...confident } });

    const forgotten = await forget(fx.ctx, fx.asA, {
      id: first.memory.id,
      reason: 'They moved to invoices',
      correction: 'Acme pays by invoice',
    });
    expect(forgotten).toMatchObject({ memory: confident, replacement: confident });
    for (const memory of [first.memory, again.memory, forgotten.memory, forgotten.replacement]) {
      expect(memory?.confidence).toBeGreaterThanOrEqual(0);
      expect(memory?.confidence).toBeLessThanOrEqual(1);
    }
  });
});
