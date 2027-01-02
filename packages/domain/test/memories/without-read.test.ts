// DEV-38377: POST memories/{id}/forget and POST memories/{id}/restore ask for the remember scope
// alone and answered the memory with its text, its source and its author, and a save that joined a
// memory worded otherwise answered that wording. So a key that may remember and not read read what
// GET memories/{id} refuses it. Such a key now gets back what the write did, the words it sent and
// its own name, and nothing that was stored before (withoutRead, memories/remember.ts). The write
// happens as before, and a caller that may read gets what it always got.
import { type Caller, withPrincipal } from '@onebrain/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFileVersion } from '../../src/files/put.ts';
import { archiveMemories } from '../../src/memories/archive.ts';
import { forget } from '../../src/memories/forget.ts';
import { getMemory } from '../../src/memories/get.ts';
import { remember } from '../../src/memories/remember.ts';
import { restoreMemory } from '../../src/memories/restore.ts';
import { acceptMemory } from '../../src/memories/review.ts';
import { loadMemory } from '../../src/memories/shape.ts';
import type { Ctx, Memory } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';

const FOLDER = 'clients/acme';
const SOURCE = { kind: 'agent_save', ref: 'the call of 3 March' };

let fx: LoopFixture;
let reader: Caller; // an agent of a@test, on a key with the read and remember scopes
let noRead: Caller; // the same agent, on a key with the remember scope alone
const vectors = new Map<string, number[]>(); // the vector each saved text embeds to
let ctx: Ctx;

beforeAll(async () => {
  fx = await loopFixture();
  const [agent] = await fx.sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a-claude', ${fx.kenso}, 'user', ${fx.a}) returning id`;
  reader = testCaller({
    principalId: agent?.id as string,
    kind: 'agent',
    displayName: 'a-claude',
    email: null,
    workspaceId: fx.kenso,
    workspaceSlug: 'kenso',
    role: 'editor',
    ownerPrincipalId: fx.a,
    actsAs: fx.a,
    scopes: ['read', 'remember'],
  });
  noRead = { ...reader, scopes: ['remember'] };
  ctx = {
    ...fx.ctx,
    embed: async (text: string) => {
      const vector = vectors.get(text);
      return vector ? { embedding: vector, modelId: 'fake' } : null;
    },
  };
}, 120_000);
afterAll(() => fx?.close());

/** b@test's memory in clients/acme, with a source of its own, chunked with `vector`; its id. */
async function bSaved(text: string, vector: number[]): Promise<string> {
  vectors.set(text, vector);
  const { memory } = await remember(ctx, fx.asB, { text, folder: FOLDER, source: SOURCE });
  await fx.index({ kind: 'memory', id: memory.id }, vector);
  return memory.id;
}
/** The memory as a write answers it to a caller that may read: all of it but its confidence. */
const stored = (id: string) =>
  withPrincipal(fx.ctx.db, reader, (tx) => loadMemory(tx, fx.ctx, reader, id)) as Promise<Memory>;
/** A write's answer without its confidence, which the clock moves. */
const answered = (memory: Memory | null) => {
  expect(memory?.confidence).toEqual(expect.any(Number));
  return { ...memory, confidence: undefined };
};
/** What a key without the read scope gets of b@test's memory: nothing b@test stored. */
const unread = () => ({ source: null, author: { id: fx.b, displayName: 'unknown' } });
const status = async (id: string) =>
  (await fx.sql`select status from memories where id = ${id}`)[0]?.status;

describe('a key that may remember and not read', () => {
  it('forgets and restores a memory, and is answered without its text, its source or who wrote it', async () => {
    const id = await bSaved('Acme renews in March.', axisVector(100));
    await expect(getMemory(ctx, noRead, { id })).rejects.toMatchObject({
      code: 'insufficient_scope',
    });

    const forgot = await forget(ctx, noRead, { id, reason: 'Out of date' });

    expect(await status(id)).toBe('retired');
    expect(await stored(id)).toMatchObject({
      status: 'retired',
      text: 'Acme renews in March.',
      source: SOURCE,
      author: { id: fx.b, displayName: 'b@test' },
    });
    expect(answered(forgot.memory)).toEqual({ ...(await stored(id)), ...unread(), text: '' });
    expect(forgot.replacement).toBeNull();

    const restored = await restoreMemory(ctx, noRead, id);

    expect(await status(id)).toBe('unreviewed');
    expect(answered(restored)).toEqual({ ...(await stored(id)), ...unread(), text: '' });
    expect(JSON.stringify([forgot, restored])).not.toMatch(/renews|3 March|b@test/);
  });

  it("is answered nobody else's name: not whom the memory was saved for, nor who accepted it", async () => {
    const [agent] = await fx.sql`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', 'b-claude', ${fx.kenso}, 'user', ${fx.b}) returning id`;
    const bAgent = { ...reader, principalId: agent?.id, ownerPrincipalId: fx.b, actsAs: fx.b };
    const saved = await remember(ctx, bAgent, { text: 'Tyrell renews in May.', folder: FOLDER });
    const { id } = saved.memory;
    await acceptMemory(ctx, fx.asAdmin, { id });
    expect(await stored(id)).toMatchObject({
      author: { id: bAgent.principalId, displayName: 'b-claude' },
      onBehalfOf: { id: fx.b, displayName: 'b@test' },
      decidedBy: { id: fx.adminId, displayName: 'admin@test' },
    });

    const forgot = await forget(ctx, noRead, { id, reason: 'Out of date' });

    expect(answered(forgot.memory)).toEqual({
      ...(await stored(id)),
      text: '',
      source: null,
      author: { id: bAgent.principalId, displayName: 'unknown' },
      onBehalfOf: { id: fx.b, displayName: 'unknown' },
      decidedBy: { id: fx.adminId, displayName: 'unknown' },
    });
  });

  it("keeps its own person's name on a memory that person saved", async () => {
    const saved = await remember(ctx, fx.asA, {
      text: 'Cyberdyne renews in July.',
      folder: FOLDER,
    });
    const { id } = saved.memory;

    const forgot = await forget(ctx, noRead, { id, reason: 'Out of date' });

    expect(answered(forgot.memory)).toEqual({ ...(await stored(id)), text: '', source: null });
    expect(forgot.memory.author).toEqual({ id: fx.a, displayName: 'a@test' });
  });

  it('saves again what its agent saved with a source, and is answered the source it sent now', async () => {
    // The first memory is archived, so its words are free; the new one reuses its source's row.
    const saveTwice = async (text: string, second: Caller) => {
      const first = await remember(ctx, reader, { text, folder: FOLDER, source: SOURCE });
      await archiveMemories(ctx, reader, { ids: [first.memory.id] });
      const again = await remember(ctx, second, { text, folder: FOLDER });
      expect(again.created).toBe(true);
      expect(again.memory.id).not.toBe(first.memory.id);
      return again.memory;
    };

    const unreadSource = (await saveTwice('Soylent ships on Fridays.', noRead)).source;
    expect(unreadSource).toEqual({ kind: 'agent_save', ref: null });
    // A caller that may read gets the row's ref, as before.
    expect((await saveTwice('Soylent bills on Mondays.', reader)).source).toEqual(SOURCE);
  });

  it('gets the correction it sent back, under its own name, when that is a new memory', async () => {
    const id = await bSaved('Initech pays net 30.', axisVector(140));
    const correction = 'Initech pays net 45.';
    vectors.set(correction, axisVector(160));

    const forgot = await forget(ctx, noRead, { id, reason: 'Changed', correction });

    const replacement = await stored(forgot.replacement?.id as string);
    expect(replacement).toMatchObject({
      text: correction,
      supersedesId: id,
      author: { id: noRead.principalId, displayName: 'a-claude' },
      onBehalfOf: { id: fx.a, displayName: 'a@test' },
    });
    // Its source holds the reason of the forget: stored, and not sent as a source.
    expect(answered(forgot.replacement)).toEqual({ ...replacement, source: null });
    expect(forgot.memory.text).toBe('');
  });

  it('gets the correction it sent back, not the wording of the memory that already says it', async () => {
    const id = await bSaved('Hooli is on the starter plan.', axisVector(200));
    const twin = await bSaved('Hooli moved to the growth plan.', axisVector(220));
    const correction = 'Hooli has moved onto the growth plan.';
    vectors.set(correction, axisVector(220, 0.3));

    const forgot = await forget(ctx, noRead, { id, reason: 'Changed', correction });

    expect(forgot.replacement?.id).toBe(twin);
    expect(answered(forgot.replacement)).toEqual({
      ...(await stored(twin)),
      ...unread(),
      text: correction,
    });
    expect(JSON.stringify(forgot)).not.toMatch(/starter|moved to|3 March|b@test/);
  });

  it('saves what a memory already says in other words, and is answered its own words', async () => {
    const id = await bSaved('Globex renews in June.', axisVector(300));
    const sent = "Globex's renewal falls in June.";
    vectors.set(sent, axisVector(300, 0.3));

    const saved = await remember(ctx, noRead, { text: sent, folder: FOLDER });

    expect(saved).toMatchObject({ created: false, merged: true, memory: { id, merged: true } });
    const quotes = await fx.sql`select 1 from memory_evidence where memory_id = ${id}`;
    expect(quotes).toHaveLength(1); // the save is written: it is evidence of the memory
    expect(answered(saved.memory)).toEqual({
      ...(await stored(id)),
      ...unread(),
      text: sent,
      merged: true,
    });
    expect(JSON.stringify(saved)).not.toMatch(/renews|3 March|b@test/);
  });

  it('is told that a file already says what it saves or corrects to, and not which file', async () => {
    const path = `${FOLDER}/pricing.md`;
    const written = await writeFileVersion(fx.ctx, fx.asA, {
      path,
      body: 'Wonka pays $30 a month.\n',
      baseVersion: 0,
    });
    if ('improvement' in written) throw new Error('the write became a proposal');
    await fx.index({ kind: 'file_version', id: written.versionId }, axisVector(600));
    const id = await bSaved('Wonka pays by card.', axisVector(640));
    const text = 'Wonka is billed $30 monthly.';
    vectors.set(text, axisVector(600, 0.3));
    const refusal = (work: Promise<unknown>) =>
      work.then(
        () => null,
        ({ code, message, extra }) => ({ code, message, extra }),
      );
    const unnamed = {
      code: 'already_known',
      message: 'A file in this folder already says this',
      extra: {},
    };

    expect(await refusal(remember(ctx, noRead, { text, folder: FOLDER }))).toEqual(unnamed);
    expect(await refusal(forget(ctx, noRead, { id, reason: 'Changed', correction: text }))).toEqual(
      unnamed,
    );
    expect(await status(id)).toBe('unreviewed'); // a refused correction retires nothing
    // A caller that may read is told the file, as before.
    expect(await refusal(remember(ctx, reader, { text, folder: FOLDER }))).toEqual({
      code: 'already_known',
      message: `${path} already says this`,
      extra: { duplicateOf: { kind: 'file', id: written.file.id, path } },
    });
  });

  it('saves a memory again word for word, and is answered without its source or who wrote it', async () => {
    const id = await bSaved('Umbrella is billed yearly.', axisVector(400));
    const sent = 'umbrella is billed  yearly.'; // case and white space do not make a new memory

    const saved = await remember(ctx, noRead, { text: sent, folder: FOLDER });

    expect(saved).toMatchObject({ created: false, memory: { id } });
    expect(answered(saved.memory)).toEqual({ ...(await stored(id)), ...unread(), text: sent });
    expect(JSON.stringify(saved)).not.toMatch(/Umbrella|3 March|b@test/);
  });
});

describe('a caller that may read', () => {
  it('gets from forget, restore and a repeated save the memory as it is stored', async () => {
    const callers: [string, Caller][] = [
      ['read and remember', reader],
      ['person', fx.asA],
    ];
    for (const [index, [name, caller]] of callers.entries()) {
      const text = `Stark signed order ${index + 1}.`;
      const id = await bSaved(text, axisVector(500 + 40 * index));
      const whole = {
        text,
        source: SOURCE,
        author: { id: fx.b, displayName: 'b@test' },
      };

      const other = `Stark has signed order ${index + 1}.`;
      vectors.set(other, axisVector(500 + 40 * index, 0.3));
      const joined = await remember(ctx, caller, { text: other, folder: FOLDER });
      expect(joined, name).toMatchObject({ created: false, merged: true });
      expect(answered(joined.memory), name).toEqual({ ...(await stored(id)), merged: true });
      expect(joined.memory, name).toMatchObject(whole);

      const again = await remember(ctx, caller, { text: text.toLowerCase(), folder: FOLDER });
      expect(answered(again.memory), name).toEqual(await stored(id));
      expect(again.memory, name).toMatchObject(whole);

      const forgot = await forget(ctx, caller, { id, reason: 'Out of date' });
      expect(answered(forgot.memory), name).toEqual(await stored(id));
      expect(forgot.memory, name).toMatchObject({ ...whole, status: 'retired' });

      const restored = await restoreMemory(ctx, caller, id);
      expect(answered(restored), name).toEqual(await stored(id));
      expect(restored, name).toMatchObject({ ...whole, status: 'unreviewed' });
    }
  });
});
