// Task 48 (erasure-core, D28): POST erasure and GET erasure/{id} in the domain. A workspace admin
// who is a person asks; the term is stored encrypted; one job is queued after the commit.
import { randomUUID } from 'node:crypto';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decryptField } from '../../src/crypto/index.ts';
import { getErasure, requestErasure } from '../../src/erasure/request.ts';
import type { Ctx } from '../../src/types.ts';
import { type Fixture, setup } from '../chunks/fixture.ts';

let fx: Fixture;
let ctx: Ctx;
let boss: Caller;
const sent: { name: string; data: unknown }[] = [];

beforeAll(async () => {
  fx = await setup();
  ctx = {
    ...fx.ctx,
    queue: {
      send: async (name: string, data: unknown) => {
        sent.push({ name, data });
        return 'job';
      },
      insert: async () => null,
    } as unknown as Ctx['queue'],
  };
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', 'boss@test', 'boss@test', ${fx.kenso}) returning id`);
  const id = row?.id as string;
  await fx.admin.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${id}, 'admin')`);
  boss = {
    ...fx.asA,
    principalId: id,
    actsAs: id,
    displayName: 'boss@test',
    email: 'boss@test',
    role: 'admin',
  };
});
afterAll(() => fx?.close());

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'ok',
    (error: { code?: string }) => error.code,
  );
const stored = async (id: string) => {
  const [row] = await fx.admin.execute<{
    term_kind: string;
    term_enc: Buffer;
    requested_by: string;
  }>(sql`select term_kind, term_enc, requested_by from erasures where id = ${id}`);
  const term = await fx.admin.transaction((tx) =>
    decryptField(tx, ctx, fx.kenso, 'erasures.term_enc', id, row?.term_enc as Buffer),
  );
  return { kind: row?.term_kind, by: row?.requested_by, term };
};

describe('requestErasure', () => {
  it('stores the email encrypted, queues one job after the commit and records erasure.request', async () => {
    sent.length = 0;
    const erasure = await requestErasure(ctx, boss, { email: '  Jane@Example.com ' });
    expect(erasure).toMatchObject({ state: 'queued', counts: null, finishedAt: null });
    expect(Number.isNaN(Date.parse(erasure.requestedAt))).toBe(false);
    expect(await stored(erasure.id)).toEqual({
      kind: 'email',
      by: boss.principalId,
      term: 'jane@example.com',
    });
    expect(sent).toEqual([
      { name: 'erasure', data: { workspaceId: fx.kenso, erasureId: erasure.id } },
    ]);
    const events = await fx.admin.execute<{ action: string; resource_id: string; raw: string }>(sql`
      select action, resource_id, detail::text as raw from audit_events
       where workspace_id = ${fx.kenso} and action like 'erasure.%' order by seq`);
    expect(
      events.map((e) => ({
        action: e.action,
        resourceId: e.resource_id,
        detail: JSON.parse(e.raw),
      })),
    ).toEqual([
      {
        action: 'erasure.request',
        resourceId: erasure.id,
        detail: { erasureId: erasure.id, termKind: 'email' },
      },
    ]);
    expect(events.map((e) => e.raw).join('\n')).not.toMatch(/jane/i);
  });

  it('keeps a name with each run of whitespace made one space', async () => {
    const erasure = await requestErasure(ctx, boss, { name: '  Jane \t Doe ' });
    expect(await stored(erasure.id)).toMatchObject({ kind: 'name', term: 'Jane Doe' });
  });

  it('refuses an editor, an agent, a key without write, and a term that is not exactly one', async () => {
    sent.length = 0;
    expect(await codeOf(requestErasure(ctx, fx.asA, { name: 'Jane Doe' }))).toBe('forbidden');
    expect(
      await codeOf(requestErasure(ctx, { ...boss, kind: 'agent' }, { name: 'Jane Doe' })),
    ).toBe('forbidden');
    expect(
      await codeOf(requestErasure(ctx, { ...boss, scopes: ['read'] }, { name: 'Jane Doe' })),
    ).toBe('insufficient_scope');
    expect(await codeOf(requestErasure(ctx, boss, { email: 'a@test', name: 'A' }))).toBe(
      'invalid_request',
    );
    expect(await codeOf(requestErasure(ctx, boss, {}))).toBe('invalid_request');
    expect(await codeOf(requestErasure(ctx, boss, { name: ' -- ' }))).toBe('invalid_request');
    expect(sent).toEqual([]);
  });

  it('refuses a name of one word, which would erase a common word everywhere', async () => {
    sent.length = 0;
    for (const name of ['Will', '  Will  ', 'Mark\t']) {
      await expect(requestErasure(ctx, boss, { name })).rejects.toMatchObject({
        code: 'invalid_request',
        message: "Give the person's full name, or their email",
      });
    }
    expect(sent).toEqual([]);
  });
});

describe('getErasure', () => {
  it('answers the state, and the counts only once it has ended', async () => {
    const asked = await requestErasure(ctx, boss, { name: 'Ada Lovelace' });
    expect(await getErasure(ctx, boss, asked.id)).toEqual(asked);
    const counts = {
      memories: 1,
      sources: 0,
      forgotten: 0,
      chunks: 1,
      evidence: 2,
      extractions: 0,
      fileVersions: 0,
      improvements: 0,
      descriptions: 0,
      skillVersions: 0,
      messages: 4,
    };
    await fx.admin.execute(sql`
      update erasures set state = 'running', counts = ${JSON.stringify(counts)}::jsonb
       where id = ${asked.id}`);
    expect(await getErasure(ctx, boss, asked.id)).toMatchObject({ state: 'running', counts: null });
    await fx.admin.execute(sql`
      update erasures set state = 'done', finished_at = now(), term_enc = null where id = ${asked.id}`);
    const done = await getErasure(ctx, boss, asked.id);
    expect(done).toMatchObject({ state: 'done', counts });
    expect(done.finishedAt).not.toBeNull();
    const reads = await fx.admin.execute<{ raw: string }>(sql`
      select detail::text as raw from audit_events where action = 'erasure.read' and resource_id = ${asked.id}`);
    expect(reads.map((r) => JSON.parse(r.raw))).toEqual(Array(3).fill({ erasureId: asked.id }));
  });

  it('answers 0 messages for an erasure that ended before they were counted', async () => {
    const id = randomUUID();
    const counts = {
      memories: 1,
      sources: 2,
      forgotten: 0,
      chunks: 1,
      evidence: 0,
      extractions: 0,
    };
    const files = { fileVersions: 3, improvements: 0, descriptions: 0, skillVersions: 1 };
    await fx.admin.execute(sql`
      insert into erasures (id, workspace_id, requested_by, term_kind, state, counts, finished_at)
      values (${id}, ${fx.kenso}, ${fx.a}, 'name', 'done',
              ${JSON.stringify({ ...counts, ...files })}::jsonb, now())`);
    expect((await getErasure(ctx, boss, id)).counts).toEqual({ ...counts, ...files, messages: 0 });
    // One that ended with no counts at all still has none.
    await fx.admin.execute(sql`update erasures set counts = null where id = ${id}`);
    expect((await getErasure(ctx, boss, id)).counts).toBeNull();
  });

  it('answers not_found for an unknown, a malformed or another workspace id, and forbidden to an editor', async () => {
    expect(await codeOf(getErasure(ctx, boss, randomUUID()))).toBe('not_found');
    expect(await codeOf(getErasure(ctx, boss, 'nope'))).toBe('not_found');
    const elsewhere = randomUUID();
    await fx.admin.execute(sql`
      insert into erasures (id, workspace_id, requested_by, term_kind)
      values (${elsewhere}, ${fx.other}, ${fx.a}, 'name')`);
    expect(await codeOf(getErasure(ctx, boss, elsewhere))).toBe('not_found');
    expect(await codeOf(getErasure(ctx, fx.asA, randomUUID()))).toBe('forbidden');
  });
});
