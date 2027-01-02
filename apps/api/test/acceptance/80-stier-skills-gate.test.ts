// S-tier task 09 (D2): in a folder with no policy, an agent's write to a skill's files is refused, a
// new skill's as much as a file of one that exists. In process on a dev machine, against the built
// image in CI.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rest, type Stack, setupKenso, startStack } from './helpers.ts';

const skill = (name: string) =>
  [
    '---',
    `name: ${name}`,
    `description: Use when a customer asks about ${name}.`,
    'license: MIT',
    '---',
    `# ${name}`,
    'Answer within 5 days.',
    '',
  ].join('\n');

describe('the skill gate (S-tier D2)', () => {
  let stack: Stack;
  let a = '';
  let agentKey = '';
  const as = (token: string) => rest(stack, token);
  const releases = async () =>
    (await stack.adminSql`select count(*)::int as n from skill_versions`)[0]?.n as number;

  beforeAll(async () => {
    stack = await startStack();
    let admin = '';
    ({ admin, a } = await setupKenso(stack));
    // ops/ is open and has no write policy of its own: direct (S-tier D1).
    const ops = await as(admin).post('folders', { path: 'ops' });
    if (ops.status !== 201) throw new Error(JSON.stringify(ops.body));
    const made = await as(a).put('files', {
      path: 'ops/skills/pricing/SKILL.md',
      body: skill('pricing'),
      baseVersion: 0,
    });
    if (made.status !== 200) throw new Error(JSON.stringify(made.body));
    const agent = await as(a).post('agents', { name: 'a-claude', owner: 'a@test' });
    if (agent.status !== 201) throw new Error(JSON.stringify(agent.body));
    const key = await as(a).post(`agents/${agent.body.id}/keys`, { scopes: ['read', 'write'] });
    if (key.status !== 201) throw new Error(`key: ${key.status}`);
    agentKey = key.body.key as string; // minted at run time; never in a failure message
  }, 120_000);
  afterAll(() => stack?.stop());

  it.each([
    [
      'a script into a skill',
      'ops/skills/pricing/scripts/run.md',
      '#!/bin/sh\necho "renewal reminder"\n',
    ],
    ['a new skill', 'ops/skills/refunds/SKILL.md', skill('refunds')],
  ])(
    "an agent's write of %s is refused: no file, no release, nothing kept for a gate",
    async (_, path, body) => {
      const before = await releases();
      const wrote = await as(agentKey).put('files', { path, body, baseVersion: 0 });
      expect(wrote.status, JSON.stringify(wrote.body)).toBe(403);
      expect(wrote.body.error.code).toBe('forbidden');
      expect(await stack.adminSql`select id from nodes where path = ${path}`).toHaveLength(0);
      expect(await releases()).toBe(before);
      expect((await as(a).get('skills')).body.data).toMatchObject([
        { name: 'pricing', version: 1 },
      ]);
      expect(await stack.adminSql`select id from improvements`).toHaveLength(0);
    },
  );
});
