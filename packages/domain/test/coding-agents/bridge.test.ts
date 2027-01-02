// AMEM-161: a call to the coding agents. Who may make it, what goes out, and that nothing the other
// side says is trusted. Against a fake of their address: no test calls a real one.
import type { Caller } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_OPERATIONS,
  agentOperation,
  agentOperationsFor,
  type Ctx,
  callAgents,
  callerOfPerson,
  MAX_ANSWER_BYTES,
  surfaceOf,
} from '../../src/index.ts';
import { testCaller } from '../helpers.ts';
import { type FakeBridge, fine, refusal, startFakeBridge } from './fake-bridge.ts';

// Built at run time from parts: no key-shaped literal in the repository.
const KEY = ['bridge', 'test', 'key', String(process.pid)].join('-');
const PROMPT = 'Rename Zanzibar to Pemba';
const CHAT = '261230-k3f9qa';
const EVERY = ['agents:read', 'agents:control', 'agents:admin'] as const;

let database: TestDatabase;
let seed: ReturnType<TestDatabase['connect']>; // superuser: row-level security does not apply
let app: ReturnType<TestDatabase['connect']>; // onebrain_app
let fake: FakeBridge;
let lines: string[] = [];
const id = {} as Record<'org' | 'kenso' | 'ed' | 'bot' | 'team', string>;

async function one(query: SQL): Promise<string> {
  return ((await seed.execute<{ id: string }>(query))[0] as { id: string }).id;
}
const ctx = (over: Record<string, unknown> = {}) =>
  ({
    db: app,
    env: {
      CODING_AGENTS_URL: fake.url,
      CODING_AGENTS_KEY: KEY,
      CODING_AGENTS_WORKSPACE: id.kenso,
      ...over,
    },
  }) as unknown as Ctx;
const ed = (over: Partial<Caller> = {}) =>
  testCaller({
    principalId: id.ed,
    email: 'ed@test',
    workspaceId: id.kenso,
    scopes: [...EVERY],
    via: 'cli',
    ...over,
  });
/** The key of an agent of Ed's. */
const bot = (over: Partial<Caller> = {}) =>
  testCaller({
    principalId: id.bot,
    kind: 'agent',
    displayName: 'ed-claude',
    email: null,
    workspaceId: id.kenso,
    ownerPrincipalId: id.ed,
    actsAs: id.ed,
    scopes: [...EVERY],
    via: 'mcp',
    ...over,
  });
const call = (caller: Caller, op: string, input: unknown = {}, on = ctx()) =>
  callAgents(on, caller, op, input, { surface: surfaceOf(caller) });
const events = () =>
  seed.execute<{ action: string; detail: Record<string, unknown>; actor: string }>(sql`
    select action, detail, actor_principal_id as actor, resource_kind as kind, via
      from audit_events where action like 'coding_agent.%' order by seq`);

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin');
  app = database.connect('app');
  fake = await startFakeBridge();
  id.org = await one(sql`insert into organizations (name) values ('Kenso') returning id`);
  id.kenso = await one(sql`
    insert into workspaces (organization_id, name, slug) values (${id.org}, 'Kenso', 'kenso')
    returning id`);
  id.ed = await one(sql`
    insert into principals (kind, email, display_name, subject)
    values ('user', 'ed@test', 'Ed', 'sub-ed') returning id`);
  await seed.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${id.kenso}, ${id.ed}, 'admin')`);
  id.bot = await one(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'ed-claude', ${id.kenso}, 'user', ${id.ed}) returning id`);
  id.team = await one(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', 'team-bot', ${id.kenso}, 'workspace') returning id`);
});
afterAll(async () => {
  await fake?.stop();
  await database?.drop(); // closes every pool
});
beforeEach(() => {
  fake.calls.length = 0;
  fake.answer(fine({}));
  lines = [];
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
  }
});
afterEach(() => vi.restoreAllMocks());

describe('who may call the coding agents', () => {
  it('refuses in one order: no such thing here, the scope, the input, full access, the person', async () => {
    const wrong = { prompt: PROMPT, mode: 'bypass', nobody_has_this: 1 };
    const { nobody_has_this: _, ...bypass } = wrong;
    // Each step puts one more thing right, and the next refusal shows.
    const nobody = bot({ principalId: id.team, ownerPrincipalId: null, actsAs: id.team });
    const steps: [refusal: string, caller: Caller, input: object, on: Ctx][] = [
      ['not_found', { ...nobody, scopes: [] }, wrong, ctx({ CODING_AGENTS_URL: undefined })],
      ['not_found', { ...nobody, scopes: [], workspaceId: id.org }, wrong, ctx()],
      ['insufficient_scope', { ...nobody, scopes: ['agents:read', 'agents:admin'] }, wrong, ctx()],
      ['invalid_request', { ...nobody, scopes: ['agents:control'] }, wrong, ctx()],
      ['insufficient_scope', { ...nobody, scopes: ['agents:control'] }, bypass, ctx()],
      ['forbidden', nobody, bypass, ctx()],
    ];
    for (const [code, caller, input, on] of steps) {
      await expect(call(caller, 'create', input, on), code).rejects.toMatchObject({ code });
    }
    expect(fake.calls).toEqual([]);
    expect(await events()).toEqual([]);
    await call(bot(), 'create', bypass);
    expect(fake.calls).toHaveLength(1);
  });

  it('asks for agents:admin wherever a call names bypass, and for nothing more in auto', async () => {
    const control = bot({ scopes: ['agents:control'] });
    const calls: [op: string, input: Record<string, unknown>][] = [
      ['create', { prompt: PROMPT }],
      ['subagent', { parent: CHAT, prompt: PROMPT }],
      ['fork', { id: CHAT, prompt: PROMPT }],
      ['configure', { id: CHAT }],
    ];
    // Every operation that knows the word, so a new one cannot be left out here.
    const known = AGENT_OPERATIONS.filter(({ input }) =>
      JSON.stringify(input.shape.mode ?? null).includes('bypass'),
    );
    expect(known.map(({ op }) => op).sort()).toEqual(calls.map(([op]) => op).sort());
    for (const [op, input] of calls) {
      await expect(call(control, op, { ...input, mode: 'bypass' }), op).rejects.toMatchObject({
        code: 'insufficient_scope',
        extra: { access: { need: { kind: 'scope', scope: 'agents:admin' } } },
      });
      await call(control, op, { ...input, mode: 'auto' });
    }
    expect(fake.calls.map(({ body }) => body.op)).toEqual(calls.map(([op]) => op));
  });

  it('runs a command only with agents:control, and leaves to them which one needs agents:admin', async () => {
    const run = { id: CHAT, name: 'permissions', args: 'allow all', idempotency_key: 'k-9' };
    await call(bot({ scopes: ['agents:read'] }), 'commands', { id: CHAT });
    for (const scopes of [['agents:read'], ['agents:read', 'agents:admin']] as const) {
      await expect(call(bot({ scopes: [...scopes] }), 'command_run', run)).rejects.toMatchObject({
        code: 'insufficient_scope',
        extra: { access: { need: { kind: 'scope', scope: 'agents:control' } } },
      });
    }
    expect(fake.calls.map(({ body }) => body.op)).toEqual(['commands']);
    // Their list says what a command needs. It gets the scopes there are, and its words come back.
    const words = 'permissions gives an agent more access: it needs a key with agents:admin';
    fake.answer(refusal(403, 'insufficient_scope', words));
    await expect(
      call(bot({ scopes: ['agents:control'] }), 'command_run', run),
    ).rejects.toMatchObject({ code: 'insufficient_scope', message: words });
    expect(fake.calls.at(-1)?.body).toMatchObject({
      op: 'command_run',
      args: { id: CHAT, name: 'permissions', args: 'allow all' },
      once: 'k-9',
      caller: { scopes: ['agents:control'], surface: 'mcp' },
    });
  });

  it('lets a member who is no workspace admin look, signed in as themselves, and nothing else', async () => {
    for (const role of ['viewer', 'editor', 'admin']) {
      const person = await one(sql`
        insert into principals (kind, email, display_name, subject)
        values ('user', ${`${role}@test`}, ${role}, ${`sub-${role}`}) returning id`);
      await seed.execute(sql`
        insert into workspace_members (workspace_id, principal_id, role)
        values (${id.kenso}, ${person}, ${role})`);
      for (const via of ['rest', 'cli'] as const) {
        const who = (await callerOfPerson(ctx(), person, 'kenso', via)) as Caller;
        fake.calls.length = 0;
        await call(who, 'list');
        const refused: string[] = [];
        for (const [op, input] of [
          ['create', { prompt: PROMPT }],
          ['create', { prompt: PROMPT, mode: 'bypass' }],
          ['server_manage', { action: 'remove', name: 'x' }],
          ['account_manage', { action: 'remove', harness: 'claude', account: 'x' }],
        ] as const) {
          await call(who, op, input).catch(({ code }) => refused.push(code));
        }
        const all = role === 'admin';
        expect([role, via, refused]).toEqual([
          role,
          via,
          all ? [] : Array(4).fill('insufficient_scope'),
        ]);
        // And their server is told no more than that.
        const told = fake.calls.map(({ body }) => body.caller.scopes);
        expect(told).toEqual(all ? Array(5).fill([...EVERY]) : [['agents:read']]);
      }
    }
  });

  it('lets a paused key look, and nothing else', async () => {
    const paused = bot({ keyPausedAt: '2026-12-30T10:00:00.000Z' });
    await call(paused, 'list');
    await expect(call(paused, 'stop', { id: CHAT })).rejects.toMatchObject({ code: 'key_paused' });
    await expect(call(paused, 'limits', { action: 'get' })).rejects.toMatchObject({
      code: 'key_paused',
    });
    expect(fake.calls.map(({ body }) => body.op)).toEqual(['list']);
    // Their server is told what it may do now, and not what the key was made with.
    expect(fake.calls[0]?.body.caller.scopes).toEqual(['agents:read']);
    expect(agentOperationsFor(ctx(), paused).every(({ scope }) => scope === 'agents:read')).toBe(
      true,
    );
  });

  it('knows no operation that is not in the list', async () => {
    await expect(call(ed(), 'toString')).rejects.toMatchObject({ code: 'not_found' });
    expect(fake.calls).toEqual([]);
  });

  it('names a field that is wrong and never what stood in it', async () => {
    const error = await call(ed(), 'create', { prompt: PROMPT, box: { [PROMPT]: 1 } }).catch(
      (thrown) => thrown,
    );
    expect(error).toMatchObject({ code: 'invalid_request' });
    expect(error.message).toContain('box');
    expect(error.message).not.toContain('Zanzibar');
  });

  it('lists for a caller what its scopes open, and nothing where there are no coding agents', () => {
    const ops = (caller: Caller, on = ctx()) => agentOperationsFor(on, caller).length;
    const of = (scope: string) => AGENT_OPERATIONS.filter((op) => op.scope === scope).length;
    expect(ops(ed())).toBe(AGENT_OPERATIONS.length);
    expect(ops(bot({ scopes: ['read', 'agents:read'] }))).toBe(of('agents:read'));
    expect(ops(bot({ scopes: ['agents:admin'] }))).toBe(of('agents:admin'));
    expect(ops(bot({ scopes: ['read', 'write', 'remember'] }))).toBe(0);
    expect(ops(ed(), ctx({ CODING_AGENTS_KEY: undefined }))).toBe(0);
    // Another workspace that has the slug now: a deleted one gives its slug back.
    expect(ops(ed({ workspaceId: id.org, workspaceSlug: 'kenso' }))).toBe(0);
    expect(ops(ed({ workspaceSlug: 'renamed' }))).toBe(AGENT_OPERATIONS.length);
  });
});

describe('what goes over the bridge', () => {
  it('sends the call with the person behind the key, the scopes over agents alone, and no key', async () => {
    fake.answer(fine({ chat: { id: CHAT }, picked: { box: { value: 'box-c' } } }));
    const scopes = ['read', 'agents:read', 'agents:control'] as Caller['scopes'];
    const input = { prompt: PROMPT, box: 'box-c', idempotency_key: 'k-1' };
    expect(await call(bot({ scopes }), 'create', input)).toEqual({
      v: 1,
      chat: { id: CHAT },
      picked: { box: { value: 'box-c' } },
    });
    expect(fake.calls).toHaveLength(1);
    const [sent] = fake.calls;
    expect([sent?.method, sent?.url]).toEqual(['POST', '/agents/call']);
    expect(sent?.headers).toMatchObject({
      authorization: `Bearer ${KEY}`,
      'content-type': 'application/json',
    });
    expect(sent?.headers.origin).toBeUndefined(); // they refuse a browser
    expect(sent?.body).toEqual({
      v: 1,
      op: 'create',
      args: { prompt: PROMPT, box: 'box-c' },
      once: 'k-1',
      caller: {
        person: 'ed@test',
        scopes: ['agents:read', 'agents:control'],
        surface: 'mcp',
        agent: 'ed-claude',
        chat: null,
      },
    });
  });

  it('says for a person who calls that no agent does, and null for no idempotency key', async () => {
    await call(ed(), 'stop', { id: CHAT, only: true });
    expect(fake.calls[0]?.body).toMatchObject({
      args: { id: CHAT, only: true },
      once: null,
      caller: { person: 'ed@test', surface: 'cli', agent: null },
    });
  });

  it('names the chat an agent calls from, in the one form a chat’s id has, also in the log', async () => {
    const from = (chat: string, op = 'interrupt') =>
      callAgents(ctx(), bot(), op, { id: CHAT }, { surface: 'cli', chat });
    const before = (await events()).length;
    await from('261229-ab2yz9');
    expect(fake.calls[0]?.body.caller).toMatchObject({ chat: '261229-ab2yz9', agent: 'ed-claude' });
    expect((await events()).slice(before)).toMatchObject([
      { detail: { chat: CHAT, from: '261229-ab2yz9', surface: 'cli' } },
    ]);
    // l, o, 0 and 1 are in no id, and nothing stands around one.
    for (const other of [
      '',
      'x',
      '261229-ab2yzl',
      '261229-ab2yz0',
      '261229-AB2YZ9',
      '261229-ab2yz9\n',
    ]) {
      await expect(from(other), JSON.stringify(other)).rejects.toMatchObject({
        code: 'invalid_request',
      });
    }
    expect(fake.calls).toHaveLength(1);
  });

  it('refuses a call that is too large for them with its size, and sends nothing of it', async () => {
    const before = (await events()).length;
    // 1 MB of a call is what the web server in front of them takes, and base64 makes a file a third larger.
    const fits = Buffer.alloc(780_000, 'x').toString('base64');
    await call(bot(), 'file_add', { name: 'plan.pdf', content: fits });
    expect(fake.calls).toHaveLength(1);
    const content = Buffer.alloc(900_000, 'x').toString('base64');
    const tooLarge: [op: string, input: object, words: RegExp][] = [
      [
        'file_add',
        { name: 'plan.pdf', content },
        /plan\.pdf is 900 KB.* 1,200 KB.* 1,048 KB.* 780 KB.*page/,
      ],
      // Counted in bytes, as they go out: a letter can be two.
      ['file_add', { name: 'a.md', text: 'é'.repeat(600_000) }, /a\.md is 1,200 KB/],
      ['send', { id: CHAT, text: `${PROMPT} `.repeat(50_000) }, /call is 1,250 KB.* 1,048 KB/],
    ];
    for (const [op, input, words] of tooLarge) {
      const said = await call(bot(), op, input).catch((error: unknown) => error);
      expect(said).toMatchObject({
        code: 'invalid_request',
        message: expect.stringMatching(words),
      });
      expect((said as Error).message.length).toBeLessThan(300);
      expect((said as Error).message).not.toContain(PROMPT);
    }
    expect(fake.calls).toHaveLength(1);
    expect((await events()).slice(before)).toHaveLength(1); // the one that went out
  });

  it('names the way in, and never the page', () => {
    expect(surfaceOf(ed({ via: 'cli' }))).toBe('cli');
    expect(surfaceOf(bot({ via: 'cli' }))).toBe('cli');
    expect(surfaceOf(bot({ via: 'mcp' }))).toBe('mcp');
    expect(surfaceOf(bot({ via: 'rest' }))).toBe('agent');
    expect(surfaceOf(ed({ via: 'rest' }))).toBe('system');
    expect(surfaceOf(ed({ via: 'api' }))).toBe('system');
  });

  it('puts a list under the name of its operation, so every answer is an object', async () => {
    fake.answer(fine([{ name: 'main', age_days: 0 }]));
    expect(await call(ed(), 'branches', { repo: 'acme-app' })).toEqual({
      v: 1,
      branches: [{ name: 'main', age_days: 0 }],
    });
  });

  it('waits outside of the slot of its request, with its own reads and writes inside', async () => {
    const order: string[] = [];
    fake.answer((res) => {
      order.push('asked');
      res.end(JSON.stringify({ v: 1, ok: true, result: {} }));
    });
    const away = async <T>(work: () => Promise<T>) => {
      order.push('out');
      const done = await work();
      order.push('in');
      return done;
    };
    await callAgents(ctx(), bot(), 'interrupt', { id: CHAT }, { surface: 'mcp', away });
    expect(order).toEqual(['out', 'asked', 'in']);
  });
});

describe('what the coding agents answer', () => {
  it('passes a refusal on with its code and its words', async () => {
    const said = 'box-a cannot take it: it is draining';
    for (const [status, code] of [
      [400, 'invalid_request'],
      [403, 'forbidden'],
      [403, 'insufficient_scope'],
      [404, 'not_found'],
      [409, 'conflict'],
      [410, 'stale_cursor'],
      [429, 'limit_exceeded'],
      [502, 'unavailable'],
      [503, 'unavailable'],
    ] as const) {
      fake.answer(refusal(status, code, said));
      const refused = expect(call(ed(), 'get', { id: CHAT }), code).rejects;
      await refused.toMatchObject({ code, message: said });
    }
  });

  it('keeps it to itself when they refuse its own key: that is not the caller’s to mend', async () => {
    fake.answer(refusal(401, 'forbidden', 'Send Authorization: Bearer <secret>'));
    const error = await call(ed(), 'list').catch((thrown) => thrown);
    expect(error).toMatchObject({ code: 'unavailable' });
    expect(error.message).not.toContain('Bearer');
    expect(lines.join('\n')).toContain('CODING_AGENTS_KEY');
    expect(lines.join('\n')).not.toContain(KEY);
  });

  it('trusts no answer of another form', async () => {
    const big = JSON.stringify({ v: 1, ok: true, result: { text: 'x'.repeat(MAX_ANSWER_BYTES) } });
    const error = { code: 'conflict', message: 'x' };
    for (const [what, status, body] of [
      ['a page', 200, '<html>Sign in</html>'],
      ['a page of a proxy', 504, '<html>504 Gateway Time-out</html>'],
      ['no version', 200, { ok: true, result: {} }],
      ['another version', 200, { v: 2, ok: true, result: {} }],
      ['no result', 200, { v: 1, ok: true }],
      ['a text for a result', 200, { v: 1, ok: true, result: 'done' }],
      ['a yes with the status of a no', 409, { v: 1, ok: true, result: {} }],
      ['a no with the status of a yes', 200, { v: 1, ok: false, error }],
      ['a no without words', 409, { v: 1, ok: false, error: { code: 'conflict' } }],
      ['a code nobody has', 418, { v: 1, ok: false, error: { code: 'teapot', message: 'x' } }],
      ['a code of our own', 500, { v: 1, ok: false, error: { code: 'busy', message: 'x' } }],
      ['too much', 200, big],
    ] as const) {
      fake.answer({ status, body });
      await expect(call(ed(), 'list'), what).rejects.toMatchObject({ code: 'unavailable' });
    }
  });

  it('follows no redirect, and gives the key to nobody else', async () => {
    const other = await startFakeBridge();
    try {
      fake.answer((res) => res.writeHead(307, { location: other.url }).end());
      await expect(call(ed(), 'list')).rejects.toMatchObject({ code: 'unavailable' });
      expect(other.calls).toEqual([]);
    } finally {
      await other.stop();
    }
  });

  it('gives up after the time of the operation, also in the middle of an answer', async () => {
    const list = agentOperation('list');
    const stop = agentOperation('stop');
    if (!list || !stop) throw new Error('no such operation');
    // Under the 60 seconds nginx gives a call there, and the 55 `onebrain mcp` gives a tool.
    expect(Math.max(...AGENT_OPERATIONS.map(({ limitMs }) => limitMs))).toBeLessThan(55_000);
    const limits = [list.limitMs, stop.limitMs];
    list.limitMs = stop.limitMs = 150;
    try {
      fake.answer(() => {}); // never answers
      await expect(call(ed(), 'list')).rejects.toMatchObject({ code: 'unavailable' });
      fake.answer((res) => void res.writeHead(200).write('{"v": 1, "ok": tr'));
      await expect(call(ed(), 'list')).rejects.toMatchObject({ code: 'unavailable' });
      // A change may still go on there, so the words say how to ask again without a second one.
      const again = call(ed(), 'stop', { id: CHAT, idempotency_key: 'k-2' });
      await expect(again).rejects.toThrow(/same idempotency_key/);
      await expect(call(ed(), 'stop', { id: CHAT })).rejects.toThrow(/look before you ask again/i);
    } finally {
      [list.limitMs, stop.limitMs] = limits as [number, number];
    }
  });

  it('ends a look when nobody waits for it any more, and goes on with a change', async () => {
    const leaving = async (op: string, input: object) => {
      const client = new AbortController();
      const closed = new Promise<string>((resolve) => {
        fake.answer((res) => {
          res.on('close', () => resolve(res.writableFinished ? 'answered' : 'cut off'));
          client.abort('the socket closed'); // as the API's server says it: no error, a text
          setTimeout(() => res.end(JSON.stringify({ v: 1, ok: true, result: { op } })), 100);
        });
      });
      const access = { surface: 'cli', left: client.signal } as const;
      const said = await callAgents(ctx(), ed(), op, input, access).catch(({ name }) => name);
      return [said, await closed];
    };
    expect(await leaving('events', { id: CHAT, wait: 25 })).toEqual(['AbortError', 'cut off']);
    expect(lines).toEqual([]); // no fault of theirs
    expect(await leaving('stop', { id: CHAT })).toEqual([{ v: 1, op: 'stop' }, 'answered']);
  });

  it('is unavailable when nothing listens there', async () => {
    const gone = await startFakeBridge();
    await gone.stop();
    await expect(
      call(ed(), 'list', {}, ctx({ CODING_AGENTS_URL: gone.url })),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('the audit log', () => {
  it('has one event for a change, with ids and names and no word of the prompt or the answer', async () => {
    const before = (await events()).length;
    fake.answer(fine({ chat: { id: CHAT, title: 'Zanzibar' }, text: PROMPT }));
    await call(bot(), 'create', {
      prompt: PROMPT,
      title: 'Zanzibar',
      box: 'box-c',
      model: 'opus',
      mode: 'auto',
      skills: [{ id: 'repo:x:y', args: 'Zanzibar' }],
      idempotency_key: 'k-3',
    });
    const found = (await events()).slice(before);
    expect(found).toEqual([
      {
        action: 'coding_agent.create',
        kind: 'coding_agent',
        actor: id.bot,
        via: 'mcp',
        detail: { chat: CHAT, box: 'box-c', model: 'opus', mode: 'auto', surface: 'mcp' },
      },
    ]);
    expect(JSON.stringify(found) + lines.join('\n')).not.toMatch(/Zanzibar|bridge-test-key|k-3/);
  });

  // The second security review: the log did not say which key, which option, or which webhook was made.
  it('names the key, the option of an answer and the webhook, and never an answer in words', async () => {
    const before = (await events()).length;
    const key = bot({ keyId: 'k1b2c3d4e5f6' });
    await call(key, 'answer', { id: CHAT, request: 'r1', option: 'allow-always' });
    const words = { q1: ['Neither. Run Zanzibar first'] };
    await call(key, 'answer', { id: CHAT, request: 'r2', answers: words });
    const hooks = { webhooks: [{ id: 'wh_new', url: 'https://hooks.test/Zanzibar' }] };
    fake.answer(fine({ ...hooks, secret: 'Zanzibar-secret' }));
    const set = { action: 'set', url: 'https://hooks.test/Zanzibar', events: ['turn.completed'] };
    await call(key, 'webhooks', set);
    fake.answer(fine({ webhooks: [{ id: 'wh_old' }] }));
    await call(key, 'webhooks', { ...set, id: 'wh_old' });
    // What is left after one is removed is no webhook this call made.
    fake.answer(fine(hooks));
    await call(key, 'webhooks', { action: 'remove', id: 'wh_old' });
    await call(ed(), 'stop', { id: CHAT }); // a person's own sign-in has no key
    const found = (await events()).slice(before);
    const by = { keyId: 'k1b2c3d4e5f6', surface: 'mcp' };
    expect(found.map(({ action, detail }) => ({ action, detail }))).toEqual([
      { action: 'coding_agent.answer', detail: { chat: CHAT, option: 'allow-always', ...by } },
      { action: 'coding_agent.answer', detail: { chat: CHAT, ...by } },
      { action: 'coding_agent.webhooks', detail: { id: 'wh_new', action: 'set', ...by } },
      { action: 'coding_agent.webhooks', detail: { id: 'wh_old', action: 'set', ...by } },
      { action: 'coding_agent.webhooks', detail: { id: 'wh_old', action: 'remove', ...by } },
      { action: 'coding_agent.stop', detail: { chat: CHAT, surface: 'cli' } },
    ]);
    expect(JSON.stringify(found) + lines.join('\n')).not.toMatch(/Zanzibar/);
  });

  // The review of agent_waiting: the log did not say which of the two was done to the message.
  it('names a file that was added by its id, and never what is in it', async () => {
    const before = (await events()).length;
    fake.answer(fine({ file: { id: '261230-aq2zzz', name: 'plan.md', path: null, sent: false } }));
    await call(bot(), 'file_add', { name: 'plan.md', text: PROMPT });
    const [event] = (await events()).slice(before);
    expect(event).toMatchObject({
      action: 'coding_agent.file_add',
      detail: { file: '261230-aq2zzz', name: 'plan.md', surface: 'mcp' },
    });
    expect(event?.detail).not.toHaveProperty('chat'); // it is for none yet
    expect(JSON.stringify(event)).not.toContain('Zanzibar');
  });

  it('says of a waiting message whether it went now or was taken out', async () => {
    const before = (await events()).length;
    await call(ed(), 'waiting', { id: CHAT, message: 'm1', do: 'now' });
    await call(ed(), 'waiting', { id: CHAT, message: 'm1', do: 'remove' });
    const found = (await events()).slice(before);
    expect(found.map(({ action, detail }) => ({ action, detail }))).toEqual([
      { action: 'coding_agent.waiting', detail: { chat: CHAT, do: 'now', surface: 'cli' } },
      { action: 'coding_agent.waiting', detail: { chat: CHAT, do: 'remove', surface: 'cli' } },
    ]);
  });

  it('names the command that was run in a chat, and never what stood behind it', async () => {
    const before = (await events()).length;
    fake.answer(
      fine({ done: true, command: 'rename', how: 'one_brain', result: { text: PROMPT } }),
    );
    await call(bot(), 'command_run', { id: CHAT, name: 'rename', args: PROMPT });
    expect((await events()).slice(before)).toMatchObject([
      {
        action: 'coding_agent.command_run',
        detail: { chat: CHAT, name: 'rename', surface: 'mcp' },
      },
    ]);
    expect(JSON.stringify((await events()).slice(before))).not.toContain(PROMPT);
  });

  it('has none for a read, nor for what was refused', async () => {
    const before = (await events()).length;
    await call(ed(), 'get', { id: CHAT });
    await call(ed(), 'limits', { action: 'get' });
    fake.answer(refusal(409, 'conflict', 'Mara answered already'));
    const answer = { id: CHAT, request: 'r1', option: 'a' };
    await expect(call(ed(), 'answer', answer)).rejects.toMatchObject({ code: 'conflict' });
    expect(await events()).toHaveLength(before);
  });

  it('says of a change with no answer that nobody knows', async () => {
    const before = (await events()).length;
    fake.answer({ status: 504, body: '<html>504 Gateway Time-out</html>' });
    await expect(call(ed(), 'send', { id: CHAT, text: PROMPT })).rejects.toMatchObject({
      code: 'unavailable',
    });
    // Their own word for a server that did not answer them says no more than that.
    fake.answer(refusal(502, 'unavailable', 'box-a does not answer'));
    await expect(call(ed(), 'stop', { id: CHAT })).rejects.toMatchObject({
      message: 'box-a does not answer. It may still happen, so look before you ask again.',
    });
    expect((await events()).slice(before)).toMatchObject([
      { action: 'coding_agent.send', detail: { chat: CHAT, surface: 'cli', answered: false } },
      { action: 'coding_agent.stop', detail: { chat: CHAT, surface: 'cli', answered: false } },
    ]);
  });

  it('never turns a change that was made into a failure the caller would repeat', async () => {
    fake.answer(fine({ done: { ok: true } }));
    // Somebody who is in no workspace: the event is refused, and the stop was made.
    const gone = ed({ workspaceId: id.org });
    const there = ctx({ CODING_AGENTS_WORKSPACE: id.org });
    expect(await call(gone, 'stop', { id: CHAT }, there)).toEqual({ v: 1, done: { ok: true } });
    expect(lines.join('\n')).toContain('audit');
  });
});
