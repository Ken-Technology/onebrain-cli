// Task 49 (erasure-files, D28): eraseFromFiles masks the term in every version of every file,
// keeps the version numbers, deletes the original of each version that held it and the chunks of
// the masked live version, and masks the loop's proposals, descriptions and skill frontmatter,
// counting each. Called here with a running erasure, as runErasure calls it. DEV-33775: and what AI
// agents wrote to each other, with what the message board says about it.
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalFileStore, type FileStore } from '@onebrain/core';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { indexOwner } from '../../src/chunks/index-owner.ts';
import { decryptField, encryptField, hashField } from '../../src/crypto/index.ts';
import { eraseFromFiles, FILE_PAGE, MASKED_COLUMNS } from '../../src/erasure/files.ts';
import { runErasure } from '../../src/erasure/run.ts';
import { pgErrorCode } from '../../src/errors.ts';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { putOriginal } from '../../src/originals/put.ts';
import type { Ctx, WorkerDeps } from '../../src/types.ts';
import { type Fixture, setup } from '../chunks/fixture.ts';
import { recordingDb } from '../loop/helpers.ts';
import { PDF } from '../originals/bytes.ts';

// As packages/domain/test/originals/put.test.ts: the quota read answers 0 here.
vi.mock('../../src/originals/blobs.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/originals/blobs.ts')>()),
  workspaceOriginalBytes: async () => 0,
}));

// A write that lands between the job's read of a row and its write: `race.next` runs once, just
// before the next field of its column is encrypted.
const race = vi.hoisted(() => ({
  next: null as { column: string; run: () => Promise<unknown> } | null,
}));
vi.mock('../../src/crypto/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/crypto/index.ts')>();
  return {
    ...actual,
    encryptField: async (...args: Parameters<typeof actual.encryptField>) => {
      const next = race.next;
      if (next?.column === args[3]) {
        race.next = null;
        await next.run();
      }
      return actual.encryptField(...args);
    },
  };
});

let fx: Fixture;
let files: FileStore;
let ctx: Ctx;
let deps: WorkerDeps;
beforeAll(async () => {
  fx = await setup();
  files = createLocalFileStore(mkdtempSync(join(tmpdir(), 'onebrain-originals-')));
  ctx = { ...fx.ctx, files, env: { ...fx.ctx.env, ORIGINALS_MIN_FREE_BYTES: 0 } };
  deps = { ...fx.deps, files };
});
afterAll(() => fx?.close());

const one = async <T>(query: SQL) => (await fx.admin.execute(query))[0] as T;
const encrypt = (column: string, id: string, text: string, workspaceId = fx.kenso) =>
  fx.admin.transaction(async (tx) =>
    Buffer.from(await encryptField(tx, fx.ctx, workspaceId, column, id, text)),
  );
const decrypt = (column: string, id: string, bytes: Buffer, workspaceId = fx.kenso) =>
  fx.admin.transaction((tx) => decryptField(tx, fx.ctx, workspaceId, column, id, bytes));
/** An erasure row in the state runErasure holds while it calls eraseFromFiles. */
const erasure = async (state: 'queued' | 'running' = 'running', workspaceId = fx.kenso) => {
  const id = randomUUID();
  await fx.admin.execute(sql`
    insert into erasures (id, workspace_id, requested_by, term_kind, state)
    values (${id}, ${workspaceId}, ${fx.a}, 'name', ${state})`);
  return id;
};
/** An erasure as requestErasure leaves it: queued, the term encrypted. */
const ask = async (term: string) => {
  const id = randomUUID();
  await fx.admin.execute(sql`
    insert into erasures (id, workspace_id, requested_by, term_kind, term_enc)
    values (${id}, ${fx.kenso}, ${fx.a}, 'name', ${await encrypt('erasures.term_enc', id, term)})`);
  return id;
};
const countsOf = async (id: string) =>
  (await one<{ counts: unknown }>(sql`select counts from erasures where id = ${id}`)).counts;
/** A real stop signal that lets one page through: a stop that arrives during the first page. */
const stopAfterOnePage = () => {
  const stop = new AbortController();
  const check = stop.signal.throwIfAborted.bind(stop.signal);
  stop.signal.throwIfAborted = () => {
    check();
    stop.abort();
  };
  return stop.signal;
};
const describedAs = async (node: string, text: string) =>
  fx.admin.execute(sql`
    insert into node_meta (node_id, workspace_id, description_enc, updated_by)
    values (${node}, ${fx.kenso}, ${await encrypt('node_meta.description_enc', node, text)}, ${fx.a})
    on conflict (node_id) do update set description_enc = excluded.description_enc`);
const descriptionOf = async (node: string) => {
  const meta = await one<{ description_enc: Buffer }>(
    sql`select description_enc from node_meta where node_id = ${node}`,
  );
  return decrypt('node_meta.description_enc', node, meta.description_enc);
};
const write = (path: string, body: string, baseVersion = 0) =>
  putFile(ctx, fx.asA, { path, body, baseVersion });
const versionsOf = (path: string) =>
  fx.admin.execute<{
    id: string;
    version: number;
    body_enc: Buffer;
    body_hash: string;
    size_bytes: number;
  }>(sql`
    select fv.id, fv.version, fv.body_enc, fv.body_hash, fv.size_bytes
      from file_versions fv join nodes n on n.id = fv.node_id
     where n.workspace_id = ${fx.kenso} and n.path = ${path} order by fv.version`);
const keysOf = async (path: string) =>
  (
    await fx.admin.execute<{ store_key: string }>(sql`
      select b.store_key from file_blobs b join nodes n on n.id = b.node_id
       where n.workspace_id = ${fx.kenso} and n.path = ${path} order by b.version`)
  ).map((row) => row.store_key);
const NONE = {
  fileVersions: 0,
  improvements: 0,
  descriptions: 0,
  skillVersions: 0,
  messages: 0,
  chunks: 0,
};
const ZERO = { ...NONE, memories: 0, sources: 0, forgotten: 0, evidence: 0, extractions: 0 };

describe('eraseFromFiles', () => {
  it('masks the term in every version of a file, keeps the version numbers, and drops the chunks of the live one', async () => {
    await write('people/blake.md', '# Blake\nJordan Blake signed.');
    await write('people/blake.md', '# Blake\nJordan Blake signed in May.', 1);
    await write('people/other.md', '# Other\nNothing to see.');
    const live = await fx.versionId('people/blake.md');
    const other = await fx.versionId('people/other.md');
    for (const ownerId of [live, other]) {
      await indexOwner(fx.deps, { workspaceId: fx.kenso, ownerKind: 'file_version', ownerId });
    }

    expect(await eraseFromFiles(deps, fx.kenso, await erasure(), 'Jordan Blake')).toEqual({
      ...NONE,
      fileVersions: 2,
      chunks: 1, // only the live version is indexed, and its short body is one chunk
    });

    const rows = await versionsOf('people/blake.md');
    expect(rows.map((row) => row.version)).toEqual([1, 2]);
    const bodies = await Promise.all(
      rows.map((row) => decrypt('file_versions.body_enc', row.id, row.body_enc)),
    );
    expect(bodies).toEqual(['# Blake\n[erased] signed.', '# Blake\n[erased] signed in May.']);
    for (const [i, row] of rows.entries()) {
      const body = bodies[i] as string;
      expect(row.size_bytes).toBe(Buffer.byteLength(body));
      expect(row.body_hash).toBe(
        await fx.admin.transaction((tx) => hashField(tx, fx.ctx, fx.kenso, body)),
      );
    }
    const node = await one<{ current_version: number }>(
      sql`select current_version from nodes where id = ${await fx.nodeId('people/blake.md')}`,
    );
    expect(node.current_version).toBe(2);
    expect(await fx.chunksOf(live)).toEqual([]);
    expect(await fx.chunksOf(other)).not.toEqual([]);
    // Re-indexing: the sweep picks the masked live version once it is older than 10 minutes.
    await fx.age('file_versions', live);
    const owners = await fx.deps.db.execute<{ owner_id: string }>(
      sql`select owner_id from unchunked_owners()`,
    );
    expect(owners.map((owner) => owner.owner_id)).toContain(live);
  });

  it('deletes the original of a version that held the term, and its bytes, and keeps the others', async () => {
    await putOriginal(ctx, fx.asA, {
      path: 'contracts/blake.pdf',
      baseVersion: 0,
      body: 'Contract signed by Jordan Blake.',
      file: PDF,
    });
    await putOriginal(ctx, fx.asA, {
      path: 'contracts/other.pdf',
      baseVersion: 0,
      body: 'Contract signed by nobody.',
      file: PDF,
    });
    const [held] = await keysOf('contracts/blake.pdf');
    const [kept] = await keysOf('contracts/other.pdf');
    expect(await files.get(held as string)).not.toBeNull();

    // The markdown file of the first test holds the term no more: only the pdf's version counts.
    expect(await eraseFromFiles(deps, fx.kenso, await erasure(), 'Jordan Blake')).toEqual({
      ...NONE,
      fileVersions: 1,
    });

    expect(await keysOf('contracts/blake.pdf')).toEqual([]);
    expect(await files.get(held as string)).toBeNull();
    expect(await keysOf('contracts/other.pdf')).toEqual([kept]);
    expect(await files.get(kept as string)).not.toBeNull();
    const file = await getFile(ctx, fx.asA, { path: 'contracts/blake.pdf' });
    expect(file).toMatchObject({ body: 'Contract signed by [erased].', original: null });
  });

  it("masks the term in a proposal's title, reason, new body and edits", async () => {
    const node = await fx.nodeId('people/blake.md');
    const proposal = randomUUID();
    const enc = (column: string, text: string) => encrypt(`improvements.${column}`, proposal, text);
    await fx.admin.execute(sql`
      insert into improvements (id, workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, proposed_by)
      values (${proposal}, ${fx.kenso}, ${node}, 2, ${await enc('title_enc', 'Add Ada Quinn')},
              ${await enc('why_enc', 'Ada Quinn said so.')},
              ${await enc('new_body_enc', '# Blake\nAda Quinn signed in June.')}, ${fx.a})`);
    const edits = [{ find: 'signed in May.', replace: 'Ada Quinn signed in June.' }];
    await fx.admin.execute(sql`
      update improvements set edits_enc = ${await enc('edits_enc', JSON.stringify(edits))} where id = ${proposal}`);

    expect(await eraseFromFiles(deps, fx.kenso, await erasure(), 'Ada Quinn')).toEqual({
      ...NONE,
      improvements: 1,
    });

    const row = await one<{
      title_enc: Buffer;
      why_enc: Buffer;
      new_body_enc: Buffer;
      edits_enc: Buffer;
    }>(
      sql`select title_enc, why_enc, new_body_enc, edits_enc from improvements where id = ${proposal}`,
    );
    expect(await decrypt('improvements.title_enc', proposal, row.title_enc)).toBe('Add [erased]');
    expect(await decrypt('improvements.why_enc', proposal, row.why_enc)).toBe('[erased] said so.');
    expect(await decrypt('improvements.new_body_enc', proposal, row.new_body_enc)).toBe(
      '# Blake\n[erased] signed in June.',
    );
    expect(JSON.parse(await decrypt('improvements.edits_enc', proposal, row.edits_enc))).toEqual([
      { find: 'signed in May.', replace: '[erased] signed in June.' },
    ]);
  });

  it("masks the term in a node's description and in a skill release's frontmatter", async () => {
    const node = await fx.nodeId('people/other.md');
    await fx.admin.execute(sql`
      insert into node_meta (node_id, workspace_id, description_enc, updated_by)
      values (${node}, ${fx.kenso}, ${await encrypt('node_meta.description_enc', node, 'Owned by Kim Ito.')}, ${fx.a})
      on conflict (node_id) do update set description_enc = excluded.description_enc`);
    const release = randomUUID();
    await fx.admin.execute(sql`
      insert into skill_versions (id, workspace_id, node_id, version, files, frontmatter_enc)
      values (${release}, ${fx.kenso}, ${node}, 1, '{}'::jsonb,
              ${await encrypt('skill_versions.frontmatter_enc', release, 'name: intro\nauthor: Kim Ito')})`);

    expect(await eraseFromFiles(deps, fx.kenso, await erasure(), 'Kim Ito')).toEqual({
      ...NONE,
      descriptions: 1,
      skillVersions: 1,
    });

    const meta = await one<{ description_enc: Buffer; updated_by: string }>(
      sql`select description_enc, updated_by from node_meta where node_id = ${node}`,
    );
    expect(await decrypt('node_meta.description_enc', node, meta.description_enc)).toBe(
      'Owned by [erased].',
    );
    expect(meta.updated_by).toBe(fx.a);
    const skill = await one<{ frontmatter_enc: Buffer }>(
      sql`select frontmatter_enc from skill_versions where id = ${release}`,
    );
    expect(await decrypt('skill_versions.frontmatter_enc', release, skill.frontmatter_enc)).toBe(
      'name: intro\nauthor: [erased]',
    );
  });

  it("masks the term in a folder map's line, and drops the line's profile with the vector of the old text, and the tuning", async () => {
    const folder = await fx.nodeId('people');
    const entry = randomUUID();
    // A map whose tuning passed on the profile the erasure drops.
    await fx.admin.execute(sql`
      insert into folder_maps (workspace_id, similarity, floor, margin, updated_by)
      values (${fx.kenso}, true, 0.6, 0.1, ${fx.a})`);
    await fx.admin.execute(sql`
      insert into folder_map_entries (id, workspace_id, folder_node_id, description_enc, described_at)
      values (${entry}, ${fx.kenso}, ${folder},
              ${await encrypt('folder_map_entries.description_enc', entry, 'People ops, run by Ravi Shah.')},
              now() - interval '1 day')`);
    await fx.admin.execute(sql`
      insert into folder_profiles (entry_id, workspace_id, model_id, described_at)
      select id, workspace_id, 'test-model', described_at from folder_map_entries where id = ${entry}`);

    expect(await eraseFromFiles(deps, fx.kenso, await erasure(), 'Ravi Shah')).toEqual({
      ...NONE,
      descriptions: 1,
    });

    const line = await one<{ description_enc: Buffer; fresh: boolean }>(sql`
      select description_enc, described_at > now() - interval '1 hour' as fresh
        from folder_map_entries where id = ${entry}`);
    expect(await decrypt('folder_map_entries.description_enc', entry, line.description_enc)).toBe(
      'People ops, run by [erased].',
    );
    // The folder-profiles job embeds the masked line again.
    expect(line.fresh).toBe(true);
    expect(
      await fx.admin.execute(sql`select 1 from folder_profiles where entry_id = ${entry}`),
    ).toEqual([]);
    // The floor and the margin were tuned on it: similarity routes nothing until the next tuning.
    expect(
      await fx.admin.execute(
        sql`select floor, margin, tune_reason from folder_maps where workspace_id = ${fx.kenso}`,
      ),
    ).toEqual([{ floor: null, margin: null, tune_reason: 'erased' }]);
    await fx.admin.execute(sql`delete from folder_map_entries where id = ${entry}`);
    await fx.admin.execute(sql`delete from folder_maps where workspace_id = ${fx.kenso}`);
  });

  it("masks the term in an access rule's sentence, in every state, and leaves the rule as it was", async () => {
    const rules: string[] = [];
    for (const state of ['draft', 'active', 'removed']) {
      const id = randomUUID();
      rules.push(id);
      const sentence = await encrypt('access_rules.sentence_enc', id, 'What Mira Voss is paid');
      await fx.admin.execute(sql`
        insert into access_rules (id, workspace_id, sentence_enc, state, principal_ids, created_by)
        values (${id}, ${fx.kenso}, ${sentence}, ${state}, array[${fx.a}]::uuid[], ${fx.a})`);
    }
    // Counted with the descriptions, as a folder map's line is.
    const id = await erasure();
    expect(await eraseFromFiles(deps, fx.kenso, id, 'Mira Voss')).toEqual({
      ...NONE,
      descriptions: 3,
    });
    expect(await countsOf(id)).toEqual({ descriptions: 3 });
    const rows = await fx.admin.execute<{
      id: string;
      sentence_enc: Buffer;
      state: string;
      version: number;
      people: number;
    }>(sql`
      select id, sentence_enc, state, version, cardinality(principal_ids) as people
        from access_rules where workspace_id = ${fx.kenso}`);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(await decrypt('access_rules.sentence_enc', row.id, row.sentence_enc)).toBe(
        'What [erased] is paid',
      );
      expect([row.version, row.people]).toEqual([1, 1]);
    }
    expect(rows.map((row) => row.state).sort()).toEqual(['active', 'draft', 'removed']);
    await fx.admin.execute(sql`delete from access_rules where workspace_id = ${fx.kenso}`);
  });

  it('writes nothing outside a running erasure', async () => {
    await write('people/park.md', 'Lena Park called.');
    const error = await eraseFromFiles(deps, fx.kenso, await erasure('queued'), 'Lena Park').catch(
      (caught: unknown) => caught,
    );
    expect(pgErrorCode(error)).toBe('OB403');
    const [row] = await versionsOf('people/park.md');
    expect(
      await decrypt('file_versions.body_enc', row?.id as string, row?.body_enc as Buffer),
    ).toBe('Lena Park called.');
  });

  // The chunk job reads the text in one transaction and writes its pieces in the next.
  it('masks a version that a chunk job has read, and the job writes no piece of the old text', async () => {
    await write('people/cho.md', 'Mina Cho called.');
    const [version] = await versionsOf('people/cho.md');
    const id = await ask('Mina Cho');
    let transactions = 0;
    const db = new Proxy(fx.deps.db, {
      get: (target, prop, receiver) =>
        prop !== 'transaction'
          ? Reflect.get(target, prop, receiver)
          : async (...args: Parameters<typeof target.transaction>) => {
              transactions += 1;
              if (transactions === 2) {
                await runErasure(deps, { workspaceId: fx.kenso, erasureId: id });
              }
              return target.transaction(...args);
            },
    });
    const job = {
      workspaceId: fx.kenso,
      ownerKind: 'file_version' as const,
      ownerId: version?.id as string,
    };

    await indexOwner({ ...fx.deps, db }, job);

    expect(await countsOf(id)).toMatchObject({ fileVersions: 1 });
    expect(await fx.chunksOf(job.ownerId)).toHaveLength(0);
    // What the sweep's job writes then, as the version has no chunks.
    await indexOwner(fx.deps, job);
    const [chunk] = await fx.chunksOf(job.ownerId);
    expect(await fx.plain(chunk?.id as string, chunk?.text_enc as Buffer)).toBe('[erased] called.');
  });

  it('counts the masked versions in the erasure that runErasure ends', async () => {
    await write('people/lee.md', 'Sam Lee joined.');
    const id = randomUUID();
    await fx.admin.execute(sql`
      insert into erasures (id, workspace_id, requested_by, term_kind, term_enc)
      values (${id}, ${fx.kenso}, ${fx.a}, 'name', ${await encrypt('erasures.term_enc', id, 'Sam Lee')})`);

    await runErasure(deps, { workspaceId: fx.kenso, erasureId: id });

    const row = await one<{ state: string; counts: unknown }>(
      sql`select state, counts from erasures where id = ${id}`,
    );
    expect(row).toEqual({
      state: 'done',
      counts: {
        memories: 0,
        sources: 0,
        forgotten: 0,
        chunks: 0,
        evidence: 0,
        extractions: 0,
        fileVersions: 1,
        improvements: 0,
        descriptions: 0,
        skillVersions: 0,
        messages: 0,
      },
    });
  });

  // Task 74, items 1 and 2: the workspace `other` holds only these files, so the pages are known.
  it('stops between two pages once its signal aborts, keeps the counts of the page it wrote, and a retry counts each version once', async () => {
    for (let i = 0; i <= FILE_PAGE; i += 1) {
      await putFile(ctx, fx.asAInOther, {
        path: `crew/p${i}.md`,
        body: `Ravi Shah, note ${i}.`,
        baseVersion: 0,
      });
    }
    const id = await erasure('running', fx.other);

    const stopped = await eraseFromFiles(deps, fx.other, id, 'Ravi Shah', {
      signal: stopAfterOnePage(),
    }).catch((caught: unknown) => caught);

    expect((stopped as Error).name).toBe('AbortError');
    expect(await countsOf(id)).toEqual({ fileVersions: FILE_PAGE });
    expect(await eraseFromFiles(deps, fx.other, id, 'Ravi Shah')).toEqual({
      ...NONE,
      fileVersions: 1,
    });
    expect(await countsOf(id)).toEqual({ fileVersions: FILE_PAGE + 1 });
  });

  // Task 74, item 3.
  it('masks the newer description when a person changes it between the read and the write', async () => {
    await write('teams/ops.md', '# Ops');
    const node = await fx.nodeId('teams/ops.md');
    await describedAs(node, 'Run by Tao Wu.');
    const id = await erasure();
    let edited = false;
    race.next = {
      column: 'node_meta.description_enc',
      run: async () => {
        // A PATCH nodes/meta that commits while the job holds the old text.
        await describedAs(node, 'Run by Tao Wu and Ana Bell.');
        edited = true;
      },
    };

    expect(await eraseFromFiles(deps, fx.kenso, id, 'Tao Wu')).toEqual({
      ...NONE,
      descriptions: 1,
    });

    expect(edited).toBe(true);
    expect(await descriptionOf(node)).toBe('Run by [erased] and Ana Bell.');
  });

  // Task 74, items 1 and 2, through runErasure: the stop arrives once the first version is masked
  // (its original's bytes go after that page's commit).
  it('hands its stop to the file pass, and a last attempt ends with the counts that pass saved', async () => {
    const stop = new AbortController();
    const stopping: FileStore = {
      ...files,
      delete: async (key) => {
        await files.delete(key);
        stop.abort();
      },
    };
    await putOriginal(ctx, fx.asA, {
      path: 'contracts/zara.pdf',
      baseVersion: 0,
      body: 'Contract signed by Zara Khan.',
      file: PDF,
    });
    const node = await fx.nodeId('contracts/zara.pdf');
    await describedAs(node, 'Zara Khan owns this contract.');
    const id = await ask('Zara Khan');

    await runErasure(
      { ...deps, files: stopping },
      { workspaceId: fx.kenso, erasureId: id },
      { signal: stop.signal, last: true },
    );

    expect(stop.signal.aborted).toBe(true);
    const row = await one<{ state: string; term_enc: Buffer | null; counts: unknown }>(
      sql`select state, term_enc, counts from erasures where id = ${id}`,
    );
    expect(row).toEqual({ state: 'failed', term_enc: null, counts: { ...ZERO, fileVersions: 1 } });
    // The pass stopped before the descriptions: a new request erases what is left.
    expect(await descriptionOf(node)).toBe('Zara Khan owns this contract.');
  });
});

describe('eraseFromFiles, in what AI agents wrote', () => {
  const session = async (workspaceId = fx.kenso, task?: string) => {
    const id = randomUUID();
    const sealed = task && (await encrypt('agent_sessions.task_enc', id, task, workspaceId));
    await fx.admin.execute(sql`
      insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id,
                                  harness, client_session, task_enc)
      values (${id}, ${workspaceId}, ${id}, ${fx.a}, ${fx.a}, ${id}, ${id}, 'codex', ${id}, ${sealed ?? null})`);
    return id;
  };
  /** The stems of a text under the id of what it belongs to, as the search has them. */
  const words = (
    id: string,
    finds: 'note' | 'talk' | 'job',
    text: string,
    workspaceId = fx.kenso,
  ) =>
    fx.admin.execute(sql`
      insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids, stems)
      values (${id}, ${workspaceId}, ${finds}, ${id}, now(), ${workspaceId}, '{}',
              strip(to_tsvector('english', ${text})))`);
  const message = async (
    of: string,
    text: string,
    { id = randomUUID() as string, workspaceId = fx.kenso, daysAgo = 0 } = {},
  ) => {
    await fx.admin.execute(sql`
      insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, text_enc, audience_id, created_at)
      values (${id}, ${workspaceId}, 'note', 'delivered', ${of}, ${fx.a}, ${of}, ${fx.a},
              ${await encrypt('agent_messages.text_enc', id, text, workspaceId)}, ${workspaceId},
              now() - make_interval(days => ${daysAgo}::int))`);
    await words(id, 'note', text, workspaceId);
    return id;
  };
  /** What the columns of a row say, by their names. */
  const read = async (table: string, id: string, columns: string[], workspaceId = fx.kenso) => {
    const row = await one<Record<string, Buffer>>(
      sql`select * from ${sql.raw(table)} where id = ${id}`,
    );
    const texts = columns.map((column) =>
      decrypt(`${table}.${column}`, id, row[column] as Buffer, workspaceId),
    );
    return Promise.all(texts);
  };
  const textOf = async (id: string) => (await read('agent_messages', id, ['text_enc']))[0];
  const found = async (ids: string[]) =>
    (
      await fx.admin.execute<{ id: string }>(sql`
        select id from agent_message_words where id = any (${`{${ids.join(',')}}`}::uuid[])`)
    ).map((row) => row.id);
  const TALK = ['title_enc', 'detail_enc', 'question_enc', 'options_enc'];
  const JOB = ['label_enc', 'title_enc', 'now_enc', 'summary_enc'];

  /** One workspace with the name in each of the ten texts, and a paragraph for a person. */
  const board = async (workspaceId: string, name: string) => {
    const job = await session(workspaceId, `Draft the contract of ${name}`);
    const said = await message(job, `${name} signs on Friday`, { workspaceId });
    const talk = randomUUID();
    const seal = (column: string, id: string, text: string) =>
      encrypt(column, id, text, workspaceId);
    await fx.admin.execute(sql`
      insert into agent_talks (id, workspace_id, state, audience_id, crosses, job_ids, person_ids,
                               title_enc, detail_enc, question_enc, options_enc)
      values (${talk}, ${workspaceId}, 'needs', ${workspaceId}, true, '{}', '{}',
              ${await seal('agent_talks.title_enc', talk, `${name} signs`)},
              ${await seal('agent_talks.detail_enc', talk, `The contract waits for ${name.toUpperCase()}.`)},
              ${await seal('agent_talks.question_enc', talk, `Does ${name} sign?`)},
              ${await seal('agent_talks.options_enc', talk, JSON.stringify([`Ask ${name}`, 'Say "no"']))})`);
    // In JSON a line break is a backslash and an n, which would stand right before the name.
    const parts = [
      { text: `Two drafts are done.\n${name.replace(' ', '\n')} read both, `, talk },
      { text: `and ${name} signs.` },
    ];
    await fx.admin.execute(sql`
      insert into agent_jobs (id, workspace_id, person_id, label_enc, title_enc, now_enc, summary_enc)
      values (${job}, ${workspaceId}, ${fx.a},
              ${await seal('agent_jobs.label_enc', job, name)},
              ${await seal('agent_jobs.title_enc', job, `Contract of ${name}`)},
              ${await seal('agent_jobs.now_enc', job, `Waits for ${name}`)},
              ${await seal('agent_jobs.summary_enc', job, JSON.stringify(parts))})`);
    await words(talk, 'talk', `${name} signs`, workspaceId);
    await words(job, 'job', `Contract of ${name}`, workspaceId);
    await fx.admin.execute(sql`
      insert into agent_board_visits (workspace_id, person_id, since, brief_enc, brief_since, brief_at, brief_messages)
      values (${workspaceId}, ${fx.a}, now(), '\\x01', now(), now(), 3)`);
    return { job, said, talk };
  };
  const allOf = async (rows: { job: string; said: string; talk: string }, workspaceId: string) => [
    ...(await read('agent_messages', rows.said, ['text_enc'], workspaceId)),
    ...(await read('agent_sessions', rows.job, ['task_enc'], workspaceId)),
    ...(await read('agent_talks', rows.talk, TALK, workspaceId)),
    ...(await read('agent_jobs', rows.job, JOB, workspaceId)),
  ];
  const briefs = (workspaceId: string) =>
    fx.admin.execute(sql`
      select brief_enc is null and brief_since is null and brief_at is null
             and brief_messages is null as gone, since is not null as visited
        from agent_board_visits where workspace_id = ${workspaceId}`);

  it("masks the term in a message, a task line, a talk's four texts and a job's, and drops their stems", async () => {
    const mine = await board(fx.kenso, 'Jane Doe');
    const theirs = await board(fx.other, 'Jane Doe');
    const before = await allOf(theirs, fx.other);
    const plain = await message(mine.job, 'Nobody else signs');
    const id = await erasure();

    expect(await eraseFromFiles(deps, fx.kenso, id, 'Jane Doe')).toEqual({ ...NONE, messages: 10 });

    expect(await countsOf(id)).toEqual({ messages: 10 });
    const texts = await allOf(mine, fx.kenso);
    expect(texts).toEqual([
      '[erased] signs on Friday',
      'Draft the contract of [erased]',
      '[erased] signs',
      'The contract waits for [erased].',
      'Does [erased] sign?',
      '["Ask [erased]","Say \\"no\\""]',
      '[erased]',
      'Contract of [erased]',
      'Waits for [erased]',
      expect.any(String),
    ]);
    expect(JSON.parse(texts[9] as string)).toEqual([
      { text: 'Two drafts are done.\n[erased] read both, ', talk: mine.talk },
      { text: 'and [erased] signs.' },
    ]);
    // Its words are gone from the search, and only its.
    expect(await found([mine.said, mine.talk, mine.job, plain])).toEqual([plain]);
    const stems = await fx.admin.execute(sql`
      select 1 from agent_message_words
       where workspace_id = ${fx.kenso} and stems @@ to_tsquery('english', 'jane | doe')`);
    expect(stems).toHaveLength(0);
    expect(await briefs(fx.kenso)).toEqual([{ gone: true, visited: true }]);

    // The same name of another workspace stays.
    expect(await allOf(theirs, fx.other)).toEqual(before);
    expect(await found([theirs.said, theirs.talk, theirs.job])).toHaveLength(3);
    expect(await briefs(fx.other)).toEqual([{ gone: false, visited: true }]);

    expect(await eraseFromFiles(deps, fx.kenso, id, 'Jane Doe')).toEqual(NONE);
    expect(await countsOf(id)).toEqual({ messages: 10 });
  });

  it("masks the term in a session's branch and repository, also in the middle of a word", async () => {
    const named = async (repo: string, branch: string, workspaceId = fx.kenso) => {
      const id = await session(workspaceId);
      await fx.admin.execute(
        sql`update agent_sessions set repo = ${repo}, branch = ${branch} where id = ${id}`,
      );
      return id;
    };
    const place = (id: string) =>
      one<{ repo: string; branch: string }>(
        sql`select repo, branch from agent_sessions where id = ${id}`,
      );
    const own = await named('github.com/janedoe-labs/app', 'fix/xjane.doe@acme.com-login');
    const plain = await named('github.com/acme/app', 'fix/mary.jane-login');
    const theirs = await named('github.com/janedoe/app', 'jane.doe@acme.com', fx.other);

    const id = await erasure();
    expect(await eraseFromFiles(deps, fx.kenso, id, 'jane.doe@acme.com')).toEqual({
      ...NONE,
      messages: 1,
    });
    expect(await place(own)).toEqual({
      repo: 'github.com/janedoe-labs/app',
      branch: 'fix/x[erased]-login',
    });
    expect(await eraseFromFiles(deps, fx.kenso, id, 'Jane Doe')).toEqual({ ...NONE, messages: 1 });
    expect((await place(own)).repo).toBe('github.com/[erased]-labs/app');
    expect(await countsOf(id)).toEqual({ messages: 2 });
    expect(await place(plain)).toEqual({
      repo: 'github.com/acme/app',
      branch: 'fix/mary.jane-login',
    });
    expect((await place(theirs)).branch).toBe('jane.doe@acme.com');
  });

  it('masks the term in the branch of every file a session changed, over more than one page', async () => {
    const changed = async (branch: string | null, files = 1, workspaceId = fx.kenso) => {
      const of = await session(workspaceId);
      await fx.admin.execute(sql`
        insert into agent_files (workspace_id, session_id, path_hash, branch)
        select ${workspaceId}, ${of}, md5(${of}::text || n), ${branch}::text
          from generate_series(1, ${files}::int) n`);
      return of;
    };
    const branches = async (of: string) => {
      const rows = await fx.admin.execute<{ branch: string | null; files: number }>(sql`
        select branch, count(*)::int as files from agent_files where session_id = ${of} group by branch`);
      return rows.map(({ branch, files }) => [branch, files]);
    };
    const many = await changed('fix/tilda-brandt-login', 1_100);
    const one = await changed('xTildaBrandt');
    const plain = await changed('fix/tilda-login');
    const none = await changed(null);
    const theirs = await changed('fix/tilda-brandt', 1, fx.other);

    const id = await erasure();
    // One for each branch of a session, however many files it changed there.
    expect(await eraseFromFiles(deps, fx.kenso, id, 'Tilda Brandt')).toEqual({
      ...NONE,
      messages: 2,
    });
    expect(await countsOf(id)).toEqual({ messages: 2 });
    expect(await branches(many)).toEqual([['fix/[erased]-login', 1_100]]);
    expect(await branches(one)).toEqual([['x[erased]', 1]]);
    expect(await branches(plain)).toEqual([['fix/tilda-login', 1]]);
    expect(await branches(none)).toEqual([[null, 1]]);
    expect(await branches(theirs)).toEqual([['fix/tilda-brandt', 1]]);
    expect(await eraseFromFiles(deps, fx.kenso, id, 'Tilda Brandt')).toEqual(NONE);
  });

  it('masks an address as a link spells it and after a written line break, and drops its stems', async () => {
    const of = await session();
    const link = await message(of, 'See https://a.test/?to=lea.voss%40acme.com&x=1');
    const pasted = await message(of, '{"body":"Hi\\nlea.voss@acme.com\\nsigned"}');
    const other = await message(of, 'Ask ana.lea.voss%40acme.com');
    expect(await eraseFromFiles(deps, fx.kenso, await erasure(), 'lea.voss@acme.com')).toEqual({
      ...NONE,
      messages: 2,
    });
    expect(await textOf(link)).toBe('See https://a.test/?to=[erased]&x=1');
    expect(await textOf(pasted)).toBe('{"body":"Hi\\n[erased]\\nsigned"}');
    expect(await textOf(other)).toBe('Ask ana.lea.voss%40acme.com');
    expect(await found([link, pasted, other])).toEqual([other]);

    // The same in a file. An upload keeps no address at all, so here it is a name.
    await putFile(ctx, fx.asA, {
      path: 'people/voss.md',
      baseVersion: 0,
      body: 'The log says "Hi\\nLea Voss\\nsigned".',
    });
    expect(await eraseFromFiles(deps, fx.kenso, await erasure(), 'Lea Voss')).toMatchObject({
      fileVersions: 1,
    });
    const file = await getFile(ctx, fx.asA, { path: 'people/voss.md' });
    expect(file.body).toBe('The log says "Hi\\n[erased]\\nsigned".');
  });

  it("keeps the words of a job when only its session's task line held the term", async () => {
    const job = await session(fx.kenso, 'Call Omar Haddad');
    await words(job, 'job', 'Phone calls'); // a job has the id of its top session
    expect(await eraseFromFiles(deps, fx.kenso, await erasure(), 'Omar Haddad')).toEqual({
      ...NONE,
      messages: 1,
    });
    expect(await read('agent_sessions', job, ['task_enc'])).toEqual(['Call [erased]']);
    expect(await found([job])).toEqual([job]);
  });

  it('masks a message that is sent between the read and the write of a page, whatever its id', async () => {
    const of = await session();
    const held = await message(of, 'Nora Lind called', { daysAgo: 3 });
    // An id is random: these two are the first and the last there can be.
    const first = '00000000-0000-4000-8000-000000000001';
    const last = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
    race.next = {
      column: 'agent_messages.text_enc',
      run: async () => {
        await message(of, 'Nora Lind called again', { id: first });
        await message(of, 'Call Nora Lind back', { id: last });
      },
    };
    expect(await eraseFromFiles(deps, fx.kenso, await erasure(), 'Nora Lind')).toEqual({
      ...NONE,
      messages: 3,
    });
    expect(race.next).toBeNull();
    expect(await Promise.all([held, first, last].map(textOf))).toEqual([
      '[erased] called',
      '[erased] called again',
      'Call [erased] back',
    ]);
    expect(await found([held, first, last])).toEqual([]);
  });

  it('writes no text back to a message that was emptied between the read and the write', async () => {
    const of = await session();
    const old = await message(of, 'Iris Vega called', { daysAgo: 31 });
    race.next = {
      column: 'agent_messages.text_enc',
      run: () => fx.admin.execute(sql`update agent_messages set text_enc = null where id = ${old}`),
    };
    expect(await eraseFromFiles(deps, fx.kenso, await erasure(), 'Iris Vega')).toEqual(NONE);
    const row = await one<{ text_enc: Buffer | null }>(
      sql`select text_enc from agent_messages where id = ${old}`,
    );
    expect(row.text_enc).toBeNull();
  });

  it('reads 1,100 messages in 3 pages by their time, whose index has no emptied one', async () => {
    await fx.admin.execute(sql`delete from agent_messages where workspace_id = ${fx.other}`);
    const of = await session(fx.other);
    await message(of, 'Kofi Mensah called', { workspaceId: fx.other, daysAgo: 1 });
    for (let i = 1; i < 1_100; i += 100) {
      const texts = Array(Math.min(100, 1_100 - i)).fill('Nothing to see') as string[];
      await Promise.all(
        texts.map((text) => message(of, text, { workspaceId: fx.other, daysAgo: 1 })),
      );
    }
    // Emptied before: no page holds these.
    await fx.admin.execute(sql`
      insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id, to_person_id)
      select ${fx.other}, 'note', 'delivered', ${of}, ${fx.a}, ${of}, ${fx.a} from generate_series(1, 600)`);
    const { db, statements } = recordingDb(deps.db);
    const run = await eraseFromFiles(
      { ...deps, db },
      fx.other,
      await erasure('running', fx.other),
      'Kofi Mensah',
    );
    expect(run).toEqual({ ...NONE, messages: 1 });
    const pages = statements.filter(({ sql: text }) => text.includes('from agent_messages'));
    expect(pages).toHaveLength(3);
    for (const { sql: text } of pages) expect(text).toContain('order by created_at, id limit');
  }, 60_000);

  it('masks, deletes or names a reason to leave every encrypted column, repository and branch', async () => {
    const rows = await fx.admin.execute<{ name: string }>(sql`
      select c.table_name || '.' || c.column_name as name
        from information_schema.columns c
        join information_schema.tables t using (table_schema, table_name)
       where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
         and (c.column_name like '%\\_enc' or c.column_name in ('repo', 'repos', 'branch'))`);
    // Masked or deleted by a pass of their own, outside the columns that files.ts lists.
    const passes = [
      'source_items.content_enc',
      'source_items.summary_enc',
      'extractions.candidates_enc',
      'memories.text_enc',
      'forgotten_memories.text_enc',
      'memory_evidence.quote_enc',
      'file_versions.body_enc',
      'improvements.title_enc',
      'improvements.why_enc',
      'improvements.new_body_enc',
      'improvements.edits_enc',
      'chunks.text_enc',
    ];
    const left = [
      'agent_board_visits.brief_enc', // dropped whole (erase_agent_briefs): it is written anew
      'agent_webhooks.url_enc', // a setting of its owner or an admin, which holds no message
      'agent_webhooks.key_enc',
      'embedding_settings.api_key_enc', // a provider's key
      'loop_settings.key_enc', // a provider's key
      'erasures.term_enc', // the term itself, cleared when the erasure ends
      // The folder router files by these: an erasure never changes where a memory is filed.
      'source_items.repo',
      'folder_map_entries.repos',
    ];
    expect(rows.map(({ name }) => name).sort()).toEqual(
      [...MASKED_COLUMNS, ...passes, ...left].sort(),
    );
  });

  it('knows every encrypted column of the agent_ tables', async () => {
    const rows = await fx.admin.execute<{ name: string }>(sql`
      select table_name || '.' || column_name as name from information_schema.columns
       where table_schema = 'public' and table_name like 'agent\\_%' and column_name like '%\\_enc'`);
    // The paragraph is dropped instead (erase_agent_briefs): it is written anew.
    const known = MASKED_COLUMNS.filter((name) => /^agent_.*_enc$/.test(name));
    // Where One Brain wakes an address, and the key it sends there (DEV-34829): a setting its owner or
    // an admin typed, which holds no message. An erasure changes neither (README, Erasure): a masked
    // address would call nothing, and the same people set another one or remove it.
    const webhook = ['agent_webhooks.url_enc', 'agent_webhooks.key_enc'];
    expect(rows.map(({ name }) => name).sort()).toEqual(
      [...known, ...webhook, 'agent_board_visits.brief_enc'].sort(),
    );
    expect(known).toHaveLength(10);
  });

  it('knows every column of the agent_ tables that holds readable text', async () => {
    const rows = await fx.admin.execute<{ name: string }>(sql`
      select c.table_name || '.' || c.column_name as name from information_schema.columns c
       where c.table_schema = 'public' and c.table_name like 'agent\\_%' and c.data_type = 'text'
         and c.table_name <> 'agent_keys' -- the keys of agents, older than their messages
         -- not one of a few fixed words: oneOf (packages/db/src/schema.ts) names its check so
         and not exists (select 1 from pg_constraint k
                          where k.contype = 'c' and k.conrelid = ('public.' || c.table_name)::regclass
                            and k.conname = c.table_name || '_' || c.column_name || '_check')`);
    const known = MASKED_COLUMNS.filter((name) => /^agent_.*(?<!_enc)$/.test(name));
    // Names and hashes One Brain or a client made, never a person's.
    const made = ['client_session', 'client_agent'].map((name) => `agent_sessions.${name}`);
    const hashes = ['agent_files.path_hash', 'agent_overlaps.path_hash', 'agent_talks.text_hash'];
    // An address: random, or the fixed one a person gave an agent or themselves (DEV-34828), which is a
    // name others write to, as a node's path and an agent's name are. An erasure changes none of them:
    // its owner or an admin gives another one. agent_addresses.address holds it too,
    // behind a check, and agent_address_past the names that were freed, which nobody reads.
    const addresses = ['agent_sessions.address', 'agent_address_past.address'];
    expect(rows.map(({ name }) => name).sort()).toEqual(
      [...known, ...made, ...hashes, ...addresses, 'agent_messages.ref'].sort(),
    );
    expect(known).toEqual(['agent_sessions.repo', 'agent_sessions.branch', 'agent_files.branch']);
  });
});
