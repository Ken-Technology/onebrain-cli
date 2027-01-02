// GET sources and GET sources/{id} (web 15). On the memories fixture: a@test and b@test are editors;
// clients/secret is restricted with no grant, so neither reads it; a@test's private upload is
// a@test's alone. The last test changes rows the earlier ones read.
import { randomUUID } from 'node:crypto';
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSource } from '../../src/sources/create.ts';
import { EXCERPT_LENGTH, getSource } from '../../src/sources/get.ts';
import { listSources } from '../../src/sources/list.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import { type Fixture, setup } from '../memories/fixture.ts';

type Input = Parameters<typeof listSources>[2];
type Refusal = { code: string; message: string; extra: Record<string, unknown> };

const LONG = 'Acme asked about the renewal again. '.repeat(100); // 3,600 characters
const SHORT = 'Standup moved to ten.';
const EMOJI = `${'a'.repeat(EXCERPT_LENGTH - 1)}\u{1F600} and more`; // the 2,000th unit is half an emoji

let fx: Fixture;
const ids = { emoji: '', acme: '', secret: '', mine: '', notes: '' };
type Name = keyof typeof ids;

beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
    for (const path of ['clients/acme', 'clients/secret', 'notes']) {
      await ensureFolder(tx, fx.asA, path);
    }
  });
  ids.emoji = (
    await createSource(fx.ctx, fx.asA, { kind: 'session', folder: 'clients/acme', content: EMOJI })
  ).id;
  ids.acme = (
    await createSource(fx.ctx, fx.asA, {
      kind: 'session',
      folder: 'clients/acme',
      externalRef: 'claude-code:abc',
      occurredAt: '2026-11-01T09:00:00Z',
      content: LONG,
    })
  ).id;
  ids.secret = (
    await createSource(fx.ctx, fx.asA, {
      kind: 'session',
      folder: 'clients/secret',
      content: 'Kite',
    })
  ).id;
  ids.mine = (
    await createSource(fx.ctx, fx.asA, { kind: 'upload', content: 'My own pricing notes' })
  ).id;
  ids.notes = (
    await createSource(fx.ctx, fx.asB, { kind: 'upload', folder: 'notes', content: SHORT })
  ).id;
  // One minute apart, in the order made, with microseconds: the newest is notes.
  const order: Name[] = ['emoji', 'acme', 'secret', 'mine', 'notes'];
  for (const [i, name] of order.entries()) {
    await fx.admin.execute(
      sql`update source_items set created_at = ${`2026-11-01T10:0${i}:00.123456Z`}::timestamptz where id = ${ids[name]}`,
    );
  }
  // Restricted with no grant: an editor reads nothing in it, its creator included.
  await fx.admin.execute(
    sql`update nodes set access = 'restricted' where workspace_id = ${fx.kenso} and path = 'clients/secret'`,
  );
}, 60_000);
afterAll(() => fx?.close());

const idsOf = (page: { data: { id: string }[] }) => page.data.map((source) => source.id);

/** Every id a caller lists, following nextCursor page by page. */
async function walk(caller: Caller, input: Omit<Input, 'cursor'>): Promise<string[]> {
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let pages = 0; pages < 20; pages++) {
    const page = await listSources(fx.ctx, caller, { ...input, ...(cursor ? { cursor } : {}) });
    seen.push(...idsOf(page));
    if (page.nextCursor === null) return seen;
    cursor = page.nextCursor;
  }
  throw new Error('More than 20 pages');
}

/** How the call failed, as the API answers it, with the typed value replaced (the leak pack's comparison). */
const refusal = async (promise: Promise<unknown>, typed: string): Promise<Refusal> => {
  try {
    await promise;
  } catch (error) {
    const { code, message, extra } = error as Refusal;
    return JSON.parse(JSON.stringify({ code, message, extra }).replaceAll(typed, '<typed>'));
  }
  throw new Error('Expected the call to fail');
};

const lastEvent = async (principalId: string) =>
  (
    await fx.admin.execute<{
      action: string;
      resource_id: string | null;
      detail: Record<string, unknown>;
    }>(
      sql`select action, resource_id, detail from audit_events where actor_principal_id = ${principalId} order by seq desc limit 1`,
    )
  )[0];

describe('listSources', () => {
  it('lists what the caller may read, newest first, a page at a time', async () => {
    const first = await listSources(fx.ctx, fx.asA, { limit: 2 });
    expect(idsOf(first)).toEqual([ids.notes, ids.mine]);
    const second = await listSources(fx.ctx, fx.asA, { limit: 2, cursor: first.nextCursor ?? '' });
    expect(idsOf(second)).toEqual([ids.acme, ids.emoji]);
    expect(second.nextCursor).toBeNull();
    expect(await walk(fx.asB, {})).toEqual([ids.notes, ids.acme, ids.emoji]);
  });

  it('answers each source in the shape POST sources does, and never its content', async () => {
    const page = await listSources(fx.ctx, fx.asA, {});
    expect(page.data.find((source) => source.id === ids.acme)).toEqual({
      id: ids.acme,
      kind: 'session',
      folder: 'clients/acme',
      visibility: 'workspace',
      contentHash: expect.any(String),
      duplicate: false,
      createdAt: '2026-11-01T10:01:00.123Z',
      summary: null,
      contentRemovedAt: null,
    });
    expect(page.data.find((source) => source.id === ids.mine)).toMatchObject({
      kind: 'upload',
      folder: null,
      visibility: 'private',
    });
    expect(JSON.stringify(page)).not.toContain('renewal');
  });

  it('narrows to a folder and every folder under it; a hidden folder answers as a missing one', async () => {
    expect(await walk(fx.asA, { folder: 'clients' })).toEqual([ids.acme, ids.emoji]);
    expect(await walk(fx.asA, { folder: ' /clients/acme/ ' })).toEqual([ids.acme, ids.emoji]);
    const missing = await refusal(
      listSources(fx.ctx, fx.asA, { folder: 'clients/nothing' }),
      'clients/nothing',
    );
    expect(missing.code).toBe('not_found');
    expect(
      await refusal(listSources(fx.ctx, fx.asA, { folder: 'clients/secret' }), 'clients/secret'),
    ).toEqual(missing);
  });

  it('narrows to a kind, and refuses a kind or a cursor it does not know', async () => {
    expect(await walk(fx.asA, { kind: 'upload' })).toEqual([ids.notes, ids.mine]);
    // The route's schema refuses an unknown kind first; a caller that skips it gets the same 400 here.
    const bad: Input[] = [
      { kind: 'nope' as Input['kind'] },
      { cursor: 'nope' },
      { cursor: Buffer.from('2026-11-01T10:00:00Z|not-an-id').toString('base64url') },
      // The right shape, but no such time: refused here, never a 500 from the timestamptz cast.
      ...['2026-13-45T99:99:99.000000Z', '2026-02-30T00:00:00.000000Z'].map((at) => ({
        cursor: Buffer.from(`${at}|${randomUUID()}`).toString('base64url'),
      })),
    ];
    for (const input of bad) {
      await expect(listSources(fx.ctx, fx.asA, input)).rejects.toMatchObject({
        code: 'invalid_request',
      });
    }
  });
});

describe('getSource', () => {
  it('answers the first 2,000 characters and says the rest was cut', async () => {
    const source = await getSource(fx.ctx, fx.asB, { id: ids.acme });
    expect(source).toMatchObject({
      id: ids.acme,
      kind: 'session',
      folder: 'clients/acme',
      visibility: 'workspace',
      duplicate: false,
      externalRef: 'claude-code:abc',
      occurredAt: '2026-11-01T09:00:00.000Z',
      excerpt: LONG.slice(0, EXCERPT_LENGTH),
      truncated: true,
    });
    expect(source.excerpt).toHaveLength(2000);
  });

  it('answers a short source whole', async () => {
    expect(await getSource(fx.ctx, fx.asB, { id: ids.notes })).toMatchObject({
      excerpt: SHORT,
      truncated: false,
      externalRef: null,
      occurredAt: expect.any(String),
    });
  });

  it('never ends an excerpt in half a character', async () => {
    const source = await getSource(fx.ctx, fx.asA, { id: ids.emoji });
    expect(source.excerpt).toBe('a'.repeat(EXCERPT_LENGTH - 1));
    expect(source.truncated).toBe(true);
  });

  it('answers a source the caller cannot see exactly as one that does not exist', async () => {
    const random = randomUUID();
    const missing = await refusal(getSource(fx.ctx, fx.asB, { id: random }), random);
    expect(missing).toMatchObject({ code: 'not_found', message: 'No such source' });
    const hidden: [Caller, string][] = [
      [fx.asB, ids.mine], // a@test's private upload
      [fx.asA, ids.secret], // restricted, no grant
      [fx.asB, 'not-an-id'],
      [fx.asAInOther, ids.acme], // another workspace
    ];
    for (const [caller, id] of hidden) {
      expect(await refusal(getSource(fx.ctx, caller, { id }), id)).toEqual(missing);
    }
  });

  it('a key limited to a prefix reads inside it only', async () => {
    const inside = { ...fx.asAgent, pathPrefix: 'clients' };
    expect(await walk(inside, {})).toEqual([ids.acme, ids.emoji]);
    const random = randomUUID();
    expect(await refusal(getSource(fx.ctx, inside, { id: ids.mine }), ids.mine)).toEqual(
      await refusal(getSource(fx.ctx, inside, { id: random }), random),
    );
    const outside = { ...fx.asAgent, pathPrefix: 'notes' };
    const there = await refusal(
      listSources(fx.ctx, outside, { folder: 'clients/acme' }),
      'clients/acme',
    );
    expect(there.code).toBe('insufficient_scope');
    expect(
      await refusal(listSources(fx.ctx, outside, { folder: 'clients/nothing' }), 'clients/nothing'),
    ).toEqual(there);
  });

  it('records source.list and source.read with ids and counts only', async () => {
    await listSources(fx.ctx, fx.asB, {});
    expect(await lastEvent(fx.b)).toMatchObject({
      action: 'source.list',
      resource_id: null,
      detail: { count: 3 },
    });
    await getSource(fx.ctx, fx.asB, { id: ids.notes });
    const read = await lastEvent(fx.b);
    expect(read).toMatchObject({
      action: 'source.read',
      resource_id: ids.notes,
      detail: { kind: 'upload' },
    });
    expect(JSON.stringify(read)).not.toContain('Standup');
  });

  // From here on the test changes rows.

  it('breaks a tie on created_at by id, and pages without skipping or repeating a row', async () => {
    await fx.admin.execute(sql`
      update source_items set created_at = (select created_at from source_items where id = ${ids.emoji})
       where id = ${ids.acme}`);
    const seen = await walk(fx.asA, { limit: 1 });
    expect([...seen].sort()).toEqual([ids.acme, ids.emoji, ids.mine, ids.notes].sort());
    const tied = seen.filter((id) => id === ids.acme || id === ids.emoji);
    expect(tied).toEqual([ids.acme, ids.emoji].sort().reverse());
  });

  it('never shows a source whose folder is deleted', async () => {
    await fx.admin.execute(
      sql`update nodes set deleted_at = now() where workspace_id = ${fx.kenso} and path = 'notes'`,
    );
    expect(await walk(fx.asB, {})).toEqual([ids.acme, ids.emoji].sort().reverse());
    const random = randomUUID();
    expect(await refusal(getSource(fx.ctx, fx.asB, { id: ids.notes }), ids.notes)).toEqual(
      await refusal(getSource(fx.ctx, fx.asB, { id: random }), random),
    );
  });
});
