// Task 72b: the people table and the skill reads (packages/domain/src/analytics/{people,skills}.ts)
// read activity_daily under row-level security and follow the privacy rule of the plan's section
// 1.5: an admin sees every person and who used a skill; anyone else, an admin's agent included,
// sees their own row and no names; a skill the caller cannot read is in no list and answers what a
// missing skill answers; a private read counts for its reader and names nothing. Counts are
// inserted as the owner role, the way the activity rollup writes them.
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { listPeopleActivity } from '../../src/analytics/people.ts';
import { getSkillActivity, listSkillActivity } from '../../src/analytics/skills.ts';
import { putFile } from '../../src/files/put.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';

const DAY = 86_400_000;
let fx: LoopFixture;
let onboarding = ''; // notes/skills/onboarding: every member reads it
let playbook = ''; // clients/acme/skills/acme-playbook: clients/acme is restricted with no grant, so only admin@test reads it
let retired = ''; // notes/skills/retired, deleted
let viewerId = '';
let viewer: Caller; // v@test, a viewer
let agentId = '';
let asAgent: Caller; // an agent owned by admin@test: an admin's role, never shown people
let goneId = ''; // gone@test: once a member, removed, so nobody's policy shows the name

const skillMd = (name: string) =>
  `---\nname: ${name}\ndescription: Use when a new client signs.\n---\n# ${name}\nSend the welcome pack.\n`;
const nodeId = async (path: string) =>
  (
    await fx.one<{ id: string }>(
      sql`select id from nodes where workspace_id = ${fx.kenso} and path = ${path}`,
    )
  ).id;
/** The UTC date `n` days before today, as the database counts days. */
const dayAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  for (const path of [
    'notes/skills/onboarding',
    'clients/acme/skills/acme-playbook',
    'notes/skills/retired',
  ]) {
    const name = path.split('/').pop() as string;
    await putFile(fx.ctx, fx.asAdmin, {
      path: `${path}/SKILL.md`,
      body: skillMd(name),
      baseVersion: 0,
    });
  }
  await fx.admin.execute(sql`update nodes set access = 'restricted' where id = ${fx.folderId}`);
  onboarding = await nodeId('notes/skills/onboarding');
  playbook = await nodeId('clients/acme/skills/acme-playbook');
  retired = await nodeId('notes/skills/retired');
  await fx.admin.execute(sql`update nodes set deleted_at = now() where id = ${retired}`);
  ({ id: viewerId } = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', 'v@test', 'v@test', ${fx.kenso}) returning id`));
  await fx.admin.execute(
    sql`insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${viewerId}, 'viewer')`,
  );
  viewer = {
    ...fx.asB,
    principalId: viewerId,
    actsAs: viewerId,
    displayName: 'v@test',
    email: 'v@test',
    role: 'viewer',
  };
  ({ id: agentId } = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'admin-claude', ${fx.kenso}, 'user', ${fx.adminId}) returning id`));
  asAgent = {
    ...fx.asAdmin,
    principalId: agentId,
    kind: 'agent',
    displayName: 'admin-claude',
    email: null,
    ownerPrincipalId: fx.adminId,
    actsAs: fx.adminId,
  };
  ({ id: goneId } = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, email) values ('user', 'gone@test', 'gone@test') returning id`));
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.admin.execute(sql`delete from activity_daily`);
});

/** One row of activity_daily as the rollup writes it. `ago` is days before today, UTC. */
const add = (r: {
  kind: string;
  actor: string;
  resource?: string | null;
  via?: string;
  ago?: number;
  count?: number;
  workspace?: string;
}) =>
  fx.admin.execute(sql`
    insert into activity_daily (workspace_id, day, kind, actor_id, via, resource_id, count, last_at)
    values (${r.workspace ?? fx.kenso}, ${dayAgo(r.ago ?? 0)}::date, ${r.kind}, ${r.actor},
            ${r.via ?? 'rest'}, ${r.resource ?? null}, ${r.count ?? 1},
            ${new Date(Date.now() - (r.ago ?? 0) * DAY).toISOString()}::timestamptz)`);
const lastEvent = async () =>
  fx.one<{ action: string; resource_id: string | null; detail: Record<string, unknown> }>(sql`
    select action, resource_id, detail from audit_events where workspace_id = ${fx.kenso}
    order by seq desc limit 1`);
/** A refusal as a caller sees it, with the name it typed replaced: hidden must equal missing. */
const refusal = async (call: Promise<unknown>, typed: string) => {
  const error = (await call.then(
    () => null,
    (e: unknown) => e,
  )) as { code: string; message: string; extra: unknown } | null;
  return JSON.parse(
    JSON.stringify({ code: error?.code, message: error?.message, extra: error?.extra }).replaceAll(
      typed,
      '<typed>',
    ),
  );
};
const ANY_TIME = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/);
const row = (
  id: string,
  displayName: string,
  kind: 'user' | 'agent',
  n: Partial<
    Record<'searches' | 'fileReads' | 'skillReads' | 'memoriesSaved' | 'accepted', number>
  >,
  active = true,
) => ({
  person: { id, displayName },
  kind,
  searches: n.searches ?? 0,
  fileReads: n.fileReads ?? 0,
  skillReads: n.skillReads ?? 0,
  memoriesSaved: n.memoriesSaved ?? 0,
  accepted: n.accepted ?? 0,
  lastActiveAt: active ? ANY_TIME : null,
});

/** a@test: 8 counted, private reads included. b@test: 2 this week, 6 in 30 days. The agent: 5. gone@test: 1. */
const people = async () => {
  await add({ kind: 'search', actor: fx.a, via: 'cli', count: 2 });
  await add({ kind: 'search_empty', actor: fx.a, via: 'cli' }); // a subset of searches: not a column
  await add({ kind: 'file_read', actor: fx.a, resource: null, count: 3 }); // private reads
  await add({ kind: 'file_read', actor: fx.a, resource: null, ago: 1 });
  await add({ kind: 'memory_saved', actor: fx.a });
  await add({ kind: 'improvement_accepted', actor: fx.a });
  await add({ kind: 'improvement_dismissed', actor: fx.a }); // not a column
  await add({ kind: 'skill_read', actor: fx.b, resource: onboarding, count: 2 });
  await add({ kind: 'skill_read', actor: fx.b, resource: onboarding, ago: 10, count: 4 });
  await add({ kind: 'search', actor: agentId, via: 'mcp', count: 5 });
  await add({ kind: 'file_read', actor: goneId, resource: null, ago: 2 });
  await add({ kind: 'search', actor: fx.b, ago: 30, count: 50 }); // the 31st day back
  await add({ kind: 'search', actor: fx.a, workspace: fx.other, count: 70 }); // another workspace
};
describe('listPeopleActivity', () => {
  it('shows an admin every member, idle ones included, every principal with activity, and someone who left as unknown', async () => {
    await people();
    const reply = await listPeopleActivity(fx.ctx, fx.asAdmin, {});
    expect(reply.data).toEqual([
      row(fx.a, 'a@test', 'user', { searches: 2, fileReads: 4, memoriesSaved: 1, accepted: 1 }),
      row(fx.b, 'b@test', 'user', { skillReads: 6 }),
      row(agentId, 'admin-claude', 'agent', { searches: 5 }),
      row(goneId, 'unknown', 'user', { fileReads: 1 }),
      row(fx.adminId, 'admin@test', 'user', {}, false),
      row(viewerId, 'v@test', 'user', {}, false),
    ]);
    const week = await listPeopleActivity(fx.ctx, fx.asAdmin, { days: 7 });
    expect(week.data.map((r) => [r.person.displayName, r.skillReads])).toEqual([
      ['a@test', 0],
      ['admin-claude', 0],
      ['b@test', 2],
      ['unknown', 0],
      ['admin@test', 0],
      ['v@test', 0],
    ]);
    expect(await lastEvent()).toEqual({
      action: 'analytics.people.read',
      resource_id: fx.kenso,
      detail: { days: 7, count: 6 },
    });
  });

  it('shows an editor, a viewer and an agent only their own row, zeros when idle', async () => {
    await people();
    expect((await listPeopleActivity(fx.ctx, fx.asA, {})).data).toEqual([
      row(fx.a, 'a@test', 'user', { searches: 2, fileReads: 4, memoriesSaved: 1, accepted: 1 }),
    ]);
    expect((await listPeopleActivity(fx.ctx, fx.asB, {})).data).toEqual([
      row(fx.b, 'b@test', 'user', { skillReads: 6 }),
    ]);
    expect((await listPeopleActivity(fx.ctx, viewer, {})).data).toEqual([
      row(viewerId, 'v@test', 'user', {}, false),
    ]);
    // An agent its admin owns has the admin's role and still sees only its own row: it is not a person.
    expect((await listPeopleActivity(fx.ctx, asAgent, {})).data).toEqual([
      row(agentId, 'admin-claude', 'agent', { searches: 5 }),
    ]);
    expect(await lastEvent()).toEqual({
      action: 'analytics.people.read',
      resource_id: fx.kenso,
      detail: { days: 30, count: 1 },
    });
  });

  it('counts a private read in the row of its reader, and the reply carries no search text, path or file', async () => {
    await add({ kind: 'file_read', actor: fx.a, resource: null, count: 3 });
    await add({ kind: 'search', actor: fx.a, count: 2 });
    const [mine] = (await listPeopleActivity(fx.ctx, fx.asA, {})).data;
    expect(mine).toEqual(row(fx.a, 'a@test', 'user', { searches: 2, fileReads: 3 }));
    expect(Object.keys(mine ?? {}).sort()).toEqual([
      'accepted',
      'fileReads',
      'kind',
      'lastActiveAt',
      'memoriesSaved',
      'person',
      'searches',
      'skillReads',
    ]);
  });

  it('takes 7, 30 or 90 days and refuses a key limited to a folder', async () => {
    for (const days of [5, 0, 31]) {
      // The input is typed 7 | 30 | 90; another caller can still send any number, so cast it.
      await expect(
        listPeopleActivity(fx.ctx, fx.asAdmin, { days: days as never }),
      ).rejects.toMatchObject({ code: 'invalid_request' });
    }
    await expect(
      listPeopleActivity(fx.ctx, { ...asAgent, pathPrefix: 'notes' }, {}),
    ).rejects.toMatchObject({
      code: 'insufficient_scope',
    });
  });
});

describe('listSkillActivity', () => {
  const skills = async () => {
    await add({ kind: 'skill_read', actor: fx.adminId, resource: playbook, count: 7 });
    await add({ kind: 'skill_read', actor: fx.a, resource: onboarding, via: 'mcp', count: 3 });
    await add({ kind: 'skill_read', actor: fx.a, resource: onboarding, via: 'worker' });
    await add({ kind: 'skill_read', actor: fx.a, resource: onboarding, ago: 1 });
    await add({ kind: 'skill_read', actor: fx.b, resource: onboarding, via: 'cli', ago: 2 });
    await add({ kind: 'skill_read', actor: fx.a, resource: retired, count: 9 }); // a deleted skill
    await add({ kind: 'skill_read', actor: fx.a, resource: null, count: 11 }); // a purged skill: no node
    await add({ kind: 'file_read', actor: fx.a, resource: onboarding, count: 13 }); // not a skill read
  };
  const names = (reply: { data: { name: string; reads: number; readers: number }[] }) =>
    reply.data.map((r) => [r.name, r.reads, r.readers]);

  it('lists the skills each caller can read, most read first, and nothing else', async () => {
    await skills();
    expect(names(await listSkillActivity(fx.ctx, fx.asAdmin, {}))).toEqual([
      ['acme-playbook', 7, 1],
      ['onboarding', 6, 2],
    ]);
    const forB = await listSkillActivity(fx.ctx, fx.asB, {});
    expect(forB.data).toEqual([
      {
        name: 'onboarding',
        path: 'notes/skills/onboarding',
        reads: 6,
        readers: 2,
        lastReadAt: ANY_TIME,
      },
    ]);
    expect(await lastEvent()).toEqual({
      action: 'analytics.skills.read',
      resource_id: fx.kenso,
      detail: { days: 30, count: 1 },
    });
    expect(names(await listSkillActivity(fx.ctx, fx.asAdmin, { limit: 1 }))).toEqual([
      ['acme-playbook', 7, 1],
    ]);
    for (const limit of [0, 101]) {
      await expect(listSkillActivity(fx.ctx, fx.asA, { limit })).rejects.toMatchObject({
        code: 'invalid_request',
      });
    }
  });

  it('refuses a key limited to a folder: the list is of the whole workspace', async () => {
    await expect(
      listSkillActivity(fx.ctx, { ...asAgent, pathPrefix: 'notes' }, {}),
    ).rejects.toMatchObject({
      code: 'insufficient_scope',
    });
  });
});

describe('getSkillActivity', () => {
  beforeEach(async () => {
    await add({ kind: 'skill_read', actor: fx.a, resource: onboarding, via: 'mcp', count: 3 });
    await add({ kind: 'skill_read', actor: fx.a, resource: onboarding, via: 'worker' });
    await add({ kind: 'skill_read', actor: fx.a, resource: onboarding, ago: 1 });
    await add({ kind: 'skill_read', actor: fx.b, resource: onboarding, via: 'cli', ago: 2 });
    await add({ kind: 'skill_read', actor: fx.b, resource: onboarding, via: 'unknown', ago: 8 }); // outside 7 days
    await add({ kind: 'skill_read', actor: fx.adminId, resource: playbook, count: 7 });
  });

  it('counts the Mac app’s pulls under desktop, not unknown (DEV-12853)', async () => {
    await add({ kind: 'skill_read', actor: fx.a, resource: onboarding, via: 'desktop', ago: 3 });
    const week = await getSkillActivity(fx.ctx, fx.asA, { name: 'onboarding', days: 7 });
    expect(week.byDay.at(-4)).toEqual({
      day: dayAgo(3),
      rest: 0,
      mcp: 0,
      cli: 0,
      desktop: 1,
      unknown: 0,
    });
  });

  it('answers a reader the pulls by day and channel, the reads of the loop under unknown, and no people', async () => {
    const week = await getSkillActivity(fx.ctx, fx.asA, { name: 'onboarding', days: 7 });
    expect(week).toMatchObject({ reads: 6, readers: 2, people: null });
    expect(week.byDay).toHaveLength(7);
    const none = { rest: 0, mcp: 0, cli: 0, desktop: 0, unknown: 0 };
    expect(week.byDay.at(-1)).toEqual({ ...none, day: dayAgo(0), mcp: 3, unknown: 1 });
    expect(week.byDay.at(-2)).toEqual({ ...none, day: dayAgo(1), rest: 1 });
    expect(week.byDay.at(-3)).toEqual({ ...none, day: dayAgo(2), cli: 1 });
    expect(week.byDay[0]).toEqual({ ...none, day: dayAgo(6) });
    expect((await getSkillActivity(fx.ctx, fx.asA, { name: 'onboarding' })).reads).toBe(7);
    expect(await lastEvent()).toEqual({
      action: 'analytics.skill.read',
      resource_id: onboarding,
      detail: { days: 30 },
    });
  });

  it('names who used a skill to a workspace admin only: not an editor, a viewer or an agent of an admin', async () => {
    for (const caller of [fx.asA, fx.asB, viewer, asAgent]) {
      expect((await getSkillActivity(fx.ctx, caller, { name: 'onboarding' })).people).toBeNull();
    }
    expect((await getSkillActivity(fx.ctx, fx.asAdmin, { name: 'onboarding' })).people).toEqual([
      { person: { id: fx.a, displayName: 'a@test' }, reads: 5, lastReadAt: ANY_TIME },
      { person: { id: fx.b, displayName: 'b@test' }, reads: 2, lastReadAt: ANY_TIME },
    ]);
    await fx.admin.execute(sql`delete from activity_daily where resource_id = ${playbook}`);
    expect((await getSkillActivity(fx.ctx, fx.asAdmin, { name: 'acme-playbook' })).people).toEqual(
      [],
    );
  });

  it('answers a skill the caller cannot read, or a deleted one, as a missing one', async () => {
    const hidden = await refusal(
      getSkillActivity(fx.ctx, fx.asB, { name: 'acme-playbook' }),
      'acme-playbook',
    );
    expect(hidden).toEqual(
      await refusal(getSkillActivity(fx.ctx, fx.asB, { name: 'no-such-skill' }), 'no-such-skill'),
    );
    expect(hidden).toMatchObject({ code: 'not_found', message: 'No such skill' });
    await expect(getSkillActivity(fx.ctx, fx.asAdmin, { name: 'retired' })).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('serves a key limited to a folder the skills inside it, and answers one outside it as a missing one', async () => {
    const limited = { ...asAgent, pathPrefix: 'notes' };
    expect((await getSkillActivity(fx.ctx, limited, { name: 'onboarding' })).reads).toBe(7);
    const outside = await refusal(
      getSkillActivity(fx.ctx, limited, { name: 'acme-playbook' }),
      'acme-playbook',
    );
    expect(outside).toEqual(
      await refusal(getSkillActivity(fx.ctx, limited, { name: 'no-such-skill' }), 'no-such-skill'),
    );
  });

  it('takes 7, 30 or 90 days', async () => {
    expect(
      (await getSkillActivity(fx.ctx, fx.asA, { name: 'onboarding', days: 90 })).byDay,
    ).toHaveLength(90);
    await expect(
      getSkillActivity(fx.ctx, fx.asA, { name: 'onboarding', days: 14 as never }),
    ).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });
});
