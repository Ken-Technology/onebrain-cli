import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Reply, rest, type Stack, setupKenso, startStack } from './helpers.ts';

// Web 17: a skill's releases, listed (GET skills/{name}/releases) and read
// (GET skills/{name}/releases/{version}), and owner, restricted and level on the skill list.
// clients/acme is restricted to acme-team (a@test, edit): b@test, an editor, cannot see the skill.
const NAME = 'acme-playbook';
const SKILL = `clients/acme/skills/${NAME}`;
const skillMd = (line: string) =>
  `---\nname: ${NAME}\ndescription: Use when a client asks about Acme.\n---\n# ${NAME}\n${line}\n`;

/** A reply with the typed name replaced: a hidden skill must answer what a missing one does. */
const shape = (reply: Reply, typed: string) => ({
  status: reply.status,
  body: JSON.parse(JSON.stringify(reply.body).replaceAll(typed, '<typed>')),
});

describe('80. A skill lists its releases and reads one (web 17)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let aId = '';
  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    aId = (await stack.adminSql`select id from principals where email = 'a@test'`)[0]?.id as string;
    const writes: [string, string, number][] = [
      [`${SKILL}/SKILL.md`, skillMd('Renewal first.'), 0],
      [`${SKILL}/references/terms.md`, '# Terms\nNet 30.', 0],
      [`${SKILL}/SKILL.md`, skillMd('Renewal first, then upsell.'), 1],
    ];
    for (const [path, body, baseVersion] of writes) {
      const reply = await rest(stack, a).put('files', { path, body, baseVersion });
      expect(reply.status).toBe(200);
    }
  });
  afterAll(() => stack?.stop());

  it('1. GET skills/{name}/releases lists the releases newest first, with their files, changes and author', async () => {
    const reply = await rest(stack, a).get(`skills/${NAME}/releases`);
    expect(reply.status).toBe(200);
    expect(reply.body.data).toMatchObject([
      {
        version: 3,
        author: { id: aId },
        via: 'rest',
        improvementId: null,
        files: [
          { path: 'SKILL.md', version: 2 },
          { path: 'references/terms.md', version: 1 },
        ],
        changed: ['SKILL.md'],
      },
      {
        version: 2,
        author: { id: aId },
        files: [
          { path: 'SKILL.md', version: 1 },
          { path: 'references/terms.md', version: 1 },
        ],
        changed: ['references/terms.md'],
      },
      { version: 1, files: [{ path: 'SKILL.md', version: 1 }], changed: ['SKILL.md'] },
    ]);
  });

  it('2. GET skills/{name}/releases/{version} reads one release with the bodies of its files', async () => {
    const reply = await rest(stack, a).get(`skills/${NAME}/releases/1`);
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({
      version: 1,
      author: { id: aId },
      files: [{ path: 'SKILL.md', version: 1, body: skillMd('Renewal first.') }],
      changed: ['SKILL.md'],
    });
  });

  it('3. a release that does not exist is 404 No such release; a version past the integer range is refused', async () => {
    const reply = await rest(stack, a).get(`skills/${NAME}/releases/9`);
    expect(reply.status).toBe(404);
    expect(reply.body.error).toMatchObject({ code: 'not_found', message: 'No such release' });
    // The largest release number reaches Postgres as an int4 and is just a missing release.
    const largest = await rest(stack, a).get(`skills/${NAME}/releases/2147483647`);
    expect(largest.status).toBe(404);
    expect(largest.body.error).toMatchObject({ code: 'not_found', message: 'No such release' });
    // The route's schema refuses it before the domain runs.
    const tooBig = await rest(stack, a).get(`skills/${NAME}/releases/2147483648`);
    expect(tooBig.status).toBe(400);
    expect(tooBig.body.error).toMatchObject({ code: 'invalid_request' });
  });

  it('4. b, who cannot see the skill, gets what a missing skill answers', async () => {
    const asB = rest(stack, b);
    const list = shape(await asB.get(`skills/${NAME}/releases`), NAME);
    expect(list.status).toBe(404);
    expect(list).toEqual(shape(await asB.get('skills/no-such-skill/releases'), 'no-such-skill'));
    const one = shape(await asB.get(`skills/${NAME}/releases/1`), NAME);
    expect(one.status).toBe(404);
    expect(one).toEqual(shape(await asB.get('skills/no-such-skill/releases/1'), 'no-such-skill'));
  });

  it('5. the skill list and the skill say owner, restricted and the caller level', async () => {
    const mine = (await rest(stack, a).get('skills')).body.data.find(
      (skill: { name: string }) => skill.name === NAME,
    );
    expect(mine).toMatchObject({ owner: { id: aId }, restricted: true, level: 'edit' });
    const admins = (await rest(stack, admin).get('skills')).body.data.find(
      (skill: { name: string }) => skill.name === NAME,
    );
    expect(admins).toMatchObject({ restricted: true, level: 'manage' });
    expect((await rest(stack, a).get(`skills/${NAME}`)).body).toMatchObject({
      owner: { id: aId },
      restricted: true,
      level: 'edit',
    });
    expect(
      (await rest(stack, b).get('skills')).body.data.map((skill: { name: string }) => skill.name),
    ).not.toContain(NAME);
  });
});
