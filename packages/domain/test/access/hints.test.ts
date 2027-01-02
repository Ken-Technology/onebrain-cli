import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import { type Caller, type Db, withPrincipal } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { explainAccess } from '../../src/access/explain.ts';
import { requirePath, requireScope } from '../../src/agents/scopes.ts';
import { bootstrap } from '../../src/bootstrap.ts';
import { LocalKeyStore } from '../../src/crypto/index.ts';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { restoreFile } from '../../src/files/restore.ts';
import { listVersions } from '../../src/files/versions.ts';
import { listGrants, putGrant } from '../../src/grants/grants.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { dismissImprovement } from '../../src/improvements/dismiss.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { forget } from '../../src/memories/forget.ts';
import { getMemory } from '../../src/memories/get.ts';
import { remember } from '../../src/memories/remember.ts';
import { getSkill } from '../../src/skills/get.ts';
import { createSource } from '../../src/sources/create.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import { createFolder } from '../../src/tree/folders.ts';
import { listTree } from '../../src/tree/list.ts';
import type { Ctx } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { storeProposal } from '../improvements/fixture.ts';

// The access field of three refusals (AMEM-107, hardening task 10). The tree:
//   clients/acme          restricted, edit for acme-team (a@test)
//   clients/acme/plan.md  a@test's file, with a pending proposal through MCP
//   clients/acme/sub      a view grant for b@test, under the folder b cannot see
//   projects, notes/shared.md   open
//   me/notes.md           a@test's private file
// b@test is an editor outside acme-team, v@test a viewer.

let database: TestDatabase;
let admin: Db;
let ctx: Ctx;
let workspaceId: string;
let owner: Caller;
let a: Caller;
let b: Caller;
let v: Caller;
let memoryId: string;
let improvementId: string;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  const keys = new LocalKeyStore(kekFile);
  const made = await bootstrap({
    databaseUrl: database.url,
    keys,
    org: 'Kenso',
    ownerEmail: 'admin@test',
    workspace: 'kenso',
  });
  workspaceId = made.workspaceId as string;
  const person = async (email: string, role: 'editor' | 'viewer'): Promise<Caller> => {
    const [row] = await admin.$client`
      with p as (insert into principals (kind, display_name, email) values ('user', ${email}, ${email}) returning id)
      insert into workspace_members (workspace_id, principal_id, role)
      select ${workspaceId}, p.id, ${role} from p returning principal_id`;
    return testCaller({ principalId: row?.principal_id, workspaceId, role, email });
  };
  owner = testCaller({ principalId: made.ownerPrincipalId, workspaceId, email: 'admin@test' });
  a = await person('a@test', 'editor');
  b = await person('b@test', 'editor');
  v = await person('v@test', 'viewer');
  ctx = {
    db: database.connect('app'),
    queue: { send: async () => 'job', insert: async () => null } as unknown as Ctx['queue'],
    keys,
    identity: {} as Ctx['identity'],
    embed: async () => null,
    env: loadEnv({}),
  };
  const [team] = await admin.$client`
    insert into groups (workspace_id, name) values (${workspaceId}, 'acme-team') returning id`;
  await admin.$client`
    insert into group_members (workspace_id, group_id, principal_id)
    values (${workspaceId}, ${team?.id}, ${a.principalId})`;
  await createFolder(ctx, owner, {
    path: 'clients/acme',
    access: 'restricted',
    writePolicy: 'review',
  });
  await putGrant(ctx, owner, { path: 'clients/acme', group: 'acme-team', role: 'edit' });
  await createFolder(ctx, owner, { path: 'clients/acme/sub' });
  await putGrant(ctx, owner, { path: 'clients/acme/sub', principal: 'b@test', role: 'view' });
  await createFolder(ctx, owner, { path: 'projects' });
  await putFile(ctx, owner, { path: 'notes/shared.md', body: 'shared', baseVersion: 0 });
  await putFile(ctx, a, { path: 'clients/acme/plan.md', body: 'plan one', baseVersion: 0 });
  await putFile(ctx, a, { path: 'me/notes.md', body: 'mine', baseVersion: 0 });
  memoryId = (await remember(ctx, a, { text: 'Acme renews in April', folder: 'clients/acme' }))
    .memory.id;
  // clients/acme is a review folder: a proposal stored there before writes were refused.
  const proposed = await storeProposal(
    ctx,
    { ...a, via: 'mcp' },
    { path: 'clients/acme/plan.md', body: 'plan two', baseVersion: 1 },
  );
  improvementId = proposed.improvement.id;
});
afterAll(() => database?.drop());

type Refusal = { code: string; message: string; extra: Record<string, unknown> };
const asRefusal = (error: unknown): Refusal => {
  const { code, message, extra } = error as Refusal;
  return { code, message, extra };
};
const refusal = async (promise: Promise<unknown>): Promise<Refusal> => {
  try {
    await promise;
  } catch (error) {
    return asRefusal(error);
  }
  throw new Error('Expected the call to fail');
};
const refusalOf = (fn: () => void): Refusal => {
  try {
    fn();
  } catch (error) {
    return asRefusal(error);
  }
  throw new Error('Expected the call to fail');
};
/** A refusal as text with the path the caller typed replaced: what the leak pack compares. */
const typed = (found: Refusal, path: string) => JSON.stringify(found).replaceAll(path, '<path>');
const pathHint = (path: string, upTo: string) =>
  `Nothing readable at ${path}. It does not exist, or you have no access to it. You can read down to ${upTo}. If it should exist, ask a workspace admin for view access.`;
const ID_HINT =
  'Nothing readable with this id. It does not exist, or it sits where you cannot read.';

describe('a 403 insufficient_scope', () => {
  it('names the scope a key lacks', () => {
    const reader = testCaller({ kind: 'agent', scopes: ['read'] });
    expect(refusalOf(() => requireScope(reader, 'write'))).toEqual({
      code: 'insufficient_scope',
      message: 'This key does not have the write scope',
      extra: { access: { need: { kind: 'scope', scope: 'write' } } },
    });
  });

  it('names the prefix a key is limited to', () => {
    const limited = testCaller({ kind: 'agent', pathPrefix: 'clients/acme' });
    expect(refusalOf(() => requirePath(limited, 'notes/shared.md'))).toEqual({
      code: 'insufficient_scope',
      message: 'This key is limited to clients/acme',
      extra: { access: { need: { kind: 'path_prefix', prefix: 'clients/acme' } } },
    });
  });
});

describe('a 404 by id', () => {
  it('gives the same hint for a hidden memory, a missing one and an id that is not a uuid', async () => {
    const expected = {
      code: 'not_found',
      message: 'No such memory',
      extra: { access: { hint: ID_HINT } },
    };
    expect(await refusal(getMemory(ctx, b, { id: memoryId }))).toEqual(expected);
    expect(await refusal(getMemory(ctx, b, { id: randomUUID() }))).toEqual(expected);
    expect(await refusal(getMemory(ctx, b, { id: 'not-a-uuid' }))).toEqual(expected);
    expect((await getMemory(ctx, a, { id: memoryId })).text).toBe('Acme renews in April');
  });

  it('gives the same hint for a hidden improvement, a missing one and an id that is not a uuid', async () => {
    const expected = {
      code: 'not_found',
      message: 'No such improvement',
      extra: { access: { hint: ID_HINT } },
    };
    expect(await refusal(getImprovement(ctx, b, { id: improvementId }))).toEqual(expected);
    expect(await refusal(getImprovement(ctx, b, { id: randomUUID() }))).toEqual(expected);
    expect(await refusal(getImprovement(ctx, b, { id: 'not-a-uuid' }))).toEqual(expected);
    expect((await getImprovement(ctx, a, { id: improvementId })).newBody).toBe('plan two');
  });
});

describe('a 404 by path', () => {
  it('gives b the same 404 for a hidden file and a missing one beside it, readable up to clients', async () => {
    const hidden = await refusal(getFile(ctx, b, { path: 'clients/acme/plan.md' }));
    const missing = await refusal(getFile(ctx, b, { path: 'clients/acme/nothing.md' }));
    expect(hidden).toEqual({
      code: 'not_found',
      message: 'No such file',
      extra: {
        access: { readableUpTo: 'clients', hint: pathHint('clients/acme/plan.md', 'clients') },
      },
    });
    expect(typed(hidden, 'clients/acme/plan.md')).toBe(typed(missing, 'clients/acme/nothing.md'));
    // a@test reads it: the field is only on a 404.
    expect((await getFile(ctx, a, { path: 'clients/acme/plan.md' })).body).toBe('plan one');
  });

  it('gives the same field on versions, tree, grants, a write and a grant change at a hidden path', async () => {
    const cases: [string, (path: string) => Promise<unknown>, string, string][] = [
      [
        'listVersions',
        (path) => listVersions(ctx, b, { path }),
        'clients/acme/plan.md',
        'clients/acme/nothing.md',
      ],
      ['listTree', (path) => listTree(ctx, b, { path }), 'clients/acme', 'clients/nothing'],
      [
        'listGrants',
        (path) => listGrants(ctx, b, { path }),
        'clients/acme/plan.md',
        'clients/acme/nothing.md',
      ],
      // A write into the hidden folder answers from insertNode: "No such folder: clients/acme".
      [
        'putFile',
        (path) => putFile(ctx, b, { path, body: 'x', baseVersion: 0 }),
        'clients/acme/plan.md',
        'clients/acme/nothing.md',
      ],
      [
        'putGrant',
        (path) => putGrant(ctx, b, { path, principal: 'b@test', role: 'view' }),
        'clients/acme',
        'clients/nothing',
      ],
    ];
    for (const [name, call, hiddenPath, missingPath] of cases) {
      const hidden = await refusal(call(hiddenPath));
      const missing = await refusal(call(missingPath));
      expect([name, hidden.code, hidden.extra.access]).toMatchObject([
        name,
        'not_found',
        { readableUpTo: 'clients' },
      ]);
      expect(typed(hidden, hiddenPath), name).toBe(typed(missing, missingPath));
    }
  });

  it('reads down to the deepest folder of the path the caller sees, past a hidden one', async () => {
    const found = await refusal(getFile(ctx, b, { path: 'clients/acme/sub/nothing.md' }));
    expect(found.extra.access).toEqual({
      readableUpTo: 'clients/acme/sub',
      hint: pathHint('clients/acme/sub/nothing.md', 'clients/acme/sub'),
    });
  });

  it('says the top of the workspace when no folder of the path is readable', async () => {
    const found = await refusal(getFile(ctx, b, { path: 'nowhere/nothing.md' }));
    expect(found.extra.access).toEqual({
      readableUpTo: '',
      hint: pathHint('nowhere/nothing.md', 'the top of the workspace'),
    });
  });

  it('never names a folder above the key prefix', async () => {
    const [agent] = await admin.$client`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', 'a-claude', ${workspaceId}, 'user', ${a.principalId}) returning id`;
    const key = (pathPrefix: string) =>
      testCaller({
        principalId: agent?.id,
        kind: 'agent',
        workspaceId,
        role: 'editor',
        ownerPrincipalId: a.principalId,
        pathPrefix,
      });
    // a@test reads projects; projects/x does not exist. The key sees nothing above projects/x.
    const outside = await refusal(
      getFile(ctx, key('projects/x'), { path: 'projects/x/nothing.md' }),
    );
    expect(outside.extra.access).toMatchObject({ readableUpTo: '' });
    // Inside its prefix the key gets the deepest folder it reads, as anyone does.
    const inside = await refusal(
      getFile(ctx, key('clients/acme'), { path: 'clients/acme/zzz/nothing.md' }),
    );
    expect(inside.extra.access).toMatchObject({ readableUpTo: 'clients/acme' });
  });

  it("answers another person's me/ path exactly as a missing one", async () => {
    const theirs = await refusal(getFile(ctx, b, { path: 'me/notes.md' }));
    const none = await refusal(getFile(ctx, b, { path: 'me/nothing.md' }));
    expect(theirs.code).toBe('not_found');
    expect(theirs.extra.access).toMatchObject({ readableUpTo: '' }); // b has no me/ yet
    expect(typed(theirs, 'me/notes.md')).toBe(typed(none, 'me/nothing.md'));
  });
});

// Hardening 17: the 404s that had no access field carry the same one as every other.
describe('every other 404', () => {
  it('by id: forget, accept and dismiss give the id hint for hidden, missing and not an id', async () => {
    const cases: [string, (id: string) => Promise<unknown>, string, string][] = [
      ['forget', (id) => forget(ctx, b, { id, reason: 'A probe.' }), 'No such memory', memoryId],
      [
        'acceptImprovement',
        (id) => acceptImprovement(ctx, b, { id }),
        'No such improvement',
        improvementId,
      ],
      [
        'dismissImprovement',
        (id) => dismissImprovement(ctx, b, { id }),
        'No such improvement',
        improvementId,
      ],
    ];
    for (const [name, call, message, hidden] of cases) {
      const expected = { code: 'not_found', message, extra: { access: { hint: ID_HINT } } };
      for (const id of [hidden, randomUUID(), 'not-a-uuid']) {
        expect([name, id, await refusal(call(id))]).toEqual([name, id, expected]);
      }
    }
  });

  it('by path: delete, restore, remember and a source into a folder read up to clients', async () => {
    const cases: [string, (path: string) => Promise<unknown>, string, string][] = [
      [
        'deleteNode',
        (path) => deleteNode(ctx, b, { path }),
        'clients/acme/plan.md',
        'clients/acme/nothing.md',
      ],
      [
        'restoreFile',
        (path) => restoreFile(ctx, b, { path, version: 1 }),
        'clients/acme/plan.md',
        'clients/acme/nothing.md',
      ],
      [
        'remember',
        (folder) => remember(ctx, b, { text: 'A probe.', folder }),
        'clients/acme',
        'clients/nothing',
      ],
      [
        'createSource',
        (folder) => createSource(ctx, b, { kind: 'upload', folder, content: 'A probe.' }),
        'clients/acme',
        'clients/nothing',
      ],
    ];
    for (const [name, call, hiddenPath, missingPath] of cases) {
      const hidden = await refusal(call(hiddenPath));
      const missing = await refusal(call(missingPath));
      expect([name, hidden.code, hidden.extra.access]).toEqual([
        name,
        'not_found',
        { readableUpTo: 'clients', hint: pathHint(hiddenPath, 'clients') },
      ]);
      expect(typed(hidden, hiddenPath), name).toBe(typed(missing, missingPath));
    }
  });

  it('by name: a skill nobody can read, from the name alone', async () => {
    expect(await refusal(getSkill(ctx, b, { name: 'acme-nothing' }))).toEqual({
      code: 'not_found',
      message: 'No such skill',
      extra: {
        access: {
          readableUpTo: '',
          hint: pathHint('acme-nothing', 'the top of the workspace'),
        },
      },
    });
  });
});

describe('a 403 forbidden', () => {
  it('gives a viewer refused a write their own explanation of the file', async () => {
    const found = await refusal(
      putFile(ctx, v, { path: 'notes/shared.md', body: 'mine now', baseVersion: 1 }),
    );
    // What GET access/explain answers v about themselves, for the same file and a write.
    const own = await withPrincipal(ctx.db, v, (tx) =>
      explainAccess(tx, v, {
        principalId: v.principalId,
        path: 'notes/shared.md',
        action: 'write',
      }),
    );
    expect(own.need).toEqual({
      text: 'The editor role, or a grant of edit on the file or a folder above it.',
      command: 'onebrain admin grants put notes/shared.md --principal v@test --role edit',
    });
    expect(found).toEqual({
      code: 'forbidden',
      message: 'You can read this but not change it',
      extra: {
        access: {
          level: 'view',
          reason: 'member_role',
          // Not the admin's command, which the viewer cannot run.
          need: { text: `${own.need?.text} Ask a workspace admin.`, command: null },
        },
      },
    });
  });

  it('explains a refusal to write at the top of the workspace from the role alone', async () => {
    const found = await refusal(putFile(ctx, v, { path: 'top.md', body: 'x', baseVersion: 0 }));
    expect(found).toEqual({
      code: 'forbidden',
      message: 'You can read this but not change it',
      extra: {
        access: {
          level: 'view',
          reason: 'member_role',
          need: {
            text: 'The editor role, to write at the top of the workspace. A workspace admin gives it.',
            command: null,
          },
        },
      },
    });
  });

  it('explains a refusal to manage, on a folder and at the top', async () => {
    const folder = await refusal(
      putGrant(ctx, b, { path: 'projects', principal: 'a@test', role: 'view' }),
    );
    expect(folder).toEqual({
      code: 'forbidden',
      message: 'This change needs manage access',
      extra: {
        access: {
          level: 'edit',
          reason: 'member_role',
          need: {
            text: 'A grant of manage on projects or a folder above it, or the admin role. A manager of projects or a workspace admin gives it.',
            command: null,
          },
        },
      },
    });
    const top = await refusal(createFolder(ctx, b, { path: 'locked-top', access: 'restricted' }));
    expect(top).toEqual({
      code: 'forbidden',
      message: 'This change needs manage access',
      extra: {
        access: {
          level: 'edit',
          reason: 'member_role',
          need: {
            text: 'The admin role, to set access or a write policy at the top of the workspace. A workspace admin gives it.',
            command: null,
          },
        },
      },
    });
  });

  it('tells a key nothing about a folder above its prefix', async () => {
    const [agent] = await admin.$client`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', 'v-claude', ${workspaceId}, 'user', ${v.principalId}) returning id`;
    const key = testCaller({
      principalId: agent?.id,
      kind: 'agent',
      workspaceId,
      role: 'viewer',
      ownerPrincipalId: v.principalId,
      pathPrefix: 'notes/x',
    });
    // notes/x does not exist, so the write checks notes, above the prefix, where v may only read.
    const found = await refusal(
      putFile(ctx, key, { path: 'notes/x/a.md', body: 'x', baseVersion: 0 }),
    );
    expect(found).toEqual({
      code: 'forbidden',
      message: 'You can read this but not change it',
      extra: { access: {} },
    });
  });

  it('leaves a transaction that catches the refusal as it was: capture keeps the session private, one event', async () => {
    // notes is open: v sees it and may not write it, so createSource catches the forbidden
    // inside its transaction and keeps the session private.
    await admin.$client`update workspaces set capture_folder = 'notes' where id = ${workspaceId}`;
    try {
      const viewer = { ...v, requestId: randomUUID() };
      const source = await createSource(ctx, viewer, {
        kind: 'session',
        content: 'a session about the weather',
      });
      expect(source.folder).toBeNull();
      const events = await admin.$client`
        select action from audit_events where request_id = ${viewer.requestId} order by seq`;
      expect(events.map((row) => row.action)).toEqual(['source.create']);
    } finally {
      await admin.$client`update workspaces set capture_folder = null where id = ${workspaceId}`;
    }
  });
});
