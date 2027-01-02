// Web wiring, Stage 3, task 70: a folder's reviewers. Who may read them (view), who may set them
// (a person with manage), and what each other kind of caller gets.
import type { Caller } from '@onebrain/db';
import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteReviewer, listReviewers, putReviewer } from '../../src/access/reviewers.ts';
import { createAgent } from '../../src/agents/agents.ts';
import { createKey } from '../../src/agents/keys.ts';
import { pgErrorCode } from '../../src/errors.ts';
import { putFile } from '../../src/files/put.ts';
import { putGrant } from '../../src/grants/grants.ts';
import { addGroupMember } from '../../src/identity/groups.ts';
import {
  addMember,
  leaveWorkspace,
  removeMember,
  updateMember,
} from '../../src/identity/members.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import { createFolder } from '../../src/tree/folders.ts';
import { restoreNode } from '../../src/tree/restore.ts';
import { testCaller } from '../helpers.ts';
import { type Fixture, setup, storeProposal } from '../improvements/fixture.ts';
import { holdAudit, untilWaiting } from '../tree-invariant.ts';

type Failure = { code: string; message: string; extra: Record<string, unknown> };

let fx: Fixture;
let boss: Caller; // an admin
let b: Caller; // an editor with no grants
let c: Caller; // an editor with no grants
let v: Caller; // a viewer
let stranger: Caller; // an editor of another workspace only
let leads = ''; // a group that holds b
let person: (email: string, role: string | null) => Promise<string>;

const adminSql = () => fx.admin.$client;

const failure = async (promise: Promise<unknown>): Promise<Failure> => {
  try {
    await promise;
  } catch (error) {
    return error as Failure;
  }
  throw new Error('Expected the call to fail');
};
/** A refusal as the API would send it, with the thing asked about blanked out. */
const shown = (refusal: Failure, what: string) =>
  JSON.stringify({ code: refusal.code, message: refusal.message, ...refusal.extra }).replaceAll(
    what,
    '<it>',
  );
const write = (path: string, by: Caller = fx.asA) =>
  putFile(fx.ctx, by, { path, body: `# ${path}`, baseVersion: 0 });
const names = async (caller: Caller, path: string) => {
  const { data, inheritedFrom } = await listReviewers(fx.ctx, caller, { path });
  return {
    who: data.map((one) => one.principal?.displayName ?? `group:${one.group?.displayName}`),
    inheritedFrom,
  };
};

beforeAll(async () => {
  fx = await setup();
  person = async (email, role) => {
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      insert into principals (kind, display_name, email) values ('user', ${email}, ${email}) returning id`);
    const id = row?.id as string;
    if (role) {
      await fx.admin.execute(sql`
        insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${id}, ${role})`);
    }
    return id;
  };
  const base = { workspaceId: fx.kenso, workspaceSlug: 'kenso' };
  const as = async (email: string, role: 'admin' | 'editor' | 'viewer') =>
    testCaller({
      ...base,
      principalId: await person(email, role),
      role,
      email,
      displayName: email,
    });
  boss = await as('boss@test', 'admin');
  b = await as('b@test', 'editor');
  c = await as('c@test', 'editor');
  v = await as('v@test', 'viewer');
  // Someone with no membership here: every tenant read of theirs in kenso finds nothing.
  stranger = testCaller({ ...base, principalId: await person('x@test', null), role: null });
  const group = async (name: string, members: string[]) => {
    const [row] = await fx.admin.execute<{ id: string }>(
      sql`insert into groups (workspace_id, name) values (${fx.kenso}, ${name}) returning id`,
    );
    for (const principalId of members) {
      await fx.admin.execute(sql`
        insert into group_members (workspace_id, group_id, principal_id)
        values (${fx.kenso}, ${row?.id}, ${principalId})`);
    }
    return row?.id as string;
  };
  leads = await group('leads', [b.principalId]);
  await group('nobody-yet', []);
  await write('handbook/pto.md');
  await write('handbook/hr/leave.md');
  await createFolder(fx.ctx, boss, { path: 'vault', access: 'restricted' });
  await write('vault/secret.md', boss);
});
afterAll(() => fx?.close());

describe('PUT reviewers', () => {
  it('lets an admin name a person, answers the entry, and answers the same entry when asked again', async () => {
    const added = await putReviewer(fx.ctx, boss, { path: 'handbook', principal: 'b@test' });
    expect(added).toMatchObject({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      principal: { id: b.principalId, displayName: 'b@test' },
      group: null,
      canWrite: true,
      addedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
    });
    const again = await putReviewer(fx.ctx, boss, { path: 'handbook', principal: 'B@test' });
    expect(again.id).toBe(added.id);
  });

  it('lets a manager by grant name a group, and lists both entries in the order they were added', async () => {
    await putGrant(fx.ctx, boss, { path: 'handbook', principal: 'c@test', role: 'manage' });
    const added = await putReviewer(fx.ctx, c, { path: 'handbook', group: 'leads' });
    expect(added).toMatchObject({
      principal: null,
      group: { id: leads, displayName: 'leads' },
      canWrite: true,
    });
    expect(await names(v, 'handbook')).toEqual({
      who: ['b@test', 'group:leads'],
      inheritedFrom: null,
    });
  });

  it('refuses each kind of caller who may not: 403 for a reader, an editor and an agent, 404 for one who cannot see the folder', async () => {
    const put = (caller: Caller, path: string) =>
      failure(putReviewer(fx.ctx, caller, { path, principal: 'a@test' }));
    expect(await put(v, 'handbook')).toMatchObject({
      code: 'forbidden',
      message: 'This change needs manage access',
    });
    expect(await put(fx.asA, 'handbook')).toMatchObject({
      code: 'forbidden',
      message: 'This change needs manage access',
    });
    expect(await put(fx.asAgent, 'handbook')).toMatchObject({ code: 'forbidden' });
    expect(await put({ ...boss, kind: 'agent' }, 'handbook')).toMatchObject({ code: 'forbidden' });
    expect(await put({ ...boss, scopes: ['read'] }, 'handbook')).toMatchObject({
      code: 'insufficient_scope',
    });
    // vault is restricted and b has no grant there: b gets what a missing folder gets.
    const hidden = await put(b, 'vault');
    const missing = await put(b, 'no-such-folder');
    expect(hidden.code).toBe('not_found');
    expect(shown(hidden, 'vault')).toBe(shown(missing, 'no-such-folder'));
    expect((await put(stranger, 'handbook')).code).toBe('not_found');
    // Nothing was stored by any of them.
    expect((await names(boss, 'handbook')).who).toEqual(['b@test', 'group:leads']);
  });

  it('tells a caller without manage nothing about members and groups: the same 403 whoever they name', async () => {
    const asked = [
      { path: 'handbook', principal: 'b@test' }, // a member
      { path: 'handbook', principal: 'x@test' }, // not a member
      { path: 'handbook', principal: 'a-claude' }, // not an email
      { path: 'handbook', group: 'leads' }, // a group
      { path: 'handbook', group: 'no-such-group' }, // no group
      { path: 'handbook/pto.md', principal: 'b@test' }, // a file
    ];
    for (const input of asked) {
      expect(
        await failure(putReviewer(fx.ctx, fx.asA, input)),
        JSON.stringify(input),
      ).toMatchObject({ code: 'forbidden', message: 'This change needs manage access' });
    }
  });

  it('answers 409 cannot_write for a reviewer who cannot write the folder, and stores nothing', async () => {
    for (const input of [
      { path: 'handbook', principal: 'v@test' }, // a viewer
      { path: 'vault', principal: 'b@test' }, // an editor with no grant on a restricted folder
      { path: 'handbook', group: 'nobody-yet' }, // a group nobody of which can write: it is empty
    ]) {
      expect(await failure(putReviewer(fx.ctx, boss, input)), JSON.stringify(input)).toMatchObject({
        code: 'conflict',
        extra: { reason: 'cannot_write' },
      });
    }
    expect((await names(boss, 'vault')).who).toEqual([]);
    expect((await names(boss, 'handbook')).who).toEqual(['b@test', 'group:leads']);
    const [stored] = await fx.admin.execute<{ n: number }>(
      sql`select count(*)::int as n from folder_reviewers where workspace_id = ${fx.kenso}`,
    );
    expect(stored?.n).toBe(2);
  });

  it('answers 400 for what is not a folder, not a member, not a group, or not exactly one of the two', async () => {
    const bad: [Parameters<typeof putReviewer>[2], string][] = [
      [{ path: 'handbook' }, 'Name exactly one of principal and group'],
      [
        { path: 'handbook', principal: 'b@test', group: 'leads' },
        'Name exactly one of principal and group',
      ],
      [{ path: '', principal: 'b@test' }, 'The workspace root has no reviewers: name a folder'],
      [{ path: 'me/notes', principal: 'b@test' }, 'A private folder has no reviewers'],
      [
        { path: 'handbook/pto.md', principal: 'b@test' },
        'Reviewers are set on a folder, not a file',
      ],
      [
        { path: 'handbook', principal: 'a-claude' },
        "A reviewer is a person or a group: give a member's email",
      ],
      [{ path: 'handbook', principal: 'x@test' }, 'x@test is not a member of this workspace'],
      [{ path: 'handbook', group: 'no-such-group' }, 'No group named no-such-group'],
    ];
    for (const [input, message] of bad) {
      expect(await failure(putReviewer(fx.ctx, boss, input)), JSON.stringify(input)).toMatchObject({
        code: 'invalid_request',
        message,
      });
    }
  });
});

describe('GET reviewers', () => {
  it('answers the folder above for a subfolder and for a file, with where they come from', async () => {
    expect(await names(v, 'handbook/hr')).toEqual({
      who: ['b@test', 'group:leads'],
      inheritedFrom: 'handbook',
    });
    expect(await names(v, 'handbook/pto.md')).toEqual({
      who: ['b@test', 'group:leads'],
      inheritedFrom: 'handbook',
    });
    expect(await names(fx.asAgent, 'handbook')).toMatchObject({ inheritedFrom: null }); // an agent reads
  });

  it('answers only the nearest folder that has any', async () => {
    await putReviewer(fx.ctx, boss, { path: 'handbook/hr', principal: 'c@test' });
    expect(await names(v, 'handbook/hr')).toEqual({ who: ['c@test'], inheritedFrom: null });
    expect(await names(v, 'handbook/hr/leave.md')).toEqual({
      who: ['c@test'],
      inheritedFrom: 'handbook/hr',
    });
    expect(await names(v, 'handbook/pto.md')).toMatchObject({ inheritedFrom: 'handbook' });
  });

  it('answers an empty list for the root, for a folder with none and under me/, and 404 for what the caller cannot see', async () => {
    await write('plain/x.md');
    await write('me/draft.md', b);
    for (const path of ['', 'plain', 'plain/x.md']) {
      expect(await listReviewers(fx.ctx, v, { path }), path).toEqual({
        data: [],
        inheritedFrom: null,
      });
    }
    expect(await listReviewers(fx.ctx, b, { path: 'me/draft.md' })).toEqual({
      data: [],
      inheritedFrom: null,
    });
    const hidden = await failure(listReviewers(fx.ctx, b, { path: 'vault' }));
    const missing = await failure(listReviewers(fx.ctx, b, { path: 'no-such-folder' }));
    expect(hidden.code).toBe('not_found');
    expect(shown(hidden, 'vault')).toBe(shown(missing, 'no-such-folder'));
    expect((await failure(listReviewers(fx.ctx, stranger, { path: 'handbook' }))).code).toBe(
      'not_found',
    );
    // Another person's private file is a missing one.
    expect((await failure(listReviewers(fx.ctx, c, { path: 'me/draft.md' }))).code).toBe(
      'not_found',
    );
    expect(
      (await failure(listReviewers(fx.ctx, { ...v, scopes: ['write'] }, { path: 'handbook' })))
        .code,
    ).toBe('insufficient_scope');
  });

  it('marks a reviewer who lost edit, and drops an entry whose group is gone', async () => {
    await putGrant(fx.ctx, boss, { path: 'vault', principal: 'b@test', role: 'edit' });
    await putReviewer(fx.ctx, boss, { path: 'vault', principal: 'b@test' });
    await putGrant(fx.ctx, boss, { path: 'vault', principal: 'b@test', role: 'view' });
    expect((await listReviewers(fx.ctx, boss, { path: 'vault' })).data).toMatchObject([
      { principal: { id: b.principalId }, canWrite: false },
    ]);
    // A group that is deleted takes its entry out of the list.
    await write('gone/x.md');
    const [g] = await fx.admin.execute<{ id: string }>(
      sql`insert into groups (workspace_id, name) values (${fx.kenso}, 'temps') returning id`,
    );
    await fx.admin.execute(sql`
      insert into group_members (workspace_id, group_id, principal_id) values (${fx.kenso}, ${g?.id}, ${c.principalId})`);
    await putReviewer(fx.ctx, boss, { path: 'gone', group: 'temps' });
    expect((await names(v, 'gone')).who).toEqual(['group:temps']);
    await fx.admin.execute(sql`delete from group_members where group_id = ${g?.id}`);
    await fx.admin.execute(sql`delete from groups where id = ${g?.id}`);
    expect(await names(v, 'gone')).toEqual({ who: [], inheritedFrom: null });
  });

  it('an entry whose person is deleted neither shows nor counts, and the folder above applies again', async () => {
    await write('left/x.md');
    await write('left/deep/y.md');
    const tempId = await person('temp@test', 'editor');
    await putReviewer(fx.ctx, boss, { path: 'left', principal: 'c@test' });
    await putReviewer(fx.ctx, boss, { path: 'left/deep', principal: 'temp@test' });
    expect(await names(v, 'left/deep/y.md')).toEqual({
      who: ['temp@test'],
      inheritedFrom: 'left/deep',
    });
    await fx.admin.execute(sql`update principals set deleted_at = now() where id = ${tempId}`);
    // left/deep's only entry names nobody now: the nearest folder that has any is left.
    expect(await names(v, 'left/deep')).toEqual({ who: ['c@test'], inheritedFrom: 'left' });
    await write('alone/x.md');
    const soloId = await person('solo@test', 'editor');
    await putReviewer(fx.ctx, boss, { path: 'alone', principal: 'solo@test' });
    await fx.admin.execute(sql`update principals set deleted_at = now() where id = ${soloId}`);
    expect(await listReviewers(fx.ctx, v, { path: 'alone' })).toEqual({
      data: [],
      inheritedFrom: null,
    });
  });

  it('a group shows once, with canWrite true when one member can write and false when none can', async () => {
    await createFolder(fx.ctx, boss, { path: 'sealed', access: 'restricted' });
    const [g] = await fx.admin.execute<{ id: string }>(
      sql`insert into groups (workspace_id, name) values (${fx.kenso}, 'pair') returning id`,
    );
    for (const principalId of [b.principalId, v.principalId]) {
      await fx.admin.execute(sql`
        insert into group_members (workspace_id, group_id, principal_id) values (${fx.kenso}, ${g?.id}, ${principalId})`);
    }
    await putGrant(fx.ctx, boss, { path: 'sealed', principal: 'b@test', role: 'edit' });
    await putGrant(fx.ctx, boss, { path: 'sealed', principal: 'v@test', role: 'view' });
    const added = await putReviewer(fx.ctx, boss, { path: 'sealed', group: 'pair' });
    expect(added).toMatchObject({ group: { id: g?.id, displayName: 'pair' }, canWrite: true });
    await putGrant(fx.ctx, boss, { path: 'sealed', principal: 'b@test', role: 'view' });
    expect((await listReviewers(fx.ctx, v, { path: 'sealed' })).data).toEqual([
      { ...added, canWrite: false },
    ]);
  });

  it("an entry that names another workspace's group neither shows nor counts", async () => {
    // Nothing in the database stops such an entry: folder_reviewers.group_id has no foreign key.
    await write('lent/x.md');
    const [away] = await fx.admin.execute<{ id: string; workspace_id: string }>(sql`
      with w as (
        insert into workspaces (organization_id, name, slug)
        select organization_id, 'lender', 'lender' from workspaces where id = ${fx.kenso} returning id)
      insert into groups (workspace_id, name) select id, 'lent' from w returning id, workspace_id`);
    await fx.admin.execute(sql`
      insert into group_members (workspace_id, group_id, principal_id)
      values (${away?.workspace_id}, ${away?.id}, ${c.principalId})`);
    await fx.admin.execute(sql`
      insert into folder_reviewers (workspace_id, node_id, group_id, created_by)
      values (${fx.kenso}, ${await fx.nodeId('lent')}, ${away?.id}, ${boss.principalId})`);
    expect(await names(v, 'lent/x.md')).toEqual({ who: [], inheritedFrom: null });
    await putReviewer(fx.ctx, boss, { path: 'lent', group: 'leads' });
    expect(await names(v, 'lent/x.md')).toEqual({ who: ['group:leads'], inheritedFrom: 'lent' });
  });

  it('reviewers_of answers nothing for a node the caller cannot read', async () => {
    const vault = await fx.nodeId('vault');
    const asked = (caller: Caller) =>
      withPrincipal(fx.ctx.db, caller, (tx) =>
        tx.execute(sql`select * from reviewers_of(${`{${vault}}`}::uuid[])`),
      );
    expect(await asked(boss)).toHaveLength(1);
    expect(await asked(c)).toHaveLength(0);
    expect(await asked(stranger)).toHaveLength(0);
  });

  it('reviewers_of answers the same for a reader of one file in a folder they cannot see', async () => {
    // v holds a grant on the file alone. Row-level security hides vault's entry from v; the rule
    // must still read "b@test reviews this".
    await putGrant(fx.ctx, boss, { path: 'vault/secret.md', principal: 'v@test', role: 'view' });
    expect((await failure(listReviewers(fx.ctx, v, { path: 'vault' }))).code).toBe('not_found');
    expect(await names(v, 'vault/secret.md')).toEqual({ who: ['b@test'], inheritedFrom: 'vault' });
    const direct = await withPrincipal(fx.ctx.db, v, (tx) =>
      tx.execute(sql`select id from folder_reviewers`),
    );
    expect(direct.map((row) => row.id)).not.toContain(
      (await listReviewers(fx.ctx, boss, { path: 'vault' })).data[0]?.id,
    );
  });
});

// Stage 3 review A, I5: an entry counts only while its person is a member of the workspace, and
// removing a member takes their entries with them.
describe('a member removed from the workspace', () => {
  it('is no reviewer, and is not one again when added back', async () => {
    await write('ops/x.md');
    const goneId = await person('gone@test', 'editor');
    await putReviewer(fx.ctx, boss, { path: 'ops', principal: 'gone@test' });
    await putReviewer(fx.ctx, boss, { path: 'ops', principal: 'c@test' });
    expect((await names(v, 'ops/x.md')).who).toEqual(['gone@test', 'c@test']);
    await removeMember(fx.ctx, boss, { principalId: goneId });
    expect((await names(v, 'ops/x.md')).who).toEqual(['c@test']);
    await addMember(fx.ctx, boss, { email: 'gone@test', role: 'editor' });
    expect((await names(v, 'ops/x.md')).who).toEqual(['c@test']);
    const [left] = await fx.admin.execute<{ n: number }>(
      sql`select count(*)::int as n from folder_reviewers where principal_id = ${goneId}`,
    );
    expect(left?.n).toBe(0);
  });

  it('an entry whose person is no member neither shows nor counts, and the folder above applies again', async () => {
    // A row left from before removeMember took entries along: the membership alone decides.
    await write('ops3/x.md');
    await write('ops3/deep/y.md');
    const leftId = await person('left3@test', 'editor');
    await putReviewer(fx.ctx, boss, { path: 'ops3', principal: 'c@test' });
    await putReviewer(fx.ctx, boss, { path: 'ops3/deep', principal: 'left3@test' });
    expect(await names(v, 'ops3/deep/y.md')).toEqual({
      who: ['left3@test'],
      inheritedFrom: 'ops3/deep',
    });
    await fx.admin.execute(
      sql`delete from workspace_members where workspace_id = ${fx.kenso} and principal_id = ${leftId}`,
    );
    expect(await names(v, 'ops3/deep/y.md')).toEqual({ who: ['c@test'], inheritedFrom: 'ops3' });
  });

  /** The rows that still name a person in kenso, read past row-level security. */
  const rowsOf = async (id: string) =>
    (
      await fx.admin.execute<{ grants: number; reviewers: number; groups: number }>(sql`
        select (select count(*)::int from grants
                 where workspace_id = ${fx.kenso} and grantee_kind = 'principal'
                   and grantee_id = ${id}) as grants,
               (select count(*)::int from folder_reviewers
                 where workspace_id = ${fx.kenso} and principal_id = ${id}) as reviewers,
               (select count(*)::int from group_members
                 where workspace_id = ${fx.kenso} and principal_id = ${id}) as groups`)
    )[0];

  it('takes a grant given while the removal runs, so adding them back gives nothing back', async () => {
    await write('opsrace/x.md');
    const goneId = await person('gone-race@test', 'editor');
    const audit = await holdAudit(adminSql(), fx.kenso);
    // Stops at its audit event with the grant written and nothing committed.
    const granting = putGrant(fx.ctx, boss, {
      path: 'opsrace',
      principal: 'gone-race@test',
      role: 'edit',
    });
    granting.catch(() => {});
    let removing: Promise<void> = Promise.resolve();
    try {
      await untilWaiting(adminSql(), 1);
      removing = removeMember(fx.ctx, boss, { principalId: goneId });
      removing.catch(() => {});
      await untilWaiting(adminSql(), 2); // at its audit event on the base, at the membership after
    } finally {
      await audit.release();
    }
    await granting;
    await removing;
    await addMember(fx.ctx, boss, { email: 'gone-race@test', role: 'editor' });
    expect(await rowsOf(goneId)).toEqual({ grants: 0, reviewers: 0, groups: 0 });
  }, 60_000);

  it('takes a reviewer entry given while the person leaves', async () => {
    await write('opsleave2/x.md');
    const email = 'leaver2@test';
    const leaverId = await person(email, 'editor');
    const leaver = testCaller({
      workspaceId: fx.kenso,
      workspaceSlug: 'kenso',
      principalId: leaverId,
      role: 'editor',
      email,
      displayName: email,
    });
    const audit = await holdAudit(adminSql(), fx.kenso);
    const naming = putReviewer(fx.ctx, boss, { path: 'opsleave2', principal: email });
    naming.catch(() => {});
    let leaving: Promise<void> = Promise.resolve();
    try {
      await untilWaiting(adminSql(), 1);
      leaving = leaveWorkspace(fx.ctx, leaver);
      leaving.catch(() => {});
      await untilWaiting(adminSql(), 2);
    } finally {
      await audit.release();
    }
    await naming;
    await leaving;
    expect((await rowsOf(leaverId))?.reviewers).toBe(0);
  }, 60_000);

  it('takes a group membership given while the removal runs, so adding them back gives nothing back', async () => {
    const goneId = await person('gone-group@test', 'editor');
    const [group] = await fx.admin.execute<{ id: string }>(
      sql`insert into groups (workspace_id, name) values (${fx.kenso}, 'race-group') returning id`,
    );
    const audit = await holdAudit(adminSql(), fx.kenso);
    // Stops at its audit event with the membership written and nothing committed.
    const joining = addGroupMember(fx.ctx, boss, {
      id: group?.id as string,
      email: 'gone-group@test',
    });
    joining.catch(() => {});
    let removing: Promise<void> = Promise.resolve();
    try {
      await untilWaiting(adminSql(), 1);
      removing = removeMember(fx.ctx, boss, { principalId: goneId });
      removing.catch(() => {});
      await untilWaiting(adminSql(), 2); // at its audit event on the base, at the membership after
    } finally {
      await audit.release();
    }
    await joining;
    await removing;
    await addMember(fx.ctx, boss, { email: 'gone-group@test', role: 'editor' });
    expect(await rowsOf(goneId)).toEqual({ grants: 0, reviewers: 0, groups: 0 });
  }, 60_000);

  it('revokes a key the person made for their own agent while the removal runs', async () => {
    const email = 'gone-key@test';
    const goneId = await person(email, 'editor');
    const gone = testCaller({
      workspaceId: fx.kenso,
      workspaceSlug: 'kenso',
      principalId: goneId,
      role: 'editor',
      email,
      displayName: email,
    });
    const agent = await createAgent(fx.ctx, gone, { name: 'gone-key-agent', owner: email });
    const audit = await holdAudit(adminSql(), fx.kenso);
    // Stops at its audit event with the key written and nothing committed.
    const minting = createKey(fx.ctx, gone, { agentId: agent.id });
    minting.catch(() => {});
    let removing: Promise<void> = Promise.resolve();
    try {
      await untilWaiting(adminSql(), 1);
      removing = removeMember(fx.ctx, boss, { principalId: goneId });
      removing.catch(() => {});
      await untilWaiting(adminSql(), 2); // at its audit event on the base, at the membership after
    } finally {
      await audit.release();
    }
    await minting;
    await removing;
    await addMember(fx.ctx, boss, { email, role: 'editor' });
    const [live] = await fx.admin.execute<{ n: number }>(sql`
      select count(*)::int as n from agent_keys
       where workspace_id = ${fx.kenso} and agent_principal_id = ${agent.id} and revoked_at is null`);
    expect(live?.n).toBe(0);
  }, 60_000);

  it('changes no role and records no role change for a person removed while it waits', async () => {
    const goneId = await person('gone-role@test', 'editor');
    const audit = await holdAudit(adminSql(), fx.kenso);
    // Stops at its audit event with the membership deleted and nothing committed.
    const removing = removeMember(fx.ctx, boss, { principalId: goneId });
    removing.catch(() => {});
    let changing: Promise<unknown> = Promise.resolve();
    try {
      await untilWaiting(adminSql(), 1);
      changing = updateMember(fx.ctx, boss, { principalId: goneId, role: 'viewer' });
      changing.catch(() => {});
      await untilWaiting(adminSql(), 2); // at the membership row the removal holds
    } finally {
      await audit.release();
    }
    await removing;
    // What a role change for a person who is no member gets.
    expect(await failure(changing)).toMatchObject({ code: 'not_found', message: 'No such member' });
    const [events] = await fx.admin.execute<{ n: number }>(sql`
      select count(*)::int as n from audit_events
       where workspace_id = ${fx.kenso} and action = 'member.role' and resource_id = ${goneId}`);
    expect(events?.n).toBe(0);
  }, 60_000);

  it('takes their grant and reviewer entry on a deleted folder too, so a restore and adding them back give nothing back', async () => {
    await write('opsdel/x.md');
    const goneId = await person('gone-del@test', 'editor');
    await fx.admin.execute(sql`
      with g as (insert into groups (workspace_id, name) values (${fx.kenso}, 'gone-del-group') returning id)
      insert into group_members (workspace_id, group_id, principal_id)
      select ${fx.kenso}, g.id, ${goneId} from g`);
    await putGrant(fx.ctx, boss, { path: 'opsdel', principal: 'gone-del@test', role: 'edit' });
    await putReviewer(fx.ctx, boss, { path: 'opsdel', principal: 'gone-del@test' });
    await putReviewer(fx.ctx, boss, { path: 'opsdel', principal: 'c@test' });
    expect((await names(v, 'opsdel/x.md')).who).toEqual(['gone-del@test', 'c@test']);
    await deleteNode(fx.ctx, boss, { path: 'opsdel' });
    await removeMember(fx.ctx, boss, { principalId: goneId });
    const [deleted] = await fx.admin.execute<{ id: string }>(sql`
      select id from nodes
       where workspace_id = ${fx.kenso} and path = 'opsdel' and deleted_at is not null`);
    await restoreNode(fx.ctx, boss, { id: deleted?.id as string });
    await addMember(fx.ctx, boss, { email: 'gone-del@test', role: 'editor' });
    expect((await names(v, 'opsdel/x.md')).who).toEqual(['c@test']);
    expect(await rowsOf(goneId)).toEqual({ grants: 0, reviewers: 0, groups: 0 });
  });

  it('a person who leaves and is added back is no reviewer', async () => {
    await write('opsleave/x.md');
    const email = 'leaver@test';
    const leaverId = await person(email, 'editor');
    const leaver = testCaller({
      workspaceId: fx.kenso,
      workspaceSlug: 'kenso',
      principalId: leaverId,
      role: 'editor',
      email,
      displayName: email,
    });
    await putReviewer(fx.ctx, boss, { path: 'opsleave', principal: email });
    expect((await names(v, 'opsleave/x.md')).who).toEqual([email]);
    await leaveWorkspace(fx.ctx, leaver);
    await addMember(fx.ctx, boss, { email, role: 'editor' });
    expect((await names(v, 'opsleave/x.md')).who).toEqual([]);
    expect((await rowsOf(leaverId))?.reviewers).toBe(0);
  });

  it('forget_member_access refuses a caller who is no admin', async () => {
    const refused = await failure(
      withPrincipal(fx.ctx.db, c, (tx) =>
        tx.execute(sql`select forget_member_access(${b.principalId}::uuid)`),
      ),
    );
    expect(pgErrorCode(refused)).toBe('OB403');
  });

  it('lets only onebrain_app run forget_member_access', async () => {
    const [can] = await fx.admin.execute<Record<string, boolean>>(sql`select
      has_function_privilege('onebrain_app', 'forget_member_access(uuid)', 'execute') as app,
      has_function_privilege('onebrain_worker', 'forget_member_access(uuid)', 'execute') as worker,
      has_function_privilege('onebrain_loop', 'forget_member_access(uuid)', 'execute') as loop`);
    expect(can).toEqual({ app: true, worker: false, loop: false });
  });
});

// Stage 3 review A, M13: a file at version 0 is a proposal to create it, not a file yet.
describe('a file that is only proposed', () => {
  it('answers GET and PUT reviewers as for a missing file', async () => {
    await write('notes13/old.md');
    await fx.setPolicy('notes13', 'review');
    const proposed = await storeProposal(fx.ctx, fx.asAgent, {
      path: 'notes13/new.md',
      body: '# New',
      baseVersion: 0,
    });
    expect(proposed).toMatchObject({ improvement: { status: 'pending' } });
    const asked = (path: string) => failure(listReviewers(fx.ctx, v, { path }));
    const pending = await asked('notes13/new.md');
    expect(pending.code).toBe('not_found');
    expect(shown(pending, 'new.md')).toBe(shown(await asked('notes13/none.md'), 'none.md'));
    const put = (path: string) => failure(putReviewer(fx.ctx, boss, { path, principal: 'b@test' }));
    const refused = await put('notes13/new.md');
    expect(refused.code).toBe('not_found');
    expect(shown(refused, 'new.md')).toBe(shown(await put('notes13/none.md'), 'none.md'));
  });
});

describe('DELETE reviewers', () => {
  it('refuses each kind of caller who may not, removes the entry for a manager, and records it', async () => {
    const { data } = await listReviewers(fx.ctx, boss, { path: 'handbook/hr' });
    const id = data[0]?.id as string;
    const del = (caller: Caller, which = id) =>
      failure(deleteReviewer(fx.ctx, caller, { id: which }));
    expect(await del(v)).toMatchObject({
      code: 'forbidden',
      message: 'This change needs manage access',
    });
    expect(await del(fx.asA)).toMatchObject({ code: 'forbidden' });
    expect(await del(fx.asAgent)).toMatchObject({ code: 'forbidden' });
    expect(await del(stranger)).toMatchObject({ code: 'not_found', message: 'No such reviewer' });
    // An entry on a folder the caller cannot see answers as an id nobody has.
    const [onVault] = (await listReviewers(fx.ctx, boss, { path: 'vault' })).data;
    const NOBODY = '00000000-0000-4000-8000-000000000000';
    const hidden = await del(c, onVault?.id as string);
    const unknown = await del(c, NOBODY);
    expect(hidden.code).toBe('not_found');
    expect(shown(hidden, onVault?.id as string)).toBe(shown(unknown, NOBODY));
    expect(await del(boss, 'nope')).toMatchObject({ code: 'not_found' });

    const caller = { ...c, requestId: crypto.randomUUID() }; // c manages handbook by grant
    await deleteReviewer(fx.ctx, caller, { id });
    expect(await names(v, 'handbook/hr')).toMatchObject({ inheritedFrom: 'handbook' }); // back to the folder above
    expect(await del(boss)).toMatchObject({ code: 'not_found' });
    const [event] = await fx.admin.execute<{
      action: string;
      resource_id: string;
      detail: unknown;
    }>(
      sql`select action, resource_id, detail from audit_events where request_id = ${caller.requestId}`,
    );
    expect({ ...event }).toEqual({
      action: 'reviewer.remove',
      resource_id: await fx.nodeId('handbook/hr'),
      detail: { principal: c.principalId },
    });
  });

  it('records reviewer.add with the principal or the group, and reviewer.list with the count', async () => {
    await write('audited/x.md');
    const events = async (requestId: string) =>
      (
        await fx.admin.execute<{ action: string; detail: unknown }>(
          sql`select action, detail from audit_events where request_id = ${requestId} order by seq`,
        )
      ).map((row) => ({ ...row }));
    const one = { ...boss, requestId: crypto.randomUUID() };
    await putReviewer(fx.ctx, one, { path: 'audited', group: 'leads' });
    expect(await events(one.requestId)).toEqual([
      { action: 'reviewer.add', detail: { group: leads } },
    ]);
    const two = { ...boss, requestId: crypto.randomUUID() };
    await listReviewers(fx.ctx, two, { path: 'audited' });
    expect(await events(two.requestId)).toEqual([
      { action: 'reviewer.list', detail: { count: 1 } },
    ]);
  });
});
