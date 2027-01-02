// DEV-33602: the open line of a session, over real HTTP: what comes down it and when, what ends it,
// and that it costs no slot of the gate. Alice's agent on her server writes, the one on her laptop
// listens. Each test has sessions of its own.
import { serve } from '@hono/node-server';
import { closeDb, createDb } from '@onebrain/db';
import { testServerUrl } from '@onebrain/db/testing';
import { type Ctx, NOTE_MEANS } from '@onebrain/domain';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { wire } from '../../../packages/domain/test/wire.ts';
import { createApp } from '../src/app.ts';
import type { OpenLines } from '../src/routes/agent-messages-line.ts';
import type { AppDeps } from '../src/routes/shared.ts';
import { type Json, type Rest, rest, type Stack, startStack } from './acceptance/helpers.ts';

type App = ReturnType<typeof createApp>;
type Api = { app: App; url: string; open: OpenLines; stop: () => Promise<void> };
type Agent = { key: string; id: string; keyId: string };

let stack: Stack;
let api: Api; // where the laptop listens
let alice: Rest;
let admin: Rest;
let laptop: Agent;
let writer: Agent;
let server: Rest; // the agent that writes, through the stack's own API
let sender: string; // its address
let count = 0;
const lines: { close: () => void }[] = [];

/** An API process of its own on the stack's database: its own pool, its own open lines. */
async function startApi(
  options: Pick<NonNullable<AppDeps['messageLines']>, 'beatMs' | 'seenMs'> = {},
  env: Partial<Ctx['env']> = {},
  database = stack.appUrl,
): Promise<Api> {
  const base = stack.ctx as Ctx;
  const db = createDb(database, { max: 3 });
  const open: OpenLines = new Map();
  const app = createApp({
    ctx: { ...base, db, env: { ...base.env, ...env } },
    messageLines: { ...options, open },
  });
  let http: ReturnType<typeof serve> | undefined;
  const port = await new Promise<number>((resolve) => {
    http = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) =>
      resolve(info.port),
    );
  });
  return {
    app,
    url: `http://127.0.0.1:${port}`,
    open,
    stop: async () => {
      await new Promise<void>((resolve) => http?.close(() => resolve()));
      await closeDb(db);
    },
  };
}

const agentOf = async (name: string): Promise<Agent> => {
  const made = await alice.post('agents', { name, owner: 'alice@test' });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const key = await alice.post(`agents/${made.body.id}/keys`, {});
  expect(key.status).toBe(201);
  return { key: key.body.key, id: made.body.id, keyId: key.body.keyId };
};
const register = async (as: Rest, input: Record<string, unknown> = {}): Promise<string> => {
  const reply = await as.put('agent-sessions', {
    harness: 'claude-code',
    session: `session-${++count}`,
    state: 'working',
    ...input,
  });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body.address;
};
/** The laptop's agent on an API of the test. */
const on = (at: Api, key = laptop.key) => rest({ ...stack, url: at.url }, key);
const send = async (to: string, text: string): Promise<string> => {
  const reply = await server.post('agent-messages', { from: sender, to, text });
  expect(reply.status, JSON.stringify(reply.body)).toBe(201);
  return reply.body.data[0].id;
};
const showOf = (text: string) =>
  `<onebrain-message from="${sender} (another agent of yours)"${NOTE_MEANS}>${text}</onebrain-message>`;

/** Opens a line and reads it until it ends or the test closes it. */
async function openLine(session: string, at = api, key = laptop.key) {
  const abort = new AbortController();
  const response = await fetch(
    `${at.url}/v1/workspaces/kenso/agent-messages/line?session=${session}`,
    { headers: { Authorization: `Bearer ${key}` }, signal: abort.signal },
  );
  let text = '';
  let over = false;
  const reading = (async () => {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        text += decoder.decode(chunk, { stream: true });
      }
    } catch {
      // The test closed it.
    }
    over = true;
  })();
  const messages = (): Json[] =>
    [...text.matchAll(/^data: (.*)$/gm)].map((match) => JSON.parse(match[1] as string));
  const line = {
    response,
    text: () => text,
    messages,
    shown: () => messages().map((message) => message.show),
    ids: () => messages().map((message) => message.id),
    has: (n: number, timeout = 5_000) =>
      vi.waitFor(() => expect(messages()).toHaveLength(n), { timeout, interval: 2 }),
    ended: () => vi.waitFor(() => expect(over).toBe(true), { timeout: 5_000, interval: 5 }),
    isOver: () => over,
    close: () => {
      abort.abort();
      return reading;
    },
  };
  lines.push(line);
  return line;
}
/** Once the line says it is open, and what waited is on it. */
const opened = async (...args: Parameters<typeof openLine>) => {
  const line = await openLine(...args);
  await vi.waitFor(() => expect(line.text()).toMatch(/^: open\n\n/));
  return line;
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const setting = async (agentMessages: boolean) => {
  const reply = await admin.patch('/v1/workspaces/kenso', { agentMessages });
  expect(reply.body.agentMessages).toBe(agentMessages);
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = rest(stack, await stack.token('admin@test'));
  expect((await admin.post('members', { email: 'alice@test', role: 'editor' })).status).toBe(201);
  alice = rest(stack, await stack.token('alice@test'));
  laptop = await agentOf('alice-laptop');
  writer = await agentOf('alice-server');
  server = rest(stack, writer.key);
  await setting(true);
  sender = await register(server);
  api = await startApi();
}, 300_000);
afterEach(async () => {
  await Promise.all(lines.splice(0).map((line) => line.close()));
});
afterAll(async () => {
  await api?.stop();
  await stack?.stop();
});

describe('what comes down a line', () => {
  it('": open", then what waited, oldest first, then a new message within a second of its send', async () => {
    const session = await register(on(api));
    const ids = [await send(session, 'one'), await send(session, 'two')];
    const line = await opened(session);
    expect(line.response.status).toBe(200);
    expect(line.response.headers.get('content-type')).toBe('text/event-stream');
    await line.has(2);
    expect(line.ids()).toEqual(ids);

    const took: number[] = [];
    for (let i = 3; i <= 12; i += 1) {
      const started = performance.now();
      ids.push(await send(session, `message ${i}`));
      await line.has(i);
      took.push(performance.now() - started);
    }
    expect(line.ids()).toEqual(ids);
    expect(Math.max(...took)).toBeLessThan(1_000);

    // The whole of one event, as it is on the wire.
    const [first] = line.messages();
    expect(
      line
        .text()
        .startsWith(`: open\n\nevent: message\nid: ${ids[0]}\ndata: ${JSON.stringify(first)}\n\n`),
    ).toBe(true);
    expect(first).toEqual({
      id: ids[0],
      to: session,
      agent: '',
      kind: 'note',
      wake: false,
      show: showOf('one'),
      sentAt: expect.any(String),
    });
  });

  it("a sub-agent's mail comes on the line of its session and names the sub-agent", async () => {
    const as = on(api);
    const session = await register(as, { session: 'with-sub' });
    const sub = await register(as, { session: 'with-sub', agent: 'sub-a' });
    const line = await opened(session);
    await send(sub, 'for the sub-agent');
    await line.has(1);
    expect(line.messages()).toMatchObject([{ to: sub, agent: 'sub-a' }]);
  });

  it('hands a message out again on a new line, until the client says it has it', async () => {
    const session = await register(on(api));
    const first = await opened(session);
    const ids = [await send(session, 'kept'), await send(session, 'confirmed')];
    await first.has(2);
    await first.close();
    const reply = await on(api).post('agent-messages/received', { session, ids: [ids[1]] });
    expect(reply.status).toBe(204);
    const second = await opened(session);
    await second.has(1);
    ids.push(await send(session, 'new'));
    await second.has(2);
    expect(second.ids()).toEqual([ids[0], ids[2]]);
  });

  it('from another API process than the one the message was sent to', async () => {
    // Every test here sends through the stack's API and listens on its own one. The other way round:
    const listener = await register(server);
    const here = await opened(listener, { ...api, url: stack.url }, writer.key);
    const from = await register(on(api));
    const reply = await on(api).post('agent-messages', { from, to: listener, text: 'back' });
    expect(reply.status).toBe(201);
    await here.has(1);
  });

  it('a beat, and that its session is there', async () => {
    const quick = await startApi({ beatMs: 30, seenMs: 50 });
    try {
      const session = await register(on(quick));
      const seenAt = async () => {
        const [row] = await stack.adminSql`
          select seen_at > now() - interval '1 minute' as fresh from agent_sessions
           where address = ${session}`;
        return row?.fresh as boolean;
      };
      const gone = () => stack.adminSql`
        update agent_sessions set seen_at = now() - interval '1 hour' where address = ${session}`;
      await gone();
      const line = await opened(session, quick);
      expect(await seenAt()).toBe(true);
      await gone();
      await vi.waitFor(async () => expect(await seenAt()).toBe(true));
      await vi.waitFor(() => expect(line.text()).toMatch(/^: open\n\n(: beat\n\n){3}/));
    } finally {
      await Promise.all(lines.splice(0).map((line) => line.close()));
      await quick.stop();
    }
  });
});

describe('more than a page', () => {
  /** Sends `n` messages, then gives them times that differ by nothing or by less than we answer. */
  const flood = async (session: string, n: number): Promise<string[]> => {
    const ids: string[] = [];
    for (let i = 0; i < n; i += 25) {
      const some = Array.from({ length: Math.min(25, n - i) }, (_, j) => `flood ${i + j}`);
      ids.push(...(await Promise.all(some.map((text) => send(session, text)))));
    }
    await stack.adminSql`
      update agent_messages m set created_at = '2026-12-25 12:00:00.123400+00'::timestamptz
                                               + (n.at / 90) * interval '1 microsecond'
        from (select id, row_number() over (order by id desc) as at from agent_messages
               where id = any (${ids}::uuid[])) n
       where m.id = n.id`;
    const rows = await stack.adminSql`
      select id from agent_messages where id = any (${ids}::uuid[]) order by created_at, id`;
    return rows.map(({ id }) => id as string);
  };

  it('is read a hundred at a time, and the line reads on: none lost, none twice', async () => {
    const session = await register(on(api));
    const ids = await flood(session, 230);
    const waiting = async () =>
      (await on(api).get(`agent-messages/waiting?session=${session}`)).body.data.map(
        (message: Json) => message.id,
      );
    expect(await waiting()).toEqual(ids.slice(0, 100));

    const line = await opened(session);
    await line.has(230, 60_000); // 5 seconds were too few on a busy machine
    expect(line.ids()).toEqual(ids);
    // Nothing is confirmed yet, so the next read passes all of it.
    const next = await send(session, 'one more');
    await line.has(231, 60_000);
    expect(line.ids().at(-1)).toBe(next);

    // Who confirms gets the page after it.
    const received = { session, ids: ids.slice(0, 100) };
    expect((await on(api).post('agent-messages/received', received)).status).toBe(204);
    expect(await waiting()).toEqual(ids.slice(100, 200));
  }, 180_000);

  it('opens the text of a message once: what the line has written is not read again', async () => {
    const session = await register(on(api));
    const line = await opened(session);
    const ids = [await send(session, 'one'), await send(session, 'two')];
    await line.has(2);
    // Whoever opens this text again fails on it, and the line would end.
    await stack.adminSql`
      update agent_messages set text_enc = '\\x00' where id = any (${ids}::uuid[])`;
    ids.push(await send(session, 'three'));
    await line.has(3);
    expect(line.ids()).toEqual(ids);
    expect(line.isOver()).toBe(false);
  });
});

describe('who gets a line', () => {
  it('only the session of the caller itself: any other gets "No such agent"', async () => {
    const as = on(api);
    await register(as, { session: 'whole' });
    const sub = await register(as, { session: 'whole', agent: 'a' });
    for (const session of [sender, sub, 'zzzz']) {
      const reply = await as.get(`agent-messages/line?session=${session}`);
      expect([session, reply.status, reply.body]).toEqual([
        session,
        404,
        { error: { code: 'not_found', message: 'No such agent' } },
      ]);
    }
    expect((await as.get('agent-messages/line')).status).toBe(400);
  });

  it('20 lines take none of 2 slots: a search still answers', async () => {
    const small = await startApi({}, { API_MAX_IN_FLIGHT: 2 });
    try {
      const as = on(small);
      const sessions = await Promise.all(Array.from({ length: 20 }, () => register(as)));
      const all = await Promise.all(sessions.map((session) => opened(session, small)));
      expect(small.open.size).toBe(20);
      const started = performance.now();
      expect((await as.post('search', { query: 'anything' })).status).toBe(200);
      // A request that found no slot would have waited 5 seconds.
      expect(performance.now() - started).toBeLessThan(4_000);
      // And each line gets its own message.
      await Promise.all(sessions.map((session, i) => send(session, `for ${i}`)));
      await Promise.all(all.map((line) => line.has(1)));
      expect(all.map((line) => line.shown())).toEqual(sessions.map((_, i) => [showOf(`for ${i}`)]));
    } finally {
      await Promise.all(lines.splice(0).map((line) => line.close()));
      await small.stop();
    }
  });
});

// DEV-37821. What a beat asks and refuses, case by case beside the beat before it, is in
// packages/domain/test/messages/line-beat.test.ts.
describe('the check of a line, every 5 minutes', () => {
  const seenAt = async (session: string) => {
    const [row] = await stack.adminSql`
      select seen_at > now() - interval '1 minute' as fresh from agent_sessions
       where address = ${session}`;
    return row?.fresh as boolean;
  };
  const quickly = async (run: (quick: Api) => Promise<void>, database?: string) => {
    const quick = await startApi({ seenMs: 50 }, {}, database);
    try {
      await run(quick);
    } finally {
      await Promise.all(lines.splice(0).map((line) => line.close()));
      await quick.stop();
    }
  };

  it('of an idle line is a sign-in and an update, and no read', async () => {
    const through = await wire(stack.appUrl);
    try {
      await quickly(async (quick) => {
        const line = await opened(await register(on(quick)), quick);
        const updates = () => through.sent().filter((text) => text.includes('set seen_at = now()'));
        await vi.waitFor(() => expect(updates().length).toBeGreaterThan(2), { timeout: 5_000 }); // it opened, and read once
        through.reset();
        await vi.waitFor(() => expect(updates().length).toBeGreaterThan(4), { timeout: 5_000 });
        const others = through
          .sent()
          .filter(
            (text) => !/^(select k\.\*, .*sign_in_agent_key|update agent_sessions s)/.test(text),
          );
        expect(others).toEqual([]);
        expect(line.text()).toBe(': open\n\n');
      }, through.url);
    } finally {
      through.close();
    }
  });

  it.each([
    ['its key was revoked', (by: Agent) => alice.del(`agents/${by.id}/keys/${by.keyId}`)],
    [
      'its key expired',
      (by: Agent) =>
        stack.adminSql`update agent_keys set expires_at = now() where key_id = ${by.keyId}`,
    ],
    ['its agent was deleted', (by: Agent) => alice.del(`agents/${by.id}`)],
  ])('ends an idle line when %s', async (_, change) => {
    await quickly(async (quick) => {
      const by = await agentOf(`alice-idle-${++count}`);
      const line = await opened(await register(on(quick, by.key)), quick, by.key);
      await pause(200); // some checks
      expect(line.isOver()).toBe(false);
      await change(by);
      await line.ended();
      expect(line.text()).toBe(': open\n\n');
      expect(quick.open.size).toBe(0);
    });
  });

  it('keeps the line of a key for one folder, until a key for everything has its session', async () => {
    await quickly(async (quick) => {
      const { id } = await agentOf('alice-folder');
      const { key } = (await alice.post(`agents/${id}/keys`, { pathPrefix: 'clients' })).body;
      const session = await register(on(quick, key));
      const line = await opened(session, quick, key);
      await stack.adminSql`
        update agent_sessions set seen_at = now() - interval '1 hour' where address = ${session}`;
      await vi.waitFor(async () => expect(await seenAt(session)).toBe(true), { timeout: 5_000 });
      expect(line.isOver()).toBe(false);
      await stack.adminSql`
        update agent_sessions set limited = false, seen_at = now() - interval '1 hour'
         where address = ${session}`;
      await line.ended();
      expect(await seenAt(session)).toBe(false);
    });
  });

  it('says that the session is there while its client takes nothing', async () => {
    await quickly(async (quick) => {
      const session = await register(on(quick));
      const id = await send(session, 'slowly');
      const { body } = await quick.app.request(
        `/v1/workspaces/kenso/agent-messages/line?session=${session}`,
        { headers: { Authorization: `Bearer ${laptop.key}` } },
      );
      const reader = (body as ReadableStream<Uint8Array>).getReader();
      try {
        await pause(200); // the line has read, and waits for its client to take the first word
        for (let i = 0; i < 3; i += 1) {
          await stack.adminSql`
            update agent_sessions set seen_at = now() - interval '1 hour' where address = ${session}`;
          await vi.waitFor(async () => expect(await seenAt(session)).toBe(true), {
            timeout: 5_000,
          });
        }
        const took = async () => new TextDecoder().decode((await reader.read()).value);
        expect(await took()).toBe(': open\n\n');
        expect(await took()).toContain(`id: ${id}\n`);
      } finally {
        await reader.cancel();
      }
    });
  });
});

describe('what ends a line', () => {
  it('a second line for the same session', async () => {
    const session = await register(on(api));
    const first = await opened(session);
    const second = await opened(session);
    await first.ended();
    await send(session, 'to the second');
    await second.has(1);
    expect(first.messages()).toEqual([]);
    expect(second.isOver()).toBe(false);
  });

  it('no HEAD: it opens no line, and closes none', async () => {
    const session = await register(on(api));
    const line = await opened(session);
    const head = await fetch(
      `${api.url}/v1/workspaces/kenso/agent-messages/line?session=${session}`,
      { method: 'HEAD', headers: { Authorization: `Bearer ${laptop.key}` } },
    );
    expect([head.status, head.headers.get('content-type')]).toEqual([200, 'text/event-stream']);
    await send(session, 'still here');
    await line.has(1);
    await line.close();
    await vi.waitFor(() => expect(api.open.size).toBe(0));
  });

  it('the client leaves: nothing of it stays', async () => {
    const session = await register(on(api));
    const line = await opened(session);
    expect(api.open.size).toBe(1);
    await line.close();
    await vi.waitFor(() => expect(api.open.size).toBe(0));
  });

  it('a key that was revoked: the line ends and hands out nothing', async () => {
    const old = await agentOf('alice-old');
    const session = await register(on(api, old.key));
    const line = await opened(session, api, old.key);
    expect((await alice.del(`agents/${old.id}/keys/${old.keyId}`)).status).toBeLessThan(300);
    await send(session, 'too late');
    await line.ended();
    expect(line.text()).toBe(': open\n\n');
    expect(api.open.size).toBe(0);
  });

  it('the setting switched off: the same, also with nothing to hand out', async () => {
    const quick = await startApi({ seenMs: 50 });
    try {
      const session = await register(on(api));
      const quiet = await register(on(quick));
      const line = await opened(session);
      const idle = await opened(quiet, quick);
      await send(session, 'before');
      await line.has(1);
      await setting(false);
      await idle.ended();
      expect(line.isOver()).toBe(false);
      // Nobody can send now, so a message that was on its way.
      await stack.adminSql`
        insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id,
                                    to_person_id, text_enc)
        select workspace_id, kind, 'ready', from_id, from_person_id, to_id, to_person_id, text_enc
          from agent_messages where id = ${line.ids()[0]}`;
      await line.ended();
      expect(line.messages()).toHaveLength(1);
    } finally {
      await setting(true);
      await Promise.all(lines.splice(0).map((line) => line.close()));
      await quick.stop();
    }
  });
});

describe('when the listening connection goes silent', () => {
  it('a message still arrives with the next check of the line', async () => {
    const quick = await startApi({ seenMs: 300 });
    // Nothing is said about a new message, as if the connection had stopped passing it on.
    const notify = (how: 'enable' | 'disable') =>
      stack.adminSql.unsafe(`alter table agent_messages ${how} trigger agent_messages_notify`);
    try {
      const session = await register(on(quick), { session: 'silent' });
      const sub = await register(on(quick), { session: 'silent', agent: 'reviewer' });
      const line = await opened(session, quick);
      await notify('disable');
      const id = await send(session, 'unheard');
      await line.has(1);
      expect(line.ids()).toEqual([id]);
      // Behind one that the client has not confirmed, and to a sub-agent: each once.
      const ids = [id, await send(session, 'unheard too'), await send(sub, 'for the sub-agent')];
      await line.has(3);
      await pause(1_000); // some checks more
      expect(line.ids()).toEqual(ids);
    } finally {
      await notify('enable');
      await Promise.all(lines.splice(0).map((line) => line.close()));
      await quick.stop();
    }
  });
});

describe('when the listening connection drops', () => {
  it('a message sent meanwhile still arrives, as each line reads once what waits', async () => {
    const session = await register(on(api));
    const line = await opened(session);
    await send(session, 'before');
    await line.has(1);
    const listeners = () => stack.adminSql`
      select pid from pg_stat_activity
       where datname = current_database() and query ilike 'listen%'`;
    // Closed to new connections, so it cannot listen again until the message was sent.
    const elsewhere = createDb(testServerUrl(), { max: 1 });
    const database = new URL(stack.appUrl).pathname.slice(1);
    const allow = (yes: boolean) =>
      elsewhere.$client.unsafe(`alter database ${database} with allow_connections ${yes}`);
    try {
      await allow(false);
      for (const { pid } of await listeners()) {
        await stack.adminSql`select pg_terminate_backend(${pid})`;
      }
      await vi.waitFor(async () => expect(await listeners()).toHaveLength(0));
      await send(session, 'meanwhile');
      await pause(200);
      expect(line.messages()).toHaveLength(1);
    } finally {
      await allow(true);
      await closeDb(elsewhere);
    }
    await line.has(2);
    expect(line.isOver()).toBe(false);
    await send(session, 'after');
    await line.has(3);
    expect(line.shown()).toEqual(['before', 'meanwhile', 'after'].map(showOf));
  });
});
