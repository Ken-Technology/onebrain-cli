// Publishing a skill (web 16): PUT skills/{name}/files and POST skills/{name}/releases/{version}/restore.
// On the skills fixture a@test is an editor; b@test (editor), v@test (viewer) and a-claude (an
// agent of a@test) are added here. The tests run in order: each builds on the releases before it.
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { publishSkill, restoreSkillRelease } from '../../src/skills/publish.ts';
import { listSkillReleases } from '../../src/skills/releases.ts';
import { testCaller } from '../helpers.ts';
import { storeProposal } from '../improvements/fixture.ts';
import { type Fixture, setup, skillMd } from './fixture.ts';

type Input = Parameters<typeof publishSkill>[2];
const NAME = 'reply-pricing';
const SKILL = `skills/${NAME}`;
const MD1 = skillMd(NAME);
const MD2 = skillMd(NAME, 'Use when a client asks what each reply-pricing tier costs.');
const TIERS1 = '# Tiers\nGrowth is the middle tier.\n';
const TIERS2 = '# Tiers\nScale is the top tier.\n';

let fx: Fixture;
let asB: Caller;
let asV: Caller;
let asAgent: Caller;

async function member(email: string, role: 'editor' | 'viewer'): Promise<Caller> {
  const [row] = await fx.admin.execute<{ id: string }>(
    sql`insert into principals (kind, display_name, email, current_workspace_id) values ('user', ${email}, ${email}, ${fx.kenso}) returning id`,
  );
  const id = (row as { id: string }).id;
  await fx.admin.execute(
    sql`insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${id}, ${role})`,
  );
  return testCaller({
    principalId: id,
    actsAs: id,
    displayName: email,
    email,
    workspaceId: fx.kenso,
    role,
  });
}

beforeAll(async () => {
  fx = await setup();
  asB = await member('b@test', 'editor');
  asV = await member('v@test', 'viewer');
  const [agent] = await fx.admin.execute<{ id: string }>(
    sql`insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id) values ('agent', 'a-claude', ${fx.kenso}, 'user', ${fx.a}) returning id`,
  );
  asAgent = testCaller({
    principalId: (agent as { id: string }).id,
    kind: 'agent',
    displayName: 'a-claude',
    email: null,
    ownerPrincipalId: fx.a,
    actsAs: fx.a,
    workspaceId: fx.kenso,
    role: 'editor',
  });
}, 60_000);
afterAll(() => fx?.close());

const publish = (caller: Caller, input: Partial<Input>) =>
  publishSkill(fx.ctx, caller, { name: NAME, mode: 'publish', files: [], ...input });

/** A publish that must record a release. */
async function published(caller: Caller, input: Partial<Input>) {
  const result = await publish(caller, input);
  if ('improvements' in result) throw new Error('Expected a release, got improvements');
  return result;
}

const versionOf = async (path: string) =>
  Number(
    (
      await fx.admin.execute<{ v: number }>(
        sql`select current_version as v from nodes where path = ${path} and deleted_at is null`,
      )
    )[0]?.v ?? 0,
  );
const bodies = (skill: { files: { path: string; body: string }[] }) =>
  Object.fromEntries(skill.files.map((file) => [file.path, file.body]));

// 1
it('creates a new skill under skills/ with its files as release 1', async () => {
  const { skill, release } = await published(fx.asA, {
    files: [
      { path: 'SKILL.md', body: MD1, baseVersion: 0 },
      { path: 'references/tiers.md', body: TIERS1, baseVersion: 0 },
    ],
  });
  expect(skill).toMatchObject({
    name: NAME,
    path: SKILL,
    version: 1,
    owner: { id: fx.a },
    restricted: false,
    level: 'edit',
  });
  expect(bodies(skill)).toEqual({ 'SKILL.md': MD1, 'references/tiers.md': TIERS1 });
  expect(release).toEqual({
    version: 1,
    createdAt: expect.any(String),
    author: { id: fx.a, displayName: 'a@test' },
    via: 'rest',
    improvementId: null,
    files: [
      { path: 'SKILL.md', version: 1 },
      { path: 'references/tiers.md', version: 1 },
    ],
    changed: ['SKILL.md', 'references/tiers.md'],
  });
  const rows = await fx.releases(SKILL);
  expect(rows).toHaveLength(1);
  // The release row stores who cut it and how (the recorder in release.ts).
  expect(rows[0]).toMatchObject({ version: 1, author_principal_id: fx.a, via: 'rest' });
});

// 2
it('writes a change to two files as one release', async () => {
  const { skill, release } = await published(fx.asA, {
    files: [
      { path: 'references/tiers.md', body: TIERS2, baseVersion: 1 },
      { path: 'SKILL.md', body: MD2, baseVersion: 1 },
    ],
  });
  expect(skill).toMatchObject({
    version: 2,
    description: 'Use when a client asks what each reply-pricing tier costs.',
  });
  expect(release).toMatchObject({
    version: 2,
    files: [
      { path: 'SKILL.md', version: 2 },
      { path: 'references/tiers.md', version: 2 },
    ],
    changed: ['SKILL.md', 'references/tiers.md'],
  });
  expect(await fx.releases(SKILL)).toHaveLength(2);
  const written = await fx.admin.execute<{
    size_bytes: number | null;
    change_kind: string;
    author_principal_id: string;
  }>(sql`
    select fv.size_bytes, fv.change_kind, fv.author_principal_id
    from file_versions fv join nodes n on n.id = fv.node_id
    where n.path = ${`${SKILL}/references/tiers.md`} and fv.version = 2`);
  expect(written[0]).toEqual({
    size_bytes: Buffer.byteLength(TIERS2, 'utf8'),
    change_kind: 'edit',
    author_principal_id: fx.a,
  });
});

// 3
it('restores an earlier release as a new one', async () => {
  // By b@test: the release row must store the caller, not whoever wrote the skill first.
  const { skill, release } = await restoreSkillRelease(fx.ctx, asB, { name: NAME, version: 1 });
  expect(release).toMatchObject({
    version: 3,
    author: { id: asB.principalId, displayName: 'b@test' },
    files: [
      { path: 'SKILL.md', version: 3 },
      { path: 'references/tiers.md', version: 3 },
    ],
    changed: ['SKILL.md', 'references/tiers.md'],
  });
  expect(bodies(skill)).toEqual({ 'SKILL.md': MD1, 'references/tiers.md': TIERS1 });
  const kinds = await fx.admin.execute<{ change_kind: string }>(sql`
    select fv.change_kind from file_versions fv join nodes n on n.id = fv.node_id
    where starts_with(n.path, ${`${SKILL}/`}) and fv.version = 3 order by n.path`);
  expect(kinds.map((row) => row.change_kind)).toEqual(['restore', 'restore']);
  expect((await fx.releases(SKILL))[2]).toMatchObject({
    version: 3,
    author_principal_id: asB.principalId,
    via: 'rest',
  });
});

// 4
it('refuses a restore with nothing to write, of a missing release and of a missing skill', async () => {
  await expect(
    restoreSkillRelease(fx.ctx, fx.asA, { name: NAME, version: 3 }),
  ).rejects.toMatchObject({
    code: 'invalid_request',
    message: 'Every file of release 3 is already current',
  });
  await expect(
    restoreSkillRelease(fx.ctx, fx.asA, { name: NAME, version: 9 }),
  ).rejects.toMatchObject({
    code: 'not_found',
    message: 'No such release',
  });
  await expect(
    restoreSkillRelease(fx.ctx, fx.asA, { name: 'no-such-skill', version: 1 }),
  ).rejects.toMatchObject({ code: 'not_found', message: 'No such skill' });
  expect(await fx.releases(SKILL)).toHaveLength(3);
});

// 5
it('adds and deletes files in the same release', async () => {
  const send = vi.spyOn(fx.ctx.queue, 'send');
  const { release } = await published(fx.asA, {
    files: [{ path: 'scripts/run.py', body: 'print("run")\n', baseVersion: 0 }],
    deleted: ['references/tiers.md'],
  });
  // After the commit: one chunking job for the written version, one for the deleted file's last.
  const queued = send.mock.calls.map(([, job]) => (job as { ownerId: string }).ownerId);
  send.mockRestore();
  const versions = await fx.admin.execute<{ id: string }>(sql`
    select fv.id from file_versions fv join nodes n on n.id = fv.node_id
    where (n.path = ${`${SKILL}/scripts/run.py`} and fv.version = 1)
       or (n.path = ${`${SKILL}/references/tiers.md`} and fv.version = 3)`);
  expect(queued.sort()).toEqual(versions.map((row) => row.id).sort());
  expect(queued).toHaveLength(2);
  expect(release).toMatchObject({
    version: 4,
    files: [
      { path: 'SKILL.md', version: 3 },
      { path: 'scripts/run.py', version: 1 },
    ],
    changed: ['references/tiers.md', 'scripts/run.py'],
  });
  expect(await versionOf(`${SKILL}/references/tiers.md`)).toBe(0); // no live node at the path
});

// 6
it('refuses to restore a release that holds a file deleted since', async () => {
  await expect(
    restoreSkillRelease(fx.ctx, fx.asA, { name: NAME, version: 1 }),
  ).rejects.toMatchObject({
    code: 'invalid_request',
    message:
      'Release 1 holds a file that was deleted since or that you cannot read, so it cannot be restored as a whole',
  });
});

// 7 (added to the brief's 26: the release row of a publish that only deletes stores the caller)
it('records one release by the caller for a publish that only deletes', async () => {
  const other = 'drop-only';
  await published(fx.asA, {
    name: other,
    files: [
      { path: 'SKILL.md', body: skillMd(other), baseVersion: 0 },
      { path: 'notes.md', body: 'Old notes.\n', baseVersion: 0 },
    ],
  });
  const { skill, release } = await published(asB, { name: other, deleted: ['notes.md'] });
  expect(skill.files.map((file) => file.path)).toEqual(['SKILL.md']);
  expect(release).toMatchObject({
    version: 2,
    author: { id: asB.principalId },
    files: [{ path: 'SKILL.md', version: 1 }],
    changed: ['notes.md'],
  });
  const rows = await fx.releases(`skills/${other}`);
  expect(rows).toHaveLength(2);
  expect(rows[1]).toMatchObject({ version: 2, author_principal_id: asB.principalId, via: 'rest' });
  const otherId = (await fx.folder(`skills/${other}`))?.id;
  const events = await fx.admin.execute<{ detail: unknown }>(sql`
    select detail from audit_events
    where workspace_id = ${fx.kenso} and action = 'skill.publish' and resource_id = ${otherId}
    order by seq`);
  expect(events.map((row) => row.detail)).toEqual([
    { version: 1, written: 2, deleted: 0 },
    { version: 2, written: 0, deleted: 1 },
  ]);
});

// 7b (added): the files are locked before their versions are compared
it('lets one of two publishes on the same base through, as one release', async () => {
  const other = 'race-one';
  const file = (line: string) => [{ path: 'notes.md', body: `${line}\n`, baseVersion: 1 }];
  await published(fx.asA, {
    name: other,
    files: [
      { path: 'SKILL.md', body: skillMd(other), baseVersion: 0 },
      { path: 'notes.md', body: 'First.\n', baseVersion: 0 },
    ],
  });
  const results = await Promise.allSettled([
    publish(fx.asA, { name: other, files: file('From a') }),
    publish(asB, { name: other, files: file('From b') }),
  ]);
  expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  const refused = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
  expect(refused.reason).toMatchObject({
    code: 'conflict',
    message: 'notes.md has changed since baseVersion',
    extra: { currentVersion: 2 },
  });
  expect(await fx.releases(`skills/${other}`)).toHaveLength(2);
  expect(await versionOf(`skills/${other}/notes.md`)).toBe(2);
});

// 8
it('answers 409 naming the first stale file in path order, and writes nothing', async () => {
  await expect(
    publish(fx.asA, {
      files: [
        { path: 'scripts/run.py', body: 'print("stale")\n', baseVersion: 0 },
        { path: 'SKILL.md', body: MD2, baseVersion: 3 },
      ],
    }),
  ).rejects.toMatchObject({
    code: 'conflict',
    message: 'scripts/run.py has changed since baseVersion',
    extra: { currentVersion: 1 },
  });
  expect(await versionOf(`${SKILL}/SKILL.md`)).toBe(3);
  expect(await fx.releases(SKILL)).toHaveLength(4);
});

// 9 to 18
const REFUSALS: [string, Partial<Input>, string][] = [
  [
    'a path named twice',
    {
      files: [
        { path: 'SKILL.md', body: MD2, baseVersion: 3 },
        { path: '/SKILL.md/', body: MD2, baseVersion: 3 },
      ],
    },
    'SKILL.md is named twice',
  ],
  [
    'a path written and deleted',
    { files: [{ path: 'scripts/run.py', body: 'x', baseVersion: 1 }], deleted: ['scripts/run.py'] },
    'scripts/run.py is named twice',
  ],
  [
    'a deleted SKILL.md',
    { deleted: ['SKILL.md'] },
    'SKILL.md cannot be deleted by a publish; delete the skill folder instead',
  ],
  [
    'a deletion asked for review',
    { deleted: ['scripts/run.py'], mode: 'ask' },
    'Ask to publish carries new file bodies only; publish a deletion instead',
  ],
  [
    'a skill inside the skill',
    { files: [{ path: 'inner/SKILL.md', body: skillMd('inner'), baseVersion: 0 }] },
    'A skill cannot sit inside another skill',
  ],
  [
    'a SKILL.md naming another skill',
    { files: [{ path: 'SKILL.md', body: skillMd('other'), baseVersion: 3 }] },
    'The skill name must equal its folder name',
  ],
  [
    'a new skill with no SKILL.md',
    { name: 'no-skill-md', files: [{ path: 'notes.md', body: 'x', baseVersion: 0 }] },
    'A new skill needs a SKILL.md',
  ],
  [
    'a folder written as a file',
    { files: [{ path: 'scripts', body: 'x', baseVersion: 0 }] },
    'scripts is a folder',
  ],
  ['nothing to write or delete', {}, 'Give at least one file to write or delete'],
  ['an empty path', { files: [{ path: '/', body: 'x', baseVersion: 0 }] }, 'A file needs a path'],
];
it.each(REFUSALS)('refuses %s with 400', async (_, input, message) => {
  await expect(publish(fx.asA, input)).rejects.toMatchObject({ code: 'invalid_request', message });
});

// 19
it('answers 404 for a deleted path that is not a live file of the skill', async () => {
  await expect(publish(fx.asA, { deleted: ['references/tiers.md'] })).rejects.toMatchObject({
    code: 'not_found',
    message: 'No such file',
    extra: { access: { readableUpTo: `${SKILL}/references` } },
  });
});

// 20
it('refuses an agent, an AI client and a viewer', async () => {
  const message =
    'Only a person can publish or restore a skill, in the app or the CLI, not an agent or an AI client';
  for (const caller of [asAgent, { ...fx.asA, via: 'mcp' as const }]) {
    for (const mode of ['publish', 'ask'] as const) {
      await expect(
        publish(caller, { mode, files: [{ path: 'SKILL.md', body: MD2, baseVersion: 3 }] }),
      ).rejects.toMatchObject({ code: 'forbidden', message });
    }
    await expect(
      restoreSkillRelease(fx.ctx, caller, { name: NAME, version: 2 }),
    ).rejects.toMatchObject({ code: 'forbidden', message });
  }
  for (const mode of ['publish', 'ask'] as const) {
    await expect(
      publish(asV, { mode, files: [{ path: 'SKILL.md', body: MD2, baseVersion: 3 }] }),
    ).rejects.toMatchObject({ code: 'forbidden', message: 'You can read this but not change it' });
  }
  // Release 4 is the current one: every file it pins is live, so the write check is what refuses.
  await expect(restoreSkillRelease(fx.ctx, asV, { name: NAME, version: 4 })).rejects.toMatchObject({
    code: 'forbidden',
    message: 'You can read this but not change it',
  });
  expect(await versionOf(`${SKILL}/SKILL.md`)).toBe(3);
});

// 21
it('refuses a file over FILE_MAX_BYTES with 413', async () => {
  const small = { ...fx.ctx, env: { ...fx.ctx.env, FILE_MAX_BYTES: 1000 } };
  await expect(
    publishSkill(small, fx.asA, {
      name: NAME,
      mode: 'publish',
      files: [{ path: 'big.md', body: 'x'.repeat(1001), baseVersion: 0 }],
    }),
  ).rejects.toMatchObject({ code: 'file_too_large', extra: { sizeBytes: 1001, maxBytes: 1000 } });
});

// 22
it('refuses to ask for review: nothing is written and nothing waits', async () => {
  await expect(
    publish(asB, {
      mode: 'ask',
      why: 'Lead with the price',
      files: [
        { path: 'scripts/run.py', body: 'print("run fast")\n', baseVersion: 1 },
        { path: 'SKILL.md', body: MD2, baseVersion: 3 },
      ],
    }),
  ).rejects.toMatchObject({
    code: 'forbidden',
    message: 'A skill change is not held for review any more. Publish it instead.',
  });
  expect(await versionOf(`${SKILL}/SKILL.md`)).toBe(3);
  expect(await fx.releases(SKILL)).toHaveLength(4);
  const [row] = await fx.admin.execute<{ n: number }>(
    sql`select count(*)::int as n from improvements`,
  );
  expect(row?.n).toBe(0);
});

// 23
it("refuses an AI client's and an agent's write to a skill in a review folder", async () => {
  await fx.admin.execute(sql`update nodes set write_policy = 'review' where path = 'skills'`);
  for (const [caller, path] of [
    [{ ...fx.asA, via: 'mcp' as const }, `${SKILL}/notes/mcp.md`],
    [asAgent, `${SKILL}/notes/agent.md`],
  ] as const) {
    await expect(
      putFile(fx.ctx, caller, { path, body: 'From an AI.\n', baseVersion: 0 }),
    ).rejects.toMatchObject({ code: 'forbidden' });
  }
});

// 24
it('refuses the asker their own accept, and cuts a release when another writer accepts', async () => {
  // b's ask, stored before asking ended (DEV-32642).
  const { improvement: skillMdAsk } = await storeProposal(fx.ctx, asB, {
    path: `${SKILL}/SKILL.md`,
    body: MD2,
    baseVersion: 3,
    propose: true,
  });
  await expect(acceptImprovement(fx.ctx, asB, { id: skillMdAsk.id })).rejects.toMatchObject({
    code: 'forbidden',
    extra: { reason: 'own_proposal' },
  });
  await acceptImprovement(fx.ctx, fx.asA, { id: skillMdAsk.id });
  const { data } = await listSkillReleases(fx.ctx, fx.asA, { name: NAME });
  expect(data[0]).toMatchObject({
    version: 5,
    author: { id: fx.a }, // whoever cut the release: the accepter. The proposer shows through improvementId
    improvementId: skillMdAsk.id,
    changed: ['SKILL.md'],
  });
});

// 25
it('records skill.publish and skill.restore with counts only', async () => {
  const skillId = (await fx.folder(SKILL))?.id;
  const rows = await fx.admin.execute<{
    action: string;
    resource_kind: string;
    actor_principal_id: string;
    detail: unknown;
  }>(sql`
    select action, resource_kind, actor_principal_id, detail from audit_events
    where workspace_id = ${fx.kenso} and resource_id = ${skillId}
      and action in ('skill.publish', 'skill.ask', 'skill.restore')
    order by seq`);
  const event = (action: string, actor: string, detail: unknown) => ({
    action,
    resource_kind: 'skill',
    actor_principal_id: actor,
    detail,
  });
  expect([...rows]).toEqual([
    event('skill.publish', fx.a, { version: 1, written: 2, deleted: 0 }),
    event('skill.publish', fx.a, { version: 2, written: 2, deleted: 0 }),
    event('skill.restore', asB.principalId, { version: 3, restoredFrom: 1, written: 2 }),
    event('skill.publish', fx.a, { version: 4, written: 1, deleted: 1 }),
  ]);
});

// 26
it('answers a hidden skill as a missing one', async () => {
  // a writes a skill in a folder restricted to nobody else; b, an editor, cannot see it.
  await fx.write('vault/skills/hidden-one/SKILL.md', skillMd('hidden-one'));
  await fx.admin.execute(
    sql`update nodes set access = 'restricted' where workspace_id = ${fx.kenso} and path = 'vault'`,
  );
  const vault = (await fx.folder('vault'))?.id;
  await fx.admin.execute(
    sql`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role) values (${fx.kenso}, ${vault}, 'principal', ${fx.a}, 'edit')`,
  );
  const refusal = async (name: string) => {
    try {
      await restoreSkillRelease(fx.ctx, asB, { name, version: 1 });
    } catch (error) {
      const { code, message, extra } = error as { code: string; message: string; extra: unknown };
      return JSON.parse(JSON.stringify({ code, message, extra }).replaceAll(name, '<typed>'));
    }
    throw new Error('Expected a refusal');
  };
  expect(await refusal('hidden-one')).toEqual(await refusal('no-such-skill'));
  await expect(
    publish(asB, { name: 'hidden-one', files: [{ path: 'notes.md', body: 'x', baseVersion: 0 }] }),
  ).rejects.toMatchObject({ code: 'invalid_request', message: 'A new skill needs a SKILL.md' });
});

// 27
it('answers 423 key_revoked once the workspace key is revoked', async () => {
  await fx.admin.execute(
    sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.kenso}`,
  );
  await expect(
    publish(fx.asA, { files: [{ path: 'SKILL.md', body: MD2, baseVersion: 5 }] }),
  ).rejects.toMatchObject({ code: 'key_revoked' });
  await expect(
    restoreSkillRelease(fx.ctx, fx.asA, { name: NAME, version: 2 }),
  ).rejects.toMatchObject({
    code: 'key_revoked',
  });
});
