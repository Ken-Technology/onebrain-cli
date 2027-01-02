// AMEM-161: a key has three more scopes, over the coding agents: agents:read, agents:control and
// agents:admin. Nobody gets one without asking, a key never has more of them than its person may
// give, and none of them opens a memory or a file.
import { type Caller, type Scope, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticateAgentKey, createKey, listKeys } from '../src/agents/keys.ts';
import { requireScope } from '../src/agents/scopes.ts';
import { pgErrorCode } from '../src/errors.ts';
import { getFile } from '../src/files/get.ts';
import { putFile } from '../src/files/put.ts';
import { authenticate } from '../src/identity/sign-in.ts';
import { getMemory } from '../src/memories/get.ts';
import { listMemories } from '../src/memories/list.ts';
import { remember } from '../src/memories/remember.ts';
import { search } from '../src/search/search.ts';
import type { Ctx } from '../src/types.ts';
import { testCaller } from './helpers.ts';
import { type Fixture, setup } from './improvements/fixture.ts';

const MEMORY: Scope[] = ['read', 'write', 'remember'];
const AGENTS: Scope[] = ['agents:read', 'agents:control', 'agents:admin'];
const ALL: Scope[] = [...MEMORY, ...AGENTS];

let fx: Fixture;
let boss: Caller; // a workspace admin, a person
let bossAgent: string; // the boss's own agent
let teamAgent: string; // an agent of the workspace, with no owner

/** What the call is refused with, or 'ok'. */
const codeOf = async (call: () => unknown): Promise<string> => {
  try {
    await call();
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? 'no code';
  }
};
const agent = async (name: string, owner: string | null) => {
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', ${name}, ${fx.kenso}, ${owner ? 'user' : 'workspace'}, ${owner}) returning id`);
  return row?.id as string;
};
const signIn = (key: string) => authenticateAgentKey(fx.ctx, key, 'kenso', 'rest');
const setRole = (principalId: string, role: string) =>
  fx.admin.execute(sql`
    update workspace_members set role = ${role}
     where workspace_id = ${fx.kenso} and principal_id = ${principalId}`);

beforeAll(async () => {
  fx = await setup();
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    with p as (insert into principals (kind, display_name, email)
               values ('user', 'boss@test', 'boss@test') returning id)
    insert into workspace_members (workspace_id, principal_id, role)
    select ${fx.kenso}, p.id, 'admin' from p returning principal_id as id`);
  const id = row?.id as string;
  boss = testCaller({ principalId: id, workspaceId: fx.kenso, email: 'boss@test', scopes: ALL });
  bossAgent = await agent('boss-claude', id);
  teamAgent = await agent('release-bot', null);
});
afterAll(() => fx?.close());

describe('requireScope', () => {
  const has = (caller: Caller) => async (scope: Scope) =>
    [scope, await codeOf(() => requireScope(caller, scope))] as const;

  it('takes each scope for itself: none of them holds another', async () => {
    for (const one of ALL) {
      const answers = await Promise.all(ALL.map(has(testCaller({ kind: 'agent', scopes: [one] }))));
      expect(answers).toEqual(ALL.map((s) => [s, s === one ? 'ok' : 'insufficient_scope']));
    }
  });

  it('leaves a paused key read and agents:read, and refuses it the rest as paused', async () => {
    const paused = testCaller({
      kind: 'agent',
      scopes: ALL,
      keyPausedAt: '2026-12-30T00:00:00.000Z',
    });
    expect(await Promise.all(ALL.map(has(paused)))).toEqual([
      ['read', 'ok'],
      ['write', 'key_paused'],
      ['remember', 'key_paused'],
      ['agents:read', 'ok'],
      ['agents:control', 'key_paused'],
      ['agents:admin', 'key_paused'],
    ]);
    // It keeps what it had, and gets nothing: a paused key without agents:read does not see them.
    const reader = { ...paused, scopes: ['read' as const] };
    expect(await codeOf(() => requireScope(reader, 'agents:read'))).toBe('insufficient_scope');
  });
});

describe('a new key', () => {
  it('has read, write and remember when nobody named a scope, for an admin too', async () => {
    const made = await createKey(fx.ctx, boss, { agentId: bossAgent });
    expect(made.scopes).toEqual(MEMORY);
    expect((await signIn(made.key)).scopes).toEqual(MEMORY);
  });

  it('has the agent scopes its admin named, in their fixed order', async () => {
    const scopes: Scope[] = ['agents:admin', 'read', 'agents:read', 'agents:control'];
    const made = await createKey(fx.ctx, boss, { agentId: bossAgent, scopes });
    expect(made.scopes).toEqual(['read', ...AGENTS]);
    expect((await signIn(made.key)).scopes).toEqual(['read', ...AGENTS]);
    const { data } = await listKeys(fx.ctx, boss, { agentId: bossAgent });
    expect(data.find((key) => key.keyId === made.keyId)?.scopes).toEqual(['read', ...AGENTS]);
  });

  it('of somebody who is no admin sees agents, and neither steers nor manages them', async () => {
    const editor = { ...fx.asA, scopes: [...MEMORY, 'agents:read' as const] };
    const make = (scopes: Scope[]) => createKey(fx.ctx, editor, { agentId: fx.agentId, scopes });
    expect((await make(['agents:read'])).scopes).toEqual(['agents:read']);
    for (const scope of ['agents:control', 'agents:admin'] as const) {
      expect([scope, await codeOf(() => make(['read', scope]))]).toEqual([scope, 'forbidden']);
    }
  });

  it('of an agent with no owner has none of them, whoever makes it', async () => {
    for (const scope of AGENTS) {
      const make = () => createKey(fx.ctx, boss, { agentId: teamAgent, scopes: ['read', scope] });
      expect([scope, await codeOf(make)]).toEqual([scope, 'forbidden']);
    }
    expect((await createKey(fx.ctx, boss, { agentId: teamAgent })).scopes).toEqual(MEMORY);
  });

  it('never has one that the sign-in it was made with does not have', async () => {
    const elsewhere = { ...boss, scopes: MEMORY };
    for (const scope of AGENTS) {
      const make = () => createKey(fx.ctx, elsewhere, { agentId: bossAgent, scopes: [scope] });
      expect([scope, await codeOf(make)]).toEqual([scope, 'insufficient_scope']);
    }
  });

  it('is refused by Postgres as well, whatever the code above it lets through', async () => {
    const insert = (caller: Caller, agentId: string, scope: Scope) =>
      withPrincipal(fx.ctx.db, caller, (tx) =>
        tx.execute(sql`
          insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes)
          values (${fx.kenso}, ${agentId}, substr(md5(random()::text), 1, 12), 'x',
                  array[${scope}]::text[])`),
      ).then(
        () => 'ok',
        (error) => pgErrorCode(error),
      );
    expect(await insert(fx.asA, fx.agentId, 'agents:read')).toBe('ok');
    expect(await insert(fx.asA, fx.agentId, 'agents:control')).toBe('OB403');
    expect(await insert(fx.asA, fx.agentId, 'agents:admin')).toBe('OB403');
    for (const scope of AGENTS) {
      expect([scope, await insert(boss, teamAgent, scope)]).toEqual([scope, 'OB403']);
      expect([scope, await insert(boss, bossAgent, scope)]).toEqual([scope, 'ok']);
    }
  });
});

describe('a key whose person is no admin any more', () => {
  it('signs in without control and admin, and has them again when the person is one again', async () => {
    const made = await createKey(fx.ctx, boss, { agentId: bossAgent, scopes: ALL });
    await setRole(boss.principalId, 'editor');
    expect((await signIn(made.key)).scopes).toEqual([...MEMORY, 'agents:read']);
    await setRole(boss.principalId, 'admin');
    expect((await signIn(made.key)).scopes).toEqual(ALL);
  });
});

describe('a key with only agent scopes', () => {
  it('reads and writes no file and no memory', async () => {
    await putFile(fx.ctx, fx.asA, {
      path: 'handbook/one.md',
      body: 'Renewal: March',
      baseVersion: 0,
    });
    const saved = await remember(fx.ctx, fx.asA, { text: 'Acme renews in March.' });
    const { key } = await createKey(fx.ctx, boss, { agentId: bossAgent, scopes: AGENTS });
    const caller = await signIn(key);
    const calls: Record<string, () => unknown> = {
      getFile: () => getFile(fx.ctx, caller, { path: 'handbook/one.md' }),
      search: () => search(fx.ctx, caller, { query: 'renewal' }),
      getMemory: () => getMemory(fx.ctx, caller, { id: saved.memory.id }),
      listMemories: () => listMemories(fx.ctx, caller, {}),
      putFile: () =>
        putFile(fx.ctx, caller, { path: 'handbook/two.md', body: 'x', baseVersion: 0 }),
      remember: () => remember(fx.ctx, caller, { text: 'Acme renews in April.' }),
      listKeys: () => listKeys(fx.ctx, caller, { agentId: bossAgent }),
    };
    for (const [name, call] of Object.entries(calls)) {
      const expected = name === 'listKeys' ? 'forbidden' : 'insufficient_scope';
      expect([name, await codeOf(call)]).toEqual([name, expected]);
    }
  });
});

describe('a person', () => {
  /** The scopes of the boss, signed in at the provider through the app with this client id. */
  const through = async (client: string | undefined) => {
    await fx.admin.execute(sql`
      update principals set subject = 'boss' where id = ${boss.principalId}`);
    const ctx = {
      ...fx.ctx,
      env: { ...fx.ctx.env, OIDC_WEB_CLIENT_ID: 'the-web', OIDC_CLI_CLIENT_ID: 'the-cli' },
      identity: { verify: async () => ({ subject: 'boss', client }) },
    } as unknown as Ctx;
    return ((await authenticate(ctx, 'a token', 'kenso', 'mcp')) as Caller).scopes;
  };

  it('who is an admin has all six on the web and with onebrain login', async () => {
    expect(await through('the-web')).toEqual(ALL);
    expect(await through('the-cli')).toEqual(ALL);
  });

  // No more than a key of theirs could have: whoever may not give a scope away does not hold it.
  it('who is no admin sees agents, and neither steers nor manages them, from the next request on', async () => {
    for (const role of ['editor', 'viewer']) {
      await setRole(boss.principalId, role);
      for (const client of ['the-web', 'the-cli']) {
        expect([role, client, await through(client)]).toEqual([
          role,
          client,
          [...MEMORY, 'agents:read'],
        ]);
      }
      expect([role, await through('an-mcp-client')]).toEqual([role, MEMORY]);
    }
    await setRole(boss.principalId, 'admin');
    expect(await through('the-web')).toEqual(ALL);
  });

  // The provider's page, on which such an app got its token, says nothing of coding agents.
  it('has none of the agent scopes through another app that signs in as them', async () => {
    expect(await through('an-mcp-client')).toEqual(MEMORY);
    expect(await through(undefined)).toEqual(MEMORY);
  });
});
