// DEV-32611: what a caller is told about a memory a rule hides from them, through the answers that
// do not read it by itself: the 409 of a forget, and the id a newer memory gives of the one it
// supersedes. Alice (a@test) is in the rule and Carol (b@test) is not. The database's half is in
// packages/db/test/access-definers.test.ts.
import { randomUUID } from 'node:crypto';
import { type Caller, withLoop } from '@onebrain/db';
import { strFromU8, unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decideMemoryAccess } from '../../src/access-rules/index.ts';
import { DomainError } from '../../src/errors.ts';
import { exportWorkspace } from '../../src/lifecycle/export.ts';
import { forget } from '../../src/memories/forget.ts';
import { getMemory } from '../../src/memories/get.ts';
import { listMemories } from '../../src/memories/list.ts';
import { remember } from '../../src/memories/remember.ts';
import { search } from '../../src/search/search.ts';
import { listGraphMemories } from '../../src/tree/graph.ts';
import type { Ctx } from '../../src/types.ts';
import { addRule } from '../access-rules/helpers.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';

let fx: LoopFixture;
let alice: Caller;
let carol: Caller;
let rule: string;
let axis = 0;

/** The keys the loop's check writes: the rule, for a memory it covers. */
const cover = (memoryId: string) =>
  withLoop(fx.deps.db, fx.kenso, (tx) =>
    decideMemoryAccess(tx, {
      memoryId,
      verdict: { ruleIds: [rule], unsure: false },
      personId: null,
      dedupeKey: randomUUID(),
    }),
  );

beforeAll(async () => {
  fx = await loopFixture();
  alice = fx.asA;
  carol = fx.asB;
  rule = await addRule(
    { db: fx.admin, keys: fx.keys },
    { workspaceId: fx.kenso, sentence: 'What people are paid', principalIds: [fx.a] },
  );
});
afterAll(() => fx?.close());

describe('a save of what somebody else forgot under a rule', () => {
  let agent: Caller; // Carol's
  let alices: Caller; // Alice's agent

  beforeAll(async () => {
    const agentOf = async (of: Caller, name: string) => {
      const [row] = await fx.sql`
        insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
        values ('agent', ${name}, ${fx.kenso}, 'user', ${of.principalId}) returning id`;
      return testCaller({
        principalId: row?.id as string,
        kind: 'agent',
        displayName: name,
        email: null,
        workspaceId: fx.kenso,
        workspaceSlug: 'kenso',
        role: 'editor',
        ownerPrincipalId: of.principalId,
        actsAs: of.principalId,
      });
    };
    agent = await agentOf(carol, 'carols');
    alices = await agentOf(alice, 'alices');
  });

  /** One vector for every wording of a statement, and the embedder that answers it. */
  const statement = () => {
    axis += 10;
    const vector = axisVector(axis);
    const ctx: Ctx = { ...fx.ctx, embed: async () => ({ embedding: vector, modelId: 'fake' }) };
    return { vector, ctx };
  };
  /** `text`, saved by Alice, indexed, covered by the rule and forgotten by Alice. */
  const forgotten = async (text: string, { vector, ctx }: ReturnType<typeof statement>) => {
    const { memory } = await remember(ctx, alice, { text, folder: 'clients/acme' });
    await fx.index({ kind: 'memory', id: memory.id }, vector);
    await cover(memory.id);
    await forget(ctx, alice, { id: memory.id, reason: 'Not true any more' });
    return memory.id;
  };
  const save = async (ctx: Ctx, who: Caller, text: string) => {
    try {
      const { memory, created } = await remember(ctx, who, { text, folder: 'clients/acme' });
      return { id: memory.id, created };
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      return { code: error.code, ...error.extra };
    }
  };
  const status = async (id: string) =>
    (await fx.sql`select status from memories where id = ${id}`)[0]?.status;
  const kept = async (id: string) =>
    (await fx.sql`select 1 from forgotten_memories where memory_id = ${id}`).length;

  it('answers Carol as if it had never existed, and Alice with 409 forgotten', async () => {
    const said = statement();
    const id = await forgotten('Dana is paid 90k a year.', said);
    expect(await save(said.ctx, alices, 'Dana is paid 90k a year.')).toEqual({
      code: 'forgotten',
      forgottenId: id,
    });
    const saved = await save(said.ctx, agent, 'Dana is paid 90k a year.');
    expect(saved).toEqual({ id: expect.any(String), created: true });
  });

  it("does not take Carol's save back once the chunk job has its vector", async () => {
    const said = statement();
    await forgotten('Omar is paid 80k a year.', said);
    const saved = await save(said.ctx, agent, 'Omar gets 80k a year.');
    const id = saved.id as string;
    await fx.index({ kind: 'memory', id }, said.vector, { loop: true });
    expect(await status(id)).toBe('unreviewed');
    expect((await getMemory(fx.ctx, carol, { id })).status).toBe('unreviewed');
  });

  it('still takes back a save that restates a forget its readers all see', async () => {
    const said = statement();
    await forgotten('Lena is paid 70k a year.', said);
    // The embedder was down for the save, so nothing but the words was checked.
    const down: Ctx = { ...fx.ctx, embed: async () => null };
    const saved = await save(down, alices, 'Lena gets 70k a year.');
    const id = saved.id as string;
    await cover(id);
    await fx.index({ kind: 'memory', id }, said.vector, { loop: true });
    expect(await status(id)).toBe('retired');
  });

  it("does not lift Alice's forget when Carol saves the words in the web app", async () => {
    const said = statement();
    const id = await forgotten('Ines is paid 60k a year.', said);
    const saved = await save(said.ctx, carol, 'Ines gets 60k a year.');
    expect(await kept(id)).toBe(1);
    await fx.index({ kind: 'memory', id: saved.id as string }, said.vector, { loop: true });
    expect(await kept(id)).toBe(1);
  });
});

describe('the older memory a newer one names', () => {
  let hidden: string; // what the rule covers
  let newer: string; // supersedes it, and everyone reads it
  let file: string;

  beforeAll(async () => {
    const { memory } = await remember(fx.ctx, alice, {
      text: 'Dana moved to the top pay band.',
      folder: 'clients/acme',
    });
    hidden = memory.id;
    const { replacement } = await forget(fx.ctx, alice, {
      id: hidden,
      reason: 'Said too much',
      correction: 'Dana has a new role.',
    });
    newer = replacement?.id as string;
    await cover(hidden);
    await fx.sql`update memories set access_keys = null where id = ${newer}`;
    await fx.index({ kind: 'memory', id: newer }, axisVector(900));
    const [node] = await fx.sql`
      insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility,
                         current_version)
      values (${fx.kenso}, 'file', 'people.md', 'people.md', ${fx.adminId}, 'workspace', 1)
      returning id`;
    file = node?.id as string;
    await fx.sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, score)
      values (${fx.kenso}, ${newer}, ${file}, 'cited', 0.5)`;
  });

  type Named = {
    id: string;
    supersedesId?: string | null;
    source?: { kind: string; ref: string | null } | null;
  };
  // An export's memories have no source, and a search result says no supersedesId. While the rule
  // is active Carol reads no forget's source (374-access-sources.sql), so hers is null and no ref
  // is there to name the older memory. A reader who may read that source but not the memory gets
  // a null ref: packages/domain/test/sources/access-rules.test.ts.
  const both = () => ({ supersedesId: hidden, ref: `forget:${hidden}` });
  const answers: [string, (caller: Caller) => Promise<Named[]>, () => object, object][] = [
    [
      'a memory',
      async (caller) => [await getMemory(fx.ctx, caller, { id: newer })],
      both,
      { supersedesId: null, ref: undefined },
    ],
    [
      'the list',
      async (caller) => (await listMemories(fx.ctx, caller, {})).data,
      both,
      { supersedesId: null, ref: undefined },
    ],
    [
      'the graph',
      async (caller) => (await listGraphMemories(fx.ctx, caller, { node: file })).data,
      both,
      { supersedesId: null, ref: undefined },
    ],
    [
      'the export',
      async (caller) => {
        const { stream } = await exportWorkspace(fx.ctx, caller);
        const zip = unzipSync(new Uint8Array(await new Response(stream).arrayBuffer()));
        return strFromU8(zip['memories.jsonl'] as Uint8Array)
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
      },
      () => ({ supersedesId: hidden, ref: undefined }),
      { supersedesId: null, ref: undefined },
    ],
    [
      'a search',
      async (caller) =>
        (await search(fx.ctx, caller, { query: 'Dana role', mode: 'words' })).data as Named[],
      () => ({ supersedesId: undefined, ref: `forget:${hidden}` }),
      { supersedesId: undefined, ref: undefined },
    ],
  ];
  for (const [name, answer, named, unnamed] of answers) {
    it(`is named in ${name} only for who can read it`, async () => {
      const says = (rows: Named[]) => {
        const row = rows.find((memory) => memory.id === newer);
        return { supersedesId: row?.supersedesId, ref: row?.source?.ref };
      };
      expect(says(await answer(alice))).toEqual(named());
      const carols = await answer(carol);
      expect(says(carols)).toEqual(unnamed);
      expect(carols.map((memory) => memory.id)).toContain(newer);
      expect(JSON.stringify(carols)).not.toContain(hidden);
    });
  }

  it("keeps a source's ref that names no memory, a session's id included", async () => {
    const refs = [`session:${randomUUID()}`, 'forget:me-not', 'Slack - #acme'];
    for (const ref of refs) {
      const { memory } = await remember(fx.ctx, carol, {
        text: `Said in ${ref}`,
        folder: 'clients/acme',
        source: { kind: 'agent_save', ref },
      });
      expect(memory.source).toEqual({ kind: 'agent_save', ref });
    }
  });

  it('is null for a key whose path prefix the older memory is outside of', async () => {
    const inside = { ...alice, pathPrefix: 'clients/acme' };
    expect((await getMemory(fx.ctx, inside, { id: newer })).supersedesId).toBe(hidden);
    const { memory: own } = await remember(fx.ctx, alice, { text: 'Dana prefers mornings.' });
    await fx.sql`update memories set supersedes_id = ${own.id} where id = ${newer}`;
    expect((await getMemory(fx.ctx, alice, { id: newer })).supersedesId).toBe(own.id);
    expect((await getMemory(fx.ctx, inside, { id: newer })).supersedesId).toBeNull();
    await fx.sql`update memories set supersedes_id = ${hidden} where id = ${newer}`;
  });
});
