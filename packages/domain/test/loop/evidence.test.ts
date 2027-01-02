import { randomUUID } from 'node:crypto';
import { type Caller, withLoop, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decryptField, encryptField } from '../../src/crypto/index.ts';
import { memoryEvidence } from '../../src/loop/hooks/evidence.ts';
import { saveLoopMemory } from '../../src/loop/save.ts';
import { hasLinkOrImage } from '../../src/loop/strip.ts';
import { getMemory } from '../../src/memories/get.ts';
import { remember } from '../../src/memories/remember.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';

const TEXT = 'The Acme renewal moves to April.';
const SESSION = 'user: when is acme up?\nassistant: ok so renewal is april now, not march';
const SESSION_QUOTE = 'ok so renewal is april now, not march';
const UPLOAD = 'Contract addendum: renewal date April 1. Signed by both sides.';
const UPLOAD_QUOTE = 'Contract addendum: renewal date April 1.';
const PRIVATE = 'user: between us, acme renews in april';
const PRIVATE_QUOTE = 'between us, acme renews in april';
const LINKED_QUOTE =
  'Signed [the addendum](https://example.com/acme) ![scan](https://example.com/scan.png)';

let fx: LoopFixture;
let session: string; // a session in clients/acme that happened on 3 March 2026
let upload: string; // an upload in clients/acme from 10 March 2026
let privateSession: string; // a@test's private session
let acme: string; // the memory in clients/acme both sources support
let mine: string; // the private memory a@test's session gave

/** One candidate saved by the loop where its source is, as the merge job does. */
const save = (input: {
  text: string;
  quote: string;
  sourceItemId: string;
  folderNodeId: string | null;
  ownerPrincipalId: string | null;
}) =>
  withLoop(fx.deps.db, fx.kenso, (tx, agentId) =>
    saveLoopMemory(tx, fx.deps, agentId, { kind: 'decision', ...input }),
  );

/** The memory_evidence rows a caller's own transaction can select, as plain objects. */
const visibleRows = (caller: Caller) =>
  withPrincipal(fx.ctx.db, caller, async (tx) =>
    (
      await tx.execute<{ memory_id: string; source_item_id: string }>(
        sql`select memory_id, source_item_id from memory_evidence`,
      )
    ).map((row) => ({ memoryId: row.memory_id, sourceId: row.source_item_id })),
  );

beforeAll(async () => {
  fx = await loopFixture();
  // clients/acme as in the acceptance test: restricted, a@test may edit it, b@test cannot read it.
  await fx.admin.execute(sql`update nodes set access = 'restricted' where id = ${fx.folderId}`);
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    values (${fx.kenso}, ${fx.folderId}, 'principal', ${fx.a}, 'edit')`);
  upload = await fx.addSource(UPLOAD, { kind: 'upload' });
  session = await fx.addSource(SESSION);
  privateSession = await fx.addSource(PRIVATE, { folderId: null, owner: fx.a });
  await fx.admin.execute(
    sql`update source_items set occurred_at = '2026-03-03T09:00:00Z' where id = ${session}`,
  );
  await fx.admin.execute(
    sql`update source_items set occurred_at = '2026-03-10T09:00:00Z' where id = ${upload}`,
  );
  const inAcme = { folderNodeId: fx.folderId, ownerPrincipalId: null };
  // The upload first, so the order checked below is by the sources' time, not by insertion.
  acme = (await save({ text: TEXT, quote: UPLOAD_QUOTE, sourceItemId: upload, ...inAcme }))
    .memoryId;
  await save({ text: TEXT, quote: SESSION_QUOTE, sourceItemId: session, ...inAcme });
  // a@test's private session says the same thing. By the place rule it is a second, private memory.
  mine = (
    await save({
      text: TEXT,
      quote: PRIVATE_QUOTE,
      sourceItemId: privateSession,
      folderNodeId: null,
      ownerPrincipalId: fx.a,
    })
  ).memoryId;
});

afterAll(async () => {
  await fx?.close();
});

describe('memoryEvidence', () => {
  it("gives a reader of the memory its kind and every quote, decrypted, with each source's kind and time, oldest first", async () => {
    const expected = [
      {
        sourceId: session,
        sourceKind: 'session',
        quote: SESSION_QUOTE,
        at: '2026-03-03T09:00:00.000Z',
      },
      {
        sourceId: upload,
        sourceKind: 'upload',
        quote: UPLOAD_QUOTE,
        at: '2026-03-10T09:00:00.000Z',
      },
    ];
    const read = await getMemory(fx.ctx, fx.asA, { id: acme });
    expect(read).toMatchObject({ text: TEXT, folder: 'clients/acme', kind: 'decision' });
    expect(read.evidence).toEqual(expected);
    // An admin reads every shared folder, so the same quotes.
    expect((await getMemory(fx.ctx, fx.asAdmin, { id: acme })).evidence).toEqual(expected);
  });

  it('gives b@test, who cannot read clients/acme, not_found for the memory and no evidence row, not even from memory_evidence directly', async () => {
    await expect(getMemory(fx.ctx, fx.asB, { id: acme })).rejects.toMatchObject({
      code: 'not_found',
    });
    // The policy, not the caller of memoryEvidence, keeps the quotes: b@test's own transaction
    // selects no row, and the function called there with the memory's id returns nothing.
    expect(await visibleRows(fx.asB)).toHaveLength(0);
    const direct = await withPrincipal(fx.ctx.db, fx.asB, (tx) =>
      memoryEvidence(tx, fx.ctx, fx.kenso, acme),
    );
    expect(direct).toEqual([]);
    // The same select as a@test sees the rows of every memory a@test reads, the private one included.
    expect((await visibleRows(fx.asA)).map((row) => row.sourceId).sort()).toEqual(
      [session, upload, privateSession].sort(),
    );
  });

  it('never shows a private session of someone else as evidence of a memory they can read', async () => {
    expect(mine).not.toBe(acme);
    // The admin reads the shared memory, and its quotes come from clients/acme only ...
    const shared = await getMemory(fx.ctx, fx.asAdmin, { id: acme });
    expect(shared.evidence.map((item) => item.sourceId)).not.toContain(privateSession);
    // ... gets not_found for a@test's private memory, and selects none of its rows directly.
    await expect(getMemory(fx.ctx, fx.asAdmin, { id: mine })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect((await visibleRows(fx.asAdmin)).map((row) => row.memoryId)).not.toContain(mine);
    // Its owner reads it with its quote.
    expect((await getMemory(fx.ctx, fx.asA, { id: mine })).evidence).toEqual([
      {
        sourceId: privateSession,
        sourceKind: 'session',
        quote: PRIVATE_QUOTE,
        at: expect.any(String),
      },
    ]);
    // For everyone, every evidence row they can select names a source they can read.
    for (const caller of [fx.asAdmin, fx.asA, fx.asB]) {
      const rows = await withPrincipal(fx.ctx.db, caller, (tx) =>
        tx.execute<{ readable: boolean }>(sql`
          select exists (select 1 from source_items s where s.id = e.source_item_id) as readable
          from memory_evidence e`),
      );
      expect(rows.filter((row) => !row.readable)).toHaveLength(0);
    }
  });

  it('gives a memory a person saved kind null and evidence []', async () => {
    const { memory } = await remember(fx.ctx, fx.asA, {
      text: 'Acme pays yearly.',
      folder: 'clients/acme',
    });
    expect(await getMemory(fx.ctx, fx.asA, { id: memory.id })).toMatchObject({
      kind: null,
      evidence: [],
    });
  });

  it('serves a quote without its links and images, whatever quote saveLoopMemory was handed', async () => {
    // applyExtraction makes a quote storable before merge saves it; saveLoopMemory stores what it
    // is given. This hands it a quote with a link and an image, as a careless caller could.
    const source = await fx.addSource(`notes: ${LINKED_QUOTE}`);
    const { memoryId } = await save({
      text: 'Acme signed the addendum.',
      quote: LINKED_QUOTE,
      sourceItemId: source,
      folderNodeId: fx.folderId,
      ownerPrincipalId: null,
    });
    const [shown] = (await getMemory(fx.ctx, fx.asA, { id: memoryId })).evidence;
    expect(shown?.quote).toContain('the addendum');
    expect(shown?.quote).not.toContain('example.com');
    expect(hasLinkOrImage(shown?.quote ?? '')).toBe(false);
    // The row is unchanged: the read strips, it does not rewrite.
    const [row] = await fx.admin.execute<{ id: string; quote_enc: Buffer }>(
      sql`select id, quote_enc from memory_evidence where memory_id = ${memoryId}`,
    );
    const stored = await fx.admin.transaction((tx) =>
      decryptField(
        tx,
        fx.ctx,
        fx.kenso,
        'memory_evidence.quote_enc',
        row?.id as string,
        row?.quote_enc as Buffer,
      ),
    );
    expect(stored).toBe(LINKED_QUOTE);
  });

  it('keeps a quote and its source id when the caller cannot see the source row, with kind unknown', async () => {
    // The loop never writes this: test 3 holds that a memory's evidence comes from its own place.
    // It is built here as the superuser to pin that a quote is seen with its memory, as the
    // memory's own text is, and that the reader still gets nothing of the source but its id.
    const [clients] = await fx.admin.execute<{ id: string }>(
      sql`select id from nodes where workspace_id = ${fx.kenso} and path = 'clients'`,
    );
    const parent = (clients as { id: string }).id;
    const [beta] = await fx.admin.execute<{ id: string }>(sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      values (${fx.kenso}, ${parent}, 'folder', 'beta', 'clients/beta', ${`{${parent}}`}::uuid[],
              ${fx.adminId}, 'workspace', 'restricted', 'inherit')
      returning id`);
    const hidden = await fx.addSource('beta call: renewal in april', {
      folderId: (beta as { id: string }).id,
    });
    const hiddenQuote = 'renewal in april';
    await fx.admin.transaction(async (tx) => {
      const id = randomUUID();
      const quoteEnc = Buffer.from(
        await encryptField(tx, fx.ctx, fx.kenso, 'memory_evidence.quote_enc', id, hiddenQuote),
      );
      await tx.execute(sql`
        insert into memory_evidence (id, workspace_id, memory_id, source_item_id, quote_enc)
        values (${id}, ${fx.kenso}, ${acme}, ${hidden}, ${quoteEnc})`);
    });
    try {
      const [recorded] = await fx.admin.execute<{ created_at: string | Date }>(
        sql`select created_at from memory_evidence where source_item_id = ${hidden}`,
      );
      // a@test reads the memory but not clients/beta, so not the source.
      const seen = await withPrincipal(fx.ctx.db, fx.asA, (tx) =>
        tx.execute(sql`select id from source_items where id = ${hidden}`),
      );
      expect(seen).toHaveLength(0);
      const forA = (await getMemory(fx.ctx, fx.asA, { id: acme })).evidence;
      expect(forA.find((item) => item.sourceId === hidden)).toEqual({
        sourceId: hidden,
        sourceKind: 'unknown',
        quote: hiddenQuote,
        at: new Date((recorded as { created_at: string | Date }).created_at).toISOString(),
      });
      // The admin reads clients/beta, so gets the source's kind.
      const forAdmin = (await getMemory(fx.ctx, fx.asAdmin, { id: acme })).evidence;
      expect(forAdmin.find((item) => item.sourceId === hidden)?.sourceKind).toBe('session');
    } finally {
      await fx.admin.execute(sql`delete from memory_evidence where source_item_id = ${hidden}`);
    }
  });

  it('drops the quote of a deleted source and keeps the memory with its other quotes', async () => {
    // Spec addition 5 and acceptance step 32: the foreign key takes a deleted source's quotes, and
    // nothing here keeps a copy. Last, because it deletes the upload the tests above read.
    await fx.admin.execute(sql`delete from source_items where id = ${upload}`);
    const read = await getMemory(fx.ctx, fx.asA, { id: acme });
    expect(read.evidence).toEqual([
      {
        sourceId: session,
        sourceKind: 'session',
        quote: SESSION_QUOTE,
        at: '2026-03-03T09:00:00.000Z',
      },
    ]);
  });
});
