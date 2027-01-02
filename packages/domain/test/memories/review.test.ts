// Accept and reject (web 14), on the loop fixture with the loop off: clients/acme is open, a@test
// and b@test are editors. Reject runs the person's forget, so the forgotten vector is kept.
import { randomUUID } from 'node:crypto';
import { type Caller, withPrincipal } from '@onebrain/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { decryptField } from '../../src/crypto/index.ts';
import { getMemory } from '../../src/memories/get.ts';
import { remember } from '../../src/memories/remember.ts';
import { acceptMemory, REJECT_REASON, rejectMemory } from '../../src/memories/review.ts';
import { confidenceOf } from '../../src/salience/confidence.ts';
import { loadFactors } from '../../src/salience/factors.ts';
import { testCaller } from '../helpers.ts';
import { type LoopFixture, loopFixture, recordingDb } from '../loop/helpers.ts';

type Refusal = { code: string; message: string; extra: Record<string, unknown> };

let fx: LoopFixture;
let asViewer: Caller; // a viewer of kenso: reads clients/acme, changes nothing
let asAgent: Caller; // an agent of a@test
let asAViaMcp: Caller; // a@test through an AI client

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  const [viewer] = await fx.sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', 'v@test', 'v@test', ${fx.kenso}) returning id`;
  await fx.sql`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${fx.kenso}, ${viewer?.id}, 'viewer')`;
  asViewer = testCaller({
    principalId: viewer?.id as string,
    actsAs: viewer?.id as string,
    displayName: 'v@test',
    email: 'v@test',
    workspaceId: fx.kenso,
    workspaceSlug: 'kenso',
    role: 'viewer',
  });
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
  asAViaMcp = { ...fx.asA, via: 'mcp' };
}, 60_000);
afterAll(() => fx?.close());
beforeEach(() => {
  fx.sent.length = 0;
});

/** A memory a@test saved in clients/acme (or privately), with its chunk and vector. */
async function saved(text: string, options: { private?: boolean } = {}): Promise<string> {
  const { memory } = await remember(
    fx.ctx,
    fx.asA,
    options.private ? { text } : { text, folder: 'clients/acme' },
  );
  await fx.index({ kind: 'memory', id: memory.id });
  fx.sent.length = 0;
  return memory.id;
}

const row = async (id: string) =>
  (await fx.sql`select status, decided_by, decided_at, valid_to from memories where id = ${id}`)[0];
const kept = async (id: string) =>
  (
    await fx.sql`select model_id from forgotten_memories where memory_id = ${id} order by model_id`
  ).map((found) => found.model_id as string);
const chunkJobs = (id: string) =>
  fx.sent.filter((job) => job.name === 'chunk' && job.data.ownerId === id);

/** How the call failed, as the API answers it, with the typed value replaced. */
const refusal = async (promise: Promise<unknown>, typed: string): Promise<Refusal> => {
  try {
    await promise;
  } catch (error) {
    const { code, message, extra } = error as Refusal;
    return JSON.parse(JSON.stringify({ code, message, extra }).replaceAll(typed, '<typed>'));
  }
  throw new Error('Expected the call to fail');
};

describe('acceptMemory', () => {
  it('accepts an unreviewed memory: who and when, and no chunk job', async () => {
    const id = await saved('Acme renews in April');
    const memory = await acceptMemory(fx.ctx, fx.asA, { id });
    expect(memory).toMatchObject({
      id,
      status: 'accepted',
      validTo: null,
      decidedBy: { id: fx.a },
      decidedAt: expect.any(String),
    });
    expect(chunkJobs(id)).toEqual([]);
    expect(await getMemory(fx.ctx, fx.asB, { id })).toMatchObject({
      status: 'accepted',
      decidedBy: { id: fx.a },
      decidedAt: memory.decidedAt,
    });
  });

  it('refuses a memory that is not unreviewed', async () => {
    const id = await saved('Acme pays net 30');
    await acceptMemory(fx.ctx, fx.asA, { id });
    await expect(acceptMemory(fx.ctx, fx.asB, { id })).rejects.toMatchObject({
      code: 'invalid_request',
      message: 'The memory is already accepted',
    });
    expect((await row(id))?.decided_by).toBe(fx.a);
  });

  it('a viewer is refused, and nothing changes', async () => {
    const id = await saved('Acme has two offices');
    await expect(acceptMemory(fx.ctx, asViewer, { id })).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(await row(id)).toMatchObject({ status: 'unreviewed', decided_by: null });
  });

  it('a memory the caller cannot see answers as one that does not exist', async () => {
    const id = await saved('I prefer short replies', { private: true });
    const random = randomUUID();
    const missing = await refusal(acceptMemory(fx.ctx, fx.asB, { id: random }), random);
    expect(missing.code).toBe('not_found');
    expect(await refusal(acceptMemory(fx.ctx, fx.asB, { id }), id)).toEqual(missing);
    expect(await refusal(acceptMemory(fx.ctx, fx.asB, { id: 'not-an-id' }), 'not-an-id')).toEqual(
      missing,
    );
    expect((await row(id))?.status).toBe('unreviewed');
  });

  it('an agent and an AI client are refused before any lookup', async () => {
    const id = await saved('Acme likes Tuesday calls');
    for (const caller of [asAgent, asAViaMcp]) {
      const there = await refusal(acceptMemory(fx.ctx, caller, { id }), id);
      expect(there).toMatchObject({
        code: 'forbidden',
        message:
          'Only a person can accept or reject a memory, in the app or the CLI, not an AI client',
      });
      const other = randomUUID();
      expect(await refusal(acceptMemory(fx.ctx, caller, { id: other }), other)).toEqual(there);
    }
    expect((await row(id))?.status).toBe('unreviewed');
  });

  it('takes the memory row lock only, and records its event last', async () => {
    const id = await saved('Acme signs in May');
    const { db, statements } = recordingDb(fx.ctx.db);
    await acceptMemory({ ...fx.ctx, db }, fx.asA, { id });
    const locks = statements.filter((s) =>
      /for update|for share|pg_advisory|agent_keys/.test(s.sql),
    );
    expect(locks).toHaveLength(1);
    expect(locks[0]?.sql).toMatch(/from memories m .* for update of m/);
    expect(statements.at(-1)?.sql).toBe('insert into audit_events');
  });

  it("lifts an agent's unsupported memory to the person's own tier and drops the cap (task 112)", async () => {
    const trust = async (id: string) =>
      (
        await fx.sql`
          select source_tier, verify_state, verifier_confidence from memories where id = ${id}`
      )[0];
    const confidence = async (id: string) => {
      const factors = await withPrincipal(fx.ctx.db, fx.asA, (tx) =>
        loadFactors(tx, [{ kind: 'memory', id }]),
      );
      const found = factors.get(`memory:${id}`);
      if (!found) throw new Error(`no factors for ${id}`);
      return confidenceOf(found, new Date()).value;
    };
    const agentSaid = async (text: string) => {
      const { memory } = await remember(fx.ctx, asAgent, { text, folder: 'clients/acme' });
      await fx.sql`
        update memories set verify_state = 'unsupported', verifier_confidence = 0.9,
                            verified_at = now()
         where id = ${memory.id}`;
      return memory.id;
    };
    // In the web app a person is tier 1: accepted, the memory is trusted and nothing caps it.
    const id = await agentSaid('Initech renews in June.');
    expect(await confidence(id)).toBeLessThanOrEqual(0.3);
    const accepted = await acceptMemory(fx.ctx, fx.asA, { id });
    expect(accepted).toMatchObject({ status: 'accepted', sourceTier: 1 });
    expect(await trust(id)).toEqual({
      source_tier: 1,
      verify_state: null,
      verifier_confidence: null,
    });
    expect(await confidence(id)).toBeGreaterThan(0.6);
    // Through the CLI a person's save is tier 4, as an agent's: the accept lifts nothing.
    const cli = await agentSaid('Initrode renews in June.');
    await acceptMemory(fx.ctx, { ...fx.asA, via: 'cli' }, { id: cli });
    expect(await trust(cli)).toEqual({
      source_tier: 4,
      verify_state: 'unsupported',
      verifier_confidence: 0.9,
    });
    // Never weaker: a tier 2 memory accepted through the CLI stays 2.
    const strong = await saved('Initrade renews in June.');
    await fx.sql`update memories set source_tier = 2 where id = ${strong}`;
    await acceptMemory(fx.ctx, { ...fx.asA, via: 'cli' }, { id: strong });
    expect((await trust(strong))?.source_tier).toBe(2);
    // Already tier 1 but still capped (an older lift left the check): the web accept clears it.
    const lifted = await agentSaid('Initrade signs in June.');
    await fx.sql`update memories set source_tier = 1 where id = ${lifted}`;
    expect(await confidence(lifted)).toBeLessThanOrEqual(0.3);
    await acceptMemory(fx.ctx, fx.asA, { id: lifted });
    expect(await trust(lifted)).toEqual({
      source_tier: 1,
      verify_state: null,
      verifier_confidence: null,
    });
    expect(await confidence(lifted)).toBeGreaterThan(0.6);
  });
});

describe('rejectMemory', () => {
  it('retires through forget, keeps the vector, stores the reason, then records rejected', async () => {
    const id = await saved('Acme wants a discount');
    const memory = await rejectMemory(fx.ctx, fx.asA, { id, reason: 'Acme never asked for one' });
    expect(memory).toMatchObject({
      id,
      status: 'rejected',
      validTo: expect.any(String),
      decidedBy: { id: fx.a },
      decidedAt: expect.any(String),
    });
    expect(await kept(id)).toEqual(['fake']);
    expect(chunkJobs(id)).toHaveLength(1);
    const events = await fx.sql`
      select action from audit_events where resource_id = ${id} order by seq`;
    expect(events.map((event) => event.action).slice(-2)).toEqual([
      'memory.forget',
      'memory.reject',
    ]);
    expect(
      await fx.sql`select 1 from source_items where external_ref = ${`forget:${id}`}`,
    ).toHaveLength(1);
  });

  it('stores the default reason when none is given, for a private memory too', async () => {
    const id = await saved('I like long meetings', { private: true });
    expect(await rejectMemory(fx.ctx, fx.asA, { id })).toMatchObject({ status: 'rejected' });
    const [source] = await fx.sql`
      select id, content_enc from source_items where external_ref = ${`forget:${id}`}`;
    const text = await fx.admin.transaction((tx) =>
      decryptField(
        tx,
        fx.ctx,
        fx.kenso,
        'source_items.content_enc',
        source?.id,
        source?.content_enc,
      ),
    );
    expect(text).toBe(REJECT_REASON);
    expect(await kept(id)).toEqual(['fake']);
  });

  it('rejects an accepted memory; after that both are refused', async () => {
    const id = await saved('Acme has a new CFO');
    await acceptMemory(fx.ctx, fx.asA, { id });
    expect(await rejectMemory(fx.ctx, fx.asB, { id })).toMatchObject({
      status: 'rejected',
      decidedBy: { id: fx.b },
    });
    await expect(acceptMemory(fx.ctx, fx.asA, { id })).rejects.toMatchObject({
      code: 'invalid_request',
      message: 'The memory is already rejected',
    });
    await expect(rejectMemory(fx.ctx, fx.asA, { id })).rejects.toMatchObject({
      code: 'invalid_request',
      message: 'The memory is already rejected',
    });
  });

  it('refuses as accept does, and retires and keeps nothing', async () => {
    const shared = await saved('Acme moved to Berlin');
    const mine = await saved('I start at nine', { private: true });
    await expect(rejectMemory(fx.ctx, asViewer, { id: shared })).rejects.toMatchObject({
      code: 'forbidden',
    });
    const random = randomUUID();
    const missing = await refusal(rejectMemory(fx.ctx, fx.asB, { id: random }), random);
    expect(missing.code).toBe('not_found');
    expect(await refusal(rejectMemory(fx.ctx, fx.asB, { id: mine }), mine)).toEqual(missing);
    for (const caller of [asAgent, asAViaMcp]) {
      await expect(rejectMemory(fx.ctx, caller, { id: shared })).rejects.toMatchObject({
        code: 'forbidden',
      });
    }
    for (const id of [shared, mine]) {
      expect(await row(id)).toMatchObject({
        status: 'unreviewed',
        valid_to: null,
        decided_by: null,
      });
      expect(await kept(id)).toEqual([]);
    }
  });

  it("takes forget's one row lock, then the row again through its update, and records its event last", async () => {
    const id = await saved('Acme uses Slack');
    const { db, statements } = recordingDb(fx.ctx.db);
    await rejectMemory({ ...fx.ctx, db }, fx.asA, { id });
    const texts = statements.map((s) => s.sql);
    expect(texts.filter((text) => /pg_advisory|agent_keys/.test(text))).toEqual([]);
    const locks = texts.filter((text) => /for update|for share/.test(text));
    expect(locks).toHaveLength(1);
    expect(locks[0]).toMatch(/from memories m .* for update of m/);
    const forgotEvent = texts.indexOf('insert into audit_events');
    const rejected = texts.findIndex((text) => /set status = 'rejected'/.test(text));
    expect(forgotEvent).toBeGreaterThan(-1);
    expect(rejected).toBeGreaterThan(forgotEvent);
    expect(texts.at(-1)).toBe('insert into audit_events');
  });
});
