import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type Caller, type Db, type Sql, type Tx, withPrincipal } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { explainAccess } from '../../src/access/explain.ts';
import { testCaller } from '../helpers.ts';

type Person = 'admin' | 'a' | 'b' | 'v' | 'removed' | 'gone' | 'out';
type Name = Person | 'aClaude' | 'ciBot' | 'teamBot';
type Answer = {
  found: boolean;
  level?: string;
  writePolicy?: string;
  reason?: string;
  restrictedAt?: string | null;
  subject?: Record<string, unknown>;
  grants?: {
    grantId: string;
    nodeId: string;
    role: string;
    through: string;
    groupId: string | null;
  }[];
};

// Everyone the API gives a transaction on the workspace, with the role their caller carries.
const SIGNED_IN: [Name, Caller['role']][] = [
  ['admin', 'admin'],
  ['a', 'editor'],
  ['b', 'editor'],
  ['v', 'viewer'],
  ['aClaude', 'editor'], // a's agent: reads as a
  ['ciBot', null], // workspace-owned, a grant on ops
  ['teamBot', null], // workspace-owned, in the group bots
];
const EVERYONE: Name[] = [
  'admin',
  'a',
  'b',
  'v',
  'removed',
  'gone',
  'out',
  'aClaude',
  'ciBot',
  'teamBot',
];

let database: TestDatabase;
let seed: Sql; // superuser: policies do not apply
let app: Db; // onebrain_app
let ws: string;
let otherNode: string;
const who = {} as Record<Name, string>;
const node: Record<string, string> = {}; // by path; a private node by '<owner>:<path>'

const id = (key: string): string => {
  const found = node[key];
  if (!found) throw new Error(`No node ${key} in the fixture`);
  return found;
};
// Whose access applies: an owned agent has its person's.
const acting = (name: Name): string => (name === 'aClaude' ? who.a : who[name]);
// A private node that is not the admin's: the admin gets found false for it, whoever it asks about.
const othersPrivate = (key: string): boolean => key.includes(':') && !key.startsWith('admin:');

function callerOf(name: Name): Caller {
  const owner = name === 'aClaude' ? who.a : null;
  return testCaller({
    principalId: who[name],
    kind: name === 'aClaude' || name === 'ciBot' || name === 'teamBot' ? 'agent' : 'user',
    displayName: name,
    email: name === 'aClaude' || name === 'ciBot' || name === 'teamBot' ? null : `${name}@test`,
    workspaceId: ws,
    workspaceSlug: 'kenso',
    role: SIGNED_IN.find(([signedIn]) => signedIn === name)?.[1] ?? null,
    ownerPrincipalId: owner,
    actsAs: owner ?? who[name],
  });
}

const ask = async (tx: Tx, principal: string, nodeId: string): Promise<Answer> => {
  const rows = await tx.execute<{ answer: Answer }>(
    sql`select explain_access(${principal}::uuid, ${nodeId}::uuid) as answer`,
  );
  return rows[0]?.answer as Answer;
};
/** explain_access(principal, node), asked inside withPrincipal as `asker`. */
const explain = (asker: Name, principal: string, nodeId: string): Promise<Answer> =>
  withPrincipal(app, callerOf(asker), (tx) => ask(tx, principal, nodeId));
/** The SQLSTATE a query failed with, or null when it did not fail. */
const pgCode = async (promise: Promise<unknown>): Promise<string | null> => {
  try {
    await promise;
    return null;
  } catch (error) {
    const cause = (error as { cause?: unknown }).cause ?? error;
    return (cause as { code?: string }).code ?? 'no code';
  }
};

async function addNode(
  path: string,
  opts: { access?: 'restricted'; privateTo?: Person; deleted?: boolean; version?: number } = {},
) {
  const key = (p: string) => (opts.privateTo ? `${opts.privateTo}:${p}` : p);
  const parts = path.split('/');
  const ancestors = parts.slice(0, -1).map((_, i) => id(key(parts.slice(0, i + 1).join('/'))));
  const kind = path.endsWith('.md') ? 'file' : 'folder';
  const [row] = await seed`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy, current_version, deleted_at)
    values (${ws}, ${ancestors.at(-1) ?? null}, ${kind}, ${parts.at(-1) ?? path}, ${path}, ${`{${ancestors.join(',')}}`}::uuid[],
            ${who[opts.privateTo ?? 'admin']}, ${opts.privateTo ? 'private' : 'workspace'},
            ${kind === 'folder' ? (opts.access ?? 'open') : null}, ${kind === 'folder' ? 'inherit' : null},
            ${kind === 'file' ? (opts.version ?? 1) : null},
            case when ${opts.deleted === true} then now() end)
    returning id`;
  node[key(path)] = row?.id;
}
const grant = (key: string, kind: 'principal' | 'group', grantee: string, role: string) =>
  seed`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
       values (${ws}, ${id(key)}, ${kind}, ${grantee}, ${role})`;

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin').$client;
  app = database.connect('app');
  const [org] =
    await seed`insert into organizations (name, region) values ('Kenso', 'eu') returning id`;
  const workspace = async (slug: string): Promise<string> =>
    (
      await seed`insert into workspaces (organization_id, name, slug) values (${org?.id}, ${slug}, ${slug}) returning id`
    )[0]?.id;
  ws = await workspace('kenso');

  const people: [Person, string | null][] = [
    ['admin', 'admin'],
    ['a', 'editor'],
    ['b', 'editor'], // in no group
    ['v', 'viewer'],
    ['removed', null], // was a member: no membership now, a group row and a grant left behind
    ['gone', 'editor'], // still a member row, but the principal is deleted
    ['out', null], // never a member, with a grant
  ];
  for (const [name, role] of people) {
    const [person] = await seed`
      insert into principals (kind, email, display_name) values ('user', ${`${name}@test`}, ${name}) returning id`;
    who[name] = person?.id;
    if (role) {
      await seed`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${who[name]}, ${role})`;
    }
  }
  await seed`update principals set deleted_at = now() where id = ${who.gone}`;
  const agents: [Name, Person | null][] = [
    ['aClaude', 'a'],
    ['ciBot', null],
    ['teamBot', null],
  ];
  for (const [name, owner] of agents) {
    const [agent] = await seed`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', ${name}, ${ws}, ${owner ? 'user' : 'workspace'}, ${owner ? who[owner] : null}) returning id`;
    who[name] = agent?.id;
  }
  const group = async (name: string, members: Name[]): Promise<string> => {
    const [row] =
      await seed`insert into groups (workspace_id, name) values (${ws}, ${name}) returning id`;
    for (const member of members) {
      await seed`insert into group_members (workspace_id, group_id, principal_id) values (${ws}, ${row?.id}, ${who[member]})`;
    }
    return row?.id;
  };
  const acmeTeam = await group('acme-team', ['a', 'removed']);
  const bots = await group('bots', ['teamBot']);

  await addNode('notes');
  await addNode('notes/team.md');
  await addNode('notes/pending.md', { version: 0 }); // a proposed new file: no version yet
  await addNode('notes/drafts');
  await addNode('notes/drafts/plan.md');
  await addNode('notes/gone.md', { deleted: true });
  await addNode('clients');
  await addNode('clients/acme', { access: 'restricted' });
  await addNode('clients/acme/overview.md');
  await addNode('clients/acme/pricing.md');
  await addNode('clients/acme/legal', { access: 'restricted' });
  await addNode('clients/acme/legal/contract.md');
  await addNode('ops', { access: 'restricted' });
  await addNode('ops/runbook.md');
  await addNode('vault', { access: 'restricted' }); // no grant: admins only
  await addNode('vault/secret.md');
  await addNode('old', { deleted: true });
  await addNode('old/x.md'); // not deleted itself, under a deleted folder
  for (const [owner, file] of [
    ['a', 'notes.md'],
    ['b', 'journal.md'],
    ['admin', 'todo.md'],
    ['gone', 'old-notes.md'],
  ] as const) {
    await addNode('me', { privateTo: owner });
    await addNode(`me/${file}`, { privateTo: owner });
  }

  await grant('clients/acme', 'group', acmeTeam, 'edit');
  await grant('clients/acme', 'principal', who.removed, 'view'); // left behind
  await grant('clients/acme/pricing.md', 'principal', who.b, 'view'); // one file, one person
  await grant('clients/acme/legal', 'principal', who.v, 'view');
  await grant('clients/acme/legal', 'group', bots, 'view');
  await grant('ops', 'principal', who.ciBot, 'view');
  await grant('ops', 'principal', who.aClaude, 'view'); // the policy refuses this one; it gives nothing
  await grant('ops/runbook.md', 'principal', who.b, 'edit');
  await grant('notes', 'principal', who.out, 'view'); // to someone who is not a member

  const otherWs = await workspace('other');
  const [stranger] = await seed`
    insert into principals (kind, email, display_name) values ('user', 'stranger@test', 'stranger') returning id`;
  await seed`insert into workspace_members (workspace_id, principal_id, role) values (${otherWs}, ${stranger?.id}, 'admin')`;
  const [folder] = await seed`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id, access, write_policy)
    values (${otherWs}, 'folder', 'notes', 'notes', ${stranger?.id}, 'open', 'inherit') returning id`;
  otherNode = folder?.id;
});
afterAll(async () => {
  await database?.drop();
});

describe('explain_access agrees with the real rule', () => {
  it('gives every principal that can sign in the level node_access gives it, on every node', async () => {
    for (const [name] of SIGNED_IN) {
      const real: Record<string, string | null> = {};
      await withPrincipal(app, callerOf(name), async (tx) => {
        for (const [key, nodeId] of Object.entries(node)) {
          const rows = await tx.execute<{ level: string | null }>(
            sql`select node_access(${nodeId}::uuid) as level`,
          );
          real[key] = rows[0]?.level ?? null;
        }
      });
      await withPrincipal(app, callerOf('admin'), async (tx) => {
        for (const [key, nodeId] of Object.entries(node)) {
          const answer = await ask(tx, who[name], nodeId);
          if (othersPrivate(key)) {
            expect(answer, `${name} on ${key}`).toEqual({ found: false });
          } else {
            expect(answer.level, `${name} on ${key}`).toBe(real[key] ?? 'none');
          }
        }
      });
    }
  });

  it('answers a principal about itself exactly where node_access lets it read', async () => {
    for (const [name] of SIGNED_IN) {
      if (name === 'admin') continue; // an admin is answered for hidden nodes too: the case above
      await withPrincipal(app, callerOf(name), async (tx) => {
        for (const [key, nodeId] of Object.entries(node)) {
          const rows = await tx.execute<{ level: string | null }>(
            sql`select node_access(${nodeId}::uuid) as level`,
          );
          const real = rows[0]?.level ?? null;
          const answer = await ask(tx, who[name], nodeId);
          if (real === null) {
            expect(answer, `${name} on ${key}`).toEqual({ found: false });
          } else {
            expect(answer.level, `${name} on ${key}`).toBe(real);
          }
        }
      });
    }
  });

  it('says none exactly where readers_of does not list the principal, also for those who cannot sign in', async () => {
    await withPrincipal(app, callerOf('admin'), async (tx) => {
      for (const [key, nodeId] of Object.entries(node)) {
        if (othersPrivate(key)) continue;
        const readers = Array.from(
          await tx.execute<{ id: string }>(
            sql`select x as id from unnest(readers_of(${nodeId}::uuid)) as x`,
          ),
          (row) => row.id,
        );
        for (const name of EVERYONE) {
          const answer = await ask(tx, who[name], nodeId);
          expect(answer.level !== 'none', `${name} on ${key}`).toBe(readers.includes(acting(name)));
        }
      }
    });
  });
});

describe('explain_access names the rule that decided', () => {
  const cases: [string, Name, Name, string, string, string][] = [
    [
      'a restricted folder with no grant',
      'admin',
      'b',
      'clients/acme/overview.md',
      'none',
      'restricted_no_grant',
    ],
    ['a grant through a group', 'admin', 'a', 'clients/acme/overview.md', 'edit', 'grant'],
    ['a grant on one file', 'admin', 'b', 'clients/acme/pricing.md', 'view', 'grant'],
    ['an admin', 'admin', 'admin', 'vault/secret.md', 'manage', 'admin_role'],
    ['an editor in an open folder', 'admin', 'a', 'notes/team.md', 'edit', 'member_role'],
    ['a viewer in an open folder', 'admin', 'v', 'notes/team.md', 'view', 'member_role'],
    ['a workspace agent with no grant', 'admin', 'ciBot', 'notes/team.md', 'none', 'not_member'],
    ['a workspace agent with a grant', 'admin', 'ciBot', 'ops/runbook.md', 'view', 'grant'],
    ['a person who never was a member', 'admin', 'out', 'notes', 'none', 'not_member'],
    [
      'a removed member with a grant left behind',
      'admin',
      'removed',
      'clients/acme',
      'none',
      'not_member',
    ],
    ['a deleted principal', 'admin', 'gone', 'notes', 'none', 'principal_deleted'],
    ['a file under a deleted folder', 'admin', 'a', 'old/x.md', 'none', 'node_deleted'],
    [
      'an owned agent has its person level',
      'admin',
      'aClaude',
      'notes/team.md',
      'edit',
      'member_role',
    ],
    [
      'a grant to an owned agent gives nothing',
      'admin',
      'aClaude',
      'ops',
      'none',
      'restricted_no_grant',
    ],
    ['the owner of a private file', 'a', 'a', 'a:me/notes.md', 'manage', 'private_owner'],
    [
      'someone else on the asker own private file',
      'admin',
      'b',
      'admin:me/todo.md',
      'none',
      'private_owner',
    ],
  ];
  it.each(cases)('%s', async (_label, asker, subject, key, level, reason) => {
    expect(await explain(asker, who[subject], id(key))).toMatchObject({
      found: true,
      level,
      reason,
    });
  });

  it('describes the subject, the nearest restricted folder, the grants and the write policy', async () => {
    const b = await explain('admin', who.b, id('clients/acme/overview.md'));
    expect(b).toEqual({
      found: true,
      level: 'none',
      writePolicy: 'direct',
      subject: {
        id: who.b,
        kind: 'user',
        actsAs: null,
        role: 'editor',
        member: true,
        deleted: false,
      },
      restrictedAt: id('clients/acme'),
      grants: [],
      reason: 'restricted_no_grant',
    });
    const a = await explain('admin', who.a, id('clients/acme/legal/contract.md'));
    expect(a.restrictedAt).toBe(id('clients/acme/legal')); // the nearest one, not the first
    expect(a.grants).toEqual([
      {
        grantId: expect.any(String),
        nodeId: id('clients/acme'),
        role: 'edit',
        through: 'group',
        groupId: expect.any(String),
      },
    ]);
    const direct = await explain('admin', who.b, id('clients/acme/pricing.md'));
    expect(direct.grants).toEqual([
      {
        grantId: expect.any(String),
        nodeId: id('clients/acme/pricing.md'),
        role: 'view',
        through: 'direct',
        groupId: null,
      },
    ]);
    const agent = await explain('admin', who.aClaude, id('notes/team.md'));
    expect(agent.subject).toEqual({
      id: who.aClaude,
      kind: 'agent',
      actsAs: who.a,
      role: 'editor',
      member: true,
      deleted: false,
    });
    expect((await explain('admin', who.a, id('notes/team.md'))).restrictedAt).toBeNull();
  });

  it("neither counts nor lists a grant that names another workspace's group", async () => {
    // Nothing in the database stops such a grant: grants.grantee_id has no foreign key. The two groups
    // have the same member, so only the workspace they are in tells them apart.
    const [other] = await seed`select workspace_id as id from nodes where id = ${otherNode}`;
    const group = async (workspace: string, name: string): Promise<string> => {
      const [row] =
        await seed`insert into groups (workspace_id, name) values (${workspace}, ${name}) returning id`;
      await seed`insert into group_members (workspace_id, group_id, principal_id) values (${workspace}, ${row?.id}, ${who.b})`;
      return row?.id;
    };
    const groups = [await group(other?.id, 'away'), await group(ws, 'here')] as const;
    try {
      await grant('vault', 'group', groups[0], 'manage');
      const away = await explain('admin', who.b, id('vault/secret.md'));
      expect(away).toMatchObject({ level: 'none', reason: 'restricted_no_grant', grants: [] });
      await grant('vault', 'group', groups[1], 'manage'); // the same person, in a group of this workspace
      const here = await explain('admin', who.b, id('vault/secret.md'));
      expect(here).toMatchObject({ level: 'manage', reason: 'grant' });
      expect(here.grants?.map((one) => one.groupId)).toEqual([groups[1]]);
    } finally {
      await seed`delete from grants where grantee_id in ${seed(groups)}`;
      await seed`delete from groups where id in ${seed(groups)}`;
    }
  });

  it('names the role when a grant gives no more than the role does', async () => {
    await grant('notes/team.md', 'principal', who.v, 'view');
    try {
      const answer = await explain('admin', who.v, id('notes/team.md'));
      expect(answer).toMatchObject({ level: 'view', reason: 'member_role' });
      expect(answer.grants).toHaveLength(1); // listed all the same
    } finally {
      await seed`delete from grants where node_id = ${id('notes/team.md')} and grantee_id = ${who.v}`;
    }
  });
});

describe('who may ask explain_access, and what it hides', () => {
  it('refuses a member who asks about someone else, and an agent key of any person', async () => {
    expect(await pgCode(explain('b', who.a, id('notes/team.md')))).toBe('OB403');
    expect(await pgCode(explain('aClaude', who.b, id('notes/team.md')))).toBe('OB403');
  });

  it('lets an agent ask about itself and about the person it acts for', async () => {
    expect(await explain('aClaude', who.aClaude, id('notes/team.md'))).toMatchObject({
      level: 'edit',
    });
    expect(await explain('aClaude', who.a, id('a:me/notes.md'))).toMatchObject({
      level: 'manage',
      reason: 'private_owner',
    });
  });

  it('answers found false and nothing else for what the asker may not learn about', async () => {
    const nothing = { found: false };
    expect(await explain('b', who.b, id('clients/acme/overview.md'))).toEqual(nothing); // hidden
    expect(await explain('b', who.b, randomUUID())).toEqual(nothing); // no such node
    expect(await explain('b', who.b, otherNode)).toEqual(nothing); // another workspace
    expect(await explain('admin', who.a, otherNode)).toEqual(nothing);
    expect(await explain('admin', who.a, id('a:me/notes.md'))).toEqual(nothing); // private, for an admin too
    expect(await explain('admin', who.a, id('a:me'))).toEqual(nothing);
    expect(await explain('admin', randomUUID(), id('notes'))).toEqual(nothing); // no such principal
  });

  it('can run again, and stays definer, stable, pinned to public and granted to the app role only', async () => {
    const file = new URL('../../../db/sql/93-explain-access.sql', import.meta.url);
    await seed.begin(async (tx) => {
      await tx.unsafe('set local role onebrain_owner');
      await tx.unsafe(readFileSync(file, 'utf8'));
    });
    const rows = await seed`
      select p.prosecdef, p.provolatile, p.proconfig, pg_get_userbyid(p.proowner) as owner,
             has_function_privilege('public', p.oid, 'execute') as open,
             has_function_privilege('onebrain_app', p.oid, 'execute') as app,
             has_function_privilege('onebrain_loop', p.oid, 'execute') as loop,
             has_function_privilege('onebrain_worker', p.oid, 'execute') as worker
        from pg_proc p
       where p.pronamespace = 'public'::regnamespace and p.proname = 'explain_access'`;
    expect(rows).toHaveLength(1);
    expect({ ...rows[0] }).toMatchObject({
      prosecdef: true,
      provolatile: 's',
      proconfig: ['search_path=public, pg_temp'],
      owner: 'onebrain_owner',
      open: false,
      app: true,
      loop: false,
      worker: false,
    });
  });
});

describe('explainAccess', () => {
  const as = (asker: Name, subject: Name, path: string, action: 'read' | 'write' = 'read') =>
    withPrincipal(app, callerOf(asker), (tx) =>
      explainAccess(tx, callerOf(asker), { principalId: who[subject], path, action }),
    );

  it('says an agent write waits for review only where a folder is set to review', async () => {
    await seed`update nodes set write_policy = 'review' where workspace_id = ${ws} and path = 'notes/drafts'`;
    const answer = await as('admin', 'aClaude', 'notes/drafts/plan.md', 'write');
    expect(answer).toMatchObject({
      writePolicy: 'review',
      need: {
        text: "Nothing more: the write is accepted and waits for a person's review.",
        command: null,
      },
    });
    await seed`update nodes set write_policy = 'inherit' where workspace_id = ${ws} and path = 'notes/drafts'`;
  });

  it('says what is missing in a restricted folder, with the command that gives it', async () => {
    const read = await as('admin', 'b', 'clients/acme/overview.md');
    expect(read).toMatchObject({
      found: true,
      path: 'clients/acme/overview.md',
      action: 'read',
      nodeId: id('clients/acme/overview.md'),
      subject: {
        id: who.b,
        kind: 'user',
        name: 'b@test',
        actsAs: null,
        role: 'editor',
        member: true,
        deleted: false,
      },
      level: 'none',
      writePolicy: 'direct',
      reason: 'restricted_no_grant',
      restrictedAt: 'clients/acme',
      grants: [],
      keys: null,
    });
    expect(read.why).toEqual([
      'clients/acme is restricted. Roles do not reach inside it.',
      'No grant on clients/acme or above names b@test or a group they are in.',
    ]);
    expect(read.need).toEqual({
      text: 'A grant of view on clients/acme or below, to b@test or a group they are in. A manager of that folder or a workspace admin gives it.',
      command: 'onebrain admin grants put clients/acme --principal b@test --role view',
    });
    const write = await as('admin', 'b', 'clients/acme/overview.md', 'write');
    expect(write.need?.command).toBe(
      'onebrain admin grants put clients/acme --principal b@test --role edit',
    );
  });

  it('turns grant ids into the path and the group name', async () => {
    const a = await as('admin', 'a', 'clients/acme/legal/contract.md');
    expect(a).toMatchObject({
      level: 'edit',
      reason: 'grant',
      restrictedAt: 'clients/acme/legal',
      need: null,
    });
    expect(a.grants).toEqual([
      {
        grantId: expect.any(String),
        path: 'clients/acme',
        role: 'edit',
        through: 'group',
        group: 'acme-team',
      },
    ]);
    expect(a.why).toEqual([
      'clients/acme/legal is restricted. Roles do not reach inside it.',
      'A grant of edit on clients/acme to the group acme-team reaches a@test.',
    ]);
    const b = await as('admin', 'b', 'clients/acme/pricing.md');
    expect(b.grants).toEqual([
      {
        grantId: expect.any(String),
        path: 'clients/acme/pricing.md',
        role: 'view',
        through: 'direct',
        group: null,
      },
    ]);
    expect(b.why).toContain('A grant of view on clients/acme/pricing.md to b@test reaches b@test.');
  });

  it('says what a reader needs to write', async () => {
    const open = await as('admin', 'v', 'notes/team.md', 'write');
    expect(open.why).toEqual([
      'v@test is a member with the viewer role, and no folder on the way to notes/team.md is restricted.',
      'v@test can read notes/team.md but not change it.',
    ]);
    expect(open.need).toEqual({
      text: 'The editor role, or a grant of edit on the file or a folder above it.',
      command: 'onebrain admin grants put notes/team.md --principal v@test --role edit',
    });
    const restricted = await as('admin', 'b', 'clients/acme/pricing.md', 'write');
    expect(restricted.need?.text).toBe('A grant of edit on the file or a folder above it.');
    expect((await as('admin', 'v', 'notes/team.md')).need).toBeNull(); // reading needs nothing
  });

  it('explains an agent through its person, and lists its keys for a person who asks', async () => {
    const keyId = (tag: string) => `${tag}${randomBytes(6).toString('hex')}`.slice(0, 12);
    const add = (tag: string, prefix: string | null, extra: 'revoked' | 'expired' | null) => seed`
      insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes, path_prefix, expires_at, revoked_at)
      values (${ws}, ${who.aClaude}, ${keyId(tag)}, ${randomBytes(32).toString('hex')}, '{read,write}', ${prefix},
              case when ${extra === 'expired'} then now() - interval '1 day' end,
              case when ${extra === 'revoked'} then now() end)
      returning key_id`;
    await add('ac', 'notes', null);
    await add('re', null, 'revoked');
    await add('ex', 'clients', 'expired');
    const [paused] = await add('pa', null, null);
    await seed`update agent_keys set paused_at = now(), pause_reason = 'large_deletions' where key_id = ${paused?.key_id}`;

    const answer = await as('admin', 'aClaude', 'notes/team.md', 'write');
    expect(answer).toMatchObject({
      subject: {
        id: who.aClaude,
        kind: 'agent',
        name: 'aClaude',
        actsAs: { id: who.a, name: 'a@test' },
        role: 'editor',
      },
      level: 'edit',
      reason: 'member_role',
      writePolicy: 'direct',
      need: null,
    });
    expect(answer.why[0]).toBe("aClaude is an agent of a@test and has that person's access.");
    expect(
      answer.keys
        ?.map((key) => [key.state, key.pathPrefix, key.covers, key.scopes.join(',')])
        .sort(),
    ).toEqual([
      ['active', 'notes', true, 'read,write'],
      ['expired', 'clients', false, 'read,write'],
      ['paused', null, true, 'read,write'],
      ['revoked', null, true, 'read,write'],
    ]);
    // The agent asking about itself gets no key list: listing keys is a person's.
    expect((await as('aClaude', 'aClaude', 'notes/team.md')).keys).toBeNull();
    await seed`delete from agent_keys where agent_principal_id = ${who.aClaude}`;
  });

  it('explains a workspace agent, which reads only what a grant names', async () => {
    const answer = await as('admin', 'ciBot', 'notes/team.md');
    expect(answer).toMatchObject({ level: 'none', reason: 'not_member', keys: [] });
    expect(answer.why).toEqual([
      'ciBot is a workspace agent, not a member. Roles give it nothing: it reads only what a grant names.',
    ]);
    expect(answer.need).toEqual({
      text: 'A workspace agent needs a grant instead: view on notes/team.md or a folder above it.',
      command: 'onebrain admin grants put notes/team.md --principal ciBot --role view',
    });
  });

  it('answers a path under me/ that is not the subject own from the rule alone', async () => {
    const there = await as('admin', 'a', 'me/notes.md');
    const notThere = await as('admin', 'a', 'me/nothing-here.md');
    expect(there).toMatchObject({
      found: false,
      nodeId: null,
      level: null,
      reason: 'private_space',
      why: [
        'Paths under me/ are private to each person. Only they read their own. No role and no grant changes that.',
      ],
      need: null,
    });
    expect({ ...notThere, path: '' }).toEqual({ ...there, path: '' });
    // Its owner is answered.
    expect(await as('a', 'a', 'me/notes.md')).toMatchObject({
      found: true,
      level: 'manage',
      reason: 'private_owner',
    });
  });

  it('answers a hidden path and a missing one the same', async () => {
    const hidden = await as('b', 'b', 'clients/acme/overview.md');
    const missing = await as('b', 'b', 'clients/acme/nothing.md');
    expect(hidden).toMatchObject({
      found: false,
      nodeId: null,
      level: null,
      reason: 'not_found',
      why: [
        'Nothing readable at clients/acme/overview.md. It does not exist, or you have no access to it.',
      ],
    });
    const blank = (x: typeof hidden) => ({
      ...x,
      path: '',
      why: x.why.map((line) => line.replace(x.path, '')),
    });
    expect(blank(missing)).toEqual(blank(hidden));
    // A proposed new file with no version yet is not there, as in GET tree and GET files.
    expect(await as('admin', 'a', 'notes/pending.md')).toMatchObject({
      found: false,
      reason: 'not_found',
    });
  });

  it('throws not_found for a principal that is not of this workspace', async () => {
    await expect(
      withPrincipal(app, callerOf('admin'), (tx) =>
        explainAccess(tx, callerOf('admin'), {
          principalId: randomUUID(),
          path: 'notes',
          action: 'read',
        }),
      ),
    ).rejects.toMatchObject({ code: 'not_found', message: 'No such member or agent' });
  });
});
