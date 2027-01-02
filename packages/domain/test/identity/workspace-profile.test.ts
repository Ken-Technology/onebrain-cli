import { type Caller, withPrincipal } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getCaptureConfig } from '../../src/capture/config.ts';
import { getMe, updateMe } from '../../src/identity/me.ts';
import { getWorkspace } from '../../src/identity/workspaces.ts';
import type { Ctx, UserSession } from '../../src/index.ts';
import { updateWorkspace } from '../../src/lifecycle/update.ts';
import { testCaller } from '../helpers.ts';

let database: TestDatabase;
let seed: ReturnType<TestDatabase['connect']>; // superuser: row-level security does not apply
let ctx: Ctx;
const id = {} as Record<
  'org' | 'acmeOrg' | 'kenso' | 'labs' | 'acme' | 'root' | 'ed' | 'bot' | 'ciBot',
  string
>;

async function one(query: SQL): Promise<string> {
  return ((await seed.execute<{ id: string }>(query))[0] as { id: string }).id;
}
const session = (principalId: string, email: string, displayName: string): UserSession => ({
  principalId,
  email,
  displayName,
  requestId: 'test',
  via: 'rest',
});
const rootSession = () => session(id.root, 'root@test', 'Root');
const edSession = () => session(id.ed, 'ed@test', 'Ed');
/** A person in a workspace. */
const member = (
  principalId: string,
  email: string,
  role: 'admin' | 'editor' | 'viewer',
  workspace: 'kenso' | 'acme' = 'kenso',
) =>
  testCaller({
    principalId,
    email,
    displayName: email,
    role,
    workspaceId: id[workspace],
    workspaceSlug: workspace,
  });
/** ed-claude, the agent ed owns: ed's role. */
const agent = () =>
  testCaller({
    principalId: id.bot,
    kind: 'agent',
    displayName: 'ed-claude',
    email: null,
    role: 'editor',
    workspaceId: id.kenso,
    workspaceSlug: 'kenso',
    ownerPrincipalId: id.ed,
    actsAs: id.ed,
  });
/** ci-bot, owned by the workspace: no role. */
const ciBot = () =>
  testCaller({
    principalId: id.ciBot,
    kind: 'agent',
    displayName: 'ci-bot',
    email: null,
    role: null,
    workspaceId: id.kenso,
    workspaceSlug: 'kenso',
    ownerPrincipalId: null,
    actsAs: id.ciBot,
  });
const setFolder = (path: string | null) =>
  seed.execute(sql`update workspaces set capture_folder = ${path} where id = ${id.kenso}`);

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin');
  ctx = { db: database.connect('app'), env: {} } as unknown as Ctx; // onebrain_app
  id.org = await one(sql`insert into organizations (name) values ('Kenso') returning id`);
  id.acmeOrg = await one(sql`
    insert into organizations (name, region) values ('Acme', 'us') returning id`);
  id.kenso = await one(sql`
    insert into workspaces (organization_id, name, slug) values (${id.org}, 'Kenso', 'kenso')
    returning id`);
  id.labs = await one(sql`
    insert into workspaces (organization_id, name, slug) values (${id.org}, 'Labs', 'labs')
    returning id`);
  id.acme = await one(sql`
    insert into workspaces (organization_id, name, slug) values (${id.acmeOrg}, 'Acme', 'acme')
    returning id`);
  // root: owner of the organization Kenso, admin of kenso, editor of labs. ed: editor of kenso, viewer of acme, in
  // no organization.
  id.root = await one(sql`
    insert into principals (kind, email, display_name, subject, current_workspace_id)
    values ('user', 'root@test', 'Root', 'sub-root', ${id.kenso}) returning id`);
  id.ed = await one(sql`
    insert into principals (kind, email, display_name, subject)
    values ('user', 'ed@test', 'Ed', 'sub-ed') returning id`);
  await seed.execute(sql`
    insert into organization_members (organization_id, principal_id, role)
    values (${id.org}, ${id.root}, 'owner')`);
  await seed.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${id.kenso}, ${id.root}, 'admin'), (${id.labs}, ${id.root}, 'editor'),
           (${id.kenso}, ${id.ed}, 'editor'), (${id.acme}, ${id.ed}, 'viewer')`);
  id.bot = await one(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'ed-claude', ${id.kenso}, 'user', ${id.ed}) returning id`);
  id.ciBot = await one(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', 'ci-bot', ${id.kenso}, 'workspace') returning id`);
  // ops: restricted, ed has no grant. captures: open, every member sees it.
  await seed.execute(sql`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id, access, write_policy)
    values (${id.kenso}, 'folder', 'ops', 'ops', ${id.root}, 'restricted', 'inherit'),
           (${id.kenso}, 'folder', 'captures', 'captures', ${id.root}, 'open', 'inherit')`);
});
afterAll(() => database?.drop()); // closes every pool

describe('GET /v1/me', () => {
  it("gives a person's title and time zone, and each workspace's organization and their role there", async () => {
    const me = await getMe(ctx, rootSession());
    expect(me.principal).toEqual({
      id: id.root,
      kind: 'user',
      displayName: 'Root',
      email: 'root@test',
      title: null,
      timezone: null,
    });
    expect(me.workspaces).toEqual([
      {
        id: id.kenso,
        slug: 'kenso',
        name: 'Kenso',
        role: 'admin',
        organizationId: id.org,
        orgRole: 'owner',
      },
      {
        id: id.labs,
        slug: 'labs',
        name: 'Labs',
        role: 'editor',
        organizationId: id.org,
        orgRole: 'owner',
      },
    ]);
  });

  it('gives null as orgRole in an organization the person is not in', async () => {
    const me = await getMe(ctx, edSession());
    expect(me.workspaces).toEqual([
      {
        id: id.acme,
        slug: 'acme',
        name: 'Acme',
        role: 'viewer',
        organizationId: id.acmeOrg,
        orgRole: null,
      },
      {
        id: id.kenso,
        slug: 'kenso',
        name: 'Kenso',
        role: 'editor',
        organizationId: id.org,
        orgRole: null,
      },
    ]);
  });

  it('gives an agent null title, time zone and orgRole', async () => {
    const me = await getMe(ctx, agent());
    expect(me.principal).toMatchObject({ kind: 'agent', title: null, timezone: null });
    expect(me.workspaces).toEqual([
      {
        id: id.kenso,
        slug: 'kenso',
        name: 'Kenso',
        role: 'editor',
        organizationId: id.org,
        orgRole: null,
      },
    ]);
  });
});

describe('PATCH /v1/me', () => {
  it('changes the name, title and time zone, trimmed, with the zone in its canonical spelling', async () => {
    const me = await updateMe(ctx, edSession(), {
      displayName: '  Ed Stone ',
      title: ' Engineer ',
      timezone: 'europe/bucharest',
    });
    expect(me.principal).toMatchObject({
      displayName: 'Ed Stone',
      title: 'Engineer',
      timezone: 'Europe/Bucharest',
    });
  });

  it('leaves a field not sent as it is, and null or blank clears title and time zone', async () => {
    const titled = await updateMe(ctx, edSession(), { title: 'Lead' });
    expect(titled.principal).toMatchObject({
      displayName: 'Ed Stone',
      title: 'Lead',
      timezone: 'Europe/Bucharest',
    });
    const cleared = await updateMe(ctx, edSession(), { title: '  ', timezone: null });
    expect(cleared.principal).toMatchObject({
      displayName: 'Ed Stone',
      title: null,
      timezone: null,
    });
  });

  it('refuses an agent, a blank name and a zone that is not an IANA name, and changes nothing', async () => {
    await expect(updateMe(ctx, agent(), { title: 'Bot' })).rejects.toMatchObject({
      code: 'forbidden',
      message: 'Only a person can do this, not an agent',
    });
    await expect(updateMe(ctx, edSession(), { displayName: '   ' })).rejects.toMatchObject({
      code: 'invalid_request',
      message: 'A name cannot be empty',
    });
    for (const timezone of ['Mars/Olympus', '+02:00']) {
      await expect(updateMe(ctx, edSession(), { timezone })).rejects.toMatchObject({
        code: 'invalid_request',
        message: 'timezone is not an IANA time zone name, such as Europe/Bucharest',
      });
    }
    const [row] = await seed.execute<Record<string, string | null>>(sql`
      select display_name, title, timezone from principals where id = ${id.ed}`);
    expect(row).toEqual({ display_name: 'Ed Stone', title: null, timezone: null });
  });
});

describe('GET /v1/workspaces/{workspace}', () => {
  it('gives the workspace with its region, member count and the caller role', async () => {
    expect(await getWorkspace(ctx, member(id.root, 'root@test', 'admin'))).toEqual({
      id: id.kenso,
      organizationId: id.org,
      name: 'Kenso',
      slug: 'kenso',
      captureFolder: null,
      region: 'eu',
      memberCount: 2,
      role: 'admin',
      transcriptRetentionDays: 180,
      globalPaths: [],
      agentsMayWiden: false,
      agentMessages: false,
      captureSessions: 'person',
      captureQuietMinutes: null,
    });
  });

  it('gives a member who is not in the organization its region, and an agent its role', async () => {
    expect(await getWorkspace(ctx, member(id.ed, 'ed@test', 'viewer', 'acme'))).toMatchObject({
      id: id.acme,
      region: 'us',
      memberCount: 1,
      role: 'viewer',
    });
    expect((await getWorkspace(ctx, agent())).role).toBe('editor');
    expect((await getWorkspace(ctx, ciBot())).role).toBeNull();
  });

  it('shows the capture folder only to someone who may know it', async () => {
    const root = () => member(id.root, 'root@test', 'admin');
    const ed = () => member(id.ed, 'ed@test', 'editor');
    await setFolder('ops'); // restricted, ed has no grant
    expect((await getWorkspace(ctx, root())).captureFolder).toBe('ops');
    expect((await getWorkspace(ctx, ed())).captureFolder).toBeNull();
    await setFolder('captures'); // open
    expect((await getWorkspace(ctx, ed())).captureFolder).toBe('captures');
    const limited = testCaller({ ...agent(), pathPrefix: 'notes' }); // a key limited to notes/
    expect((await getWorkspace(ctx, limited)).captureFolder).toBeNull();
    await setFolder('later'); // no folder there yet
    expect((await getWorkspace(ctx, root())).captureFolder).toBe('later');
    expect((await getWorkspace(ctx, ed())).captureFolder).toBeNull();
    await setFolder(null);
  });

  it('records workspace.read', async () => {
    const [row] = await seed.execute<{ n: number }>(sql`
      select count(*)::int as n from audit_events
       where workspace_id = ${id.kenso} and action = 'workspace.read' and resource_id = ${id.kenso}`);
    expect(row?.n).toBeGreaterThan(0);
  });
});

describe('PATCH /v1/workspaces/{workspace}', () => {
  const root = () => member(id.root, 'root@test', 'admin');

  it('renames the workspace, alone or with the capture folder, and records which changed', async () => {
    expect(await updateWorkspace(ctx, root(), { name: '  Kenso HQ ' })).toMatchObject({
      name: 'Kenso HQ',
      captureFolder: null,
    });
    expect(
      await updateWorkspace(ctx, root(), { name: 'Kenso', captureFolder: 'captures' }),
    ).toMatchObject({ name: 'Kenso', captureFolder: 'captures' });
    const events = await seed.execute<{ detail: unknown }>(sql`
      select detail from audit_events
       where workspace_id = ${id.kenso} and action = 'workspace.update' order by seq`);
    expect(events.map((event) => event.detail)).toEqual([
      { name: true },
      { captureFolder: true, name: true },
    ]);
  });

  it('refuses a member who is not an admin, an agent, a bad name and an empty body', async () => {
    await expect(
      updateWorkspace(ctx, member(id.ed, 'ed@test', 'editor'), { name: 'Mine' }),
    ).rejects.toMatchObject({ code: 'forbidden', message: 'Only a workspace admin can do this' });
    await expect(updateWorkspace(ctx, agent(), { name: 'Bots' })).rejects.toMatchObject({
      code: 'forbidden',
    });
    for (const name of ['   ', 'x'.repeat(201)]) {
      await expect(updateWorkspace(ctx, root(), { name })).rejects.toMatchObject({
        code: 'invalid_request',
        message: 'A workspace name is 1 to 200 characters',
      });
    }
    await expect(updateWorkspace(ctx, root(), {})).rejects.toMatchObject({
      code: 'invalid_request',
      message:
        'Give captureFolder, name, globalPaths, transcriptRetentionDays, agentsMayWiden, agentMessages, captureSessions or captureQuietMinutes',
    });
  });

  it('sets what machines send of their sessions, for every caller to read, and audits both', async () => {
    const set = async (input: Parameters<typeof updateWorkspace>[2]) => {
      const { captureSessions, captureQuietMinutes } = await updateWorkspace(ctx, root(), input);
      return [captureSessions, captureQuietMinutes];
    };
    expect(await set({ captureSessions: 'all' })).toEqual(['all', null]);
    expect(await set({ captureQuietMinutes: 10 })).toEqual(['all', 10]);
    const theirs = { captureSessions: 'all', captureQuietMinutes: 10 };
    expect(await getWorkspace(ctx, member(id.ed, 'ed@test', 'editor'))).toMatchObject(theirs);
    expect(await getCaptureConfig(ctx, agent())).toMatchObject(theirs);
    expect(
      await getCaptureConfig(ctx, member(id.root, 'root@test', 'admin', 'acme')),
    ).toMatchObject({ captureSessions: 'person', captureQuietMinutes: null });
    for (const captureQuietMinutes of [0, -1, 1.5, 43_201, Number.NaN]) {
      await expect(updateWorkspace(ctx, root(), { captureQuietMinutes })).rejects.toMatchObject({
        code: 'invalid_request',
      });
    }
    await expect(
      updateWorkspace(ctx, root(), { captureSessions: 'some' as 'all' }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    for (const caller of [member(id.ed, 'ed@test', 'editor'), agent()]) {
      await expect(updateWorkspace(ctx, caller, theirs as object)).rejects.toMatchObject({
        code: 'forbidden',
      });
    }
    expect(await set({ captureSessions: null, captureQuietMinutes: null })).toEqual([
      'person',
      null,
    ]);
    const events = await seed.execute<{ detail: unknown }>(sql`
      select detail from audit_events
       where workspace_id = ${id.kenso} and action = 'workspace.update'
         and (detail ? 'captureSessions' or detail ? 'captureQuietMinutes') order by seq`);
    expect(events.map((event) => event.detail)).toEqual([
      { captureSessions: 'all' },
      { captureQuietMinutes: 10 },
      { captureSessions: null, captureQuietMinutes: null },
    ]);
  });

  it('sets the global paths: shared paths, at most 20, admins only, and only admins read them', async () => {
    expect(
      await updateWorkspace(ctx, root(), { globalPaths: ['/handbook/', 'policies', 'handbook'] }),
    ).toMatchObject({ globalPaths: ['handbook', 'policies'] });
    expect(await getWorkspace(ctx, root())).toMatchObject({
      globalPaths: ['handbook', 'policies'],
    });
    expect(await getWorkspace(ctx, member(id.ed, 'ed@test', 'editor'))).not.toHaveProperty(
      'globalPaths',
    );
    for (const globalPaths of [['me/notes'], [''], Array.from({ length: 21 }, (_, i) => `f${i}`)]) {
      await expect(updateWorkspace(ctx, root(), { globalPaths })).rejects.toMatchObject({
        code: 'invalid_request',
        message: 'globalPaths are at most 20 shared folder paths: not the root, not under me/',
      });
    }
    await expect(
      updateWorkspace(ctx, member(id.ed, 'ed@test', 'editor'), { globalPaths: [] }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(await updateWorkspace(ctx, root(), { globalPaths: [] })).toMatchObject({
      globalPaths: [],
    });
    const [last] = await seed.execute<{ detail: unknown }>(sql`
      select detail from audit_events
       where workspace_id = ${id.kenso} and action = 'workspace.update' order by seq desc limit 1`);
    expect(last?.detail).toEqual({ globalPaths: 0 });
  });

  it('sets how long transcripts are kept: 30 to 3,650 days or null, stamped when it changes', async () => {
    const stored = async () =>
      (
        await seed.execute<{ days: number | null; changed: string | null }>(sql`
          select transcript_retention_days as days, transcript_retention_changed_at::text as changed
            from workspaces where id = ${id.kenso}`)
      )[0];
    expect(await stored()).toEqual({ days: 180, changed: null });
    await updateWorkspace(ctx, root(), { transcriptRetentionDays: 365 });
    const first = await stored();
    expect(first?.days).toBe(365);
    expect(first?.changed).not.toBeNull();
    const ed = member(id.ed, 'ed@test', 'editor');
    expect((await getWorkspace(ctx, ed)).transcriptRetentionDays).toBe(365);
    expect((await getWorkspace(ctx, agent())).transcriptRetentionDays).toBe(365);
    await updateWorkspace(ctx, root(), { transcriptRetentionDays: 365 }); // the same value
    expect(await stored()).toEqual(first);
    await updateWorkspace(ctx, root(), { transcriptRetentionDays: null });
    const second = await stored();
    expect(second?.days).toBeNull();
    // Every change moves the stamp, not only the first: shortening it again starts a new hold.
    const [moved] = await seed.execute<{ later: boolean }>(sql`
      select ${second?.changed}::timestamptz > ${first?.changed}::timestamptz as later`);
    expect(moved?.later).toBe(true);
    expect((await getWorkspace(ctx, root())).transcriptRetentionDays).toBeNull();
    for (const transcriptRetentionDays of [29, 3651, 90.5]) {
      await expect(updateWorkspace(ctx, root(), { transcriptRetentionDays })).rejects.toMatchObject(
        {
          code: 'invalid_request',
          message: 'transcriptRetentionDays is a whole number of days from 30 to 3,650, or null',
        },
      );
    }
    await expect(updateWorkspace(ctx, ed, { transcriptRetentionDays: 90 })).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(
      updateWorkspace(ctx, agent(), { transcriptRetentionDays: 90 }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    const events = await seed.execute<{ detail: Record<string, unknown> }>(sql`
      select detail from audit_events
       where workspace_id = ${id.kenso} and action = 'workspace.update' order by seq`);
    expect(
      events.map((event) => event.detail).filter((detail) => 'transcriptRetentionDays' in detail),
    ).toEqual([
      { transcriptRetentionDays: 365 },
      { transcriptRetentionDays: 365 },
      { transcriptRetentionDays: null },
    ]);
    await updateWorkspace(ctx, root(), { transcriptRetentionDays: 180 });
  });
});

it('lets only onebrain_app run the three functions', async () => {
  const [row] = await seed.execute<Record<string, boolean>>(sql`select
    has_function_privilege('onebrain_app', 'set_workspace_name(uuid, text)', 'execute') as app_name,
    has_function_privilege('onebrain_app', 'workspace_region()', 'execute') as app_region,
    has_function_privilege('onebrain_app', 'update_my_profile(text, text, text)', 'execute') as app_profile,
    has_function_privilege('onebrain_worker', 'set_workspace_name(uuid, text)', 'execute') as worker_name,
    has_function_privilege('onebrain_loop', 'update_my_profile(text, text, text)', 'execute') as loop_profile`);
  expect(row).toEqual({
    app_name: true,
    app_region: true,
    app_profile: true,
    worker_name: false,
    loop_profile: false,
  });
});

it('set_transcript_retention: a person who is an admin, for their own workspace', async () => {
  const days = async (workspaceId: string) =>
    (
      await seed.execute<{ days: number | null }>(sql`
        select transcript_retention_days as days from workspaces where id = ${workspaceId}`)
    )[0]?.days;
  /** 'ok', or the SQLSTATE the call failed with. */
  const set = async (caller: Caller, workspaceId: string) => {
    try {
      await withPrincipal(ctx.db, caller, (tx) =>
        tx.execute(sql`select set_transcript_retention(${workspaceId}::uuid, 90)`),
      );
      return 'ok';
    } catch (error) {
      return ((error as { cause?: { code?: string } }).cause ?? (error as { code?: string })).code;
    }
  };
  const before = [await days(id.kenso), await days(id.acme)];
  // The domain's requireAdmin refuses these first; the function refuses them on its own too.
  expect(await set(member(id.ed, 'ed@test', 'editor'), id.kenso)).toBe('OB403');
  expect(await set(agent(), id.kenso)).toBe('OB403');
  expect(await set(member(id.root, 'root@test', 'admin'), id.acme)).toBe('OB403');
  expect([await days(id.kenso), await days(id.acme)]).toEqual(before);
  expect(await set(member(id.root, 'root@test', 'admin'), id.kenso)).toBe('ok');
  expect(await days(id.kenso)).toBe(90);
  await updateWorkspace(ctx, member(id.root, 'root@test', 'admin'), {
    transcriptRetentionDays: 180,
  });
});

it('lets only onebrain_app run set_transcript_retention', async () => {
  const [row] = await seed.execute<Record<string, boolean>>(sql`select
    has_function_privilege('onebrain_app', 'set_transcript_retention(uuid, integer)', 'execute') as app,
    has_function_privilege('onebrain_worker', 'set_transcript_retention(uuid, integer)', 'execute') as worker,
    has_function_privilege('onebrain_loop', 'set_transcript_retention(uuid, integer)', 'execute') as loop`);
  expect(row).toEqual({ app: true, worker: false, loop: false });
});
