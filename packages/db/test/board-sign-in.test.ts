// DEV-32584: a person's sign-in from the board of a self-hosted server at the database level
// (sql/382-board-sign-in.sql). Who may run which function, that a code needs a person's yes and
// works once, that a second use of a refresh token ends the sign-in, and how a sign-in ends.
import { randomUUID } from 'node:crypto';
import { type SQL, sql } from 'drizzle-orm';
import type postgres from 'postgres';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Caller, type Db, withPrincipal, withUser } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const TABLES = ['board_sign_ins', 'board_tokens', 'board_codes'];
/** How often a removal meets a yes, a fetch and a refresh with nothing to hold them in place. */
const ROUNDS = 200;

let database: TestDatabase;
let admin: Db;
let holders: Db; // open transactions that only hold a row
let app: Db;
let a: Caller; // a person
let b: Caller; // another person
let agent: Caller; // an agent of a

/** The rows, or the SQLSTATE the database refused with. */
async function run(caller: Caller | null, query: SQL): Promise<Record<string, unknown>[] | string> {
  try {
    if (!caller) return [...(await app.execute(query))];
    return [...(await withPrincipal(app, caller, (tx) => tx.execute(query)))];
  } catch (error) {
    return (error as { cause?: { code?: string } }).cause?.code ?? String(error);
  }
}
/** The hours until or since a row's time, to one decimal. */
const hours = (column: string) =>
  sql.raw(`round(abs(extract(epoch from ${column} - now())) / 3600, 1)::float`);
const count = async (table: string, where: SQL) => {
  const [row] = await admin.execute<{ n: number }>(
    sql`select count(*)::int as n from ${sql.identifier(table)} where ${where}`,
  );
  return row?.n;
};
const one = (rows: Record<string, unknown>[] | string, name: string) =>
  typeof rows === 'string' ? rows : rows[0]?.[name];

const add = async (device: string, user: string) =>
  one(await run(null, sql`select add_board_code(${device}, ${user}) as x`), 'x');
/** As the person, with no workspace: withUser, as the page does it. */
const asPerson = (who: Pick<Caller, 'principalId'>, asked: SQL) =>
  withUser(app, { principalId: who.principalId, requestId: 'test' }, async (tx) => {
    const [row] = await tx.execute<{ x: boolean }>(sql`select ${asked} as x`);
    return row?.x;
  });
/** What the page asks before it shows a code to the person who opened it. */
const waits = (user: string, who: Pick<Caller, 'principalId'> = a) =>
  asPerson(who, sql`board_code_waits(${user})`);
const decide = (who: Pick<Caller, 'principalId'>, user: string, allow: boolean) =>
  asPerson(who, sql`decide_board_code(${user}, ${allow})`);
const trade = async (device: string, access: string, refresh: string) =>
  one(await run(null, sql`select trade_board_code(${device}, ${access}, ${refresh}) as x`), 'x');
const renew = async (refresh: string, access: string, next: string) =>
  one(await run(null, sql`select renew_board_tokens(${refresh}, ${access}, ${next}) as x`), 'x');
const person = async (access: string) =>
  one(await run(null, sql`select person_of_board_token(${access}) as x`), 'x');

/** A sign-in of this person: the hashes of its code and its two tokens. */
async function signedIn(who: Caller) {
  const [device, user, access, refresh] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  expect(await add(device, user)).toBe(true);
  expect(await decide(who, user, true)).toBe(true);
  expect(await trade(device, access, refresh)).toBe('ok');
  return { device, access, refresh };
}

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  holders = database.connect('admin');
  app = database.connect('app');
  a = await seed(admin, 'a');
  b = await seed(admin, 'b');
  const [bot] = await admin.$client`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a@app', ${a.workspaceId}, 'user', ${a.principalId}) returning id`;
  agent = { ...a, kind: 'agent', principalId: bot?.id, ownerPrincipalId: a.principalId };
});
afterAll(() => database?.drop());

it('lets no role read or write the tables, and gives the API the functions it calls', async () => {
  for (const table of TABLES) {
    expect(await run(a, sql`select * from ${sql.identifier(table)}`)).toBe('42501');
    expect(await run(a, sql`delete from ${sql.identifier(table)}`)).toBe('42501');
  }
  const tables = await admin.$client`
    select r.role, t.name, has_table_privilege(r.role, t.name, 'select, insert, update, delete') as may
      from unnest(array['onebrain_app', 'onebrain_worker', 'onebrain_loop']) r(role),
           unnest(${TABLES}::text[]) t(name)`;
  expect(tables).toHaveLength(9);
  expect(tables.filter((row) => row.may)).toEqual([]);
  const rows = await admin.$client`
    select p.proname as name, has_function_privilege('public', p.oid, 'execute') as open,
           has_function_privilege('onebrain_app', p.oid, 'execute') as app,
           has_function_privilege('onebrain_worker', p.oid, 'execute') as worker,
           has_function_privilege('onebrain_loop', p.oid, 'execute') as loop
      from pg_proc p
     where p.proname in ('add_board_code', 'board_code_waits', 'decide_board_code',
       'trade_board_code', 'renew_board_tokens', 'person_of_board_token', 'end_board_sign_in',
       'end_my_board_sign_ins', 'put_board_tokens', 'sweep_board_sign_ins', 'board_person')
     order by 1`;
  expect(rows).toHaveLength(11);
  const inside = ['put_board_tokens', 'sweep_board_sign_ins', 'board_person'];
  for (const row of rows) {
    expect({ ...row }).toEqual({
      name: row.name,
      open: false,
      app: !inside.includes(row.name),
      worker: false,
      loop: false,
    });
  }
});

it('signs a person in once they said yes, and not before', async () => {
  const [device, user] = [randomUUID(), randomUUID()];
  expect(await add(device, user)).toBe(true);
  expect(await add(randomUUID(), user)).toBe(false); // the short code is taken
  expect(await waits(user)).toBe(true);
  expect(await trade(device, 'a1', 'r1')).toBe('authorization_pending');
  expect(await decide(a, user, true)).toBe(true);
  expect(await waits(user)).toBe(false);
  expect(await decide(b, user, true)).toBe(false); // nobody takes it over
  expect(await trade(device, 'a1', 'r1')).toBe('ok');
  expect(await trade(device, 'a2', 'r2')).toBe('expired_token'); // one use
  expect(await person('a1')).toBe(a.principalId);
  expect(await person('r1')).toBeNull(); // a refresh token opens nothing
  const lives = async (hash: string) => {
    const [row] = await admin.execute<{ h: number }>(
      sql`select ${hours('expires_at')} as h from board_tokens where token_hash = ${hash}`,
    );
    return row?.h;
  };
  expect(await lives('a1')).toBe(1);
  expect(await lives('r1')).toBe(60 * 24);
});

it('takes a no, an agent and a code whose time is over for no sign-in', async () => {
  const [device, user] = [randomUUID(), randomUUID()];
  await add(device, user);
  expect(await decide(a, user, false)).toBe(true);
  expect(await trade(device, 'x', 'y')).toBe('access_denied');
  expect(await count('board_codes', sql`device_hash = ${device}`)).toBe(0); // used up
  const [second, short] = [randomUUID(), randomUUID()];
  await add(second, short);
  expect(await decide(agent, short, true)).toBe(false);
  await admin.execute(sql`update board_codes set expires_at = now() where device_hash = ${second}`);
  expect(await waits(short)).toBe(false);
  expect(await decide(a, short, true)).toBe(false);
  expect(await trade(second, 'x', 'y')).toBe('expired_token');
});

it('renews once, and a second use of a refresh token ends the sign-in', async () => {
  const { access, refresh } = await signedIn(a);
  expect(await renew(access, 'n1', 'n2')).toBe(false); // an access token renews nothing
  expect(await renew(refresh, 'b-access', 'b-refresh')).toBe(true);
  expect(await person('b-access')).toBe(a.principalId);
  expect(await renew(refresh, 'c-access', 'c-refresh')).toBe(false);
  for (const token of [access, 'b-access', 'c-access']) expect(await person(token)).toBeNull();
  expect(await renew('b-refresh', 'd', 'e')).toBe(false);
});

it('ends with its person, by its own token, and all of a person at once', async () => {
  const first = await signedIn(a);
  const other = await signedIn(b);
  await run(null, sql`select end_board_sign_in(${first.refresh})`);
  expect(await person(first.access)).toBeNull();
  const [two, three] = [await signedIn(a), await signedIn(a)];
  const ended = await withUser(app, { principalId: a.principalId, requestId: 'test' }, (tx) =>
    tx.execute<{ n: number }>(sql`select end_my_board_sign_ins() as n`),
  );
  expect(ended[0]?.n).toBeGreaterThanOrEqual(2);
  for (const signIn of [two, three]) expect(await person(signIn.access)).toBeNull();
  expect(await person(other.access)).toBe(b.principalId);
  await admin.execute(sql`update principals set deleted_at = now() where id = ${b.principalId}`);
  expect(await person(other.access)).toBeNull();
  expect(await renew(other.refresh, 'p', 'q')).toBe(false);
});

/** A new person in a's team, as an editor. */
async function member(name: string): Promise<Caller> {
  const [row] = await admin.$client`
    insert into principals (kind, display_name, email)
    values ('user', ${name}, ${`${name}@test`}) returning id`;
  const who: Caller = { ...a, principalId: row?.id, actsAs: row?.id, role: 'editor' };
  await join(who);
  return who;
}
const join = (who: Caller) => admin.$client`
  insert into workspace_members (workspace_id, principal_id, role)
  values (${who.workspaceId}, ${who.principalId}, 'editor')`;
/** A yes of this person that no board has fetched yet: the hash of its code. */
async function saidYes(who: Caller) {
  const [device, user] = [randomUUID(), randomUUID()];
  await add(device, user);
  expect(await decide(who, user, true)).toBe(true);
  return device;
}
/** Whether any of the tokens still signs in or renews, and whether the yes still gives tokens. */
async function works(sign: { access: string; refresh: string }, yes?: string) {
  return {
    access: (await person(sign.access)) !== null,
    renews: await renew(sign.refresh, randomUUID(), randomUUID()),
    ...(yes ? { yes: await trade(yes, randomUUID(), randomUUID()) } : {}),
  };
}
const OVER = { access: false, renews: false };

it('ends when an admin removes the person, and adding them again brings nothing back', async () => {
  const c = await member('c');
  const [first, second, yes] = [await signedIn(c), await signedIn(c), await saidYes(c)];
  // What removeMember asks before the membership goes takes no sign-in: the end of the row does,
  // for every way a membership ends, so that all of them take the locks in one order. So no admin
  // signs a person out by their id alone, this team's or another's.
  const other = await seed(admin, 'other-team');
  await run(other, sql`select forget_member_access(${c.principalId}::uuid)`);
  await run(a, sql`select forget_member_access(${c.principalId}::uuid)`);
  expect(await person(first.access)).toBe(c.principalId);

  // The removal, as removeMember runs it: every sign-in of theirs, and the yes.
  expect(await remove(c)).toBe('removed');
  expect(await works(first, yes)).toEqual({ ...OVER, yes: 'expired_token' });
  expect(await works(second)).toEqual(OVER);
  expect(await nothingOf(c)).toEqual([0, 0]);

  // A member again, a new yes signs them in again: the old tokens stay over.
  await join(c);
  const third = await signedIn(c);
  expect(await person(third.access)).toBe(c.principalId);
  expect(await person(first.access)).toBeNull();
  // Nobody else's sign-in is touched.
  const theirs = await signedIn(other);
  expect(await remove(c)).toBe('removed');
  expect(await person(theirs.access)).toBe(other.principalId);
});

it('ends with the membership itself, however it goes: removed, left, or the team deleted', async () => {
  // The row alone, with nothing asked before: what an operator's own statement does too.
  const d = await member('d');
  const [gone, yes] = [await signedIn(d), await saidYes(d)];
  await admin.$client`
    delete from workspace_members
     where workspace_id = ${d.workspaceId} and principal_id = ${d.principalId}`;
  expect(await works(gone, yes)).toEqual({ ...OVER, yes: 'expired_token' });
  await join(d);
  expect(await works(gone)).toEqual(OVER); // back in the team, and no old token with them

  // The person leaves by their own hand.
  const left = await signedIn(d);
  expect(await run(d, sql`select outcome from leave_workspace()`)).toEqual([{ outcome: 'left' }]);
  expect(await works(left)).toEqual(OVER);

  // The team is deleted: its members go with it, and each one's sign-ins.
  const team = await seed(admin, 'short-lived');
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${team.workspaceId}, ${d.principalId}, 'viewer')`;
  const [boss, guest] = [await signedIn(team), await signedIn(d)];
  await admin.execute(sql`select delete_workspace_rows(${team.workspaceId}::uuid)`);
  expect(await works(boss)).toEqual(OVER);
  expect(await works(guest)).toEqual(OVER);

  // A role that changes ends nothing: the token is the person's, with the role of the day.
  const e = await member('e');
  const kept = await signedIn(e);
  await admin.$client`
    update workspace_members set role = 'viewer'
     where workspace_id = ${e.workspaceId} and principal_id = ${e.principalId}`;
  expect(await person(kept.access)).toBe(e.principalId);
});

it('needs a membership: a person in no team says no yes, and no token is made for one', async () => {
  const [row] = await admin.$client`
    insert into principals (kind, display_name, email)
    values ('user', 'loner', 'loner@test') returning id`;
  const loner = { ...a, principalId: row?.id as string, actsAs: row?.id as string };
  const [device, user] = [randomUUID(), randomUUID()];
  await add(device, user);
  // The answers of a code nobody knows, for each thing the page asks.
  expect(await waits(user, loner)).toBe(false);
  expect(await decide(loner, user, true)).toBe(false);
  expect(await decide(loner, user, false)).toBe(false);
  expect(await trade(device, 'x', 'y')).toBe('authorization_pending'); // it still waits
  expect(await waits(user)).toBe(true);

  // A yes and a sign-in that the functions above never make for them: neither gives a token.
  await admin.execute(sql`update board_codes set decided_at = now(), principal_id = ${loner.principalId}
                           where device_hash = ${device}`);
  expect(await trade(device, 'lone-access', 'lone-refresh')).toBe('expired_token');
  await admin.execute(sql`
    with made as (insert into board_sign_ins (principal_id, expires_at)
                  values (${loner.principalId}, now() + interval '1 day') returning id)
    insert into board_tokens (sign_in, kind, token_hash, expires_at)
    select id, 'refresh', 'old-refresh', now() + interval '1 day' from made`);
  expect(await renew('old-refresh', 'lone-access', 'lone-refresh')).toBe(false);
  expect(await count('board_sign_ins', sql`principal_id = ${loner.principalId}`)).toBe(0);
  expect(await count('board_tokens', sql`token_hash like 'lone-%'`)).toBe(0);

  // Added to a team later, they sign in anew.
  await join(loner);
  expect(await person((await signedIn(loner)).access)).toBe(loner.principalId);
});

/**
 * The backends of this database that wait for a lock. From pg_locks, which every role reads:
 * pg_stat_activity tells what another role's session waits for to a superuser alone, and the admin
 * of a cloud's Postgres is none (CI's job "Postgres without a superuser"). A wait for a row names
 * no database, so a backend counts by what it holds in this one.
 */
const waiters = async (tx: postgres.TransactionSql): Promise<number[]> => {
  const rows = await tx`
    select distinct w.pid from pg_locks w
     where not w.granted
       and w.pid in (select l.pid from pg_locks l
                      where l.database = (select oid from pg_database
                                           where datname = current_database()))`;
  return rows.map((row) => row.pid as number);
};
/**
 * Waits until `n` statements of this database wait for a lock, or `answered()` says they are over.
 * A wait that never comes fails the test: going on without it would only be a long sleep.
 */
async function inLine(tx: postgres.TransactionSql, n: number, answered: () => number) {
  let seen = 0;
  for (let tried = 0; tried < 500; tried += 1) {
    seen = (await waiters(tx)).length;
    if (seen + answered() >= n) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error(`${n} should wait for a lock or be over: ${seen} wait, ${answered()} are over`);
}
/**
 * What removeMember runs for a member of a team, a's unless `by` is another team's admin: its
 * statements that take a lock, in its order and in one transaction.
 */
async function remove(who: Caller, by: Caller = a): Promise<string> {
  const theirs = sql`workspace_id = ${by.workspaceId} and principal_id = ${who.principalId}`;
  try {
    await withPrincipal(app, by, async (tx) => {
      await tx.execute(sql`select role from workspace_members where ${theirs} for update`);
      await tx.execute(sql`select forget_member_access(${who.principalId}::uuid)`);
      await tx.execute(sql`select access_rules_forget(${who.principalId}::uuid)`);
      await tx.execute(sql`delete from workspace_members where ${theirs}`);
    });
    return 'removed';
  } catch (error) {
    return (error as { cause?: { code?: string } }).cause?.code ?? String(error);
  }
}

it('ends a sign-in that a board fetches while the membership goes', async () => {
  const f = await member('f');
  const yes = await saidYes(f);
  const access = randomUUID();
  let removed: Promise<unknown> = Promise.resolve();
  let traded: Promise<unknown> = Promise.resolve();
  await admin.$client.begin(async (tx) => {
    // Somebody holds the code for a moment, so the board's request stops halfway: it has locked
    // the memberships of who said yes, and the removal that comes now waits for it.
    await tx`select 1 from board_codes where device_hash = ${yes} for update`;
    traded = trade(yes, access, randomUUID());
    await inLine(tx, 1, () => 0);
    removed = admin.$client`
      delete from workspace_members
       where workspace_id = ${f.workspaceId} and principal_id = ${f.principalId}`.execute();
    await inLine(tx, 2, () => 0);
  });
  expect(await traded).toBe('ok');
  await removed;
  expect(await person(access)).toBeNull();
  expect(await count('board_sign_ins', sql`principal_id = ${f.principalId}`)).toBe(0);
});

it('gives the tokens at the next request when the yes comes while the board asks', async () => {
  const [device, user, access] = [randomUUID(), randomUUID(), randomUUID()];
  await add(device, user);
  let asked: Promise<unknown> = Promise.resolve();
  await admin.$client.begin(async (tx) => {
    // The yes, not committed yet: the board's request sees a code that waits, then waits for it.
    await tx`update board_codes set decided_at = now(), principal_id = ${a.principalId}
              where user_hash = ${user}`;
    asked = trade(device, randomUUID(), randomUUID());
    await inLine(tx, 1, () => 0);
  });
  expect(await asked).toBe('authorization_pending');
  expect(await trade(device, access, randomUUID())).toBe('ok');
  expect(await person(access)).toBe(a.principalId);
});

it('waits for a removal that has not committed yet, and then signs nobody in', async () => {
  const g = await member('g');
  const before = await signedIn(g);
  const [device, user] = [randomUUID(), randomUUID()];
  await add(device, user);
  let answered = 0;
  const later = <T>(answer: Promise<T>) => {
    void answer.then(() => {
      answered += 1;
    });
    return answer;
  };
  let yes: Promise<unknown> = Promise.resolve();
  let renewed: Promise<unknown> = Promise.resolve();
  await admin.$client.begin(async (tx) => {
    await tx`
      delete from workspace_members
       where workspace_id = ${g.workspaceId} and principal_id = ${g.principalId}`;
    yes = later(decide(g, user, true));
    renewed = later(renew(before.refresh, randomUUID(), randomUUID()));
    await inLine(tx, 2, () => answered);
    expect(answered).toBe(0); // both wait: the membership is still there for everyone else
  });
  expect(await yes).toBe(false);
  expect(await renewed).toBe(false);
  expect(await trade(device, randomUUID(), randomUUID())).toBe('authorization_pending');
  // Added again before anything else happens: nothing from before comes back.
  await join(g);
  expect(await trade(device, randomUUID(), randomUUID())).toBe('authorization_pending');
  expect(await works(before)).toEqual(OVER);
  expect(await count('board_sign_ins', sql`principal_id = ${g.principalId}`)).toBe(0);
});

it('lets a refresh and a removal that meet both finish', async () => {
  const h = await member('h');
  const signIn = await signedIn(h);
  let removed: Promise<unknown> = Promise.resolve();
  let renewed: Promise<unknown> = Promise.resolve();
  await admin.$client.begin(async (tx) => {
    // Somebody holds the sign-in for a moment, so the two are under way at once: the removal
    // first, then the refresh.
    await tx`select 1 from board_sign_ins where principal_id = ${h.principalId} for update`;
    removed = remove(h);
    await inLine(tx, 1, () => 0);
    renewed = renew(signIn.refresh, randomUUID(), randomUUID());
    await inLine(tx, 2, () => 0);
  });
  expect(await removed).toBe('removed');
  expect(await renewed).toBe(false);
  expect(await count('workspace_members', sql`principal_id = ${h.principalId}`)).toBe(0);
  expect(await count('board_sign_ins', sql`principal_id = ${h.principalId}`)).toBe(0);
});

it('leaves no sign-in and fails nobody, however a removal meets a yes, a fetch and a refresh', async () => {
  const k = await member('k');
  for (let round = 0; round < ROUNDS; round += 1) {
    // A refresh and a removal at once. The access token is over, as it mostly is when a board
    // refreshes, so the refresh's own sweep takes a row the removal takes too.
    const signIn = await signedIn(k);
    await admin.execute(sql`update board_tokens set expires_at = now() - interval '1 second'
                             where token_hash = ${signIn.access}`);
    const [gone, renewed] = await Promise.all([
      remove(k),
      renew(signIn.refresh, randomUUID(), randomUUID()),
    ]);
    expect([gone, typeof renewed], `round ${round}`).toEqual(['removed', 'boolean']);
    expect(await count('board_sign_ins', sql`principal_id = ${k.principalId}`)).toBe(0);
    await join(k);

    // A yes and the board's request at once with a removal, and the person added again after.
    const [device, user] = [randomUUID(), randomUUID()];
    await add(device, user);
    const [left, said] = await Promise.all([
      remove(k),
      decide(k, user, true).then(() => trade(device, randomUUID(), randomUUID())),
    ]);
    expect(left, `round ${round}`).toBe('removed');
    expect(['ok', 'authorization_pending', 'expired_token'], `round ${round}`).toContain(said);
    expect(await count('board_sign_ins', sql`principal_id = ${k.principalId}`)).toBe(0);
    await join(k);
    expect(await trade(device, randomUUID(), randomUUID()), `round ${round}`).not.toBe('ok');
    expect(await count('board_sign_ins', sql`principal_id = ${k.principalId}`)).toBe(0);

    // A refresh while the person ends every sign-in of theirs, again with a token that is over.
    const last = await signedIn(k);
    await admin.execute(sql`update board_tokens set expires_at = now() - interval '1 second'
                             where token_hash = ${last.access}`);
    const [ended, again] = await Promise.all([
      asPerson(k, sql`end_my_board_sign_ins() > 0`).catch(String),
      renew(last.refresh, randomUUID(), randomUUID()),
    ]);
    expect([ended, typeof again], `round ${round}`).toEqual([true, 'boolean']);
    expect(await count('board_sign_ins', sql`principal_id = ${k.principalId}`)).toBe(0);
  }
}, 120_000);

/** A second team this person is in too: its admin, as a caller. */
async function alsoIn(who: Caller, slug: string): Promise<Caller> {
  const team = await seed(admin, slug);
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${team.workspaceId}, ${who.principalId}, 'editor')`;
  return team;
}
/** The person's membership of that team ends: they leave it, or the team is deleted. */
async function endsIn(who: Caller, team: Caller, how: 'leaves' | 'deleted'): Promise<string> {
  const rows =
    how === 'leaves'
      ? await run(
          { ...who, workspaceId: team.workspaceId },
          sql`select outcome from leave_workspace()`,
        )
      : await admin
          .execute(
            sql`select 'deleted' as outcome from delete_workspace_rows(${team.workspaceId}::uuid)`,
          )
          .then(
            (answer) => [...answer],
            (error) => (error as { cause?: { code?: string } }).cause?.code ?? String(error),
          );
  return String(one(rows, 'outcome'));
}
const nothingOf = async (who: Caller) => [
  await count('board_sign_ins', sql`principal_id = ${who.principalId}`),
  await count('board_codes', sql`principal_id = ${who.principalId}`),
];

it('lets a removal in one team and the end of the same membership in another both finish', async () => {
  for (const how of ['leaves', 'deleted'] as const) {
    const m = await member(`two-teams-${how}`);
    const team = await alsoIn(m, `second-team-${how}`);
    await signedIn(m);
    await saidYes(m);
    let removed: Promise<unknown> = Promise.resolve();
    let ended: Promise<unknown> = Promise.resolve();
    await admin.$client.begin(async (tx) => {
      // Somebody holds the sign-in for a moment, so the two are under way at once: the removal
      // first, then the other team's. Whichever took the code first waits for nothing the other
      // holds.
      await tx`select 1 from board_sign_ins where principal_id = ${m.principalId} for update`;
      removed = remove(m);
      await inLine(tx, 1, () => 0);
      ended = endsIn(m, team, how);
      await inLine(tx, 2, () => 0);
    });
    expect([await removed, await ended], how).toEqual(['removed', how === 'leaves' ? 'left' : how]);
    expect(await count('workspace_members', sql`principal_id = ${m.principalId}`), how).toBe(0);
    expect(await nothingOf(m), how).toEqual([0, 0]);
  }
});

it('fails nobody when a person is removed from one team while they leave another, or it is deleted', async () => {
  const m = await member('in-two-teams');
  const stays = await alsoIn(m, 'the-team-they-leave');
  const again = (team: Caller) => admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${team.workspaceId}, ${m.principalId}, 'editor')`;
  for (let round = 0; round < ROUNDS; round += 1) {
    await signedIn(m);
    await saidYes(m);
    expect(await Promise.all([remove(m), endsIn(m, stays, 'leaves')]), `round ${round}`).toEqual([
      'removed',
      'left',
    ]);
    expect(await nothingOf(m), `round ${round}`).toEqual([0, 0]);
    await join(m);
    await again(stays);

    const goes = await alsoIn(m, `short-lived-${round}`);
    await signedIn(m);
    await saidYes(m);
    expect(await Promise.all([remove(m), endsIn(m, goes, 'deleted')]), `round ${round}`).toEqual([
      'removed',
      'deleted',
    ]);
    expect(await nothingOf(m), `round ${round}`).toEqual([0, 0]);
    await join(m);
  }
}, 240_000);

it('lets two teams that are deleted at once both go, with two signed-in members in common', async () => {
  const [p, r] = [await member('in-both-teams-1'), await member('in-both-teams-2')];
  // Both are in two more teams, and their rows are the other way round in the second.
  const [one, two] = [await alsoIn(p, 'deleted-one'), await alsoIn(r, 'deleted-two')];
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${one.workspaceId}, ${r.principalId}, 'editor'), (${two.workspaceId}, ${p.principalId}, 'editor')`;
  for (const who of [p, r]) {
    await signedIn(who);
    await saidYes(who);
  }
  let answered = 0;
  const later = <T>(answer: Promise<T>) => {
    void answer.then(() => {
      answered += 1;
    });
    return answer;
  };
  // Somebody holds r's sign-in for a moment, so both deletions are under way at once. Each going
  // through its members in the order of its rows, the first held r's code and the second all of
  // p's, and each waited for what the other held.
  const stop = await holdRows('board_sign_ins', 'principal_id', r.principalId);
  const first = later(endsIn(r, two, 'deleted'));
  await lined(1, () => answered);
  const second = later(endsIn(p, one, 'deleted'));
  await lined(2, () => answered);
  stop.release();
  expect([await first, await second]).toEqual(['deleted', 'deleted']);
  expect([await nothingOf(p), await nothingOf(r)]).toEqual([
    [0, 0],
    [0, 0],
  ]);
});

/** `n` waiting codes named `name`, each a second older than the one before; `by` opened them. */
const pile = (name: string, n: number, by: string | null = null) =>
  admin.execute(sql`
    insert into board_codes (device_hash, user_hash, expires_at, created_at, principal_id)
    select ${name} || '-d' || i, ${name} || '-u' || i, now() + interval '10 minutes',
           now() - i * interval '1 second', ${by}::uuid
      from generate_series(1, ${n}::int) i`);
const there = (user: string) => count('board_codes', sql`user_hash = ${user}`);
const waiting = () => count('board_codes', sql`decided_at is null`);

it('past the bound shrinks the biggest pile from its oldest, whoever made it', async () => {
  await admin.execute(sql`delete from board_codes`);
  // The oldest code of all is the one a person looks at. Then 1,100 that nobody opened, and one
  // somebody just asked for.
  const looks = await member('looks');
  const [single, fresh] = [randomUUID(), randomUUID()];
  await add(randomUUID(), single);
  await admin.execute(sql`update board_codes set created_at = now() - interval '9 minutes'
                           where user_hash = ${single}`);
  expect(await waits(single, looks)).toBe(true);
  await pile('asked', 1100);
  await add(randomUUID(), fresh);
  expect(await waiting()).toBe(1002); // 100 go with one request
  await add(randomUUID(), randomUUID());
  expect(await waiting()).toBe(1000);
  expect([await there(single), await there(fresh)]).toEqual([1, 1]);
  expect([await there('asked-u998'), await there('asked-u997')]).toEqual([0, 1]);

  // One person opens all that is left of them, and ten more: now theirs is the pile that shrinks.
  await admin.execute(sql`update board_codes set principal_id = ${a.principalId}
                           where user_hash like 'asked-%'`);
  await pile('more', 10, a.principalId);
  const mine = () => count('board_codes', sql`principal_id = ${a.principalId}`);
  expect([await mine(), await waiting()]).toEqual([1007, 1010]);
  const other = randomUUID();
  await add(randomUUID(), other); // another person's, which nobody opened yet
  expect([await mine(), await waiting()]).toEqual([996, 1000]);
  await add(randomUUID(), randomUUID());
  await add(randomUUID(), randomUUID());
  expect([await mine(), await waiting()]).toEqual([994, 1000]);
  expect([await there(single), await there(fresh), await there(other)]).toEqual([1, 1, 1]);
  expect([await there('asked-u985'), await there('asked-u984')]).toEqual([0, 1]);
});

it('takes a code a person opened only when no unopened one has as many newer ones', async () => {
  // Two piles of one size: they shrink together, the unopened one first.
  await admin.execute(sql`delete from board_codes`);
  await pile('mine', 600, a.principalId);
  await pile('free', 600);
  const mine = () => count('board_codes', sql`principal_id = ${a.principalId}`);
  const free = () => count('board_codes', sql`principal_id is null`);
  await add(randomUUID(), randomUUID());
  expect([await mine(), await free()]).toEqual([550, 551]);
  expect([await there('mine-u551'), await there('mine-u550')]).toEqual([0, 1]);
  expect([await there('free-u551'), await there('free-u550')]).toEqual([0, 1]);

  // More opened by one person than may wait, and some nobody opened: only that person's go.
  await admin.execute(sql`delete from board_codes`);
  await pile('mine', 1051, a.principalId);
  await pile('free', 151);
  await add(randomUUID(), randomUUID());
  expect([await mine(), await free()]).toEqual([951, 152]);

  // A thousand people with one opened code each, and three nobody opened: those three go first,
  // then the oldest of the opened ones.
  await admin.execute(sql`delete from board_codes`);
  await admin.execute(sql`
    with people as (
      insert into principals (kind, display_name, email)
      select 'user', 'one-' || i, 'one-' || i || '@test' from generate_series(1, 1000) i
      returning id, display_name)
    insert into board_codes (device_hash, user_hash, expires_at, created_at, principal_id)
    select display_name || '-d', display_name || '-u', now() + interval '10 minutes',
           now() - split_part(display_name, '-', 2)::int * interval '1 second', id
      from people`);
  await pile('free', 3);
  const last = randomUUID();
  await add(randomUUID(), last);
  expect([await count('board_codes', sql`user_hash like 'free-%'`), await there(last)]).toEqual([
    0, 1,
  ]);
  expect([await there('one-1000-u'), await there('one-999-u'), await waiting()]).toEqual([
    0, 1, 1000,
  ]);
});

it('keeps a code whose yes, or whose opening, commits while another request thins the waiting codes', async () => {
  await admin.execute(sql`delete from board_codes`);
  let kept = 0;
  for (let round = 0; round < 100 && kept < 20; round += 1) {
    // 1,010 wait, and this one is the oldest nobody opened: the next to go.
    await pile(`queue-${round}`, 1009 - ((await waiting()) ?? 0));
    const [device, user] = [randomUUID(), randomUUID()];
    await admin.execute(sql`
      insert into board_codes (device_hash, user_hash, expires_at, created_at)
      values (${device}, ${user}, now() + interval '10 minutes', now() - interval '1 hour')`);
    // Sent together: the person's yes, or the page they open, and somebody's request for a code.
    const says = round % 2 === 0;
    const [done] = await Promise.all([
      says ? decide(a, user, true) : waits(user, a),
      add(randomUUID(), randomUUID()),
    ]);
    // The request may come first, and then the page has no such code. What the page said yes to,
    // or showed, is there: the request saw it waiting, and looked again once it held the row.
    if (done) {
      kept += 1;
      expect(await there(user), `round ${round}, ${says ? 'yes' : 'opened'}`).toBe(1);
      if (says)
        expect(await trade(device, randomUUID(), randomUUID()), `round ${round}`).toBe('ok');
    }
    await admin.execute(sql`delete from board_codes where user_hash = ${user}`);
  }
  expect(kept).toBeGreaterThan(0);
}, 120_000);

it('keeps a code its person opened and then said yes to while a request thins their own pile', async () => {
  await admin.execute(sql`delete from board_codes`);
  let kept = 0;
  for (let round = 0; round < 100 && kept < 20; round += 1) {
    // 1,010 wait, all opened by one person, and this one is the oldest of them: the next to go.
    await pile(`opened-${round}`, 1009 - ((await waiting()) ?? 0), a.principalId);
    const [device, user] = [randomUUID(), randomUUID()];
    await admin.execute(sql`
      insert into board_codes (device_hash, user_hash, expires_at, created_at)
      values (${device}, ${user}, now() + interval '10 minutes', now() - interval '1 hour')`);
    // The page's own order: it showed the code, so the code is this person's before their yes.
    expect(await waits(user, a)).toBe(true);
    // Sent together: the yes, and somebody's request for a code. The yes changes no opener, so
    // the request that only looked at who opened the code again took it as the one it had picked.
    const [said] = await Promise.all([decide(a, user, true), add(randomUUID(), randomUUID())]);
    if (said) {
      kept += 1;
      expect(await there(user), `round ${round}`).toBe(1);
      expect(await trade(device, randomUUID(), randomUUID()), `round ${round}`).toBe('ok');
    }
    await admin.execute(sql`delete from board_codes where user_hash = ${user}`);
  }
  expect(kept).toBeGreaterThan(0);
}, 120_000);

/** An open transaction of its own that holds the rows where `column` is `value` until `release()`. */
async function holdRows(table: 'board_tokens' | 'board_sign_ins', column: string, value: string) {
  let release: () => void = () => {};
  let pid = 0;
  await new Promise<void>((taken) => {
    void holders.$client.begin(async (tx) => {
      const [row] = await tx`
        select pg_backend_pid() as pid from ${tx(table)} where ${tx(column)} = ${value} for update`;
      pid = row?.pid;
      taken();
      await new Promise<void>((done) => {
        release = done;
      });
    });
  });
  return { pid, release: () => release() };
}
const holdToken = (hash: string) => holdRows('board_tokens', 'token_hash', hash);
/** Waits until `n` statements wait for a lock, or `answered()` says they are over. */
const lined = (n: number, answered: () => number) =>
  admin.$client.begin((tx) => inLine(tx, n, answered));

it('lets two requests sweep at once: each takes a sign-in before its tokens', async () => {
  await admin.execute(sql`delete from board_sign_ins`);
  const over = sql`now() - interval '1 minute'`;
  const signIn = async (expires: SQL) => {
    const [row] = await admin.execute<{ id: string }>(sql`
      insert into board_sign_ins (principal_id, expires_at)
      values (${a.principalId}, ${expires}) returning id`);
    return row?.id as string;
  };
  const token = (of: string, hash: string) =>
    admin.execute(sql`insert into board_tokens (sign_in, kind, token_hash, expires_at)
                      values (${of}, 'access', ${hash}, ${over})`);
  // Two sign-ins, each with tokens that are over. The first is over too; the second not yet.
  const [first, second] = [await signIn(over), await signIn(sql`now() + interval '1 hour'`)];
  await token(first, 'first-1');
  await token(first, 'first-2');
  await token(second, 'second-1');
  let answered = 0;
  const later = <T>(answer: Promise<T>) => {
    void answer.then(() => {
      answered += 1;
    });
    return answer;
  };
  // Somebody holds each token of the first sign-in. The request that sweeps now ends that
  // sign-in, and waits for one of its tokens.
  const held = [await holdToken('first-1'), await holdToken('first-2')];
  const one = later(add(randomUUID(), randomUUID()));
  let blocks: number[] = [];
  await admin.$client.begin(async (tx) => {
    await inLine(tx, 1, () => answered);
    const [waits] = await waiters(tx);
    const [row] = await tx`select pg_blocking_pids(${waits ?? 0}) as by`;
    blocks = row?.by ?? [];
  });
  const [stops, other] = blocks.includes(held[0]?.pid ?? 0)
    ? [held[0], held[1]]
    : [held[1], held[0]];
  // The other token is free again and the second sign-in is over: a second request sweeps both.
  // Sweeping tokens before sign-ins, each request would now hold a token of the other's sign-in.
  other?.release();
  await admin.execute(sql`update board_sign_ins set expires_at = ${over} where id = ${second}`);
  const two = later(add(randomUUID(), randomUUID()));
  await lined(2, () => answered);
  stops?.release();
  expect([await one, await two]).toEqual([true, true]);
  expect(await count('board_sign_ins', sql`id in (${first}, ${second})`)).toBe(0);
  expect(await count('board_tokens', sql`token_hash in ('first-1', 'first-2', 'second-1')`)).toBe(
    0,
  );
});

it('sweeps what is over with each new code', async () => {
  const device = randomUUID();
  await add(device, randomUUID());
  await admin.execute(sql`update board_codes set expires_at = now() where device_hash = ${device}`);
  await add(randomUUID(), randomUUID());
  expect(await count('board_codes', sql`device_hash = ${device}`)).toBe(0);
});
