// DEV-32584: an admin approves a member for the board, and the board reads who is approved. On the
// real database, as the API's role: the callers are those the sign-in makes.
import { type Caller, SCOPES } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listBoardPeople, setBoardGithub } from '../../src/identity/board-people.ts';
import {
  addMember,
  leaveWorkspace,
  removeMember,
  updateMember,
} from '../../src/identity/members.ts';
import type { Ctx } from '../../src/index.ts';
import { testCaller } from '../helpers.ts';

let database: TestDatabase;
let seed: ReturnType<TestDatabase['connect']>; // superuser: row-level security does not apply
let ctx: Ctx;
const id = {} as Record<
  'ws' | 'other' | 'root' | 'ed' | 'vi' | 'both' | 'boss' | 'rootBot' | 'edBot' | 'teamBot',
  string
>;

async function one(query: SQL): Promise<string> {
  return ((await seed.execute<{ id: string }>(query))[0] as { id: string }).id;
}
type Role = 'admin' | 'editor' | 'viewer';
const ALL = [...SCOPES];
const person = (principalId: string, role: Role, more: Partial<Caller> = {}): Caller =>
  testCaller({ principalId, role, workspaceId: id.ws, workspaceSlug: 'kenso', ...more });
const admin = () => person(id.root, 'admin');
/** The admin of the workspace other, who is nobody in kenso. */
const boss = () => person(id.boss, 'admin', { workspaceId: id.other, workspaceSlug: 'other' });
/** The key of an agent a person owns: it acts as them, with their role. */
const agentOf = (principalId: string, owner: string, role: Role): Caller =>
  person(principalId, role, { kind: 'agent', email: null, ownerPrincipalId: owner, actsAs: owner });
/** The key of an agent that belongs to the workspace, as the board's are: `write` alone. */
const board = (more: Partial<Caller> = {}): Caller =>
  testCaller({
    principalId: id.teamBot,
    kind: 'agent',
    email: null,
    role: null,
    workspaceId: id.ws,
    workspaceSlug: 'kenso',
    scopes: ['write'],
    pathPrefix: 'coding-agents',
    ...more,
  });

/** What the row holds, as the owner of the database reads it. */
async function stored(principalId: string, workspace = id.ws): Promise<string | null | undefined> {
  const [row] = await seed.execute<{ github: string | null }>(sql`
    select board_github as github from workspace_members
     where workspace_id = ${workspace} and principal_id = ${principalId}`);
  return row?.github;
}
/** The detail of every member.board event so far, oldest first. */
async function events(): Promise<unknown[]> {
  const rows = await seed.execute<{ detail: unknown }>(sql`
    select detail from audit_events where action = 'member.board' order by seq`);
  return rows.map((row) => row.detail);
}
const listed = async (caller: Caller = admin()) => (await listBoardPeople(ctx, caller)).data;
const approve = (principalId: string, github: string | null, caller: Caller = admin()) =>
  setBoardGithub(ctx, caller, { principalId, github });

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin');
  ctx = { db: database.connect('app') } as unknown as Ctx; // onebrain_app
  const org = await one(sql`insert into organizations (name) values ('Kenso') returning id`);
  const workspace = (slug: string) =>
    one(sql`insert into workspaces (organization_id, name, slug) values (${org}, ${slug}, ${slug})
            returning id`);
  id.ws = await workspace('kenso');
  id.other = await workspace('other');
  const user = (name: string) =>
    one(sql`insert into principals (kind, email, display_name, subject)
            values ('user', ${`${name}@test`}, ${name}, ${`sub-${name}`}) returning id`);
  for (const name of ['root', 'ed', 'vi', 'both', 'boss'] as const) id[name] = await user(name);
  // both is a member of the two workspaces. boss is the admin of other, and nobody in kenso.
  await seed.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${id.ws}, ${id.root}, 'admin'), (${id.ws}, ${id.ed}, 'editor'),
           (${id.ws}, ${id.vi}, 'viewer'), (${id.ws}, ${id.both}, 'editor'),
           (${id.other}, ${id.boss}, 'admin'), (${id.other}, ${id.both}, 'editor')`);
  const agent = (name: string, owner: string | null) =>
    one(sql`insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
            values ('agent', ${name}, ${id.ws}, ${owner ? 'user' : 'workspace'}, ${owner})
            returning id`);
  id.rootBot = await agent('root-claude', id.root);
  id.edBot = await agent('ed-claude', id.ed);
  id.teamBot = await agent('board', null);
});
afterAll(() => database?.drop()); // closes every pool

describe('approving', () => {
  it('has nobody approved, also right after a person is added', async () => {
    const added = await addMember(ctx, admin(), { email: 'new@test', role: 'admin' });
    expect(await stored(added.principalId)).toBeNull();
    expect(await listed()).toEqual([]);
    await removeMember(ctx, admin(), { principalId: added.principalId });
  });

  it('lets an admin approve, change and take back, each with an event that holds no address', async () => {
    await approve(id.ed, '  Ed.Hub@GitHub.Test ');
    expect(await stored(id.ed)).toBe('ed.hub@github.test'); // trimmed, in small letters
    expect(await listed()).toEqual([
      {
        principalId: id.ed,
        email: 'ed@test',
        name: 'ed',
        github: 'ed.hub@github.test',
        githubId: null,
      },
    ]);
    await approve(id.ed, 'ed@other.test');
    expect((await listed())[0]?.github).toBe('ed@other.test');
    await approve(id.ed, null);
    expect([await stored(id.ed), await listed()]).toEqual([null, []]);

    expect(await events()).toEqual([{ approved: true }, { approved: true }, { approved: false }]);
    const [log] = await seed.execute<{ text: string }>(
      sql`select json_agg(e)::text as text from audit_events e`,
    );
    expect(log?.text).toContain('member.board');
    expect(log?.text).not.toMatch(/github\.test|other\.test/i);
    // The database's own record of the row (access.change) says whether, and that it changed.
    const rows = await seed.execute<{ was: unknown; now: unknown }>(sql`
      select detail #> '{before,board_github}' as was, detail #> '{after,board_github}' as now
        from audit_events
       where action = 'access.change' and detail ->> 'op' = 'update'
         and detail #>> '{after,principal_id}' = ${id.ed}
       order by seq`);
    expect(rows.map(({ was, now }) => [was, now])).toEqual([
      [false, true],
      [true, 'changed'],
      [true, false],
    ]);
  });

  it('works for a viewer and an admin as for an editor: it is no role', async () => {
    await approve(id.vi, 'vi@github.test');
    await approve(id.root, 'root@github.test');
    expect((await listed()).map((one) => one.email)).toEqual(['root@test', 'vi@test']);
    await updateMember(ctx, admin(), { principalId: id.vi, role: 'editor' });
    expect(await stored(id.vi)).toBe('vi@github.test'); // another role keeps it
    await updateMember(ctx, admin(), { principalId: id.vi, role: 'viewer' });
    await approve(id.vi, null);
    await approve(id.root, null);
  });

  it('refuses everybody but a person who is an admin of the workspace', async () => {
    const before = await events();
    const ADMIN = 'Only a workspace admin can do this';
    const PERSON = 'Only a person can do this, not an agent';
    const cases: [string, Caller, string, string][] = [
      ['an editor', person(id.both, 'editor'), 'forbidden', ADMIN],
      ['the member themselves', person(id.ed, 'editor'), 'forbidden', ADMIN],
      ['a viewer', person(id.vi, 'viewer'), 'forbidden', ADMIN],
      ["an editor's agent", agentOf(id.edBot, id.ed, 'editor'), 'forbidden', PERSON],
      ["an admin's agent", agentOf(id.rootBot, id.root, 'admin'), 'forbidden', PERSON],
      ["the workspace's agent", board(), 'forbidden', PERSON],
      ["the workspace's agent with every scope", board({ scopes: ALL }), 'forbidden', PERSON],
      // A board's token is its person with an editor's role at most (board-sign-in.ts).
      ["an admin's board", person(id.root, 'editor', { board: true }), 'forbidden', ADMIN],
      [
        'an admin who may only read',
        person(id.root, 'admin', { scopes: ['read'] }),
        'insufficient_scope',
        'write scope',
      ],
      // An admin of another workspace finds no such member there: ed's row in kenso stays.
      ['an admin of another workspace', boss(), 'not_found', 'No such member'],
    ];
    for (const [who, caller, code, message] of cases) {
      for (const github of ['taken@github.test', null]) {
        await expect(approve(id.ed, github, caller), who).rejects.toMatchObject({
          code,
          message: expect.stringContaining(message),
        });
      }
    }
    // Take it back as well: nobody above can end an approval either.
    await approve(id.ed, 'ed@github.test');
    for (const [who, caller] of cases) {
      await expect(approve(id.ed, null, caller), who).rejects.toThrow();
    }
    expect(await stored(id.ed)).toBe('ed@github.test');
    expect(await events()).toEqual([...before, { approved: true }]);
    await approve(id.ed, null);
  });

  it('is refused by the database too for a board that calls itself an admin', async () => {
    // What requireAdmin stands on is the caller's role. Below it the policy of workspace_members
    // asks the database, where a board is an editor at most (app_board, sql/01-settings.sql).
    const forged = person(id.root, 'admin', { board: true });
    await expect(approve(id.ed, 'forged@github.test', forged)).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(await stored(id.ed)).toBeNull();
  });

  it('refuses a person who is no member, with no event', async () => {
    const before = await events();
    await expect(approve(id.boss, 'boss@github.test')).rejects.toMatchObject({
      code: 'not_found',
      message: 'No such member',
    });
    expect(await stored(id.boss, id.other)).toBeNull();
    expect(await events()).toEqual(before);
  });

  it('refuses what is no address, and letters that only look like others', async () => {
    const before = await events();
    const wrong = [
      '',
      '   ',
      'ed',
      'ed@',
      '@github.test',
      'ed hub@github.test',
      'ed@github .test',
      'ed@git\nhub.test',
      'ed@github.test\0',
      'ed@github.test, vi@github.test',
      '\u0435d@github.test', // a Cyrillic е
      'ed@g\u0456thub.test', // a Cyrillic і
      '\uff45d@github.test', // a full-width e
      'ed@github.test\u200b', // a space of no width
      `${'e'.repeat(310)}@github.test`,
    ];
    for (const github of wrong) {
      await expect(approve(id.ed, github), JSON.stringify(github)).rejects.toMatchObject({
        code: 'invalid_request',
        message: 'Give the whole email address',
      });
    }
    expect([await stored(id.ed), await events()]).toEqual([null, before]);
  });

  it('refuses a second member with the same address, in whatever letters', async () => {
    await approve(id.ed, 'One@GitHub.test');
    const before = await events();
    for (const github of ['one@github.test', 'ONE@GITHUB.TEST', ' One@github.Test ']) {
      await expect(approve(id.vi, github)).rejects.toMatchObject({
        code: 'conflict',
        message: 'Another member is approved with that address already',
      });
    }
    expect([await stored(id.vi), await events()]).toEqual([null, before]);
    await approve(id.ed, 'ONE@github.test'); // their own, again
    expect(await stored(id.ed)).toBe('one@github.test');

    // Free again once it is taken back.
    await approve(id.ed, null);
    await approve(id.vi, 'one@github.test');
    expect((await listed()).map((one) => one.email)).toEqual(['vi@test']);
    await approve(id.vi, null);
  });

  it('refuses the same address in the database, were it written past the code', async () => {
    await approve(id.ed, 'one@github.test');
    await expect(
      seed.execute(sql`
        update workspace_members set board_github = 'one@github.test'
         where workspace_id = ${id.ws} and principal_id = ${id.vi}`),
    ).rejects.toMatchObject({ cause: { constraint_name: 'workspace_members_board_github_idx' } });
    await approve(id.ed, null);
  });
});

describe('the list', () => {
  beforeAll(async () => {
    await approve(id.vi, 'vi@github.test');
    await approve(id.ed, 'ed@github.test');
  });
  afterAll(async () => {
    await approve(id.vi, null);
    await approve(id.ed, null);
  });
  const both = () => [
    { principalId: id.ed, email: 'ed@test', name: 'ed', github: 'ed@github.test', githubId: null },
    { principalId: id.vi, email: 'vi@test', name: 'vi', github: 'vi@github.test', githubId: null },
  ];

  it("is read by the workspace's agent with write alone, with no scope, and while paused", async () => {
    expect(await listed(board())).toEqual(both()); // by email
    expect(await listed(board({ scopes: [] }))).toEqual(both());
    expect(await listed(board({ keyPausedAt: '2026-12-30T10:00:00.000Z' }))).toEqual(both());
    expect(await listed(board({ pathPrefix: null }))).toEqual(both());
  });

  it('is read by a person who is an admin, and records no event', async () => {
    const count = async () =>
      (await seed.execute<{ n: number }>(sql`select count(*)::int as n from audit_events`))[0]?.n;
    const before = await count();
    expect(await listed(admin())).toEqual(both());
    expect(await listed(board())).toEqual(both());
    expect(await count()).toBe(before);
  });

  it("is refused to a person's agent, an editor, a viewer and a board's token", async () => {
    const ADMIN = 'Only a workspace admin can do this';
    const PERSON = 'Only a person can do this, not an agent';
    const cases: [string, Caller, string, string][] = [
      ["an editor's agent", agentOf(id.edBot, id.ed, 'editor'), 'forbidden', PERSON],
      ["an admin's agent", agentOf(id.rootBot, id.root, 'admin'), 'forbidden', PERSON],
      [
        "an admin's agent with every scope",
        { ...agentOf(id.rootBot, id.root, 'admin'), scopes: ALL },
        'forbidden',
        PERSON,
      ],
      ['an editor', person(id.ed, 'editor'), 'forbidden', ADMIN],
      ['a viewer', person(id.vi, 'viewer'), 'forbidden', ADMIN],
      ["an admin's board", person(id.root, 'editor', { board: true }), 'forbidden', ADMIN],
      [
        'an admin who may not read',
        person(id.root, 'admin', { scopes: ['write'] }),
        'insufficient_scope',
        'read scope',
      ],
    ];
    for (const [who, caller, code, message] of cases) {
      await expect(listed(caller), who).rejects.toMatchObject({
        code,
        message: expect.stringContaining(message),
      });
    }
  });

  it('never holds a member of another workspace, with the same person approved there', async () => {
    // both is approved in other, with the address ed has in kenso, and not in kenso.
    await approve(id.both, 'ed@github.test', boss());
    await approve(id.boss, 'boss@github.test', boss());
    expect(await stored(id.both, id.other)).toBe('ed@github.test');
    expect(await stored(id.both)).toBeNull();
    expect(await listed()).toEqual(both());
    expect(await listed(board())).toEqual(both());
    expect((await listed(boss())).map((one) => [one.email, one.github])).toEqual([
      ['boss@test', 'boss@github.test'],
      ['both@test', 'ed@github.test'],
    ]);
    // Approved in kenso too, each workspace says its own address.
    await approve(id.both, 'both@github.test');
    expect((await listed()).map((one) => one.github)).toContain('both@github.test');
    expect((await listed(boss())).map((one) => one.github)).not.toContain('both@github.test');
    // And taking it back there leaves it here.
    await approve(id.both, null, boss());
    await approve(id.boss, null, boss());
    expect(await stored(id.both)).toBe('both@github.test');
    await approve(id.both, null);
  });

  it('leaves out a person who was deleted', async () => {
    await seed.execute(sql`update principals set deleted_at = now() where id = ${id.vi}`);
    try {
      expect((await listed(board())).map((one) => one.email)).toEqual(['ed@test']);
    } finally {
      await seed.execute(sql`update principals set deleted_at = null where id = ${id.vi}`);
    }
  });
});

describe('the end of a membership', () => {
  it('ends the approval of a person who is removed, also when they are added again', async () => {
    const added = await addMember(ctx, admin(), { email: 'gone@test', role: 'editor' });
    await approve(added.principalId, 'gone@github.test');
    expect((await listed()).map((one) => one.email)).toEqual(['gone@test']);
    await removeMember(ctx, admin(), { principalId: added.principalId });
    expect(await listed()).toEqual([]);
    const again = await addMember(ctx, admin(), { email: 'gone@test', role: 'editor' });
    expect(again.principalId).toBe(added.principalId); // the same person
    expect([await stored(again.principalId), await listed()]).toEqual([null, []]);
    // The address is free for somebody else meanwhile.
    await approve(id.ed, 'gone@github.test');
    await approve(id.ed, null);
    await removeMember(ctx, admin(), { principalId: added.principalId });
  });

  it('ends the approval of a person who leaves, also when they are added again', async () => {
    const added = await addMember(ctx, admin(), { email: 'left@test', role: 'viewer' });
    await approve(added.principalId, 'left@github.test');
    await leaveWorkspace(ctx, person(added.principalId, 'viewer'));
    expect(await listed()).toEqual([]);
    const again = await addMember(ctx, admin(), { email: 'left@test', role: 'viewer' });
    expect([await stored(again.principalId), await listed()]).toEqual([null, []]);
    await removeMember(ctx, admin(), { principalId: added.principalId });
  });
});
