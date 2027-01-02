import { randomUUID } from 'node:crypto';
import type { Caller } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticateAgentKey, createKey, listKeys, resumeKey } from '../src/agents/keys.ts';
import { requireScope } from '../src/agents/scopes.ts';
import { getFile } from '../src/files/get.ts';
import {
  GUARD_BURST_EVENTS,
  GUARD_DAILY_EVENTS,
  GUARD_DAILY_WINDOW_HOURS,
  GUARD_WINDOW_MINUTES,
} from '../src/files/guard.ts';
import { putFile } from '../src/files/put.ts';
import { restoreFile } from '../src/files/restore.ts';
import { forget } from '../src/memories/forget.ts';
import { getMemory } from '../src/memories/get.ts';
import { remember } from '../src/memories/remember.ts';
import { createSource } from '../src/sources/create.ts';
import { deleteSource } from '../src/sources/delete.ts';
import { deleteNode } from '../src/tree/delete.ts';
import type { Improvement } from '../src/types.ts';
import { testCaller } from './helpers.ts';
import { type Fixture, setup } from './improvements/fixture.ts';

type Written = { version?: number; improvement?: Improvement };
type Failure = { code: string; message: string; extra: Record<string, unknown> };

const PAUSED =
  'This key is paused after 50 large deletions or deletes in 10 minutes, or 1000 in 24 hours. It can still read. A workspace admin can resume it: onebrain admin keys resume <agent> <key id>';
/** The 409 large_deletion message for a write that keeps 100 of 2,000 bytes of `path`. */
const refusal = (path: string) => ({
  code: 'large_deletion',
  message: `This change would keep 5% of ${path} (100 of 2000 bytes). A write by an agent or through MCP cannot remove most of a file: change only the parts that are wrong.`,
  extra: { path, keptPercent: 5 },
});
/** The improvements on the file at `path`, as the owner role. */
const proposals = async (path: string) => {
  const [row] = await fx.admin.execute<{ n: number }>(sql`
    select count(*)::int as n from improvements i join nodes n on n.id = i.node_id
     where n.workspace_id = ${fx.kenso} and n.path = ${path}`);
  return Number(row?.n);
};
/** The events nearBurst gives a key: its next three counted events end its burst. */
const SEEDED = GUARD_BURST_EVENTS - 3;

let fx: Fixture;
let boss: Caller; // a workspace admin, a person

/** `n` bytes of plain words: one byte a character, and nothing the redactor masks. */
const text = (n: number) => 'The handbook says so. '.repeat(Math.ceil(n / 22)).slice(0, n);
const write = (caller: Caller, path: string, bytes: number, baseVersion: number) =>
  putFile(fx.ctx, caller, { path, body: text(bytes), baseVersion }) as Promise<Written>;
/** A file a person wrote, at version 1. */
const seedFile = (path: string, bytes: number) => write(fx.asA, path, bytes, 0);
const failure = async (call: Promise<unknown>): Promise<Failure> => {
  try {
    await call;
  } catch (error) {
    return error as Failure;
  }
  throw new Error('Expected the call to fail');
};
const thrown = (call: () => void): Failure => {
  try {
    call();
  } catch (error) {
    return error as Failure;
  }
  throw new Error('Expected the call to throw');
};
/** A new key of a-claude, made by its owner and signed in as the API does it. */
const mint = async () => {
  const made = await createKey(fx.ctx, fx.asA, { agentId: fx.agentId });
  const signIn = () => authenticateAgentKey(fx.ctx, made.key, 'kenso', 'rest');
  return { keyId: made.keyId, signIn, caller: await signIn() };
};
const keyState = async (keyId: string) => {
  const [row] = await fx.admin.execute<{ paused: boolean; events: number }>(sql`
    select paused_at is not null as paused, cardinality(guard_events) as events
      from agent_keys where key_id = ${keyId}`);
  return { paused: row?.paused, events: row?.events };
};
/**
 * Writes SEEDED counted events from the last minute into the key's guard_events, as the owner
 * role, so a test drives the key to its pause with three real calls, not GUARD_BURST_EVENTS.
 */
const nearBurst = (keyId: string) =>
  fx.admin.execute(sql`
    update agent_keys
       set guard_events = array(select now() - interval '1 minute'
                                  from generate_series(1, ${SEEDED}::int))
     where key_id = ${keyId}`);
const events = async (action: string) => [
  ...(await fx.admin.execute<{ actor: string; detail: Record<string, unknown> }>(sql`
    select actor_principal_id as actor, detail from audit_events
     where action = ${action} order by seq`)),
];

beforeAll(async () => {
  fx = await setup();
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    with p as (insert into principals (kind, display_name, email)
               values ('user', 'boss@test', 'boss@test') returning id)
    insert into workspace_members (workspace_id, principal_id, role)
    select ${fx.kenso}, p.id, 'admin' from p returning principal_id as id`);
  boss = testCaller({
    principalId: row?.id as string,
    workspaceId: fx.kenso,
    workspaceSlug: 'kenso',
    role: 'admin',
    email: 'boss@test',
  });
  // handbook is a direct folder: an agent's write there is applied without a person.
  await seedFile('handbook/one.md', 2000);
  await seedFile('handbook/two.md', 2000);
  await seedFile('handbook/three.md', 2000);
  await fx.setPolicy('handbook', 'direct');
});
afterAll(() => fx?.close());

describe('a paused key', () => {
  let key: Awaited<ReturnType<typeof mint>>;
  let paused: Caller;

  it('signs in with its key id and no pause, and with keyPausedAt once it is paused', async () => {
    key = await mint();
    expect(key.caller.keyId).toBe(key.keyId);
    expect(key.caller.keyPausedAt).toBeUndefined();
    // As the superuser: this block is about what a pause does, not about what sets it.
    await fx.admin.execute(sql`
      update agent_keys set paused_at = now(), pause_reason = 'large_deletions'
       where key_id = ${key.keyId}`);
    paused = await key.signIn();
    expect(paused.keyPausedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('is refused every call that needs write or remember with key_paused, and still reads', async () => {
    const refused = await failure(write(paused, 'handbook/one.md', 1900, 1));
    expect(refused).toMatchObject({
      code: 'key_paused',
      message: PAUSED,
      extra: { reason: 'large_deletions', pausedAt: paused.keyPausedAt },
    });
    expect(
      (await failure(remember(fx.ctx, paused, { text: 'A paused key remembers nothing.' }))).code,
    ).toBe('key_paused');
    expect((await failure(deleteNode(fx.ctx, paused, { path: 'handbook/one.md' }))).code).toBe(
      'key_paused',
    );
    expect(
      (await failure(restoreFile(fx.ctx, paused, { path: 'handbook/one.md', version: 1 }))).code,
    ).toBe('key_paused');
    expect((await getFile(fx.ctx, paused, { path: 'handbook/one.md' })).version).toBe(1);
    // The pause is checked before the scope: a paused key with only read is told it is paused.
    const readOnly = { ...paused, scopes: ['read' as const] };
    expect(() => requireScope(readOnly, 'read')).not.toThrow();
    expect(thrown(() => requireScope(readOnly, 'write')).code).toBe('key_paused');
    expect(thrown(() => requireScope(readOnly, 'remember')).code).toBe('key_paused');
  });

  it('shows its pause in the list of keys, and null for a key that is not paused', async () => {
    const other = await mint();
    const { data } = await listKeys(fx.ctx, fx.asA, { agentId: fx.agentId });
    expect(data.find((k) => k.keyId === key.keyId)).toMatchObject({
      pausedAt: paused.keyPausedAt,
      pauseReason: 'large_deletions',
    });
    expect(data.find((k) => k.keyId === other.keyId)).toMatchObject({
      pausedAt: null,
      pauseReason: null,
    });
  });

  it('is resumed by a workspace admin only, which clears the pause and records key.resume', async () => {
    const input = { agentId: fx.agentId, keyId: key.keyId };
    // The agent's owner is an editor: an owner who is not an admin cannot lift the pause.
    expect((await failure(resumeKey(fx.ctx, fx.asA, input))).code).toBe('forbidden');
    expect((await failure(resumeKey(fx.ctx, paused, input))).code).toBe('forbidden');
    expect((await failure(resumeKey(fx.ctx, boss, { ...input, keyId: 'noSuchKey012' }))).code).toBe(
      'not_found',
    );
    expect(await keyState(key.keyId)).toEqual({ paused: true, events: 0 });

    expect(await resumeKey(fx.ctx, boss, input)).toMatchObject({
      keyId: key.keyId,
      pausedAt: null,
      pauseReason: null,
    });
    expect(await keyState(key.keyId)).toEqual({ paused: false, events: 0 });
    const resumes = await events('key.resume');
    expect(resumes).toHaveLength(1);
    expect(resumes[0]).toMatchObject({ actor: boss.principalId, detail: { keyId: key.keyId } });

    const back = await key.signIn();
    expect(back.keyPausedAt).toBeUndefined();
    expect((await write(back, 'handbook/one.md', 1900, 1)).version).toBe(2);
    // A key that is not paused comes back as it is.
    expect(await resumeKey(fx.ctx, boss, input)).toMatchObject({ pausedAt: null });
  });
});

describe('a large deletion by an agent key', () => {
  let key: Awaited<ReturnType<typeof mint>>;

  it('is refused in a direct folder with 409 large_deletion, is not counted, and the file stays', async () => {
    key = await mint();
    await nearBurst(key.keyId);
    const refused = await failure(write(key.caller, 'handbook/two.md', 100, 1));
    expect(refused).toMatchObject(refusal('handbook/two.md'));
    expect((await getFile(fx.ctx, fx.asA, { path: 'handbook/two.md' })).version).toBe(1);
    expect(await proposals('handbook/two.md')).toBe(0);
    expect(await keyState(key.keyId)).toEqual({ paused: false, events: SEEDED });
    // The same write again is refused again, and still not counted.
    expect((await failure(write(key.caller, 'handbook/two.md', 100, 1))).code).toBe(
      'large_deletion',
    );
    expect(await keyState(key.keyId)).toEqual({ paused: false, events: SEEDED });
  });

  it('is still counted under me/, and the last event of the burst pauses the key and records key.pause once', async () => {
    for (const name of ['k1', 'k2', 'k3']) {
      expect((await write(key.caller, `me/${name}.md`, 2000, 0)).version).toBe(1);
    }
    expect((await write(key.caller, 'me/k1.md', 100, 1)).version).toBe(2);
    expect((await write(key.caller, 'me/k2.md', 100, 1)).version).toBe(2);
    await write(key.caller, 'me/k3.md', 100, 1);
    expect(await keyState(key.keyId)).toEqual({ paused: true, events: GUARD_BURST_EVENTS });
    const pauses = await events('key.pause');
    expect(pauses).toHaveLength(1);
    expect(pauses[0]).toMatchObject({
      actor: fx.agentId,
      detail: {
        keyId: key.keyId,
        reason: 'large_deletions',
        count: GUARD_BURST_EVENTS,
        windowMinutes: GUARD_WINDOW_MINUTES,
      },
    });
    // The pause holds from the key's next call.
    const next = await key.signIn();
    expect((await failure(write(next, 'handbook/one.md', 1800, 2))).code).toBe('key_paused');
  });

  it('does not refuse an edit that keeps 20% of the file, or the emptying of a stub', async () => {
    const fresh = await mint();
    await seedFile('handbook/edit.md', 2000);
    await seedFile('handbook/stub.md', 999);
    expect((await write(fresh.caller, 'handbook/edit.md', 400, 1)).version).toBe(2);
    expect((await write(fresh.caller, 'handbook/stub.md', 1, 1)).version).toBe(2);
    expect(await keyState(fresh.keyId)).toEqual({ paused: false, events: 0 });
  });

  it('is applied and counted under me/, with the guard fields on file.write', async () => {
    const fresh = await mint();
    expect((await write(fresh.caller, 'me/notes.md', 2000, 0)).version).toBe(1);
    expect((await write(fresh.caller, 'me/notes.md', 100, 1)).version).toBe(2);
    expect((await events('file.write')).at(-1)?.detail).toMatchObject({
      version: 2,
      guard: 'large_deletion',
      oldBytes: 2000,
      newBytes: 100,
      keyId: fresh.keyId,
    });
    expect(await keyState(fresh.keyId)).toEqual({ paused: false, events: 1 });
  });

  it('is refused in a review folder and when the agent asks for review, and nothing is proposed', async () => {
    const fresh = await mint();
    await seedFile('policies/leave.md', 2000);
    await fx.setPolicy('policies', 'review');
    const inReview = await failure(
      putFile(fx.ctx, fresh.caller, {
        path: 'policies/leave.md',
        body: text(100),
        baseVersion: 1,
        why: 'Trimmed.',
      }),
    );
    expect(inReview).toMatchObject(refusal('policies/leave.md'));
    await seedFile('handbook/ask.md', 2000);
    const asked = await failure(
      putFile(fx.ctx, fresh.caller, {
        path: 'handbook/ask.md',
        body: text(100),
        baseVersion: 1,
        propose: true,
      }),
    );
    expect(asked).toMatchObject(refusal('handbook/ask.md'));
    expect(await proposals('policies/leave.md')).toBe(0);
    expect(await proposals('handbook/ask.md')).toBe(0);
    expect(await keyState(fresh.keyId)).toEqual({ paused: false, events: 0 });
    // An ordinary write in the review folder is refused too, and is no guard event.
    const plain = await failure(write(fresh.caller, 'policies/leave.md', 1900, 1));
    expect(plain.code).toBe('forbidden');
    expect(await proposals('policies/leave.md')).toBe(0);
    expect(await keyState(fresh.keyId)).toEqual({ paused: false, events: 0 });
  });

  it('is applied and counted for an import that sends allowLargeDeletion, so a runaway import still pauses its key', async () => {
    const fresh = await mint();
    await seedFile('handbook/mirror.md', 2000);
    const send = (more: { allowLargeDeletion?: boolean }) =>
      putFile(fx.ctx, fresh.caller, {
        path: 'handbook/mirror.md',
        body: text(100),
        baseVersion: 1,
        changeKind: 'import',
        ...more,
      });
    expect((await failure(send({}))).code).toBe('large_deletion');
    expect(await keyState(fresh.keyId)).toEqual({ paused: false, events: 0 });
    expect(await send({ allowLargeDeletion: true })).toMatchObject({ version: 2 });
    expect(await keyState(fresh.keyId)).toEqual({ paused: false, events: 1 });
  });

  it('is refused as a restore with 409 large_deletion, not counted, and a restore that keeps the size goes through', async () => {
    const fresh = await mint();
    await seedFile('handbook/restore.md', 100); // version 1
    await write(fx.asA, 'handbook/restore.md', 2000, 1); // version 2
    const refused = await failure(
      restoreFile(fx.ctx, fresh.caller, { path: 'handbook/restore.md', version: 1 }),
    );
    expect(refused).toMatchObject(refusal('handbook/restore.md'));
    expect(await keyState(fresh.keyId)).toEqual({ paused: false, events: 0 });
    await write(fx.asA, 'handbook/restore.md', 1900, 2); // version 3
    expect(
      (await restoreFile(fx.ctx, fresh.caller, { path: 'handbook/restore.md', version: 2 }))
        .version,
    ).toBe(4);
    // A person restores what they like.
    expect(
      (await restoreFile(fx.ctx, fx.asA, { path: 'handbook/restore.md', version: 1 })).version,
    ).toBe(5);
  });

  it('does not count events older than 10 minutes toward the burst, and keeps them for the day', async () => {
    const fresh = await mint();
    // One short of the burst, all 11 minutes old.
    await fx.admin.execute(sql`
      update agent_keys
         set guard_events = array(select now() - interval '11 minutes'
                                    from generate_series(1, ${GUARD_BURST_EVENTS - 1}::int))
       where key_id = ${fresh.keyId}`);
    expect((await write(fresh.caller, 'me/old.md', 2000, 0)).version).toBe(1);
    expect((await write(fresh.caller, 'me/old.md', 100, 1)).version).toBe(2);
    // Hardening 21: the old events stay in guard_events, for the daily window.
    expect(await keyState(fresh.keyId)).toEqual({ paused: false, events: GUARD_BURST_EVENTS });
  });

  it("refuses a person's large deletion through MCP, and never pauses anything", async () => {
    const viaMcp: Caller = { ...fx.asA, via: 'mcp' };
    const before = (await events('key.pause')).length;
    for (const name of ['p1', 'p2', 'p3']) {
      await seedFile(`handbook/${name}.md`, 2000);
      expect(await failure(write(viaMcp, `handbook/${name}.md`, 100, 1))).toMatchObject(
        refusal(`handbook/${name}.md`),
      );
    }
    expect(await events('key.pause')).toHaveLength(before);
  });
});

describe('a delete by an agent key', () => {
  it('counts every delete of a file and refuses the last of the burst, which removes nothing', async () => {
    const fresh = await mint();
    await nearBurst(fresh.keyId);
    for (const name of ['d1', 'd2', 'd3']) await seedFile(`handbook/${name}.md`, 10);
    await deleteNode(fx.ctx, fresh.caller, { path: 'handbook/d1.md' });
    await deleteNode(fx.ctx, fresh.caller, { path: 'handbook/d2.md' });
    const deletes = await events('node.delete');
    const counted = { count: 1, guard: 'delete', keyId: fresh.keyId };
    expect(deletes.slice(-2).map((event) => event.detail)).toEqual([counted, counted]);
    const pauses = (await events('key.pause')).length;

    const refused = await failure(deleteNode(fx.ctx, fresh.caller, { path: 'handbook/d3.md' }));
    expect(refused).toMatchObject({
      code: 'key_paused',
      message: PAUSED,
      extra: { reason: 'large_deletions' },
    });
    expect(refused.extra.pausedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // The file is still there, the pause and its event are committed, and no third node.delete.
    expect((await getFile(fx.ctx, fx.asA, { path: 'handbook/d3.md' })).version).toBe(1);
    expect(await keyState(fresh.keyId)).toEqual({ paused: true, events: GUARD_BURST_EVENTS });
    expect(await events('key.pause')).toHaveLength(pauses + 1);
    expect(await events('node.delete')).toHaveLength(deletes.length);
  });

  it('answers a call that signed in before the pause key_paused with the time of the pause, and removes nothing', async () => {
    const fresh = await mint(); // signed in while the key was not paused
    await seedFile('handbook/f1.md', 10);
    await seedFile('handbook/f2.md', 2000);
    // Another call of the same key paused it after this one signed in.
    await fx.admin.execute(sql`
      update agent_keys set paused_at = now(), pause_reason = 'large_deletions'
       where key_id = ${fresh.keyId}`);
    const { keyPausedAt } = await fresh.signIn();
    expect(keyPausedAt).toBeDefined();
    const deleted = await failure(deleteNode(fx.ctx, fresh.caller, { path: 'handbook/f1.md' }));
    expect(deleted).toMatchObject({
      code: 'key_paused',
      message: PAUSED,
      extra: { reason: 'large_deletions', pausedAt: keyPausedAt },
    });
    // A large deletion is refused before it could count (S-tier D3).
    const cut = await failure(write(fresh.caller, 'handbook/f2.md', 100, 1));
    expect(cut).toMatchObject({ code: 'large_deletion' });
    expect((await getFile(fx.ctx, fx.asA, { path: 'handbook/f1.md' })).version).toBe(1);
    expect((await getFile(fx.ctx, fx.asA, { path: 'handbook/f2.md' })).version).toBe(1);
    expect(await keyState(fresh.keyId)).toEqual({ paused: true, events: 0 });
  });

  it('counts large deletions under me/ and deletes together', async () => {
    const fresh = await mint();
    await nearBurst(fresh.keyId);
    await write(fresh.caller, 'me/m1.md', 2000, 0);
    await write(fresh.caller, 'me/m2.md', 2000, 0);
    await seedFile('handbook/m3.md', 10);
    await write(fresh.caller, 'me/m1.md', 100, 1);
    await write(fresh.caller, 'me/m2.md', 100, 1);
    expect((await failure(deleteNode(fx.ctx, fresh.caller, { path: 'handbook/m3.md' }))).code).toBe(
      'key_paused',
    );
    expect((await getFile(fx.ctx, fx.asA, { path: 'handbook/m3.md' })).version).toBe(1);
  });

  it("counts no delete of a person's, in the app or through MCP", async () => {
    const before = (await events('key.pause')).length;
    for (const [name, caller] of [
      ['q1', fx.asA],
      ['q2', fx.asA],
      ['q3', { ...fx.asA, via: 'mcp' }],
      ['q4', { ...fx.asA, via: 'mcp' }],
    ] as const) {
      await seedFile(`handbook/${name}.md`, 10);
      await deleteNode(fx.ctx, caller, { path: `handbook/${name}.md` });
    }
    expect((await events('node.delete')).at(-1)?.detail).toEqual({ count: 1 });
    expect(await events('key.pause')).toHaveLength(before);
  });
});

describe('a forget by an agent key (hardening 20)', () => {
  /** A memory a@test saved in handbook, which a key of a-claude may forget. */
  const seedMemory = async (text: string) =>
    (await remember(fx.ctx, fx.asA, { text, folder: 'handbook' })).memory.id;
  const forgetAs = (caller: Caller, id: string) =>
    forget(fx.ctx, caller, { id, reason: 'Out of date.' });

  it('counts every forget, REST or MCP, and refuses the last of the burst, which retires nothing', async () => {
    const fresh = await mint();
    await nearBurst(fresh.keyId);
    const ids = [
      await seedMemory('The offsite is in Lisbon.'),
      await seedMemory('The offsite is in May.'),
      await seedMemory('The offsite has its own budget.'),
    ] as [string, string, string];
    await forgetAs(fresh.caller, ids[0]);
    await forgetAs({ ...fresh.caller, via: 'mcp' }, ids[1]);
    const forgets = await events('memory.forget');
    for (const event of forgets.slice(-2)) {
      expect(event).toMatchObject({
        actor: fx.agentId,
        detail: { guard: 'delete', keyId: fresh.keyId },
      });
    }
    expect(await keyState(fresh.keyId)).toEqual({ paused: false, events: SEEDED + 2 });
    const pauses = (await events('key.pause')).length;

    const refused = await failure(forgetAs(fresh.caller, ids[2]));
    expect(refused).toMatchObject({
      code: 'key_paused',
      message: PAUSED,
      extra: { reason: 'large_deletions' },
    });
    expect(refused.extra.pausedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // The memory is live, the pause and its event are committed, and no third memory.forget.
    const kept = await getMemory(fx.ctx, fx.asA, { id: ids[2] });
    expect(kept.validTo).toBeNull();
    expect(kept.status).not.toBe('retired');
    expect(await keyState(fresh.keyId)).toEqual({ paused: true, events: GUARD_BURST_EVENTS });
    expect(await events('key.pause')).toHaveLength(pauses + 1);
    expect(await events('memory.forget')).toHaveLength(forgets.length);
  });

  it('counts forgets and deletes together', async () => {
    const fresh = await mint();
    await nearBurst(fresh.keyId);
    await seedFile('handbook/g1.md', 10);
    const id = await seedMemory('The offsite bus leaves at nine.');
    await forgetAs(fresh.caller, await seedMemory('The offsite bus leaves at eight.'));
    await deleteNode(fx.ctx, fresh.caller, { path: 'handbook/g1.md' });
    expect((await failure(forgetAs(fresh.caller, id))).code).toBe('key_paused');
    expect((await getMemory(fx.ctx, fx.asA, { id })).validTo).toBeNull();
  });

  it("counts no forget of a person's, in the app or through MCP", async () => {
    const before = (await events('key.pause')).length;
    const callers = [
      fx.asA,
      fx.asA,
      { ...fx.asA, via: 'mcp' as const },
      { ...fx.asA, via: 'mcp' as const },
    ];
    for (const [index, caller] of callers.entries()) {
      await forgetAs(caller, await seedMemory(`A person forgets note ${index}.`));
      const [event] = (await events('memory.forget')).slice(-1);
      expect(event?.actor).toBe(fx.asA.principalId);
      expect(event?.detail).not.toHaveProperty('guard');
      expect(event?.detail).not.toHaveProperty('keyId');
    }
    expect(await events('key.pause')).toHaveLength(before);
  });
});

describe('a delete of a source by an agent key (hardening 21)', () => {
  let n = 0;
  /** A session or an upload in handbook, or private to the caller (a@test by default). */
  const seedSource = async (
    options: { private?: boolean; kind?: 'session' | 'upload'; caller?: Caller } = {},
  ) => {
    n += 1;
    const place = options.private ? { visibility: 'private' as const } : { folder: 'handbook' };
    const content = `user: item ${n}\nassistant: noted, item ${n}.`;
    const kind = options.kind ?? 'session';
    return (await createSource(fx.ctx, options.caller ?? fx.asA, { kind, ...place, content })).id;
  };
  const exists = async (id: string) =>
    (await fx.admin.execute(sql`select 1 from source_items where id = ${id}`)).length === 1;
  const deleteAs = (caller: Caller, id: string) => deleteSource(fx.ctx, caller, { id });

  it('deletes two as a person would, each counted, and refuses the last of the burst, which deletes nothing', async () => {
    const fresh = await mint();
    await nearBurst(fresh.keyId);
    // a-claude acts for a@test: a shared session, a@test's private one, and an upload.
    const ids = [
      await seedSource(),
      await seedSource({ private: true }),
      await seedSource({ kind: 'upload' }),
    ] as [string, string, string];
    await deleteAs(fresh.caller, ids[0]);
    await deleteAs(fresh.caller, ids[1]);
    expect(await exists(ids[0])).toBe(false);
    expect(await exists(ids[1])).toBe(false);
    const deletes = await events('source.delete');
    for (const event of deletes.slice(-2)) {
      expect(event.actor).toBe(fx.agentId);
      expect(event.detail).toEqual({
        kind: 'session',
        quotes: 0,
        memories: 0,
        guard: 'delete',
        keyId: fresh.keyId,
      });
    }
    expect(await keyState(fresh.keyId)).toEqual({ paused: false, events: SEEDED + 2 });
    const pauses = (await events('key.pause')).length;

    const refused = await failure(deleteAs(fresh.caller, ids[2]));
    expect(refused).toMatchObject({
      code: 'key_paused',
      message: PAUSED,
      extra: { reason: 'large_deletions' },
    });
    expect(refused.extra.pausedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // The upload is still there, the pause and its event are committed, and no third source.delete.
    expect(await exists(ids[2])).toBe(true);
    expect(await keyState(fresh.keyId)).toEqual({ paused: true, events: GUARD_BURST_EVENTS });
    const paused = await events('key.pause');
    expect(paused).toHaveLength(pauses + 1);
    expect(paused.at(-1)?.detail).toEqual({
      keyId: fresh.keyId,
      reason: 'large_deletions',
      count: GUARD_BURST_EVENTS,
      windowMinutes: GUARD_WINDOW_MINUTES,
    });
    expect(await events('source.delete')).toHaveLength(deletes.length);
    await deleteAs(fx.asA, ids[2]); // a person still deletes it
    expect(await exists(ids[2])).toBe(false);
  });

  it('answers 404 for a source the key cannot see and for one outside its path prefix, and counts neither', async () => {
    const fresh = await mint();
    const made = await createKey(fx.ctx, fx.asA, { agentId: fx.agentId, pathPrefix: 'notes' });
    const limited = await authenticateAgentKey(fx.ctx, made.key, 'kenso', 'rest');
    const hidden = await seedSource({ private: true, caller: boss }); // boss's, not a@test's
    const shared = await seedSource();
    const mine = await seedSource({ private: true });
    const notFound = { code: 'not_found', message: 'No such source' };
    for (const id of [hidden, randomUUID(), 'not-an-id']) {
      expect(await failure(deleteAs(fresh.caller, id))).toMatchObject(notFound);
    }
    for (const id of [shared, mine, hidden]) {
      expect(await failure(deleteAs(limited, id))).toMatchObject(notFound);
    }
    for (const id of [hidden, shared, mine]) expect(await exists(id)).toBe(true);
    expect(await keyState(fresh.keyId)).toEqual({ paused: false, events: 0 });
    expect(await keyState(made.keyId)).toEqual({ paused: false, events: 0 });
  });

  it('counts no delete of a source by a person, in the app or through MCP', async () => {
    const before = (await events('key.pause')).length;
    for (const caller of [fx.asA, fx.asA, fx.asA, { ...fx.asA, via: 'mcp' as const }]) {
      const id = await seedSource();
      await deleteAs(caller, id);
      expect(await exists(id)).toBe(false);
      const [event] = (await events('source.delete')).slice(-1);
      expect(event?.actor).toBe(fx.asA.principalId);
      expect(event?.detail).toEqual({ kind: 'session', quotes: 0, memories: 0 });
    }
    expect(await events('key.pause')).toHaveLength(before);
  });

  it('counts a delete of a file, a delete of a source and a forget by one key toward the same burst', async () => {
    const memory = async (text: string) =>
      (await remember(fx.ctx, fx.asA, { text, folder: 'handbook' })).memory.id;
    const forgetAs = (caller: Caller, id: string) =>
      forget(fx.ctx, caller, { id, reason: 'Out of date.' });

    // The forget is the last.
    const first = await mint();
    await nearBurst(first.keyId);
    await seedFile('handbook/s1.md', 10);
    const kept = await memory('The ferry to the offsite leaves at ten.');
    await deleteNode(fx.ctx, first.caller, { path: 'handbook/s1.md' });
    await deleteAs(first.caller, await seedSource());
    expect((await failure(forgetAs(first.caller, kept))).code).toBe('key_paused');
    expect((await getMemory(fx.ctx, fx.asA, { id: kept })).validTo).toBeNull();

    // The delete of a source is the last.
    const second = await mint();
    await nearBurst(second.keyId);
    await seedFile('handbook/s2.md', 10);
    const source = await seedSource();
    await forgetAs(second.caller, await memory('The ferry to the offsite leaves at nine.'));
    await deleteNode(fx.ctx, second.caller, { path: 'handbook/s2.md' });
    expect((await failure(deleteAs(second.caller, source))).code).toBe('key_paused');
    expect(await exists(source)).toBe(true);
    expect(await keyState(second.keyId)).toEqual({ paused: true, events: GUARD_BURST_EVENTS });
  });
});

describe('the daily window (hardening 21)', () => {
  const ago = (interval: string): SQL => sql`now() - ${interval}::interval`;
  /** `count` times spread from 23 hours to 1 hour ago: inside the day, none in the last 10 minutes. */
  const spread = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      ago(
        `${(GUARD_DAILY_WINDOW_HOURS - 1) * 60 - Math.floor((22 * 60 * i) / (count - 1))} minutes`,
      ),
    );
  /** Writes the key's counted events straight into agent_keys, as the owner role. */
  const seedEvents = (keyId: string, times: SQL[]) =>
    fx.admin.execute(sql`
      update agent_keys set guard_events = array[${sql.join(times, sql`, `)}]::timestamptz[]
       where key_id = ${keyId}`);
  let made = 0;
  /** A small file in handbook, which an agent key's delete counts. */
  const newFile = async () => {
    made += 1;
    const path = `handbook/day${made}.md`;
    await seedFile(path, 10);
    return path;
  };
  const deleteAs = (caller: Caller, path: string) => deleteNode(fx.ctx, caller, { path });

  it('keeps its numbers (DEV-14240): 50 in 10 minutes, 1,000 counted events in 24 hours', () => {
    expect([GUARD_BURST_EVENTS, GUARD_WINDOW_MINUTES]).toEqual([50, 10]);
    expect([GUARD_DAILY_EVENTS, GUARD_DAILY_WINDOW_HOURS]).toEqual([1000, 24]);
  });

  it('pauses the key at the 1,000th counted event in 24 hours, which is not applied, and key.pause carries the daily numbers', async () => {
    const fresh = await mint();
    await seedEvents(fresh.keyId, spread(GUARD_DAILY_EVENTS - 1));
    const pauses = (await events('key.pause')).length;
    const path = await newFile();
    expect(await failure(deleteAs(fresh.caller, path))).toMatchObject({
      code: 'key_paused',
      message: PAUSED,
      extra: { reason: 'large_deletions' },
    });
    expect((await getFile(fx.ctx, fx.asA, { path })).version).toBe(1);
    expect(await keyState(fresh.keyId)).toEqual({ paused: true, events: GUARD_DAILY_EVENTS });
    const paused = await events('key.pause');
    expect(paused).toHaveLength(pauses + 1);
    expect(paused.at(-1)?.actor).toBe(fx.agentId);
    expect(paused.at(-1)?.detail).toEqual({
      keyId: fresh.keyId,
      reason: 'large_deletions',
      count: 1000,
      windowMinutes: 1440,
    });

    // A resume empties both windows: the next counted event is the first of the day again.
    await resumeKey(fx.ctx, boss, { agentId: fx.agentId, keyId: fresh.keyId });
    expect(await keyState(fresh.keyId)).toEqual({ paused: false, events: 0 });
    await deleteAs(await fresh.signIn(), await newFile());
    expect(await keyState(fresh.keyId)).toEqual({ paused: false, events: 1 });
  });

  it('does not pause at the 999th', async () => {
    const fresh = await mint();
    await seedEvents(fresh.keyId, spread(GUARD_DAILY_EVENTS - 2));
    const path = await newFile();
    await deleteAs(fresh.caller, path);
    expect((await failure(getFile(fx.ctx, fx.asA, { path }))).code).toBe('not_found');
    expect(await keyState(fresh.keyId)).toEqual({ paused: false, events: GUARD_DAILY_EVENTS - 1 });
  });

  it('drops events older than 24 hours: 999 of which the oldest is 25 hours old do not pause', async () => {
    const fresh = await mint();
    await seedEvents(fresh.keyId, [
      ago(`${GUARD_DAILY_WINDOW_HOURS + 1} hours`),
      ...spread(GUARD_DAILY_EVENTS - 2),
    ]);
    const path = await newFile();
    await deleteAs(fresh.caller, path);
    expect((await failure(getFile(fx.ctx, fx.asA, { path }))).code).toBe('not_found');
    expect(await keyState(fresh.keyId)).toEqual({ paused: false, events: GUARD_DAILY_EVENTS - 1 });
  });

  it('names the burst when both windows trip at once', async () => {
    const fresh = await mint();
    // With the next one, GUARD_DAILY_EVENTS in the day and GUARD_BURST_EVENTS of them in the burst.
    await seedEvents(fresh.keyId, [
      ...spread(GUARD_DAILY_EVENTS - GUARD_BURST_EVENTS),
      ...Array.from({ length: GUARD_BURST_EVENTS - 1 }, () => ago('1 minute')),
    ]);
    expect((await failure(deleteAs(fresh.caller, await newFile()))).code).toBe('key_paused');
    expect(await keyState(fresh.keyId)).toEqual({ paused: true, events: GUARD_DAILY_EVENTS });
    expect((await events('key.pause')).at(-1)?.detail).toEqual({
      keyId: fresh.keyId,
      reason: 'large_deletions',
      count: GUARD_BURST_EVENTS,
      windowMinutes: GUARD_WINDOW_MINUTES,
    });
  });
});
