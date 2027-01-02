// S-tier task 140: an agent, or a person outside the web app, cannot restore a memory whose
// statement a person forgot through another memory: by its dedupe key, by its stored vector, or
// through the dream time step's rewrite of it. A person's restore in the web app stays allowed.
// Task 166: a memory an agent forgot comes back outside the web app only through that agent.
import type { Caller } from '@onebrain/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { rewriteTimeBound } from '../../src/dream/steps/time.ts';
import { forget } from '../../src/memories/forget.ts';
import { remember } from '../../src/memories/remember.ts';
import { restoreMemory } from '../../src/memories/restore.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from '../loop/helpers.ts';
import { addMemory } from '../loop/propose-helpers.ts';

vi.mock('../../src/verify/queue.ts', () => ({ queueVerify: vi.fn(async () => {}) }));

let fx: LoopFixture;
let asAgent: Caller; // an agent of a@test, every scope
let asOtherAgent: Caller; // an agent of b@test, every scope
let outsideApp: Caller[]; // the agent, and a@test through MCP and the CLI

beforeAll(async () => {
  fx = await loopFixture();
  const [agent] = await fx.sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a-claude', ${fx.kenso}, 'user', ${fx.a}) returning id`;
  asAgent = testCaller({
    principalId: agent?.id as string,
    kind: 'agent',
    displayName: 'a-claude',
    email: null,
    workspaceId: fx.kenso,
    workspaceSlug: 'kenso',
    role: 'editor',
    ownerPrincipalId: fx.a,
    actsAs: fx.a,
  });
  outsideApp = [asAgent, { ...fx.asA, via: 'mcp' }, { ...fx.asA, via: 'cli' }];
  const [other] = await fx.sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'b-claude', ${fx.kenso}, 'user', ${fx.b}) returning id`;
  asOtherAgent = testCaller({
    principalId: other?.id as string,
    kind: 'agent',
    displayName: 'b-claude',
    email: null,
    workspaceId: fx.kenso,
    workspaceSlug: 'kenso',
    role: 'editor',
    ownerPrincipalId: fx.b,
    actsAs: fx.b,
  });
});
afterAll(() => fx?.close());

const statusOf = async (id: string) =>
  (await fx.sql`select status from memories where id = ${id}`)[0]?.status;
const restores = async (id: string) =>
  (
    await fx.sql`
      select 1 from audit_events where action = 'memory.restore' and resource_id = ${id}`
  ).length;

/** `text` saved in clients/acme by `who`; chunked with `vector` when one is given. */
async function saved(who: Caller, text: string, vector?: number[]): Promise<string> {
  const { memory } = await remember(fx.ctx, who, { text, folder: 'clients/acme' });
  if (vector) {
    await fx.index({ kind: 'memory', id: memory.id });
    await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: memory.id }, vector);
  }
  return memory.id;
}
/** A vector at cosine similarity `cos` to axisVector(axis): the local model's numbers. */
const at = (axis: number, cos: number) => axisVector(axis, Math.sqrt(1 / cos ** 2 - 1));
const archive = (id: string) =>
  fx.sql`update memories set status = 'archived', archived_at = now() where id = ${id}`;

/** Every caller outside the web app is refused with `code`, and the memory keeps `status`. */
async function refused(id: string, code: string, status: string) {
  for (const caller of outsideApp) {
    await expect(restoreMemory(fx.ctx, caller, id), caller.via).rejects.toMatchObject({ code });
  }
  expect(await statusOf(id)).toBe(status);
  expect(await restores(id)).toBe(0);
}

/**
 * Every caller outside the web app but asAgent, whose forget is the memory's last, is refused
 * with 403 forbidden (another agent, and a@test through MCP and the CLI), and nothing changes.
 */
async function refusedBesidesAgent(id: string, status: string) {
  for (const caller of [asOtherAgent, ...outsideApp.filter((c) => c !== asAgent)]) {
    await expect(restoreMemory(fx.ctx, caller, id), caller.displayName).rejects.toMatchObject({
      code: 'forbidden',
    });
  }
  expect(await statusOf(id)).toBe(status);
  expect(await restores(id)).toBe(0);
}

describe("restoreMemory checks a person's forget of the same statement (task 140)", () => {
  it('refuses a memory the dream time step rewrote into one a person forgot; the person restores it', async () => {
    // Only this test's plan is live in clients/acme, so the step reads it and nothing else.
    await fx.sql`
      update memories set status = 'retired', valid_to = now()
       where workspace_id = ${fx.kenso} and valid_to is null`;
    const [run] = await fx.sql`
      insert into dream_runs (workspace_id, folder_node_id, state)
      values (${fx.kenso}, ${fx.folderId}, 'running') returning id`;
    fx.clock.now = new Date('2025-11-10T10:00:00Z');
    const plan = await addMemory(fx, 'The Acme kickoff is planned for Friday 14 Nov 2025.');
    fx.clock.now = new Date('2025-11-20T10:00:00Z');
    fx.provider.script([
      {
        answer: {
          rewrite: true,
          confirmedBy: null,
          text: 'The Acme kickoff was planned for 14 Nov 2025.',
        },
      },
    ]);
    const dream = { id: String(run?.id), workspaceId: fx.kenso, folderNodeId: fx.folderId };
    expect(await rewriteTimeBound(fx.deps, { ...dream, ownerPrincipalId: null })).toBe(1);
    const [rewrite] = await fx.sql`select id from memories where supersedes_id = ${plan}`;
    await forget(fx.ctx, fx.asA, { id: rewrite?.id as string, reason: 'Never happened' });

    await refused(plan, 'forbidden', 'retired');
    expect((await restoreMemory(fx.ctx, fx.asA, plan)).status).toBe('unreviewed');
  });

  it("refuses a memory an agent forgot once a person forgot the same words saved again; the person's web restore goes through", async () => {
    const text = 'Acme keeps its contracts in DocuSign.';
    const first = await saved(asAgent, text);
    await forget(fx.ctx, asAgent, { id: first, reason: 'They moved' });
    const again = await saved(fx.asA, text); // a person's save lifts the agent's forget
    await forget(fx.ctx, fx.asA, { id: again, reason: 'They moved, for real' });

    await expect(restoreMemory(fx.ctx, asAgent, first)).rejects.toMatchObject({
      code: 'forgotten',
      extra: { forgottenId: again },
    });
    // Anyone else outside the web app is refused at the agent's own forget first (task 166).
    await refusedBesidesAgent(first, 'retired');
    expect((await restoreMemory(fx.ctx, fx.asA, first)).status).toBe('unreviewed');
  });

  it('refuses an archived memory whose twin with the same words a person forgot', async () => {
    const text = 'Acme books its travel through Navan.';
    const archived = await saved(fx.asA, text);
    await archive(archived);
    const twin = await saved(fx.asA, text); // the archived row gave its key up
    expect(twin).not.toBe(archived);
    await forget(fx.ctx, fx.asA, { id: twin, reason: 'They left Navan' });

    await refused(archived, 'forgotten', 'archived');
    expect((await restoreMemory(fx.ctx, fx.asA, archived)).status).toBe('unreviewed');
  });

  it('refuses an archived memory whose stored vector restates what a person forgot in other words, and restores a correction of it', async () => {
    const forgotten = await saved(fx.asA, "Acme's payment terms are 90 days.", axisVector(800));
    await forget(fx.ctx, fx.asA, { id: forgotten, reason: 'They pay net 30' });
    await fx.index({ kind: 'memory', id: forgotten }); // the forget's chunk job
    // Saved with no vector to check (fx.ctx embeds nothing), then chunked near the forgotten one.
    const restating = await saved(asAgent, 'Acme pays net 90.', at(800, 0.788));
    const correction = await saved(asAgent, 'Acme pays net 30.', at(800, 0.839));
    await archive(restating);
    await archive(correction);

    await refused(restating, 'forgotten', 'archived');
    expect((await restoreMemory(fx.ctx, asAgent, correction)).status).toBe('unreviewed');
  });

  it("only the agent that forgot a memory restores it outside the web app; a person's web restore goes through (task 166)", async () => {
    const id = await saved(asAgent, 'Acme hosts its site on Vercel.', axisVector(810));
    await forget(fx.ctx, asAgent, { id, reason: 'They moved to Netlify' });
    // Another agent, and a person through MCP or the CLI: 403, as after a person's forget.
    await refusedBesidesAgent(id, 'retired');
    // The agent that forgot it undoes its own forget: its own kept vector and key do not count.
    expect((await restoreMemory(fx.ctx, asAgent, id)).status).toBe('unreviewed');
    // Forgotten again by that agent, a person in the web app restores it.
    await forget(fx.ctx, asAgent, { id, reason: 'They moved to Netlify after all' });
    expect((await restoreMemory(fx.ctx, fx.asA, id)).status).toBe('unreviewed');
  });
});
