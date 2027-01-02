// D1's one-time job (S-tier task 06): every tick settles what waits, and nothing a person asked
// for. Each test makes its own top-level folder (addRestrictedFolder: review, admins only) so no
// test depends on the fixture's pinned folders.

import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { gateImprovement } from '../../src/loop/gate.ts';
import { mayApplyLegacy } from '../../src/loop/gates/legacy-apply.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { settleDeferred } from '../../src/loop/tick/settle-deferred.ts';
import { storeProposal } from '../improvements/fixture.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';
import { addFile, addMemory, addRestrictedFolder } from './propose-helpers.ts';

// What 08 and 71 will answer, switched per test. The private gate stays a skip here whatever
// task 08 has merged, so the test of a skipped row does not depend on it.
const flags = vi.hoisted(() => ({
  review: 'pending' as 'pending' | 'deferred',
  private: 'pending' as 'pending' | 'deferred',
}));
vi.mock('../../src/loop/gates/review.ts', () => ({ reviewFolderStatus: () => flags.review }));
vi.mock('../../src/loop/gates/private.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/loop/gates/private.ts')>()),
  privateStatus: () => flags.private,
  gatePrivate: vi.fn(async () => 'skipped'),
}));
// The gate as it is; one test has it throw for one row.
vi.mock('../../src/loop/gate.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/loop/gate.ts')>();
  return { ...real, gateImprovement: vi.fn(real.gateImprovement) };
});

const BODY = '# Pricing\nThe plan costs 30 dollars a month.\n';
const NEW_BODY = '# Pricing\nThe plan costs 25 dollars a month.\n';
const yes = { answer: { supported: true, confidence: 0.9, reason: 'quoted' } };

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
});
afterAll(() => fx?.close());
beforeEach(() => {
  flags.review = 'pending';
  flags.private = 'pending';
});

let serial = 0;
/** A new top-level folder set to review, and a file in it at version 1 written by the admin. */
const place = async () => {
  const name = `legal-${++serial}`;
  const folderId = await addRestrictedFolder(fx, name);
  const path = `${name}/pricing.md`;
  const nodeId = await addFile(fx, path, BODY, fx.asAdmin);
  return { folderId, path, nodeId };
};
const setPolicy = (folderId: string, policy: 'review' | 'direct') =>
  fx.sql`update nodes set write_policy = ${policy} where id = ${folderId}`;
/**
 * Moves a row's created_at three minutes back. settleDeferred leaves a row younger than two
 * minutes that no gate has stamped to the gate its writer runs, so each helper below ages its row.
 * Every row moves by the same amount: their order stays as made.
 */
const aged = async (id: string) => {
  await fx.sql`update improvements set created_at = created_at - interval '3 minutes' where id = ${id}`;
  return id;
};
/** What a person's MCP client wrote, stored before DEV-32642: reviewed, not an ask. */
const mcpWrite = async (path: string, body = NEW_BODY, baseVersion = 1) => {
  const out = await storeProposal(
    fx.ctx,
    { ...fx.asAdmin, via: 'mcp' },
    { path, body, baseVersion },
  );
  return aged(out.improvement.id);
};
/** A person's own ask (once PUT files with propose: true) on a file in a direct folder. */
const personAsk = async (path: string) => {
  const out = await storeProposal(fx.ctx, fx.asAdmin, {
    path,
    body: NEW_BODY,
    baseVersion: 1,
    propose: true,
  });
  return aged(out.improvement.id);
};
/** A loop proposal on the file, citing one memory of its folder (or one private to privateTo). */
const loopProposal = async (nodeId: string, folderId: string, privateTo: string | null = null) => {
  const memoryId = await addMemory(fx, `The plan now costs 25 dollars a month (${++serial}).`, {
    folderId: privateTo ? null : folderId,
    ...(privateTo ? { owner: privateTo } : {}),
  });
  const made = await withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
    createLoopImprovement(tx, fx.deps, agent, {
      nodeId,
      baseVersion: 1,
      title: 'Change the price to 25 dollars',
      why: '1 memory says 25 dollars',
      newBody: NEW_BODY,
      memoryIds: [memoryId],
      privateTo,
      edits: [
        {
          op: 'replace',
          find: 'The plan costs 30 dollars a month.',
          with: 'The plan costs 25 dollars a month.',
          memories: [memoryId],
        },
      ],
      detail: { kind: 'edit', editsApplied: 1 },
    }),
  );
  return aged(made.improvementId);
};
const row = (id: string) =>
  fx.one<{
    status: string;
    drop_reason: string | null;
    decided_by: string | null;
    applied_version: number | null;
    gated_at: Date | null;
  }>(sql`
    select status, drop_reason, decided_by, applied_version, gated_at from improvements where id = ${id}`);
const fileOf = async (path: string) => {
  const read = await getFile(fx.ctx, fx.asAdmin, { path });
  return { version: read.version, body: read.body };
};
const actions = async (id: string) =>
  (
    await fx.admin.execute<{ action: string }>(sql`
      select action from audit_events where resource_id = ${id} order by seq`)
  ).map((event) => event.action);
const settle = async (settlePerTick?: number) =>
  settleDeferred(
    settlePerTick === undefined
      ? fx.deps
      : {
          ...fx.deps,
          env: {
            ...fx.deps.env,
            LOOP_THRESHOLDS: { ...fx.deps.env.LOOP_THRESHOLDS, settlePerTick },
          },
        },
    await fx.state(),
  );

describe('mayApplyLegacy', () => {
  it('lets through a pending write the loop did not make, where no folder is review', async () => {
    const at = await place();
    const id = await mcpWrite(at.path);
    // The ask is on another file: a second pending proposal of the same person on the same file
    // would supersede the first (improvements/propose.ts).
    const other = await place();
    await setPolicy(other.folderId, 'direct');
    const ask = await personAsk(other.path);
    const hook = (improvementId: string) =>
      withLoop(fx.deps.db, fx.kenso, (tx) => mayApplyLegacy(tx, fx.deps, improvementId));
    expect(await hook(id)).toBe(false); // the folder is review: the admin's choice
    await setPolicy(at.folderId, 'direct');
    expect(await hook(id)).toBe(true);
    await setPolicy(at.folderId, 'review'); // so no later test's settle() picks this row up
    expect(await hook(ask)).toBe(false); // a person's ask
    expect(await hook('not-an-id')).toBe(false);
    // applyGated never asks the hook about the loop's own proposal (direct.ts: proposedById === agentId).
  });

  it("lets through an AI client's write to a skill that waits deferred, until a folder above is review", async () => {
    const top = `tools-${++serial}`; // a new top-level folder with no policy
    const skillMd = (line: string) =>
      `---\nname: renewals\ndescription: Use when a contract renews.\nlicense: MIT\n---\n# Renewals\n${line}\n`;
    await addFile(fx, `${top}/renewals/SKILL.md`, skillMd('Call first.'), fx.asAdmin); // a person's write
    const id = await mcpWrite(`${top}/renewals/SKILL.md`, skillMd('Email first.'));
    expect(
      await fx.one<{ status: string; deferred_reason: string | null }>(sql`
        select status, deferred_reason from improvements where id = ${id}`),
    ).toEqual({ status: 'deferred', deferred_reason: 'skill' });
    const hook = () => withLoop(fx.deps.db, fx.kenso, (tx) => mayApplyLegacy(tx, fx.deps, id));
    expect(await hook()).toBe(true);
    await fx.sql`update nodes set write_policy = 'review' where path = ${top}`;
    expect(await hook()).toBe(false); // the admin's choice; settleDeferred no longer selects it either
    expect(await settle()).toBe(0);
    expect((await row(id)).gated_at).toBeNull();
    await fx.sql`update improvements set status = 'superseded' where id = ${id}`; // nothing left for a later settle()
  });
});

describe('settleDeferred', () => {
  it("applies a person's MCP write that waited in a folder that is now direct, with no model call", async () => {
    const at = await place();
    const id = await mcpWrite(at.path);
    await setPolicy(at.folderId, 'direct');
    const calls = fx.provider.calls.length;
    expect(await settle()).toBe(1);
    expect(await row(id)).toMatchObject({
      status: 'accepted',
      decided_by: await fx.agentId(),
      applied_version: 2,
    });
    expect(await fileOf(at.path)).toEqual({ version: 2, body: NEW_BODY });
    expect(fx.provider.calls).toHaveLength(calls);
    expect(await actions(id)).toContain('loop.apply');
    // The new version's chunk job was queued.
    const version = await fx.one<{ id: string }>(sql`
      select id from file_versions where improvement_id = ${id}`);
    expect(fx.sent).toContainEqual(
      expect.objectContaining({
        name: 'chunk',
        data: expect.objectContaining({ ownerId: version.id }),
      }),
    );
    expect(await settle()).toBe(0); // settled once: no longer selected
  });

  it('drops one whose file moved on, with reason moved', async () => {
    const at = await place();
    const id = await mcpWrite(at.path);
    await putFile(fx.ctx, fx.asAdmin, { path: at.path, body: `${BODY}More.\n`, baseVersion: 1 });
    await setPolicy(at.folderId, 'direct');
    expect(await settle()).toBe(1);
    expect(await row(id)).toMatchObject({
      status: 'dropped',
      drop_reason: 'moved',
      applied_version: null,
    });
    expect((await fileOf(at.path)).version).toBe(2);
    expect(await actions(id)).toContain('loop.drop');
  });

  it("never selects a person's ask, nor a write in a folder an admin set to review", async () => {
    const at = await place();
    const inReview = await mcpWrite(at.path);
    const other = await place();
    await setPolicy(other.folderId, 'direct');
    const ask = await personAsk(other.path);
    expect(await settle()).toBe(0);
    for (const id of [inReview, ask]) {
      expect(await row(id)).toMatchObject({ status: 'pending', gated_at: null });
    }
    // Called directly, the gate still leaves both alone.
    expect(await gateImprovement(fx.deps, fx.kenso, inReview)).toBe('skipped');
    expect(await gateImprovement(fx.deps, fx.kenso, ask)).toBe('skipped');
    expect((await row(inReview)).status).toBe('pending');
    expect((await row(ask)).status).toBe('pending');
  });

  it("gates the loop's old pending proposal through the verifier once its folder is direct", async () => {
    const at = await place();
    const id = await loopProposal(at.nodeId, at.folderId);
    expect((await row(id)).status).toBe('pending'); // made in a review folder
    expect(await settle()).toBe(0); // review, and reviewFolderStatus() still answers pending
    expect((await row(id)).gated_at).toBeNull();
    await setPolicy(at.folderId, 'direct');
    fx.provider.script([yes]);
    const calls = fx.provider.calls.length;
    expect(await settle()).toBe(1);
    expect(fx.provider.calls).toHaveLength(calls + 1); // one verifier call
    expect(await row(id)).toMatchObject({ status: 'accepted', applied_version: 2 });
    expect(await actions(id)).toEqual(expect.arrayContaining(['loop.apply', 'loop.verify']));
  });

  it("takes the loop's proposal in a review folder once reviewFolderStatus() answers deferred", async () => {
    const at = await place();
    const id = await loopProposal(at.nodeId, at.folderId);
    flags.review = 'deferred'; // task 71
    fx.provider.script([yes]);
    expect(await settle()).toBe(1);
    expect(await row(id)).toMatchObject({ status: 'accepted', applied_version: 2 });
  });

  it('stamps a selected row its gate skips, so it goes to the back of the line', async () => {
    // A's file in notes/ (no policy, readable by A), and a proposal from A's private memory:
    // createLoopImprovement refuses a memory that may not feed the file (feedAllowed, create.ts).
    const path = `notes/private-${++serial}.md`;
    const nodeId = await addFile(fx, path, BODY);
    const id = await loopProposal(nodeId, '', fx.a); // private: pending until task 08
    expect((await row(id)).status).toBe('pending');
    expect(await settle()).toBe(0);
    expect((await row(id)).gated_at).toBeNull(); // not selected while privateStatus() is pending
    flags.private = 'deferred';
    expect(await settle()).toBe(0); // selected; the private gate (mocked) skips it
    expect(await row(id)).toMatchObject({ status: 'pending' });
    expect((await row(id)).gated_at).not.toBeNull();
    // The test's flags go back to pending: the row is no longer selected.
  });

  it('takes at most settlePerTick rows a tick, the never-gated first', async () => {
    const first = await place();
    const second = await place();
    const a = await mcpWrite(first.path);
    const b = await mcpWrite(second.path);
    await setPolicy(first.folderId, 'direct');
    await setPolicy(second.folderId, 'direct');
    expect(await settle(1)).toBe(1);
    expect((await row(a)).status).toBe('accepted'); // older, never gated
    expect((await row(b)).status).toBe('pending');
    expect(await settle(1)).toBe(1);
    expect((await row(b)).status).toBe('accepted');
  });

  it('settles the deferred rows a batch left, settlePerTick a tick (04 gates no batch result inline)', async () => {
    // createLoopImprovement in a direct folder makes what applyDraft leaves for a batch result:
    // deferred, deferred_reason gate, gated_at null.
    const ids: string[] = [];
    for (let n = 0; n < 3; n += 1) {
      const at = await place();
      await setPolicy(at.folderId, 'direct');
      ids.push(await loopProposal(at.nodeId, at.folderId));
    }
    for (const id of ids) {
      expect(await row(id)).toMatchObject({ status: 'deferred', gated_at: null });
    }
    fx.provider.script([yes, yes, yes]);
    const calls = fx.provider.calls.length;
    expect(await settle(2)).toBe(2);
    expect(fx.provider.calls).toHaveLength(calls + 2); // one verifier call per row, no more
    expect((await row(ids[2] as string)).status).toBe('deferred');
    expect(await settle(2)).toBe(1);
    for (const id of ids) {
      expect(await row(id)).toMatchObject({ status: 'accepted', applied_version: 2 });
    }
  });

  it('goes on past a row whose gate throws, and settles it on a later tick', async () => {
    const first = await place();
    const second = await place();
    const a = await mcpWrite(first.path);
    const b = await mcpWrite(second.path);
    await setPolicy(first.folderId, 'direct');
    await setPolicy(second.folderId, 'direct');
    vi.mocked(gateImprovement).mockRejectedValueOnce(new Error('boom')); // the first row's gate
    expect(await settle()).toBe(1);
    expect((await row(a)).status).toBe('pending'); // logged by name; stamped, so it waits its turn
    expect((await row(a)).gated_at).not.toBeNull();
    expect((await row(b)).status).toBe('accepted');
    expect(await settle()).toBe(1);
    expect((await row(a)).status).toBe('accepted');
  });

  it('leaves a row made just now to the gate its writer runs, unless a gate stamped it', async () => {
    // In direct mode applyDraft saves the row, then gates it at once: a tick that ran meanwhile
    // would pay a second verifier call for it.
    const at = await place();
    const id = await mcpWrite(at.path);
    await fx.sql`update improvements set created_at = now() where id = ${id}`; // made just now
    await setPolicy(at.folderId, 'direct');
    expect(await settle()).toBe(0);
    expect(await row(id)).toMatchObject({ status: 'pending', gated_at: null });
    // A gate that answered wait stamped it (deferImprovement): the tick takes it.
    await fx.sql`update improvements set gated_at = now() where id = ${id}`;
    expect(await settle()).toBe(1);
    expect((await row(id)).status).toBe('accepted');
  });

  it('starts no row once its time budget is spent, and the rows it never reached keep their place', async () => {
    const places = [await place(), await place(), await place()];
    const ids: string[] = [];
    for (const at of places) ids.push(await mcpWrite(at.path));
    for (const at of places) await setPolicy(at.folderId, 'direct');
    // A slow verifier: each gate takes 50 ms, the budget is 20 ms.
    const gate = vi.mocked(gateImprovement);
    const real = gate.getMockImplementation();
    if (!real) throw new Error('expected the real gate');
    gate.mockImplementation(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return real(...args);
    });
    try {
      expect(await settleDeferred(fx.deps, await fx.state(), 20)).toBe(1); // the first row always goes
    } finally {
      gate.mockImplementation(real);
    }
    expect((await row(ids[0] as string)).status).toBe('accepted');
    for (const id of ids.slice(1)) {
      expect(await row(id)).toMatchObject({ status: 'pending', gated_at: null }); // never stamped
    }
    expect(await settle()).toBe(2); // the next tick takes them first
    for (const id of ids) expect((await row(id)).status).toBe('accepted');
  });
});
