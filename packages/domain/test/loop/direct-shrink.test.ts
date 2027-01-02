import { randomUUID } from 'node:crypto';
import { improvements, withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { gateImprovement } from '../../src/loop/gate.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { applyDirect } from '../../src/loop/propose/direct.ts';
import { saveLoopMemory } from '../../src/loop/save.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';

// AMEM-103, the loop's shrink check. In a direct folder the loop's change is applied with no
// person looking, unless it removes most of the file (isLargeDeletion in files/guard.ts): then the
// apply refuses it, and the gate drops it as large_deletion before any verifier call (S-tier). The
// loop has no key, so nothing is counted or paused.

/** ASCII text of exactly `bytes` bytes. */
const text = (bytes: number) =>
  'Acme renews in April. '.repeat(Math.ceil(bytes / 22)).slice(0, bytes);

let fx: LoopFixture;

beforeAll(async () => {
  // The loop on, the one-brain agent, clients/acme (open), a@test and b@test editors, `fake`
  // calibrated as a verifier.
  fx = await loopFixture({ calibrated: true });
  await fx.admin.execute(sql`update nodes set write_policy = 'direct' where id = ${fx.folderId}`);
});
afterAll(() => fx?.close());

/** A file in clients/acme at version 1, written by a@test. Returns its node id. */
const file = async (name: string, body: string) => {
  const path = `clients/acme/${name}`;
  await putFile(fx.ctx, fx.asA, { path, body, baseVersion: 0 });
  return (
    await fx.one<{ id: string }>(
      sql`select id from nodes where path = ${path} and workspace_id = ${fx.kenso} and deleted_at is null`,
    )
  ).id;
};

/**
 * A pending loop improvement on a file at version 1, as createLoopImprovement leaves it right
 * before it calls applyDirect, except that the new body is stored as given, not redacted.
 */
const propose = (nodeId: string, newBody: string) =>
  withLoop(fx.deps.db, fx.kenso, async (tx, agent) => {
    const id = randomUUID();
    const enc = (column: string, value: string) =>
      encryptField(tx, fx.deps, fx.kenso, column, id, value);
    const [row] = await tx
      .insert(improvements)
      .values({
        id,
        workspaceId: fx.kenso,
        nodeId,
        baseVersion: 1,
        titleEnc: await enc('improvements.title_enc', 'Bring the Acme file up to date'),
        whyEnc: await enc('improvements.why_enc', '3 sessions since 3 November say April'),
        newBodyEnc: await enc('improvements.new_body_enc', newBody),
        citations: [],
        status: 'pending',
        proposedBy: agent,
        privateTo: null,
        sharedBy: null,
      })
      .returning({ id: improvements.id });
    return (row as { id: string }).id;
  });

/** Runs `run` with console.log captured: its result, and every line it logged. */
const logged = async <T>(run: () => Promise<T>) => {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => {
    lines.push(String(line));
  });
  try {
    return { result: await run(), lines };
  } finally {
    spy.mockRestore();
  }
};

/** The reason applyDirect logged when it skipped `id` ("Direct apply skipped"), or null. */
const skipReason = (lines: string[], id: string) =>
  lines
    .filter((line) => line.includes('"Direct apply skipped"'))
    .map((line) => JSON.parse(line) as { improvementId: string; reason: string })
    .find((entry) => entry.improvementId === id)?.reason ?? null;

/** applyDirect inside withLoop: whether it applied, the reason it logged, and every log line. */
const apply = async (id: string) => {
  const { result, lines } = await logged(() =>
    withLoop(fx.deps.db, fx.kenso, (tx, agent) => applyDirect(tx, fx.deps, agent, id)),
  );
  return { applied: result, reason: skipReason(lines, id), lines };
};

const statusOf = async (id: string) =>
  (await fx.one<{ status: string }>(sql`select status from improvements where id = ${id}`)).status;
const currentVersion = async (nodeId: string) =>
  Number(
    (await fx.one<{ v: number }>(sql`select current_version as v from nodes where id = ${nodeId}`))
      .v,
  );
const count = async (query: SQL) => (await fx.admin.execute(query)).length;

describe('applyDirect and a large deletion', () => {
  it('refuses a loop change that removes most of a file of 1,000 bytes or more: still pending, no version, no loop.apply, no key paused, and a log line without text', async () => {
    const nodeId = await file('s1.md', text(2_000));
    const id = await propose(nodeId, text(100));
    const { applied, reason, lines } = await apply(id);
    expect({ applied, reason }).toEqual({ applied: false, reason: 'large_deletion' });
    expect(lines.join('\n')).not.toContain('Acme renews'); // ids and a reason word, never text
    expect(await statusOf(id)).toBe('pending');
    expect(await currentVersion(nodeId)).toBe(1);
    expect(await count(sql`select id from file_versions where improvement_id = ${id}`)).toBe(0);
    expect(
      await count(
        sql`select id from audit_events where action = 'loop.apply' and resource_id = ${id}`,
      ),
    ).toBe(0);
    // The loop's agent has no key: nothing is counted toward a burst and nothing is paused.
    expect(
      await count(
        sql`select id from audit_events where workspace_id = ${fx.kenso} and action = 'key.pause'`,
      ),
    ).toBe(0);
    expect(await getFile(fx.ctx, fx.asA, { path: 'clients/acme/s1.md' })).toMatchObject({
      version: 1,
      body: text(2_000),
    });
  });

  it('draws the line where files/guard.ts does: under 20% kept of a file of 1,000 bytes or more is refused, anything else applies', async () => {
    const cases = [
      { name: 's2-399.md', before: 2_000, after: text(399), held: true },
      { name: 's2-400.md', before: 2_000, after: text(400), held: false }, // exactly 20% kept
      { name: 's2-1000.md', before: 1_000, after: text(10), held: true },
      { name: 's2-999.md', before: 999, after: text(10), held: false }, // a stub
      // By size, not by lines changed: every line rewritten, the length kept.
      { name: 's2-rewrite.md', before: 2_000, after: text(2_000).toUpperCase(), held: false },
    ];
    for (const c of cases) {
      const nodeId = await file(c.name, text(c.before));
      const { applied, reason } = await apply(await propose(nodeId, c.after));
      expect({ name: c.name, applied, reason }).toEqual({
        name: c.name,
        applied: !c.held,
        reason: c.held ? 'large_deletion' : null,
      });
      expect(await currentVersion(nodeId)).toBe(c.held ? 1 : 2);
    }
  });

  it('measures the bodies as stored, after redaction', async () => {
    // As proposed, 525 bytes: 26% of the file, no large deletion. The address is masked before
    // the body is stored, which leaves 32 bytes, 1.6% of the file: a large deletion.
    const address = ['a'.repeat(500), 'acme.com'].join('@'); // built at run time
    const proposed = `# Acme\nContact: ${address}`;
    expect(Buffer.byteLength(proposed)).toBe(525);
    const nodeId = await file('s3.md', text(2_000));
    const id = await propose(nodeId, proposed);
    const { applied, reason } = await apply(id);
    expect({ applied, reason }).toEqual({ applied: false, reason: 'large_deletion' });
    expect(await statusOf(id)).toBe('pending');
    expect(await currentVersion(nodeId)).toBe(1);
  });

  it('through the gate the change is dropped as large_deletion, with no verifier call', async () => {
    const nodeId = await file('s4.md', text(2_000));
    const sourceItemId = await fx.addSource('user: The Acme renewal moved to April.');
    const { memoryId } = await withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
      saveLoopMemory(tx, fx.deps, agent, {
        text: 'The Acme renewal moved to April.',
        kind: 'fact',
        folderNodeId: fx.folderId,
        ownerPrincipalId: null,
        sourceItemId,
        quote: 'The Acme renewal moved to April.',
      }),
    );
    const made = await withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
      createLoopImprovement(tx, fx.deps, agent, {
        nodeId,
        baseVersion: 1,
        title: 'Bring the Acme file up to date',
        why: '1 memory says April',
        newBody: text(100),
        memoryIds: [memoryId],
        privateTo: null,
      }),
    );
    expect(made.status).toBe('deferred');
    const calls = fx.provider.calls.length;
    const { result, lines } = await logged(() =>
      gateImprovement(fx.deps, fx.kenso, made.improvementId),
    );
    expect(result).toBe('dropped');
    expect(skipReason(lines, made.improvementId)).toBe('large_deletion');
    expect(fx.provider.calls).toHaveLength(calls);
    const row = await fx.one<{ status: string; drop_reason: string | null }>(
      sql`select status, drop_reason from improvements where id = ${made.improvementId}`,
    );
    expect({ ...row }).toEqual({ status: 'dropped', drop_reason: 'large_deletion' });
    expect(await currentVersion(nodeId)).toBe(1);
    expect(
      await count(
        sql`select id from audit_events where action = 'loop.drop' and resource_id = ${made.improvementId}`,
      ),
    ).toBe(1);
  });
});
