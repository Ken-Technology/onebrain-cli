// DEV-20542: POST memories/archive (memories/archive.ts). On the memories fixture: a@test and
// b@test are editors; clients/secret is restricted with no grant, so neither reads it.
import { randomUUID } from 'node:crypto';
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError } from '../../src/errors.ts';
import { archiveMemories } from '../../src/memories/archive.ts';
import { countMemories } from '../../src/memories/counts.ts';
import { forget } from '../../src/memories/forget.ts';
import { conflictOnDeadlock } from '../../src/memories/move.ts';
import { remember } from '../../src/memories/remember.ts';
import { restoreMemory } from '../../src/memories/restore.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
let n = 0;

beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
    for (const path of ['clients/acme', 'clients/secret']) await ensureFolder(tx, fx.asA, path);
  });
}, 60_000);
afterAll(() => fx?.close());

const save = async (caller: Caller, to?: string) =>
  (
    await remember(fx.ctx, caller, {
      text: `Statement ${++n} holds since March`,
      ...(to ? { folder: to } : {}),
    })
  ).memory.id;
const archive = (caller: Caller, ids: string[]) => archiveMemories(fx.ctx, caller, { ids });
const row = async (id: string) =>
  (
    await fx.admin.execute<{ status: string; prior_status: string | null; archived: boolean }>(sql`
      select status, prior_status, archived_at is not null as archived from memories where id = ${id}`)
  )[0];
const failure = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (error) {
    return { code: (error as { code: string }).code };
  }
  throw new Error('It did not fail');
};
const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
};
/** Until `n` backends of this test database wait for a lock (the test Postgres is shared). */
const untilWaiting = async (n: number) => {
  for (let tries = 0; tries < 400; tries++) {
    const [waiting] = await fx.admin.execute<{ n: number }>(sql`
      select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock'`);
    if ((waiting?.n ?? 0) >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Fewer than ${n} backends waited for a lock`);
};

describe('archiveMemories', () => {
  it('archives live memories with their status kept, and a restore puts them back', async () => {
    const one = await save(fx.asA, 'clients/acme');
    const accepted = await save(fx.asA, 'clients/acme');
    const mine = await save(fx.asA);
    await fx.admin.execute(sql`update memories set status = 'accepted' where id = ${accepted}`);
    // Its chunk: an archived memory keeps it.
    const chunk = randomUUID();
    await fx.admin.execute(sql`
      insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select ${chunk}, workspace_id, 'memory', id, folder_node_id, 0, '\\x00', ''::tsvector
        from memories where id = ${one}`);
    const before = (await countMemories(fx.ctx, fx.asA, { folder: 'clients/acme' })).total;

    expect(await archive(fx.asA, [one, accepted, mine, one])).toEqual({ archived: 3, skipped: [] });

    expect(await row(one)).toEqual({
      status: 'archived',
      prior_status: 'unreviewed',
      archived: true,
    });
    expect(await row(accepted)).toEqual({
      status: 'archived',
      prior_status: 'accepted',
      archived: true,
    });
    expect((await row(mine))?.status).toBe('archived');
    expect(await fx.admin.execute(sql`select 1 as kept from chunks where id = ${chunk}`)).toEqual([
      { kept: 1 },
    ]);
    // Live counts drop, and the archived ones are counted as such.
    expect((await countMemories(fx.ctx, fx.asA, { folder: 'clients/acme' })).total).toBe(
      before - 2,
    );
    expect(
      (await countMemories(fx.ctx, fx.asA, { folder: 'clients/acme', status: 'archived' })).total,
    ).toBe(2);
    // One event for the call, with numbers and folder ids.
    const events = await fx.admin.execute<{ detail: Record<string, unknown> }>(sql`
      select detail from audit_events
       where workspace_id = ${fx.kenso} and action = 'memory.archive' order by seq desc`);
    expect(events).toHaveLength(1);
    expect(events[0]?.detail).toMatchObject({ archived: 3, skipped: 0 });
    expect(events[0]?.detail.folders).toContain('private');

    expect((await restoreMemory(fx.ctx, fx.asA, accepted)).status).toBe('accepted');
    expect((await restoreMemory(fx.ctx, fx.asA, one)).status).toBe('unreviewed');
  });

  it('skips what is missing, hidden, not writable or not live, one by one', async () => {
    const live = await save(fx.asA, 'clients/acme');
    const already = await save(fx.asA, 'clients/acme');
    await archive(fx.asA, [already]);
    const retired = await save(fx.asA, 'clients/acme');
    await forget(fx.ctx, fx.asA, { id: retired, reason: 'Wrong' });
    const others = await save(fx.asA);
    const hidden = await save(fx.asA, 'clients/secret');
    await fx.admin.execute(
      sql`update nodes set access = 'restricted' where workspace_id = ${fx.kenso} and path = 'clients/secret'`,
    );
    const missing = randomUUID();
    expect(
      await archive(fx.asB, [others, hidden, missing, 'nope', already, retired, live]),
    ).toEqual({
      archived: 1,
      skipped: [
        { id: others, reason: 'not_found' },
        { id: hidden, reason: 'not_found' },
        { id: missing, reason: 'not_found' },
        { id: 'nope', reason: 'not_found' },
        { id: already, reason: 'not_live' },
        { id: retired, reason: 'not_live' },
      ],
    });

    // A viewer reads the folder and may not change it.
    const readOnly = await save(fx.asA, 'clients/acme');
    await fx.admin.execute(
      sql`update workspace_members set role = 'viewer' where workspace_id = ${fx.kenso} and principal_id = ${fx.b}`,
    );
    expect(await archive({ ...fx.asB, role: 'viewer' }, [readOnly])).toEqual({
      archived: 0,
      skipped: [{ id: readOnly, reason: 'forbidden' }],
    });
    await fx.admin.execute(
      sql`update workspace_members set role = 'editor' where workspace_id = ${fx.kenso} and principal_id = ${fx.b}`,
    );
    expect((await row(readOnly))?.status).toBe('unreviewed');
  });

  it('needs the remember scope, 1 to 200 ids, and stays inside a key’s prefix', async () => {
    const id = await save(fx.asA, 'clients/acme');
    expect(await failure(archive({ ...fx.asA, scopes: ['read', 'write'] }, [id]))).toEqual({
      code: 'insufficient_scope',
    });
    expect(await failure(archive(fx.asA, []))).toEqual({ code: 'invalid_request' });
    expect(
      await failure(
        archive(
          fx.asA,
          Array.from({ length: 201 }, () => randomUUID()),
        ),
      ),
    ).toEqual({ code: 'invalid_request' });
    expect(await archive({ ...fx.asAgent, pathPrefix: 'notes' }, [id])).toEqual({
      archived: 0,
      skipped: [{ id, reason: 'not_found' }],
    });
    expect(await archive({ ...fx.asAgent, pathPrefix: 'clients' }, [id])).toEqual({
      archived: 1,
      skipped: [],
    });
  });

  it('refuses a memory an applied change cites, as the dream pass never archives one', async () => {
    const cited = await save(fx.asA, 'clients/acme');
    const free = await save(fx.asA, 'clients/acme');
    await fx.admin.execute(sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, score)
      select ${fx.kenso}, ${cited}, folder_node_id, 'cited', 0.9 from memories where id = ${cited}`);
    expect(await archive(fx.asA, [cited, free])).toEqual({
      archived: 1,
      skipped: [{ id: cited, reason: 'refused' }],
    });
    expect((await row(cited))?.status).toBe('unreviewed');
  });

  it('answers refused again to every caller: sending it again changes nothing', async () => {
    const cited = await save(fx.asA, 'clients/acme');
    await fx.admin.execute(sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, score)
      select ${fx.kenso}, ${cited}, folder_node_id, 'cited', 0.9 from memories where id = ${cited}`);
    for (const caller of [fx.asA, fx.asA, fx.asB, fx.asAgent]) {
      expect(await archive(caller, [cited])).toEqual({
        archived: 0,
        skipped: [{ id: cited, reason: 'refused' }],
      });
    }
    expect(await row(cited)).toEqual({ status: 'unreviewed', prior_status: null, archived: false });
  });

  it('answers 409 conflict and changes nothing when it deadlocks', async () => {
    const [low, mid, high] = [
      await save(fx.asA, 'clients/acme'),
      await save(fx.asA, 'clients/acme'),
      await save(fx.asA, 'clients/acme'),
    ].sort() as [string, string, string];
    // Postgres ends the backend that finds the deadlock, and each looks once per lock wait,
    // deadlock_timeout after the wait began. So the archive must be the one that finds it
    // (DEV-27057): `other` already waits for it when its own wait for `high` closes the circle, and
    // `other` looks only after this test's time limit (a setting for a superuser, as the admin is).
    const lock = (tx: Pick<typeof fx.admin, 'execute'>, id: string) =>
      tx.execute(sql`select id from memories where id = ${id} for update`);
    const [midHeld, highHeld, askLow, freeMid] = [gate(), gate(), gate(), gate()];
    const holder = fx.admin.transaction(async (tx) => {
      await lock(tx, mid);
      midHeld.open();
      await freeMid.opened;
    });
    const other = fx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local deadlock_timeout = '1min'`);
      await lock(tx, high);
      highHeld.open();
      await askLow.opened;
      await lock(tx, low);
    });
    await Promise.all([midHeld.opened, highHeld.opened]);
    // The archive locks in id order: it takes `low` and stops at `mid`.
    const archiving = failure(archive(fx.asA, [low, mid, high]));
    await untilWaiting(1);
    askLow.open();
    await untilWaiting(2);
    freeMid.open();
    const [answer] = await Promise.all([archiving, other, holder]);
    expect(answer).toEqual({ code: 'conflict' });
    for (const id of [low, mid, high]) expect((await row(id))?.status).toBe('unreviewed');
  });
});

describe('conflictOnDeadlock', () => {
  // A move or an archive inside it that Postgres ends as a deadlock victim (40P01) or a
  // serialization failure (40001) wrote nothing: 409 conflict, which the CLI and the web app send
  // again, not the API's 503 busy. Every other error passes through as it was.
  const thrown = async (error: unknown) => {
    try {
      await conflictOnDeadlock(() => Promise.reject(error));
    } catch (caught) {
      return caught;
    }
    throw new Error('It did not fail');
  };

  it('answers a serialization failure as 409 conflict, as it answers a deadlock', async () => {
    for (const code of ['40001', '40P01']) {
      for (const error of [Object.assign(new Error('pg'), { code }), { cause: { code } }]) {
        const caught = await thrown(error);
        expect(caught).toBeInstanceOf(DomainError);
        expect(caught).toMatchObject({ code: 'conflict' });
      }
    }
  });

  it('passes every other error through as it was', async () => {
    const unique = Object.assign(new Error('pg'), { code: '23505' });
    expect(await thrown(unique)).toBe(unique);
    const refusal = new DomainError('forbidden', 'No');
    expect(await thrown(refusal)).toBe(refusal);
    expect(await conflictOnDeadlock(async () => 7)).toBe(7);
  });
});
