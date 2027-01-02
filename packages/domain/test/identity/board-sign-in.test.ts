// DEV-32584: the board of a self-hosted server signs a person in with a device code. The code a
// person compares, who the token is, and that it works on no server without a board.
import type { KeyStore } from '@onebrain/core';
import { type Caller, type Db, withPrincipal, withUser } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { bootstrap } from '../../src/bootstrap.ts';
import {
  boardCodeWaits,
  decideBoardCode,
  endBoardSignIn,
  endMyBoardSignIns,
  openBoardCode,
  renewBoardTokens,
  tradeBoardCode,
} from '../../src/identity/board-sign-in.ts';
import {
  addMember,
  leaveWorkspace,
  removeMember,
  updateMember,
} from '../../src/identity/members.ts';
import { authenticate, callerOfPerson } from '../../src/identity/sign-in.ts';
import { createWorkspace } from '../../src/identity/workspaces.ts';
import type { Ctx, UserSession } from '../../src/index.ts';
import { createFolder, updateFolder } from '../../src/tree/folders.ts';

const keys = {
  wrap: async () => ({ wrappedKey: new Uint8Array(1), keyRef: 'test' }),
} as unknown as KeyStore;

let database: TestDatabase;
let ctx: Ctx;
let beside: Ctx; // a second pool: four requests at once are more than one test pool runs
let owner: Db;
let boss: string;

beforeAll(async () => {
  database = await createTestDatabase();
  const env = { PUBLIC_URL: 'https://brain.test', BOARD_URL: 'https://box.test:8446' };
  ctx = { db: database.connect('app'), env, keys } as unknown as Ctx;
  beside = { ...ctx, db: database.connect('app') };
  owner = database.connect('admin');
  const made = await bootstrap({
    databaseUrl: database.url,
    keys,
    org: 'Acme',
    ownerEmail: 'boss@test',
    workspace: 'acme',
  });
  boss = made.ownerPrincipalId;
});
afterAll(() => database?.drop());

const connect = async (person = boss) => {
  const { deviceCode, userCode } = await openBoardCode(ctx);
  expect(await decideBoardCode(ctx, person, userCode, true)).toBe(true);
  return tradeBoardCode(ctx, deviceCode);
};
/** The person as the admin page has them, with their role as it is. */
const onPage = async (person = boss) =>
  (await callerOfPerson(ctx, person, 'acme', 'rest')) as Caller;
const UNAUTHORIZED = { code: 'unauthorized' };

it('gives a short code a person can compare, however they type it', async () => {
  const { deviceCode, userCode } = await openBoardCode(ctx);
  expect(userCode).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
  const typed = ` ${userCode.toLowerCase().replace('-', ' ')}`;
  expect(await boardCodeWaits(ctx, boss, typed)).toBe(true);
  expect(await boardCodeWaits(ctx, boss, "' or 1=1")).toBe(false);
  await expect(tradeBoardCode(ctx, deviceCode)).rejects.toMatchObject({
    code: 'authorization_pending',
  });
  await expect(tradeBoardCode(ctx, 'not a code')).rejects.toMatchObject({ code: 'expired_token' });
  expect(await decideBoardCode(ctx, boss, userCode, false)).toBe(true);
  await expect(tradeBoardCode(ctx, deviceCode)).rejects.toMatchObject({ code: 'access_denied' });
});

it('is the person, as an editor, over MCP and REST alike, and never the web app', async () => {
  const { access, refresh } = await connect();
  expect(access).toMatch(/^obb_[\w-]{43}$/);
  expect(refresh).toMatch(/^obb_[\w-]{43}$/);
  expect(await authenticate(ctx, access, null, 'rest')).toMatchObject({
    principalId: boss,
    email: 'boss@test',
    via: 'api',
  });
  expect(await authenticate(ctx, access, 'acme', 'cli')).toMatchObject({
    kind: 'user',
    role: 'editor',
    via: 'api',
  });
  expect(await authenticate(ctx, access, 'acme', 'mcp')).toMatchObject({ via: 'mcp' });
  await expect(authenticate(ctx, refresh, null, 'api')).rejects.toMatchObject({
    code: 'unauthorized',
  });
});

it('renews, ends, and works on no server without a board', async () => {
  const first = await connect();
  const next = await renewBoardTokens(ctx, first.refresh);
  await expect(renewBoardTokens(ctx, first.refresh)).rejects.toMatchObject({
    code: 'invalid_grant',
  });
  await expect(authenticate(ctx, next.access, null, 'api')).rejects.toMatchObject({
    code: 'unauthorized',
  });
  const { access, refresh } = await connect();
  for (const env of [
    { ...ctx.env, BOARD_URL: undefined },
    { ...ctx.env, OIDC_ISSUER: 'https://id.test/' },
  ]) {
    const without = { ...ctx, env } as Ctx;
    await expect(authenticate(without, access, null, 'api')).rejects.toMatchObject({
      code: 'unauthorized',
    });
    await expect(openBoardCode(without)).rejects.toMatchObject({ code: 'not_found' });
  }
  await endBoardSignIn(ctx, refresh);
  await expect(authenticate(ctx, access, null, 'api')).rejects.toMatchObject({
    code: 'unauthorized',
  });
  const last = await connect();
  expect(await endMyBoardSignIns(ctx, boss)).toBe(2); // and the one of the test before
  await expect(authenticate(ctx, last.access, null, 'api')).rejects.toMatchObject({
    code: 'unauthorized',
  });
});

it('ends for a member an admin removes, and adding them again needs a new yes', async () => {
  const admin = await onPage();
  const eve = (await addMember(ctx, admin, { email: 'eve@test', role: 'editor' })).principalId;
  const tokens = await connect(eve);
  // A yes of hers that the board has not fetched yet.
  const waiting = await openBoardCode(ctx);
  expect(await decideBoardCode(ctx, eve, waiting.userCode, true)).toBe(true);
  expect(await authenticate(ctx, tokens.access, 'acme', 'api')).toMatchObject({
    principalId: eve,
    role: 'editor',
  });

  await removeMember(ctx, admin, { principalId: eve });
  const refused = async () => {
    // Neither as the person nor in the team, and the answer never says why.
    await expect(authenticate(ctx, tokens.access, null, 'api')).rejects.toMatchObject(UNAUTHORIZED);
    await expect(authenticate(ctx, tokens.access, 'acme', 'mcp')).rejects.toMatchObject(
      UNAUTHORIZED,
    );
    await expect(renewBoardTokens(ctx, tokens.refresh)).rejects.toMatchObject({
      code: 'invalid_grant',
    });
  };
  await refused();
  await expect(tradeBoardCode(ctx, waiting.deviceCode)).rejects.toMatchObject({
    code: 'expired_token',
  });

  // In no team now, she is nobody a board signs in as: a code she is shown is one that does not work.
  const late = await openBoardCode(ctx);
  expect(await boardCodeWaits(ctx, eve, late.userCode)).toBe(false);
  expect(await decideBoardCode(ctx, eve, late.userCode, true)).toBe(false);
  await expect(tradeBoardCode(ctx, late.deviceCode)).rejects.toMatchObject({
    code: 'authorization_pending',
  });

  // The same person again, by the same email: nothing of before works.
  const again = await addMember(ctx, admin, { email: 'eve@test', role: 'editor' });
  expect(again.principalId).toBe(eve);
  await refused();
  await expect(tradeBoardCode(ctx, waiting.deviceCode)).rejects.toMatchObject({
    code: 'expired_token',
  });
  const fresh = await connect(eve);
  expect(await authenticate(ctx, fresh.access, 'acme', 'api')).toMatchObject({ principalId: eve });
  await refused();
});

it('is an editor at most in the database too: an admin, an editor and a viewer at a restricted folder', async () => {
  const admin = await onPage();
  const vault = (await createFolder(ctx, admin, { path: 'vault', access: 'restricted' })).id;
  const add = async (role: 'editor' | 'viewer') =>
    (await addMember(ctx, admin, { email: `${role}@test`, role })).principalId;
  const people = { admin: boss, editor: await add('editor'), viewer: await add('viewer') };
  /** What the database answers this caller: at the root, at the folder, and whether it is an admin. */
  const answers = (caller: Caller) =>
    withPrincipal(ctx.db, caller, async (tx) => {
      const [row] = await tx.execute(
        sql`select node_access(null) as root, node_access(${vault}::uuid) as vault,
                   is_workspace_admin() as admin,
                   (select count(*)::int from nodes where id = ${vault}::uuid) as seen`,
      );
      return row;
    });
  const boardOf = async (person: string) =>
    (await authenticate(ctx, (await connect(person)).access, 'acme', 'api')) as Caller;

  // On the admin page the admin manages it. Their board is an editor, and the folder is shut.
  expect(await answers(admin)).toEqual({ root: 'manage', vault: 'manage', admin: true, seen: 1 });
  const shut = { vault: null, admin: false, seen: 0 };
  const board = await boardOf(people.admin);
  expect(board).toMatchObject({ role: 'editor', board: true });
  expect(await answers(board)).toEqual({ root: 'edit', ...shut });
  expect(await answers(await boardOf(people.editor))).toEqual({ root: 'edit', ...shut });
  expect(await answers(await boardOf(people.viewer))).toEqual({ root: 'view', ...shut });
  // Each board answers as its person does who is no admin.
  expect(await answers(await onPage(people.editor))).toEqual({ root: 'edit', ...shut });
  expect(await answers(await onPage(people.viewer))).toEqual({ root: 'view', ...shut });

  // What the admin's board asks of the folder finds none, and it makes no such folder.
  await expect(updateFolder(ctx, board, { path: 'vault', access: 'open' })).rejects.toMatchObject({
    code: 'not_found',
  });
  await expect(
    createFolder(ctx, board, { path: 'vault-2', access: 'restricted' }),
  ).rejects.toMatchObject({ code: 'forbidden' });
  await expect(
    updateMember(ctx, board, { principalId: people.viewer, role: 'admin' }),
  ).rejects.toMatchObject({ code: 'forbidden' });

  // Outside a team too: the teams it lists are an editor's.
  const session = (await authenticate(
    ctx,
    (
      await connect(people.admin)
    ).access,
    null,
    'api',
  )) as UserSession;
  expect(session).toMatchObject({ principalId: boss, board: true });
  const roles = (who: UserSession) =>
    withUser(ctx.db, who, async (tx) =>
      (await tx.execute(sql`select role from my_workspaces()`)).map((row) => row.role),
    );
  expect(await roles(session)).toEqual(['editor']);
  expect(await roles({ ...session, board: undefined } as unknown as UserSession)).toEqual([
    'admin',
  ]);
});

it('makes no team for a board, in an organization its person owns', async () => {
  const owner = database.connect('admin');
  const [mine] = await owner.execute<{ id: string }>(
    sql`select organization_id as id from organization_members where principal_id = ${boss}`,
  );
  const organization = mine?.id as string;
  const session = (await authenticate(ctx, (await connect()).access, null, 'api')) as UserSession;
  expect(session).toMatchObject({ principalId: boss, board: true });
  const teams = async () =>
    (await owner.execute(sql`select slug from workspaces order by slug`)).map((row) => row.slug);
  // No route leads a board here (apps/api/src/auth.ts). Its mark still reaches the database.
  await expect(
    createWorkspace(ctx, session, { organization, name: 'By a board', slug: 'by-a-board' }),
  ).rejects.toMatchObject({ code: 'forbidden' });
  expect(await teams()).toEqual(['acme']);
  // The person themselves, as before.
  const person = { ...session, board: undefined } as unknown as UserSession;
  await createWorkspace(ctx, person, { organization, name: 'By a person', slug: 'by-a-person' });
  expect(await teams()).toEqual(['acme', 'by-a-person']);
});

/** Two people who are both in two new teams, with the boss as the admin of each. */
async function inTwoTeams(role: 'editor' | 'admin') {
  const q = owner.$client;
  const [org] = await q`select organization_id as id from workspaces where slug = 'acme'`;
  // Ids after every random one, so the boss's row is the first an index on the id reads too.
  const people = await q`
    insert into principals (id, kind, display_name, email)
    select ('ffffffff' || substr(gen_random_uuid()::text, 9))::uuid, 'user', name, name || '@test'
      from unnest(${[`first-${role}`, `second-${role}`]}::text[]) name
    returning id`;
  const [p, r] = people.map((row) => row.id as string) as [string, string];
  const teams = await q`
    insert into workspaces (organization_id, name, slug)
    select ${org?.id}, slug, slug from unnest(${[`one-${role}`, `two-${role}`]}::text[]) slug
    returning id, slug`;
  const [a, b] = teams.map((row) => ({ id: row.id as string, slug: row.slug as string })) as [
    { id: string; slug: string },
    { id: string; slug: string },
  ];
  const join = (team: { id: string }, who: string, as: string) => q`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${team.id}, ${who}, ${as})`;
  await join(a, boss, 'admin');
  await join(b, boss, 'admin');
  // The rows of the first person: the second team's before the first team's. The other's: the
  // other way round.
  await join(b, p, role);
  await join(a, p, role);
  await join(a, r, role);
  await join(b, r, role);
  const as = async (who: string, team: { slug: string }) =>
    (await callerOfPerson(ctx, who, team.slug, 'rest')) as Caller;
  return { p, r, a, b, as };
}
/** An open transaction of its own that holds what `take` locks until `release()`. */
async function holding(take: (tx: Db['$client']) => Promise<unknown>) {
  let release: () => void = () => {};
  await new Promise<void>((taken) => {
    void owner.$client.begin(async (tx) => {
      await take(tx as unknown as Db['$client']);
      taken();
      await new Promise<void>((done) => {
        release = done;
      });
    });
  });
  return () => release();
}
/**
 * Counts the answers that came, and waits until `n` requests wait for a lock or have answered. Who
 * waits is read from pg_locks, which every role reads: pg_stat_activity tells what another role's
 * session waits for to a superuser alone, and the admin of a cloud's Postgres is none. A wait for a
 * row names no database, so a backend counts by what it holds in this one. A wait that never comes
 * fails the test: going on without it would only be a long sleep.
 */
function line() {
  let answered = 0;
  const later = <T>(answer: Promise<T>) => {
    const counted = () => {
      answered += 1;
    };
    answer.then(counted, counted);
    return answer;
  };
  const waits = async (n: number) => {
    let seen = 0;
    for (let tried = 0; tried < 500; tried += 1) {
      const [busy] = await owner.$client`
        select count(distinct w.pid)::int as n from pg_locks w
         where not w.granted
           and w.pid in (select l.pid from pg_locks l
                          where l.database = (select oid from pg_database
                                               where datname = current_database()))`;
      seen = busy?.n ?? 0;
      if (seen + answered >= n) return;
      await new Promise((done) => setTimeout(done, 20));
    }
    throw new Error(`${n} should wait for a lock or be over: ${seen} wait, ${answered} are over`);
  };
  return { later, waits };
}
const leftOf = async (people: string[]) => {
  const [row] = await owner.$client`
    select (select count(*) from board_sign_ins where principal_id = any (${people}::uuid[]))::int
         + (select count(*) from board_codes where principal_id = any (${people}::uuid[]))::int as n`;
  return row?.n;
};

it('fails nobody when two people are each removed from one team while they leave the other', async () => {
  const { p, r, a, b, as } = await inTwoTeams('editor');
  for (const who of [p, r]) {
    await connect(who);
    const { userCode } = await openBoardCode(ctx);
    expect(await decideBoardCode(ctx, who, userCode, true)).toBe(true);
  }
  const { later, waits } = line();
  // Somebody holds the lock of each team's access rules, which a removal and a leave both take.
  const rules = (team: { id: string }) =>
    holding(
      (tx) =>
        tx`select pg_advisory_xact_lock(hashtextextended('access-rules:' || ${team.id}::text, 0))`,
    );
  const [freeA, freeB] = [await rules(a), await rules(b)];
  // The leaves come first, so each is the first in line for its team's lock, with nothing of the
  // board's held. A removal that held its person's code and sign-in by now, as it once did, and a
  // leave that takes them after the lock made a circle of four: a's leave waited for the removal
  // in b, that for b's lock, b's leave for the removal in a, and that for a's lock.
  const leaves = [
    later(leaveWorkspace(ctx, await as(r, a))),
    later(leaveWorkspace(ctx, await as(p, b))),
  ];
  await waits(2);
  const removals = [
    later(removeMember(beside, await as(boss, a), { principalId: p })),
    later(removeMember(beside, await as(boss, b), { principalId: r })),
  ];
  await waits(4);
  freeA();
  freeB();
  expect(await Promise.allSettled([...leaves, ...removals])).toEqual(
    Array.from({ length: 4 }, () => ({ status: 'fulfilled', value: undefined })),
  );
  expect(await leftOf([p, r])).toBe(0);
});

it('fails nobody when two admins of two teams are each removed from one while they say yes', async () => {
  const { p, r, a, b, as } = await inTwoTeams('admin');
  const [forP, forR] = [await openBoardCode(ctx), await openBoardCode(ctx)];
  const { later, waits } = line();
  // Somebody holds the boss's rows, an admin's in both teams: each removal has its own person's
  // row and stops at the admins' rows, before the other person's.
  const free = await holding(
    (tx) => tx`
      select 1 from workspace_members
       where principal_id = ${boss} and workspace_id in (${a.id}, ${b.id}) for update`,
  );
  const removals = [
    later(removeMember(ctx, await as(boss, a), { principalId: p })),
    later(removeMember(ctx, await as(boss, b), { principalId: r })),
  ];
  await waits(2);
  // Each says yes: that locks their two memberships. In the order of the rows each took the row
  // the other removal waits for, and waited for the row of their own removal: a circle of four.
  const yeses = [
    later(decideBoardCode(beside, p, forP.userCode, true)),
    later(decideBoardCode(beside, r, forR.userCode, true)),
  ];
  await waits(4);
  free();
  expect(await Promise.allSettled([...removals, ...yeses])).toEqual([
    { status: 'fulfilled', value: undefined },
    { status: 'fulfilled', value: undefined },
    // Each is still in one team, whichever of the two came first.
    { status: 'fulfilled', value: true },
    { status: 'fulfilled', value: true },
  ]);
});
