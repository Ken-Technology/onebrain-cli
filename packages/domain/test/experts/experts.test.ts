// GET experts (S-tier D27, task 47): who wrote, edited, saved and was cited on a topic, counted
// over what the caller may read. a@test wrote pricing.md and saved two pricing memories (one
// cited three times); b@test edited pricing.md and saved one pricing memory in ledger, a folder
// only b@test may read; the loop saved one in clients/acme and one private to a@test (its
// on_behalf_of), which credit nobody.
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findExperts } from '../../src/experts/experts.ts';
import { putFile } from '../../src/files/put.ts';
import { remember } from '../../src/memories/remember.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { addMemory } from '../loop/propose-helpers.ts';

let fx: LoopFixture;
const mem = { cited: '', other: '', ledger: '', loop: '', loopForA: '' };

const save = async (caller: Caller, text: string, folder: string) => {
  const id = (await remember(fx.ctx, caller, { text, folder })).memory.id;
  await fx.index({ kind: 'memory', id });
  return id;
};
const write = async (caller: Caller, path: string, body: string, baseVersion: number) => {
  await putFile(fx.ctx, caller, { path, body, baseVersion });
  const { id } = await fx.one<{ id: string }>(sql`
    select fv.id from file_versions fv join nodes n on n.id = fv.node_id and fv.version = n.current_version
     where n.path = ${path}`);
  await fx.index({ kind: 'file_version', id });
};

beforeAll(async () => {
  fx = await loopFixture(); // the loop on: its agent exists and saves one memory
  const [folder] = await fx.admin.execute<{ id: string }>(sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
    values (${fx.kenso}, null, 'folder', 'ledger', 'ledger', '{}'::uuid[], ${fx.adminId}, 'workspace', 'restricted', 'inherit')
    returning id`);
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    values (${fx.kenso}, ${folder?.id}, 'principal', ${fx.b}, 'edit')`);

  await write(fx.asA, 'clients/acme/pricing.md', '# Pricing\nAcme pays 30 dollars a month.', 0);
  await write(fx.asB, 'clients/acme/pricing.md', '# Pricing\nAcme pays 25 dollars a month.', 1);
  await write(
    fx.asAdmin,
    'clients/acme/holidays.md',
    '# Holidays\nThe office closes in August.',
    0,
  );
  mem.cited = await save(fx.asA, 'Acme pricing moved to 25 dollars.', 'clients/acme');
  mem.other = await save(fx.asA, 'The pricing call is on Fridays.', 'clients/acme');
  mem.ledger = await save(fx.asB, 'Ledger pricing is reviewed monthly.', 'ledger');
  mem.loop = await addMemory(fx, 'Pricing rules were agreed in March.');
  await fx.index({ kind: 'memory', id: mem.loop });
  mem.loopForA = await addMemory(fx, 'Invoices go out on the fifth.', {
    folderId: null,
    owner: fx.a,
  });
  await fx.index({ kind: 'memory', id: mem.loopForA });
  await fx.admin.execute(sql`
    insert into item_usage (workspace_id, item_kind, item_id, cited)
    values (${fx.kenso}, 'memory', ${mem.cited}, 3)`);
});
afterAll(() => fx?.close());

describe('findExperts', () => {
  it('ranks who wrote, edited, saved and was cited on the topic, from what the caller can read', async () => {
    expect(await findExperts(fx.ctx, fx.asA, { q: 'pricing' })).toEqual([
      {
        principalId: fx.a,
        name: 'a@test',
        kind: 'user',
        score: 10,
        files: 1,
        memories: 2,
        citations: 3,
        edits: 0,
      },
      {
        principalId: fx.b,
        name: 'b@test',
        kind: 'user',
        score: 4,
        files: 1,
        memories: 0,
        citations: 0,
        edits: 1,
      },
    ]);
  });

  it('counts what only that caller can read', async () => {
    const experts = await findExperts(fx.ctx, fx.asB, { q: 'pricing' });
    expect(experts.map((e) => [e.name, e.score, e.memories])).toEqual([
      ['a@test', 10, 2],
      ['b@test', 6, 1],
    ]);
  });

  it('never names the loop agent, nor the folder owner it saved for', async () => {
    const names = (await findExperts(fx.ctx, fx.asAdmin, { q: 'pricing rules' })).map(
      (e) => e.name,
    );
    expect(names).not.toContain('admin@test');
    expect(names).not.toContain('one-brain');
    // Saved for a@test, private to a@test: on_behalf_of names a@test, who said nothing of it.
    const { onBehalfOf } = await fx.one<{ onBehalfOf: string }>(
      sql`select on_behalf_of as "onBehalfOf" from memories where id = ${mem.loopForA}`,
    );
    expect(onBehalfOf).toBe(fx.a);
    expect(await findExperts(fx.ctx, fx.asA, { q: 'invoices' })).toEqual([]);
  });

  it("credits nobody for the loop's memories when the loop's agent is gone", async () => {
    // A deleted agent: loop_agent_id() answers null, so the loop's id marks nothing.
    const agentId = await fx.agentId();
    await fx.admin.execute(sql`update principals set deleted_at = now() where id = ${agentId}`);
    try {
      expect(await findExperts(fx.ctx, fx.asA, { q: 'invoices' })).toEqual([]);
      const names = (await findExperts(fx.ctx, fx.asAdmin, { q: 'pricing rules' })).map(
        (e) => e.name,
      );
      expect(names).not.toContain('admin@test');
      expect(names).not.toContain('one-brain');
    } finally {
      await fx.admin.execute(sql`update principals set deleted_at = null where id = ${agentId}`);
    }
  });

  it('credits the person an agent of theirs saved a memory for', async () => {
    const { id: agent } = await fx.one<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', 'a-helper', ${fx.kenso}, 'user', ${fx.a}) returning id`);
    const asAgent: Caller = {
      ...fx.asA,
      principalId: agent,
      kind: 'agent',
      displayName: 'a-helper',
      email: null,
      role: null,
      ownerPrincipalId: fx.a,
      actsAs: fx.a,
    };
    const id = await save(asAgent, 'Refunds take ten working days.', 'clients/acme');
    const { onBehalfOf } = await fx.one<{ onBehalfOf: string }>(
      sql`select on_behalf_of as "onBehalfOf" from memories where id = ${id}`,
    );
    expect(onBehalfOf).toBe(fx.a);
    const names = (await findExperts(fx.ctx, fx.asB, { q: 'refunds' })).map((e) => e.name);
    expect(names).toEqual(expect.arrayContaining(['a@test', 'a-helper']));
  });

  it('keeps to a key limited to a folder, to the limit, and answers nobody for an unknown topic', async () => {
    const limited: Caller = { ...fx.asB, pathPrefix: 'ledger' };
    expect(
      (await findExperts(fx.ctx, limited, { q: 'pricing' })).map((e) => [e.name, e.score]),
    ).toEqual([['b@test', 2]]);
    expect(
      (await findExperts(fx.ctx, fx.asA, { q: 'pricing', limit: 1 })).map((e) => e.name),
    ).toEqual(['a@test']);
    expect(await findExperts(fx.ctx, fx.asA, { q: 'zebra' })).toEqual([]);
  });

  it('refuses an empty or long topic and a limit outside 1 to 20', async () => {
    for (const input of [
      { q: '' },
      { q: '   ' },
      { q: 'x'.repeat(201) },
      { q: 'pricing', limit: 0 },
      { q: 'pricing', limit: 21 },
    ]) {
      await expect(findExperts(fx.ctx, fx.asA, input)).rejects.toMatchObject({
        code: 'invalid_request',
      });
    }
  });

  it('records experts.search with the number of results only', async () => {
    await findExperts(fx.ctx, fx.asA, { q: 'pricing' });
    const [last] = await fx.admin.execute<{ action: string; detail: unknown }>(sql`
      select action, detail from audit_events where workspace_id = ${fx.kenso}
       order by seq desc limit 1`);
    expect(last).toEqual({ action: 'experts.search', detail: { results: 2 } });
  });
});
