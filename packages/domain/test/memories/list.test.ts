// GET memories (web 13). On the memories fixture: a@test and b@test are editors; clients/secret is
// restricted with no grant, so neither reads it; a@test's private memory is a@test's alone. The
// tests run in order: the last three change rows the earlier ones read.
import { randomUUID } from 'node:crypto';
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { forget } from '../../src/memories/forget.ts';
import { listMemories } from '../../src/memories/list.ts';
import { remember } from '../../src/memories/remember.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import { type Fixture, setup } from './fixture.ts';

type Input = Parameters<typeof listMemories>[2];
type Refusal = { code: string; message: string; extra: Record<string, unknown> };

const TEXT = {
  clients: 'Clients pay net 30',
  acme1: 'Acme renews in April',
  acme2: 'Acme wants a quote by Friday',
  notes: 'Standup moved to ten',
  secret: 'The secret project is called Kite',
  mine: 'I prefer short replies',
};
type Name = keyof typeof TEXT;

let fx: Fixture;
const ids: Record<Name, string> = {
  clients: '',
  acme1: '',
  acme2: '',
  notes: '',
  secret: '',
  mine: '',
};

beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
    for (const path of ['clients/acme', 'clients/secret', 'notes']) {
      await ensureFolder(tx, fx.asA, path);
    }
  });
  const save = async (name: Name, folder: string | null, by: Caller = fx.asA) => {
    const input = folder ? { text: TEXT[name], folder } : { text: TEXT[name] };
    ids[name] = (await remember(fx.ctx, by, input)).memory.id;
  };
  await save('clients', 'clients');
  await save('acme1', 'clients/acme');
  await save('acme2', 'clients/acme', fx.asAgent);
  await save('notes', 'notes');
  await save('secret', 'clients/secret');
  await save('mine', null);
  // One minute apart, in the order saved, with microseconds: the newest is mine.
  const order: Name[] = ['clients', 'acme1', 'acme2', 'notes', 'secret', 'mine'];
  for (const [i, name] of order.entries()) {
    await fx.admin.execute(
      sql`update memories set created_at = ${`2026-11-01T10:0${i}:00.123456Z`}::timestamptz where id = ${ids[name]}`,
    );
  }
  // Restricted with no grant: an editor reads nothing in it, its creator included.
  await fx.admin.execute(
    sql`update nodes set access = 'restricted' where workspace_id = ${fx.kenso} and path = 'clients/secret'`,
  );
}, 60_000);
afterAll(() => fx?.close());

const idsOf = (page: { data: { id: string }[] }) => page.data.map((memory) => memory.id);

/** Every id a caller lists, following nextCursor page by page. */
async function walk(caller: Caller, input: Omit<Input, 'cursor'>): Promise<string[]> {
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let pages = 0; pages < 20; pages++) {
    const page = await listMemories(fx.ctx, caller, { ...input, ...(cursor ? { cursor } : {}) });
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

describe('listMemories', () => {
  it('lists what the caller may read, newest first, a page at a time', async () => {
    const first = await listMemories(fx.ctx, fx.asB, { limit: 3 });
    expect(idsOf(first)).toEqual([ids.notes, ids.acme2, ids.acme1]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await listMemories(fx.ctx, fx.asB, {
      limit: 3,
      cursor: first.nextCursor ?? '',
    });
    expect(idsOf(second)).toEqual([ids.clients]);
    expect(second.nextCursor).toBeNull();
  });

  it('answers each memory in the shape GET memories/{id} has, text decrypted, no evidence', async () => {
    const { data } = await listMemories(fx.ctx, fx.asB, {});
    const memory = data.find((item) => item.id === ids.acme2);
    expect(memory).toMatchObject({
      id: ids.acme2,
      text: TEXT.acme2,
      folder: 'clients/acme',
      visibility: 'workspace',
      status: 'unreviewed',
      validTo: null,
      supersedesId: null,
      kind: null,
      source: { kind: 'agent_save', ref: null },
      author: { id: fx.agentId },
      onBehalfOf: { id: fx.a },
      decidedBy: null,
      decidedAt: null,
      createdAt: '2026-11-01T10:02:00.123Z',
      evidence: [],
    });
    // Exactly the fields of Memory: a field the type gains is added here too.
    expect(Object.keys(memory ?? {}).sort()).toEqual(
      [
        'author',
        'confidence',
        'createdAt',
        'decidedAt',
        'decidedBy',
        'evidence',
        'folder',
        'id',
        'kind',
        'onBehalfOf',
        'source',
        'sourceTier',
        'status',
        'supersedesId',
        'text',
        'validFrom',
        'validTo',
        'verification',
        'visibility',
      ].sort(),
    );
  });

  it('shows a private memory to its owner alone, and nothing in a restricted folder without a grant', async () => {
    expect(await walk(fx.asA, {})).toEqual([
      ids.mine,
      ids.notes,
      ids.acme2,
      ids.acme1,
      ids.clients,
    ]);
    const seenByB = await walk(fx.asB, {});
    expect(seenByB).not.toContain(ids.mine);
    expect(seenByB).not.toContain(ids.secret);
    const mine = (await listMemories(fx.ctx, fx.asA, { limit: 1 })).data[0];
    expect(mine).toMatchObject({ id: ids.mine, folder: null, visibility: 'private' });
  });

  it('narrows to a folder and every folder under it', async () => {
    expect(await walk(fx.asB, { folder: 'clients' })).toEqual([ids.acme2, ids.acme1, ids.clients]);
    expect(await walk(fx.asB, { folder: ' /clients/acme/ ' })).toEqual([ids.acme2, ids.acme1]);
  });

  it('answers a folder the caller cannot read exactly as a folder that does not exist', async () => {
    const missing = await refusal(
      listMemories(fx.ctx, fx.asB, { folder: 'clients/nothing' }),
      'clients/nothing',
    );
    expect(missing.code).toBe('not_found');
    expect(
      await refusal(listMemories(fx.ctx, fx.asB, { folder: 'clients/secret' }), 'clients/secret'),
    ).toEqual(missing);
  });

  it('narrows to an author, and refuses an author that is not an id', async () => {
    expect(await walk(fx.asB, { author: fx.agentId })).toEqual([ids.acme2]);
    expect(await walk(fx.asB, { author: randomUUID() })).toEqual([]);
    await expect(listMemories(fx.ctx, fx.asB, { author: 'a@test' })).rejects.toMatchObject({
      code: 'invalid_request',
      message: 'author is a principal id',
    });
  });

  it('a key limited to a prefix lists inside it only, and is refused a folder outside it before any lookup', async () => {
    const inside = { ...fx.asAgent, pathPrefix: 'clients' };
    expect(await walk(inside, {})).toEqual([ids.acme2, ids.acme1, ids.clients]);
    const outside = { ...fx.asAgent, pathPrefix: 'notes' };
    const there = await refusal(
      listMemories(fx.ctx, outside, { folder: 'clients/acme' }),
      'clients/acme',
    );
    expect(there.code).toBe('insufficient_scope');
    expect(
      await refusal(
        listMemories(fx.ctx, outside, { folder: 'clients/nothing' }),
        'clients/nothing',
      ),
    ).toEqual(there);
  });

  it('lists nothing of another workspace', async () => {
    expect(await walk(fx.asAInOther, {})).toEqual([]);
  });

  it('refuses a cursor it did not make, a status and a kind it does not know', async () => {
    const cursor = { code: 'invalid_request', message: 'cursor is not valid' };
    const bad: [Input, { code: string; message: string }][] = [
      [{ cursor: 'nope' }, cursor],
      [
        {
          cursor: Buffer.from(`2026-11-01T10:00:00.000000Z|${randomUUID()}|x`).toString(
            'base64url',
          ),
        },
        cursor,
      ],
      [{ cursor: Buffer.from('2026-11-01T10:00:00Z|not-an-id').toString('base64url') }, cursor],
      // The right shape, but no such instant: refused here, never a failed cast in Postgres.
      ...[
        '2026-02-30T10:00:00.000000Z',
        '9999-99-99T99:99:99.999999Z',
        '0000-01-01T00:00:00.000000Z',
      ].map((at): [Input, typeof cursor] => [
        { cursor: Buffer.from(`${at}|${randomUUID()}`).toString('base64url') },
        cursor,
      ]),
      [
        { status: 'deleted' },
        {
          code: 'invalid_request',
          message: 'status is one of unreviewed, accepted, rejected, retired, archived',
        },
      ],
      [
        // The route's schema refuses this first; MCP and direct callers reach the domain's check.
        { kind: 'rumour' as unknown as Input['kind'] },
        {
          code: 'invalid_request',
          message:
            'kind is one of fact, decision, preference, procedure, correction, event, opinion',
        },
      ],
    ];
    for (const [input, refused] of bad) {
      await expect(listMemories(fx.ctx, fx.asB, input)).rejects.toMatchObject(refused);
    }
  });

  it('records one memory.list event with the count and no text', async () => {
    await listMemories(fx.ctx, fx.asB, {});
    const [event] = await fx.admin.execute<{
      action: string;
      resource_id: string | null;
      detail: Record<string, unknown>;
    }>(
      sql`select action, resource_id, detail from audit_events where actor_principal_id = ${fx.b} order by seq desc limit 1`,
    );
    expect(event).toMatchObject({
      action: 'memory.list',
      resource_id: null,
      detail: { count: 4, statuses: ['unreviewed', 'accepted'] },
    });
    expect(JSON.stringify(event?.detail)).not.toContain('Acme');
  });

  // From here on the tests change rows.

  it('reads decidedBy and decidedAt from the row, and narrows to a kind', async () => {
    await fx.admin.execute(sql`
      update memories set status = 'accepted', decided_by = ${fx.a},
             decided_at = '2026-11-02T09:00:00Z', kind = 'decision'
       where id = ${ids.acme1}`);
    // Not fact: a memory with no kind counts as one (stier-list.test.ts).
    const { data } = await listMemories(fx.ctx, fx.asB, { kind: 'decision' });
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      id: ids.acme1,
      status: 'accepted',
      kind: 'decision',
      decidedBy: { id: fx.a, displayName: 'a@test' },
      decidedAt: '2026-11-02T09:00:00.000Z',
    });
  });

  it('lists the live memories by default, and any of the four statuses on request', async () => {
    await forget(fx.ctx, fx.asA, { id: ids.notes, reason: 'Moved to the wiki' });
    expect(await walk(fx.asB, {})).toEqual([ids.acme2, ids.acme1, ids.clients]);
    expect(await walk(fx.asB, { status: 'retired' })).toEqual([ids.notes]);
    expect(await walk(fx.asB, { status: 'retired,accepted' })).toEqual([ids.notes, ids.acme1]);
    expect(await walk(fx.asB, { status: ' retired , ,accepted' })).toEqual([ids.notes, ids.acme1]);
  });

  it('breaks a tie on created_at by id, and pages without skipping or repeating a row', async () => {
    await fx.admin.execute(sql`
      update memories set created_at = (select created_at from memories where id = ${ids.acme2})
       where id = ${ids.acme1}`);
    const seen = await walk(fx.asB, { limit: 1, status: 'unreviewed,accepted,retired' });
    expect(seen).toHaveLength(4);
    expect([...seen].sort()).toEqual([ids.acme1, ids.acme2, ids.clients, ids.notes].sort());
    // Of the two with the same time, the larger id comes first.
    const tied = seen.filter((id) => id === ids.acme1 || id === ids.acme2);
    expect(tied).toEqual([ids.acme1, ids.acme2].sort().reverse());
  });
});
