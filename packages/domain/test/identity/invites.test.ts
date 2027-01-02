// DEV-32631: built-in sign-in as the domain runs it (src/identity/invites.ts): who makes which
// link, what using one gives, and the one audit event of each step, which never holds the secret.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { KeyStore } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { createAgent } from '../../src/agents/agents.ts';
import { authenticateAgentKey, createKey, revokeKey } from '../../src/agents/keys.ts';
import { listAudit } from '../../src/audit/list.ts';
import { bootstrap } from '../../src/bootstrap.ts';
import {
  createDecideLink,
  createInvite,
  createPageLink,
  deviceFor,
  enter,
  enterDecide,
  getDevice,
  join,
  listInvites,
  revokeDevice,
  revokeInvite,
} from '../../src/identity/invites.ts';
import { addMember, removeMember } from '../../src/identity/members.ts';
import {
  hashWebSecret,
  newWebSecret,
  personOfWebCredential,
} from '../../src/identity/web-credential.ts';
import {
  decideSession,
  exchangeWebSession,
  revokeWebSession,
} from '../../src/identity/web-session.ts';
import type { Ctx } from '../../src/index.ts';
import { inviteLink } from '../../src/invite-link.ts';
import { testCaller } from '../helpers.ts';

const URL_BASE = 'https://brain.test';
const env = { PUBLIC_URL: `${URL_BASE}/` };
/** Wraps the new workspace's key, which nothing here reads. */
const keys = {
  wrap: async () => ({ wrappedKey: new Uint8Array(1), keyRef: 'test' }),
} as unknown as KeyStore;

let database: TestDatabase;
let sql: ReturnType<TestDatabase['connect']>['$client']; // superuser
let ctx: Ctx;
let withIssuer: Ctx;
let boss: Caller; // the workspace's admin, on a signed-in page
let ed: Caller; // an editor, on a signed-in page
let agent: Caller; // a device key of the admin

const secretOf = (link: string) => link.split(/#|\/enter\//)[1] as string;
const code = (run: Promise<unknown>) =>
  run.then(
    () => 'ok',
    (error) => error.code ?? String(error),
  );
/** Every audit event but access.change, which a trigger writes for each change of a key. */
const events = () => sql`
  select action, actor_principal_id as actor, detail from audit_events
   where action <> 'access.change' order by seq`;
/** The newest of them, and that no event at all holds `secret`. */
async function lastEvent(secret = '') {
  const [all] = await sql`select json_agg(e)::text as text from audit_events e`;
  if (secret) expect(all?.text).not.toContain(secret);
  return { ...(await events()).at(-1) };
}

beforeAll(async () => {
  database = await createTestDatabase();
  sql = database.connect('admin').$client;
  ctx = { db: database.connect('app'), env } as unknown as Ctx;
  withIssuer = { ...ctx, env: { ...env, OIDC_ISSUER: 'https://issuer.test/' } } as unknown as Ctx;
  const made = await bootstrap({
    databaseUrl: database.url,
    keys,
    org: 'Kenso',
    ownerEmail: 'boss@test',
    workspace: 'kenso',
  });
  const inKenso = { workspaceId: made.workspaceId as string, workspaceSlug: 'kenso' };
  boss = testCaller({ ...inKenso, principalId: made.ownerPrincipalId, displayName: 'boss' });
  const member = await addMember(ctx, boss, { email: 'ed@test', role: 'editor' });
  ed = testCaller({ ...inKenso, principalId: member.principalId, role: 'editor' });
  const device = await deviceFor(ctx, boss, 'laptop');
  agent = await authenticateAgentKey(ctx, device.key, null, 'rest');
});
afterAll(() => database?.drop());

describe('who makes a link', () => {
  it('a page link: an admin on the signed-in page, never an agent, a CLI login or another token', async () => {
    const { link, expiresAt } = await createPageLink(ctx, boss);
    expect(link).toMatch(/^https:\/\/brain\.test\/admin\/enter\/[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(15 * 60_000);
    expect(await lastEvent(secretOf(link))).toMatchObject({
      action: 'invite.create',
      actor: boss.principalId,
      detail: { kind: 'page', principalId: boss.principalId },
    });
    const before = await sql`select 1 from invites`;
    expect(agent).toMatchObject({ kind: 'agent', via: 'rest', role: 'admin' });
    for (const caller of [
      agent,
      { ...boss, via: 'cli' },
      { ...boss, via: 'api' },
      { ...boss, via: 'mcp' },
      { ...boss, via: 'desktop' },
      ed,
    ]) {
      expect([caller.via, await code(createPageLink(ctx, caller))]).toEqual([
        caller.via,
        'forbidden',
      ]);
    }
    expect(await sql`select 1 from invites`).toHaveLength(before.length);
  });

  it('a connect link: an admin for a member, a person for themselves from the page, never an agent', async () => {
    const { id, link, expiresAt } = await createInvite(ctx, boss, { principalId: ed.principalId });
    expect(link).toMatch(/^https:\/\/brain\.test\/join#[A-Za-z0-9_-]{43}$/);
    const days = (Date.parse(expiresAt) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThanOrEqual(7);
    const [row] = await sql`select * from invites where id = ${id}`;
    expect(JSON.stringify(row)).not.toContain(secretOf(link));
    expect(await lastEvent(secretOf(link))).toMatchObject({
      action: 'invite.create',
      detail: { kind: 'connect', principalId: ed.principalId },
    });
    const forSelf = (caller: Caller) => createInvite(ctx, caller, { principalId: ed.principalId });
    expect(await code(forSelf(ed))).toBe('ok');
    expect(await code(forSelf({ ...ed, via: 'cli' }))).toBe('forbidden');
    expect(await code(createInvite(ctx, ed, { principalId: boss.principalId }))).toBe('forbidden');
    for (const principalId of [ed.principalId, boss.principalId]) {
      expect(await code(createInvite(ctx, agent, { principalId }))).toBe('forbidden');
    }
    expect(await code(createInvite(ctx, boss, { principalId: agent.principalId }))).toBe(
      'not_found',
    );
  });

  it('lists the open connect links to an admin, who revokes one', async () => {
    const { id, link } = await createInvite(ctx, boss, { principalId: ed.principalId });
    const open = await listInvites(ctx, boss);
    expect(open.find((invite) => invite.id === id)).toEqual({
      id,
      principalId: ed.principalId,
      name: 'ed',
      createdAt: expect.stringMatching(/Z$/),
      expiresAt: expect.stringMatching(/Z$/),
      madeBy: 'boss',
    });
    expect(JSON.stringify(open)).not.toContain(boss.principalId); // no page link
    // The server's own command has no person behind it.
    const options = { databaseUrl: database.url, env, workspace: 'kenso', email: 'ed@test' };
    await inviteLink({ ...options, kind: 'connect' });
    expect((await listInvites(ctx, boss))[0]?.madeBy).toBeNull();
    for (const caller of [ed, agent]) {
      expect(await code(listInvites(ctx, caller))).toBe('forbidden');
      expect(await code(revokeInvite(ctx, caller, id))).toBe('forbidden');
    }
    await revokeInvite(ctx, boss, id);
    expect(await lastEvent(secretOf(link))).toMatchObject({ action: 'invite.revoke' });
    expect((await listInvites(ctx, boss)).map((invite) => invite.id)).not.toContain(id);
    expect(await code(revokeInvite(ctx, boss, id))).toBe('not_found');
    expect(await code(join(ctx, { secret: secretOf(link), machine: 'mac' }))).toBe(
      'invite_not_valid',
    );
  });
});

describe('join', () => {
  const linkFor = async (who: Caller) =>
    secretOf((await createInvite(ctx, boss, { principalId: who.principalId })).link);

  it("gives the machine a key that acts for the link's person, and one audit event", async () => {
    const secret = await linkFor(ed);
    const before = (await events()).length;
    const device = await join(ctx, { secret, machine: 'laptop.local' });
    expect(device).toEqual({
      url: URL_BASE,
      workspace: 'kenso',
      key: expect.stringMatching(/^ob_[0-9A-Za-z]{12}_[0-9A-Za-z]{32}$/),
      agentId: expect.any(String),
      person: { name: 'ed' },
    });
    expect(await events()).toHaveLength(before + 1);
    expect(await lastEvent(secret)).toMatchObject({
      action: 'invite.use',
      actor: ed.principalId,
      detail: { kind: 'connect', agentId: device.agentId },
    });
    await lastEvent(device.key.slice(16));
    expect(await authenticateAgentKey(ctx, device.key, 'kenso', 'rest')).toMatchObject({
      kind: 'agent',
      displayName: 'ed@laptop.local',
      role: 'editor',
      ownerPrincipalId: ed.principalId,
      scopes: ['read', 'write', 'remember'],
      pathPrefix: null,
    });
    expect(await code(join(ctx, { secret, machine: 'other' }))).toBe('invite_not_valid');
  });

  it('names a second machine of the same name -2, and keeps a name to plain characters', async () => {
    const name = async (machine: string) => {
      const { key } = await join(ctx, { secret: await linkFor(ed), machine });
      return (await authenticateAgentKey(ctx, key, null, 'rest')).displayName;
    };
    expect(await name('desk')).toBe('ed@desk');
    expect(await name('desk')).toBe('ed@desk-2');
    expect(await name("  Ed's\nMac\u0000 Pro ")).toBe('ed@Ed-s-Mac-Pro');
    expect(await name('***')).toBe('ed@machine');
  });

  it('gives two uses at once one device', async () => {
    const secret = await linkFor(ed);
    const both = [1, 2].map((n) => code(join(ctx, { secret, machine: `twice-${n}` })));
    expect((await Promise.all(both)).sort()).toEqual(['invite_not_valid', 'ok']);
    expect(await sql`select 1 from principals where display_name like 'ed@twice-%'`).toHaveLength(
      1,
    );
  });

  it('takes no page link, and enter takes no connect link', async () => {
    const page = secretOf((await createPageLink(ctx, boss)).link);
    expect(await code(join(ctx, { secret: page, machine: 'mac' }))).toBe('invite_not_valid');
    expect(await code(enter(ctx, await linkFor(boss), null))).toBe('invite_not_valid');
    expect(await code(enter(ctx, page, null))).toBe('ok'); // neither try used it up
  });
});

describe('enter', () => {
  it('starts a web session once, in place of the one the browser had', async () => {
    const start = async (replaces: string | null) =>
      enter(ctx, secretOf((await createPageLink(ctx, boss)).link), replaces);
    const first = await start(null);
    const { me, token } = await exchangeWebSession(ctx, first.cookie);
    expect(me.principal.id).toBe(boss.principalId);
    expect(token).toMatch(/^obw_/);
    expect(await lastEvent()).toMatchObject({ action: 'invite.use', detail: { kind: 'page' } });
    const { link } = await createPageLink(ctx, boss);
    const second = await enter(ctx, secretOf(link), first.cookie);
    expect(await code(enter(ctx, secretOf(link), null))).toBe('invite_not_valid');
    expect(await code(exchangeWebSession(ctx, first.cookie))).toBe('unauthorized');
    expect((await exchangeWebSession(ctx, second.cookie)).me.principal.id).toBe(boss.principalId);
  });
});

describe('the link of onebrain page', () => {
  const PERSONS = 'Only a machine that a person connected can open their page';
  /** A machine of `who`, as the server knows it when its key asks. */
  const machineOf = async (who: Caller, name = 'pc') => {
    const { key, agentId } = await deviceFor(ctx, who, name);
    return { key, agentId, caller: await authenticateAgentKey(ctx, key, null, 'cli') };
  };
  const linkOf = async (caller: Caller) => {
    const { url } = await createDecideLink(ctx, caller);
    return url.split('/').at(-1) as string;
  };
  const start = async (caller: Caller, replaces: string | null = null) =>
    (await enterDecide(ctx, await linkOf(caller), replaces)).started?.cookie as string;
  const revoke = async (key: string) =>
    revokeDevice(ctx, await authenticateAgentKey(ctx, key, null, 'cli'));
  const refusal = (run: Promise<unknown>) =>
    run.then(
      () => 'ok',
      (error) => [error.code, error.message],
    );

  it('is for the person of the machine that asks, once, for 15 minutes, and the log names the machine', async () => {
    const { caller, agentId } = await machineOf(ed, 'desk');
    const { url, expiresAt } = await createDecideLink(ctx, caller);
    expect(url).toMatch(/^https:\/\/brain\.test\/admin\/enter\/decide\/[A-Za-z0-9_-]{43}$/);
    const minutes = (Date.parse(expiresAt) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(14.9);
    expect(minutes).toBeLessThanOrEqual(15);
    const secret = url.split('/').at(-1) as string;
    expect(await lastEvent(secret)).toMatchObject({
      action: 'invite.create',
      actor: agentId,
      detail: { kind: 'decide', principalId: ed.principalId },
    });
    const { workspace, started } = await enterDecide(ctx, secret, null);
    expect(workspace).toBe('kenso');
    expect(await lastEvent(secret)).toMatchObject({
      action: 'invite.use',
      actor: ed.principalId,
      detail: { kind: 'decide', machineId: agentId },
    });
    expect(await refusal(enterDecide(ctx, secret, null))).toEqual([
      'invite_not_valid',
      'This link does not work any more. Run onebrain page again for a new one.',
    ]);
    const session = await decideSession(ctx, started?.cookie as string);
    expect([session?.me.principal.id, session?.machineId]).toEqual([ed.principalId, agentId]);
    // The log holds the id alone, and whoever reads it gets the name.
    const { data } = await listAudit(ctx, boss, { action: 'invite.use', limit: 1 });
    expect(data[0]?.machine).toEqual({ id: agentId, displayName: caller.displayName });
    const made = await listAudit(ctx, boss, { action: 'invite.create', limit: 1 });
    expect(made.data[0]).toMatchObject({ actor: { displayName: caller.displayName } });
    expect(made.data[0]).not.toHaveProperty('machine');
  });

  it('is refused to a team agent, also one that a person looks after', async () => {
    const team = await createAgent(ctx, boss, { name: 'release-bot' });
    const { key } = await createKey(ctx, boss, { agentId: team.id });
    const bot = await authenticateAgentKey(ctx, key, null, 'cli');
    expect(await refusal(createDecideLink(ctx, bot))).toEqual(['forbidden', PERSONS]);
    await sql`update principals set person_principal_id = ${ed.principalId} where id = ${team.id}`;
    expect(await refusal(createDecideLink(ctx, bot))).toEqual(['forbidden', PERSONS]);
  });

  it("is refused to an app's key, and to a person without a machine", async () => {
    const { caller } = await machineOf(ed, 'app');
    expect(await code(createDecideLink(ctx, caller))).toBe('ok');
    await sql`
      with app as (insert into oauth_clients (client_id, name, redirect_uris)
                   values ('app-1', 'An app', '{http://127.0.0.1/}') returning id)
      insert into oauth_refresh_tokens (agent_key, client, token_hash, expires_at)
      select k.id, app.id, 'hash-1', now() + interval '60 days' from agent_keys k, app
       where k.key_id = ${caller.keyId as string}`;
    expect(await refusal(createDecideLink(ctx, caller))).toEqual(['forbidden', PERSONS]);
    for (const person of [ed, boss, { ...boss, via: 'cli' }]) {
      expect(await refusal(createDecideLink(ctx, person))).toEqual([
        'forbidden',
        'Only a device key can ask this',
      ]);
    }
  });

  it('is refused to a paused key, one that may not write, and one of a single folder', async () => {
    const { caller } = await machineOf(ed, 'held');
    const paused = { ...caller, keyPausedAt: new Date().toISOString() };
    expect(await code(createDecideLink(ctx, paused))).toBe('key_paused');
    // Paused since it signed in: the database looks again.
    await sql`update agent_keys set paused_at = now() where key_id = ${caller.keyId as string}`;
    expect(await refusal(createDecideLink(ctx, caller))).toEqual(['forbidden', PERSONS]);
    const { agentId } = await machineOf(ed, 'limited');
    const limited = async (limits: object) => {
      const { key } = await createKey(ctx, ed, { agentId, ...limits });
      return createDecideLink(ctx, await authenticateAgentKey(ctx, key, null, 'cli'));
    };
    expect(await code(limited({ scopes: ['read', 'remember'] }))).toBe('insufficient_scope');
    expect(await code(limited({ scopes: ['write'] }))).toBe('insufficient_scope');
    expect(await refusal(limited({ pathPrefix: 'team' }))).toEqual(['forbidden', PERSONS]);
    expect(await code(limited({}))).toBe('ok');
  });

  it('starts a session that no reader of a whole session takes, whoever its person is', async () => {
    const { caller } = await machineOf(boss, 'admins');
    const cookie = await start(caller);
    expect(await code(exchangeWebSession(ctx, cookie))).toBe('unauthorized');
    const hash = hashWebSecret(cookie);
    // The image before this one calls these two, with the files of its own release after a
    // rollback: those compare the subject, and know no machine.
    expect(await sql`select * from web_session_exchange(${hash}, 'b1')`).toHaveLength(0);
    expect(await sql`select * from web_session_exchange(${hash}, 'b2', false)`).toHaveLength(0);
    const [row] = await sql`
      select s.subject = p.subject as same from web_sessions s
        join principals p on p.id = s.principal_id where s.token_hash = ${hash}`;
    expect(row?.same).toBe(false);
    // An admin is an editor in it, so whatever asks for an admin refuses.
    const { me } = (await decideSession(ctx, cookie)) ?? {};
    expect(me?.workspaces.map(({ slug, role }) => [slug, role])).toEqual([['kenso', 'editor']]);
    // And a whole session is none of these.
    const whole = await enter(ctx, secretOf((await createPageLink(ctx, boss)).link), null);
    expect(await decideSession(ctx, whole.cookie)).toBeNull();
    expect(await decideSession(ctx, 'nonsense')).toBeNull();
  });

  it('opens the one team its machine is in', async () => {
    const { caller } = await machineOf(ed, 'one-team');
    const [other] = await sql`
      insert into workspaces (organization_id, slug, name)
      select organization_id, 'other', 'Other' from workspaces where slug = 'kenso' returning id`;
    await sql`insert into workspace_members (workspace_id, principal_id, role)
              values (${other?.id}, ${ed.principalId}, 'admin')`;
    const session = await decideSession(ctx, await start(caller));
    expect(session?.me.workspaces.map(({ slug }) => slug)).toEqual(['kenso']);
    await sql`delete from workspaces where id = ${other?.id}`;
  });

  it('ends no whole session in the browser: its own person keeps it, and somebody else’s is refused', async () => {
    const whole = async () =>
      (await enter(ctx, secretOf((await createPageLink(ctx, boss)).link), null)).cookie;
    const [mine, theirs] = [await whole(), await whole()];
    const { caller } = await machineOf(boss, 'kept');
    expect((await enterDecide(ctx, await linkOf(caller), mine)).started).toBeNull();
    expect(await code(exchangeWebSession(ctx, mine))).toBe('ok');
    // Somebody else's link: the browser holds one cookie, so a session of theirs would take its place.
    const link = await linkOf((await machineOf(ed, 'shared')).caller);
    expect(await refusal(enterDecide(ctx, link, theirs))).toEqual([
      'conflict',
      'Someone else is signed in to One Brain in this browser. Sign out on the admin page first, or open the link in another browser. It still works.',
    ]);
    expect(await code(exchangeWebSession(ctx, theirs))).toBe('ok');
    // The link does still work, also in that browser once the other person signed out.
    await revokeWebSession(ctx, theirs);
    const cookie = (await enterDecide(ctx, link, theirs)).started?.cookie as string;
    expect((await decideSession(ctx, cookie))?.me.principal.id).toBe(ed.principalId);
    // One of its own kind is replaced, as any session is.
    const next = await start(caller, cookie);
    expect(await decideSession(ctx, cookie)).toBeNull();
    expect(await decideSession(ctx, next)).not.toBeNull();
  });

  it('ends only its own kind past 20 of them, and a whole one ends none of these', async () => {
    const { principalId } = await addMember(ctx, boss, { email: 'zoe@test', role: 'admin' });
    onTestFinished(() => removeMember(ctx, boss, { principalId })); // a later test has one admin
    const zoe = { ...boss, principalId, actsAs: principalId };
    const whole = async () =>
      (await enter(ctx, secretOf((await createPageLink(ctx, zoe)).link), null)).cookie;
    const mine = await whole();
    const { caller } = await machineOf(zoe, 'busy');
    const first = await start(caller);
    const second = await start(caller);
    for (let n = 2; n < 20; n += 1) await start(caller);
    expect(await decideSession(ctx, first)).not.toBeNull(); // 20: all live
    const last = await start(caller); // the 21st
    expect(await decideSession(ctx, first)).toBeNull();
    expect(await code(exchangeWebSession(ctx, mine))).toBe('ok');
    await whole();
    expect(await code(exchangeWebSession(ctx, mine))).toBe('ok');
    for (const kept of [second, last]) expect(await decideSession(ctx, kept)).not.toBeNull();
  });

  it("ends with the machine's key, however that ends, and so does a link nobody opened", async () => {
    const ends: [string, (machine: { key: string; agentId: string }) => Promise<unknown>][] = [
      ['disconnect', ({ key }) => revoke(key)],
      ['Revoke', ({ key, agentId }) => revokeKey(ctx, boss, { agentId, keyId: key.slice(3, 15) })],
      [
        'its last day',
        ({ agentId }) =>
          sql`update agent_keys set expires_at = now() where agent_principal_id = ${agentId}`,
      ],
      [
        'a pause',
        ({ agentId }) =>
          sql`update agent_keys set paused_at = now() where agent_principal_id = ${agentId}`,
      ],
    ];
    for (const [how, end] of ends) {
      const machine = await machineOf(ed, how);
      const other = await start((await machineOf(ed, 'other')).caller);
      const [cookie, open] = [await start(machine.caller), await linkOf(machine.caller)];
      await end(machine);
      expect([how, await decideSession(ctx, cookie)]).toEqual([how, null]);
      expect([how, await code(enterDecide(ctx, open, null))]).toEqual([how, 'invite_not_valid']);
      expect(await decideSession(ctx, other)).not.toBeNull();
    }
  });

  it('ends after its 15 minutes, by sign-out, with an issuer, and with the membership', async () => {
    const { principalId } = await addMember(ctx, boss, { email: 'mia@test', role: 'viewer' });
    const mia = { ...ed, principalId, actsAs: principalId, role: 'viewer' as const };
    const { caller } = await machineOf(mia);
    const late = await linkOf(caller);
    await sql`update invites set expires_at = now() where secret_hash = ${hashWebSecret(late)}`;
    expect(await code(enterDecide(ctx, late, null))).toBe('invite_not_valid');

    const out = await start(caller);
    await revokeWebSession(ctx, out);
    expect(await decideSession(ctx, out)).toBeNull();

    const [cookie, open] = [await start(caller), await linkOf(caller)];
    expect((await decideSession(ctx, cookie))?.me.workspaces[0]?.role).toBe('viewer');
    expect(await decideSession(withIssuer, cookie)).toBeNull();
    expect(await code(enterDecide(withIssuer, open, null))).toBe('not_found');
    expect(await code(createDecideLink(withIssuer, caller))).toBe('not_found');
    await removeMember(ctx, boss, { principalId });
    expect(await decideSession(ctx, cookie)).toBeNull();
    expect(await code(enterDecide(ctx, open, null))).toBe('invite_not_valid');
    // Added again: neither comes back.
    await addMember(ctx, boss, { email: 'mia@test', role: 'viewer' });
    expect(await decideSession(ctx, cookie)).toBeNull();
    expect(await code(enterDecide(ctx, open, null))).toBe('invite_not_valid');
  });

  it('is not the link of an admin, and that one is not it', async () => {
    const { caller } = await machineOf(boss, 'kinds');
    const page = secretOf((await createPageLink(ctx, boss)).link);
    const own = await linkOf(caller);
    expect(await code(enter(ctx, own, null))).toBe('invite_not_valid');
    expect(await code(enterDecide(ctx, page, null))).toBe('invite_not_valid');
    expect(await code(join(ctx, { secret: own, machine: 'mac' }))).toBe('invite_not_valid');
    expect(await code(enterDecide(ctx, own, null))).toBe('ok'); // no try used it up
  });
});

describe('a device', () => {
  it('is made for a person, never for an agent, and reads and revokes itself', async () => {
    expect(await code(deviceFor(ctx, agent, 'mac'))).toBe('forbidden');
    const { key, agentId } = await deviceFor(ctx, { ...ed, displayName: 'ed', via: 'cli' }, 'pc');
    expect(await lastEvent(key.slice(16))).toMatchObject({ action: 'device.create' });
    const device = await authenticateAgentKey(ctx, key, null, 'rest');
    expect(await getDevice(ctx, device)).toEqual({
      workspace: 'kenso',
      agent: { id: agentId, name: 'ed@pc' },
      person: { name: 'ed' },
    });
    expect(await code(getDevice(ctx, ed))).toBe('forbidden');
    expect(await code(revokeDevice(ctx, ed))).toBe('forbidden');
    // A paused key may still end itself.
    await revokeDevice(ctx, { ...device, keyPausedAt: new Date().toISOString() });
    expect(await lastEvent()).toMatchObject({ action: 'key.revoke', actor: agentId });
    expect(await code(authenticateAgentKey(ctx, key, null, 'rest'))).toBe('unauthorized');
  });
});

describe('with an issuer', () => {
  it('makes and takes no link, and still gives a person a device key', async () => {
    const connect = secretOf((await createInvite(ctx, boss, { principalId: ed.principalId })).link);
    const page = secretOf((await createPageLink(ctx, boss)).link);
    for (const refused of [
      createInvite(withIssuer, boss, { principalId: ed.principalId }),
      createPageLink(withIssuer, boss),
      join(withIssuer, { secret: connect, machine: 'mac' }),
      enter(withIssuer, page, null),
    ]) {
      expect(await code(refused)).toBe('not_found');
    }
    expect(await code(deviceFor(withIssuer, ed, 'mac'))).toBe('ok');
  });

  it('refuses a session a page link started, and its bearers, as one that ended', async () => {
    const { cookie } = await enter(ctx, secretOf((await createPageLink(ctx, boss)).link), null);
    const { token } = await exchangeWebSession(ctx, cookie);
    const rows = () => sql`
      select s.last_used_at, c.id from web_sessions s
        join web_session_credentials c on c.session_id = s.id
       where s.token_hash = ${hashWebSecret(cookie)}`;
    const before = await rows();
    const refusal = (run: Promise<unknown>) => run.then(String, String);
    const [noSession, noBearer] = [
      await refusal(exchangeWebSession(withIssuer, newWebSecret())),
      await refusal(personOfWebCredential(withIssuer, `obw_${newWebSecret()}`)),
    ];
    expect(noSession).toContain('no session');
    expect(await refusal(exchangeWebSession(withIssuer, cookie))).toBe(noSession);
    expect(await refusal(personOfWebCredential(withIssuer, token))).toBe(noBearer);
    expect(await rows()).toEqual(before); // refused before anything changed
    // The issuer is what ends it: the same two still work on a server without one.
    expect(await personOfWebCredential(ctx, token)).toBe(boss.principalId);
    expect(await code(exchangeWebSession(ctx, cookie))).toBe('ok');
  });
});

describe("the server's own command", () => {
  const make = (email: string, kind: 'connect' | 'page', over = {}) =>
    inviteLink({ databaseUrl: database.url, env, workspace: 'kenso', email, kind, ...over });

  it('makes both links for a person of the workspace, a page link for an admin only', async () => {
    const connect = await make(' Ed@test ', 'connect');
    expect(await lastEvent(secretOf(connect))).toMatchObject({
      action: 'invite.create',
      detail: { kind: 'connect', by: 'server' },
    });
    const [row] = await sql`select created_by from invites order by created_at desc limit 1`;
    expect(row?.created_by).toBeNull();
    expect((await join(ctx, { secret: secretOf(connect), machine: 'cmd' })).person.name).toBe('ed');
    expect(await code(enter(ctx, secretOf(await make('boss@test', 'page')), null))).toBe('ok');
    await expect(make('ed@test', 'page')).rejects.toThrow(/admin/);
    // Letter for letter: the command goes by this sentence, and the page for a new machine has it.
    await expect(make('nobody@test', 'connect')).rejects.toThrow(
      /^No member of that workspace has this email$/,
    );
    const issuer = { env: { ...env, OIDC_ISSUER: 'https://issuer.test/' } };
    await expect(make('ed@test', 'connect', issuer)).rejects.toThrow(/OIDC_ISSUER/);
  });

  it('makes a page link for the one admin, and names them all when there are several', async () => {
    const page = (email?: string) =>
      inviteLink({ databaseUrl: database.url, env, workspace: 'kenso', email, kind: 'page' });
    const one = await enter(ctx, secretOf(await page()), null);
    expect((await exchangeWebSession(ctx, one.cookie)).me.principal.id).toBe(boss.principalId);
    // An address may hold what a shell reads as its own: it is a value all the way down.
    const odd = 'r&d`id`@test';
    const { principalId } = await addMember(ctx, boss, { email: odd, role: 'admin' });
    await expect(page()).rejects.toThrow(
      `There are several admins. Name one with --email: boss@test, ${odd}`,
    );
    const theirs = await enter(ctx, secretOf(await page(odd)), null);
    expect((await exchangeWebSession(ctx, theirs.cookie)).me.principal.id).toBe(principalId);
    await removeMember(ctx, boss, { principalId });
    expect(await page()).toContain('/admin/enter/');
  });

  it('says of a workspace that has no admin left that it has none, when the link names nobody', async () => {
    const page = (email?: string) =>
      inviteLink({ databaseUrl: database.url, env, workspace: 'kenso', email, kind: 'page' }).then(
        () => 'a link',
        (error: Error) => error.message,
      );
    expect(await page()).toBe('a link');
    // Its one admin is an editor now, as after a change in the database itself: nobody opens the
    // admin page, and the sentence is about the workspace, which is there.
    const whose = sql`principal_id = ${boss.principalId}`;
    await sql`update workspace_members set role = 'editor' where ${whose}`;
    onTestFinished(async () => {
      await sql`update workspace_members set role = 'admin' where ${whose}`;
    });
    expect(await page()).toBe('That workspace has no admin');
    // Named, the same person gets the answer for one who is no admin.
    expect(await page('boss@test')).toBe('No admin of that workspace has this email');
  });

  it('says of a workspace that is not there that it is not there, and not that a person is no member', async () => {
    const GONE = 'That workspace is not on this server, or was deleted';
    const said = (link: Promise<string>) =>
      link.then(
        () => 'a link',
        (error: Error) => error.message,
      );
    /** Each kind of link, for people who are a member and an admin of `kenso`, and for its one admin. */
    const links = (workspace: string) => [
      make('ed@test', 'connect', { workspace }),
      make('boss@test', 'page', { workspace }),
      inviteLink({ databaseUrl: database.url, env, workspace, kind: 'page' }),
    ];
    expect(await Promise.all(links('kenso').map(said))).toEqual(['a link', 'a link', 'a link']);
    // A name that no workspace of this server has.
    expect(await Promise.all(links('none').map(said))).toEqual([GONE, GONE, GONE]);
    // And one that was deleted since: its people are still there, and none of them gets a link.
    await sql`update workspaces set delete_requested_at = now() where slug = 'kenso'`;
    onTestFinished(async () => {
      await sql`update workspaces set delete_requested_at = null where slug = 'kenso'`;
    });
    expect(await Promise.all(links('kenso').map(said))).toEqual([GONE, GONE, GONE]);
  });

  it('tells the person who runs it what is wrong in one line', () => {
    const script = fileURLToPath(new URL('../../src/invite-link.ts', import.meta.url));
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [script, '--workspace=kenso', ...args], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, DATABASE_URL: database.url, PUBLIC_URL: URL_BASE },
      });
    const refused = run('--kind=page', '--email=ed@test');
    expect([refused.status, refused.stdout, refused.stderr]).toEqual([
      1,
      '',
      'No admin of that workspace has this email\n',
    ]);
    expect(run('--kind=connect').status).toBe(2);
    const gone = run('--workspace=none', '--kind=connect', '--email=ed@test');
    expect([gone.status, gone.stdout, gone.stderr]).toEqual([
      1,
      '',
      'That workspace is not on this server, or was deleted\n',
    ]);
  });
});

describe('removeMember', () => {
  it('leaves no live key behind when the person joins at the same moment', async () => {
    for (let n = 0; n < 5; n += 1) {
      const { principalId } = await addMember(ctx, boss, { email: `r${n}@test`, role: 'editor' });
      const secret = secretOf((await createInvite(ctx, boss, { principalId })).link);
      const [joined] = await Promise.allSettled([
        join(ctx, { secret, machine: 'mac' }),
        removeMember(ctx, boss, { principalId }),
      ]);
      if (joined.status === 'rejected') expect(joined.reason.code).toBe('invite_not_valid');
      const live = await sql`
        select 1 from agent_keys k join principals a on a.id = k.agent_principal_id
         where a.owner_principal_id = ${principalId} and k.revoked_at is null`;
      expect(live).toHaveLength(0);
    }
  });

  it('ends the device keys, the open links and the web sessions at once', async () => {
    const added = await addMember(ctx, boss, { email: 'lee@test', role: 'admin' });
    const lee = { ...boss, principalId: added.principalId, actsAs: added.principalId };
    const link = async () => secretOf((await createInvite(ctx, boss, lee)).link);
    const { key } = await join(ctx, { secret: await link(), machine: 'mac' });
    const open = await link();
    const page = secretOf((await createPageLink(ctx, lee)).link);
    const session = await enter(ctx, secretOf((await createPageLink(ctx, lee)).link), null);
    const { token } = await exchangeWebSession(ctx, session.cookie);
    await removeMember(ctx, boss, { principalId: lee.principalId });
    expect(await code(authenticateAgentKey(ctx, key, null, 'rest'))).toBe('unauthorized');
    expect(await code(exchangeWebSession(ctx, session.cookie))).toBe('unauthorized');
    expect(await code(personOfWebCredential(ctx, token))).toBe('unauthorized');
    // Added again within the 7 days: no old link comes back to life.
    await addMember(ctx, boss, { email: 'lee@test', role: 'admin' });
    expect(await code(join(ctx, { secret: open, machine: 'mac' }))).toBe('invite_not_valid');
    expect(await code(enter(ctx, page, null))).toBe('invite_not_valid');
  });
});
