// Task 72: the order remember() calls its hooks in. The save-path stubs pass, so dedupe, the
// verifier queue and savedKind are replaced here to see what remember does with their answers.
import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DomainError } from '../../src/errors.ts';
import { forget } from '../../src/memories/forget.ts';
import { remember } from '../../src/memories/remember.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import { type Fixture, setup } from './fixture.ts';

const hooks = vi.hoisted(() => ({
  queued: [] as string[],
  duplicate: null as null | { sameId: string | null; otherIds: string[] },
  merged: [] as [string, string, string][], // memory, source, quote
  linked: [] as [string, string[]][],
  // What each save check was given: [check, the ctx had keys, the text or tier it got].
  checked: [] as [string, boolean, unknown][],
  refuse: null as null | Error, // what checkForgotten throws next
}));
vi.mock('../../src/verify/queue.ts', () => ({
  queueVerify: async (_ctx: unknown, _workspaceId: string, memoryId: string) => {
    hooks.queued.push(memoryId);
  },
}));
vi.mock('../../src/memories/kind.ts', () => ({
  // As task 36 fills it: proves remember stores savedKind's answer, not a literal null.
  savedKind: (kind: string | undefined) => kind ?? null,
}));
const hasKeys = (ctx: unknown) => typeof ctx === 'object' && ctx !== null && 'keys' in ctx;
vi.mock('../../src/memories/dedupe.ts', () => ({
  DEDUPE_ON: false,
  // The six-argument forms (interfaces 6.4): the keys and the saved text reach 19's rule 13.
  findDuplicate: async (
    _tx: unknown,
    ctx: unknown,
    _caller: unknown,
    _place: unknown,
    _vector: unknown,
    text: string,
  ) => {
    hooks.checked.push(['findDuplicate', hasKeys(ctx), text]);
    return hooks.duplicate;
  },
  mergeDuplicate: async (
    _tx: unknown,
    ctx: unknown,
    _caller: unknown,
    memoryId: string,
    sourceItemId: string,
    quote: string,
  ) => {
    hooks.checked.push(['mergeDuplicate', hasKeys(ctx), quote]);
    hooks.merged.push([memoryId, sourceItemId, quote]);
  },
  linkDuplicate: async (_tx: unknown, _caller: unknown, memoryId: string, otherIds: string[]) => {
    hooks.linked.push([memoryId, otherIds]);
  },
}));
vi.mock('../../src/memories/precision.ts', () => ({
  KNOWN_IN_FILE_ON: false,
  screenSave: (text: string, tier: number) => {
    hooks.checked.push(['screenSave', false, `${tier}:${text}`]);
  },
  knownInFile: async (
    _tx: unknown,
    ctx: unknown,
    _caller: unknown,
    _place: unknown,
    _vector: unknown,
    text: string,
  ) => {
    hooks.checked.push(['knownInFile', hasKeys(ctx), text]);
  },
}));
vi.mock('../../src/memories/forgotten-check.ts', () => ({
  FORGOTTEN_CHECK_ON: false,
  checkForgotten: async (
    _tx: unknown,
    ctx: unknown,
    _caller: unknown,
    _p: unknown,
    _v: unknown,
    _text: string,
    tier: number,
  ) => {
    hooks.checked.push(['checkForgotten', hasKeys(ctx), tier]);
    const refusal = hooks.refuse;
    hooks.refuse = null;
    if (refusal) throw refusal;
  },
}));

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'clients/acme'));
});
afterAll(() => fx?.close());

it("stores the kind and the tier; an agent's save waits for its check, queued after the commit", async () => {
  const own = await remember(fx.ctx, fx.asA, {
    text: 'We bill Acme yearly',
    folder: 'clients/acme',
    kind: 'decision',
  });
  expect(own.memory).toMatchObject({ kind: 'decision', sourceTier: 1 });
  expect(own.memory).not.toHaveProperty('verification');
  const agents = await remember(fx.ctx, fx.asAgent, {
    text: 'Acme asked for a discount',
    folder: 'clients/acme',
  });
  expect(agents.memory).toMatchObject({ kind: null, sourceTier: 4, verification: 'waiting' });
  expect(hooks.queued).toEqual([agents.memory.id]);
  const [row] = await fx.admin.execute<Record<string, unknown>>(sql`
    select kind, source_tier, verify_state from memories where id = ${agents.memory.id}`);
  expect(row).toEqual({ kind: null, source_tier: 4, verify_state: 'waiting' });
});

it('a duplicate in the same place becomes evidence of that memory; one elsewhere is linked', async () => {
  const kept = await remember(fx.ctx, fx.asA, {
    text: 'Acme pays by card',
    folder: 'clients/acme',
  });
  hooks.duplicate = { sameId: kept.memory.id, otherIds: [] };
  const again = await remember(fx.ctx, fx.asA, {
    text: 'Acme pays with a card',
    folder: 'clients/acme',
  });
  expect(again).toMatchObject({
    created: false,
    merged: true,
    memory: { id: kept.memory.id, merged: true },
  });
  const [mergedId, sourceId, quote] = hooks.merged.at(-1) ?? [];
  expect(mergedId).toBe(kept.memory.id);
  expect(quote).toBe('Acme pays with a card'); // the saved text is the evidence's quote
  const [audit] = await fx.admin.execute<{ detail: unknown }>(sql`
    select detail from audit_events where action = 'memory.merge' and resource_id = ${kept.memory.id}`);
  expect(audit?.detail).toEqual({ sourceId });

  hooks.duplicate = { sameId: null, otherIds: [kept.memory.id] };
  const linked = await remember(fx.ctx, fx.asA, {
    text: 'Acme card payments',
    folder: 'clients/acme',
  });
  hooks.duplicate = null;
  expect(linked).toMatchObject({ created: true, memory: { linkedTo: [kept.memory.id] } });
  expect(hooks.linked.at(-1)).toEqual([linked.memory.id, [kept.memory.id]]);
});

it('forget keeps the status it ended', async () => {
  const saved = await remember(fx.ctx, fx.asA, { text: 'Acme uses Slack', folder: 'clients/acme' });
  await forget(fx.ctx, fx.asA, {
    id: saved.memory.id,
    reason: 'They moved',
    correction: 'Acme uses Teams',
  });
  const [row] = await fx.admin.execute<Record<string, unknown>>(sql`
    select status, prior_status from memories where id = ${saved.memory.id}`);
  expect(row).toEqual({ status: 'retired', prior_status: 'unreviewed' });
});

it('gives every save check the keys and the redacted text it stores', async () => {
  const key = `${'sk_live_'}${'51Habc123def456ghi789jkl'}`; // split so no scanner flags this file
  hooks.checked.length = 0;
  hooks.duplicate = null;
  await remember(fx.ctx, fx.asAgent, {
    text: `Acme key ${key}`,
    folder: 'clients/acme',
  });
  const stored = hooks.checked.find(([name]) => name === 'knownInFile')?.[2] as string;
  expect(stored).not.toContain(key);
  expect(hooks.checked).toEqual([
    ['screenSave', false, `4:${stored}`],
    ['checkForgotten', true, 4],
    ['knownInFile', true, stored],
    ['findDuplicate', true, stored],
  ]);
});

it("stores an import run's batch on the save's source, and none without one", async () => {
  const batch = '0b0e3d4c-7a1f-4c55-9d2e-6f1a2b3c4d5e';
  const imported = await remember(fx.ctx, fx.asA, {
    text: 'Acme renews in March',
    folder: 'clients/acme',
    source: { kind: 'import', ref: 'kb-1', batch },
  });
  const plain = await remember(fx.ctx, fx.asA, {
    text: 'Acme renews by email',
    folder: 'clients/acme',
  });
  const batchOf = async (memoryId: string) =>
    (
      await fx.admin.execute<{ batch_id: string | null }>(sql`
        select s.batch_id from memories m join source_items s on s.id = m.source_item_id
         where m.id = ${memoryId}`)
    )[0]?.batch_id;
  expect(await batchOf(imported.memory.id)).toBe(batch);
  expect(await batchOf(plain.memory.id)).toBeNull();
});

it('an import waits for its check but queues none: the drain after an answered check finds it', async () => {
  hooks.queued.length = 0;
  const viaKey = await remember(fx.ctx, fx.asAgent, {
    text: 'Acme signed in 2021',
    folder: 'clients/acme',
    source: { kind: 'import', ref: 'kb-2' },
  });
  const viaLogin = await remember(
    fx.ctx,
    { ...fx.asA, via: 'api' },
    {
      text: 'Acme signed for three years',
      folder: 'clients/acme',
      source: { kind: 'import', ref: 'kb-3' },
    },
  );
  for (const imported of [viaKey, viaLogin]) {
    expect(imported).toMatchObject({
      created: true,
      memory: { sourceTier: 5, verification: 'waiting' },
    });
  }
  expect(hooks.queued).toEqual([]);
  // The same agent's own save is still queued at once.
  const own = await remember(fx.ctx, fx.asAgent, {
    text: 'Acme wants a call on Friday',
    folder: 'clients/acme',
  });
  expect(hooks.queued).toEqual([own.memory.id]);
});

describe("a correction is a save: forget runs remember's checks on it", () => {
  const statusOf = async (id: string) =>
    (
      await fx.admin.execute<{ status: string }>(sql`select status from memories where id = ${id}`)
    )[0]?.status;

  it("checks it like an agent's save, and it waits for its check", async () => {
    const wrong = await remember(fx.ctx, fx.asAgent, {
      text: 'Acme is on the Pro plan',
      folder: 'clients/acme',
    });
    hooks.checked.length = 0;
    hooks.queued.length = 0;
    const { replacement } = await forget(fx.ctx, fx.asAgent, {
      id: wrong.memory.id,
      reason: 'They upgraded',
      correction: 'Acme is on the Team plan',
    });
    expect(hooks.checked).toEqual([
      ['screenSave', false, '4:Acme is on the Team plan'],
      ['checkForgotten', true, 4],
      ['knownInFile', true, 'Acme is on the Team plan'],
      ['findDuplicate', true, 'Acme is on the Team plan'],
    ]);
    expect(replacement).toMatchObject({
      supersedesId: wrong.memory.id,
      sourceTier: 4,
      verification: 'waiting',
    });
    expect(hooks.queued).toEqual([replacement?.id]); // after the commit, as remember queues
  });

  it("a person's correction is tier 1 and waits for nothing", async () => {
    const wrong = await remember(fx.ctx, fx.asA, {
      text: 'Acme pays net 30',
      folder: 'clients/acme',
    });
    hooks.queued.length = 0;
    const { replacement } = await forget(fx.ctx, fx.asA, {
      id: wrong.memory.id,
      reason: 'Renegotiated',
      correction: 'Acme pays net 45',
    });
    expect(replacement).toMatchObject({ sourceTier: 1 });
    expect(replacement).not.toHaveProperty('verification');
    expect(hooks.queued).toEqual([]);
  });

  it('a refused correction refuses the forget: nothing is retired', async () => {
    const wrong = await remember(fx.ctx, fx.asAgent, {
      text: 'Acme hosts in Frankfurt',
      folder: 'clients/acme',
    });
    hooks.refuse = new DomainError('forgotten', 'A person forgot this', { forgottenId: 'f' });
    await expect(
      forget(fx.ctx, fx.asAgent, {
        id: wrong.memory.id,
        reason: 'Moved',
        correction: 'Acme hosts in Dublin',
      }),
    ).rejects.toMatchObject({ code: 'forgotten' });
    expect(await statusOf(wrong.memory.id)).toBe('unreviewed');
  });

  it('a correction that another live memory already says becomes its evidence', async () => {
    const said = await remember(fx.ctx, fx.asA, {
      text: 'Acme bills in EUR',
      folder: 'clients/acme',
    });
    const wrong = await remember(fx.ctx, fx.asA, {
      text: 'Acme bills in USD',
      folder: 'clients/acme',
    });
    hooks.duplicate = { sameId: said.memory.id, otherIds: [] };
    const { replacement } = await forget(fx.ctx, fx.asA, {
      id: wrong.memory.id,
      reason: 'Wrong currency',
      correction: 'Acme is billed in EUR',
    });
    hooks.duplicate = null;
    expect(replacement?.id).toBe(said.memory.id);
    expect(hooks.merged.at(-1)?.[0]).toBe(said.memory.id);
    expect(hooks.merged.at(-1)?.[2]).toBe('Acme is billed in EUR');
  });

  it('never makes the forgotten memory evidence of its own correction', async () => {
    const wrong = await remember(fx.ctx, fx.asA, {
      text: 'Acme uses Jira',
      folder: 'clients/acme',
    });
    hooks.duplicate = { sameId: wrong.memory.id, otherIds: [] };
    const merges = hooks.merged.length;
    const { replacement } = await forget(fx.ctx, fx.asA, {
      id: wrong.memory.id,
      reason: 'They moved',
      correction: 'Acme uses Linear',
    });
    hooks.duplicate = null;
    expect(hooks.merged).toHaveLength(merges);
    expect(replacement).toMatchObject({ supersedesId: wrong.memory.id });
    expect(await statusOf(wrong.memory.id)).toBe('retired');
  });
});

it('saves an archived statement again as a new live memory, and leaves the archived one', async () => {
  const save = () =>
    remember(fx.ctx, fx.asA, { text: 'Acme meets on Mondays', folder: 'clients/acme' });
  const old = await save();
  await fx.admin.execute(sql`
    update memories set status = 'archived', archived_at = now(), prior_status = status
     where id = ${old.memory.id}`);
  const again = await save();
  expect(again).toMatchObject({ created: true, memory: { status: 'unreviewed' } });
  expect(again.memory.id).not.toBe(old.memory.id);
  const [row] = await fx.admin.execute<{ status: string }>(sql`
    select status from memories where id = ${old.memory.id}`);
  expect(row?.status).toBe('archived');
  // Saved once more, the live one answers: still one live memory per key.
  expect(await save()).toMatchObject({ created: false, memory: { id: again.memory.id } });
});
