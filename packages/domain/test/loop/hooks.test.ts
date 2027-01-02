// The call sites in core's files. Durable: tasks 15, 19 and 21 fill the hook files, not these calls. Task 21 added the dismiss call.

import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { dismissImprovement } from '../../src/improvements/dismiss.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { getMemory } from '../../src/memories/get.ts';
import { remember } from '../../src/memories/remember.ts';
import { testCaller } from '../helpers.ts';
import { type Fixture, setup, storeProposal } from '../improvements/fixture.ts';

const hooks = vi.hoisted(() => ({
  calls: [] as string[],
  restricted: false,
  early: null as unknown,
  earlyDismiss: null as unknown,
  evidence: [] as unknown[],
}));
vi.mock('../../src/loop/hooks/private-accept.ts', () => ({
  acceptPrivate: async (
    _tx: unknown,
    _ctx: unknown,
    _caller: unknown,
    found: { improvement: { id: string } },
  ) => {
    hooks.calls.push(`acceptPrivate:${found.improvement.id}`);
    return hooks.early;
  },
  dismissPrivate: async (
    _tx: unknown,
    _ctx: unknown,
    _caller: unknown,
    found: { improvement: { id: string } },
  ) => {
    hooks.calls.push(`dismissPrivate:${found.improvement.id}`);
    return hooks.earlyDismiss;
  },
}));
vi.mock('../../src/loop/hooks/evidence-check.ts', async () => {
  const { DomainError } = await import('../../src/errors.ts');
  return {
    assertEvidenceAllowed: async (
      _tx: unknown,
      i: { id: string; nodeId: string; proposedBy: string },
    ) => {
      hooks.calls.push(`assertEvidenceAllowed:${i.id}:${i.nodeId}:${i.proposedBy}`);
      if (hooks.restricted) {
        throw new DomainError(
          'evidence_restricted',
          'A source of this proposal is no longer visible to everyone who can read the file',
        );
      }
    },
  };
});
vi.mock('../../src/loop/hooks/settle.ts', () => ({
  settleImprovement: async (_tx: unknown, id: string, outcome: string) => {
    hooks.calls.push(`settleImprovement:${id}:${outcome}`);
  },
}));
vi.mock('../../src/loop/hooks/evidence.ts', () => ({
  memoryEvidence: async (_tx: unknown, _ctx: unknown, workspaceId: string, memoryId: string) => {
    hooks.calls.push(`memoryEvidence:${workspaceId}:${memoryId}`);
    return hooks.evidence;
  },
}));

const PATH = 'clients/acme/overview.md';
let fx: Fixture;
let asB: Caller;
beforeAll(async () => {
  fx = await setup();
  await putFile(fx.ctx, fx.asA, {
    path: PATH,
    body: '# Acme\nRenewal is in March.',
    baseVersion: 0,
  });
  await fx.setPolicy('clients', 'review'); // the agent's writes below are proposals: say so
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', 'b@test', 'b@test', ${fx.kenso}) returning id`);
  const b = (row as { id: string }).id;
  await fx.admin.execute(
    sql`insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${b}, 'editor')`,
  );
  asB = testCaller({
    ...fx.asA,
    principalId: b,
    actsAs: b,
    displayName: 'b@test',
    email: 'b@test',
  });
});
afterAll(() => fx?.close());
beforeEach(() => {
  Object.assign(hooks, {
    calls: [],
    restricted: false,
    early: null,
    earlyDismiss: null,
    evidence: [],
  });
  fx.sent.length = 0;
});

const propose = async (body: string) => {
  const result = await storeProposal(fx.ctx, fx.asAgent, {
    path: PATH,
    body,
    baseVersion: await fx.currentVersion(PATH),
  });
  hooks.calls.length = 0;
  fx.sent.length = 0;
  return result.improvement.id;
};

it('accept asks the private hook first, checks the evidence before the version and settles after', async () => {
  const id = await propose('# Acme\nRenewal is in April.');
  const base = await fx.currentVersion(PATH);
  const result = await acceptImprovement(fx.ctx, fx.asA, { id });
  expect(hooks.calls).toEqual([
    `acceptPrivate:${id}`,
    `assertEvidenceAllowed:${id}:${await fx.nodeId(PATH)}:${fx.agentId}`,
    `settleImprovement:${id}:accepted`,
  ]);
  expect(result.file?.version).toBe(base + 1);
});

it('accept answers 409 evidence_restricted and writes nothing when the check refuses', async () => {
  const id = await propose('# Acme\nRenewal is in May.');
  const base = await fx.currentVersion(PATH);
  hooks.restricted = true;
  await expect(acceptImprovement(fx.ctx, fx.asA, { id })).rejects.toMatchObject({
    code: 'evidence_restricted',
    message: 'A source of this proposal is no longer visible to everyone who can read the file',
  });
  expect(await fx.currentVersion(PATH)).toBe(base);
  expect(await getImprovement(fx.ctx, fx.asA, { id })).toMatchObject({ status: 'pending' });
  expect(hooks.calls.some((call) => call.startsWith('settleImprovement'))).toBe(false);
  expect(fx.sent).toEqual([]);
});

it('accept returns what the private hook did, with no file, and runs nothing else', async () => {
  const id = await propose('# Acme\nRenewal is in June.');
  const base = await fx.currentVersion(PATH);
  const shared = { ...(await getImprovement(fx.ctx, fx.asA, { id })), status: 'pending' as const };
  hooks.early = shared;
  expect(await acceptImprovement(fx.ctx, fx.asA, { id })).toEqual({
    improvement: { ...shared, reviewers: [], reviewersFrom: null }, // core adds who decides
    file: null,
  });
  expect(hooks.calls).toEqual([`acceptPrivate:${id}`]);
  expect(await fx.currentVersion(PATH)).toBe(base);
  expect(fx.sent).toEqual([]);
});

it('someone who cannot see the improvement gets 404 before any hook runs', async () => {
  // As core's tests hide a folder (improvements/review-and-access.test.ts): restricted, with a
  // grant for a@test, so a@test's agent can still propose and b@test, with no grant, sees nothing.
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    select workspace_id, id, 'principal', ${fx.a}, 'edit' from nodes where path = 'clients/acme'`);
  await fx.admin.execute(sql`update nodes set access = 'restricted' where path = 'clients/acme'`);
  const id = await propose('# Acme\nRenewal is in July.');
  await expect(acceptImprovement(fx.ctx, asB, { id })).rejects.toMatchObject({ code: 'not_found' });
  expect(hooks.calls).toEqual([]);
  await fx.admin.execute(sql`update nodes set access = 'open' where path = 'clients/acme'`);
});

it('dismiss settles the memories of the proposal', async () => {
  const id = await propose('# Acme\nRenewal is in August.');
  await dismissImprovement(fx.ctx, fx.asA, { id });
  expect(hooks.calls).toEqual([`dismissPrivate:${id}`, `settleImprovement:${id}:dismissed`]);
});

it('dismiss returns what the private hook did, and settles nothing', async () => {
  const id = await propose('# Acme\nRenewal is in September.');
  const dismissed = {
    ...(await getImprovement(fx.ctx, fx.asA, { id })),
    status: 'dismissed' as const,
  };
  hooks.earlyDismiss = dismissed;
  expect(await dismissImprovement(fx.ctx, fx.asA, { id })).toEqual({
    ...dismissed,
    reviewers: [],
    reviewersFrom: null,
  });
  expect(hooks.calls).toEqual([`dismissPrivate:${id}`]);
  expect(await getImprovement(fx.ctx, fx.asA, { id })).toMatchObject({ status: 'pending' }); // core wrote nothing
});

it('a saved memory has no kind, and its evidence comes from the hook on GET only', async () => {
  const { memory } = await remember(fx.ctx, fx.asA, {
    text: 'Acme renews in April',
    folder: 'clients/acme',
  });
  expect([memory.kind, memory.evidence]).toEqual([null, []]);
  expect(hooks.calls).toEqual([]); // remember never reads the loop's tables
  const quote = {
    sourceId: memory.id,
    sourceKind: 'session',
    quote: 'we renew in April',
    at: memory.createdAt,
  };
  hooks.evidence = [quote];
  expect(await getMemory(fx.ctx, fx.asA, { id: memory.id })).toMatchObject({
    kind: null,
    evidence: [quote],
  });
  expect(hooks.calls).toEqual([`memoryEvidence:${fx.kenso}:${memory.id}`]);
});

it('someone who may not read a memory gets 404, and the evidence hook is never called for them', async () => {
  const { memory } = await remember(fx.ctx, fx.asA, { text: 'A private note about Acme' });
  expect(memory.visibility).toBe('private');
  hooks.evidence = [
    { sourceId: memory.id, sourceKind: 'session', quote: 'secret', at: memory.createdAt },
  ];
  await expect(getMemory(fx.ctx, asB, { id: memory.id })).rejects.toMatchObject({
    code: 'not_found',
  });
  expect(hooks.calls).toEqual([]);
});
