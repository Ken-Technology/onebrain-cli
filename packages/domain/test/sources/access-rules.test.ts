// DEV-32612: a captured session follows the strictest thing in it. While the workspace has an access
// rule, a source in a shared folder is its own person's (and, a session or an upload, the admins'),
// so posting, saving, listing, exporting and deleting must work for everyone and tell nobody that
// somebody else has the same. Who reads what in the database is in
// packages/db/test/access-sources.test.ts.
import { randomUUID } from 'node:crypto';
import { type Caller, type Db, withLoop, withPrincipal } from '@onebrain/db';
import { strFromU8, unzipSync } from 'fflate';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { exportWorkspace } from '../../src/lifecycle/export.ts';
import { saveLoopMemory } from '../../src/loop/save.ts';
import { forget } from '../../src/memories/forget.ts';
import { getMemory } from '../../src/memories/get.ts';
import { memoryScope, savedBy, sourceHash } from '../../src/memories/keys.ts';
import { listMemories } from '../../src/memories/list.ts';
import { remember } from '../../src/memories/remember.ts';
import { insertSource } from '../../src/memories/store.ts';
import { createSource } from '../../src/sources/create.ts';
import { deleteSource } from '../../src/sources/delete.ts';
import { deleteSourceBatch } from '../../src/sources/delete-batch.ts';
import { getSource } from '../../src/sources/get.ts';
import { listSources } from '../../src/sources/list.ts';
import { addRule } from '../access-rules/helpers.ts';
import { type Fixture, lifecycleFixture } from '../loop/lifecycle-fixture.ts';

let f: Fixture;
let admin: Db;
let notes: string; // an open folder: everyone here reads it, and all but Carol write it
let alice: Caller;
let bob: Caller;
let carol: Caller; // a viewer
let boss: Caller; // the admin
let alicesAgent: Caller;
let rule: string | null = null;
let n = 0;

const addsRule = async (principalIds: string[] = []) => {
  const ctx = { db: admin, keys: f.ctx.keys };
  rule = await addRule(ctx, { workspaceId: f.ws, sentence: 'What people are paid', principalIds });
  return rule;
};
const removesRule = async () => {
  if (rule) await f.seed`update access_rules set state = 'removed' where id = ${rule}`;
  rule = null;
};
const words = () => `user: item ${++n} of the weekly review\nassistant: noted, item ${n}.`;
const post = (caller: Caller, content: string, kind: 'session' | 'upload' = 'session') =>
  createSource(f.ctx, caller, { kind, folder: 'notes', content });
const listed = async (caller: Caller) =>
  (await listSources(f.ctx, caller, { folder: 'notes' })).data.map((source) => source.id);
const stored = async (id: string) =>
  (await f.seed`select captured_by, source_tier from source_items where id = ${id}`)[0];

beforeAll(async () => {
  f = await lifecycleFixture();
  admin = f.database.connect('admin');
  [boss, alice, bob, carol, alicesAgent] = [f.asAdmin, f.asA, f.asB, f.asC, f.asAgent];
  notes = await f.nodeId('notes');
}, 60_000);
afterAll(() => f?.close());
beforeEach(() => f.seed`delete from source_items`);
afterEach(removesRule);

describe('the same session posted by two people', () => {
  it('is stored for each of them, and says nothing about the other', async () => {
    await addsRule();
    const text = words();
    const hers = await post(alice, text);
    const his = await post(bob, text);
    expect([hers.duplicate, his.duplicate]).toEqual([false, false]);
    expect(his.id).not.toBe(hers.id);
    // A repeat finds the poster's own again, the person's agent's too.
    expect(await post(alice, text)).toMatchObject({ id: hers.id, duplicate: true });
    expect(await post(alicesAgent, text)).toMatchObject({ id: hers.id, duplicate: true });
    expect(await post(bob, text)).toMatchObject({ id: his.id, duplicate: true });

    expect(await listed(alice)).toEqual([hers.id]);
    expect(await listed(alicesAgent)).toEqual([hers.id]);
    expect(await listed(bob)).toEqual([his.id]);
    expect(await listed(carol)).toEqual([]);
    expect((await listed(boss)).sort()).toEqual([hers.id, his.id].sort());
    expect((await getSource(f.ctx, alice, { id: hers.id })).excerpt).toBe(text);
    // A hidden one answers as an id that is not there, whatever is asked of it.
    const gone = (run: Promise<unknown>) =>
      run.then(String, (error) => ({ ...error, message: `${error}` }));
    for (const ask of [getSource, deleteSource]) {
      expect(await gone(ask(f.ctx, bob, { id: hers.id }))).toEqual(
        await gone(ask(f.ctx, bob, { id: randomUUID() })),
      );
    }
    expect(await stored(hers.id)).toMatchObject({ captured_by: alice.principalId });
  });

  it("gives an admin who posts it a source of their own, and leaves it the first one's", async () => {
    await addsRule();
    const text = words();
    const hers = await post(alice, text);
    const own = await post(boss, text);
    expect(own).toMatchObject({ duplicate: false });
    expect(await post(boss, text)).toMatchObject({ id: own.id, duplicate: true });
    expect(await stored(hers.id)).toMatchObject({ captured_by: alice.principalId });
    expect(await listed(alice)).toEqual([hers.id]);
  });

  it("is nobody's own when two people posted it before the rule: the next post is the poster's", async () => {
    const text = words();
    const both = await post(alice, text);
    expect(await post(bob, text)).toMatchObject({ id: both.id, duplicate: true });
    await addsRule();
    expect(await listed(alice)).toEqual([]);
    const hers = await post(alice, text);
    expect(hers).toMatchObject({ duplicate: false });
    expect(await listed(alice)).toEqual([hers.id]);
    expect(await listed(bob)).toEqual([]);
  });

  it('is one source again, for everyone, once the last rule is removed', async () => {
    await addsRule();
    const text = words();
    const hers = await post(alice, text);
    const his = await post(bob, text);
    await removesRule();
    for (const caller of [alice, bob, carol, boss]) {
      expect((await listed(caller)).sort()).toEqual([hers.id, his.id].sort());
    }
    expect(await post(boss, text)).toMatchObject({ id: hers.id, duplicate: true });
  });

  it('keeps a stronger upload apart from a weaker one, each poster within their own', async () => {
    await addsRule();
    const text = words();
    // By a token it is tier 4, by the person in the web app 1.
    const cli = (caller: Caller): Caller => ({ ...caller, via: 'cli' });
    const hers = await post(cli(alice), text, 'upload');
    const his = await post(cli(bob), text, 'upload');
    const strong = await post(bob, text, 'upload');
    const hersStrong = await post(alice, text, 'upload');
    const all = [hers, his, strong, hersStrong];
    expect(all.map((source) => source.duplicate)).toEqual([false, false, false, false]);
    expect(await Promise.all(all.map(async ({ id }) => (await stored(id))?.source_tier))).toEqual([
      4, 4, 1, 1,
    ]);
    expect(await post(bob, text, 'upload')).toMatchObject({ duplicate: true });
    expect(await post(alice, text, 'upload')).toMatchObject({ duplicate: true });
    expect((await listed(bob)).sort()).toEqual([his.id, strong.id].sort());
    expect((await listed(alice)).sort()).toEqual([hers.id, hersStrong.id].sort());
  });
});

describe('the source of a save', () => {
  const save = (caller: Caller, content: string) =>
    withPrincipal(f.ctx.db, caller, (tx) =>
      insertSource(tx, f.ctx, caller, {
        kind: 'agent_save',
        folderNodeId: notes,
        ownerPrincipalId: null,
        externalRef: null,
        content,
      }),
    );

  it('is one row for each of two people who save the same words', async () => {
    await addsRule();
    const text = words();
    const hers = await save(alice, text);
    const his = await save(bob, text);
    expect(his).not.toBe(hers);
    expect([await save(alicesAgent, text), await save(bob, text)]).toEqual([hers, his]);
    expect([await listed(alice), await listed(bob), await listed(boss)]).toEqual([
      [hers],
      [his],
      [],
    ]);
  });

  it('is a new row when the one there names nobody, and that row from then on', async () => {
    const text = words();
    // As a save stored it before DEV-20542: under the saver's hash, with no captured_by.
    const hash = await admin.transaction((tx) =>
      sourceHash(tx, f.ctx, f.ws, savedBy(memoryScope(notes, null), alice.actsAs), text),
    );
    const [old] = await f.seed`
      insert into source_items (workspace_id, kind, folder_node_id, content_enc, content_hash)
      values (${f.ws}, 'agent_save', ${notes}, '\\x00', ${hash}) returning id`;
    await addsRule();
    const hers = await save(alice, text);
    expect(hers).not.toBe(old?.id);
    expect(await save(alice, text)).toBe(hers);
    expect(await stored(old?.id)).toMatchObject({ captured_by: null });
  });
});

describe('a memory whose source the reader may not read', () => {
  it('shows without the source, its quote or its id, and with them to its person and an admin', async () => {
    const session = (await post(alice, words())).id;
    // Made before the rule, so the memory itself has no key and everyone reads it.
    const { memoryId: id } = await withLoop(f.loop, f.ws, (tx, agentId) =>
      saveLoopMemory(tx, f.deps, agentId, {
        text: `The review has item ${n}.`,
        kind: 'fact',
        folderNodeId: notes,
        ownerPrincipalId: null,
        sourceItemId: session,
        quote: `noted, item ${n}.`,
      }),
    );
    const answers = async (caller: Caller) => {
      const read = await getMemory(f.ctx, caller, { id });
      const { data } = await listMemories(f.ctx, caller, { folder: 'notes' });
      return {
        read: read.source,
        list: data.find((memory) => memory.id === id)?.source,
        evidence: read.evidence.map((item) => item.sourceId),
        why: read.why?.sources.map((source) => source.sourceId),
      };
    };
    const source = { kind: 'session', ref: null };
    const all = { read: source, list: source, evidence: [session], why: [session] };
    expect(await answers(bob)).toEqual(all);
    await addsRule();
    expect(await answers(bob)).toEqual({ read: null, list: null, evidence: [], why: [] });
    expect(JSON.stringify(await getMemory(f.ctx, bob, { id }))).not.toContain(session);
    expect(await answers(alice)).toEqual(all);
    expect(await answers(boss)).toEqual(all);
    await removesRule();
    expect(await answers(bob)).toEqual(all);
  });
});

describe('the export', () => {
  it("holds the sessions an admin may read and nobody else's saves, and counts what it holds", async () => {
    const session = (await post(alice, words())).id;
    await remember(f.ctx, alice, { text: `Alice saved fact ${++n}.`, folder: 'notes' });
    const exported = async (caller: Caller) => {
      const { stream } = await exportWorkspace(f.ctx, caller);
      const files = unzipSync(new Uint8Array(await new Response(stream).arrayBuffer()));
      const text = (name: string) => strFromU8(files[name] ?? new Uint8Array()).trim();
      const ids = text('sources.jsonl')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line).id);
      expect(JSON.parse(text('manifest.json')).counts.sources).toBe(ids.length);
      return ids;
    };
    await f.seed`delete from memories where text_enc = '\\x00'`; // the fixture's, sealed by nothing
    expect(await exported(bob)).toHaveLength(2);
    await addsRule();
    expect(await exported(boss)).toEqual([session]);
    expect(await exported(alice)).toHaveLength(2);
    expect(await exported(bob)).toEqual([]);
  });
});

describe("a forget's source, which names its memory and holds the reason", () => {
  /** Every answer of the three that read sources, as one text: the list, a read and the export. */
  const answers = async (caller: Caller, id: string) => {
    const list = await listSources(f.ctx, caller, {});
    const read = await getSource(f.ctx, caller, { id }).then(
      (source) => source,
      (error) => ({ ...error, message: `${error}` }),
    );
    const { stream } = await exportWorkspace(f.ctx, caller);
    const files = unzipSync(new Uint8Array(await new Response(stream).arrayBuffer()));
    const exported = Object.values(files).map((bytes) => strFromU8(bytes));
    const line = strFromU8(files['sources.jsonl'] ?? new Uint8Array())
      .split('\n')
      .filter(Boolean)
      .map((text) => JSON.parse(text))
      .find((source) => source.id === id);
    return { text: JSON.stringify({ list, read, exported }), read, line };
  };

  it("tells nobody else the memory's id or the reason, and its own person the id only while they read it", async () => {
    await f.seed`delete from memories where text_enc = '\\x00'`; // the fixture's, sealed by nothing
    const reason = `The pay band for item ${++n} was never meant to be saved`;
    const { memory } = await remember(f.ctx, alice, {
      text: `Alice saved pay fact ${n}.`,
      folder: 'notes',
    });
    // Only Alice holds the rule's key, so the memory is hers alone.
    const key = await addsRule([alice.principalId]);
    await f.seed`update memories set access_keys = array[${key}]::uuid[] where id = ${memory.id}`;
    const { replacement } = await forget(f.ctx, alice, {
      id: memory.id,
      reason,
      correction: `Alice corrected pay fact ${n}.`,
    });
    const [row] = await f.seed`
      select id from source_items where external_ref = ${`forget:${memory.id}`}`;
    const source = row?.id as string;

    for (const caller of [carol, bob, boss]) {
      const { text, read } = await answers(caller, source);
      expect(text).not.toContain(memory.id);
      expect(text).not.toContain(reason);
      expect(text).not.toContain(source);
      expect(read).toEqual(
        await getSource(f.ctx, caller, { id: randomUUID() }).catch((error) => ({
          ...error,
          message: `${error}`,
        })),
      );
    }

    const ref = `forget:${memory.id}`;
    const hers = await answers(alice, source);
    expect([hers.read, hers.line]).toMatchObject([
      { externalRef: ref, excerpt: reason },
      { externalRef: ref, content: reason },
    ]);
    // Keyed away from her too: she still reads her own reason, and nothing names the memory.
    await f.seed`update access_rules set principal_ids = array[${bob.principalId}]::uuid[]
                  where id = ${key}`;
    const after = await answers(alice, source);
    expect([after.read, after.line]).toMatchObject([
      { externalRef: null, excerpt: reason },
      { externalRef: null, content: reason },
    ]);
    expect(after.text).not.toContain(memory.id);
    expect((await getMemory(f.ctx, alice, { id: replacement?.id as string })).source).toEqual({
      kind: 'agent_save',
      ref: null,
    });
  });
});

describe('deleteSourceBatch', () => {
  const imported = async (caller: Caller, batch: string) => {
    const { memory } = await remember(f.ctx, caller, {
      text: `Imported fact number ${++n}.`,
      folder: 'notes',
      source: { kind: 'import', ref: `line-${n}`, batch },
    });
    return memory.id;
  };
  const alive = async (id: string) =>
    (await f.seed`select 1 from memories where id = ${id}`).length === 1;

  it("answers for another person's batch as for one that is not there, and deletes nothing", async () => {
    const batch = randomUUID();
    const id = await imported(alice, batch);
    await addsRule();
    for (const caller of [bob, boss]) {
      await expect(deleteSourceBatch(f.ctx, caller, { batch })).rejects.toMatchObject({
        code: 'not_found',
      });
    }
    expect(await alive(id)).toBe(true);
  });

  it('counts the memories the caller could read, and not one a rule hides from them', async () => {
    const batch = randomUUID();
    const seen = await imported(alice, batch);
    const hidden = await imported(alice, batch);
    const theirs = await imported(bob, batch);
    const id = await addsRule([bob.principalId]);
    await f.seed`update memories set access_keys = array[${id}]::uuid[] where id = ${hidden}`;
    expect(await deleteSourceBatch(f.ctx, alice, { batch })).toEqual({
      sources: 2,
      memories: 1,
      remaining: 0,
    });
    expect([await alive(seen), await alive(hidden), await alive(theirs)]).toEqual([
      false,
      false,
      true,
    ]);
  });
});
