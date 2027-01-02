import { readFileSync } from 'node:fs';
import type { Caller } from '@onebrain/db';
import { withLoop, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pgErrorCode } from '../../src/errors.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { listImprovements } from '../../src/improvements/list.ts';
import { type PrivateFixture, privateFixture } from './private-fixture.ts';

let fx: PrivateFixture;
let mine: string[]; // a@test's private memories
let id: string; // a@test's private proposal on overview.md
beforeAll(async () => {
  fx = await privateFixture();
  mine = [
    await fx.memory('Acme renews in April, their CFO told me.', fx.a),
    await fx.memory('Acme pays by invoice.', fx.a),
  ];
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.reset();
  id = await fx.propose(fx.overview, mine, { privateTo: fx.a });
});

const as = (caller: Caller, query: SQL) =>
  withPrincipal(fx.ctx.db, caller, (tx) => tx.execute(query));
const refused = async (run: Promise<unknown>) => {
  await expect(run).rejects.toSatisfy((error: unknown) => pgErrorCode(error) === 'OB403');
};
const listed = async (caller: Caller, status: 'pending' | 'dismissed' = 'pending') =>
  (await listImprovements(fx.ctx, caller, { status })).data.map((item) => item.id);

describe('the policy', () => {
  it('shows a private proposal to its owner and to their agent, with its diff', async () => {
    for (const caller of [fx.asA, fx.asAgentOfA]) {
      expect(await getImprovement(fx.ctx, caller, { id })).toMatchObject({
        id,
        status: 'pending',
        title: 'Change the renewal month to April',
        newBody: '# Acme\nRenewal is in April.',
      });
      expect(await listed(caller)).toContain(id);
    }
  });

  it('hides it from an admin and from every other member: 404 and not in the list', async () => {
    for (const caller of [fx.asAdmin, fx.asB, fx.asV]) {
      await expect(getImprovement(fx.ctx, caller, { id })).rejects.toMatchObject({
        code: 'not_found',
      });
      expect(await listed(caller)).not.toContain(id);
      expect(await as(caller, sql`select id from improvements where id = ${id}`)).toHaveLength(0);
    }
  });

  it('lets nobody else update it, an admin included', async () => {
    const changed = await as(
      fx.asAdmin,
      sql`update improvements set status = 'dismissed' where id = ${id} returning id`,
    );
    expect(changed).toHaveLength(0);
    expect(await fx.row(id)).toMatchObject({ status: 'pending', private_to: fx.a });
  });

  it('still shows an ordinary proposal to everyone who reads the file', async () => {
    const ordinary = await fx.propose(fx.other, []);
    for (const caller of [fx.asAdmin, fx.asA, fx.asB, fx.asV]) {
      expect(await listed(caller)).toContain(ordinary);
    }
  });

  it('leaves the worker and the loop role as they were, and joins improvements into no other policy', async () => {
    const policies = await fx.sql`
      select tablename, policyname, coalesce(qual, '') || ' ' || coalesce(with_check, '') as rule
      from pg_policies where schemaname = 'public' order by tablename, policyname`;
    const on = (table: string) => policies.filter((p) => p.tablename === table);
    expect(on('improvements').map((p) => p.policyname)).toEqual([
      'improvements_app',
      'improvements_loop',
      'improvements_worker',
    ]);
    expect(
      on('improvements')
        .filter((p) => p.rule.includes('private_to'))
        .map((p) => p.policyname),
    ).toEqual(['improvements_app']);
    // No policy of another table reads improvements: a version shows with its node, nothing more.
    // The one exception is a quality label (110-stier-tables.sql), which a member reads with its
    // improvement. It finds the improvement by id under improvements_app, so private_to still
    // holds: a label of a private proposal shows only to its owner (and to an admin, who reads every
    // label without reading the proposal).
    const readers = policies.filter(
      (p) => p.tablename !== 'improvements' && p.rule.includes('improvements'),
    );
    expect(readers.map((p) => p.policyname)).toEqual(['quality_samples_app']);
    expect(readers[0]?.rule).toMatch(
      /FROM improvements i\s+WHERE \(i\.id = quality_samples\.item_id\)/,
    );
    const seen = await withLoop(fx.deps.db, fx.kenso, (tx) =>
      tx.execute(sql`select id from improvements where id = ${id}`),
    );
    expect(seen).toHaveLength(1);
  });

  it('can run again, as the role the migration runs as', async () => {
    const file = readFileSync(
      new URL('../../../db/sql/78-private-improvements.sql', import.meta.url),
      'utf8',
    );
    for (let run = 0; run < 2; run += 1) {
      await fx.sql.begin(async (tx) => {
        await tx.unsafe('set local role onebrain_owner'); // as migrate does, so the functions keep their owner
        await tx.unsafe(file);
      });
    }
    await expect(getImprovement(fx.ctx, fx.asAdmin, { id })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect((await getImprovement(fx.ctx, fx.asA, { id })).id).toBe(id);
  });
});

describe('the guard', () => {
  it('refuses the API role any plain write of private_to or shared_by', async () => {
    const ordinary = await fx.propose(fx.other, []);
    await refused(as(fx.asA, sql`update improvements set private_to = null where id = ${id}`));
    await refused(
      as(fx.asA, sql`update improvements set shared_by = ${fx.a} where id = ${ordinary}`),
    );
    await refused(
      as(fx.asA, sql`update improvements set private_to = ${fx.a} where id = ${ordinary}`),
    );
    await refused(
      as(
        fx.asA,
        sql`
      insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, proposed_by, private_to)
      values (${fx.kenso}, ${fx.overview}, 1, '\\x00', '\\x00', '\\x00', ${fx.a}, ${fx.a})`,
      ),
    );
    // What core does is untouched: a status change on a proposal the caller may write.
    expect(
      await as(
        fx.asA,
        sql`update improvements set status = 'dismissed' where id = ${ordinary} returning id`,
      ),
    ).toHaveLength(1);
  });

  it('the loop role never shares: it may not change private_to or shared_by, nor call either function', async () => {
    const asLoop = (query: SQL) => withLoop(fx.deps.db, fx.kenso, (tx) => tx.execute(query));
    await refused(asLoop(sql`update improvements set private_to = null where id = ${id}`)); // improvements_loop_place, task 01
    await refused(asLoop(sql`update improvements set shared_by = ${fx.a} where id = ${id}`));
    for (const name of ['share_private_improvement', 'dismiss_private_improvement']) {
      await expect(asLoop(sql`select ${sql.raw(name)}(${id}::uuid)`)).rejects.toSatisfy(
        (error: unknown) => pgErrorCode(error) === '42501',
      );
    }
    expect(await fx.row(id)).toMatchObject({
      status: 'pending',
      private_to: fx.a,
      shared_by: null,
    });
  });
});

describe('share_private_improvement', () => {
  const share = (caller: Caller, target = id) =>
    as(caller, sql`select share_private_improvement(${target}::uuid)`);

  it("is for the owner in person: not an admin, not another member, not the owner's agent", async () => {
    for (const caller of [fx.asAdmin, fx.asB, fx.asAgentOfA]) await refused(share(caller));
    expect(await fx.row(id)).toMatchObject({
      status: 'pending',
      private_to: fx.a,
      shared_by: null,
    });
  });

  it('clears private_to and sets shared_by in one statement, once', async () => {
    await share(fx.asA);
    expect(await fx.row(id)).toMatchObject({
      status: 'pending',
      private_to: null,
      shared_by: fx.a,
    });
    await refused(share(fx.asA)); // no longer private
  });

  it('works for an owner who only reads the file, and refuses a proposal that is not pending', async () => {
    const theirs = await fx.propose(fx.other, [], { privateTo: fx.v });
    await share(fx.asV, theirs);
    expect(await fx.row(theirs)).toMatchObject({ private_to: null, shared_by: fx.v });
    await fx.admin.execute(sql`update improvements set status = 'superseded' where id = ${id}`);
    await refused(share(fx.asA));
  });
});

describe('dismiss_private_improvement', () => {
  const dismiss = (caller: Caller) =>
    as(caller, sql`select dismiss_private_improvement(${id}::uuid) as n`);

  it('is for the owner in person', async () => {
    for (const caller of [fx.asAdmin, fx.asB, fx.asAgentOfA]) await refused(dismiss(caller));
    expect(await fx.row(id)).toMatchObject({ status: 'pending' });
  });

  it("dismisses, keeps it private, and sets the cited memories' rows on that node to considered", async () => {
    const elsewhere = await fx.memory('Unrelated private note.', fx.a);
    await fx.wait(elsewhere, fx.overview);
    await fx.wait(mine[0] as string, fx.other); // the same memory on another node is not this proposal's
    const [answer] = await dismiss(fx.asA);
    expect(Number(answer?.n)).toBe(2);
    expect(await fx.row(id)).toMatchObject({
      status: 'dismissed',
      private_to: fx.a,
      decided_by: fx.a,
    });
    const rows = await fx.sql`
      select memory_id, node_id, state, considered_version, improvement_id from memory_targets
      where workspace_id = ${fx.kenso} order by state, memory_id, node_id`;
    expect(rows.filter((r) => r.state === 'considered').map((r) => ({ ...r }))).toEqual(
      [...mine].sort().map((memory_id) => ({
        memory_id,
        node_id: fx.overview,
        state: 'considered',
        considered_version: 1,
        improvement_id: null,
      })),
    );
    expect(rows.filter((r) => r.state === 'waiting')).toHaveLength(2);
  });
});

it('grants the two functions to the API role only, as definer functions of the owner role with a fixed search path', async () => {
  const rows = await fx.sql`
    select p.proname as name, p.prosecdef as definer, array_to_string(p.proconfig, ',') as config,
           pg_get_userbyid(p.proowner) as owner,
           has_function_privilege('onebrain_app', p.oid, 'execute') as app,
           has_function_privilege('onebrain_worker', p.oid, 'execute') as worker,
           has_function_privilege('onebrain_loop', p.oid, 'execute') as loop,
           has_function_privilege('public', p.oid, 'execute') as open
    from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname in ('share_private_improvement', 'dismiss_private_improvement', 'refuse_private_change')
    order by p.proname`;
  const path = 'search_path=public, pg_temp';
  const owner = 'onebrain_owner'; // a definer function runs as its owner: this one bypasses row-level security
  expect(rows.map((r) => ({ ...r }))).toEqual([
    {
      name: 'dismiss_private_improvement',
      definer: true,
      config: path,
      owner,
      app: true,
      worker: false,
      loop: false,
      open: false,
    },
    {
      name: 'refuse_private_change',
      definer: false,
      config: path,
      owner,
      app: false,
      worker: false,
      loop: false,
      open: false,
    },
    {
      name: 'share_private_improvement',
      definer: true,
      config: path,
      owner,
      app: true,
      worker: false,
      loop: false,
      open: false,
    },
  ]);
});
