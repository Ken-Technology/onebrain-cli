import type { Caller } from '@onebrain/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError } from '../../src/errors.ts';
import { writeFileVersion } from '../../src/files/put.ts';
import { remember } from '../../src/memories/remember.ts';
import type { Ctx } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';

let fx: LoopFixture;
let asAgent: Caller;
const vectors = new Map<string, number[]>();
let embedding: Ctx;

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
  embedding = {
    ...fx.ctx,
    embed: async (text: string) => {
      const vector = vectors.get(text);
      if (!vector) throw new Error(`no vector set for: ${text}`);
      return { embedding: vector, modelId: 'fake' };
    },
  };
});
afterAll(() => fx?.close());

/**
 * A file a@test writes at `path` with `body` (no heading, so the chunk's text is the body),
 * chunked with `vector`; its node id.
 */
async function file(path: string, body: string, vector: number[]): Promise<string> {
  const written = await writeFileVersion(fx.ctx, fx.asA, {
    path,
    body: `${body}\n`,
    baseVersion: 0,
  });
  if ('improvement' in written) throw new Error('the write became a proposal');
  await fx.index({ kind: 'file_version', id: written.versionId }, vector);
  return written.file.id;
}

async function save(who: Caller, text: string, vector: number[], folder: string | null) {
  vectors.set(text, vector);
  try {
    const { memory } = await remember(embedding, who, folder ? { text, folder } : { text });
    return { outcome: 'saved', id: memory.id };
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    return { outcome: error.code, duplicateOf: error.extra.duplicateOf };
  }
}

describe('knownInFile: text a file directly in the save folder already says (D14, rule 13)', () => {
  it('refuses a save at DEDUPE_SIMILARITY or more to a file chunk in the save folder, with the same facts, with 409 already_known and the file', async () => {
    const id = await file('clients/acme/pricing.md', 'Acme pays $30 a month.', axisVector(200));
    expect(
      await save(asAgent, 'Acme is billed $30 monthly.', axisVector(200, 0.3), 'clients/acme'),
    ).toEqual({
      outcome: 'already_known',
      duplicateOf: { kind: 'file', id, path: 'clients/acme/pricing.md' },
    });
  });

  it('refuses a person too: only the phrasing rules skip tier 1', async () => {
    await file('clients/acme/contacts.md', 'Acme has three buyers.', axisVector(210));
    expect(
      (await save(fx.asA, 'Three people buy at Acme.', axisVector(210, 0.2), 'clients/acme'))
        .outcome,
    ).toBe('already_known');
  });

  it('does not count a file in a folder under the save folder: a subfolder may have fewer readers (task 115)', async () => {
    await file('clients/acme/notes/kickoff.md', 'The kickoff was in May.', axisVector(220));
    expect(
      (await save(asAgent, 'Kickoff happened in May.', axisVector(220, 0.3), 'clients/acme'))
        .outcome,
    ).toBe('saved');
  });

  it('compares sentence by sentence: one sentence that says it is enough, another number is not (task 115)', async () => {
    const id = await file(
      'clients/acme/billing.md',
      'Acme has 40 seats. Acme pays $30 a month. Renewal is in March.',
      axisVector(280),
    );
    expect(
      await save(asAgent, 'Acme is billed $30 monthly.', axisVector(280, 0.2), 'clients/acme'),
    ).toEqual({
      outcome: 'already_known',
      duplicateOf: { kind: 'file', id, path: 'clients/acme/billing.md' },
    });
    await file(
      'clients/acme/billing-old.md',
      'Acme had 40 seats. Acme paid $25 a month. Renewal was in March.',
      axisVector(290),
    );
    expect(
      (await save(asAgent, 'Acme pays $30 monthly.', axisVector(290, 0.2), 'clients/acme')).outcome,
    ).toBe('saved');
  });

  it('stores a correction with no number: another owner (task 115)', async () => {
    await file('clients/acme/owner.md', 'Dana owns the Acme account.', axisVector(300));
    expect(
      (await save(asAgent, 'Lee owns the Acme account.', axisVector(300, 0.2), 'clients/acme'))
        .outcome,
    ).toBe('saved');
    expect(
      (
        await save(
          asAgent,
          'Dana is the owner of the Acme account.',
          axisVector(300, 0.2),
          'clients/acme',
        )
      ).outcome,
    ).toBe('already_known');
  });

  it('stores a save that changes a number the file states: a correction, not known', async () => {
    await file('clients/acme/seats.md', 'Renewal is $30 per seat.', axisVector(270));
    expect(
      (await save(asAgent, 'Renewal is $25 per seat.', axisVector(270, 0.2), 'clients/acme'))
        .outcome,
    ).toBe('saved'); // 0.981, and $25 is not $30
    expect(
      (await save(asAgent, 'Each seat renews at $30.', axisVector(270, 0.25), 'clients/acme'))
        .outcome,
    ).toBe('already_known'); // 0.970, the same $30
  });

  it('saves under DEDUPE_SIMILARITY, beside a file in a parent or another folder, privately, and with no vector', async () => {
    await file('clients/acme/terms.md', 'Acme signs yearly.', axisVector(230));
    await file('clients/overview.md', 'We have twelve clients.', axisVector(240));
    expect(
      (await save(asAgent, 'Acme signs every year.', axisVector(230, 0.5), 'clients/acme')).outcome,
    ).toBe('saved'); // 0.894
    expect(
      (await save(asAgent, 'Twelve clients work with us.', axisVector(240, 0.2), 'clients/acme'))
        .outcome,
    ).toBe('saved'); // the file is in clients/, a parent of the save folder
    expect(
      (await save(asAgent, 'Acme signs once yearly.', axisVector(230, 0.2), null)).outcome,
    ).toBe('saved');
    const blind = await remember(fx.ctx, asAgent, {
      text: 'Acme signs once a year.',
      folder: 'clients/acme',
    });
    expect(blind.created).toBe(true); // fx.ctx embeds nothing
  });

  it('compares only the current version of a file', async () => {
    const path = 'clients/acme/plan.md';
    const first = await writeFileVersion(fx.ctx, fx.asA, {
      path,
      body: 'Acme is on plan one.\n',
      baseVersion: 0,
    });
    if ('improvement' in first) throw new Error('proposal');
    await fx.index({ kind: 'file_version', id: first.versionId }, axisVector(250));
    const second = await writeFileVersion(fx.ctx, fx.asA, {
      path,
      body: 'Acme is on plan two.\n',
      baseVersion: first.file.version,
    });
    if ('improvement' in second) throw new Error('proposal');
    await fx.index({ kind: 'file_version', id: second.versionId }, axisVector(260));
    expect(
      (await save(asAgent, 'Acme uses plan one.', axisVector(250, 0.2), 'clients/acme')).outcome,
    ).toBe('saved');
    expect(
      (await save(asAgent, 'Acme uses plan two.', axisVector(260, 0.2), 'clients/acme')).outcome,
    ).toBe('already_known');
  });

  // Each file is known first, so what changes is the one thing the case is about (DEV-32888).
  it.each([
    [
      'a deleted file',
      310,
      (id: string) => fx.sql`update nodes set deleted_at = now() where id = ${id}`,
    ],
    [
      'a version no longer current, whose chunks the chunk job has yet to replace',
      315,
      (id: string) =>
        fx.sql`update nodes set current_version = current_version + 1 where id = ${id}`,
    ],
    [
      'a chunk whose vector is null: its text was refused by the model',
      320,
      (id: string) => fx.sql`update chunk_embeddings set embedding = null where node_id = ${id}`,
    ],
    [
      "another model's vector",
      330,
      (id: string) => fx.sql`update chunk_embeddings set model_id = 'other' where node_id = ${id}`,
    ],
  ])('compares nothing with %s', async (_, axis, change) => {
    const id = await file(`clients/acme/gone-${axis}.md`, `Lot ${axis} is sold.`, axisVector(axis));
    const again = () =>
      save(asAgent, `Lot ${axis} was sold.`, axisVector(axis, 0.2), 'clients/acme');
    expect(await again()).toMatchObject({ outcome: 'already_known', duplicateOf: { id } });
    await change(id);
    expect((await again()).outcome).toBe('saved');
  });

  it('never names a file the saver cannot read, and names the next nearest one they can', async () => {
    const hidden = await file('clients/acme/hidden.md', 'Lot 340 is sold.', axisVector(340));
    const open = await file('clients/acme/open.md', 'Lot 340 is sold.', axisVector(340, 0.1));
    // No route restricts a file on its own today (its access is null): row-level security holds
    // here whatever the row says.
    await fx.sql`update nodes set access = 'restricted' where id = ${hidden}`;
    const again = (who: Caller) =>
      save(who, 'Lot 340 was sold.', axisVector(340, -0.1), 'clients/acme');
    expect(await again(fx.asAdmin)).toMatchObject({ duplicateOf: { id: hidden } });
    expect(await again(asAgent)).toEqual({
      outcome: 'already_known',
      duplicateOf: { kind: 'file', id: open, path: 'clients/acme/open.md' },
    });
    await fx.sql`update nodes set access = 'restricted' where id = ${open}`;
    expect((await again(asAgent)).outcome).toBe('saved');
  });
});
