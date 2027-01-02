import { sql } from 'drizzle-orm';
import { strFromU8, unzipSync } from 'fflate';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { exportSkill } from '../../src/skills/export.ts';
import { getSkill } from '../../src/skills/get.ts';
import { listSkills } from '../../src/skills/list.ts';
import { type Fixture, setup, skillMd } from './fixture.ts';

const SKILL = 'clients/acme/skills/reply-pricing';
let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
  await fx.write(`${SKILL}/SKILL.md`, skillMd('reply-pricing'));
  await fx.write(`${SKILL}/references/tiers.md`, '# Tiers\nGrowth is the middle tier.');
  // Agent Skills file names keep their case and underscores (spec: nothing is rewritten).
  await fx.write(`${SKILL}/scripts/fill_form.py`, 'print("fill")\n');
  await fx.write(`${SKILL}/REFERENCE.md`, '# Reference\n');
  await fx.write(
    'ops/skills/weekly-report/SKILL.md',
    skillMd('weekly-report', 'Use on Fridays for the weekly report.'),
  );
  // A plain private file (rule 13): never listed, read or exported as a skill.
  await fx.write('me/skills/weekly-report/SKILL.md', skillMd('weekly-report', 'My own draft.'));
});
afterAll(() => fx?.close());

it('lists skills by name with their description and newest release', async () => {
  const { data } = await listSkills(fx.ctx, fx.asA);
  expect(data).toMatchObject([
    {
      name: 'reply-pricing',
      path: SKILL,
      description: 'Use when a client asks how reply-pricing replies work.',
      version: 4,
    },
    {
      name: 'weekly-report',
      path: 'ops/skills/weekly-report',
      description: 'Use on Fridays for the weekly report.',
      version: 1,
    },
  ]);
  const limited = { ...fx.asA, kind: 'agent' as const, pathPrefix: 'ops' };
  expect((await listSkills(fx.ctx, limited)).data.map((s) => s.name)).toEqual(['weekly-report']);
});

it('returns a skill with its files as written, paths relative to the folder, in code-unit order', async () => {
  const skill = await getSkill(fx.ctx, fx.asA, { name: 'reply-pricing' });
  expect(skill).toMatchObject({ name: 'reply-pricing', path: SKILL, version: 4 });
  expect(skill.files).toEqual([
    { path: 'REFERENCE.md', body: '# Reference\n' },
    { path: 'SKILL.md', body: skillMd('reply-pricing') },
    { path: 'references/tiers.md', body: '# Tiers\nGrowth is the middle tier.' },
    { path: 'scripts/fill_form.py', body: 'print("fill")\n' },
  ]);
  await expect(getSkill(fx.ctx, fx.asA, { name: 'missing' })).rejects.toMatchObject({
    code: 'not_found',
  });
});

it('exports a zip that unpacks to the skill folder', async () => {
  const { filename, bytes } = await exportSkill(fx.ctx, fx.asA, { name: 'reply-pricing' });
  expect(filename).toBe('reply-pricing.zip');
  const files = unzipSync(bytes);
  expect(Object.keys(files).sort()).toEqual([
    'reply-pricing/REFERENCE.md',
    'reply-pricing/SKILL.md',
    'reply-pricing/references/tiers.md',
    'reply-pricing/scripts/fill_form.py',
  ]);
  expect(strFromU8(files['reply-pricing/SKILL.md'] ?? new Uint8Array())).toBe(
    skillMd('reply-pricing'),
  );
});

it('records skill.list, skill.read and skill.export with counts only', async () => {
  const rows = await fx.admin.execute<{ action: string; detail: Record<string, unknown> }>(
    sql`select action, detail from audit_events where action like 'skill.%' order by seq`,
  );
  expect(rows.map((r) => r.action)).toEqual(
    expect.arrayContaining(['skill.list', 'skill.read', 'skill.export']),
  );
  expect(JSON.stringify(rows)).not.toContain('Growth');
});
