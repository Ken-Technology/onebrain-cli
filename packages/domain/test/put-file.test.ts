import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import { type Caller, type Db, withPrincipal } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootstrap } from '../src/bootstrap.ts';
import { hashField, LocalKeyStore } from '../src/crypto/index.ts';
import { getFile } from '../src/files/get.ts';
import { putFile } from '../src/files/put.ts';
import { findNode, insertNode } from '../src/tree/nodes.ts';
import type { Ctx, File } from '../src/types.ts';
import { testCaller } from './helpers.ts';

// The path of every file putFile hands to releaseSkill, which still runs.
const released = vi.hoisted((): string[] => []);
vi.mock('../src/skills/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/skills/index.ts')>();
  return {
    ...actual,
    releaseSkill: (...args: Parameters<typeof actual.releaseSkill>) => {
      released.push(args[3].path);
      return actual.releaseSkill(...args);
    },
  };
});

// Counts assertCanWrite calls. While `refuse` is set it answers forbidden everywhere: stands in
// for task 07 giving the caller no right to write anywhere in the shared tree.
const writeCheck = vi.hoisted(() => ({ refuse: false, calls: 0 }));
vi.mock('../src/access/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/access/index.ts')>();
  const { DomainError } = await import('../src/errors.ts');
  return {
    ...actual,
    assertCanWrite: (...args: Parameters<typeof actual.assertCanWrite>) => {
      writeCheck.calls += 1;
      return writeCheck.refuse
        ? Promise.reject(new DomainError('forbidden', 'You may not write here'))
        : actual.assertCanWrite(...args);
    },
  };
});

let database: TestDatabase;
let admin: Db;
let ctx: Ctx;
let owner: Caller;
let a: Caller;
let b: Caller;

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
  const workspaceId = made.workspaceId as string;
  const person = async (email: string): Promise<Caller> => {
    const [row] = await admin.$client`
      with p as (insert into principals (kind, display_name, email) values ('user', ${email}, ${email}) returning id)
      insert into workspace_members (workspace_id, principal_id, role)
      select ${workspaceId}, p.id, 'editor' from p returning principal_id`;
    return testCaller({ principalId: row?.principal_id, workspaceId, role: 'editor', email });
  };
  owner = testCaller({ principalId: made.ownerPrincipalId, workspaceId, email: 'admin@test' });
  a = await person('a@test');
  b = await person('b@test');
  ctx = {
    db: database.connect('app'),
    queue: { send: async () => 'job', insert: async () => null } as unknown as Ctx['queue'],
    keys,
    identity: {} as Ctx['identity'],
    embed: async () => null,
    env: loadEnv({}),
  };
});
afterAll(() => database?.drop());

type Put = Parameters<typeof putFile>[2];
const put = (caller: Caller, input: Put) => putFile(ctx, caller, input) as Promise<File>;
const read = (caller: Caller, path: string) => getFile(ctx, caller, { path });
const failure = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; message: string; extra: Record<string, unknown> };
  }
  throw new Error('Expected the call to fail');
};

/** Resolves once a session on this test database waits on a lock. */
const waitingOnLock = async () => {
  for (let tries = 0; tries < 400; tries += 1) {
    const [row] = await admin.$client`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`;
    if (row?.n) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Nothing waited on a lock');
};

describe('putFile at the same moment', () => {
  it('creates two files in one new folder, both', async () => {
    const [one, two] = await Promise.all([
      put(a, { path: 'new/a.md', body: 'a', baseVersion: 0 }),
      put(b, { path: 'new/b.md', body: 'b', baseVersion: 0 }),
    ]);
    expect([one.version, two.version]).toEqual([1, 1]);
    const folders = await admin.$client`select count(*)::int as n from nodes where path = 'new'`;
    expect(folders[0]?.n).toBe(1);
  });

  it('lets one of two writes on the same baseVersion win, and gives the other 409 with currentVersion', async () => {
    await put(a, { path: 'race.md', body: 'v1', baseVersion: 0 });
    const results = await Promise.allSettled([
      put(a, { path: 'race.md', body: 'from a', baseVersion: 1 }),
      put(b, { path: 'race.md', body: 'from b', baseVersion: 1 }),
    ]);
    const won = results.filter((result) => result.status === 'fulfilled');
    const lost = results.filter((result) => result.status === 'rejected');
    expect(won.map((result) => (result as PromiseFulfilledResult<File>).value.version)).toEqual([
      2,
    ]);
    expect(lost.map((result) => (result as PromiseRejectedResult).reason)).toEqual([
      expect.objectContaining({ code: 'conflict', extra: { currentVersion: 2 } }),
    ]);
  });

  it('gives a second create of the same path 409 with currentVersion', async () => {
    const results = await Promise.allSettled([
      put(a, { path: 'twice.md', body: 'a', baseVersion: 0 }),
      put(b, { path: 'twice.md', body: 'b', baseVersion: 0 }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: 'conflict', extra: { currentVersion: 1 } },
    });
  });
});

describe('private files', () => {
  it('lets two people each write their own me/notes.md, each read their own, and hides both from an admin', async () => {
    await put(a, { path: 'me/notes.md', body: 'a note', baseVersion: 0, visibility: 'private' });
    await put(b, { path: 'me/notes.md', body: 'b note', baseVersion: 0, visibility: 'private' });
    expect((await read(a, 'me/notes.md')).body).toBe('a note');
    expect((await read(b, 'me/notes.md')).body).toBe('b note');
    expect(await failure(read(owner, 'me/notes.md'))).toMatchObject({ code: 'not_found' });
    const folders = await admin.$client`
      select visibility, owner_principal_id from nodes where path = 'me' order by owner_principal_id`;
    expect(folders.map((row) => ({ ...row }))).toEqual(
      [a, b]
        .map((caller) => ({ visibility: 'private', owner_principal_id: caller.actsAs }))
        .sort((x, y) => x.owner_principal_id.localeCompare(y.owner_principal_id)),
    );
  });

  it('edits the private file on a later write that leaves visibility out', async () => {
    const next = await put(a, { path: 'me/notes.md', body: 'a note, again', baseVersion: 1 });
    expect([next.version, next.visibility]).toEqual([2, 'private']);
    expect((await read(b, 'me/notes.md')).body).toBe('b note');
  });

  it('owns a file under me/ by the person when their agent writes it', async () => {
    const agent = testCaller({
      kind: 'agent',
      workspaceId: a.workspaceId,
      role: 'editor',
      ownerPrincipalId: a.principalId,
    });
    const file = await put(agent, {
      path: 'me/from-agent.md',
      body: 'by my agent',
      baseVersion: 0,
    });
    expect(file.visibility).toBe('private');
    expect((await read(a, 'me/from-agent.md')).body).toBe('by my agent');
    const [row] = await admin.$client`select owner_principal_id from nodes where id = ${file.id}`;
    expect(row?.owner_principal_id).toBe(a.principalId);
  });

  describe('a workspace-owned agent, which acts for nobody', () => {
    let bot: Caller;
    beforeAll(async () => {
      const [row] = await admin.$client`
        insert into principals (kind, display_name, workspace_id, owner_kind)
        values ('agent', 'workspace-bot', ${a.workspaceId}, 'workspace') returning id`;
      bot = testCaller({
        principalId: row?.id,
        kind: 'agent',
        displayName: 'workspace-bot',
        email: null,
        workspaceId: a.workspaceId,
        role: null,
        ownerPrincipalId: null,
      });
    });
    const NO_ME = ['invalid_request', 'A workspace agent has no private files'];

    it('is refused a write under me/, and nothing is written', async () => {
      const refused = await Promise.all([
        failure(put(bot, { path: 'me/bot/x.md', body: 'x', baseVersion: 0 })),
        failure(put(bot, { path: 'me/y.md', body: 'y', baseVersion: 0, visibility: 'private' })),
      ]);
      expect(refused.map((error) => [error.code, error.message])).toEqual([NO_ME, NO_ME]);
      const [row] = await admin.$client`
        select count(*)::int as n from nodes where owner_principal_id = ${bot.principalId}`;
      expect(row?.n).toBe(0);
    });

    it('finds nothing under me/, even a private node it holds, and may not insert one', async () => {
      await admin.$client`
        insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility, current_version)
        values (${bot.workspaceId}, 'file', 'x.md', 'me/x.md', ${bot.principalId}, 'private', 1)`;
      expect(await failure(read(bot, 'me/x.md'))).toMatchObject({ code: 'not_found' });
      expect(await withPrincipal(ctx.db, bot, (tx) => findNode(tx, bot, 'me/x.md'))).toBeNull();
      const inserted = await failure(
        withPrincipal(ctx.db, bot, (tx) =>
          insertNode(tx, bot, { kind: 'folder', name: 'me', path: 'me', ancestors: [] }),
        ),
      );
      expect([inserted.code, inserted.message]).toEqual(NO_ME);
    });

    it('writes shared files where a grant lets it, and is refused while the folder takes changes from people only', async () => {
      // It has no role, so it writes only where a grant lets it (task 07): an edit grant on bot/.
      await admin.$client`
        with f as (
          insert into nodes (workspace_id, kind, name, path, owner_principal_id, access, write_policy)
          values (${bot.workspaceId}, 'folder', 'bot', 'bot', ${a.principalId}, 'open', 'review') returning id)
        insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
        select ${bot.workspaceId}, f.id, 'principal', ${bot.principalId}, 'edit' from f`;
      const write = () => put(bot, { path: 'bot/shared.md', body: 'for all', baseVersion: 0 });
      // bot/ is a review folder, so an agent's write there is refused.
      expect(await failure(write())).toMatchObject({
        code: 'forbidden',
        message: 'This folder takes changes from people only. Save it as a memory instead.',
      });
      expect(await failure(read(a, 'bot/shared.md'))).toMatchObject({ code: 'not_found' });
      await admin.$client`update nodes set write_policy = 'direct' where path = 'bot'`;
      expect((await write()).visibility).toBe('workspace');
      expect((await read(a, 'bot/shared.md')).body).toBe('for all');
    });
  });

  describe('a viewer with no write right anywhere in the shared tree', () => {
    let viewer: Caller;
    beforeAll(async () => {
      const [row] = await admin.$client`
        with p as (insert into principals (kind, display_name, email) values ('user', 'viewer@test', 'viewer@test') returning id)
        insert into workspace_members (workspace_id, principal_id, role)
        select ${a.workspaceId}, p.id, 'viewer' from p returning principal_id`;
      viewer = testCaller({
        principalId: row?.principal_id,
        workspaceId: a.workspaceId,
        role: 'viewer',
        email: 'viewer@test',
      });
    });

    it('writes its own me/ with no write check, and is refused outside it', async () => {
      writeCheck.refuse = true;
      writeCheck.calls = 0;
      try {
        const first = await put(viewer, { path: 'me/notes.md', body: 'mine', baseVersion: 0 });
        const deep = await put(viewer, { path: 'me/deep/more.md', body: 'more', baseVersion: 0 });
        const edit = await put(viewer, {
          path: 'me/notes.md',
          body: 'mine, again',
          baseVersion: 1,
        });
        expect(
          [first, deep, edit].map((file) => [file.path, file.version, file.visibility]),
        ).toEqual([
          ['me/notes.md', 1, 'private'],
          ['me/deep/more.md', 1, 'private'],
          ['me/notes.md', 2, 'private'],
        ]);
        expect(writeCheck.calls).toBe(0);

        const refused = await failure(
          put(viewer, { path: 'notes/x.md', body: 'x', baseVersion: 0 }),
        );
        expect(refused.code).toBe('forbidden');
        expect(writeCheck.calls).toBe(1);
      } finally {
        writeCheck.refuse = false;
      }
      const [row] = await admin.$client`
        select count(*)::int as n from nodes where path in ('notes', 'notes/x.md')`;
      expect(row?.n).toBe(0);
    });
  });

  it('refuses private outside me/ and workspace under me/, and writes nothing', async () => {
    const outside = await failure(
      put(a, { path: 'shared/mine.md', body: 'x', baseVersion: 0, visibility: 'private' }),
    );
    const inside = await failure(
      put(a, { path: 'me/team.md', body: 'x', baseVersion: 0, visibility: 'workspace' }),
    );
    expect([outside, inside].map((error) => [error.code, error.message])).toEqual([
      ['invalid_request', 'Private files live under me/'],
      ['invalid_request', 'Everything under me/ is private'],
    ]);
    const [row] = await admin.$client`
      select count(*)::int as n from nodes where path in ('shared', 'shared/mine.md', 'me/team.md')`;
    expect(row?.n).toBe(0);
  });

  it('puts a shared write in the shared tree after a private write of the same folders under me/', async () => {
    await put(a, {
      path: 'me/clients/acme/x.md',
      body: 'mine',
      baseVersion: 0,
      visibility: 'private',
    });
    const shared = await put(a, { path: 'clients/acme/overview.md', body: 'team', baseVersion: 0 });
    expect(shared.visibility).toBe('workspace');
    expect((await read(b, 'clients/acme/overview.md')).body).toBe('team');
    expect(await failure(read(b, 'me/clients/acme/x.md'))).toMatchObject({ code: 'not_found' });
    const folders = await admin.$client`
      select path, visibility from nodes
      where path in ('clients', 'clients/acme', 'me/clients', 'me/clients/acme') order by path`;
    expect(folders.map((row) => ({ ...row }))).toEqual([
      { path: 'clients', visibility: 'workspace' },
      { path: 'clients/acme', visibility: 'workspace' },
      { path: 'me/clients', visibility: 'private' },
      { path: 'me/clients/acme', visibility: 'private' },
    ]);
  });

  it('releases a skill for a shared SKILL.md, never for one under me/', async () => {
    released.length = 0;
    await put(a, { path: 'me/skills/draft/SKILL.md', body: '# Draft', baseVersion: 0 });
    // The real releaseSkill runs: a shared SKILL.md needs valid frontmatter (task 14).
    const reply = '---\nname: reply\ndescription: Replies.\n---\n# Reply';
    await put(a, { path: 'skills/reply/SKILL.md', body: reply, baseVersion: 0 });
    expect(released).toEqual(['skills/reply/SKILL.md']);
  });
});

describe('a file deleted while a write waits on it', () => {
  it('answers not_found and writes no version', async () => {
    const file = await put(a, { path: 'going.md', body: 'v1', baseVersion: 0 });
    let write: Promise<unknown> = Promise.resolve();
    // The delete holds the row lock; the write finds the live file, then waits on the lock.
    await admin.$client.begin(async (tx) => {
      await tx`update nodes set deleted_at = now() where id = ${file.id}`;
      write = failure(put(b, { path: 'going.md', body: 'v2', baseVersion: 1 }));
      await waitingOnLock();
    });
    expect(await write).toMatchObject({ code: 'not_found' });
    const versions = await admin.$client`
      select version from file_versions where node_id = ${file.id} order by version`;
    expect(versions.map((row) => row.version)).toEqual([1]);
  });
});

describe('a node the caller cannot see', () => {
  it('answers not_found to a write that runs into it, never conflict', async () => {
    await admin.$client`
      insert into nodes (workspace_id, kind, name, path, owner_principal_id, access, write_policy)
      values (${owner.workspaceId}, 'folder', 'secret', 'secret', ${owner.principalId}, 'restricted', 'inherit')`;
    // Stands in for task 07's policies, which hide a restricted folder from non-members.
    await admin.$client`
      create policy test_hide_secret on nodes as restrictive for select to onebrain_app
      using (access is distinct from 'restricted')`;
    try {
      const error = await failure(put(a, { path: 'secret/plan.md', body: 'x', baseVersion: 0 }));
      expect(error.code).toBe('not_found');
    } finally {
      await admin.$client`drop policy test_hide_secret on nodes`;
    }
  });
});

describe('what a version stores', () => {
  it('keeps a keyed body_hash, not the plain SHA-256 of the body', async () => {
    const file = await put(a, { path: 'hashed.md', body: 'private note', baseVersion: 0 });
    const [row] =
      await admin.$client`select body_hash from file_versions where node_id = ${file.id}`;
    expect(row?.body_hash).not.toBe(createHash('sha256').update('private note').digest('hex'));
    const keyed = await withPrincipal(ctx.db, a, (tx) =>
      hashField(tx, ctx, a.workspaceId, 'private note'),
    );
    expect(row?.body_hash).toBe(keyed);
  });

  it("records changeKind 'import' when the caller says so", async () => {
    const file = await put(a, {
      path: 'imported.md',
      body: 'from an import',
      baseVersion: 0,
      changeKind: 'import',
    });
    expect(file.changeKind).toBe('import');
  });
});
