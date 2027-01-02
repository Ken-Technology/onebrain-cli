// Skill releases (web 17): GET skills/{name}/releases, GET skills/{name}/releases/{version}, and
// owner, restricted and level on GET skills and GET skills/{name}. On the skills fixture a@test is
// an editor; boss@test, added here, is an admin. The tests run in order: the fallback test clears
// who cut releases 3 to 5, and the last three add rows by hand, after which GET skills would fail
// to decrypt, so no test after them lists skills.

import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { getSkill } from '../../src/skills/get.ts';
import { listSkills } from '../../src/skills/list.ts';
import { getSkillRelease, listSkillReleases, MAX_RELEASES } from '../../src/skills/releases.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import { testCaller } from '../helpers.ts';
import { storeProposal } from '../improvements/fixture.ts';
import { type Fixture, setup, skillMd } from './fixture.ts';

const SKILL = 'clients/acme/skills/reply-pricing';
const V1 = skillMd('reply-pricing');
// Longer than V1: an MCP write that removes most of a file would be held by the large-deletion guard.
const V2 = `${V1}Quote the Scale tier for teams over fifty.\n`;
type Refusal = { code: string; message: string; extra: Record<string, unknown> };

let fx: Fixture;
let boss: Caller;
let improvementId = '';

beforeAll(async () => {
  fx = await setup();
  const [row] = await fx.admin.execute<{ id: string }>(
    sql`insert into principals (kind, display_name, email, current_workspace_id) values ('user', 'boss@test', 'boss@test', ${fx.kenso}) returning id`,
  );
  const bossId = (row as { id: string }).id;
  await fx.admin.execute(
    sql`insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${bossId}, 'admin')`,
  );
  boss = testCaller({
    principalId: bossId,
    actsAs: bossId,
    displayName: 'boss@test',
    email: 'boss@test',
    workspaceId: fx.kenso,
    role: 'admin',
  });
  // Release 1: a writes SKILL.md. Release 2: a adds references/tiers.md.
  await fx.write(`${SKILL}/SKILL.md`, V1);
  await fx.write(`${SKILL}/references/tiers.md`, '# Tiers\nGrowth is the middle tier.');
  // clients is a review folder, said here and not left to the default.
  await fx.admin.execute(sql`update nodes set write_policy = 'review' where path = 'clients'`);
  // Release 3: a proposed SKILL.md through MCP and boss accepts it. boss cuts the release; the
  // file version's author is a (the proposer), its via boss's rest, its improvement_id the improvement.
  const proposed = await storeProposal(
    fx.ctx,
    { ...fx.asA, via: 'mcp' },
    { path: `${SKILL}/SKILL.md`, body: V2, baseVersion: 1 },
  );
  improvementId = proposed.improvement.id;
  await acceptImprovement(fx.ctx, boss, { id: improvementId });
  // Release 4: boss deletes references/tiers.md. The folder references/ stays.
  await deleteNode(fx.ctx, boss, { path: `${SKILL}/references/tiers.md` });
  // Release 5: boss adds private/plan.md; then private/ is restricted with no grant.
  await putFile(fx.ctx, boss, {
    path: `${SKILL}/private/plan.md`,
    body: 'Raise prices in May.',
    baseVersion: 0,
  });
  // A skill only boss reads.
  await putFile(fx.ctx, boss, {
    path: 'secret/skills/hidden-one/SKILL.md',
    body: skillMd('hidden-one'),
    baseVersion: 0,
  });
  for (const path of [`${SKILL}/private`, 'secret']) {
    await fx.admin.execute(
      sql`update nodes set access = 'restricted' where workspace_id = ${fx.kenso} and path = ${path}`,
    );
  }
}, 60_000);
afterAll(() => fx?.close());

const A = () => ({ id: fx.a, displayName: 'a@test' });
const BOSS = () => ({ id: boss.principalId, displayName: 'boss@test' });
const skillId = async () => (await fx.folder(SKILL))?.id as string;

/** How the call failed, as the API answers it, with the typed value replaced (the leak pack's comparison). */
const refusal = async (promise: Promise<unknown>, typed: string): Promise<Refusal> => {
  try {
    await promise;
  } catch (error) {
    const { code, message, extra } = error as Refusal;
    return JSON.parse(JSON.stringify({ code, message, extra }).replaceAll(typed, '<typed>'));
  }
  throw new Error('Expected the call to fail');
};

it('lists every release newest first, with its files, what changed and who cut it', async () => {
  const { data } = await listSkillReleases(fx.ctx, fx.asA, { name: 'reply-pricing' });
  const at = expect.any(String);
  expect(data).toEqual([
    // a cannot read private/plan.md: release 5 names no change and no improvement. Its author is
    // who cut it, as skill_versions records it.
    {
      version: 5,
      createdAt: at,
      author: BOSS(),
      via: 'rest',
      improvementId: null,
      files: [{ path: 'SKILL.md', version: 2 }],
      changed: [],
    },
    // Only a removal, by boss: the release still says boss cut it. references/ is still a folder
    // a reads, so the path is named.
    {
      version: 4,
      createdAt: at,
      author: BOSS(),
      via: 'rest',
      improvementId: null,
      files: [{ path: 'SKILL.md', version: 2 }],
      changed: ['references/tiers.md'],
    },
    // boss accepted a's proposal, so boss cut the release; the improvement comes from the file version.
    {
      version: 3,
      createdAt: at,
      author: BOSS(),
      via: 'rest',
      improvementId,
      files: [{ path: 'SKILL.md', version: 2 }],
      changed: ['SKILL.md'],
    },
    // tiers.md is deleted, so its versions are hidden: release 2 no longer names it.
    {
      version: 2,
      createdAt: at,
      author: A(),
      via: 'rest',
      improvementId: null,
      files: [{ path: 'SKILL.md', version: 1 }],
      changed: [],
    },
    {
      version: 1,
      createdAt: at,
      author: A(),
      via: 'rest',
      improvementId: null,
      files: [{ path: 'SKILL.md', version: 1 }],
      changed: ['SKILL.md'],
    },
  ]);
});

it('names a change in a restricted folder only to a caller who reads it', async () => {
  const { data } = await listSkillReleases(fx.ctx, boss, { name: 'reply-pricing' });
  expect(data[0]).toEqual({
    version: 5,
    createdAt: expect.any(String),
    author: BOSS(),
    via: 'rest',
    improvementId: null,
    files: [
      { path: 'SKILL.md', version: 2 },
      { path: 'private/plan.md', version: 1 },
    ],
    changed: ['private/plan.md'],
  });
});

it('reads one release with the bodies of its files', async () => {
  expect(await getSkillRelease(fx.ctx, fx.asA, { name: 'reply-pricing', version: 3 })).toEqual({
    version: 3,
    createdAt: expect.any(String),
    author: BOSS(),
    via: 'rest',
    improvementId,
    files: [{ path: 'SKILL.md', version: 2, body: V2 }],
    changed: ['SKILL.md'],
  });
  const first = await getSkillRelease(fx.ctx, fx.asA, { name: 'reply-pricing', version: 1 });
  expect(first.files).toEqual([{ path: 'SKILL.md', version: 1, body: V1 }]);
});

it('answers 404 for a missing release, and for a hidden skill what a missing one answers', async () => {
  await expect(
    getSkillRelease(fx.ctx, fx.asA, { name: 'reply-pricing', version: 9 }),
  ).rejects.toMatchObject({ code: 'not_found', message: 'No such release' });
  const missingList = await refusal(
    listSkillReleases(fx.ctx, fx.asA, { name: 'no-such-skill' }),
    'no-such-skill',
  );
  expect(missingList).toMatchObject({ code: 'not_found', message: 'No such skill' });
  expect(
    await refusal(listSkillReleases(fx.ctx, fx.asA, { name: 'hidden-one' }), 'hidden-one'),
  ).toEqual(missingList);
  expect(
    await refusal(
      getSkillRelease(fx.ctx, fx.asA, { name: 'hidden-one', version: 1 }),
      'hidden-one',
    ),
  ).toEqual(
    await refusal(
      getSkillRelease(fx.ctx, fx.asA, { name: 'no-such-skill', version: 1 }),
      'no-such-skill',
    ),
  );
  // A key limited to ops/ is answered as if reply-pricing did not exist.
  const key: Caller = { ...fx.asA, kind: 'agent', pathPrefix: 'ops' };
  expect(
    await refusal(listSkillReleases(fx.ctx, key, { name: 'reply-pricing' }), 'reply-pricing'),
  ).toEqual(
    await refusal(listSkillReleases(fx.ctx, key, { name: 'no-such-skill' }), 'no-such-skill'),
  );
});

it('gives each skill its owner, whether it is restricted, and the caller level', async () => {
  expect((await listSkills(fx.ctx, fx.asA)).data).toMatchObject([
    { name: 'reply-pricing', version: 5, owner: A(), restricted: false, level: 'edit' },
  ]);
  expect((await listSkills(fx.ctx, boss)).data).toMatchObject([
    { name: 'hidden-one', owner: BOSS(), restricted: true, level: 'manage' },
    { name: 'reply-pricing', owner: A(), restricted: false, level: 'manage' },
  ]);
  expect(await getSkill(fx.ctx, fx.asA, { name: 'reply-pricing' })).toMatchObject({
    owner: A(),
    restricted: false,
    level: 'edit',
  });
});

it('records skill.releases and skill.release.read with counts only', async () => {
  await listSkillReleases(fx.ctx, fx.asA, { name: 'reply-pricing' });
  await getSkillRelease(fx.ctx, fx.asA, { name: 'reply-pricing', version: 3 });
  const rows = await fx.admin.execute<{ action: string; resource_id: string; detail: unknown }>(sql`
    select action, resource_id, detail from audit_events
    where workspace_id = ${fx.kenso} and actor_principal_id = ${fx.a}
      and action in ('skill.releases', 'skill.release.read')
    order by seq desc limit 2`);
  expect([...rows].reverse()).toEqual([
    { action: 'skill.releases', resource_id: await skillId(), detail: { count: 5 } },
    {
      action: 'skill.release.read',
      resource_id: await skillId(),
      detail: { version: 3, files: 1 },
    },
  ]);
});

it('tells who cut a release recorded before skill_versions stored it from its pinned files', async () => {
  await fx.admin.execute(sql`
    update skill_versions set author_principal_id = null, via = null
    where node_id = ${await skillId()} and version in (3, 4, 5)`);
  const pick = ({ version, author, via, improvementId: improvement }: Record<string, unknown>) => ({
    version,
    author,
    via,
    improvementId: improvement,
  });
  const { data } = await listSkillReleases(fx.ctx, fx.asA, { name: 'reply-pricing' });
  expect(data.slice(0, 3).map(pick)).toEqual([
    // Neither 5 (a cannot read its change) nor 4 (only a removal) pins a changed file a reads:
    // the newest file a reads tells, with no improvement.
    { version: 5, author: A(), via: 'rest', improvementId: null },
    { version: 4, author: A(), via: 'rest', improvementId: null },
    // The proposer wrote the version an accepted improvement became, with the accepter's via.
    { version: 3, author: A(), via: 'rest', improvementId },
  ]);
  const asBoss = await listSkillReleases(fx.ctx, boss, { name: 'reply-pricing' });
  expect(pick(asBoss.data[0] as unknown as Record<string, unknown>)).toEqual({
    version: 5,
    author: BOSS(),
    via: 'rest',
    improvementId: null,
  });
});

it('names a removed path only when its folder is one the caller reads now', async () => {
  // Release 6: boss deletes private/plan.md. private/ stays, restricted with no grant for a.
  await deleteNode(fx.ctx, boss, { path: `${SKILL}/private/plan.md` });
  const [mine] = (await listSkillReleases(fx.ctx, fx.asA, { name: 'reply-pricing' })).data;
  expect(mine).toMatchObject({ version: 6, author: BOSS(), changed: [] });
  const [boss6] = (await listSkillReleases(fx.ctx, boss, { name: 'reply-pricing' })).data;
  expect(boss6).toMatchObject({ version: 6, author: BOSS(), changed: ['private/plan.md'] });
});

it('leaves out a release with no file the caller reads, and answers 404 for it', async () => {
  // Release 7, written by hand: it pins only private/plan.md, which a cannot read.
  const [plan] = await fx.admin.execute<{ id: string }>(sql`
    select fv.id from file_versions fv join nodes n on n.id = fv.node_id
    where n.path = ${`${SKILL}/private/plan.md`}`);
  await fx.admin.execute(sql`
    insert into skill_versions (workspace_id, node_id, version, files, frontmatter_enc)
    values (${fx.kenso}, ${await skillId()}, 7,
            ${JSON.stringify({ 'private/plan.md': plan?.id })}::jsonb, decode('', 'hex'))`);
  const { data } = await listSkillReleases(fx.ctx, fx.asA, { name: 'reply-pricing' });
  expect(data.map((release) => release.version)).toEqual([6, 5, 4, 3, 2, 1]);
  expect(
    await refusal(getSkillRelease(fx.ctx, fx.asA, { name: 'reply-pricing', version: 7 }), '7'),
  ).toEqual(
    await refusal(getSkillRelease(fx.ctx, fx.asA, { name: 'reply-pricing', version: 9 }), '9'),
  );
});

it(`lists at most ${MAX_RELEASES} releases, the newest`, async () => {
  await fx.write('ops/skills/big-one/SKILL.md', skillMd('big-one'));
  const big = (await fx.folder('ops/skills/big-one'))?.id as string;
  await fx.admin.execute(sql`
    insert into skill_versions (workspace_id, node_id, version, files, frontmatter_enc)
    select workspace_id, node_id, g, files, frontmatter_enc
    from skill_versions, generate_series(2, ${MAX_RELEASES + 1}) g
    where node_id = ${big} and version = 1`);
  const { data } = await listSkillReleases(fx.ctx, fx.asA, { name: 'big-one' });
  expect(data).toHaveLength(MAX_RELEASES);
  expect(data[0]?.version).toBe(MAX_RELEASES + 1);
  expect(data.at(-1)?.version).toBe(2);
});

it('answers 423 key_revoked once the workspace key is revoked', async () => {
  await fx.admin.execute(
    sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.kenso}`,
  );
  await expect(listSkillReleases(fx.ctx, fx.asA, { name: 'reply-pricing' })).rejects.toMatchObject({
    code: 'key_revoked',
  });
  await expect(
    getSkillRelease(fx.ctx, fx.asA, { name: 'reply-pricing', version: 1 }),
  ).rejects.toMatchObject({ code: 'key_revoked' });
});
