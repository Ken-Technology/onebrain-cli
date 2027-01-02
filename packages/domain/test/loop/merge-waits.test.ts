// DEV-33654: while the model endpoint rested, every try of a waiting row embedded its next candidate
// and searched its neighbours again, for a call that could not go out.
import { type Caller, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { putFolderMap } from '../../src/folder-map/index.ts';
import { runExtraction } from '../../src/loop/extract.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { saveLoopMemory } from '../../src/loop/save.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { dedupeKey, memoryScope } from '../../src/memories/keys.ts';
import { remember } from '../../src/memories/remember.ts';
import { reportOutcome } from '../../src/models/chain.ts';
import type { LoopDeps } from '../../src/types.ts';
import { addRule } from '../access-rules/helpers.ts';
import {
  AXIS,
  type MapFolders,
  mapFolders,
  setProfile,
  setTuned,
  workspaceAgent,
} from '../folder-map/helpers.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture, recordingDb, setEmbedding } from './helpers.ts';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

let fx: LoopFixture;
let t0 = 0;
let round = 0;
beforeAll(async () => {
  fx = await loopFixture({ env: { MODEL_DEFAULT: 'fake,fake-two' } });
});
afterAll(() => fx?.close());
beforeEach(async () => {
  round += 1;
  t0 = Date.now();
  fx.clock.now = new Date(t0);
  fx.provider.script([]);
  fx.vectors.clear();
  for (const name of ['fake', 'fake-two']) reportOutcome(name, fx.kenso, true);
  await fx.sql`
    update loop_settings set endpoint = 'fake', enabled = true, monthly_cap_cents = 500,
           paused_reason = null where workspace_id = ${fx.kenso}`;
});

/** Three failures in a row at `at`: the endpoint rests from then on (models/chain.ts). */
function rest(name = 'fake', at = fx.clock.now): void {
  for (let i = 0; i < 3; i += 1) reportOutcome(name, fx.kenso, false, at);
}

/** A live memory in clients/acme with this vector. */
async function memoryAt(text: string, vector: number[]): Promise<string> {
  const sourceItemId = await fx.addSource(`saved: ${text}`, { kind: 'agent_save' });
  const { memoryId } = await withLoop(fx.deps.db, fx.kenso, (tx, agentId) =>
    saveLoopMemory(tx, fx.deps, agentId, {
      text,
      kind: 'fact',
      folderNodeId: fx.folderId,
      ownerPrincipalId: null,
      sourceItemId,
      quote: text,
    }),
  );
  await fx.index({ kind: 'memory', id: memoryId });
  await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: memoryId }, vector);
  return memoryId;
}

/** A session whose extraction keeps `texts`, each its own quote, waiting to be merged. */
async function extracted(
  texts: string[],
  source: { folderId?: string; capturedBy?: string; covers?: Record<string, string> } = {},
): Promise<{ sourceId: string; extractionId: string }> {
  const sourceId = await fx.addSource(
    `user: any news?\nassistant: ${texts.join(' ')}`,
    source.folderId ? { folderId: source.folderId } : {},
  );
  if (source.capturedBy) {
    await fx.sql`update source_items set captured_by = ${source.capturedBy}, captured_prefix = ''
      where id = ${sourceId}`;
  }
  await queueExtractions(fx.deps, await fx.state());
  const { id } = await fx.one<{ id: string }>(
    sql`select id from extractions where source_item_id = ${sourceId}`,
  );
  fx.provider.script([
    { answer: { items: texts.map((text) => ({ text, quote: text, kind: 'fact' })) } },
  ]);
  // Asked about access rules, the model names those whose sentence `covers` has for a text. Each call
  // shows it some of them, numbered, so it answers by what it is asked.
  const provider: LoopDeps['provider'] = () => ({
    ...fx.provider,
    complete: (request, schema) => {
      if (request.schemaName === 'access_answer') {
        const rules = [...String(request.system).matchAll(/^(\d+)\. (.*)$/gm)];
        const named = (text: string) =>
          rules.filter((rule) => rule[2] === source.covers?.[text]).map((rule) => Number(rule[1]));
        const answers = texts.map((text, i) => ({ n: i + 1, rules: named(text), unsure: false }));
        fx.provider.script([{ answer: { answers } }]);
      }
      return fx.provider.complete(request, schema);
    },
  });
  await runExtraction({ ...fx.deps, provider }, { workspaceId: fx.kenso, extractionId: id });
  return { sourceId, extractionId: id };
}

/** One try of a row: what it asked the embedder, the vector searches and calls it made, how it ended. */
async function tryMerge(extractionId: string, over: Partial<LoopDeps> = {}) {
  const { db, statements } = recordingDb(fx.deps.db);
  let embedded = 0;
  const deps: LoopDeps = {
    ...fx.deps,
    ...over,
    db,
    embedder: async (workspaceId) => {
      const embedder = await fx.deps.embedder(workspaceId);
      return {
        ...embedder,
        embed: async (text, kind) => {
          embedded += 1;
          return embedder.embed(text, kind);
        },
      };
    },
  };
  const before = fx.provider.calls.length;
  const waited = await mergeExtraction(deps, { workspaceId: fx.kenso, extractionId }).then(
    () => null,
    (error: { reason?: string }) => error.reason ?? error,
  );
  return {
    waited,
    embedded,
    searched: statements.filter((statement) => statement.sql.includes('<=>')).length,
    calls: fx.provider.calls.length - before,
  };
}
const NOTHING = { embedded: 0, searched: 0, calls: 0 };

/** What the merge decided for a source's candidates, in order (the loop.merge events). */
const decisions = async (sourceId: string) =>
  (
    await fx.sql`
      select detail->>'decision' as decision from audit_events
       where workspace_id = ${fx.kenso} and action = 'loop.merge'
         and detail->>'sourceId' = ${sourceId} order by seq`
  ).map((row) => row.decision as string);
const stateOf = async (extractionId: string) =>
  (await fx.sql`select state from extractions where id = ${extractionId}`)[0]?.state as string;
const pause = async () =>
  (await fx.sql`select paused_reason from loop_settings where workspace_id = ${fx.kenso}`)[0]
    ?.paused_reason as string | null;

/** This test's own texts (the fixture is shared) and a memory that NEAR is close to. */
async function facts() {
  const texts = {
    first: `Initech signs its contracts in Berlin, round ${round}.`,
    near: `The Acme renewal moved to May, round ${round}.`,
    last: `Globex pays its invoices within sixty days, round ${round}.`,
  };
  const axis = 10 * round;
  fx.vectors.set(texts.first, axisVector(axis + 3));
  fx.vectors.set(texts.near, axisVector(axis, 0.5));
  fx.vectors.set(texts.last, axisVector(axis + 6));
  const known = await memoryAt(`The Acme renewal is in April, round ${round}.`, axisVector(axis));
  return { ...texts, known };
}

describe('a row that waited for the model', () => {
  it.each([
    ['10 minutes', 10 * MINUTE],
    ['30 seconds', 30 * SECOND],
  ])(
    'embeds and searches nothing at its later tries in a rest of %s, and is merged after it',
    async (_, restMs) => {
      const { first, near, last, known } = await facts();
      const { sourceId, extractionId } = await extracted([first, near, last]);
      const env = { ...fx.deps.env, LOOP_THRESHOLDS: { fallbackWindowMs: restMs } };
      const attempt = () => tryMerge(extractionId, { env });
      rest();

      // The first try saves the fact that needs no call, and stops at the one that does.
      expect(await attempt()).toMatchObject({ waited: 'no_endpoint', embedded: 2, calls: 0 });
      expect(await decisions(sourceId)).toEqual(['new']);

      const enc = () =>
        fx.sql`select state, candidates_enc from extractions where id = ${extractionId}`;
      const row = await enc();
      for (const part of [0.2, 0.5, 0.9]) {
        fx.clock.now = new Date(t0 + restMs * part);
        await fx.sql`update loop_settings set paused_reason = null where workspace_id = ${fx.kenso}`;
        expect(await attempt()).toEqual({ waited: 'no_endpoint', ...NOTHING });
        expect(await pause()).toBe('endpoint');
      }
      expect(await enc()).toEqual(row);

      // The rest is over: the call goes out, and the facts after it are saved.
      fx.clock.now = new Date(t0 + restMs);
      fx.provider.script([{ answer: { decision: 'corrects', memoryId: known } }]);
      expect(await attempt()).toMatchObject({ waited: null, embedded: 2, calls: 1 });
      expect(await decisions(sourceId)).toEqual(['new', 'corrects', 'new']);
      expect(await stateOf(extractionId)).toBe('done');
      expect(await pause()).toBeNull();
    },
  );

  it('still embeds and searches nothing in the next rest, when no try came between the two', async () => {
    const { near } = await facts();
    const { extractionId } = await extracted([near]);
    rest();
    expect(await tryMerge(extractionId)).toMatchObject({ embedded: 1 });
    fx.clock.now = new Date(t0 + 11 * MINUTE);
    rest();
    expect(await tryMerge(extractionId)).toEqual({ waited: 'no_endpoint', ...NOTHING });
  });

  it('goes on at once when its next text was saved meanwhile: that needs no call', async () => {
    const { near, last } = await facts();
    const { sourceId, extractionId } = await extracted([near, last]);
    rest();
    await tryMerge(extractionId);
    await remember(fx.ctx, fx.asA, { text: near, folder: 'clients/acme' });

    expect(await tryMerge(extractionId)).toMatchObject({ waited: null, embedded: 1, calls: 0 });
    expect(await decisions(sourceId)).toEqual(['same', 'new']);
    expect(await stateOf(extractionId)).toBe('done');
  });

  it('is skipped at once when its folder was deleted meanwhile', async () => {
    const { near } = await facts();
    const { extractionId } = await extracted([near]);
    rest();
    await tryMerge(extractionId);
    await fx.sql`update nodes set deleted_at = now() where id = ${fx.folderId}`;
    try {
      expect(await tryMerge(extractionId)).toEqual({ waited: null, ...NOTHING });
      expect(await stateOf(extractionId)).toBe('skipped');
    } finally {
      await fx.sql`update nodes set deleted_at = null where id = ${fx.folderId}`;
    }
  });

  it('waits for the cap the same way, and runs once an admin raises it', async () => {
    const { near } = await facts();
    const { sourceId, extractionId } = await extracted([near]);
    const cap = (cents: number) =>
      fx.sql`update loop_settings set monthly_cap_cents = ${cents} where workspace_id = ${fx.kenso}`;
    await cap(0);
    expect(await tryMerge(extractionId)).toMatchObject({ waited: 'cap', embedded: 1 });
    expect(await tryMerge(extractionId)).toEqual({ waited: 'cap', ...NOTHING });
    expect(await pause()).toBe('cap');

    await cap(500);
    fx.provider.script([{ answer: { decision: 'different', memoryId: null } }]);
    expect(await tryMerge(extractionId)).toMatchObject({ waited: null, calls: 1 });
    expect(await decisions(sourceId)).toEqual(['different']);
    expect(await pause()).toBeNull();
  });

  it('does nothing while the loop is off, and waits on or runs once it is on again', async () => {
    const { near } = await facts();
    const { extractionId } = await extracted([near]);
    rest();
    await tryMerge(extractionId);
    const on = (enabled: boolean) =>
      fx.sql`update loop_settings set enabled = ${enabled} where workspace_id = ${fx.kenso}`;
    await on(false);
    expect(await tryMerge(extractionId)).toEqual({ waited: null, ...NOTHING });
    expect(await stateOf(extractionId)).toBe('extracted');
    await on(true);
    expect(await tryMerge(extractionId)).toEqual({ waited: 'no_endpoint', ...NOTHING });
    fx.clock.now = new Date(t0 + 11 * MINUTE);
    fx.provider.script([{ answer: { decision: 'different', memoryId: null } }]);
    expect(await tryMerge(extractionId)).toMatchObject({ waited: null, calls: 1 });
  });

  it('waits only while no endpoint may be called: a second one takes the row at once', async () => {
    const { near } = await facts();
    const { extractionId } = await extracted([near]);
    await fx.sql`update loop_settings set endpoint = null where workspace_id = ${fx.kenso}`;
    rest('fake');
    rest('fake-two');
    expect(await tryMerge(extractionId)).toMatchObject({ waited: 'no_endpoint', embedded: 1 });
    expect(await tryMerge(extractionId)).toEqual({ waited: 'no_endpoint', ...NOTHING });

    reportOutcome('fake-two', fx.kenso, true); // the first one still rests
    fx.provider.script([{ answer: { decision: 'different', memoryId: null } }]);
    expect(await tryMerge(extractionId)).toMatchObject({ waited: null, calls: 1 });
    const used = await fx.sql`
      select 1 from model_usage
       where workspace_id = ${fx.kenso} and job_kind = 'merge' and endpoint = 'fake-two'`;
    expect(used).toHaveLength(1);
  });
});

describe('a row whose candidates the folder map places by similarity', () => {
  let folders: MapFolders;
  let agent: Caller;
  beforeAll(async () => {
    folders = await mapFolders(fx);
    agent = await workspaceAgent(
      fx,
      'waits-agents',
      [folders.sessions, folders.inbox, folders.engineering, folders.sales],
      testCaller,
    );
    await putFolderMap(fx.ctx, fx.asAdmin, {
      landing: 'inbox',
      entries: [
        { folder: 'engineering', description: 'the platform', repos: [], similarity: true },
      ],
    });
    await setProfile(fx, folders.engineering, AXIS.engineering);
    await setTuned(fx, 0.6, 0.1);
  });
  afterEach(() => fx.sql`delete from access_rules where workspace_id = ${fx.kenso}`);

  /**
   * A row that waits for the model at `near`, close to a memory in engineering, with `last` after
   * it. `rule`: the sentence of the access rule that covers `near`.
   */
  async function waitingRow(rule = '') {
    const near = `The gateway retries a 502 three times, round ${round}.`;
    const last = `Deploys leave on the release train, round ${round}.`;
    fx.vectors.set(near, axisVector(AXIS.engineering, 0.3));
    fx.vectors.set(last, axisVector(700 + round));
    const { memory } = await remember(fx.ctx, fx.asAdmin, {
      text: `The gateway retries a 502 twice, round ${round}.`,
      folder: 'engineering',
    });
    await fx.index({ kind: 'memory', id: memory.id });
    await setEmbedding(
      fx.sql,
      fx.kenso,
      { kind: 'memory', id: memory.id },
      axisVector(AXIS.engineering),
    );
    const row = await extracted([near, last], {
      folderId: folders.sessions,
      capturedBy: agent.principalId,
      covers: { [near]: rule },
    });
    rest();
    expect(await tryMerge(row.extractionId)).toMatchObject({ waited: 'no_endpoint', embedded: 1 });
    expect(await tryMerge(row.extractionId)).toEqual({ waited: 'no_endpoint', ...NOTHING });
    return { ...row, near };
  }

  it('goes on at once when its next text was saved meanwhile in the folder it goes to', async () => {
    const { near, sourceId, extractionId } = await waitingRow();
    await remember(fx.ctx, fx.asAdmin, { text: near, folder: 'engineering' });
    expect(await tryMerge(extractionId)).toMatchObject({ waited: null, calls: 0 });
    expect(await decisions(sourceId)).toEqual(['same', 'new']);
    expect(await stateOf(extractionId)).toBe('done');
  });

  // Two access rules, and the next text is under the first of them, or under none.
  const PAY = 'What we pay people';
  const ACME = 'Anything about Acme';
  async function ruledRow(under: 'pay' | 'none') {
    const ctx = { db: fx.admin, keys: fx.keys };
    const rule = (sentence: string, who: string) =>
      addRule(ctx, { workspaceId: fx.kenso, sentence, principalIds: [who] });
    const pay = await rule(PAY, fx.a);
    const acme = await rule(ACME, fx.b);
    const row = await waitingRow(under === 'pay' ? PAY : '');
    /** Another session said the same meanwhile, and `keys` say who sees it. */
    const savedFor = async (keys: string[]) => {
      const sourceItemId = await fx.addSource(`meanwhile: ${row.near}`, {
        folderId: folders.sessions,
      });
      const { memoryId } = await withLoop(fx.deps.db, fx.kenso, (tx, agentId) =>
        saveLoopMemory(tx, fx.deps, agentId, {
          text: row.near,
          kind: 'fact',
          folderNodeId: folders.engineering,
          ownerPrincipalId: null,
          sourceItemId,
          quote: row.near,
          access: { keys, state: 'decided', person: fx.b },
        }),
      );
      return memoryId;
    };
    return { ...row, pay, acme, savedFor };
  }

  it('goes on at once when its next text was saved meanwhile for the same readers', async () => {
    const { pay, savedFor, sourceId, extractionId } = await ruledRow('pay');
    const saved = await savedFor([pay]);
    expect(await tryMerge(extractionId)).toMatchObject({ waited: null, calls: 0 });
    expect(await decisions(sourceId)).toEqual(['same', 'new']);
    expect(await stateOf(extractionId)).toBe('done');
    const [quotes] = await fx.sql`
      select count(*)::int as n from memory_evidence where memory_id = ${saved}`;
    expect(quotes?.n).toBe(2);
  });

  it.each(['everyone', 'the readers of another rule', 'its person, with the key of an open one'])(
    'waits on when the same words were saved meanwhile for %s, and says them again for its own readers',
    async (who) => {
      const under = who.startsWith('its person') ? 'none' : 'pay';
      const { near, pay, acme, savedFor, sourceId, extractionId } = await ruledRow(under);
      let saved: string;
      if (who === 'everyone') saved = await savedFor([]);
      else if (who === 'the readers of another rule') saved = await savedFor([acme]);
      else {
        // As a save has it that ran while the first rule was switched on.
        const { memory } = await remember(fx.ctx, fx.asB, { text: near, folder: 'engineering' });
        saved = memory.id;
        const open = await fx.admin.transaction((tx) =>
          dedupeKey(tx, fx.ctx, fx.kenso, memoryScope(folders.engineering, null, null), near),
        );
        await fx.sql`update memories set dedupe_key = ${open} where id = ${saved}`;
      }
      expect(await tryMerge(extractionId)).toEqual({ waited: 'no_endpoint', ...NOTHING });
      expect(await decisions(sourceId)).toEqual([]);

      fx.clock.now = new Date(t0 + 11 * MINUTE);
      const other = { answer: { decision: 'different', memoryId: null } };
      fx.provider.script([other, other]);
      expect(await tryMerge(extractionId)).toMatchObject({ waited: null });
      expect(await stateOf(extractionId)).toBe('done');
      const own = await fx.sql`
        select m.access_keys as keys from memories m join memory_evidence e on e.memory_id = m.id
         where e.source_item_id = ${sourceId} and m.id <> ${saved}`;
      expect(own).toHaveLength(2);
      if (under === 'pay') expect(own.map((row) => row.keys)).toContainEqual([pay]);
    },
  );
});
