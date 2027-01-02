// Task 16 (cloud): the loop reads a session's body through readSourceBody. The extraction and the
// skill check read a body in the transcripts store as one in the column and skip one removed at its
// keep time. The extraction fails, leaving the row for a later run, when this process has no
// transcripts store.
import { randomUUID } from 'node:crypto';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runExtraction } from '../../src/loop/extract.ts';
import { sessionsFor } from '../../src/loop/gates/skill.ts';
import { SourceBodyMissingError } from '../../src/sources/body.ts';
import { addSession, type BodyAt, setSummary, transcriptStore } from '../sources/stored-session.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';
import { addFile } from './propose-helpers.ts';

const SESSION =
  'user: Any news on Acme?\nassistant: Yes, we agreed the Acme renewal moves from March to April,\nand the tier stays Growth.\nuser: Good.';

let fx: LoopFixture;
const store = transcriptStore();
beforeAll(async () => {
  fx = await loopFixture();
}, 120_000);
afterAll(() => fx?.close());
beforeEach(async () => {
  // Extractions go with their sources.
  await fx.admin.execute(sql`delete from source_items where workspace_id = ${fx.kenso}`);
  await fx.admin.execute(
    sql`update loop_settings set paused_reason = null where workspace_id = ${fx.kenso}`,
  );
  fx.clock.now = new Date();
  fx.sent.length = 0;
  fx.provider.calls.length = 0;
  fx.provider.script([]);
});

const withStore = () => ({ ...fx.deps, transcripts: store });
/** A session in clients/acme, its body where `at` says. */
const session = (text: string, at: BodyAt) =>
  addSession(fx.admin, fx.ctx, store, { workspaceId: fx.kenso, folderId: fx.folderId, text, at });
const queue = async (sourceId: string) =>
  (
    await fx.one<{ id: string }>(
      sql`insert into extractions (workspace_id, source_item_id) values (${fx.kenso}, ${sourceId}) returning id`,
    )
  ).id;
const extraction = (id: string) =>
  fx.one<{ state: string; error_kind: string | null }>(
    sql`select state, error_kind from extractions where id = ${id}`,
  );
describe('the extraction', () => {
  it('reads a body in the transcripts store', async () => {
    const id = await queue((await session(SESSION, 'store')).id);
    fx.provider.script([{ answer: { items: [] } }]);
    await runExtraction(withStore(), { workspaceId: fx.kenso, extractionId: id });
    expect(fx.provider.calls).toHaveLength(1);
    expect(JSON.stringify(fx.provider.calls[0])).toContain(
      'the Acme renewal moves from March to April',
    );
    expect(await extraction(id)).toMatchObject({ state: 'done' });
  });

  it('skips a removed body with no model call', async () => {
    const id = await queue((await session(SESSION, 'removed')).id);
    await runExtraction(withStore(), { workspaceId: fx.kenso, extractionId: id });
    expect(fx.provider.calls).toHaveLength(0);
    expect(await extraction(id)).toEqual({ state: 'skipped', error_kind: 'content_removed' });
  });

  it('fails and leaves the row queued when this process has no transcripts store', async () => {
    const id = await queue((await session(SESSION, 'store')).id);
    await expect(
      runExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id }),
    ).rejects.toBeInstanceOf(SourceBodyMissingError);
    expect(fx.provider.calls).toHaveLength(0);
    expect(await extraction(id)).toMatchObject({ state: 'queued' });
  });
});

describe('the skill check', () => {
  it('reads sessions from the column and the store, and none that was removed', async () => {
    const name = `renewals-${randomUUID().slice(0, 8)}`;
    const nodeId = await addFile(fx, `notes/${name}-plan`, 'The renewals runbook.');
    const said = (where: string) => `user: we ran the ${name} skill, ${where}.`;
    await session(said('from the column'), 'column');
    await session(said('from the store'), 'store');
    await session(said('since removed'), 'removed');
    const texts = await withLoop(fx.deps.db, fx.kenso, (tx) =>
      sessionsFor(
        tx,
        withStore(),
        fx.kenso,
        { nodeId, improvementId: randomUUID(), memories: [] },
        name,
        5,
      ),
    );
    expect([...texts].sort()).toEqual([said('from the column'), said('from the store')].sort());
  });
});

describe('the skill check, once a body is removed (task 24)', () => {
  it('reads the summary of a removed session in place of its body', async () => {
    const name = `renewals-${randomUUID().slice(0, 8)}`;
    const nodeId = await addFile(fx, `notes/${name}-plan`, 'The renewals runbook.');
    const removed = await session(`user: we ran the ${name} skill.`, 'removed');
    const summary = {
      title: `Ran the ${name} skill`,
      text: 'Emailed the client first, then called.',
      refs: [`notes/${name}/SKILL.md`],
    };
    await setSummary(fx.admin, fx.ctx, fx.kenso, removed.id, summary);
    const texts = await withLoop(fx.deps.db, fx.kenso, (tx) =>
      sessionsFor(
        tx,
        withStore(),
        fx.kenso,
        { nodeId, improvementId: randomUUID(), memories: [] },
        name,
        5,
      ),
    );
    expect(texts).toEqual([[summary.title, summary.text, ...summary.refs].join('\n')]);
  });
});
