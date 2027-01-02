import { withLoop, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { putFile } from '../../src/files/put.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { editEvidence, MAX_EDIT_QUOTES } from '../../src/loop/hooks/edit-evidence.ts';
import { runDraft } from '../../src/loop/propose/draft.ts';
import { addEvidence } from '../../src/loop/save.ts';
import { settleProposals } from '../../src/loop/tick/lifecycle.ts';
import type { DraftJob } from '../../src/types.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';
import { addFile, addMemory, addRestrictedFolder, addTarget } from './propose-helpers.ts';

// The private proposal here is one made before S-tier task 08: created pending on a shared file,
// for its owner to share. The loop now creates it deferred and drops it there (private-fold.test.ts).
vi.mock('../../src/loop/gates/private.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/loop/gates/private.ts')>()),
  privateStatus: () => 'pending',
}));

const BODY = '# Acme\nRenewal is in March.\n\n## Notes\nNothing yet.\n';
const APRIL = { op: 'replace', find: 'Renewal is in March.', with: 'Renewal is in April.' };
const NOTE = { op: 'insert', afterHeading: '## Notes', text: 'Acme confirmed April.' };

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
});
afterAll(() => fx?.close());

/**
 * A file with three memories waiting on it, a draft of two edits (memories 1 and 3, memory 2), and
 * the proposal it made. A shared one is gated in its review folder like anywhere else (S-tier D1):
 * the verifier supports it and it is applied. With `waits`, the verifier gives no answer and the
 * proposal is set back to pending by hand, as one made before S-tier task 71 waits.
 */
async function proposal(
  name: string,
  opts: {
    path?: string;
    folderId?: string | null;
    owner?: string;
    as?: LoopFixture['asA'];
    waits?: boolean;
  } = {},
) {
  const path = opts.path ?? `clients/acme/${name}.md`;
  const nodeId = await addFile(fx, path, BODY, opts.as ?? fx.asA);
  const texts = [
    `${name}: moved to April`,
    `${name}: Acme confirmed April`,
    `${name}: renews in April`,
  ];
  const memoryIds: string[] = [];
  for (const text of texts) {
    const id = await addMemory(fx, text, { folderId: opts.folderId, owner: opts.owner });
    await addTarget(fx, id, nodeId);
    memoryIds.push(id);
  }
  const job: DraftJob = {
    workspaceId: fx.kenso,
    kind: 'edit',
    nodeId,
    privateTo: opts.owner ?? null,
    memoryIds,
  };
  fx.provider.script([
    {
      answer: {
        change: true,
        title: 'Change the renewal month to April',
        why: 'The sessions say April.',
        edits: [
          { ...APRIL, memories: [1, 3] },
          { ...NOTE, memories: [2] },
        ],
      },
    },
    ...(opts.waits ? [] : [{ answer: { supported: true, confidence: 0.9, reason: 'quoted' } }]),
  ]);
  await runDraft(fx.deps, job);
  const row = await fx.one<
    { id: string; status: string; applied_version: number | null } | undefined
  >(sql`
    select id, status, applied_version from improvements
    where node_id = ${nodeId} and status in ('pending', 'deferred', 'accepted')`);
  if (!row) throw new Error(`${name}: the draft made no proposal`);
  if (opts.waits) {
    expect(row.status).toBe('deferred');
    await fx.admin.execute(sql`
      update improvements set status = 'pending', deferred_reason = null where id = ${row.id}`);
  } else if (opts.owner) {
    expect(row.status).toBe('pending'); // made before S-tier task 08: see the mock above
  } else {
    expect([row.status, row.applied_version]).toEqual(['accepted', 2]);
  }
  return { id: row.id, path, nodeId, memoryIds, texts };
}

describe('the quotes beside each edit', () => {
  it('gives a reader of the memories every edit with the quotes of the memories it names', async () => {
    const p = await proposal('shared');
    const detail = await getImprovement(fx.ctx, fx.asA, { id: p.id });
    expect(detail.edits).toHaveLength(2);
    const [first, second] = detail.edits ?? [];
    expect(first).toMatchObject(APRIL);
    expect(second).toMatchObject(NOTE);
    expect(first?.quotes.map((quote) => quote.memoryId)).toEqual([p.memoryIds[0], p.memoryIds[2]]);
    expect(second?.quotes.map((quote) => quote.memoryId)).toEqual([p.memoryIds[1]]);
    expect(first?.quotes[0]).toMatchObject({ sourceKind: 'session' });
    expect(first?.quotes[0]?.quote).toMatch(new RegExp(`^quote \\d+: ${p.texts[0]}$`));
    expect(second?.quotes[0]?.quote).toMatch(new RegExp(`^quote \\d+: ${p.texts[1]}$`));
    expect(first?.quotes[0]?.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(JSON.stringify(detail.edits)).not.toContain('"memories"'); // the stored ids are not returned
    expect(detail.newBody).toContain('Renewal is in April.');
  });

  it('shows at most MAX_EDIT_QUOTES quotes of one memory, the oldest sources first', async () => {
    const p = await proposal('many');
    for (let i = 0; i < MAX_EDIT_QUOTES + 1; i++) {
      const source = await fx.addSource(`user: again ${i}: it is April`);
      await withLoop(fx.deps.db, fx.kenso, (tx) =>
        addEvidence(tx, fx.deps, p.memoryIds[1] as string, source, `again ${i}: it is April`),
      );
    }
    const detail = await getImprovement(fx.ctx, fx.asA, { id: p.id });
    expect(detail.edits?.[1]?.quotes).toHaveLength(MAX_EDIT_QUOTES);
  });

  it('withholds the quotes of a shared private proposal from its reviewers, never from its owner', async () => {
    // a@test's private memories, a file a@test can read: the proposal is private to a@test.
    const p = await proposal('private', { folderId: null, owner: fx.a });
    await expect(getImprovement(fx.ctx, fx.asB, { id: p.id })).rejects.toMatchObject({
      code: 'not_found',
    });
    const own = await getImprovement(fx.ctx, fx.asA, { id: p.id });
    expect(own.edits?.map((edit) => edit.quotes.length)).toEqual([2, 1]);

    // Accepting it in a review folder shares the change, never the memories.
    const shared = await acceptImprovement(fx.ctx, fx.asA, { id: p.id });
    expect(shared.file).toBeNull();
    for (const reviewer of [fx.asB, fx.asAdmin]) {
      const seen = await getImprovement(fx.ctx, reviewer, { id: p.id });
      expect(seen.edits).toEqual([
        { ...APRIL, quotes: [] },
        { ...NOTE, quotes: [] },
      ]);
      expect(JSON.stringify(seen.edits)).not.toMatch(/quote \d+:/);
      for (const id of p.memoryIds) expect(JSON.stringify(seen.edits)).not.toContain(id);
    }
    const still = await getImprovement(fx.ctx, fx.asA, { id: p.id });
    expect(still.edits?.map((edit) => edit.quotes.length)).toEqual([2, 1]);
  });

  it('gives a reader of the file alone no quote, whatever task 26 lets them see', async () => {
    const vault = await addRestrictedFolder(fx, 'vault'); // only admins read it
    const p = await proposal('plan', { path: 'vault/plan.md', folderId: vault, as: fx.asAdmin });
    await fx.admin.execute(sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${fx.kenso}, ${p.nodeId}, 'principal', ${fx.b}, 'view')`);
    // Before task 26 b@test reads the proposal's row and gets empty lists; after it, no row at all.
    const theirs = await withPrincipal(fx.ctx.db, fx.asB, (tx) =>
      editEvidence(tx, fx.ctx, fx.asB, p.id),
    );
    expect((theirs ?? []).flatMap((edit) => edit.quotes)).toEqual([]);
    const admins = await getImprovement(fx.ctx, fx.asAdmin, { id: p.id });
    expect(admins.edits?.map((edit) => edit.quotes.length)).toEqual([2, 1]);
  });

  it('gives a key limited to a path the edits with no quotes', async () => {
    const p = await proposal('scoped');
    const key = { ...fx.asA, pathPrefix: 'clients/acme' };
    const detail = await getImprovement(fx.ctx, key, { id: p.id });
    expect(detail.edits?.map((edit) => edit.quotes)).toEqual([[], []]);
  });

  it('has no edits field for a proposal with no stored edits, or with a stored value that is not a list of edits', async () => {
    const p = await proposal('none');
    expect((await getImprovement(fx.ctx, fx.asA, { id: p.id })).edits).toHaveLength(2);
    for (const text of [
      'not json',
      '{"op":"replace"}',
      '[{"op":"rewrite","body":"# all of it"}]',
    ]) {
      const bytes = Buffer.from(
        await fx.admin.transaction((tx) =>
          encryptField(tx, fx.ctx, fx.kenso, 'improvements.edits_enc', p.id, text),
        ),
      );
      await fx.admin.execute(sql`update improvements set edits_enc = ${bytes} where id = ${p.id}`);
      const detail = await getImprovement(fx.ctx, fx.asA, { id: p.id });
      expect(detail, text).not.toHaveProperty('edits');
      expect(detail.newBody).toContain('Renewal is in April.'); // the proposal itself still reads
    }
    await fx.admin.execute(sql`update improvements set edits_enc = null where id = ${p.id}`);
    expect(await getImprovement(fx.ctx, fx.asA, { id: p.id })).not.toHaveProperty('edits');
  });

  it('a rebased proposal still shows its quotes', async () => {
    const p = await proposal('rebase', { waits: true });
    // A person edits another paragraph: task 29 rebuilds the proposal from its stored edits.
    await putFile(fx.ctx, fx.asA, {
      path: p.path,
      body: BODY.replace('Nothing yet.', 'Call them in May.'),
      baseVersion: 1,
    });
    await settleProposals(fx.deps, await fx.state());
    const now = await fx.one<{ id: string; base_version: number }>(
      sql`select id, base_version from improvements where node_id = ${p.nodeId} and status = 'pending'`,
    );
    expect(Number(now.base_version)).toBe(2);
    const detail = await getImprovement(fx.ctx, fx.asA, { id: now.id });
    expect(detail.edits?.map((edit) => edit.quotes.map((quote) => quote.memoryId))).toEqual([
      [p.memoryIds[0], p.memoryIds[2]],
      [p.memoryIds[1]],
    ]);
  });
});
