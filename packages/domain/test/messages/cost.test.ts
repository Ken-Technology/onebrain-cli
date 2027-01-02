// DEV-33894: what one message costs, from the send to the confirmed arrival, and that asking less often
// takes no right away later than before: what changed holds from the next request on.
import { type Caller, closeDb, createDb, type Db, literal, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticateAgentKey, type Credentials, issueKey } from '../../src/agents/keys.ts';
import { busyError, DomainError, pgErrorCode } from '../../src/errors.ts';
import type { Ctx } from '../../src/index.ts';
import {
  putSession,
  receivedMessages,
  seenForLine,
  seenSession,
  sendMessage,
  takeForLine,
} from '../../src/messages/index.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { wire } from '../wire.ts';

let fx: LoopFixture;
let ctx: Ctx;
type Key = Credentials & { id: string; keyId: string };

const rows = async <T extends Record<string, unknown>>(query: SQL): Promise<T[]> =>
  [...(await fx.admin.execute(query))] as T[];

let made = 0;
/** A key of a new agent of `owner`, used a moment ago. */
const keyOf = async (owner: Caller): Promise<Key> => {
  const [agent] = await rows<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', ${`laptop-${++made}`}, ${fx.kenso}, 'user', ${owner.principalId}) returning id`);
  const id = agent?.id as string;
  const { row, key } = await withPrincipal(fx.ctx.db, owner, (tx) =>
    issueKey(tx, owner, { agentId: id }),
  );
  await rows(sql`update agent_keys set last_used_at = now() where key_id = ${row.keyId}`);
  return { id, keyId: row.keyId, bearer: key, workspaceSlug: 'kenso', via: 'api' };
};
const signIn = (key: Key, by: Ctx = ctx) =>
  authenticateAgentKey(by, key.bearer, key.workspaceSlug, key.via);
const session = async (key: Key) => {
  const { address } = await putSession(ctx, await signIn(key), {
    harness: 'claude-code',
    session: `session-${++made}`,
    state: 'working',
  });
  return address;
};
const send = async (key: Key, from: string, to: string, text: string, by: Ctx = ctx) => {
  const [sent] = await sendMessage(by, await signIn(key, by), { from, to, text });
  return sent?.id as string;
};
const take = (key: Key, address: string, written = new Set<string>()) =>
  takeForLine(ctx, key, address, written);
const confirm = async (key: Key, address: string, ids: string[], by: Ctx = ctx) =>
  receivedMessages(by, await signIn(key, by), { session: address, ids });

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  ctx = fx.ctx;
  await rows(sql`update workspaces set agent_messages = true where id = ${fx.kenso}`);
}, 120_000);
afterAll(() => fx?.close());

describe('one message, between two jobs', () => {
  it('is 16 statements and 5 commits, from the send to the confirmed arrival', async () => {
    const key = await keyOf(fx.asA);
    const [from, to] = [await session(key), await session(key)];
    const through = await wire(fx.database.appUrl);
    const db: Db = createDb(through.url, { max: 1 });
    const by = { ...ctx, db };
    const cost = async <T>(work: () => Promise<T>) => {
      through.reset();
      const answer = await work();
      return {
        answer,
        statements: through.sent(),
        commits: through.commits(),
        trips: through.trips(),
      };
    };
    try {
      await db.execute(sql`select ${literal('')}`); // opens the pool's one connection
      const sent = await cost(() => send(key, from, to, 'The rate is 4', by));
      const page = await cost(() => takeForLine(by, key, to, new Set()));
      const done = await cost(() => confirm(key, to, [sent.answer], by));
      expect(page.answer.map(({ id }) => id)).toEqual([sent.answer]);
      expect(done.answer).toEqual([sent.answer]);
      const parts = (texts: string[], known: string[]) => {
        expect(texts, texts.join('\n')).toHaveLength(known.length);
        for (const [i, part] of known.entries()) expect(texts[i]?.toLowerCase()).toContain(part);
      };
      parts(sent.statements, [
        'sign_in_agent_key',
        'begin',
        'set_config',
        'union all', // both sessions
        'from "workspace_keys"',
        'insert into agent_messages', // and place_agent_message, which it reads from
        'write_agent_message_words',
        'insert into "audit_events"',
        'count_agent_message',
        'commit',
      ]);
      parts(page.statements, ['sign_in_agent_key', 'from agent_messages', 'from workspace_keys']);
      parts(done.statements, ['sign_in_agent_key', 'set_config', "set state = 'delivered'"]);
      expect([sent.commits, page.commits, done.commits]).toEqual([2, 1, 2]);
      expect([sent.trips, page.trips, done.trips]).toEqual([3, 1, 2]);

      // A session that says how it is doing, 30 times a second among 2,000 of them.
      const said = { harness: 'claude-code', session: `session-${made}` } as const;
      const idle = await cost(async () =>
        putSession(by, await signIn(key, by), { ...said, state: 'idle' }),
      );
      expect(idle.answer.address).toBe(to);
      parts(idle.statements, [
        'sign_in_agent_key',
        'begin',
        'set_config',
        'for no key update',
        'update agent_sessions',
        'as orchestrator',
        'commit',
      ]);
      expect([idle.commits, idle.trips]).toEqual([2, 3]);

      // A line that opens, once its request signed in, and its beat while nothing waits (DEV-37821): one
      // round trip, in which the key signs in and the session is seen.
      const opens = await cost(async () => seenSession(by, await signIn(key, by), to));
      expect([opens.statements.length, opens.commits]).toEqual([3, 2]);
      const written = new Set<string>();
      const beat = await cost(() => seenForLine(by, key, to, written, false));
      expect(beat.answer).toBe(false);
      parts(beat.statements, ['sign_in_agent_key', 'update agent_sessions s set seen_at']);
      expect([beat.commits, beat.trips]).toEqual([1, 1]);

      // A read of the line that finds nothing new, and a beat then: the same two statements, and the read
      // comes on top.
      await send(key, from, to, 'Another');
      await takeForLine(by, key, to, written).then((all) => all.map(({ id }) => written.add(id)));
      const again = await cost(() => takeForLine(by, key, to, written));
      expect(again.answer).toEqual([]);
      expect([again.statements.length, again.commits, again.trips]).toEqual([3, 1, 1]);
      const full = await cost(() => seenForLine(by, key, to, written, false));
      expect(full.answer).toBe(true);
      expect([full.statements.length, full.commits, full.trips]).toEqual([2, 1, 1]);
    } finally {
      await closeDb(db);
      through.close();
    }
  });
});

describe('a session that ends while questions to it are open', () => {
  // DEV-36092: who is told is found by one statement, placed by one and written by one, in which the
  // definer says who was told already (430-agent-ended.sql), and their words, the log's event and the
  // counts are one statement each. Until then each asker was a round of five statements of its own:
  // 1,000 of them took 9.5 s, and 2.2 s since.
  it('tells 2 askers and 12 in the same statements, and nobody a second time', async () => {
    const [ends, asks] = [await keyOf(fx.asA), await keyOf(fx.asA)];
    const through = await wire(fx.database.appUrl);
    const db: Db = createDb(through.url, { max: 1 });
    const by = { ...ctx, db };
    const ended = async (askers: number) => {
      const said = { harness: 'claude-code', session: `session-${++made}` } as const;
      const { address } = await putSession(ctx, await signIn(ends), { ...said, state: 'working' });
      for (let asker = 0; asker < askers; asker++) {
        const from = await session(asks);
        await sendMessage(ctx, await signIn(asks), {
          from,
          to: address,
          text: 'Which port?',
          needsReply: true,
        });
      }
      const told = async () => {
        const [counted] = await rows<{ notices: number; askers: number }>(sql`
          select count(*)::int as notices, count(distinct m.to_id)::int as askers
            from agent_messages m join agent_sessions s on s.id = m.about_id
           where m.kind = 'notice' and s.address = ${address}`);
        return [counted?.notices, counted?.askers];
      };
      const end = async () => {
        const caller = await signIn(ends, by);
        through.reset();
        await putSession(by, caller, { ...said, state: 'ended' });
        const [now] = await rows<{ state: string }>(
          sql`select state from agent_sessions where address = ${address}`,
        );
        const [statements, trips] = [through.sent(), through.trips()];
        return { state: now?.state, statements, trips, told: await told() };
      };
      return { first: await end(), again: await end() };
    };
    try {
      await db.execute(sql`select ${literal('')}`); // opens the pool's one connection
      const [few, many] = [await ended(2), await ended(12)];
      expect([few.first.told, many.first.told]).toEqual([
        [2, 2],
        [12, 12],
      ]);
      for (const { first, again } of [few, many]) {
        expect([first.state, again.state]).toEqual(['ended', 'ended']);
        const texts = first.statements.map((text) => text.toLowerCase());
        expect(texts, texts.join('\n')).toHaveLength(14);
        for (const part of [
          'agent_ended_asked',
          'place_agent_message',
          'write_agent_ended',
          'write_agent_message_words',
          'insert into "audit_events"',
          'count_agent_message',
        ]) {
          expect(
            texts.filter((text) => text.includes(part)),
            part,
          ).toHaveLength(1);
        }
        // The next end asks who is left to tell, and writes nothing.
        expect(again.told).toEqual(first.told);
        expect(again.statements.join('\n').toLowerCase()).not.toContain('write_agent_ended');
      }
      expect(many.first.trips).toBe(few.first.trips);
      expect(many.again.statements).toHaveLength(few.again.statements.length);
    } finally {
      await closeDb(db);
      through.close();
    }
  }, 120_000);

  // DEV-37813: the write refuses a notice whose place is not the one place_agent_message gives (OB403,
  // 430-agent-ended.sql), and the place moves when the asker turns private between the placing and the
  // write. Until that check the end was busy then, by count_agent_message (40001), and was sent again.
  // So it is now: nothing of it stays, and the same request tells the asker, for its own person alone.
  it('is busy when an asker turns private between the placing and the write, and tells it when sent again', async () => {
    const [ends, asks] = [await keyOf(fx.asA), await keyOf(fx.asA)];
    const through = await wire(fx.database.appUrl);
    const db: Db = createDb(through.url, { max: 1 });
    const by = { ...ctx, db };
    const said = { harness: 'claude-code', session: `session-${++made}` } as const;
    const asker = { harness: 'claude-code', session: `session-${++made}` } as const;
    const { address } = await putSession(ctx, await signIn(ends), { ...said, state: 'working' });
    const { address: from } = await putSession(ctx, await signIn(asks), {
      ...asker,
      state: 'working',
    });
    await sendMessage(ctx, await signIn(asks), {
      from,
      to: address,
      text: 'Which port?',
      needsReply: true,
    });
    const now = async () => {
      const [session] = await rows<{ state: string }>(
        sql`select state from agent_sessions where address = ${address}`,
      );
      const notices = await rows<{ for_asker: boolean }>(sql`
        select m.audience_id = f.person_id as for_asker
          from agent_messages m join agent_sessions s on s.id = m.about_id
          join agent_sessions f on f.id = m.to_id
         where m.kind = 'notice' and s.address = ${address} and f.address = ${from}`);
      return { state: session?.state, notices: notices.map((notice) => notice.for_asker) };
    };
    try {
      await db.execute(sql`select ${literal('')}`); // opens the pool's one connection
      let turned = 0;
      through.after(async (statement) => {
        if (!statement.includes('place_agent_message') || turned++ > 0) return undefined;
        await putSession(ctx, await signIn(asks), { ...asker, state: 'working', private: true });
        return undefined;
      });
      const end = async () => putSession(by, await signIn(ends, by), { ...said, state: 'ended' });
      const first: unknown = await end().then(
        () => null,
        (error: unknown) => error,
      );
      expect(turned).toBe(1);
      // As the API answers it: a DomainError as it is, a database error by busyError (503, Retry-After).
      expect(first instanceof DomainError ? first : busyError(first)).toMatchObject({
        code: 'busy',
      });
      expect(await now()).toEqual({ state: 'working', notices: [] });
      await end();
      expect(await now()).toEqual({ state: 'ended', notices: [true] });
    } finally {
      through.after();
      await closeDb(db);
      through.close();
    }
  }, 120_000);
});

describe('what a line has written', () => {
  it('comes no second time, and is forgotten once the client has it', async () => {
    const key = await keyOf(fx.asA);
    const [from, to] = [await session(key), await session(key)];
    const written = new Set<string>();
    const first = await send(key, from, to, 'one');
    expect((await take(key, to, written)).map(({ id }) => id)).toEqual([first]);
    written.add(first);
    const second = await send(key, from, to, 'two');
    expect((await take(key, to, written)).map(({ id }) => id)).toEqual([second]);
    written.add(second);
    expect([...written]).toEqual([first, second]);
    expect(await confirm(key, to, [first])).toEqual([first]);
    expect(await take(key, to, written)).toEqual([]);
    expect([...written]).toEqual([second]);
    expect(await confirm(key, to, [first, second])).toEqual([second]);
    expect(await confirm(key, to, [first, second])).toEqual([]);
    expect(await take(key, to, written)).toEqual([]);
    expect(written.size).toBe(0);
  });
});

describe('what changed holds from the next request on', () => {
  const OFF = { code: 'not_found', message: 'Agent messages are off' };
  const NO_AGENT = { code: 'not_found', message: 'No such agent' };
  const INVALID = { code: 'unauthorized', message: 'The agent key is not valid' };
  type Change = (key: Key) => SQL;
  const cases: [string, Change, { read: object; write: object }, Change?][] = [
    [
      'a key that was revoked',
      ({ keyId }) => sql`update agent_keys set revoked_at = now() where key_id = ${keyId}`,
      { read: INVALID, write: INVALID },
    ],
    [
      'a key that expired',
      ({ keyId }) => sql`update agent_keys set expires_at = now() where key_id = ${keyId}`,
      { read: INVALID, write: INVALID },
    ],
    [
      'a key with no scope left but to save',
      ({ keyId }) => sql`update agent_keys set scopes = '{remember}' where key_id = ${keyId}`,
      { read: { code: 'insufficient_scope' }, write: {} },
    ],
    [
      'a key that may only read',
      ({ keyId }) => sql`update agent_keys set scopes = '{read}' where key_id = ${keyId}`,
      { read: {}, write: { code: 'insufficient_scope' } },
    ],
    [
      'a key that is paused, which still reads',
      ({ keyId }) => sql`update agent_keys set paused_at = now(), pause_reason = 'large_deletions'
                          where key_id = ${keyId}`,
      { read: {}, write: { code: 'key_paused' } },
    ],
    [
      'a workspace that switched the messages off',
      () => sql`update workspaces set agent_messages = false where id = ${fx.kenso}`,
      { read: OFF, write: OFF },
      () => sql`update workspaces set agent_messages = true where id = ${fx.kenso}`,
    ],
  ];

  it.each(cases)('%s', async (_, change, { read, write }, back) => {
    const key = await keyOf(fx.asA);
    const [from, to] = [await session(key), await session(key)];
    const id = await send(key, from, to, 'before');
    expect(await take(key, to)).toHaveLength(1);
    await rows(change(key));
    const is = async (call: Promise<unknown>, error: object) =>
      Object.keys(error).length === 0
        ? await call
        : await expect(call).rejects.toMatchObject(error);
    try {
      await is(take(key, to), read);
      await is(confirm(key, to, [id]), read);
      await is(send(key, from, to, 'after'), write);
    } finally {
      if (back) await rows(back(key));
    }
  });

  // The check's finding 2. One request to all sub-agents is a send for each, one after the other, and
  // only the first is a moment after the sign-in that read the switch.
  it('messages switched off while one request writes to all sub-agents: the rest is not sent', async () => {
    const key = await keyOf(fx.asA);
    const caller = await signIn(key);
    const crew = `crew-${++made}`;
    const put = (agent?: string) =>
      putSession(ctx, caller, {
        harness: 'claude-code',
        session: crew,
        state: 'working',
        ...(agent ? { agent } : {}),
      }).then(({ address }) => address);
    const lead = await put();
    const subs = [await put('a'), await put('b'), await put('c')];
    const all = { from: lead, to: 'sub-agents', text: 'Stop' };
    expect((await sendMessage(ctx, await signIn(key), all)).map(({ to }) => to)).toEqual(subs);

    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    // The first send waits here for its insert, after it has read who it writes to.
    const holder = fx.admin.transaction(async (tx) => {
      await tx.execute(sql`lock table agent_messages in share row exclusive mode`);
      locked();
      await held;
    });
    const waits = async () => {
      const [row] = await rows<{ n: number }>(sql`
        select count(*)::int as n from pg_locks
         where relation = 'agent_messages'::regclass and not granted
           and database = (select oid from pg_database where datname = current_database())`);
      return row?.n ?? 0;
    };
    try {
      await isLocked;
      const sending = sendMessage(ctx, await signIn(key), all);
      sending.catch(() => {});
      await expect.poll(waits, { timeout: 20_000 }).toBe(1);
      await rows(sql`update workspaces set agent_messages = false where id = ${fx.kenso}`);
      release();
      await holder;
      expect((await sending).map(({ to }) => to)).toEqual(subs.slice(0, 1));
      await expect(signIn(key).then((by) => sendMessage(ctx, by, all))).rejects.toMatchObject(OFF);
    } finally {
      release();
      await holder.catch(() => {});
      await rows(sql`update workspaces set agent_messages = true where id = ${fx.kenso}`);
    }
    // On again, the line of their session has what was sent while they were on, and nothing of the rest.
    const got = (await take(key, lead)).map(({ to }) => to);
    expect(got.sort()).toEqual([subs[0], ...subs].sort());
  });

  it("a teammate's session that turned private: one the caller may not see is no agent", async () => {
    const [mine, theirs] = [await keyOf(fx.asA), await keyOf(fx.asB)];
    const [from, to] = [await session(mine), await session(theirs)];
    expect(await send(mine, from, to, 'hello')).toMatch(/^[0-9a-f-]{36}$/);
    await rows(sql`update agent_sessions set private = true where address = ${to}`);
    await expect(send(mine, from, to, 'hello')).rejects.toMatchObject(NO_AGENT);
    await expect(send(mine, from, 'nobody-here', 'hello')).rejects.toMatchObject(NO_AGENT);
  });

  it('and a session is only its own caller’s: another key reads and confirms nothing', async () => {
    const [mine, other] = [await keyOf(fx.asA), await keyOf(fx.asA)];
    const [from, to] = [await session(mine), await session(mine)];
    const id = await send(mine, from, to, 'for one');
    for (const address of [to, 'nobody-here']) {
      await expect(take(other, address)).rejects.toMatchObject(NO_AGENT);
      await expect(confirm(other, address, [id])).rejects.toMatchObject(NO_AGENT);
      await expect(signIn(other).then((by) => seenSession(ctx, by, address))).rejects.toMatchObject(
        NO_AGENT,
      );
    }
    expect(await take(mine, to)).toHaveLength(1);
  });
});

// A send and a session's state send statements together, as a search does (search/trips.test.ts).
// When one fails, each one behind it is answered 25P02: the error is the one of the statement itself.
describe('a statement that fails', () => {
  const failed = (run: Promise<unknown>) => run.then(() => 'nothing', pgErrorCode);
  let db: Db;
  let by: Ctx;
  let key: Key;
  let from: string;
  beforeAll(async () => {
    key = await keyOf(fx.asA);
    from = await session(key);
    db = createDb(fx.database.appUrl, { max: 1 });
    by = { ...ctx, db };
  });
  afterAll(() => closeDb(db));
  const sending = async (to: string) =>
    sendMessage(by, await signIn(key, by), { from, to, text: 'Is the build green?' });
  const registering = async (clientSession: string) =>
    putSession(by, await signIn(key, by), {
      harness: 'claude-code',
      session: clientSession,
      agent: 'reviewer',
      state: 'working',
    });

  it('is the error of a send and of a session, not that of the statements behind it', async () => {
    const messages = await rows(sql`select id from agent_messages`);
    // A byte that no text in Postgres may hold, in the first statement of each.
    expect(await failed(sending('nobody\u0000'))).toBe('22021');
    expect(await failed(registering('session\u0000'))).toBe('22021');
    // And in the second of three: the one behind it comes back by a shorter way.
    const put = putSession(by, await signIn(key, by), {
      harness: 'claude-code',
      session: 'with-a-parent',
      parent: 'boss\u0000',
      state: 'working',
    });
    expect(await failed(put)).toBe('22021');
    expect(await rows(sql`select id from agent_messages`)).toEqual(messages);
  });

  it('is the error of one that ran into its time limit', async () => {
    const callers = [await signIn(key, by), await signIn(key, by), await signIn(key, by)] as const;
    // The first statement of each waits for a lock held longer than the connection lets one take.
    await db.execute(sql`set statement_timeout = 300`);
    try {
      await fx.admin.transaction(async (tx) => {
        await tx.execute(sql`lock table agent_sessions in access exclusive mode`);
        const send = sendMessage(by, callers[0], { from, to: 'nobody', text: 'Is it green?' });
        expect(await failed(send)).toBe('57014');
        const put = putSession(by, callers[1], {
          harness: 'claude-code',
          session: 'a-session',
          agent: 'reviewer',
          state: 'working',
        });
        expect(await failed(put)).toBe('57014');
      });
      // An answer reads its question behind the key's row, and that row is what waits here.
      await fx.admin.transaction(async (tx) => {
        await tx.execute(sql`lock table workspace_keys in access exclusive mode`);
        const answer = sendMessage(by, callers[2], { from, replyTo: 'none', text: 'It is' });
        expect(await failed(answer)).toBe('57014');
      });
    } finally {
      await db.execute(sql`reset statement_timeout`);
    }
    // The connection is as it was: the next send on it goes out.
    const to = await session(key);
    expect(await sending(to)).toMatchObject([{ state: 'sent' }]);
  });
});

// The commit goes out with the last statements of a send. When the connection breaks after Postgres
// committed and before its answer came, the sender cannot be told which it was: it gets an error, as
// before, and never "busy", which a client sends again by itself (the CLI does). The server sends
// nothing a second time by itself either.
describe('a connection that is lost after the commit', () => {
  it('leaves the message once, and the sender an error that nobody sends again unasked', async () => {
    const key = await keyOf(fx.asA);
    const [from, to] = [await session(key), await session(key)];
    const through = await wire(fx.database.appUrl);
    const db: Db = createDb(through.url, { max: 1 });
    const by = { ...ctx, db };
    const got = () =>
      rows<{ kind: string; events: number }>(sql`
        select m.kind, (select count(*)::int from audit_events e
                         where e.action = 'message.send' and e.resource_id = m.id) as events
          from agent_messages m join agent_sessions s on s.id = m.to_id
         where s.address in (${from}, ${to}) order by m.created_at`);
    /** A send whose commit Postgres ran, and whose answer never came. */
    const lost = async (input: Parameters<typeof sendMessage>[2]) => {
      const caller = await signIn(key, by);
      let commits = 0;
      through.after((statement) =>
        statement === 'commit' && ++commits === 1 ? 'lost' : undefined,
      );
      const error: unknown = await sendMessage(by, caller, input).then(
        () => null,
        (thrown) => thrown,
      );
      through.after();
      expect(commits).toBe(1);
      return error;
    };
    try {
      // A note: its row goes out with the commit, in the trip that is lost.
      const note = { from, to, text: 'The build is green' };
      const failed = await lost(note);
      // No answer of the API says "sent", and none says "send it again": it is a 500.
      expect(failed).toBeInstanceOf(Error);
      expect([failed instanceof DomainError, busyError(failed), pgErrorCode(failed)]).toEqual([
        false,
        null,
        'CONNECTION_CLOSED',
      ]);
      // Postgres committed: the note is there once, with its event.
      expect(await got()).toEqual([{ kind: 'note', events: 1 }]);
      // The next request has a new connection, and what the sender sends again is one more.
      expect(await sendMessage(by, await signIn(key, by), note)).toMatchObject([{ state: 'sent' }]);
      expect(await got()).toEqual([
        { kind: 'note', events: 1 },
        { kind: 'note', events: 1 },
      ]);
      // A question is written before its last trip, and is there once as well.
      const question = { from, to, text: 'Is it deployed?', needsReply: true };
      expect(pgErrorCode(await lost(question))).toBe('CONNECTION_CLOSED');
      const [asked] = await rows<{ ref: string }>(sql`
        select m.ref from agent_messages m join agent_sessions s on s.id = m.to_id
         where s.address = ${to} and m.kind = 'question'`);
      // An answer that was committed is the answer: sent again, the sender hears that there is one.
      const answer = { from: to, replyTo: asked?.ref as string, text: 'It is' };
      expect(pgErrorCode(await lost(answer))).toBe('CONNECTION_CLOSED');
      await expect(sendMessage(by, await signIn(key, by), answer)).rejects.toMatchObject({
        code: 'conflict',
        message: 'That question has its answer',
      });
      expect(await got()).toEqual([
        { kind: 'note', events: 1 },
        { kind: 'note', events: 1 },
        { kind: 'question', events: 1 },
        { kind: 'answer', events: 1 },
      ]);
    } finally {
      await closeDb(db);
      through.close();
    }
  });
});
