// From a second review (DEV-20545), kept as a regression test.
//
// The S1 fix (clearCentroids, erasure/run.ts) sets a map folder's centroid to null when an
// erasure deletes one of its memories, and leaves the tuned floor and margin as they are. So
// similarity routing stays on with profiles the tuning never measured:
// 1. A similarity-off folder (finance) blocks by folder_score(..., true): the higher of its
//    description's cosine and its centroid's. With the centroid gone it blocks by its line alone,
//    so a memory that looks like finance's memories (but not like its one-line description) is no
//    longer blocked, and similarity files it in a team folder: the anti-goal "a sensitive memory
//    landing where the whole team can read it".
// 2. The centroid stays null for the whole erasure (every pass over memories, forgotten, quotes,
//    files and chunks) and until the folder-profiles job it queues at the end has run.
import { randomUUID } from 'node:crypto';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { runErasure } from '../../src/erasure/run.ts';
import { putFolderMap } from '../../src/folder-map/index.ts';
import { remember } from '../../src/memories/remember.ts';
import type { Ctx } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';
import {
  AXIS,
  type MapFolders,
  mapFolders,
  setProfile,
  setTuned,
  workspaceAgent,
} from './helpers.ts';

let fx: LoopFixture;
let folders: MapFolders;
let agent: Caller;
const vectors = new Map<string, number[]>();
let embedding: Ctx;
const TERM = 'Ottoline Brackenbury';
// finance's line embeds on axis 30; its filed memories (its centroid) sit on axis 31.
const FINANCE_MEMORIES = 31;

/** A unit vector halfway between two axes. */
const between = (a: number, b: number) =>
  Array.from({ length: 1024 }, (_, i) => (i === a || i === b ? Math.SQRT1_2 : 0));

beforeAll(async () => {
  fx = await loopFixture();
  folders = await mapFolders(fx);
  agent = await workspaceAgent(
    fx,
    'kenso-agents',
    [folders.inbox, folders.engineering],
    testCaller,
  );
  embedding = {
    ...fx.ctx,
    embed: async (text: string) => ({
      embedding: vectors.get(text) ?? axisVector(900),
      modelId: 'fake',
    }),
  };
});
afterAll(() => fx?.close());

const save = async (caller: Caller, text: string, vector: number[], folder?: string) => {
  vectors.set(text, vector);
  return (await remember(embedding, caller, folder ? { text, folder } : { text })).memory;
};

describe('rvE2-S1b: an erasure does not leave similarity on with a blocker it emptied', () => {
  it('still sends a finance-like memory to the landing folder after an erasure in finance', async () => {
    await putFolderMap(fx.ctx, fx.asAdmin, {
      landing: 'inbox',
      entries: [
        { folder: 'engineering', description: 'the platform', repos: [], similarity: true },
        { folder: 'finance', description: 'investors', repos: [], similarity: false },
      ],
    });
    await setProfile(fx, folders.engineering, AXIS.engineering);
    await setProfile(fx, folders.finance, AXIS.finance);
    // As the job leaves it: finance's centroid is the mean of its filed memories, not its line.
    await fx.admin.execute(sql`
      update folder_profiles p set centroid = ${`[${axisVector(FINANCE_MEMORIES).join(',')}]`}::halfvec(1024)
        from folder_map_entries e
       where e.id = p.entry_id and e.workspace_id = ${fx.kenso} and e.folder_node_id = ${folders.finance}`);
    await setTuned(fx, 0.6, 0.1);

    // Halfway between engineering and finance's memories: engineering scores 0.71, and finance
    // blocks at 0.71 (its centroid), so it lands for the sweep's classifier.
    const looksLikeFinance = between(AXIS.engineering, FINANCE_MEMORIES);
    const before = await save(
      agent,
      'The bridge round closes at a 12M cap, take 1.',
      looksLikeFinance,
    );
    expect(before.folder).toBe('inbox');

    // A person's name in one finance memory, then its erasure, as the worker runs it. The
    // queue only records: the folder-profiles job it asks for has not run yet.
    await save(
      fx.asAdmin,
      `${TERM} wired the second tranche.`,
      axisVector(FINANCE_MEMORIES),
      'finance',
    );
    const erasureId = randomUUID();
    const termEnc = await fx.admin.transaction(async (tx) =>
      Buffer.from(await encryptField(tx, fx.ctx, fx.kenso, 'erasures.term_enc', erasureId, TERM)),
    );
    await fx.admin.execute(sql`
      insert into erasures (id, workspace_id, requested_by, term_kind, term_enc)
      values (${erasureId}, ${fx.kenso}, ${fx.adminId}, 'name', ${termEnc})`);
    const queue = { send: async () => null };
    await runErasure(
      { db: fx.worker, keys: fx.keys, env: fx.ctx.env, queue },
      { workspaceId: fx.kenso, erasureId },
    );

    // The same kind of memory again, before the job rebuilt finance's centroid.
    const after = await save(
      agent,
      'The bridge round closes at a 12M cap, take 2.',
      looksLikeFinance,
    );
    // Before the fix: engineering, by similarity, readable by the whole team.
    expect(after.folder).toBe('inbox');
  });
});
