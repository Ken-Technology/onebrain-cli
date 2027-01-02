// S-tier task 83: a change is checked against the evidence behind its memories, not against their
// own words (C2), and the loop drafts only from memories it may trust (C2, I7, M10).
import type { ModelRequest } from '@onebrain/core';
import { type Caller, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { getFile } from '../../src/files/get.ts';
import { gateImprovement } from '../../src/loop/gate.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { dueTargets } from '../../src/loop/propose/select.ts';
import { findTargets } from '../../src/loop/tick/find-targets.ts';
import { reverifyFiles } from '../../src/loop/tick/reverify.ts';
import { remember } from '../../src/memories/remember.ts';
import { createFakeProvider } from '../../src/models/fake.ts';
import type { DraftJob, LoopDeps } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';
import { addFile, addMemory, addTarget } from './propose-helpers.ts';

const BODY = '# Pricing\nThe plan costs 30 dollars a month.';
const NEW_BODY = '# Pricing\nThe plan costs 25 dollars a month.';

let fx: LoopFixture;
let asAgent: Caller;
let serial = 0;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  // An agent of a@test, saving over a token that is not the web app's: tier 4 (D6).
  const { id } = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a-claude', ${fx.kenso}, 'user', ${fx.a}) returning id`);
  asAgent = testCaller({
    principalId: id,
    kind: 'agent',
    displayName: 'a-claude',
    email: null,
    workspaceId: fx.kenso,
    workspaceSlug: 'kenso',
    role: 'editor',
    ownerPrincipalId: fx.a,
    actsAs: fx.a,
    scopes: ['read', 'write', 'remember'],
    pathPrefix: null,
    via: 'api',
  });
  // clients is pinned to review in the fixture; the files here are in direct folders.
  await fx.admin.execute(sql`update nodes set write_policy = 'direct' where id = ${fx.folderId}`);
}, 60_000);
afterAll(() => fx?.close());

/** A loop memory in clients/acme with one evidence quote, at `tier` and `state`. */
const memoryAt = async (text: string, tier: number | null, state: string | null = null) => {
  const id = await addMemory(fx, text);
  await fx.admin.execute(
    sql`update memories set source_tier = ${tier}, verify_state = ${state} where id = ${id}`,
  );
  return id;
};

/**
 * A verifier that reads what it is sent, as the prompt asks: supported only when a quote of the
 * claim says the new price. The scripted fake answers whatever it is told, whatever the quotes.
 */
function readingVerifier() {
  const fake = createFakeProvider();
  const verifier = {
    ...fake,
    async complete<T>(request: ModelRequest, schema: z.ZodType<T>) {
      const content = request.messages.map((message) => message.content).join('\n');
      const quotes = [...content.matchAll(/<quote>([\s\S]*?)<\/quote>/g)].map((m) => m[1] ?? '');
      const supported = quotes.some((quote) => quote.includes('25 dollars'));
      fake.script([{ answer: { supported, confidence: 0.9, reason: 'Read the quotes.' } }]);
      return fake.complete(request, schema);
    },
  };
  const deps: LoopDeps = { ...fx.deps, provider: () => verifier };
  return { deps, calls: fake.calls };
}

/** A pricing file in notes/ (direct) and the loop's change of 30 to 25 dollars, citing `memoryIds`. */
const priceChange = async (memoryIds: string[]) => {
  const path = `notes/pricing-${++serial}.md`;
  const nodeId = await addFile(fx, path, BODY);
  const made = await withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
    createLoopImprovement(tx, fx.deps, agent, {
      nodeId,
      baseVersion: 1,
      title: 'Change the price to 25 dollars',
      why: 'A memory says 25 dollars',
      newBody: NEW_BODY,
      memoryIds,
      privateTo: null,
      edits: [
        {
          op: 'replace',
          find: 'The plan costs 30 dollars a month.',
          with: 'The plan costs 25 dollars a month.',
          memories: memoryIds,
        },
      ],
      detail: { kind: 'edit', editsApplied: 1 },
    }),
  );
  expect(made.status).toBe('deferred');
  return { path, id: made.improvementId };
};
const bodyOf = async (path: string) => (await getFile(fx.ctx, fx.asAdmin, { path })).body;
const quotesSent = (request: ModelRequest | undefined) =>
  [...(request?.messages[0]?.content ?? '').matchAll(/<quote>([\s\S]*?)<\/quote>/g)].map(
    (m) => m[1],
  );

describe('the change verifier reads the evidence behind a memory (C2)', () => {
  it("does not apply an agent's contradicted claim: its own words are not a quote", async () => {
    // The reviewer's probe: an agent saves the claim, the memory verifier finds it contradicted.
    const text = 'The plan costs 25 dollars a month.';
    const { memory } = await remember(fx.ctx, asAgent, { text, folder: 'clients/acme' });
    expect(
      await fx.one<{ tier: number; evidence: number }>(sql`
        select source_tier as tier,
               (select count(*)::int from memory_evidence where memory_id = ${memory.id}) as evidence
        from memories where id = ${memory.id}`),
    ).toEqual({ tier: 4, evidence: 0 });
    await fx.admin.execute(
      sql`update memories set verify_state = 'unsupported', verified_at = now() where id = ${memory.id}`,
    );
    const change = await priceChange([memory.id]);
    const { deps, calls } = readingVerifier();

    expect(await gateImprovement(deps, fx.kenso, change.id)).toBe('dropped');
    expect(await bodyOf(change.path)).toBe(BODY);
    expect(calls).toHaveLength(1);
    expect(quotesSent(calls[0])).toEqual([]);
    expect(calls[0]?.messages[0]?.content).toContain('(no quote)');
    // The memory's words reach the verifier only as context, which it does not count.
    expect(calls[0]?.messages[0]?.content).toContain(`<context>${text}</context>`);
  });

  it('applies a change whose memory has an evidence quote that states it', async () => {
    const id = await memoryAt('The plan is 25 dollars a month from today.', 3);
    const change = await priceChange([id]);
    const { deps, calls } = readingVerifier();
    expect(await gateImprovement(deps, fx.kenso, change.id)).toBe('applied');
    expect(await bodyOf(change.path)).toBe(NEW_BODY);
    // addMemory's quote: `quote <n>: <text>`. Only that, not the memory text, is a quote.
    expect(quotesSent(calls[0])).toEqual([
      expect.stringMatching(/^quote \d+: The plan is 25 dollars a month from today\.$/),
    ]);
  });

  it('gives no quote for an extracted memory whose evidence row is gone: its words are a model reading', async () => {
    const id = await memoryAt('The plan was moved to 25 dollars a month.', 3);
    await fx.admin.execute(sql`delete from memory_evidence where memory_id = ${id}`);
    const change = await priceChange([id]);
    const { deps, calls } = readingVerifier();
    expect(await gateImprovement(deps, fx.kenso, change.id)).toBe('dropped');
    expect(calls).toHaveLength(1);
    expect(quotesSent(calls[0])).toEqual([]);
  });

  it("takes a person's own save in the web app (tier 1, no evidence row) as its own quote", async () => {
    const text = 'The plan is 25 dollars a month now.';
    const { memory } = await remember(fx.ctx, fx.asA, { text, folder: 'clients/acme' });
    expect(
      await fx.one<{ tier: number }>(
        sql`select source_tier as tier from memories where id = ${memory.id}`,
      ),
    ).toEqual({ tier: 1 });
    const change = await priceChange([memory.id]);
    const { deps, calls } = readingVerifier();
    expect(await gateImprovement(deps, fx.kenso, change.id)).toBe('applied');
    expect(quotesSent(calls[0])).toEqual([text]);
  });

  /** An agent's tier 4 save (no evidence row) whose memory check ended at `state`. */
  const agentSave = async (text: string, state: string) => {
    const { memory } = await remember(fx.ctx, asAgent, { text, folder: 'clients/acme' });
    await fx.admin.execute(
      sql`update memories set verify_state = ${state}, verified_at = now() where id = ${memory.id}`,
    );
    expect(
      await fx.one<{ tier: number; evidence: number }>(sql`
        select source_tier as tier,
               (select count(*)::int from memory_evidence where memory_id = ${memory.id}) as evidence
        from memories where id = ${memory.id}`),
    ).toEqual({ tier: 4, evidence: 0 });
    return memory.id;
  };

  it("takes an agent's save the memory verifier found supported (no evidence row) as its own quote", async () => {
    const text = 'The plan moved to 25 dollars a month.';
    const id = await agentSave(text, 'supported');
    const change = await priceChange([id]);
    const { deps, calls } = readingVerifier();
    expect(await gateImprovement(deps, fx.kenso, change.id)).toBe('applied');
    expect(await bodyOf(change.path)).toBe(NEW_BODY);
    expect(quotesSent(calls[0])).toEqual([text]);
  });

  for (const state of ['waiting', 'no_evidence']) {
    it(`gives no quote for an agent's save whose check is ${state}`, async () => {
      const id = await agentSave(`The plan is now 25 dollars a month (${state}).`, state);
      const change = await priceChange([id]);
      const { deps, calls } = readingVerifier();
      expect(await gateImprovement(deps, fx.kenso, change.id)).toBe('dropped');
      expect(await bodyOf(change.path)).toBe(BODY);
      expect(calls).toHaveLength(1);
      expect(quotesSent(calls[0])).toEqual([]);
    });
  }
});

describe('the loop drafts only from memories it may trust (C2, I7)', () => {
  /** Memories of each kind the loop must not draft from, and of each kind it may. */
  const mixed = async (tag: string) => ({
    untrusted: [
      await memoryAt(`Untrusted web page says the plan is free (${tag}).`, 6),
      await memoryAt(`An agent says the plan is 20 dollars (${tag}).`, 4, 'waiting'),
      await memoryAt(`An agent says the plan is 22 dollars (${tag}).`, 4, 'capped'),
      await memoryAt(`An agent says the plan is 24 dollars (${tag}).`, 4, 'unsupported'),
    ],
    trusted: [
      await memoryAt(`The plan is 25 dollars a month (${tag}).`, 3),
      await memoryAt(`An agent says the plan is 25 dollars (${tag}).`, 4, 'supported'),
      await memoryAt(`An agent says the plan may be 25 dollars (${tag}).`, 4, 'no_evidence'),
      await memoryAt(`Someone said the plan is 25 dollars (${tag}).`, null), // no tier, no check
    ],
  });
  /** Whether each memory was looked at (targeted_at set), by id. */
  const targetedAt = async (ids: string[]) =>
    Object.fromEntries(
      (
        await fx.admin.execute<{ id: string; looked: boolean }>(sql`
          select id, targeted_at is not null as looked from memories
          where id = any (${`{${ids.join(',')}}`}::uuid[])`)
      ).map((row) => [row.id, row.looked]),
    );

  it('findTargets looks only at trusted memories, and at a waiting one once it is checked', async () => {
    const { untrusted, trusted } = await mixed('find');
    for (const id of [...untrusted, ...trusted]) await fx.index({ kind: 'memory', id });
    await findTargets(fx.deps, await fx.state());
    const looked = await targetedAt([...untrusted, ...trusted]);
    expect(untrusted.map((id) => looked[id])).toEqual([false, false, false, false]);
    expect(trusted.map((id) => looked[id])).toEqual([true, true, true, true]);

    // The waiting one is checked and found supported: the next tick looks at it.
    const waiting = untrusted[1] as string;
    await fx.admin.execute(
      sql`update memories set verify_state = 'supported' where id = ${waiting}`,
    );
    await findTargets(fx.deps, await fx.state());
    expect((await targetedAt([waiting]))[waiting]).toBe(true);
  });

  it('dueTargets offers no untrusted memory, so a tier 6 one cannot sink the trusted ones', async () => {
    const both = await addFile(fx, `due-a${++serial}/pricing.md`, BODY);
    const onlyUntrusted = await addFile(fx, `due-b${serial}/pricing.md`, BODY);
    const { untrusted, trusted } = await mixed('due');
    for (const id of [...untrusted, ...trusted]) await addTarget(fx, id, both);
    for (const id of untrusted) await addTarget(fx, id, onlyUntrusted, { daysAgo: 8 });

    const jobs = await withLoop(fx.deps.db, fx.kenso, async (tx) =>
      dueTargets(tx, fx.deps, await fx.state()),
    );
    const byNode = (nodeId: string) => jobs.filter((job) => job.nodeId === nodeId);
    expect(byNode(both).map((job) => [...job.memoryIds].sort())).toEqual([[...trusted].sort()]);
    expect(byNode(onlyUntrusted)).toEqual([]);
  });
});

describe('untrusted and contradicted memories make no file overdue (M10)', () => {
  /** A shared file whose review date passed yesterday, last reviewed 10 days ago. */
  const overdue = async () => {
    const nodeId = await addFile(fx, `clients/acme/check-${++serial}.md`, BODY);
    await fx.admin.execute(sql`
      insert into node_meta (node_id, workspace_id, review_by, reviewed_at, updated_by, updated_at)
      values (${nodeId}, ${fx.kenso}, (now() at time zone 'utc')::date - 1,
              now() - interval '10 days', ${fx.adminId}, now() - interval '40 days')`);
    return nodeId;
  };
  const reverifyJobs = (nodeId: string) =>
    fx.sent
      .map((job) => job.data as unknown as DraftJob)
      .filter((job) => job.kind === 'reverify' && job.nodeId === nodeId);
  const reviewedBy = async (nodeId: string) =>
    (
      await fx.one<{ reviewed_by: string | null }>(
        sql`select reviewed_by from node_meta where node_id = ${nodeId}`,
      )
    ).reviewed_by;

  it('renews a file whose only newer memories are tier 6 or unsupported, with no call', async () => {
    const quiet = await overdue();
    const checked = await overdue();
    const untrusted = [
      await memoryAt('Untrusted web page says renewal is in May.', 6),
      await memoryAt('An agent says renewal is in June.', 4, 'unsupported'),
    ];
    const trusted = await memoryAt('Acme renews in April.', 3);
    for (const id of untrusted) {
      await addTarget(fx, id, quiet, { state: 'considered', consideredVersion: 1 });
      await addTarget(fx, id, checked, { state: 'considered', consideredVersion: 1 });
    }
    await addTarget(fx, trusted, checked, { state: 'considered', consideredVersion: 1 });
    fx.sent.length = 0;

    await reverifyFiles(fx.deps, await fx.state());
    expect(reverifyJobs(quiet)).toEqual([]);
    expect(await reviewedBy(quiet)).toBe(await fx.agentId());
    expect(reverifyJobs(checked).map((job) => job.memoryIds)).toEqual([[trusted]]);
  });

  it('names no memory that waits for its check or is held at the cap', async () => {
    const quiet = await overdue();
    const checked = await overdue();
    const unchecked = [
      await memoryAt('An agent says renewal is in July.', 4, 'waiting'),
      await memoryAt('An agent says renewal is in August.', 4, 'capped'),
    ];
    const trusted = await memoryAt('Acme renews in March.', 4, 'supported');
    for (const id of unchecked) {
      await addTarget(fx, id, quiet, { state: 'considered', consideredVersion: 1 });
      await addTarget(fx, id, checked, { state: 'considered', consideredVersion: 1 });
    }
    await addTarget(fx, trusted, checked, { state: 'considered', consideredVersion: 1 });
    fx.sent.length = 0;

    await reverifyFiles(fx.deps, await fx.state());
    expect(reverifyJobs(quiet)).toEqual([]);
    expect(await reviewedBy(quiet)).toBe(await fx.agentId());
    expect(reverifyJobs(checked).map((job) => job.memoryIds)).toEqual([[trusted]]);
  });
});
