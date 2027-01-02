// DEV-39849: what an admin may say about how a person signs in, at the database level
// (sql/447-github-accounts.sql): above all that it opens no team the admin does not run.
import { randomInt, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Db, withUser } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

let database: TestDatabase;
let admin: Db;
let app: Db;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
});
afterAll(() => database?.drop());

const number = () => randomInt(1, 2 ** 40);
const subjectOf = (id: number) => `github|${id}`;
type Team = { workspace: string; organization: string; admin: string };

async function person(email = `${randomUUID()}@test`) {
  const [row] = await admin.$client`
    insert into principals (kind, display_name, email) values ('user', 'P', ${email}) returning id`;
  return { id: row?.id as string, email };
}
/** A workspace of its own organization, whose admin owns both. */
async function team(organization?: string): Promise<Team> {
  const boss = await person();
  const [org] = organization
    ? [{ id: organization }]
    : await admin.$client`insert into organizations (name) values ('O') returning id`;
  const [made] = await admin.$client`
    insert into workspaces (organization_id, name, slug)
    values (${org?.id}, 'W', ${`w-${randomUUID()}`}) returning id`;
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${made?.id}, ${boss.id}, 'admin')`;
  return { workspace: made?.id, organization: org?.id, admin: boss.id };
}
/** One statement as the admin of a team, in that team. The SQLSTATE when it is refused. */
async function as(from: Team, statement: ReturnType<typeof sql>, who = from.admin) {
  try {
    return await withUser(app, { principalId: who, requestId: randomUUID() }, async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${from.workspace}, true)`);
      const [row] = await tx.execute<{ it: unknown }>(statement);
      return row?.it ?? null;
    });
  } catch (error) {
    const { code, cause } = error as { code?: string; cause?: { code?: string } };
    return cause?.code ?? code;
  }
}
const invite = (from: Team, email: string, role = 'editor') =>
  as(from, sql`select invite_member(${email}, ${role}, null) as it`);
const linkTo = (from: Team, id: string, github: number, login = 'ana') =>
  as(from, sql`select link_github_account(${id}::uuid, ${github}, ${login})::text as it`);
const unlink = (from: Team, id: string) =>
  as(from, sql`select (unlink_github_account(${id}::uuid)::text <> '')::text as it`);
const email = (from: Team, id: string, to: string | null) =>
  as(from, sql`select set_member_email(${id}::uuid, ${to})::text as it`);
const holder = (from: Team, github: number) =>
  as(from, sql`select person_of_github_account(${github}) as it`);
const call = async (statement: ReturnType<typeof sql>) =>
  (await app.execute<{ id: string | null }>(statement))[0]?.id ?? null;
const signsIn = (subject: string) => call(sql`select resolve_sign_in(${subject}) as id`);
const claim = (address: string, subject: string) =>
  call(sql`select claim_principal(${address}, ${subject}) as id`);
const own = (github: number) => `${github}+ana@users.noreply.github.com`;
const DONE = 'false';
const ASKED = 'true';
/** What a person says themselves. A refusal is its SQLSTATE. */
const answer = (from: Team, id: string, way: string, value: string | number, yes = true) =>
  as(
    from,
    sql`select (answer_way_in(${way}, ${String(value)}, ${yes})::text <> '')::text as it`,
    id,
  );
const dropMine = (from: Team, id: string, way: string) =>
  as(from, sql`select (drop_my_way_in(${way})::text <> '')::text as it`, id);

describe('a GitHub account an admin links', () => {
  it('signs the member in by its number, whatever the login, until it is another or none', async () => {
    const [here, first, second] = [await team(), number(), number()];
    const ana = (await invite(here, `${randomUUID()}@test`)) as string;
    expect(await linkTo(here, ana, first)).toBe(DONE);
    expect(await linkTo(here, ana, first, 'ana-renamed')).toBe(DONE);
    expect(await linkTo(here, ana, second)).toBe(DONE);
    expect([await signsIn(subjectOf(first)), await signsIn(subjectOf(second))]).toEqual([
      null,
      ana,
    ]);
    expect(await unlink(here, ana)).toBe(DONE);
    expect(await signsIn(subjectOf(second))).toBeNull();
    for (const no of [
      'github|',
      'github|x',
      `github|${first} `,
      `google-oauth2|${second}`,
      'github|-1',
    ])
      expect(await signsIn(no), no).toBeNull();
  });

  it('is one person: a second member with it is refused, and a second account by email too', async () => {
    const [here, github] = [await team(), number()];
    const [a, b] = [`${randomUUID()}@test`, `${randomUUID()}@test`];
    const [ana, bo] = [(await invite(here, a)) as string, (await invite(here, b)) as string];
    await linkTo(here, ana, github);
    expect(await linkTo(here, bo, github)).toBe('23505');
    expect(await claim(a, subjectOf(number()))).toBeNull();
    expect(await claim(b, subjectOf(github))).toBeNull();
    // Her email is still a way in.
    expect(await claim(a, `google-oauth2|${number()}`)).toBe(ana);
    expect(await signsIn(subjectOf(github))).toBe(ana);
  });

  it('is only for an admin to set, and for a member of the team', async () => {
    const [here, far] = [await team(), await team()];
    const ana = (await invite(here, `${randomUUID()}@test`)) as string;
    const outsider = (await invite(far, `${randomUUID()}@test`)) as string;
    const byAna = (statement: ReturnType<typeof sql>) => as(here, statement, ana);
    const id = number();
    expect(await byAna(sql`select link_github_account(${ana}::uuid, ${id}, 'x')::text as it`)).toBe(
      'OB403',
    );
    expect(await byAna(sql`select set_member_email(${ana}::uuid, 'x@test')::text as it`)).toBe(
      'OB403',
    );
    expect(await byAna(sql`select person_of_github_account(${id}) as it`)).toBe('OB403');
    expect(await linkTo(here, outsider, id)).toBe('P0002');
    expect(await unlink(here, outsider)).toBe('P0002');
    expect(await email(here, outsider, 'x@test')).toBe('P0002');
  });
});

describe('another team', () => {
  it("is not opened by a link: nobody changes how a person of a team they don't run signs in", async () => {
    const [here, far] = [await team(), await team()];
    const ana = await person();
    for (const one of [here, far]) expect(await invite(one, ana.email)).toBe(ana.id);
    expect(await linkTo(here, ana.id, number())).toBe('OB403');
    expect(await email(here, ana.id, 'evil@test')).toBe('OB403');
    expect(await unlink(here, ana.id)).toBe('OB403');
  });

  it('ends a link that was made before it added the person', async () => {
    const [here, far, evil] = [await team(), await team(), number()];
    const victim = `${randomUUID()}@test`;
    const id = (await invite(here, victim)) as string;
    await linkTo(here, id, evil);
    expect(await signsIn(subjectOf(evil))).toBe(id);
    expect(await invite(far, victim)).toBe(id);
    expect(await signsIn(subjectOf(evil))).toBeNull();
    // The holder of the address comes in, also with GitHub, when GitHub says it is verified.
    expect(await claim(victim, subjectOf(number()))).toBe(id);
  });

  it('ends what an address of their own had opened, before the address became somebody else’s', async () => {
    const here = await team();
    const [mine, victim] = [`${randomUUID()}@test`, `${randomUUID()}@test`];
    const id = (await invite(here, mine)) as string;
    const [google, github] = [`google-oauth2|${number()}`, subjectOf(number())];
    for (const subject of [google, github]) expect(await claim(mine, subject)).toBe(id);
    expect(await email(here, id, victim)).toBe(ASKED);
    // They say yes to an address that is somebody else's: what the old one had brought is over, and the
    // holder of the new one is in with it.
    expect(await answer(here, id, 'email', victim)).toBe(DONE);
    expect([await signsIn(google), await signsIn(github)]).toEqual([null, id]);
    expect(await claim(victim, `google-oauth2|${number()}`)).toBe(id);
  });

  it('ends a link of an admin it does not know, also when its own admin runs the team of the link', async () => {
    const [here, far, evil] = [await team(), await team(), number()];
    const victim = `${randomUUID()}@test`;
    const id = (await invite(here, victim)) as string;
    await linkTo(here, id, evil);
    // The admin here makes the admin there one of theirs, who never heard of it.
    await admin.$client`
      insert into workspace_members (workspace_id, principal_id, role)
      values (${here.workspace}, ${far.admin}, 'admin')`;
    expect(await invite(far, victim)).toBe(id);
    expect(await signsIn(subjectOf(evil))).toBeNull();
  });

  it('ends a link when an organization puts the person above its members', async () => {
    const [here, github] = [await team(), number()];
    const id = (await invite(here, `${randomUUID()}@test`)) as string;
    await linkTo(here, id, github);
    const place = (role: string) => admin.$client`
      insert into organization_members (organization_id, principal_id, role)
      values (${here.organization}, ${id}, ${role})
      on conflict (organization_id, principal_id) do update set role = excluded.role`;
    await place('member');
    expect(await signsIn(subjectOf(github))).toBe(id);
    await place('admin');
    expect(await signsIn(subjectOf(github))).toBeNull();
  });

  it('leaves who came in by a link their email, when it adds them after they left', async () => {
    const [here, far, github] = [await team(), await team(), number()];
    const ana = `${randomUUID()}@test`;
    const id = (await invite(here, ana)) as string;
    await linkTo(here, id, github);
    expect(await signsIn(subjectOf(github))).toBe(id);
    await admin.$client`delete from workspace_members where principal_id = ${id}`;
    expect(await invite(far, ana)).toBe(id);
    expect(await signsIn(subjectOf(github))).toBeNull();
    expect(await claim(ana, `google-oauth2|${number()}`)).toBe(id);
  });

  it('ends a link that is made at the very moment it adds the person, whichever is first', async () => {
    for (const first of ['link', 'invite'] as const) {
      const [here, far, evil] = [await team(), await team(), number()];
      const victim = `${randomUUID()}@test`;
      const id = (await invite(here, victim)) as string;
      const steps = {
        link: [here, sql`select link_github_account(${id}::uuid, ${evil}, 'x')::text as it`],
        invite: [far, sql`select invite_member(${victim}, 'editor', null) as it`],
      } as const;
      const [slow, statement] = steps[first];
      const [quick, other] = steps[first === 'link' ? 'invite' : 'link'];
      let waits: Promise<unknown> = Promise.resolve();
      await withUser(app, { principalId: slow.admin, requestId: randomUUID() }, async (tx) => {
        await tx.execute(sql`select set_config('app.workspace_id', ${slow.workspace}, true)`);
        await tx.execute(statement);
        let over = false;
        waits = as(quick, other).finally(() => {
          over = true;
        });
        await new Promise((done) => setTimeout(done, 300));
        expect(over, first).toBe(false); // it waits for this transaction
      });
      expect(await waits, first).toBe(first === 'link' ? id : 'OB403');
      expect(await signsIn(subjectOf(evil)), first).toBeNull();
    }
  });

  it('keeps the link when the same admin runs it too', async () => {
    const [here, github] = [await team(), number()];
    const there = await team(here.organization);
    await admin.$client`
      insert into workspace_members (workspace_id, principal_id, role)
      values (${there.workspace}, ${here.admin}, 'admin')`;
    const ana = `${randomUUID()}@test`;
    const id = (await invite(here, ana)) as string;
    await linkTo(here, id, github);
    expect(await invite({ ...there, admin: here.admin }, ana)).toBe(id);
    expect(await signsIn(subjectOf(github))).toBe(id);
    expect(await linkTo(here, id, number())).toBe(ASKED);
  });

  it('is not opened by way of an invited account either', async () => {
    const [here, far, github] = [await team(), await team(), number()];
    // An admin here pairs somebody's account with an address of their own.
    const id = (await invite(here, `${randomUUID()}@test`)) as string;
    await linkTo(here, id, github);
    expect(await holder(far, github)).toBe('23505');
    // Once that person is in no team, the account is free for another team, as a new person.
    await admin.$client`delete from workspace_members where principal_id = ${id}`;
    expect(await holder(far, github)).toBeNull();
    const added = (await invite(far, own(github))) as string;
    expect(added).not.toBe(id);
    expect(await linkTo(far, added, github)).toBe(DONE);
    expect(await signsIn(subjectOf(github))).toBe(added);
  });

  it('may invite the same account, which stays one person', async () => {
    const [here, far, github] = [await team(), await team(), number()];
    const id = (await invite(here, own(github))) as string;
    await linkTo(here, id, github);
    expect(await holder(far, github)).toBe(own(github));
    expect(await invite(far, own(github))).toBe(id);
    expect(await linkTo(far, id, github, 'ana')).toBe(DONE);
    expect(await signsIn(subjectOf(github))).toBe(id);
    expect(await linkTo(far, id, number())).toBe('OB403');
  });
});

it('no admin links an account to somebody above them in the organization', async () => {
  const here = await team();
  const owner = (await invite(here, `${randomUUID()}@test`)) as string;
  await admin.$client`
    insert into organization_members (organization_id, principal_id, role)
    values (${here.organization}, ${owner}, 'owner')`;
  expect(await linkTo(here, owner, number())).toBe('OB403');
  await admin.$client`
    insert into organization_members (organization_id, principal_id, role)
    values (${here.organization}, ${here.admin}, 'admin')`;
  expect(await linkTo(here, owner, number())).toBe('OB403');
  await admin.$client`
    update organization_members set role = 'owner' where principal_id = ${here.admin}`;
  expect(await linkTo(here, owner, number())).toBe(DONE);
});

describe('who has signed in', () => {
  /** A member who came in with Google, and an admin who wants to read as them. */
  async function signedIn() {
    const here = await team();
    const address = `${randomUUID()}@test`;
    const id = (await invite(here, address)) as string;
    const google = `google-oauth2|${number()}`;
    expect(await claim(address, google)).toBe(id);
    return { here, address, id, google };
  }
  const asked = (from: Team, id: string) =>
    as(
      from,
      sql`select string_agg(way || ' ' || value, ', ' order by way) as it from my_ways_in() where waits`,
      id,
    );

  it('is opened by no account and no address of their admin, until they say yes themselves', async () => {
    const { here, id, google } = await signedIn();
    const [mine, address] = [number(), `${randomUUID()}@evil.test`];
    expect(await linkTo(here, id, mine, 'boss')).toBe(ASKED);
    expect(await email(here, id, address)).toBe(ASKED);
    const opens = async () => [
      await signsIn(subjectOf(mine)),
      await claim(address, `google-oauth2|${number()}`),
      await claim(address, subjectOf(mine)),
    ];
    expect(await opens()).toEqual([null, null, null]);
    // The admin has no yes of their own to give, nor has anybody else of the team.
    expect(await answer(here, here.admin, 'github', mine)).toBe('P0002');
    expect(await asked(here, id)).toBe(`email ${address}, github ${mine}`);
    expect(await asked(here, here.admin)).toBeNull();
    // No is the end of it.
    expect(await answer(here, id, 'github', mine, false)).toBe(DONE);
    expect(await answer(here, id, 'email', address, false)).toBe(DONE);
    expect(await answer(here, id, 'github', mine)).toBe('P0002');
    expect(await opens()).toEqual([null, null, null]);
    expect(await signsIn(google)).toBe(id);
  });

  it('stays so when an admin first takes every way in they can, or adds them anew', async () => {
    const { here, address, id } = await signedIn();
    const [github, evil] = [number(), number()];
    await linkTo(here, id, github);
    expect(await answer(here, id, 'github', github)).toBe(DONE);
    expect(await signsIn(subjectOf(github))).toBe(id);
    expect(await email(here, id, null)).toBe(DONE);
    expect(await linkTo(here, id, evil)).toBe(ASKED);
    expect(await signsIn(subjectOf(evil))).toBeNull();
    await admin.$client`delete from workspace_members where principal_id = ${id}`;
    expect(await invite(here, `${github}+ana@users.noreply.github.com`)).toBe(id);
    expect(await linkTo(here, id, evil)).toBe(ASKED);
    expect(await email(here, id, address)).toBe(ASKED);
    expect(await signsIn(subjectOf(evil))).toBeNull();

    // Who came in by GitHub alone, whose link then goes.
    const second = `${randomUUID()}@test`;
    const bo = (await invite(here, second)) as string;
    const first = number();
    expect(await linkTo(here, bo, first)).toBe(DONE);
    expect(await signsIn(subjectOf(first))).toBe(bo);
    expect(await unlink(here, bo)).toBe(DONE);
    expect(await linkTo(here, bo, number())).toBe(ASKED);
  });

  it('counts somebody whose first sign-in was before signed_in_at was there', async () => {
    const { here, id, google } = await signedIn();
    const github = number();
    expect(await claim(`${randomUUID()}@nobody.test`, subjectOf(github))).toBeNull();
    await admin.$client`update principals set signed_in_at = null where id = ${id}`;
    expect(await linkTo(here, id, github)).toBe(ASKED);
    expect(await answer(here, id, 'github', github)).toBe(DONE);
    // Their one subject goes with the email, and they have still signed in.
    expect(await email(here, id, null)).toBe(DONE);
    expect(await signsIn(google)).toBeNull();
    const [row] =
      await admin.$client`select subject, signed_in_at from principals where id = ${id}`;
    expect(row).toMatchObject({ subject: null, signed_in_at: expect.anything() });
    expect(await linkTo(here, id, number())).toBe(ASKED);
  });

  it('is not opened by an account that the address they were added with names', async () => {
    const [here, hers, evil] = [await team(), number(), number()];
    // GitHub's own address for the admin's account, beside the account that is hers.
    const id = (await invite(here, own(evil))) as string;
    expect(await linkTo(here, id, hers)).toBe(DONE);
    expect(await signsIn(subjectOf(hers))).toBe(id);
    expect(await linkTo(here, id, evil)).toBe(ASKED);
    expect([await signsIn(subjectOf(evil)), await signsIn(subjectOf(hers))]).toEqual([null, id]);
  });

  it('answers what they were shown, and what an admin asks last is what waits', async () => {
    const { here, id } = await signedIn();
    const [first, second] = [number(), number()];
    await linkTo(here, id, first);
    await linkTo(here, id, second);
    expect(await answer(here, id, 'github', first)).toBe('P0002');
    expect(await answer(here, id, 'github', second)).toBe(DONE);
    expect(await signsIn(subjectOf(second))).toBe(id);
    // Their own word outlasts another team that adds them: nobody's admin made this link.
    const far = await team();
    const [row] = await admin.$client`select email from principals where id = ${id}`;
    expect(await invite(far, row?.email)).toBe(id);
    expect(await signsIn(subjectOf(second))).toBe(id);
  });

  it('is refused an account that somebody else has by the time they say yes', async () => {
    const { here, id } = await signedIn();
    const github = number();
    await linkTo(here, id, github);
    const other = (await invite(here, `${randomUUID()}@test`)) as string;
    expect(await linkTo(here, other, github)).toBe(DONE);
    expect(await answer(here, id, 'github', github)).toBe('23505');
    expect(await signsIn(subjectOf(github))).toBe(other);
  });

  it('sees what an admin had set before their first sign-in, and takes what is not theirs', async () => {
    const here = await team();
    const [address, evil] = [`${randomUUID()}@test`, number()];
    const id = (await invite(here, address)) as string;
    expect(await linkTo(here, id, evil, 'boss')).toBe(DONE);
    const google = `google-oauth2|${number()}`;
    expect(await claim(address, google)).toBe(id);
    const ways = sql`select string_agg(way || ' ' || value, ', ' order by way) as it from my_ways_in() where not waits`;
    expect(await as(here, ways, id)).toBe(`email ${address}, github ${evil}`);
    expect(await dropMine(here, id, 'github')).toBe(DONE);
    expect([await signsIn(subjectOf(evil)), await signsIn(google)]).toEqual([null, id]);
    expect(await dropMine(here, id, 'email')).toBe('22023');
  });

  it('needs no yes of their own for what an admin changes on themselves', async () => {
    const [here, github] = [await team(), number()];
    await admin.$client`update principals set subject = ${`google-oauth2|${number()}`} where id = ${here.admin}`;
    expect(await linkTo(here, here.admin, github)).toBe(DONE);
    expect(await signsIn(subjectOf(github))).toBe(here.admin);
  });

  it('keeps the link they came in with when they make an organization and a workspace', async () => {
    const [here, used, unused] = [await team(), number(), number()];
    const make = async (id: string) => {
      const organization = await as(here, sql`select create_organization('Mine') as it`, id);
      const made = sql`select create_workspace(gen_random_uuid(), ${organization}::uuid, 'Mine', ${`w-${randomUUID()}`}) as it`;
      expect(await as(here, made, id)).toMatch(/^[0-9a-f-]{36}$/);
    };
    const ana = (await invite(here, `${randomUUID()}@test`)) as string;
    await linkTo(here, ana, used);
    expect(await signsIn(subjectOf(used))).toBe(ana);
    await make(ana);
    expect(await signsIn(subjectOf(used))).toBe(ana);
    // An account that nobody came in with yet opens no team they make.
    const address = `${randomUUID()}@test`;
    const bo = (await invite(here, address)) as string;
    await linkTo(here, bo, unused);
    await claim(address, `google-oauth2|${number()}`);
    await make(bo);
    expect(await signsIn(subjectOf(unused))).toBeNull();
  });
});

describe('one way in always stays', () => {
  it('takes GitHub or the email, and never both', async () => {
    const [here, github] = [await team(), number()];
    const ana = `${randomUUID()}@test`;
    const id = (await invite(here, ana)) as string;
    expect(await email(here, id, null)).toBe('22023');
    await linkTo(here, id, github);
    const google = `google-oauth2|${number()}`;
    expect(await claim(ana, google)).toBe(id);
    expect(await email(here, id, null)).toBe(DONE);
    expect([await signsIn(google), await signsIn(subjectOf(github))]).toEqual([null, id]);
    expect(await claim(ana, `google-oauth2|${number()}`)).toBeNull();
    expect(await unlink(here, id)).toBe('22023');
    expect(await email(here, id, ana)).toBe(ASKED);
    expect(await unlink(here, id)).toBe('22023'); // a question is no way in
    expect(await answer(here, id, 'email', ana)).toBe(DONE);
    expect(await unlink(here, id)).toBe(DONE);
    expect(await claim(ana, google)).toBe(id);
    expect(await email(here, id, (await person()).email)).toBe('23505');
  });

  it('lets somebody who was added again in by email once GitHub is taken', async () => {
    const [here, github] = [await team(), number()];
    const ana = `${randomUUID()}@test`;
    const id = (await invite(here, ana)) as string;
    await linkTo(here, id, github);
    await signsIn(subjectOf(github));
    await admin.$client`delete from workspace_members where principal_id = ${id}`;
    expect(await invite(here, ana)).toBe(id);
    // Her mailbox may be somebody else's by now. Her account is hers.
    expect(await claim(ana, `google-oauth2|${number()}`)).toBeNull();
    expect(await signsIn(subjectOf(github))).toBe(id);
    expect(await unlink(here, id)).toBe(DONE);
    expect(await claim(ana, `google-oauth2|${number()}`)).toBe(id);
  });

  it('moves an approval for the board that went by the old address', async () => {
    const here = await team();
    const [old, next] = [`${randomUUID()}@test`, `${randomUUID()}@test`];
    const id = (await invite(here, old)) as string;
    const approved = async () =>
      (
        await admin.$client`select board_github from workspace_members where principal_id = ${id}`
      )[0]?.board_github;
    await admin.$client`update workspace_members set board_github = ${old} where principal_id = ${id}`;
    await email(here, id, next);
    expect(await approved()).toBe(next);
  });
});

it("github_accounts and ways_in_asked are no role's to read or write, and their functions the API's alone", async () => {
  const rows = await admin.$client`
    select r.rolname from pg_roles r, unnest(array['github_accounts', 'ways_in_asked']) t
     where r.rolname in ('onebrain_app', 'onebrain_worker', 'onebrain_loop')
       and has_table_privilege(r.oid, t, 'select, insert, update, delete')`;
  expect([...rows]).toEqual([]);
  const open = await admin.$client`
    select p.proname from pg_proc p
     where p.proname in ('resolve_sign_in', 'link_github_account', 'unlink_github_account',
                         'set_member_email', 'person_of_github_account', 'member_github_accounts',
                         'drop_subjects', 'lock_ways_in', 'put_github_account', 'put_email',
                         'drop_way_in', 'answer_way_in', 'drop_my_way_in', 'my_ways_in')
       and has_function_privilege('public', p.oid, 'execute')`;
  expect([...open]).toEqual([]);
  const inner = await admin.$client`
    select p.proname from pg_proc p
     where p.proname in ('drop_subjects', 'lock_ways_in', 'put_github_account', 'put_email',
                         'drop_way_in', 'free_github_account', 'lock_my_ways_in', 'must_ask')
       and has_function_privilege('onebrain_app', p.oid, 'execute')`;
  expect([...inner]).toEqual([]);
});
