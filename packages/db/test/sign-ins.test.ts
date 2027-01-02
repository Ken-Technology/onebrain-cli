// DEV-38976: one person with several sign-ins, at the database level (sql/10-sign-in.sql). Which
// subject a verified email binds, which it does not, and that each one counts for the web session.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

let database: TestDatabase;
let admin: Db;
let app: Db;
let workspace: string;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  const [made] = await admin.$client`
    with o as (insert into organizations (name) values ('O') returning id)
    insert into workspaces (organization_id, name, slug) select id, 'W', 'w' from o returning id`;
  workspace = made?.id;
});
afterAll(() => database?.drop());

/** A person an admin added to the workspace: their id and email. */
async function person(subject: string | null = null) {
  const email = `${randomUUID()}@test`;
  const [row] = await admin.$client`
    insert into principals (kind, display_name, email, subject)
    values ('user', 'P', ${email}, ${subject}) returning id`;
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${workspace}, ${row?.id}, 'editor')`;
  return { id: row?.id as string, email };
}
const claim = async (email: string, subject: string) =>
  (
    await app.execute<{ id: string | null }>(
      sql`select claim_principal(${email}, ${subject}) as id`,
    )
  )[0]?.id;
const resolve = async (subject: string) =>
  (await app.execute<{ id: string | null }>(sql`select resolve_subject(${subject}) as id`))[0]?.id;
/** The person's first subject, then the further ones by name. */
const subjects = async (id: string) => {
  const [first] = await admin.$client`select subject from principals where id = ${id}`;
  const further = await admin.$client`
    select subject from principal_subjects where principal_id = ${id} order by subject`;
  return [first?.subject, ...further.map((row) => row.subject)];
};
/** A subject of `provider` that no other test has. */
const at = (provider: string) => `${provider}|${randomUUID()}`;

describe('claim_principal', () => {
  it.each(['google-oauth2', 'github'])(
    'gives a person who came in by password, LinkedIn or Microsoft %s as one more sign-in',
    async (provider) => {
      for (const old of ['auth0', 'linkedin', 'windowslive']) {
        const [first, further] = [at(old), at(provider)];
        const who = await person(first);
        expect(await claim(who.email.toUpperCase(), further)).toBe(who.id);
        expect(await subjects(who.id)).toEqual([first, further]);
        expect([await resolve(first), await resolve(further)]).toEqual([who.id, who.id]);
      }
    },
  );

  it('gives a person Google and GitHub in turn, and refuses a second one of either', async () => {
    const [google, github] = [at('google-oauth2'), at('github')];
    const who = await person();
    expect(await claim(who.email, google)).toBe(who.id);
    expect(await claim(who.email, github)).toBe(who.id);
    // The mailbox may be somebody else's by now: neither a first nor a further one is replaced.
    const others = [at('google-oauth2'), at('github')];
    for (const other of others) {
      expect(await claim(who.email, other)).toBeNull();
      expect(await resolve(other)).toBeNull();
    }
    expect(await subjects(who.id)).toEqual([google, github]);
  });

  it('refuses a further subject that names no provider, and takes one as the first', async () => {
    const plain = randomUUID();
    const who = await person();
    expect(await claim(who.email, plain)).toBe(who.id);
    for (const none of [randomUUID(), `|${randomUUID()}`, '']) {
      expect(await claim(who.email, none)).toBeNull();
    }
    expect(await subjects(who.id)).toEqual([plain]);
    // Whoever moves from an issuer with plain subjects to one that names a provider comes along.
    const google = at('google-oauth2');
    expect(await claim(who.email, google)).toBe(who.id);
    expect(await subjects(who.id)).toEqual([plain, google]);
  });

  it('replaces a local: subject, which no issuer gave, and keeps nothing of it', async () => {
    const local = `local:${randomUUID()}`;
    const who = await person(local);
    const github = at('github');
    expect(await claim(who.email, github)).toBe(who.id);
    expect(await subjects(who.id)).toEqual([github]);
    expect(await resolve(local)).toBeNull();
  });

  it("gives nobody a subject that is another person's, first or further", async () => {
    const [google, github] = [at('google-oauth2'), at('github')];
    const [owner, other, late] = [await person(google), await person(at('auth0')), await person()];
    expect(await claim(owner.email, github)).toBe(owner.id);
    for (const { email } of [other, late]) {
      for (const subject of [google, github]) expect(await claim(email, subject)).toBeNull();
    }
    expect([await resolve(google), await resolve(github)]).toEqual([owner.id, owner.id]);
    expect(await subjects(late.id)).toEqual([null]);
  });

  it('keeps a deleted person out with every sign-in, and their subjects from everybody else', async () => {
    const [google, github] = [at('google-oauth2'), at('github')];
    const [gone, late] = [await person(google), await person()];
    expect(await claim(gone.email, github)).toBe(gone.id);
    await admin.$client`update principals set deleted_at = now() where id = ${gone.id}`;
    expect([await resolve(google), await resolve(github)]).toEqual([null, null]);
    expect(await claim(gone.email, at('linkedin'))).toBeNull();
    expect(await claim(late.email, github)).toBeNull();
  });

  it('gives no further one to who left every workspace, also after they were added again', async () => {
    const [google, github] = [at('google-oauth2'), at('github')];
    const who = await person(google);
    await admin.$client`delete from workspace_members where principal_id = ${who.id}`;
    expect(await claim(who.email, github)).toBeNull();
    await admin.$client`
      insert into workspace_members (workspace_id, principal_id, role)
      values (${workspace}, ${who.id}, 'editor')`;
    // What invite_member writes then. Without it they are a member as any other.
    await admin.$client`update principals set added_again_at = now() where id = ${who.id}`;
    expect(await claim(who.email, github)).toBeNull();
    await admin.$client`update principals set added_again_at = null where id = ${who.id}`;
    expect(await claim(who.email, github)).toBe(who.id);
  });

  it('binds one subject of a provider when two come at once, and one person when two claim it', async () => {
    const who = await person(at('auth0'));
    const two = [at('github'), at('github')];
    const both = await Promise.all(two.map((subject) => claim(who.email, subject)));
    expect(both.filter((id) => id === who.id)).toHaveLength(1);
    expect(await subjects(who.id)).toHaveLength(2);

    const people = [await person(at('auth0')), await person()];
    const github = at('github');
    const claimed = await Promise.all(people.map(({ email }) => claim(email, github)));
    expect(claimed.filter((id) => id !== null)).toEqual([await resolve(github)]);
  });

  it('is nobody but an address of a person: not an agent, not an unknown one', async () => {
    expect(await claim(`${randomUUID()}@test`, at('github'))).toBeNull();
  });
});

describe('a web session', () => {
  const start = async (id: string, subject: string, cookie: string) =>
    (
      await app.execute<{ ends: unknown }>(sql`
        select web_session_start(${id}, ${subject}, ${cookie}, null, ${randomUUID()}) as ends`)
    )[0]?.ends;
  const exchange = async (cookie: string, bearer: string) =>
    (
      await app.execute<{ principal_id: string }>(
        sql`select principal_id from web_session_exchange(${cookie}, ${bearer}, true)`,
      )
    )[0]?.principal_id;
  const bearerOf = async (bearer: string) =>
    (
      await app.execute<{ id: string | null }>(
        sql`select resolve_web_credential(${bearer}, true) as id`,
      )
    )[0]?.id;

  it('goes on with the sign-in that began it, first or further, and ends with that one or the person', async () => {
    const [google, github] = [at('google-oauth2'), at('github')];
    const who = await person(google);
    await claim(who.email, github);
    const [first, further] = [
      { cookie: randomUUID(), bearer: randomUUID() },
      { cookie: randomUUID(), bearer: randomUUID() },
    ];
    expect(await start(who.id, google, first.cookie)).toBeTruthy();
    expect(await start(who.id, github, further.cookie)).toBeTruthy();
    for (const { cookie, bearer } of [first, further]) {
      expect(await exchange(cookie, bearer)).toBe(who.id);
      expect(await bearerOf(bearer)).toBe(who.id);
    }
    // Another person's subject, or nobody's, starts none.
    const other = await person(at('google-oauth2'));
    expect(await start(other.id, github, randomUUID())).toBeNull();
    expect(await start(who.id, at('github'), randomUUID())).toBeNull();

    await admin.$client`delete from principal_subjects where subject = ${github}`;
    expect(await bearerOf(further.bearer)).toBeNull();
    expect(await exchange(further.cookie, randomUUID())).toBeUndefined();
    expect(await bearerOf(first.bearer)).toBe(who.id);

    await admin.$client`update principals set deleted_at = now() where id = ${who.id}`;
    expect(await bearerOf(first.bearer)).toBeNull();
    expect(await exchange(first.cookie, randomUUID())).toBeUndefined();
  });
});

describe('principal_subjects', () => {
  it("is no role's to read or write, and goes with its person", async () => {
    const rows = await admin.$client`
      select r.rolname from pg_roles r
       where r.rolname in ('onebrain_app', 'onebrain_worker', 'onebrain_loop')
         and has_table_privilege(r.oid, 'principal_subjects', 'select, insert, update, delete')`;
    expect(rows.map((row) => row.rolname)).toEqual([]);
    const functions = await admin.$client`
      select p.proname from pg_proc p
       where p.proname in ('claim_principal', 'resolve_subject')
         and (has_function_privilege('public', p.oid, 'execute')
              or not has_function_privilege('onebrain_app', p.oid, 'execute'))`;
    expect([...functions]).toEqual([]);

    const who = await person(at('google-oauth2'));
    const github = at('github');
    await claim(who.email, github);
    await admin.$client`delete from principals where id = ${who.id}`;
    const [left] = await admin.$client`
      select count(*)::int as n from principal_subjects where subject = ${github}`;
    expect(left?.n).toBe(0);
  });
});
