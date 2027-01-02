// S-tier task 114: the loop applies no write an agent queued once that agent's keys are revoked
// or paused (proposer_may_write, 292-stier-proposer-may-write.sql). A write whose proposer can no
// longer write it (its keys revoked, expired or paused, its owner removed or made a viewer, the
// agent deleted) is dropped and logged, not left pending: nothing waits for an admin (task 196).
// Each test makes its own top-level folder, so no test depends on another's rows.

import { type Caller, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgent, deleteAgent } from '../../src/agents/agents.ts';
import { authenticateAgentKey, createKey, resumeKey, revokeKey } from '../../src/agents/keys.ts';
import { getFile } from '../../src/files/get.ts';
import { removeMember, updateMember } from '../../src/identity/members.ts';
import { mayApplyLegacy } from '../../src/loop/gates/legacy-apply.ts';
import { settleDeferred } from '../../src/loop/tick/settle-deferred.ts';
import { testCaller } from '../helpers.ts';
import { storeProposal } from '../improvements/fixture.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';
import { addFile, addRestrictedFolder } from './propose-helpers.ts';

const BODY = '# Pricing\nThe plan costs 30 dollars a month.\n';
const NEW_BODY = '# Pricing\nThe plan costs 25 dollars a month.\n';
/** A SKILL.md; a skill's name is unique in the workspace, so each test names its own. */
const skillMd = (name: string, line: string) =>
  `---\nname: ${name}\ndescription: Use when a contract renews.\nlicense: MIT\n---\n# Renewals\n${line}\n`;

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
});
afterAll(() => fx?.close());

let serial = 0;
/** A new top-level folder (admins only) with a file at version 1 the admin wrote. `policy` direct by default. */
const place = async (policy: 'direct' | 'review' = 'direct') => {
  const name = `ops-${++serial}`;
  const folderId = await addRestrictedFolder(fx, name);
  const path = `${name}/pricing.md`;
  await addFile(fx, path, BODY, fx.asAdmin);
  await fx.sql`update nodes set write_policy = ${policy} where id = ${folderId}`;
  return { folderId, folder: name, path };
};
/** A new key of the agent, made by the person who owns it and signed in as the API signs it in. */
const mint = async (
  agentId: string,
  options: { scopes?: ('read' | 'write' | 'remember')[]; pathPrefix?: string; by?: Caller } = {},
) => {
  const made = await createKey(fx.ctx, options.by ?? fx.asAdmin, {
    agentId,
    ...(options.scopes ? { scopes: options.scopes } : {}),
    ...(options.pathPrefix ? { pathPrefix: options.pathPrefix } : {}),
  });
  return { keyId: made.keyId, caller: await authenticateAgentKey(fx.ctx, made.key, null, 'rest') };
};
/** An agent `owner` owns (the admin by default), with one key that may write. */
const agentWithKey = async (owner: Caller = fx.asAdmin) => {
  const agent = await createAgent(fx.ctx, owner, {
    name: `bot-${++serial}`,
    owner: owner.email as string,
  });
  return { agentId: agent.id, ...(await mint(agent.id, { by: owner })) };
};
/** A new admin of kenso, so a test may remove or demote them and leave the fixture's people be. */
const newAdmin = async () => {
  const email = `owner-${++serial}@test`;
  const { id } = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', ${email}, ${email}, ${fx.kenso}) returning id`);
  await fx.sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${id}, 'admin')`;
  const caller = testCaller({
    principalId: id,
    actsAs: id,
    displayName: email,
    email,
    workspaceId: fx.kenso,
    workspaceSlug: 'kenso',
    role: 'admin',
  });
  return { id, caller };
};
/** Moves a row past settleDeferred's two minutes for a row no gate has stamped. */
const aged = async (id: string) => {
  await fx.sql`update improvements set created_at = created_at - interval '3 minutes' where id = ${id}`;
  return id;
};
/** A stored proposal: an agent's propose: true, a person's MCP write, a write to a skill (DEV-32642 ended all three). */
const proposed = async (
  caller: Caller,
  path: string,
  body = NEW_BODY,
  propose = true,
  baseVersion = 1,
) => {
  const out = await storeProposal(fx.ctx, caller, {
    path,
    body,
    baseVersion,
    ...(propose ? { propose } : {}),
  });
  return aged(out.improvement.id);
};
const row = (id: string) =>
  fx.one<{
    status: string;
    asked_by: string | null;
    gated_at: Date | null;
    drop_reason: string | null;
  }>(sql`select status, asked_by, gated_at, drop_reason from improvements where id = ${id}`);
/** Whether the file a proposal is about is still in the tree. */
const fileLive = async (id: string) =>
  (
    await fx.one<{ live: boolean }>(sql`
      select n.deleted_at is null as live from improvements i
      join nodes n on n.id = i.node_id where i.id = ${id}`)
  ).live;
/** The reasons of the loop's drop events for one improvement. */
const drops = async (id: string) =>
  (
    await fx.admin.execute<{ reason: string }>(sql`
      select detail->>'reason' as reason from audit_events
       where action = 'loop.drop' and resource_id = ${id}`)
  ).map((event) => event.reason);
const version = async (path: string) => (await getFile(fx.ctx, fx.asAdmin, { path })).version;
const settle = async () => settleDeferred(fx.deps, await fx.state());
const hook = (id: string) =>
  withLoop(fx.deps.db, fx.kenso, (tx) => mayApplyLegacy(tx, fx.deps, id));
const pause = (keyId: string) =>
  fx.sql`update agent_keys set paused_at = now(), pause_reason = 'large_deletions' where key_id = ${keyId}`;
const dropped = { status: 'dropped', drop_reason: 'writers' };

describe('a write an agent queued', () => {
  it("applies a live key's propose: true write as before", async () => {
    const bot = await agentWithKey();
    const at = await place();
    const id = await proposed(bot.caller, at.path);
    expect(await row(id)).toMatchObject({ status: 'pending', asked_by: null });
    expect(await hook(id)).toBe(true);
    expect(await settle()).toBe(1);
    expect((await row(id)).status).toBe('accepted');
    expect(await version(at.path)).toBe(2);
  });

  it('is dropped and logged, never applied, once its key is revoked with no supersede', async () => {
    const bot = await agentWithKey();
    const at = await place();
    const id = await proposed(bot.caller, at.path);
    // A key revoked and nothing superseded: a propose that raced the revoke ends the same way.
    await fx.sql`update agent_keys set revoked_at = now() where key_id = ${bot.keyId}`;
    expect(await hook(id)).toBe(false);
    expect(await settle()).toBe(1);
    expect(await row(id)).toMatchObject(dropped);
    expect(await drops(id)).toEqual(['writers']);
    expect(await version(at.path)).toBe(1);
  });

  it('counts no key that expired or may only read: dropped', async () => {
    const bot = await agentWithKey();
    const reader = await mint(bot.agentId, { scopes: ['read'] });
    const at = await place();
    const id = await proposed(bot.caller, at.path);
    await fx.sql`update agent_keys set expires_at = now() - interval '1 minute' where key_id = ${bot.keyId}`;
    expect(reader.keyId).not.toBe(bot.keyId);
    expect(await hook(id)).toBe(false);
    expect(await settle()).toBe(1);
    expect(await row(id)).toMatchObject(dropped);
    expect(await version(at.path)).toBe(1);
  });

  it('counts no key limited to another folder: dropped', async () => {
    const bot = await agentWithKey();
    const at = await place();
    const elsewhere = await place();
    await mint(bot.agentId, { scopes: ['write'], pathPrefix: elsewhere.folder });
    const id = await proposed(bot.caller, at.path);
    await fx.sql`update agent_keys set revoked_at = now() where key_id = ${bot.keyId}`;
    expect(await settle()).toBe(1);
    expect(await row(id)).toMatchObject(dropped);
    expect(await version(at.path)).toBe(1);
  });

  it('is dropped once its owner is removed, and a new key after a re-add does not bring it back', async () => {
    const owner = await newAdmin();
    const bot = await agentWithKey(owner.caller);
    const at = await place();
    const id = await proposed(bot.caller, at.path);
    await removeMember(fx.ctx, fx.asAdmin, { principalId: owner.id });
    expect(await settle()).toBe(1);
    expect(await row(id)).toMatchObject(dropped);
    expect(await version(at.path)).toBe(1);

    await fx.sql`
      insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${owner.id}, 'admin')`;
    await mint(bot.agentId, { by: owner.caller });
    expect(await settle()).toBe(0);
    expect((await row(id)).status).toBe('dropped');
    expect(await version(at.path)).toBe(1);
  });

  it('is dropped once its owner may only read, with the key still live', async () => {
    const owner = await newAdmin();
    const bot = await agentWithKey(owner.caller);
    const at = await place();
    const id = await proposed(bot.caller, at.path);
    await updateMember(fx.ctx, fx.asAdmin, { principalId: owner.id, role: 'viewer' });
    expect(await settle()).toBe(1);
    expect(await row(id)).toMatchObject(dropped);
    expect(await version(at.path)).toBe(1);
  });

  it('is dropped once its agent is deleted', async () => {
    const bot = await agentWithKey();
    const at = await place();
    const id = await proposed(bot.caller, at.path);
    await deleteAgent(fx.ctx, fx.asAdmin, { id: bot.agentId });
    expect(await settle()).toBe(1);
    expect(await row(id)).toMatchObject(dropped);
    expect(await version(at.path)).toBe(1);
  });

  it('removes the empty file of a new file it drops', async () => {
    const bot = await agentWithKey();
    const at = await place();
    const id = await proposed(bot.caller, `${at.folder}/new.md`, BODY, true, 0);
    expect(await fileLive(id)).toBe(true);
    await fx.sql`update agent_keys set revoked_at = now() where key_id = ${bot.keyId}`;
    expect(await settle()).toBe(1);
    expect(await row(id)).toMatchObject(dropped);
    expect(await fileLive(id)).toBe(false);
  });

  it('is dropped once its key is paused, with no model call, and a resume does not bring it back', async () => {
    const bot = await agentWithKey();
    const spare = await mint(bot.agentId);
    const at = await place();
    const id = await proposed(bot.caller, at.path);
    const top = `tools-${++serial}`; // no policy: the agent's write to a skill waits deferred
    const name = `renewals-${serial}`;
    await addFile(fx, `${top}/${name}/SKILL.md`, skillMd(name, 'Call first.'), fx.asAdmin);
    const skill = await proposed(
      bot.caller,
      `${top}/${name}/SKILL.md`,
      skillMd(name, 'Email first.'),
      false,
    );
    expect((await row(skill)).status).toBe('deferred');
    await pause(bot.keyId);
    // A pause does not supersede: revoking the agent's other key leaves the paused one, which an
    // admin can resume.
    await revokeKey(fx.ctx, fx.asAdmin, { agentId: bot.agentId, keyId: spare.keyId });
    expect(await row(id)).toMatchObject({ status: 'pending' });
    const calls = fx.provider.calls.length;
    expect(await hook(id)).toBe(false);
    expect(await hook(skill)).toBe(false);
    expect(await settle()).toBe(2);
    expect(fx.provider.calls).toHaveLength(calls); // the skill check was not paid for
    expect(await row(id)).toMatchObject(dropped);
    expect(await row(skill)).toMatchObject(dropped);
    expect(await drops(id)).toEqual(['writers']);
    expect(await version(at.path)).toBe(1);

    await resumeKey(fx.ctx, fx.asAdmin, { agentId: bot.agentId, keyId: bot.keyId });
    expect(await settle()).toBe(0);
    expect((await row(id)).status).toBe('dropped');
    expect(await version(at.path)).toBe(1);
  });

  it("drops a gone agent's write to a skill with no skill check paid for", async () => {
    const bot = await agentWithKey();
    const top = `tools-${++serial}`;
    const name = `renewals-${serial}`;
    await addFile(fx, `${top}/${name}/SKILL.md`, skillMd(name, 'Call first.'), fx.asAdmin);
    const skill = await proposed(
      bot.caller,
      `${top}/${name}/SKILL.md`,
      skillMd(name, 'Email first.'),
      false,
    );
    await fx.sql`update agent_keys set revoked_at = now() where key_id = ${bot.keyId}`;
    const calls = fx.provider.calls.length;
    expect(await settle()).toBe(1);
    expect(fx.provider.calls).toHaveLength(calls);
    expect(await row(skill)).toMatchObject(dropped);
  });
});

describe('292-stier-proposer-may-write.sql', () => {
  it("grants the loop's check and empty-file removal to the loop only, the revoke's supersede to the app only", async () => {
    const rows = await fx.admin.execute<Record<string, boolean | string>>(sql`
      select p.proname as name, p.prosecdef as definer,
             has_function_privilege('public', p.oid, 'execute') as public,
             has_function_privilege('onebrain_app', p.oid, 'execute') as app,
             has_function_privilege('onebrain_worker', p.oid, 'execute') as worker,
             has_function_privilege('onebrain_loop', p.oid, 'execute') as loop
        from pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and p.proname in ('agent_write_key', 'proposer_may_write', 'remove_dropped_empty_file',
                           'supersede_keyless_proposals')
       order by p.proname`);
    const only = (name: string, app: boolean, loop: boolean) => ({
      name,
      definer: true,
      public: false,
      app,
      worker: false,
      loop,
    });
    expect(rows).toEqual([
      only('agent_write_key', false, false),
      only('proposer_may_write', false, true),
      only('remove_dropped_empty_file', false, true),
      only('supersede_keyless_proposals', true, false),
    ]);
  });
});

describe('revokeKey', () => {
  it('supersedes the open writes of an agent it leaves with no key, and no one else', async () => {
    const bot = await agentWithKey();
    const at = await place();
    const id = await proposed(bot.caller, at.path);
    const top = `tools-${++serial}`;
    const name = `renewals-${serial}`;
    await addFile(fx, `${top}/${name}/SKILL.md`, skillMd(name, 'Call first.'), fx.asAdmin);
    const skill = await proposed(
      bot.caller,
      `${top}/${name}/SKILL.md`,
      skillMd(name, 'Email first.'),
      false,
    );
    // A person's MCP write on another file: kept pending in a review folder, not an ask.
    const theirs = await place('review');
    const person = await proposed({ ...fx.asAdmin, via: 'mcp' }, theirs.path, NEW_BODY, false);

    await revokeKey(fx.ctx, fx.asAdmin, { agentId: bot.agentId, keyId: bot.keyId });
    expect((await row(id)).status).toBe('superseded');
    expect((await row(skill)).status).toBe('superseded');
    expect((await row(person)).status).toBe('pending');
    const [event] = await fx.admin.execute<{ detail: Record<string, unknown> }>(sql`
      select detail from audit_events where action = 'key.revoke' order by seq desc limit 1`);
    expect(event?.detail).toEqual({ agentId: bot.agentId, superseded: 2 });

    // The person's write is applied as before once its folder is direct; the agent's never.
    await fx.sql`update nodes set write_policy = 'direct' where id = ${theirs.folderId}`;
    expect(await hook(person)).toBe(true);
    expect(await settle()).toBe(1);
    expect((await row(person)).status).toBe('accepted');
    expect(await version(theirs.path)).toBe(2);
    expect(await version(at.path)).toBe(1);
  });

  it('supersedes a write no remaining key may make: a key limited to another folder', async () => {
    const bot = await agentWithKey();
    const at = await place();
    const elsewhere = await place();
    const scoped = await mint(bot.agentId, { scopes: ['write'], pathPrefix: elsewhere.folder });
    const id = await proposed(bot.caller, at.path);
    const there = await proposed(bot.caller, elsewhere.path);

    await revokeKey(fx.ctx, fx.asAdmin, { agentId: bot.agentId, keyId: bot.keyId });
    expect((await row(id)).status).toBe('superseded');
    expect((await row(there)).status).toBe('pending'); // the scoped key may still write it
    expect(scoped.keyId).not.toBe(bot.keyId);
    expect(await settle()).toBe(1);
    expect((await row(there)).status).toBe('accepted');
    expect(await version(at.path)).toBe(1);
  });

  it('removes the empty file of a new file it supersedes', async () => {
    const bot = await agentWithKey();
    const at = await place();
    const id = await proposed(bot.caller, `${at.folder}/new.md`, BODY, true, 0);
    expect(await fileLive(id)).toBe(true);
    await revokeKey(fx.ctx, fx.asAdmin, { agentId: bot.agentId, keyId: bot.keyId });
    expect((await row(id)).status).toBe('superseded');
    expect(await fileLive(id)).toBe(false);
  });

  it('two revokes at once leave no queued write behind', async () => {
    const bot = await agentWithKey();
    const second = await mint(bot.agentId);
    const at = await place();
    const id = await proposed(bot.caller, at.path);
    // Both revokes run up to their audit event while this holds the audit chain's lock
    // (03-audit.sql), so neither commits before the other has looked for a live key.
    const waiting = async () =>
      (
        await fx.one<{ n: number }>(sql`
          select count(*)::int as n from pg_locks l
           where l.locktype = 'advisory' and not l.granted
             and l.database = (select oid from pg_database where datname = current_database())`)
      ).n;
    let revokes: Promise<unknown> = Promise.resolve();
    await fx.sql.begin(async (t) => {
      await t`select pg_advisory_xact_lock(hashtextextended(${`audit:${fx.kenso}`}, 0))`;
      revokes = Promise.all([
        revokeKey(fx.ctx, fx.asAdmin, { agentId: bot.agentId, keyId: bot.keyId }),
        revokeKey(fx.ctx, fx.asAdmin, { agentId: bot.agentId, keyId: second.keyId }),
      ]);
      const until = Date.now() + 10_000;
      while ((await waiting()) < 2 && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    });
    await revokes;
    expect((await row(id)).status).toBe('superseded');
  });
});
