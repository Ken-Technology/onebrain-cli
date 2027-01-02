import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type Db, withPrincipal } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticateAgentKey } from '../src/agents/keys.ts';
import { pgErrorCode } from '../src/errors.ts';
import type { Ctx } from '../src/index.ts';
import { testCaller } from './helpers.ts';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const SECRET = `${'S3cr3t'.repeat(5)}00`; // 32 base62 characters, built at run time
let database: TestDatabase;
let seed: Db; // superuser: row-level security does not apply
let ctx: Ctx;
const id = {} as Record<'org' | 'kenso' | 'a' | 'aClaude' | 'ciBot', string>;
const keys = {} as Record<'aClaude' | 'ciBot' | 'revoked' | 'expired', string>;

async function one(query: SQL): Promise<string> {
  return ((await seed.execute<{ id: string }>(query))[0] as { id: string }).id;
}
async function key(
  agent: string,
  keyId: string,
  extra: { expiresAt?: Date; revokedAt?: Date } = {},
) {
  await seed.execute(sql`
    insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes, expires_at, revoked_at)
    values (${id.kenso}, ${agent}, ${keyId}, ${sha256(SECRET)}, '{read,write,remember}'::text[],
            ${extra.expiresAt?.toISOString() ?? null}, ${extra.revokedAt?.toISOString() ?? null})`);
  return `ob_${keyId}_${SECRET}`;
}
const auth = (bearer: string, slug: string | null = 'kenso') =>
  authenticateAgentKey(ctx, bearer, slug, 'rest');

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin');
  const app = database.connect('app'); // onebrain_app
  id.org = await one(sql`insert into organizations (name) values ('Kenso') returning id`);
  id.kenso = await one(
    sql`insert into workspaces (organization_id, name, slug) values (${id.org}, 'Kenso', 'kenso') returning id`,
  );
  await seed.execute(
    sql`insert into workspaces (organization_id, name, slug) values (${id.org}, 'Other', 'other')`,
  );
  id.a = await one(
    sql`insert into principals (kind, email, display_name) values ('user', 'a@test', 'A') returning id`,
  );
  await seed.execute(
    sql`insert into workspace_members (workspace_id, principal_id, role) values (${id.kenso}, ${id.a}, 'editor')`,
  );
  id.aClaude = await one(
    sql`insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id) values ('agent', 'a-claude', ${id.kenso}, 'user', ${id.a}) returning id`,
  );
  id.ciBot = await one(
    sql`insert into principals (kind, display_name, workspace_id, owner_kind) values ('agent', 'ci-bot', ${id.kenso}, 'workspace') returning id`,
  );
  keys.aClaude = await key(id.aClaude, 'aClaudeKey01');
  keys.ciBot = await key(id.ciBot, 'ciBotKey0001');
  keys.revoked = await key(id.aClaude, 'revokedKey01', { revokedAt: new Date() });
  keys.expired = await key(id.aClaude, 'expiredKey01', {
    expiresAt: new Date(Date.now() - 60_000),
  });
  ctx = { db: app } as unknown as Ctx;
});
afterAll(() => database?.drop()); // closes both pools

/** The SQLSTATE a statement fails with, or 'ok'. */
const codeOf = (work: Promise<unknown>) =>
  work.then(
    () => 'ok',
    (error: unknown) => pgErrorCode(error) ?? 'no code',
  );

// Before the describe below: its last tests delete ci-bot and take a@test out of the workspace.
describe('91-key-pause.sql', () => {
  // Drizzle's client returns a timestamptz[] as its text ('{}'), so the events are counted.
  const pauseOf = async () => {
    const [row] = await seed.execute(
      sql`select paused_at, pause_reason, cardinality(guard_events) as guard_events
            from agent_keys where key_id = 'aClaudeKey01'`,
    );
    return { ...row };
  };
  const notPaused = { paused_at: null, pause_reason: null, guard_events: 0 };

  it('gives every key paused_at, pause_reason and guard_events, empty, and runs again', async () => {
    const columns = await seed.$client`
      select column_name as name, data_type, is_nullable, column_default
        from information_schema.columns
       where table_schema = 'public' and table_name = 'agent_keys'
         and column_name in ('paused_at', 'pause_reason', 'guard_events')
       order by 1`;
    expect(columns.map((c) => ({ ...c }))).toEqual([
      {
        name: 'guard_events',
        data_type: 'ARRAY',
        is_nullable: 'NO',
        column_default: "'{}'::timestamp with time zone[]",
      },
      { name: 'pause_reason', data_type: 'text', is_nullable: 'YES', column_default: null },
      {
        name: 'paused_at',
        data_type: 'timestamp with time zone',
        is_nullable: 'YES',
        column_default: null,
      },
    ]);
    expect(await pauseOf()).toEqual(notPaused);
    // The migrate step runs every file on every start: twice more must change nothing.
    const file = readFileSync(new URL('../../db/sql/91-key-pause.sql', import.meta.url), 'utf8');
    await seed.$client.unsafe(file);
    await seed.$client.unsafe(file);
    expect(await pauseOf()).toEqual(notPaused);
  });

  it('takes large_deletions as the one pause reason, and never a null list of events', async () => {
    const set = (change: SQL) =>
      codeOf(seed.execute(sql`update agent_keys set ${change} where key_id = 'aClaudeKey01'`));
    expect(await set(sql`pause_reason = 'tired'`)).toBe('23514');
    expect(await set(sql`guard_events = null`)).toBe('23502');
    expect(await set(sql`pause_reason = 'large_deletions', paused_at = now()`)).toBe('ok');
    expect(await set(sql`pause_reason = null, paused_at = null`)).toBe('ok');
    expect(await pauseOf()).toEqual(notPaused);
  });

  it("keeps the app role from setting them, even for the key's owner: a key only changes by being revoked", async () => {
    // a@test owns a-claude and may revoke its keys; refuse_agent_key_change allows nothing else.
    const owner = testCaller({ principalId: id.a, workspaceId: id.kenso, role: 'editor' });
    for (const change of [
      sql`paused_at = now()`,
      sql`pause_reason = 'large_deletions'`,
      sql`guard_events = array[now()]`,
    ]) {
      const update = withPrincipal(ctx.db, owner, (tx) =>
        tx.execute(sql`update agent_keys set ${change} where key_id = 'aClaudeKey01'`),
      );
      expect(await codeOf(update)).toBe('OB403');
    }
    expect(await pauseOf()).toEqual(notPaused);
  });
});

describe('authenticateAgentKey', () => {
  it('makes an owned agent a caller that acts for its person with the person role', async () => {
    expect(await auth(keys.aClaude)).toMatchObject({
      principalId: id.aClaude,
      kind: 'agent',
      displayName: 'a-claude',
      email: null,
      workspaceId: id.kenso,
      workspaceSlug: 'kenso',
      role: 'editor',
      ownerPrincipalId: id.a,
      actsAs: id.a,
      scopes: ['read', 'write', 'remember'],
      pathPrefix: null,
      via: 'rest',
      keyId: 'aClaudeKey01',
    });
  });

  it('makes a workspace-owned agent a caller that acts for itself with no role', async () => {
    expect(await auth(keys.ciBot)).toMatchObject({
      principalId: id.ciBot,
      role: null,
      ownerPrincipalId: null,
      actsAs: id.ciBot,
    });
  });

  it('uses the key workspace when no slug is given and answers 404 for another slug', async () => {
    expect((await auth(keys.aClaude, null)).workspaceSlug).toBe('kenso');
    await expect(auth(keys.aClaude, 'other')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('refuses a malformed, wrong, revoked or expired key', async () => {
    for (const bearer of [
      'ob_short_x',
      `ob_aClaudeKey01_${'x'.repeat(32)}`,
      keys.revoked,
      keys.expired,
      `ob_unknownKey12_${SECRET}`,
    ]) {
      await expect(auth(bearer)).rejects.toMatchObject({ code: 'unauthorized' });
    }
  });

  it('records when a key was last used', async () => {
    await auth(keys.ciBot);
    const [row] = await seed.execute<{ used: boolean }>(
      sql`select last_used_at is not null as used from agent_keys where key_id = 'ciBotKey0001'`,
    );
    expect(row?.used).toBe(true);
  });

  /** What the app role calls in Postgres for a key while `work` runs, in order. */
  const callsOf = async (work: () => Promise<unknown>) => {
    const calls: (string | undefined)[] = [];
    const options = ctx.db.$client.options as { debug?: unknown };
    options.debug = (_connection: number, text: string) => {
      calls.push(/(\w+)\(\$1\)/.exec(text)?.[1]);
    };
    try {
      await work();
    } finally {
      options.debug = false;
    }
    return calls;
  };
  const lastUse = async (keyId: string) => {
    const [row] = await seed.execute<{ age: number | null }>(
      sql`select extract(epoch from now() - last_used_at)::int as age from agent_keys where key_id = ${keyId}`,
    );
    return row?.age;
  };
  const NOTED = ['sign_in_agent_key', 'touch_agent_key'];
  const SIGNED_IN = ['sign_in_agent_key'];

  it('records the use of a key once a minute, and reads its pause on every request', async () => {
    const bearer = await key(id.ciBot, 'touchOnce001');
    const set = (change: SQL) =>
      seed.execute(sql`update agent_keys set ${change} where key_id = 'touchOnce001'`);
    expect(await callsOf(() => auth(bearer))).toEqual(NOTED);
    expect(await lastUse('touchOnce001')).toBeLessThan(30);
    expect(await callsOf(() => auth(bearer))).toEqual(SIGNED_IN);

    // The time stored with the key decides, and nothing this process remembers: another process or
    // the one before a restart may have noted the last use.
    await set(sql`last_used_at = now() - interval '40 seconds'`);
    expect(await callsOf(() => auth(bearer))).toEqual(SIGNED_IN);
    expect(await lastUse('touchOnce001')).toBeGreaterThanOrEqual(40);
    await set(sql`last_used_at = now() - interval '61 seconds'`);
    expect(await callsOf(() => auth(bearer))).toEqual(NOTED);
    expect(await lastUse('touchOnce001')).toBeLessThan(30);

    // Within the minute too, the one statement brings the pause: set and lifted, each from the next
    // request on.
    const pauseRead = async () => {
      let pausedAt: string | undefined;
      const calls = await callsOf(async () => {
        pausedAt = (await auth(bearer)).keyPausedAt;
      });
      expect(calls).toEqual(SIGNED_IN);
      return pausedAt;
    };
    expect(await pauseRead()).toBeUndefined();
    await set(sql`paused_at = '2026-11-20T10:00:00Z', pause_reason = 'large_deletions'`);
    expect(await pauseRead()).toBe('2026-11-20T10:00:00.000Z');
    await set(sql`paused_at = null, pause_reason = null`);
    expect(await pauseRead()).toBeUndefined();
  });

  it('never records a use for a wrong secret, which leaves the first real use to record', async () => {
    const bearer = await key(id.ciBot, 'wrongSecret1');
    const wrong = `ob_wrongSecret1_${'x'.repeat(32)}`;
    const refused = () => expect(auth(wrong)).rejects.toMatchObject({ code: 'unauthorized' });
    expect(await callsOf(refused)).toEqual(SIGNED_IN);
    expect(await lastUse('wrongSecret1')).toBeNull();
    expect(await callsOf(() => auth(bearer))).toEqual(NOTED);
    expect(await lastUse('wrongSecret1')).toBeLessThan(30);
  });

  it('refuses the key of a deleted agent', async () => {
    await seed.execute(sql`update principals set deleted_at = now() where id = ${id.ciBot}`);
    await expect(auth(keys.ciBot)).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('refuses an owned agent once its person has left the workspace', async () => {
    await seed.execute(sql`delete from workspace_members where principal_id = ${id.a}`);
    await expect(auth(keys.aClaude)).rejects.toMatchObject({ code: 'unauthorized' });
  });
});
