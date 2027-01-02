// Web wiring, task 09: the size of every version written from now on, the improvement a version
// was accepted from, and a write that asks for review (propose: true), which is refused
// (DEV-32642).
import { type Caller, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { restoreFile } from '../../src/files/restore.ts';
import { byteSize } from '../../src/files/size.ts';
import { listVersions } from '../../src/files/versions.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { saveLoopMemory } from '../../src/loop/save.ts';
import { testCaller } from '../helpers.ts';
import { type Fixture, setup, storeProposal } from '../improvements/fixture.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';

type Failure = { code: string; message: string };

const PATH = 'docs/size.md';
let fx: Fixture;
let boss: Caller; // an admin person
let viewer: Caller;

const put = (caller: Caller, input: Parameters<typeof putFile>[2]) =>
  putFile(fx.ctx, caller, input);
const failure = async (promise: Promise<unknown>): Promise<Failure> => {
  try {
    await promise;
  } catch (error) {
    return error as Failure;
  }
  throw new Error('Expected the call to fail');
};
const versions = async (path: string) => (await listVersions(fx.ctx, boss, { path })).data;
const proposals = async () => {
  const [row] = await fx.admin.execute<{ n: number }>(
    sql`select count(*)::int as n from improvements`,
  );
  return row?.n;
};
const REFUSED = {
  code: 'forbidden',
  message: 'This folder takes changes from people only. Save it as a memory instead.',
};

beforeAll(async () => {
  fx = await setup();
  const person = async (email: string, role: string) => {
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      with p as (insert into principals (kind, display_name, email) values ('user', ${email}, ${email}) returning id)
      insert into workspace_members (workspace_id, principal_id, role)
      select ${fx.kenso}, p.id, ${role} from p returning principal_id as id`);
    return row?.id as string;
  };
  const base = { workspaceId: fx.kenso, workspaceSlug: 'kenso' };
  boss = testCaller({ ...base, principalId: await person('boss@test', 'admin'), role: 'admin' });
  viewer = testCaller({
    ...base,
    principalId: await person('v@test', 'viewer'),
    email: 'v@test',
    role: 'viewer',
  });
});
afterAll(() => fx?.close());

describe('byteSize', () => {
  it('counts the bytes of a body as UTF-8', () => {
    expect(byteSize('')).toBe(0);
    expect(byteSize('abc')).toBe(3);
    expect(byteSize('héllo')).toBe(6);
    expect(byteSize('👋')).toBe(4);
  });
});

describe('sizeBytes on versions written from now on', () => {
  it('stores the size of a write and returns it', async () => {
    const written = await put(fx.asA, { path: PATH, body: 'héllo wörld', baseVersion: 0 });
    expect(written).toMatchObject({ version: 1, sizeBytes: 13 });
    const [row] = await fx.admin.execute<{ size_bytes: number }>(sql`
      select fv.size_bytes from file_versions fv join nodes n on n.id = fv.node_id
       where n.path = ${PATH} and fv.version = 1`);
    expect(Number(row?.size_bytes)).toBe(13);
    const file = await getFile(fx.ctx, fx.asA, { path: PATH });
    expect(file.sizeBytes).toBe(13);
    expect(file.sizeBytes).toBe(byteSize(file.body));
  });

  it('stores the size of the body a restore writes', async () => {
    await put(fx.asA, { path: PATH, body: 'three!', baseVersion: 1 });
    const restored = await restoreFile(fx.ctx, fx.asA, { path: PATH, version: 1 });
    expect(restored).toMatchObject({ version: 3, changeKind: 'restore', sizeBytes: 13 });
    expect((await versions(PATH)).map((v) => [v.version, v.sizeBytes])).toEqual([
      [3, 13],
      [2, 6],
      [1, 13],
    ]);
  });

  it('answers null for a version written before', async () => {
    await fx.admin.execute(sql`
      update file_versions set size_bytes = null
       where version = 2 and node_id = (select id from nodes where path = ${PATH})`);
    expect((await versions(PATH)).find((v) => v.version === 2)?.sizeBytes).toBeNull();
    expect((await getFile(fx.ctx, fx.asA, { path: PATH, version: 2 })).sizeBytes).toBeNull();
  });

  it("stores an accepted improvement's size and names the improvement on the version", async () => {
    await fx.setPolicy('docs', 'review');
    const { improvement } = await storeProposal(fx.ctx, fx.asAgent, {
      path: PATH,
      body: 'from the agent',
      baseVersion: 3,
    });
    const id = improvement.id;
    const accepted = await acceptImprovement(fx.ctx, boss, { id });
    expect(accepted.file).toMatchObject({ version: 4, sizeBytes: 14 });
    const [newest, ...older] = await versions(PATH);
    expect(newest).toMatchObject({
      version: 4,
      changeKind: 'improvement',
      improvementId: id,
      sizeBytes: 14,
    });
    expect(older.map((v) => v.improvementId)).toEqual([null, null, null]);
  });
});

describe('propose: true', () => {
  it('is refused, from a person and an agent, for a file that exists and a new one, and writes nothing', async () => {
    const before = await proposals();
    await put(fx.asA, { path: 'direct/x.md', body: 'one', baseVersion: 0 });
    await fx.setPolicy('direct', 'direct');
    for (const caller of [fx.asA, fx.asAgent]) {
      for (const [path, baseVersion] of [
        [PATH, 4],
        ['direct/x.md', 1],
        ['direct/new.md', 0],
      ] as const) {
        const refused = await failure(
          put(caller, { path, body: 'asked', baseVersion, propose: true, why: 'Please check' }),
        );
        expect(refused).toMatchObject(REFUSED);
      }
    }
    expect(await fx.currentVersion(PATH)).toBe(4);
    expect(await versions(PATH)).toHaveLength(4);
    expect(await fx.currentVersion('direct/x.md')).toBe(1);
    expect(await fx.currentVersion('direct/new.md')).toBe(0);
    expect(await proposals()).toBe(before);
  });

  it('is refused to a viewer, as their write is', async () => {
    const refused = await failure(
      put(viewer, { path: PATH, body: 'v', baseVersion: 4, propose: true }),
    );
    expect(refused).toMatchObject({
      code: 'forbidden',
      message: 'You can read this but not change it',
    });
  });

  it('is refused under me/, where nothing is reviewed', async () => {
    const refused = await failure(
      put(fx.asA, { path: 'me/x.md', body: 'x', baseVersion: 0, propose: true }),
    );
    expect(refused).toMatchObject({
      code: 'invalid_request',
      message: 'Nothing under me/ is reviewed: write it without propose',
    });
  });

  it('answers a stale baseVersion with conflict and the current version', async () => {
    const refused = await failure(
      put(fx.asA, { path: PATH, body: 'late', baseVersion: 3, propose: true }),
    );
    expect(refused).toMatchObject({ code: 'conflict', extra: { currentVersion: 4 } });
  });

  it('leaves a person who does not ask writing directly', async () => {
    expect(await put(fx.asA, { path: PATH, body: 'direct', baseVersion: 4 })).toMatchObject({
      version: 5,
      sizeBytes: 6,
    });
  });
});

describe("the loop's proposal", () => {
  let lx: LoopFixture;
  beforeAll(async () => {
    lx = await loopFixture(); // clients/acme, a@test, the one-brain agent
  });
  afterAll(() => lx?.close());

  it('is no ask: asked_by stays null', async () => {
    const path = 'clients/acme/renewal.md';
    await putFile(lx.ctx, lx.asA, { path, body: 'Renewal is in March.', baseVersion: 0 });
    const { id: nodeId } = await lx.one<{ id: string }>(
      sql`select id from nodes where path = ${path} and workspace_id = ${lx.kenso}`,
    );
    const text = 'The Acme renewal moved to April.';
    const sourceItemId = await lx.addSource(`user: ${text}`);
    const { memoryId } = await withLoop(lx.deps.db, lx.kenso, (tx, agent) =>
      saveLoopMemory(tx, lx.deps, agent, {
        text,
        kind: 'fact',
        folderNodeId: lx.folderId,
        ownerPrincipalId: null,
        sourceItemId,
        quote: text,
      }),
    );
    const { improvementId } = await withLoop(lx.deps.db, lx.kenso, (tx, agent) =>
      createLoopImprovement(tx, lx.deps, agent, {
        nodeId,
        baseVersion: 1,
        title: 'Change the renewal month to April',
        why: '1 session says April',
        newBody: 'Renewal is in April.',
        memoryIds: [memoryId],
        privateTo: null,
        neverApply: true,
      }),
    );
    const [row] = await lx.admin.execute<{ asked_by: string | null; status: string }>(
      sql`select asked_by, status from improvements where id = ${improvementId}`,
    );
    expect(row).toEqual({ asked_by: null, status: 'pending' });
  });
});
