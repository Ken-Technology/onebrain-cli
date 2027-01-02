// Task 72b: GET analytics/people, GET analytics/skills and GET analytics/skills/{name} read
// activity_daily, never the audit log's rows, and follow the privacy rule: an admin sees every
// person and who pulled a skill; anyone else sees their own row and no names. b@test is outside
// acme-team and cannot read clients/acme: the skill there is in none of b@test's lists, and its
// numbers answer b@test what a missing skill answers. A person who is not a member of a workspace
// gets what a workspace that does not exist gets. Counts are inserted as the owner role, as the
// activity rollup writes them.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Reply, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

const skillMd = (name: string) =>
  `---\nname: ${name}\ndescription: Use when a new client signs.\n---\n# ${name}\nSend the welcome pack.\n`;
/** A reply with the typed name replaced: a hidden skill must answer what a missing one does. */
const shape = (reply: Reply, typed: string) => ({
  status: reply.status,
  body: JSON.parse(JSON.stringify(reply.body).replaceAll(typed, '<typed>')),
});

describe('97. analytics of people and skills: own rows for members, names for admins (web 72b)', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };
  const ids = { ws: '', admin: '', a: '', b: '', playbook: '', onboarding: '' };

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    const other = await runCli(stack, ['admin', 'workspace', 'create', 'other'], {
      token: tokens.admin,
    });
    if (other.code !== 0) throw new Error(other.stderr);
    for (const [token, path] of [
      [tokens.a, 'clients/acme/skills/acme-playbook'],
      [tokens.admin, 'notes/skills/onboarding'],
    ] as const) {
      const name = path.split('/').pop() as string;
      const reply = await rest(stack, token).put('files', {
        path: `${path}/SKILL.md`,
        body: skillMd(name),
        baseVersion: 0,
      });
      expect(reply.status).toBe(200);
    }
    const [row] = await stack.adminSql`
      select w.id as ws,
             (select id from principals where email = 'admin@test') as admin,
             (select id from principals where email = 'a@test') as a,
             (select id from principals where email = 'b@test') as b,
             (select id from nodes where workspace_id = w.id and path = 'clients/acme/skills/acme-playbook') as playbook,
             (select id from nodes where workspace_id = w.id and path = 'notes/skills/onboarding') as onboarding
        from workspaces w where w.slug = 'kenso'`;
    Object.assign(ids, row);
    const add = (
      kind: string,
      actor: string,
      resource: string | null,
      count: number,
      via = 'rest',
    ) =>
      stack.adminSql`
        insert into activity_daily (workspace_id, day, kind, actor_id, via, resource_id, count, last_at)
        values (${ids.ws}, (now() at time zone 'UTC')::date, ${kind}, ${actor}, ${via}, ${resource}, ${count}, now())`;
    await add('skill_read', ids.a, ids.playbook, 2, 'mcp');
    await add('skill_read', ids.b, ids.onboarding, 1, 'cli');
    await add('search', ids.a, null, 3);
    await add('file_read', ids.a, null, 1); // a private read
  });
  afterAll(() => stack?.stop());
  const as = (token: string, workspace = 'kenso') => rest(stack, token, workspace);
  const person = (
    id: string,
    n: { searches?: number; fileReads?: number; skillReads?: number },
  ) => ({
    person: { id, displayName: expect.any(String) },
    kind: 'user',
    searches: n.searches ?? 0,
    fileReads: n.fileReads ?? 0,
    skillReads: n.skillReads ?? 0,
    memoriesSaved: 0,
    accepted: 0,
    lastActiveAt: n.searches || n.fileReads || n.skillReads ? expect.any(String) : null,
  });

  it('GET analytics/people: an admin sees every member, anyone else their own row only', async () => {
    const forAdmin = await as(tokens.admin).get('analytics/people');
    expect(forAdmin.status).toBe(200);
    expect(forAdmin.body.data).toEqual([
      person(ids.a, { searches: 3, fileReads: 1, skillReads: 2 }),
      person(ids.b, { skillReads: 1 }),
      person(ids.admin, {}),
    ]);
    expect((await as(tokens.a).get('analytics/people')).body.data).toEqual([
      person(ids.a, { searches: 3, fileReads: 1, skillReads: 2 }),
    ]);
    expect((await as(tokens.b).get('analytics/people?days=7')).body.data).toEqual([
      person(ids.b, { skillReads: 1 }),
    ]);
    expect((await as(tokens.b).get('analytics/people?days=5')).status).toBe(400);
  });

  it('GET analytics/skills: each member sees the skills they can read, most pulled first', async () => {
    const skills = async (token: string) =>
      (await as(token).get('analytics/skills')).body.data.map(
        (row: { name: string; path: string; reads: number; readers: number }) => [
          row.name,
          row.path,
          row.reads,
          row.readers,
        ],
      );
    expect(await skills(tokens.a)).toEqual([
      ['acme-playbook', 'clients/acme/skills/acme-playbook', 2, 1],
      ['onboarding', 'notes/skills/onboarding', 1, 1],
    ]);
    expect(await skills(tokens.b)).toEqual([['onboarding', 'notes/skills/onboarding', 1, 1]]);
  });

  it('GET analytics/skills/{name}: a reader gets the pulls, an admin also who pulled it, anyone else what a missing skill gets', async () => {
    const forA = await as(tokens.a).get('analytics/skills/acme-playbook?days=7');
    expect(forA.status).toBe(200);
    expect(forA.body).toMatchObject({ reads: 2, readers: 1, people: null });
    expect(forA.body.byDay).toHaveLength(7);
    expect(forA.body.byDay.at(-1)).toEqual({
      day: new Date().toISOString().slice(0, 10),
      rest: 0,
      mcp: 2,
      cli: 0,
      desktop: 0,
      unknown: 0,
    });
    const forAdmin = await as(tokens.admin).get('analytics/skills/acme-playbook');
    expect(forAdmin.body.people).toEqual([
      {
        person: { id: ids.a, displayName: expect.any(String) },
        reads: 2,
        lastReadAt: expect.any(String),
      },
    ]);
    const hidden = shape(await as(tokens.b).get('analytics/skills/acme-playbook'), 'acme-playbook');
    expect(hidden).toEqual(
      shape(await as(tokens.b).get('analytics/skills/no-such-skill'), 'no-such-skill'),
    );
    expect(hidden.status).toBe(404);
  });

  it('a person who is not a member of a workspace gets what a workspace that does not exist gets', async () => {
    for (const path of ['analytics/people', 'analytics/skills', 'analytics/skills/onboarding']) {
      const outside = await as(tokens.b, 'other').get(path);
      const missing = await as(tokens.b, 'no-such-workspace').get(path);
      expect(outside.status).toBe(404);
      expect([outside.status, outside.body]).toEqual([missing.status, missing.body]);
    }
  });
});
