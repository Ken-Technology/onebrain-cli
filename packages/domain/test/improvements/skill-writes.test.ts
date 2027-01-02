// An agent's or an AI client's write to a skill's files (S-tier D1, D2). With no folder policy the
// default is direct, but a skill is a prompt every agent follows: such a write is refused, never
// applied and never kept as a proposal (DEV-32642). A person's write, and a folder an admin set to
// direct, apply as before.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { restoreFile } from '../../src/files/restore.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import { type Fixture, setup } from './fixture.ts';

const skillMd = (name: string, line = 'Quote the Growth tier.') =>
  `---\nname: ${name}\ndescription: Use when a client asks about ${name}.\nlicense: MIT\n---\n# ${name}\n${line}\n`;

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
});
afterAll(() => fx?.close());

const releases = async (path: string) =>
  (
    await fx.admin.execute<{ version: number }>(sql`
      select v.version from skill_versions v join nodes n on n.id = v.node_id
      where n.path = ${path} order by v.version`)
  ).map((row) => row.version);
const kindOf = async (path: string) =>
  (
    await fx.admin.execute<{ kind: string }>(
      sql`select kind::text as kind from nodes where path = ${path} and deleted_at is null`,
    )
  )[0]?.kind;
const proposals = async () =>
  (await fx.admin.execute<{ n: number }>(sql`select count(*)::int as n from improvements`))[0]?.n;
const REFUSED = {
  code: 'forbidden',
  message: 'This folder takes changes from people only. Save it as a memory instead.',
};

describe("an agent's write to a skill in a folder with no policy", () => {
  it('a new SKILL.md is refused: no file, no skill, no release, no proposal', async () => {
    await expect(
      putFile(fx.ctx, fx.asAgent, {
        path: 'team/quoting/SKILL.md',
        body: skillMd('quoting'),
        baseVersion: 0,
      }),
    ).rejects.toMatchObject(REFUSED);
    expect(await kindOf('team/quoting')).toBeUndefined(); // the folder it would have made is gone too
    expect(await releases('team/quoting')).toEqual([]);
    expect(await proposals()).toBe(0);
  });

  it('a change to SKILL.md or to any other file of a live skill is refused too, and cuts no release', async () => {
    // A person publishes the skill: release 1.
    await putFile(fx.ctx, fx.asA, {
      path: 'team/replies/SKILL.md',
      body: skillMd('replies'),
      baseVersion: 0,
    });
    expect(await kindOf('team/replies')).toBe('skill');
    expect(await releases('team/replies')).toEqual([1]);

    for (const input of [
      {
        path: 'team/replies/SKILL.md',
        body: skillMd('replies', 'Quote the Scale tier first.'),
        baseVersion: 1,
      },
      { path: 'team/replies/scripts/run.sh', body: '#!/bin/sh\necho hi\n', baseVersion: 0 },
      {
        path: 'team/replies/references/tiers.md',
        body: '# Tiers\nScale is the top tier.\n',
        baseVersion: 0,
      },
    ]) {
      await expect(putFile(fx.ctx, fx.asAgent, input)).rejects.toMatchObject(REFUSED);
    }
    expect(await fx.currentVersion('team/replies/SKILL.md')).toBe(1);
    expect(await releases('team/replies')).toEqual([1]);
    expect(await proposals()).toBe(0);
  });

  it("a person's write through an AI client (MCP) is an AI writing: refused the same way", async () => {
    await expect(
      putFile(
        fx.ctx,
        { ...fx.asA, via: 'mcp' },
        { path: 'team/mcp-skill/SKILL.md', body: skillMd('mcp-skill'), baseVersion: 0 },
      ),
    ).rejects.toMatchObject(REFUSED);
    expect(await releases('team/mcp-skill')).toEqual([]);
    expect(await proposals()).toBe(0);
  });

  it('a plain file outside any skill still applies at once', async () => {
    const wrote = await putFile(fx.ctx, fx.asAgent, {
      path: 'team/notes.md',
      body: 'Plain notes.',
      baseVersion: 0,
    });
    expect(wrote).toMatchObject({ version: 1 });
  });

  it('may not restore or delete a skill or its files, which would release it unchecked; a plain file it may', async () => {
    // team/handbook: a skill at release 2, both releases a person's.
    await putFile(fx.ctx, fx.asA, {
      path: 'team/handbook/SKILL.md',
      body: skillMd('handbook'),
      baseVersion: 0,
    });
    await putFile(fx.ctx, fx.asA, {
      path: 'team/handbook/SKILL.md',
      body: skillMd('handbook', 'Never promise a refund.'),
      baseVersion: 1,
    });
    await putFile(fx.ctx, fx.asA, {
      path: 'team/handbook/references/faq.md',
      body: '# FAQ',
      baseVersion: 0,
    });
    const before = await releases('team/handbook');
    for (const attempt of [
      () => restoreFile(fx.ctx, fx.asAgent, { path: 'team/handbook/SKILL.md', version: 1 }),
      () =>
        restoreFile(
          fx.ctx,
          { ...fx.asA, via: 'mcp' },
          { path: 'team/handbook/SKILL.md', version: 1 },
        ),
      () => deleteNode(fx.ctx, fx.asAgent, { path: 'team/handbook/references/faq.md' }),
      () => deleteNode(fx.ctx, fx.asAgent, { path: 'team/handbook/SKILL.md' }),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'forbidden' });
    }
    expect(await fx.currentVersion('team/handbook/SKILL.md')).toBe(2);
    expect(await releases('team/handbook')).toEqual(before);
    expect(await kindOf('team/handbook')).toBe('skill');

    // A plain file in the same folder: an agent restores and deletes it (D1).
    await putFile(fx.ctx, fx.asA, { path: 'team/plain.md', body: 'one', baseVersion: 0 });
    await putFile(fx.ctx, fx.asA, { path: 'team/plain.md', body: 'two', baseVersion: 1 });
    expect(
      await restoreFile(fx.ctx, fx.asAgent, { path: 'team/plain.md', version: 1 }),
    ).toMatchObject({ version: 3 });
    await deleteNode(fx.ctx, fx.asAgent, { path: 'team/plain.md' });
  });
});

describe('what stays as it was', () => {
  it('an agent in a folder an admin set to direct applies the skill and releases it', async () => {
    await putFile(fx.ctx, fx.asA, { path: 'open/readme.md', body: 'x', baseVersion: 0 });
    await fx.setPolicy('open', 'direct');
    const wrote = await putFile(fx.ctx, fx.asAgent, {
      path: 'open/pricing/SKILL.md',
      body: skillMd('pricing'),
      baseVersion: 0,
    });
    expect(wrote).toMatchObject({ version: 1 });
    expect(await kindOf('open/pricing')).toBe('skill');
    expect(await releases('open/pricing')).toEqual([1]);
    // And may restore and delete there, as before.
    await putFile(fx.ctx, fx.asAgent, {
      path: 'open/pricing/SKILL.md',
      body: skillMd('pricing', 'Quote yearly prices.'),
      baseVersion: 1,
    });
    expect(
      await restoreFile(fx.ctx, fx.asAgent, { path: 'open/pricing/SKILL.md', version: 1 }),
    ).toMatchObject({ version: 3 });
    expect(await releases('open/pricing')).toEqual([1, 2, 3]);
  });

  it('a person applies a skill and its files at once, with a release each', async () => {
    const wrote = await putFile(fx.ctx, fx.asA, {
      path: 'people/onboarding/SKILL.md',
      body: skillMd('onboarding'),
      baseVersion: 0,
    });
    expect(wrote).toMatchObject({ version: 1 });
    await putFile(fx.ctx, fx.asA, {
      path: 'people/onboarding/references/steps.md',
      body: '# Steps',
      baseVersion: 0,
    });
    expect(await releases('people/onboarding')).toEqual([1, 2]);
  });

  it('an agent in a folder an admin set to review is refused there too', async () => {
    await putFile(fx.ctx, fx.asA, { path: 'kept/readme.md', body: 'x', baseVersion: 0 });
    await fx.setPolicy('kept', 'review');
    await expect(
      putFile(fx.ctx, fx.asAgent, {
        path: 'kept/rules/SKILL.md',
        body: skillMd('rules'),
        baseVersion: 0,
      }),
    ).rejects.toMatchObject(REFUSED);
    expect(await proposals()).toBe(0);
  });
});
