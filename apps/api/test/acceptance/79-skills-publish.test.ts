import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Reply, rest, type Stack, setupKenso, startStack } from './helpers.ts';

// Web 16, acceptance step 7: create a skill, publish a change to two of its files as one release
// (PUT skills/{name}/files), see it in the versions, restore the earlier one
// (POST skills/{name}/releases/{version}/restore). clients/acme is restricted to acme-team
// (a@test, edit): b@test, an editor, cannot see the skill a writes there.
const NAME = 'reply-pricing';
const HIDDEN = 'acme-playbook';
const skillMd = (name: string, line: string) =>
  `---\nname: ${name}\ndescription: Use when a client asks about ${name}.\n---\n# ${name}\n${line}\n`;
const ONE = {
  md: skillMd(NAME, 'Quote the Growth tier.'),
  tiers: '# Tiers\nGrowth is the middle tier.',
};
const TWO = {
  md: skillMd(NAME, 'Quote the Scale tier.'),
  tiers: '# Tiers\nScale is the top tier.',
};

/** A reply with the typed name replaced: a hidden skill must answer what a missing one does. */
const shape = (reply: Reply, typed: string) => ({
  status: reply.status,
  body: JSON.parse(JSON.stringify(reply.body).replaceAll(typed, '<typed>')),
});

describe('79. A skill publishes several files as one release and restores an earlier one (web 16)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let aId = '';
  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    aId = (await stack.adminSql`select id from principals where email = 'a@test'`)[0]?.id as string;
    const playbook = await rest(stack, a).put('files', {
      path: `clients/acme/skills/${HIDDEN}/SKILL.md`,
      body: skillMd(HIDDEN, 'Renewal first.'),
      baseVersion: 0,
    });
    expect(playbook.status).toBe(200);
  });
  afterAll(() => stack?.stop());

  it('1. PUT skills/{name}/files creates a skill with two files as release 1, then publishes a change to both as release 2', async () => {
    const first = await rest(stack, a).put(`skills/${NAME}/files`, {
      mode: 'publish',
      files: [
        { path: 'SKILL.md', body: ONE.md, baseVersion: 0 },
        { path: 'references/tiers.md', body: ONE.tiers, baseVersion: 0 },
      ],
    });
    expect(first.status).toBe(200);
    expect(first.body.skill).toMatchObject({
      name: NAME,
      path: `skills/${NAME}`,
      version: 1,
      owner: { id: aId },
      restricted: false,
      level: 'edit',
    });
    expect(first.body.release).toMatchObject({
      version: 1,
      author: { id: aId },
      via: 'rest',
      changed: ['SKILL.md', 'references/tiers.md'],
    });
    const second = await rest(stack, a).put(`skills/${NAME}/files`, {
      mode: 'publish',
      files: [
        { path: 'SKILL.md', body: TWO.md, baseVersion: 1 },
        { path: 'references/tiers.md', body: TWO.tiers, baseVersion: 1 },
      ],
    });
    expect(second.status).toBe(200);
    expect(second.body.release).toMatchObject({
      version: 2,
      files: [
        { path: 'SKILL.md', version: 2 },
        { path: 'references/tiers.md', version: 2 },
      ],
      changed: ['SKILL.md', 'references/tiers.md'],
    });
    // The reply's skill and release are what the two reads answer.
    expect(second.body.skill).toEqual((await rest(stack, a).get(`skills/${NAME}`)).body);
    const releases = await rest(stack, a).get(`skills/${NAME}/releases`);
    expect(releases.body.data.map((release: { version: number }) => release.version)).toEqual([
      2, 1,
    ]);
    expect(releases.body.data[0]).toEqual(second.body.release);
  });

  it('2. POST skills/{name}/releases/{version}/restore records release 3 holding release 1 bodies', async () => {
    const restored = await rest(stack, a).post(`skills/${NAME}/releases/1/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.release).toMatchObject({
      version: 3,
      author: { id: aId },
      changed: ['SKILL.md', 'references/tiers.md'],
    });
    const skill = await rest(stack, a).get(`skills/${NAME}`);
    expect(skill.body).toMatchObject({
      version: 3,
      files: [
        { path: 'SKILL.md', body: ONE.md },
        { path: 'references/tiers.md', body: ONE.tiers },
      ],
    });
    expect(restored.body.skill).toEqual(skill.body);
    // Restoring it again has nothing to write.
    const again = await rest(stack, a).post(`skills/${NAME}/releases/1/restore`);
    expect(again.status).toBe(400);
    expect(again.body.error).toMatchObject({
      code: 'invalid_request',
      message: 'Every file of release 1 is already current',
    });
  });

  it('3. a stale baseVersion is 409 naming the file, with its current version, and writes nothing', async () => {
    const stale = await rest(stack, a).put(`skills/${NAME}/files`, {
      mode: 'publish',
      files: [
        { path: 'references/tiers.md', body: TWO.tiers, baseVersion: 3 },
        { path: 'SKILL.md', body: TWO.md, baseVersion: 2 },
      ],
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({
      code: 'conflict',
      message: 'SKILL.md has changed since baseVersion',
      currentVersion: 3,
    });
    const skill = await rest(stack, a).get(`skills/${NAME}`);
    expect(skill.body).toMatchObject({
      version: 3,
      files: [{ path: 'SKILL.md' }, { path: 'references/tiers.md', body: ONE.tiers }],
    });
  });

  it('4. b cannot ask to publish any more: 403, nothing written; an ask stored before is still accepted by another reviewer', async () => {
    const ask = await rest(stack, b).put(`skills/${NAME}/files`, {
      mode: 'ask',
      why: 'Lead with Scale',
      files: [
        { path: 'SKILL.md', body: TWO.md, baseVersion: 3 },
        { path: 'references/tiers.md', body: TWO.tiers, baseVersion: 3 },
      ],
    });
    expect(ask.status).toBe(403);
    expect(ask.body.error).toMatchObject({
      code: 'forbidden',
      message: 'A skill change is not held for review any more. Publish it instead.',
    });
    expect((await rest(stack, a).get('improvements?status=all')).body.data).toEqual([]);
    expect((await rest(stack, a).get(`skills/${NAME}`)).body.version).toBe(3);

    const { id } = await stack.propose(b, {
      path: `skills/${NAME}/SKILL.md`,
      body: TWO.md,
      baseVersion: 3,
      propose: true,
    });
    // The person who asked may not accept it; another reviewer does, and that cuts a release.
    const own = await rest(stack, b).post(`improvements/${id}/accept`, {});
    expect(own.status).toBe(403);
    expect(own.body.error).toMatchObject({ code: 'forbidden', reason: 'own_proposal' });
    expect((await rest(stack, a).get(`skills/${NAME}`)).body.version).toBe(3);
    const accepted = await rest(stack, admin).post(`improvements/${id}/accept`, {});
    expect(accepted.status).toBe(200);
    expect((await rest(stack, a).get(`skills/${NAME}`)).body.version).toBe(4);
  });

  it('5. a skill b cannot see answers b what a missing one does', async () => {
    const asB = rest(stack, b);
    const hidden = shape(await asB.post(`skills/${HIDDEN}/releases/1/restore`), HIDDEN);
    expect(hidden.status).toBe(404);
    expect(hidden).toEqual(
      shape(await asB.post('skills/no-such-skill/releases/1/restore'), 'no-such-skill'),
    );
    const write = { mode: 'publish', files: [{ path: 'notes.md', body: 'x', baseVersion: 0 }] };
    const publishHidden = shape(await asB.put(`skills/${HIDDEN}/files`, write), HIDDEN);
    expect(publishHidden.status).toBe(400);
    expect(publishHidden).toEqual(
      shape(await asB.put('skills/no-such-skill/files', write), 'no-such-skill'),
    );
    // a, who can see it, still has every release it had.
    const releases = await rest(stack, a).get(`skills/${HIDDEN}/releases`);
    expect(releases.body.data.map((release: { version: number }) => release.version)).toEqual([1]);
  });
});
