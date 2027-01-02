import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { releaseSkill } from '../../src/skills/release.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import { findNode } from '../../src/tree/nodes.ts';
import { type Fixture, setup, skillMd } from './fixture.ts';

const SKILL = 'clients/acme/skills/reply-pricing';
let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
});
afterAll(() => fx?.close());

describe('releaseSkill through PUT files', () => {
  it('turns the folder into a skill and records release 1, frontmatter encrypted', async () => {
    await fx.write(`${SKILL}/SKILL.md`, skillMd('reply-pricing'));
    expect((await fx.folder(SKILL))?.kind).toBe('skill');
    const [release] = await fx.releases(SKILL);
    expect(release?.version).toBe(1);
    expect(Object.keys(release?.files ?? {})).toEqual(['SKILL.md']);
    expect(Buffer.from(release?.frontmatter_enc ?? []).toString('latin1')).not.toContain(
      'reply-pricing replies',
    );
  });

  it('records a new release pinning every file when any file in the skill changes', async () => {
    await fx.write(`${SKILL}/references/tiers.md`, '# Tiers\nGrowth is the middle tier.');
    const all = await fx.releases(SKILL);
    expect(all.map((r) => r.version)).toEqual([1, 2]);
    expect(Object.keys(all[1]?.files ?? {}).sort()).toEqual(['SKILL.md', 'references/tiers.md']);
    expect(all[1]?.files['SKILL.md']).toBe(all[0]?.files['SKILL.md']);
  });

  it('stores who cut each release and how: the caller and their via, also for a delete', async () => {
    const authors = async () =>
      (await fx.releases(SKILL)).map((r) => [r.version, r.author_principal_id, r.via]);
    expect(await authors()).toEqual([
      [1, fx.a, 'rest'],
      [2, fx.a, 'rest'],
    ]);
    // The same value a file version records for that caller: here the person writes from the CLI.
    const fromCli = { ...fx.asA, via: 'cli' };
    const path = `${SKILL}/references/limits.md`;
    await putFile(fx.ctx, fromCli, { path, body: '# Limits', baseVersion: 0 });
    const [version] = await fx.admin.execute<{ author_principal_id: string; via: string }>(sql`
      select fv.author_principal_id, fv.via from file_versions fv
      join nodes n on n.id = fv.node_id where n.path = ${path}`);
    expect(version).toMatchObject({ author_principal_id: fx.a, via: 'cli' });
    expect((await authors())[2]).toEqual([3, fx.a, 'cli']);
    // A release that only drops a file has no file version to take its author from.
    await deleteNode(fx.ctx, fx.asA, { path });
    expect((await authors())[3]).toEqual([4, fx.a, 'rest']);
    expect(Object.keys((await fx.releases(SKILL))[3]?.files ?? {}).sort()).toEqual([
      'SKILL.md',
      'references/tiers.md',
    ]);
  });

  it('does nothing for a file outside any skill', async () => {
    await fx.write('clients/acme/overview.md', '# Acme');
    expect((await fx.folder('clients/acme'))?.kind).toBe('folder');
    expect(await fx.releases('clients/acme')).toEqual([]);
  });

  it('leaves a SKILL.md under me/ a plain private file: no skill, no release, no name taken', async () => {
    // reply-pricing is already a team skill: were this a skill, its name would be a duplicate (400).
    const PRIVATE = 'me/drafts/reply-pricing';
    expect(await fx.write(`${PRIVATE}/SKILL.md`, skillMd('reply-pricing'))).toMatchObject({
      visibility: 'private',
      version: 1,
    });
    // putFile skips releaseSkill under me/; releaseSkill also refuses a private node itself (accept, restore).
    await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
      const node = await findNode(tx, fx.asA, `${PRIVATE}/SKILL.md`);
      expect(node).not.toBeNull();
      if (node) await releaseSkill(tx, fx.ctx, fx.asA, node);
    });
    expect((await fx.folder(PRIVATE))?.kind).toBe('folder');
    expect(await fx.releases(PRIVATE)).toEqual([]);
  });

  it.each([
    ['bad frontmatter', 'skills/broken/SKILL.md', '# No frontmatter'],
    ['a name that differs from the folder', 'skills/other-name/SKILL.md', skillMd('reply-pricing')],
    ['a duplicate name', 'skills/reply-pricing/SKILL.md', skillMd('reply-pricing')],
    ['a skill inside a skill', `${SKILL}/inner/SKILL.md`, skillMd('inner')],
    ['SKILL.md at the root', 'SKILL.md', skillMd('root')],
  ])('refuses %s and stores nothing', async (_label, path, body) => {
    await expect(fx.write(path, body)).rejects.toMatchObject({ code: 'invalid_request' });
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    if (parent !== '') expect(await fx.releases(parent)).toEqual([]);
    expect((await fx.admin.execute(sql`select 1 from nodes where path = ${path}`)).length).toBe(0);
  });
});
