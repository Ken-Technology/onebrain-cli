import { randomUUID } from 'node:crypto';
import { withLoop } from '@onebrain/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { dismissImprovement } from '../../src/improvements/dismiss.ts';
import { dueTargets } from '../../src/loop/propose/select.ts';
import { settleProposals } from '../../src/loop/tick/lifecycle.ts';
import { redact } from '../../src/redaction/index.ts';
import { type Fixture, lifecycleFixture } from './lifecycle-fixture.ts';

const ACME = { folder: 'clients/acme' };
let fx: Fixture;
beforeAll(async () => {
  fx = await lifecycleFixture();
});
afterAll(() => fx?.close());

const tick = () => settleProposals(fx.deps, fx.state);
const due = async (node: string) =>
  (await withLoop(fx.loop, fx.ws, (tx) => dueTargets(tx, fx.deps, fx.state))).find(
    (job) => job.nodeId === node,
  );
const waitingOn = async (node: string, ids: string[]) => {
  for (const id of ids) await fx.target(id, node);
};

describe('stale', () => {
  it('supersedes a proposal whose file moved on, and its memories wait again', async () => {
    const path = 'clients/acme/stale.md';
    const node = await fx.file(path);
    const cited = await fx.memories(3, ACME);
    const id = await fx.propose(path, cited);
    expect(await tick()).toBe(0); // nothing to do yet
    expect(await fx.statusOf(id)).toBe('pending');
    await putFile(fx.ctx, fx.asA, { path, body: '# Acme\nA person edited it.', baseVersion: 1 });
    expect(await tick()).toBe(1);
    expect(await fx.statusOf(id)).toBe('superseded');
    for (const memoryId of cited) {
      expect(await fx.row(memoryId, node)).toMatchObject({
        state: 'waiting',
        improvement_id: null,
      });
    }
    const events = await fx.audits(id, 'loop.supersede');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actor_principal_id: fx.agentId,
      detail: { reason: 'stale' },
    });
    const [decided] =
      await fx.seed`select decided_by, decided_at from improvements where id = ${id}`;
    expect(decided).toMatchObject({ decided_by: null, decided_at: null }); // nobody decided it
    expect((await due(node))?.memoryIds.sort()).toEqual([...cited].sort()); // task 12 drafts it again
    expect(await tick()).toBe(0); // and the tick does not touch it twice
  });

  it('a superseded proposal that cites two memories is due at the next tick, whatever the count', async () => {
    const path = 'clients/acme/stale-two.md';
    const node = await fx.file(path);
    const cited = await fx.memories(2, ACME);
    const id = await fx.propose(path, cited);
    expect(await due(node)).toBeUndefined(); // cited rows make nothing due
    await putFile(fx.ctx, fx.asA, { path, body: '# Acme\nA person rewrote it.', baseVersion: 1 });
    expect(await tick()).toBe(1);
    expect(await fx.statusOf(id)).toBe('superseded');
    // Two waiting rows and none of them seven days old: due because a supersede set them back.
    expect((await due(node))?.memoryIds.sort()).toEqual([...cited].sort());
  });

  it('a superseded proposal on memories from before the first switch-on is due again, and their other rows stay out', async () => {
    const path = 'clients/acme/stale-first-pass.md';
    const node = await fx.file(path);
    const cited = await fx.memories(2, ACME);
    const [undrafted] = await fx.memories(1, ACME); // the first pass looked at it and drafted nothing
    for (const memoryId of [...cited, undrafted as string]) {
      await fx.seed`update memories set created_at = now() - interval '1 day' where id = ${memoryId}`;
    }
    // Switched on after they were saved: the first pass's memories, as task 21 finds them.
    const on = new Date(Date.now() - 3_600_000);
    const state = { ...fx.state, enabledAt: on, firstEnabledAt: on };
    const id = await fx.propose(path, cited);
    await fx.target(undrafted as string, node);
    const dueNow = async () =>
      (await withLoop(fx.loop, fx.ws, (tx) => dueTargets(tx, fx.deps, state))).find(
        (job) => job.nodeId === node,
      );
    expect(await dueNow()).toBeUndefined();
    await putFile(fx.ctx, fx.asA, { path, body: '# Acme\nA person rewrote it.', baseVersion: 1 });
    expect(await settleProposals(fx.deps, state)).toBe(1);
    expect(await fx.statusOf(id)).toBe('superseded');
    expect((await dueNow())?.memoryIds.sort()).toEqual([...cited].sort());
  });

  it("leaves another agent's stale proposal alone", async () => {
    const path = 'clients/acme/stale-agent.md';
    await fx.file(path);
    const id = await fx.propose(path, await fx.memories(1, ACME), { by: fx.asAgent });
    await putFile(fx.ctx, fx.asA, { path, body: 'Edited.', baseVersion: 1 });
    expect(await tick()).toBe(0);
    expect(await fx.statusOf(id)).toBe('pending');
  });

  it('supersedes a stale private proposal too', async () => {
    const path = 'clients/acme/stale-private.md';
    const node = await fx.file(path);
    const cited = await fx.memories(1, { owner: fx.asA.principalId });
    const id = await fx.propose(path, cited, { privateTo: fx.asA.principalId });
    await putFile(fx.ctx, fx.asA, { path, body: 'Edited.', baseVersion: 1 });
    expect(await tick()).toBe(1);
    expect(await fx.statusOf(id)).toBe('superseded');
    expect(await fx.row(cited[0] as string, node)).toMatchObject({ state: 'waiting' });
    // The loop role may set the status of a private proposal and nothing about who sees it.
    const [kept] = await fx.seed`select private_to, shared_by from improvements where id = ${id}`;
    expect(kept).toMatchObject({ private_to: fx.asA.principalId, shared_by: null });
  });

  it('sets a cited memory waiting again whatever its id looks like', async () => {
    // An id ending in a Luhn-valid digit run (42-424242424242): redact() masked such a run as a
    // card number until a card had to stand alone, and leaves the id whole now.
    const card = `${randomUUID().slice(0, 19)}8c42-424242424242`;
    expect(redact(card).text, 'an id redact() leaves whole').toBe(card);
    const path = 'clients/acme/stale-card.md';
    const node = await fx.file(path);
    await fx.seed`insert into memories (id, workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key)
      values (${card}, ${fx.ws}, ${await fx.nodeId('clients/acme')}, ${Buffer.from([0])}, ${fx.agentId}, ${card})`;
    await fx.propose(path, [card]);
    await putFile(fx.ctx, fx.asA, { path, body: 'Edited.', baseVersion: 1 });
    expect(await tick()).toBe(1);
    expect(await fx.row(card, node)).toMatchObject({ state: 'waiting', improvement_id: null });
  });
});

describe('restricted', () => {
  it('supersedes when a grant on the file lets in a reader the evidence is hidden from', async () => {
    const path = 'clients/acme/restricted.md';
    const node = await fx.file(path);
    const [inAcme] = await fx.memories(1, ACME);
    const [inNotes] = await fx.memories(1, { folder: 'notes' });
    const id = await fx.propose(path, [inAcme, inNotes] as string[]);
    expect(await tick()).toBe(0);
    await fx.grant(path, 'principal', fx.asB.principalId, 'view');
    expect(await tick()).toBe(1);
    expect(await fx.statusOf(id)).toBe('superseded');
    expect(await fx.row(inAcme as string, node)).toBeUndefined(); // the failing memory's row is gone
    expect(await fx.row(inNotes as string, node)).toMatchObject({
      state: 'waiting',
      improvement_id: null,
    });
    expect((await fx.audits(id, 'loop.supersede'))[0]).toMatchObject({
      detail: { reason: 'restricted' },
    });
    // The one memory left is drafted again at the next tick: a supersede set its row back.
    expect((await due(node))?.memoryIds).toEqual([inNotes]);
  });

  it('does not steal a row another improvement holds', async () => {
    const path = 'clients/acme/held.md';
    const node = await fx.file(path);
    const cited = await fx.memories(2, { folder: 'notes' });
    const id = await fx.propose(path, cited);
    const other = await fx.propose('clients/acme/overview.md', []); // any other improvement's id
    await fx.target(cited[0] as string, node, 'cited', other);
    await putFile(fx.ctx, fx.asA, { path, body: 'Edited.', baseVersion: 1 });
    expect(await tick()).toBe(1);
    expect(await fx.statusOf(id)).toBe('superseded');
    expect(await fx.row(cited[0] as string, node)).toMatchObject({
      state: 'cited',
      improvement_id: other,
    });
    expect(await fx.row(cited[1] as string, node)).toMatchObject({ state: 'waiting' });
  });
});

describe('replaced', () => {
  it('supersedes at redraftAfter new memories, and the old and the new wait together', async () => {
    const path = 'clients/acme/replaced.md';
    const node = await fx.file(path);
    const old = await fx.memories(3, ACME);
    const id = await fx.propose(path, old);
    const fresh = await fx.memories(3, ACME);
    await waitingOn(node, fresh.slice(0, 2));
    expect(await tick()).toBe(0); // two are not enough
    expect(await fx.statusOf(id)).toBe('pending');
    expect(await due(node)).toBeUndefined(); // and task 12 leaves a target with a live proposal alone
    await waitingOn(node, fresh.slice(2));
    expect(await tick()).toBe(1);
    expect(await fx.statusOf(id)).toBe('superseded');
    expect((await fx.audits(id, 'loop.supersede'))[0]).toMatchObject({
      detail: { reason: 'replaced' },
    });
    for (const memoryId of [...old, ...fresh]) {
      expect(await fx.row(memoryId, node)).toMatchObject({
        state: 'waiting',
        improvement_id: null,
      });
    }
    expect((await due(node))?.memoryIds.sort()).toEqual([...old, ...fresh].sort());
  });

  it('does not count rows that were waiting before the proposal was made (the draft limit leaves them over)', async () => {
    const path = 'clients/acme/replaced-leftover.md';
    const node = await fx.file(path);
    const id = await fx.propose(path, await fx.memories(3, ACME));
    // Pins a row's created_at to the proposal's, plus an offset, so the order never rests on the clock.
    const madeAt = async (ids: string[], offset: string) => {
      for (const memoryId of ids) {
        await fx.seed`update memory_targets
                         set created_at = (select created_at from improvements where id = ${id}) + ${offset}::interval
                       where memory_id = ${memoryId} and node_id = ${node}`;
      }
    };
    const leftOver = await fx.memories(5, ACME);
    await waitingOn(node, leftOver);
    await madeAt(leftOver, '-1 hour');
    expect(await tick()).toBe(0);
    expect(await fx.statusOf(id)).toBe('pending');
    expect(await fx.audits(id, 'loop.supersede')).toHaveLength(0);
    const fresh = await fx.memories(3, ACME);
    await waitingOn(node, fresh);
    await madeAt(fresh, '1 minute');
    expect(await tick()).toBe(1);
    expect(await fx.statusOf(id)).toBe('superseded');
    const events = await fx.audits(id, 'loop.supersede');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ detail: { reason: 'replaced' } });
  });

  it('counts memories that arrived before the loop was switched off and on again', async () => {
    const path = 'clients/acme/replaced-off-on.md';
    const node = await fx.file(path);
    const id = await fx.propose(path, await fx.memories(3, ACME));
    await waitingOn(node, await fx.memories(3, ACME));
    // Off and on again after they arrived: enabled_at moved past them, the first switch-on did not.
    const state = { ...fx.state, enabledAt: new Date(Date.now() + 60_000) };
    expect(await settleProposals(fx.deps, state)).toBe(1);
    expect(await fx.statusOf(id)).toBe('superseded');
    expect((await fx.audits(id, 'loop.supersede'))[0]).toMatchObject({
      detail: { reason: 'replaced' },
    });
  });

  it('counts memories from before the first switch-on once they are checked since, as task 12 offers them (DEV-17070)', async () => {
    const path = 'clients/acme/replaced-checked.md';
    const node = await fx.file(path);
    const on = new Date(Date.now() - 3_600_000);
    const state = { ...fx.state, enabledAt: on, firstEnabledAt: on };
    const id = await fx.propose(path, await fx.memories(3, ACME));
    // Saved by an agent 30 days before the first switch-on, tier 4, and still waiting for the check.
    const old = await fx.memories(3, ACME);
    for (const memoryId of old) {
      await fx.seed`update memories set source_tier = 4, verify_state = 'waiting',
                                        created_at = now() - interval '30 days'
                     where id = ${memoryId}`;
    }
    await waitingOn(node, old);
    expect(await settleProposals(fx.deps, state)).toBe(0);
    expect(await fx.statusOf(id)).toBe('pending');
    for (const memoryId of old) {
      await fx.seed`update memories set verify_state = 'supported', verified_at = now() where id = ${memoryId}`;
    }
    expect(await settleProposals(fx.deps, state)).toBe(1);
    expect((await fx.audits(id, 'loop.supersede'))[0]).toMatchObject({
      detail: { reason: 'replaced' },
    });
    const drafted = (await withLoop(fx.loop, fx.ws, (tx) => dueTargets(tx, fx.deps, state))).find(
      (job) => job.nodeId === node,
    );
    expect(drafted?.memoryIds).toEqual(expect.arrayContaining(old));
  });

  it('does not count memories that may not feed the file', async () => {
    const path = 'clients/acme/replaced-private.md';
    const node = await fx.file(path);
    const id = await fx.propose(path, await fx.memories(3, ACME));
    await waitingOn(node, await fx.memories(3, { owner: fx.asA.principalId }));
    expect(await tick()).toBe(0);
    expect(await fx.statusOf(id)).toBe('pending');
  });

  it('waits while the loop is paused, for the cap or for an endpoint, and goes on when the pause is lifted', async () => {
    const path = 'clients/acme/replaced-paused.md';
    const node = await fx.file(path);
    const id = await fx.propose(path, await fx.memories(3, ACME));
    await waitingOn(node, await fx.memories(3, ACME));
    try {
      for (const reason of ['cap', 'endpoint']) {
        await fx.seed`update loop_settings set paused_reason = ${reason} where workspace_id = ${fx.ws}`;
        expect(await tick(), reason).toBe(0);
        expect(await fx.statusOf(id), reason).toBe('pending');
      }
    } finally {
      await fx.seed`update loop_settings set paused_reason = null where workspace_id = ${fx.ws}`;
    }
    expect(await tick()).toBe(1);
    expect(await fx.statusOf(id)).toBe('superseded');
  });

  it('never replaces a private or a shared-by proposal', async () => {
    const a = fx.asA.principalId;
    for (const [name, opts] of [
      ['p', { privateTo: a }],
      ['s', { sharedBy: a }],
    ] as const) {
      const path = `clients/acme/replaced-${name}.md`;
      const node = await fx.file(path);
      const id = await fx.propose(path, await fx.memories(1, { owner: a }), opts);
      await waitingOn(node, await fx.memories(3, ACME));
      expect(await tick()).toBe(0);
      expect(await fx.statusOf(id)).toBe('pending');
    }
  });
});

describe('after a dismiss (acceptance step 11)', () => {
  it('the target is not due on the next tick, and is due again after three more memories', async () => {
    const path = 'clients/acme/dismissed.md';
    const node = await fx.file(path);
    const id = await fx.propose(path, await fx.memories(3, ACME));
    await dismissImprovement(fx.ctx, fx.asA, { id });
    expect(await tick()).toBe(0);
    expect(await due(node)).toBeUndefined();
    const fresh = await fx.memories(3, ACME);
    await waitingOn(node, fresh.slice(0, 2));
    expect(await due(node)).toBeUndefined();
    await waitingOn(node, fresh.slice(2));
    expect((await due(node))?.memoryIds).toEqual(expect.arrayContaining(fresh));
  });

  it('rows left waiting from before the dismiss never carry the dismissed memories along', async () => {
    // Its own top-level folder, apart from the targets earlier tests leave due under clients/.
    const NOTES = { folder: 'notes' };
    const path = 'notes/dismissed-leftover.md';
    const node = await fx.file(path);
    const cited = await fx.memories(3, NOTES);
    const id = await fx.propose(path, cited);
    // Made while the draft ran, or left out by the limit of 60: waiting, and older than the dismiss.
    const leftOver = await fx.memories(2, NOTES);
    await waitingOn(node, leftOver);
    await dismissImprovement(fx.ctx, fx.asA, { id });
    expect(await tick()).toBe(0);
    expect(await due(node)).toBeUndefined();
    // A third waiting row makes the target due, and the dismissed memories stay out of the draft.
    const fresh = await fx.memories(3, NOTES);
    await waitingOn(node, fresh.slice(0, 1));
    expect((await due(node))?.memoryIds.sort()).toEqual([...leftOver, fresh[0]].sort());
    // They ride along once redraftAfter rows newer than the dismiss wait.
    await waitingOn(node, fresh.slice(1));
    expect((await due(node))?.memoryIds.sort()).toEqual([...cited, ...leftOver, ...fresh].sort());
  });
});
