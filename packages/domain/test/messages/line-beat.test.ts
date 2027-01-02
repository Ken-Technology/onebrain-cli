// DEV-37821: the beat of an open line (seenForLine) says that its session is there and asks whether
// anything waits, and the line reads only when something does. Until then every beat signed in twice and
// read. That beat stands here as `before`, and each case runs both on the same rows: what is handed out,
// what the line still knows as written, how it ends and whether `seen_at` moved are the same.
import { type Caller, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setAgentAddress } from '../../src/agents/agents.ts';
import { authenticateAgentKey, type Credentials, issueKey } from '../../src/agents/keys.ts';
import type { DomainError } from '../../src/errors.ts';
import type { Ctx } from '../../src/index.ts';
import {
  type IncomingMessage,
  putSession,
  receivedMessages,
  seenForLine,
  seenSession,
  sendMessage,
  takeForLine,
} from '../../src/messages/index.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';

let fx: LoopFixture;
let ctx: Ctx;
type Key = Credentials & { agentId: string; keyId: string; folderKey: boolean };

const rows = async <T extends Record<string, unknown>>(query: SQL): Promise<T[]> =>
  [...(await fx.admin.execute(query))] as T[];

let made = 0;
/** A key of `agentId`, for one folder or for everything. */
const keyFor = async (agentId: string, folderKey = false, owner = fx.asA): Promise<Key> => {
  const pathPrefix = folderKey ? 'clients/acme' : null;
  const { row, key } = await withPrincipal(ctx.db, owner, (tx) =>
    issueKey(tx, owner, { agentId, pathPrefix }),
  );
  const credentials = { bearer: key, workspaceSlug: 'kenso', via: 'api' };
  return { ...credentials, agentId, keyId: row.keyId, folderKey };
};
/** A new agent of `owner`, with one key. */
const agent = async (folderKey = false, owner: Caller = fx.asA): Promise<Key> => {
  const [row] = await rows<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', ${`laptop-${++made}`}, ${fx.kenso}, 'user', ${owner.principalId}) returning id`);
  return keyFor(row?.id as string, folderKey, owner);
};
const signIn = ({ bearer, workspaceSlug, via }: Credentials) =>
  authenticateAgentKey(ctx, bearer, workspaceSlug, via);
const session = async (key: Key, name = `session-${++made}`, sub?: string) => {
  const { address } = await putSession(ctx, await signIn(key), {
    harness: 'claude-code',
    session: name,
    state: 'working',
    ...(sub ? { agent: sub } : {}),
  });
  return address;
};
/** The fixed address of the key's agent. */
const fixed = async (key: Key) => {
  const address = `bot-${++made}`;
  await setAgentAddress(ctx, fx.asA, { id: key.agentId, address });
  return address;
};

let writer: Key;
let from: string;
const send = async (to: string, text = 'The build is green') => {
  const [sent] = await sendMessage(ctx, await signIn(writer), { from, to, text });
  return sent?.id as string;
};

type Beat = {
  got: string[];
  written: string[];
  error: { code: string; message: string } | null;
  /** Whether the session was seen. */
  moved: boolean;
};
const beat = async (
  address: string,
  known: string[],
  run: (written: Set<string>) => Promise<IncomingMessage[]>,
): Promise<Beat> => {
  const written = new Set(known);
  await rows(
    sql`update agent_sessions set seen_at = now() - interval '1 hour' where address = ${address}`,
  );
  const answer = await run(written).then(
    (page) => ({ got: page.map(({ id }) => id), error: null }),
    ({ code, message }: DomainError) => ({ got: [], error: { code, message } }),
  );
  const [row] = await rows<{ moved: boolean }>(sql`
    select seen_at > now() - interval '1 minute' as moved from agent_sessions where address = ${address}`);
  return { ...answer, written: [...written], moved: row?.moved ?? false };
};
/** Both beats of a line that wrote `known` and was not told that it arrived, and what the new one asked. */
const beats = async (key: Key, address: string, known: string[] = []) => {
  const before = await beat(address, known, async (written) => {
    await seenSession(ctx, await signIn(key), address);
    return takeForLine(ctx, key, address, written);
  });
  let waits: boolean | undefined;
  const now = await beat(address, known, async (written) => {
    waits = await seenForLine(ctx, key, address, written, key.folderKey);
    return waits ? takeForLine(ctx, key, address, written) : [];
  });
  return { before, now, waits };
};

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  ctx = fx.ctx;
  await rows(sql`update workspaces set agent_messages = true where id = ${fx.kenso}`);
  writer = await agent();
  from = await session(writer);
}, 120_000);
afterAll(() => fx?.close());

describe('whatever the beat handed out before, it asks for now', () => {
  /** The same as before, and exactly this. */
  const same = async (
    key: Key,
    address: string,
    { known = [], got, waits }: { known?: string[]; got: string[]; waits: boolean },
  ) => {
    const both = await beats(key, address, known);
    expect(both.now).toEqual(both.before);
    expect(both.now).toMatchObject({ got, error: null, moved: true });
    expect(both.waits).toBe(waits);
    return both.now;
  };

  it('nothing while nothing waits', async () => {
    const key = await agent();
    await same(key, await session(key), { got: [], waits: false });
  });

  it('a message to the session, and to a sub-agent of it', async () => {
    const key = await agent();
    const [own, whole] = [await session(key), await session(key, 'whole')];
    const sub = await session(key, 'whole', 'reviewer');
    const [one, two] = [await send(own), await send(sub)];
    await same(key, own, { got: [one], waits: true });
    await same(key, whole, { got: [two], waits: true });
  });

  it('a notice of One Brain', async () => {
    const key = await agent();
    const to = await session(key);
    const id = await send(to);
    await rows(sql`update agent_messages set kind = 'notice', from_id = null where id = ${id}`);
    await same(key, to, { got: [id], waits: true });
  });

  it('nothing in another state, of another session, or whose text is gone', async () => {
    const key = await agent();
    const [to, other] = [await session(key), await session(key)];
    await send(other);
    const id = await send(to);
    for (const state of ['checking', 'refused', 'delivered']) {
      await rows(sql`update agent_messages set state = ${state} where id = ${id}`);
      await same(key, to, { got: [], waits: false });
    }
    await rows(sql`update agent_messages set state = 'ready', text_enc = null where id = ${id}`);
    await same(key, to, { got: [], waits: false });
  });

  it('one behind another that was written and not confirmed, and that one alone no second time', async () => {
    const key = await agent();
    const to = await session(key);
    const first = await send(to);
    const known = [first];
    expect((await same(key, to, { known, got: [], waits: true })).written).toEqual(known);
    const second = await send(to);
    expect((await same(key, to, { known, got: [second], waits: true })).written).toEqual(known);
    // Another line of the session was told of neither.
    await same(key, to, { got: [first, second], waits: true });
  });

  it('one that was written, waited no more for a while and waits again', async () => {
    const key = await agent();
    const to = await session(key);
    const id = await send(to);
    await rows(sql`update agent_messages set state = 'delivered' where id = ${id}`);
    // The beat in between forgets it, or the line would take it for one it has written.
    const { written } = await same(key, to, { known: [id], got: [], waits: false });
    expect(written).toEqual([]);
    await rows(sql`update agent_messages set state = 'ready' where id = ${id}`);
    await same(key, to, { known: written, got: [id], waits: true });
  });

  it('keeps what a read beside it has written meanwhile', async () => {
    const key = await agent();
    const to = await session(key);
    const [gone, meanwhile] = [await send(to), await send(to)];
    await rows(
      sql`update agent_messages set state = 'delivered' where id in (${gone}, ${meanwhile})`,
    );
    const written = new Set([gone]);
    const asked = seenForLine(ctx, key, to, written, false);
    written.add(meanwhile);
    expect(await asked).toBe(false);
    expect([...written]).toEqual([meanwhile]);
  });

  it('at a fixed address in each state of its turn: a question that is held back is asked for too', async () => {
    const key = await agent();
    const to = await fixed(key);
    const id = await send(to);
    await same(key, to, { got: [id], waits: true });
    await rows(sql`
      insert into agent_wakes (workspace_id, address_id, message_id, task)
      select workspace_id, id, ${id}, true from agent_addresses where address = ${to}`);
    const states = { new: [], waiting: [], due: [id], called: [id], failed: [id], dropped: [id] };
    for (const [state, got] of Object.entries(states)) {
      await rows(
        sql`update agent_wakes set state = ${state}, task = true where message_id = ${id}`,
      );
      await same(key, to, { got, waits: true });
      await rows(sql`update agent_wakes set task = false where message_id = ${id}`);
      await same(key, to, { got: [id], waits: true });
    }
    expect(await receivedMessages(ctx, await signIn(key), { session: to, ids: [id] })).toEqual([
      id,
    ]);
    await same(key, to, { got: [], waits: false });
  });

  it('for a session that ended or turned private, a paused key, and a folder key’s own session', async () => {
    const key = await agent();
    const [ended, shut, held] = [await session(key), await session(key), await session(key)];
    const sent = [await send(ended), await send(shut), await send(held)] as const;
    await rows(
      sql`update agent_sessions set state = 'ended', ended_at = now() where address = ${ended}`,
    );
    await same(key, ended, { got: [sent[0]], waits: true });
    await rows(sql`update agent_sessions set private = true where address = ${shut}`);
    await same(key, shut, { got: [sent[1]], waits: true });
    await rows(sql`
      update agent_keys set paused_at = now(), pause_reason = 'large_deletions' where key_id = ${key.keyId}`);
    await same(key, held, { got: [sent[2]], waits: true });
    const folder = await agent(true);
    const own = await session(folder);
    await same(folder, own, { got: [], waits: false });
    const id = await send(own);
    await same(folder, own, { got: [id], waits: true });
  });

  it('for a person who signed in with a token', async () => {
    const { address } = await putSession(ctx, fx.asA, {
      harness: 'claude-code',
      session: `session-${++made}`,
      state: 'working',
    });
    const subject = 'a-subject';
    await rows(sql`update principals set subject = ${subject} where id = ${fx.a}`);
    const by = { ...ctx, identity: { verify: async () => ({ subject }) } as never };
    const token = { bearer: 'a-token', workspaceSlug: 'kenso', via: 'api' };
    const asks = () => seenForLine(by, token, address, new Set(), false);
    expect(await asks()).toBe(false);
    await send(address);
    expect(await asks()).toBe(true);
  });
});

describe('a line ends at the same beat as before, and the session is seen no more than before', () => {
  const INVALID = { code: 'unauthorized', message: 'The agent key is not valid' };
  const NO_AGENT = { code: 'not_found', message: 'No such agent' };
  const OFF = { code: 'not_found', message: 'Agent messages are off' };
  const set = (what: SQL) => (key: Key) =>
    rows(sql`update agent_keys set ${what} where key_id = ${key.keyId}`);
  const pause = set(sql`paused_at = now(), pause_reason = 'large_deletions'`);

  type Case = {
    /** Whose line it is, and at which address. */
    line?: () => Promise<{ key: Key; address: string }>;
    change?: (key: Key, address: string) => Promise<unknown>;
    back?: () => SQL;
    error: { code: string; message: string } | null;
    moved: boolean;
  };
  const ownSession = async (folderKey = false) => {
    const key = await agent(folderKey);
    return { key, address: await session(key) };
  };
  const atFixed = async (key: Promise<Key>) => {
    const by = await key;
    return { key: by, address: await fixed(by) };
  };
  const cases: Record<string, Case> = {
    'a key that was revoked': {
      change: set(sql`revoked_at = now()`),
      error: INVALID,
      moved: false,
    },
    'a key that expired': {
      change: set(sql`expires_at = now()`),
      error: INVALID,
      moved: false,
    },
    'an agent that was deleted': {
      change: ({ agentId }) =>
        rows(sql`update principals set deleted_at = now() where id = ${agentId}`),
      error: INVALID,
      moved: false,
    },
    'a person who left': {
      line: async () => {
        const key = await agent(false, fx.asB);
        return { key, address: await session(key) };
      },
      change: () =>
        rows(
          sql`delete from workspace_members where workspace_id = ${fx.kenso} and principal_id = ${fx.b}`,
        ),
      back: () => sql`
        insert into workspace_members (workspace_id, principal_id, role)
        values (${fx.kenso}, ${fx.b}, 'editor')`,
      error: INVALID,
      moved: false,
    },
    'another workspace’s address': {
      line: async () => {
        const { key, address } = await ownSession();
        return { key: { ...key, workspaceSlug: 'other' }, address };
      },
      error: { code: 'not_found', message: 'No such workspace' },
      moved: false,
    },
    'messages switched off': {
      change: () => rows(sql`update workspaces set agent_messages = false where id = ${fx.kenso}`),
      back: () => sql`update workspaces set agent_messages = true where id = ${fx.kenso}`,
      error: OFF,
      moved: false,
    },
    'a session of another key': {
      line: async () => ({ key: await agent(), address: (await ownSession()).address }),
      error: NO_AGENT,
      moved: false,
    },
    'a sub-agent, which has no line': {
      line: async () => {
        const key = await agent();
        await session(key, 'with-sub');
        return { key, address: await session(key, 'with-sub', 'reviewer') };
      },
      error: NO_AGENT,
      moved: false,
    },
    'a folder key whose session a key for everything took over': {
      line: async () => {
        const key = await agent(true);
        const address = await session(key, 'taken');
        expect(await session(await keyFor(key.agentId), 'taken')).toBe(address);
        return { key, address };
      },
      error: NO_AGENT,
      moved: false,
    },
    'a paused key at a session of its own goes on': {
      change: pause,
      error: null,
      moved: true,
    },
    'a paused key at a fixed address': {
      line: () => atFixed(agent()),
      change: pause,
      error: { code: 'key_paused', message: expect.any(String) as unknown as string },
      moved: true,
    },
    'a folder key at an open fixed address': {
      line: async () => {
        const all = await agent();
        return { key: await keyFor(all.agentId, true), address: await fixed(all) };
      },
      error: {
        code: 'forbidden',
        message: expect.stringContaining('limited to one folder') as unknown as string,
      },
      moved: false,
    },
    'a folder key at a closed fixed address, with no mail there': {
      line: () => atFixed(agent(true)),
      error: NO_AGENT,
      moved: true,
    },
    'a paused folder key at a closed fixed address': {
      line: () => atFixed(agent(true)),
      change: pause,
      error: { code: 'key_paused', message: expect.any(String) as unknown as string },
      moved: true,
    },
    'a fixed address that was given back': {
      line: async () => {
        const key = await agent();
        const address = await fixed(key);
        await setAgentAddress(ctx, fx.asA, { id: key.agentId, address: null });
        return { key, address };
      },
      error: NO_AGENT,
      moved: false,
    },
  };

  it.each(Object.entries(cases))('%s', async (_, { line, change, back, error, moved }) => {
    const { key, address } = await (line ?? ownSession)();
    await change?.(key, address);
    try {
      const { before, now } = await beats(key, address);
      expect(now).toEqual(before);
      expect(now).toEqual({ got: [], written: [], error, moved });
    } finally {
      if (back) await rows(back());
    }
  });

  it('a key with no scope to read is refused, too', async () => {
    const { key, address } = await ownSession();
    await set(sql`scopes = '{remember}'`)(key);
    const { before, now } = await beats(key, address);
    expect(now.error).toMatchObject({ code: 'insufficient_scope' });
    expect(now.error).toEqual(before.error);
    // Seen once more than before: the scopes are known only with the answer. A line that is open was
    // opened with that scope, and the database lets nobody change a key but to revoke it.
    await expect(
      withPrincipal(ctx.db, fx.asA, (tx) =>
        tx.execute(sql`update agent_keys set scopes = '{remember}' where key_id = ${writer.keyId}`),
      ),
    ).rejects.toMatchObject({ cause: { code: 'OB403' } });
  });

  // Asked for with a key for everything, answered to one for a folder: no key changes so, and if one
  // did, it still would not be told of the session of another.
  it('a line opened as another kind of key is refused on the answer', async () => {
    const all = await agent();
    const address = await session(all);
    await send(address);
    const folder = await keyFor(all.agentId, true);
    await expect(seenForLine(ctx, folder, address, new Set(), false)).rejects.toMatchObject(
      NO_AGENT,
    );
    const bot = await fixed(all);
    await expect(seenForLine(ctx, folder, bot, new Set(), false)).rejects.toMatchObject({
      code: 'forbidden',
    });
  });

  it('the workspace’s key revoked, or its deletion asked for: with the first message, not before', async () => {
    const { key, address } = await ownSession();
    const [was] = await rows<{ wrapped: string }>(sql`
      select encode(wrapped_key, 'hex') as wrapped from workspace_keys where workspace_id = ${fx.kenso}`);
    const id = await send(address);
    try {
      for (const ask of ['revoke_workspace_key', 'request_workspace_delete']) {
        await withPrincipal(ctx.db, fx.asAdmin, (tx) =>
          tx.execute(sql`select ${sql.raw(ask)}(${fx.kenso}::uuid)`),
        );
        await rows(sql`update agent_messages set state = 'delivered' where id = ${id}`);
        const idle = await beats(key, address);
        expect(idle.now).toEqual(idle.before);
        expect(idle.now).toMatchObject({ error: null, moved: true });
        await rows(sql`update agent_messages set state = 'ready' where id = ${id}`);
        const { before, now } = await beats(key, address);
        expect(now).toEqual(before);
        expect(now.error).not.toBeNull();
      }
    } finally {
      await rows(sql`update workspace_keys set state = 'active', wrapped_key = decode(${was?.wrapped as string}, 'hex')
                      where workspace_id = ${fx.kenso}`);
      await rows(sql`update workspaces set delete_requested_at = null where id = ${fx.kenso}`);
    }
  });
});
