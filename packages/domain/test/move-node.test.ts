// Web wiring, task 07 (DEV-11994): POST nodes/move for a file. A move changes who can read the
// file by inheritance, so every refusal is a test here.

import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import { type Caller, type Db, withPrincipal } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap } from '../src/bootstrap.ts';
import { LocalKeyStore } from '../src/crypto/index.ts';
import { pgErrorCode } from '../src/errors.ts';
import { getFile } from '../src/files/get.ts';
import { putFile } from '../src/files/put.ts';
import { listVersions } from '../src/files/versions.ts';
import { putGrant } from '../src/grants/grants.ts';
import { getImprovement } from '../src/improvements/get.ts';
import { getSkill } from '../src/skills/get.ts';
import { createFolder } from '../src/tree/folders.ts';
import { moveNode } from '../src/tree/move.ts';
import type { Ctx } from '../src/types.ts';
import { testCaller } from './helpers.ts';
import { storeProposal } from './improvements/fixture.ts';
import { skillMd } from './skills/fixture.ts';

// The tree before a test moves anything:
//   clients/acme           restricted; edit for the group acme-team (a@test), manage for m@test
//   clients/acme/plan.md   a@test's file
//   clients/acme/v-only.md v@test has a manage grant on this file alone, and cannot see the folder
//   clients/acme/sub       a view grant for b@test, who cannot see clients/acme
//   projects               open, with projects/taken.md
//   notes                  open; b@test has a manage grant on notes/b-*.md, v@test on notes/v.md
//   skills/pricing         a skill: SKILL.md and ref.md
//   me/notes.md, me/sub    a@test's private file and folder
// owner is the workspace admin. a, b and m are editors, v is a viewer. Each test moves its own file.

let database: TestDatabase;
let admin: Db;
let ctx: Ctx;
let workspaceId: string;
let owner: Caller;
let a: Caller;
let b: Caller;
let m: Caller;
let v: Caller;

type Refusal = { code: string; message: string; extra: Record<string, unknown> };
const refusal = async (promise: Promise<unknown>): Promise<Refusal> => {
  try {
    await promise;
  } catch (error) {
    const { code, message, extra } = error as Refusal;
    return { code, message, extra };
  }
  throw new Error('Expected the call to fail');
};
const write = (path: string, by: Caller = owner, body = `body of ${path}`) =>
  putFile(ctx, by, { path, body, baseVersion: 0 });
const move = (by: Caller, path: string, to: string) => moveNode(ctx, by, { path, to });
const reads = (by: Caller, path: string) =>
  getFile(ctx, by, { path }).then(
    () => true,
    () => false,
  );
const rowAt = async (path: string) => {
  const [row] = await admin.$client`
    select id, parent_id, name, path, ancestors, updated_at from nodes
     where workspace_id = ${workspaceId} and path = ${path} and deleted_at is null
       and visibility = 'workspace'`;
  return row as
    | {
        id: string;
        parent_id: string | null;
        name: string;
        path: string;
        ancestors: string[];
        updated_at: string;
      }
    | undefined;
};
// The admin client hands a timestamp back as text.
const at = (row: { updated_at: string } | undefined) => new Date(row?.updated_at ?? 0).getTime();
/** Rows whose path or ancestors do not follow their parent's. 0 after every move. */
const broken = async () => {
  const [found] = await admin.$client`
    select count(*)::int as n from nodes c left join nodes p on p.id = c.parent_id
     where c.workspace_id = ${workspaceId}
       and case when c.parent_id is null then c.path <> c.name or cardinality(c.ancestors) <> 0
                else c.path <> p.path || '/' || c.name or c.ancestors <> p.ancestors || p.id end`;
  return found?.n as number;
};
const events = (nodeId: string, action: string) =>
  admin.$client`
    select detail from audit_events
     where workspace_id = ${workspaceId} and action = ${action} and resource_id = ${nodeId}
     order by seq`;
/** notes as a review folder for one test, and back: a folder with a policy counts as a rule for a move. */
const withReviewNotes = async (run: () => Promise<void>) => {
  await admin.$client`update nodes set write_policy = 'review' where workspace_id = ${workspaceId} and path = 'notes'`;
  try {
    await run();
  } finally {
    await admin.$client`update nodes set write_policy = 'inherit' where workspace_id = ${workspaceId} and path = 'notes'`;
  }
};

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
  m = await person('m@test', 'editor');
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
  await createFolder(ctx, owner, { path: 'clients/acme', access: 'restricted' });
  await putGrant(ctx, owner, { path: 'clients/acme', group: 'acme-team', role: 'edit' });
  await putGrant(ctx, owner, { path: 'clients/acme', principal: 'm@test', role: 'manage' });
  await createFolder(ctx, owner, { path: 'clients/acme/sub' });
  await putGrant(ctx, owner, { path: 'clients/acme/sub', principal: 'b@test', role: 'view' });
  await createFolder(ctx, owner, { path: 'projects' });
  await createFolder(ctx, owner, { path: 'notes' });
  await write('projects/taken.md');
  await write('clients/acme/plan.md', a);
  await write('clients/acme/v-only.md', a);
  await putGrant(ctx, owner, {
    path: 'clients/acme/v-only.md',
    principal: 'v@test',
    role: 'manage',
  });
  await write('skills/pricing/SKILL.md', owner, skillMd('pricing'));
  await write('skills/pricing/ref.md');
  await write('me/notes.md', a);
  await createFolder(ctx, a, { path: 'me/sub' });
  for (const name of ['b-view', 'b-hidden', 'b-taken']) {
    await write(`notes/${name}.md`);
    await putGrant(ctx, owner, { path: `notes/${name}.md`, principal: 'b@test', role: 'manage' });
  }
  await write('notes/v.md');
  await putGrant(ctx, owner, { path: 'notes/v.md', principal: 'v@test', role: 'manage' });
});
afterAll(() => database?.drop());

describe('moving a file', () => {
  it('renames it inside its folder: same id, same versions, one node.move event and no access.change', async () => {
    await write('notes/draft.md');
    const before = await rowAt('notes/draft.md');
    const result = await move(owner, 'notes/draft.md', 'notes/final.md');
    expect(result.moved).toBe(1);
    expect(result.node).toMatchObject({
      id: before?.id,
      kind: 'file',
      name: 'final.md',
      path: 'notes/final.md',
      level: 'manage',
      restricted: false,
    });
    const after = await rowAt('notes/final.md');
    expect(after?.parent_id).toBe(before?.parent_id);
    expect(after?.ancestors).toEqual(before?.ancestors);
    expect(at(after)).toBeGreaterThan(at(before));
    expect(await rowAt('notes/draft.md')).toBeUndefined();
    expect((await getFile(ctx, owner, { path: 'notes/final.md' })).body).toBe(
      'body of notes/draft.md',
    );
    expect((await listVersions(ctx, owner, { path: 'notes/final.md' })).data).toHaveLength(1);
    expect(await reads(owner, 'notes/draft.md')).toBe(false);
    const moves = await events(before?.id as string, 'node.move');
    expect(moves.map((row) => row.detail)).toEqual([
      { count: 1, from: before?.parent_id, to: before?.parent_id, renamed: true },
    ]);
    expect(await events(before?.id as string, 'access.change')).toHaveLength(0);
    expect(await broken()).toBe(0);
  });

  it('moves it to another folder, and a manager may open it to everyone that way', async () => {
    await write('clients/acme/brief.md', a);
    expect(await reads(b, 'clients/acme/brief.md')).toBe(false);
    const before = await rowAt('clients/acme/brief.md');
    const projects = await rowAt('projects');
    const result = await move(m, 'clients/acme/brief.md', 'projects/brief.md');
    // m managed it through the grant on clients/acme. In projects m is an editor like anyone.
    expect(result.node).toMatchObject({
      path: 'projects/brief.md',
      level: 'edit',
      restricted: false,
    });
    const after = await rowAt('projects/brief.md');
    expect(after?.id).toBe(before?.id);
    expect(after?.parent_id).toBe(projects?.id);
    expect(after?.ancestors).toEqual([projects?.id]);
    expect(await reads(b, 'projects/brief.md')).toBe(true);
    expect((await events(after?.id as string, 'node.move')).map((row) => row.detail)).toEqual([
      { count: 1, from: before?.parent_id, to: projects?.id, renamed: false },
    ]);
    // The database's own record of where a node sits (99-access-audit-ancestors.sql).
    expect(await events(after?.id as string, 'access.change')).toHaveLength(1);
    expect(await broken()).toBe(0);
  });

  it('moves it under a restricted folder, and people outside the folder lose it', async () => {
    await write('notes/secret.md');
    expect(await reads(b, 'notes/secret.md')).toBe(true);
    const result = await move(owner, 'notes/secret.md', 'clients/acme/secret.md');
    expect(result.node).toMatchObject({ path: 'clients/acme/secret.md', restricted: true });
    expect(await reads(b, 'clients/acme/secret.md')).toBe(false);
    expect(await reads(a, 'clients/acme/secret.md')).toBe(true);
    expect(await broken()).toBe(0);
  });

  it('moves it to the top of the workspace and back under a folder', async () => {
    await write('projects/top.md');
    const up = await move(owner, 'projects/top.md', 'top.md');
    expect(up.node.path).toBe('top.md');
    expect((await rowAt('top.md'))?.ancestors).toEqual([]);
    expect((await rowAt('top.md'))?.parent_id).toBeNull();
    await move(owner, 'top.md', 'projects/top.md');
    expect(await broken()).toBe(0);
  });

  it('takes its pending improvement with it', async () => {
    await withReviewNotes(async () => {
      await write('notes/pending.md');
      const proposed = await storeProposal(
        ctx,
        { ...owner, via: 'mcp' },
        { path: 'notes/pending.md', body: 'two', baseVersion: 1 },
      );
      await move(owner, 'notes/pending.md', 'projects/pending.md');
      const found = await getImprovement(ctx, owner, { id: proposed.improvement.id });
      expect(found.path).toBe('projects/pending.md');
      expect(found.status).toBe('pending');
    });
  });

  it('moves a private file inside me/ with no access check, for a viewer too', async () => {
    const moved = await move(a, 'me/notes.md', 'me/sub/notes.md');
    expect(moved.node).toMatchObject({ path: 'me/sub/notes.md', visibility: 'private' });
    expect((await getFile(ctx, a, { path: 'me/sub/notes.md' })).body).toBe('body of me/notes.md');
    await putFile(ctx, v, { path: 'me/mine.md', body: 'mine', baseVersion: 0 });
    expect((await move(v, 'me/mine.md', 'me/renamed.md')).node.path).toBe('me/renamed.md');
    // A SKILL.md under me/ is a plain private file.
    await putFile(ctx, a, { path: 'me/SKILL.md', body: 'not a skill', baseVersion: 0 });
    expect((await move(a, 'me/SKILL.md', 'me/sub/SKILL.md')).node.path).toBe('me/sub/SKILL.md');
  });
});

describe('who may move a file', () => {
  it('lets a manager of the file alone rename it in a folder they cannot see', async () => {
    expect(await reads(v, 'clients/acme/plan.md')).toBe(false);
    const result = await move(v, 'clients/acme/v-only.md', 'clients/acme/v-renamed.md');
    expect(result.node).toMatchObject({ path: 'clients/acme/v-renamed.md', level: 'manage' });
    expect(await reads(v, 'clients/acme/v-renamed.md')).toBe(true);
    expect(await broken()).toBe(0);
  });

  it('never an agent, whoever it acts for', async () => {
    const agent: Caller = { ...owner, kind: 'agent', ownerPrincipalId: owner.principalId };
    expect(await refusal(move(agent, 'projects/taken.md', 'projects/agent.md'))).toMatchObject({
      code: 'forbidden',
      message: 'Only a person can do this, not an agent',
    });
  });

  it('not a caller without the write scope', async () => {
    const reader: Caller = { ...owner, scopes: ['read'] };
    expect((await refusal(move(reader, 'projects/taken.md', 'projects/x.md'))).code).toBe(
      'insufficient_scope',
    );
  });

  it('answers the same 404 for a file the caller cannot see and for one that is not there', async () => {
    const hidden = await refusal(move(b, 'clients/acme/plan.md', 'notes/plan.md'));
    const missing = await refusal(move(b, 'clients/acme/nothing.md', 'notes/plan.md'));
    expect([hidden.code, missing.code]).toEqual(['not_found', 'not_found']);
    const typed = (found: Refusal, path: string) =>
      JSON.stringify(found).replaceAll(path, '<path>');
    expect(typed(hidden, 'clients/acme/plan.md')).toBe(typed(missing, 'clients/acme/nothing.md'));
    expect(await rowAt('notes/plan.md')).toBeUndefined();
  });

  it('answers 404 for a file with no version yet', async () => {
    await withReviewNotes(async () => {
      await storeProposal(
        ctx,
        { ...owner, via: 'mcp' },
        { path: 'notes/unborn.md', body: 'x', baseVersion: 0 },
      );
      expect((await rowAt('notes/unborn.md'))?.id).toBeDefined();
      expect((await refusal(move(owner, 'notes/unborn.md', 'notes/born.md'))).code).toBe(
        'not_found',
      );
    });
  });

  it('refuses an editor who can edit a file in a restricted folder: it cannot be moved out, or renamed', async () => {
    const out = await refusal(move(a, 'clients/acme/plan.md', 'projects/plan.md'));
    expect(out).toMatchObject({ code: 'forbidden', message: 'This change needs manage access' });
    const renamed = await refusal(move(a, 'clients/acme/plan.md', 'clients/acme/plan-2.md'));
    expect(renamed.code).toBe('forbidden');
    // Nothing moved, and nobody new reads it.
    expect((await rowAt('clients/acme/plan.md'))?.id).toBeDefined();
    expect(await rowAt('projects/plan.md')).toBeUndefined();
    expect(await reads(b, 'clients/acme/plan.md')).toBe(false);
    expect(await reads(b, 'projects/plan.md')).toBe(false);
  });

  it('refuses an editor in an open folder and a viewer: edit is not manage', async () => {
    expect((await refusal(move(b, 'projects/taken.md', 'projects/mine.md'))).code).toBe(
      'forbidden',
    );
    expect((await refusal(move(v, 'projects/taken.md', 'projects/mine.md'))).code).toBe(
      'forbidden',
    );
  });

  it('answers the same 404 for a target folder the caller cannot see and for one that is not there', async () => {
    const hidden = await refusal(move(b, 'notes/b-hidden.md', 'clients/acme/b.md'));
    const missing = await refusal(move(b, 'notes/b-hidden.md', 'clients/nothing/b.md'));
    expect(hidden).toMatchObject({
      code: 'not_found',
      message: 'The folder to move into was not found',
    });
    const typed = (found: Refusal, path: string) =>
      JSON.stringify(found).replaceAll(path, '<path>');
    expect(typed(hidden, 'clients/acme/b.md')).toBe(typed(missing, 'clients/nothing/b.md'));
    expect((await rowAt('notes/b-hidden.md'))?.id).toBeDefined();
  });

  it('refuses a target folder the caller can only read, the top of the workspace for a viewer included', async () => {
    const view = await refusal(move(b, 'notes/b-view.md', 'clients/acme/sub/b.md'));
    expect(view).toMatchObject({
      code: 'forbidden',
      message: 'You can read this but not change it',
    });
    const top = await refusal(move(v, 'notes/v.md', 'v.md'));
    expect(top.code).toBe('forbidden');
    expect((await rowAt('notes/b-view.md'))?.id).toBeDefined();
    expect((await rowAt('notes/v.md'))?.id).toBeDefined();
  });

  it('refuses a target folder that is a file', async () => {
    expect(await refusal(move(owner, 'notes/v.md', 'projects/taken.md/v.md'))).toMatchObject({
      code: 'invalid_request',
      message: 'projects/taken.md is a file, not a folder',
    });
  });

  it('keeps the database guard: a plain update of the path by an editor is refused', async () => {
    let code: string | undefined;
    try {
      await withPrincipal(ctx.db, a, (tx) =>
        tx.execute(sql`
          update nodes set path = 'clients/acme/stolen.md', name = 'stolen.md'
           where path = 'clients/acme/plan.md'`),
      );
    } catch (error) {
      code = pgErrorCode(error);
    }
    expect(code).toBe('OB403');
  });
});

describe('what a move may not do', () => {
  it('refuses the top of the workspace, a path that is not valid, and a move to where it is', async () => {
    for (const [path, to] of [
      ['', 'projects/x.md'],
      ['projects/taken.md', ''],
      ['projects/taken.md', 'projects/has space.md'],
      ['projects/taken.md', 'projects/../x.md'],
      ['projects/taken.md', 'projects/taken.md'],
      ['projects/taken.md', '/projects/taken.md/'],
    ] as const) {
      expect((await refusal(move(owner, path, to))).code, `${path} -> ${to}`).toBe(
        'invalid_request',
      );
    }
  });

  it('never crosses me/, in either direction', async () => {
    await putFile(ctx, a, { path: 'me/keep.md', body: 'private', baseVersion: 0 });
    const message =
      'A move cannot cross into or out of me/. Private files stay private and shared files stay shared';
    expect(await refusal(move(a, 'me/keep.md', 'projects/keep.md'))).toMatchObject({
      code: 'invalid_request',
      message,
    });
    expect(await refusal(move(owner, 'projects/taken.md', 'me/taken.md'))).toMatchObject({
      code: 'invalid_request',
      message,
    });
    expect(await reads(a, 'me/keep.md')).toBe(true);
    expect(await rowAt('projects/keep.md')).toBeUndefined();
  });

  it('answers 409 when the caller sees a node at the new path, a folder included', async () => {
    await write('notes/second.md');
    expect(await refusal(move(owner, 'notes/second.md', 'projects/taken.md'))).toMatchObject({
      code: 'conflict',
      message: 'projects/taken.md already exists',
    });
    expect((await refusal(move(owner, 'notes/second.md', 'projects'))).code).toBe('conflict');
    expect((await rowAt('notes/second.md'))?.id).toBeDefined();
  });

  it('answers 404 when a node the caller cannot see holds the new path, and moves nothing', async () => {
    // clients is open and b may write there. clients/acme is there, and b cannot see it.
    const taken = await refusal(move(b, 'notes/b-taken.md', 'clients/acme'));
    expect(taken).toMatchObject({ code: 'not_found', message: 'Not found' });
    expect((await rowAt('notes/b-taken.md'))?.id).toBeDefined();
    expect((await rowAt('clients/acme'))?.id).toBeDefined();
  });

  it('keeps SKILL.md in its skill folder and lets no file take that name', async () => {
    const message =
      'SKILL.md stays in its skill folder under its own name, and no other file can take that name';
    for (const [path, to] of [
      ['skills/pricing/SKILL.md', 'notes/SKILL.md'],
      ['skills/pricing/SKILL.md', 'skills/pricing/README.md'],
      ['projects/taken.md', 'projects/SKILL.md'],
    ] as const) {
      expect(await refusal(move(owner, path, to)), `${path} -> ${to}`).toMatchObject({
        code: 'invalid_request',
        message,
      });
    }
    expect((await getSkill(ctx, owner, { name: 'pricing' })).name).toBe('pricing');
  });
});

describe('a move and skills', () => {
  const pricing = () => getSkill(ctx, owner, { name: 'pricing' });
  const names = async () => (await pricing()).files.map((file) => file.path).sort();

  it('releases the skill a file leaves, without the file', async () => {
    const { version } = await pricing();
    await move(owner, 'skills/pricing/ref.md', 'notes/ref.md');
    expect((await pricing()).version).toBe(version + 1);
    expect(await names()).toEqual(['SKILL.md']);
  });

  it('releases the skill a file arrives in, with the file', async () => {
    const { version } = await pricing();
    await move(owner, 'notes/ref.md', 'skills/pricing/ref.md');
    expect((await pricing()).version).toBe(version + 1);
    expect(await names()).toEqual(['SKILL.md', 'ref.md']);
  });

  it('makes one release for a rename inside the skill', async () => {
    const { version } = await pricing();
    await move(owner, 'skills/pricing/ref.md', 'skills/pricing/reference.md');
    expect((await pricing()).version).toBe(version + 1);
    expect(await names()).toEqual(['SKILL.md', 'reference.md']);
  });
});
