import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import {
  type Caller,
  closeDb,
  createDb,
  type Db,
  improvements,
  memories,
  nodes,
  sourceItems,
  type Tx,
  withPrincipal,
} from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { strFromU8, unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap } from '../src/bootstrap.ts';
import { sealV1 } from '../src/crypto/aes.ts';
import { aadV1, dataKey, withFieldDecrypter } from '../src/crypto/fields.ts';
import { encryptField, LocalKeyStore } from '../src/crypto/index.ts';
import { putFile } from '../src/files/put.ts';
import { buildExportZip, exportWorkspace } from '../src/lifecycle/export.ts';
import type { Ctx, File } from '../src/types.ts';
import { testCaller } from './helpers.ts';

const at = '2026-11-13T00:00:00.000Z';
/** What agents wrote to each other is in messages/export.test.ts. */
const NO_AGENTS = { agentTalks: [], agentMessages: [], agentJobs: [] };

describe('buildExportZip', () => {
  it("lays out shared files, each person's private files, memories, sources and improvements with a manifest", () => {
    const memory = {
      id: 'm1',
      text: 'Acme moved its renewal to April',
      folder: 'clients/acme',
      visibility: 'workspace',
      status: 'unreviewed',
      kind: null,
      validFrom: at,
      validTo: null,
      supersedesId: null,
      createdAt: at,
    };
    const source = {
      id: 's1',
      kind: 'session',
      folder: null,
      externalRef: null,
      occurredAt: at,
      createdAt: at,
      content: 'Session text',
      summary: null,
      contentRemovedAt: null,
    };
    const improvement = {
      id: 'i1',
      path: 'clients/acme/overview.md',
      status: 'pending',
      baseVersion: 1,
      title: 'April',
      why: 'Renewal moved',
      newBody: '# Acme\nApril',
      createdAt: at,
    };
    const zip = buildExportZip({
      workspace: 'kenso',
      exportedAt: at,
      // Two people's me/notes.md: each goes under its owner's email, so neither overwrites the other.
      files: [
        {
          path: 'clients/acme/overview.md',
          visibility: 'workspace',
          owner: null,
          version: 2,
          body: '# Acme\nRenewal is in April.',
        },
        {
          path: 'me/notes.md',
          visibility: 'private',
          owner: 'a@test',
          version: 1,
          body: 'Notes of a',
        },
        {
          path: 'me/notes.md',
          visibility: 'private',
          owner: 'b@test',
          version: 3,
          body: 'Notes of b',
        },
      ],
      memories: [memory],
      sources: [source],
      improvements: [improvement],
      ...NO_AGENTS,
    });
    const entries = unzipSync(zip);
    const text = (name: string) => strFromU8(entries[name] ?? new Uint8Array());
    const lines = (name: string) =>
      text(name)
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    expect(Object.keys(entries).sort()).toEqual([
      'agent-jobs.jsonl',
      'agent-messages.jsonl',
      'agent-talks.jsonl',
      'files/clients/acme/overview.md',
      'improvements.jsonl',
      'manifest.json',
      'memories.jsonl',
      'private/a@test/me/notes.md',
      'private/b@test/me/notes.md',
      'sources.jsonl',
    ]);
    expect(text('files/clients/acme/overview.md')).toBe('# Acme\nRenewal is in April.');
    expect(text('private/a@test/me/notes.md')).toBe('Notes of a');
    expect(text('private/b@test/me/notes.md')).toBe('Notes of b');
    expect(JSON.parse(text('manifest.json'))).toEqual({
      workspace: 'kenso',
      exportedAt: at,
      counts: {
        files: 3,
        memories: 1,
        sources: 1,
        improvements: 1,
        agentTalks: 0,
        agentMessages: 0,
        agentJobs: 0,
      },
    });
    expect(lines('memories.jsonl')).toEqual([memory]);
    expect(lines('sources.jsonl')).toEqual([source]);
    expect(lines('improvements.jsonl')).toEqual([improvement]);
  });

  it('writes empty jsonl files when there is nothing of a kind', () => {
    const entries = unzipSync(
      buildExportZip({
        workspace: 'kenso',
        exportedAt: at,
        files: [],
        memories: [],
        sources: [],
        improvements: [],
        ...NO_AGENTS,
      }),
    );
    expect(strFromU8(entries['memories.jsonl'] ?? new Uint8Array([1]))).toBe('');
  });
});

// Against a real database: what exportWorkspace reads, decrypts and records. It asserts only what
// the caller owns or shares: which other people's private files an export holds is the access
// task's row-level security, not this code.
describe('exportWorkspace', () => {
  let database: TestDatabase;
  let admin: Db;
  let ctx: Ctx;
  let owner: Caller;

  beforeAll(async () => {
    database = await createTestDatabase();
    admin = database.connect('admin');
    const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
    writeFileSync(kekFile, randomBytes(32).toString('base64'));
    const keys = new LocalKeyStore(kekFile);
    const made = await bootstrap({
      databaseUrl: database.url,
      keys,
      org: 'Kenso',
      ownerEmail: 'admin@test',
      workspace: 'kenso',
    });
    owner = testCaller({
      principalId: made.ownerPrincipalId,
      workspaceId: made.workspaceId as string,
      email: 'admin@test',
    });
    ctx = {
      db: database.connect('app'),
      queue: { send: async () => 'job', insert: async () => null } as unknown as Ctx['queue'],
      keys,
      identity: {} as Ctx['identity'],
      embed: async () => null,
      env: loadEnv({}),
    };
  });
  afterAll(() => database?.drop());

  /** Sessions of this test's database that sit in an open transaction, waiting. */
  const idleInTransaction = async () =>
    (
      await admin.$client`select count(*)::int as n from pg_stat_activity
        where datname = current_database() and state like 'idle in transaction%'`
    )[0]?.n;

  /**
   * Client sessions of this test's database, but the one asking, that are in a transaction or hold
   * a snapshot (backend_xmin): what keeps vacuum from cleaning up dead rows.
   */
  const inTransaction = async () =>
    (
      await admin.$client`select count(*)::int as n from pg_stat_activity
        where datname = current_database() and backend_type = 'client backend'
          and pid <> pg_backend_pid() and (xact_start is not null or backend_xmin is not null)`
    )[0]?.n;

  /**
   * The app role's connection, with every statement that `match` picks held back until `gate`
   * resolves: `held` is called as one arrives. Drizzle sends each statement through the client's
   * unsafe(), awaited or with .values(), and a transaction's statements through the client that
   * begin() hands it, so both are wrapped.
   */
  const holdBack = (match: RegExp, gate: Promise<void>, held: () => void): Db => {
    type Fn = (...args: unknown[]) => unknown;
    const wrap = <T extends object>(client: T): T =>
      new Proxy(client, {
        get(target, prop) {
          const value: unknown = Reflect.get(target, prop);
          if (typeof value !== 'function') return value;
          const call = (...args: unknown[]) => (value as Fn).apply(target, args);
          if (prop === 'begin') {
            return (...args: unknown[]) => {
              const inside = args.pop() as (tx: object) => unknown;
              return call(...args, (tx: object) => inside(wrap(tx)));
            };
          }
          if (prop !== 'unsafe') return call;
          return (query: string, ...rest: unknown[]) => {
            if (!match.test(query)) return call(query, ...rest);
            held();
            const later = (values: boolean) =>
              gate.then(() => {
                const pending = call(query, ...rest) as { values: () => unknown };
                return values ? pending.values() : pending;
              });
            return {
              // biome-ignore lint/suspicious/noThenProperty: stands in for postgres.js's query, which is awaited
              then: (ok: Fn, fail: Fn) => later(false).then(ok, fail),
              values: () => later(true),
            };
          };
        },
      });
    return drizzle(wrap(database.connect('app').$client), {
      casing: 'snake_case',
    }) as unknown as Db;
  };

  it('exports files, memories, sources and improvements, decrypted, and records the counts', async () => {
    const put = (path: string, body: string, baseVersion: number) =>
      putFile(ctx, owner, { path, body, baseVersion }) as Promise<File>;
    const shared = await put('clients/acme/overview.md', 'v1', 0);
    await put('clients/acme/overview.md', '# Acme\nRenewal is in April.', 1);
    await put('me/notes.md', 'My notes', 0);
    await put('clients/acme/old.md', 'Gone', 0);
    // deleteNode is another task's work: a deleted file is a node with deleted_at set.
    await admin.$client`update nodes set deleted_at = now() where path = 'clients/acme/old.md'`;

    const { workspaceId, principalId } = owner;
    const enc = (tx: Tx, column: string, rowId: string, text: string) =>
      encryptField(tx, ctx, workspaceId, column, rowId, text);
    await withPrincipal(ctx.db, owner, async (tx) => {
      const [folder] = await tx
        .select({ id: nodes.id })
        .from(nodes)
        .where(eq(nodes.path, 'clients/acme'));
      const memory = { workspaceId, ownerPrincipalId: principalId, authorPrincipalId: principalId };
      const first = randomUUID();
      await tx.insert(memories).values({
        ...memory,
        id: first,
        folderNodeId: folder?.id,
        kind: 'decision',
        textEnc: await enc(tx, 'memories.text_enc', first, 'Acme moved its renewal to April'),
        dedupeKey: 'k1',
      });
      const second = randomUUID();
      await tx.insert(memories).values({
        ...memory,
        id: second,
        textEnc: await enc(tx, 'memories.text_enc', second, 'I prefer short notes'),
        dedupeKey: 'k2',
      });
      const sourceId = randomUUID();
      await tx.insert(sourceItems).values({
        id: sourceId,
        workspaceId,
        kind: 'session',
        ownerPrincipalId: principalId,
        contentEnc: await enc(tx, 'source_items.content_enc', sourceId, 'Session text'),
        contentHash: 'h1',
      });
      const improvementId = randomUUID();
      await tx.insert(improvements).values({
        id: improvementId,
        workspaceId,
        nodeId: shared.id,
        baseVersion: 2,
        titleEnc: await enc(tx, 'improvements.title_enc', improvementId, 'April'),
        whyEnc: await enc(tx, 'improvements.why_enc', improvementId, 'Renewal moved'),
        newBodyEnc: await enc(tx, 'improvements.new_body_enc', improvementId, '# Acme\nApril'),
        proposedBy: principalId,
      });
    });

    const zip = await exportWorkspace(ctx, owner);
    expect(zip.filename).toBe('kenso-export.zip');
    const entries = await unzipStream(zip.stream);
    const text = (name: string) => strFromU8(entries[name] ?? new Uint8Array());
    const lines = (name: string) =>
      text(name)
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    expect(text('files/clients/acme/overview.md')).toBe('# Acme\nRenewal is in April.');
    expect(text('private/admin@test/me/notes.md')).toBe('My notes');
    expect(entries['files/clients/acme/old.md']).toBeUndefined();
    const counts = {
      files: 2,
      memories: 2,
      sources: 1,
      improvements: 1,
      agentTalks: 0,
      agentJobs: 0,
    };
    expect(JSON.parse(text('manifest.json')).counts).toEqual({ ...counts, agentMessages: 0 });
    // Both were written in one transaction, so they share created_at: compare without order.
    const exported = lines('memories.jsonl').map((m) => [m.text, m.folder, m.visibility, m.kind]);
    expect(exported.sort()).toEqual([
      ['Acme moved its renewal to April', 'clients/acme', 'workspace', 'decision'],
      ['I prefer short notes', null, 'private', null],
    ]);
    expect(lines('sources.jsonl')).toEqual([
      expect.objectContaining({ folder: null, occurredAt: null, content: 'Session text' }),
    ]);
    expect(lines('improvements.jsonl')).toEqual([
      expect.objectContaining({
        path: 'clients/acme/overview.md',
        baseVersion: 2,
        title: 'April',
        why: 'Renewal moved',
        newBody: '# Acme\nApril',
      }),
    ]);
    const [event] = await admin.$client`
      select detail from audit_events where action = 'workspace.export'`;
    expect(event?.detail).toEqual(counts);
  });

  it('refuses an agent, whatever the role of the person it works for', async () => {
    const agent = { ...owner, kind: 'agent' as const, principalId: randomUUID() };
    await expect(exportWorkspace(ctx, agent)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('reads 2,500 memories in pages of 1,000, each in a short transaction of its own', async () => {
    // One ciphertext per row, each bound to its row's id: what encryptField writes, sealed with
    // the data key read once. encryptField reads workspace_keys for every value, and 2,500 reads in
    // a row took this test past its limit on a loaded CI machine (DEV-15580).
    const plaintext = Buffer.from('Bulk memory', 'utf8');
    const bulk = await withPrincipal(ctx.db, owner, async (tx) => {
      const key = await dataKey(tx, ctx, owner.workspaceId);
      return Array.from({ length: 2500 }, (_, n) => {
        const id = randomUUID();
        return {
          id,
          workspaceId: owner.workspaceId,
          ownerPrincipalId: owner.principalId,
          authorPrincipalId: owner.principalId,
          textEnc: sealV1(key, plaintext, aadV1(owner.workspaceId, 'memories.text_enc', id)),
          dedupeKey: `bulk-${n + 1}`,
        };
      });
    });
    await admin.insert(memories).values(bulk);
    // The app role's connection, logging every statement the export sends through Drizzle.
    const statements: string[] = [];
    const db = drizzle(database.connect('app').$client, {
      casing: 'snake_case',
      logger: { logQuery: (query) => statements.push(query) },
    }) as unknown as Db;
    const zip = await exportWorkspace({ ...ctx, db }, owner);
    const entries = await unzipStream(zip.stream);
    const lines = strFromU8(entries['memories.jsonl'] ?? new Uint8Array())
      .trim()
      .split('\n');
    expect(new Set(lines.map((line) => JSON.parse(line).id)).size).toBe(2502); // 2 from above
    expect(lines.filter((line) => line.includes('"text":"Bulk memory"'))).toHaveLength(2500);
    expect(JSON.parse(strFromU8(entries['manifest.json'] ?? new Uint8Array())).counts).toEqual({
      files: 2,
      memories: 2502,
      sources: 1,
      improvements: 1,
      agentTalks: 0,
      agentMessages: 0,
      agentJobs: 0,
    });
    // Three pages. workspace_keys is read once as the export starts, and once before each batch of
    // 50 rows is decrypted, which gives that batch its key (BATCH in export.ts, DEV-35560): 20, 20
    // and 11 batches of the 2,502 memories, and one each of sources, improvements and files
    // (DEV-17152: no snapshot of its own any more, so no read inside it).
    expect(statements.filter((query) => /from "memories" left join/.test(query))).toHaveLength(3);
    expect(statements.filter((query) => /from "workspace_keys"/.test(query))).toHaveLength(
      1 + 51 + 3,
    );
    // The counts the event records read improvements with JIT off (no-jit.ts).
    const jitOff = statements.findIndex((query) => /set_config\('jit', 'off', true\)/.test(query));
    const counted = statements.findIndex((query) => /count\(.*from "improvements"/s.test(query));
    expect(jitOff).toBeGreaterThanOrEqual(0);
    expect(jitOff).toBeLessThan(counted);
    // So does each page of improvements, in its own transaction: the statement just before it.
    const page = statements.findIndex(
      (query) => /from "improvements" inner join/.test(query) && !/count\(/.test(query),
    );
    expect(page).toBeGreaterThan(0);
    expect(statements[page - 1]).toMatch(/set_config\('jit', 'off', true\)/);
  });

  /** Adds one source with each content, its id from `given` or else random, and returns their ids. */
  const addContents = async (contents: string[], given: string[] = []) =>
    withPrincipal(ctx.db, owner, async (tx) => {
      const ids: string[] = [];
      for (const [n, content] of contents.entries()) {
        const id = given[n] ?? randomUUID();
        const [row] = await tx
          .insert(sourceItems)
          .values({
            id,
            workspaceId: owner.workspaceId,
            kind: 'session',
            ownerPrincipalId: owner.principalId,
            contentEnc: await encryptField(
              tx,
              ctx,
              owner.workspaceId,
              'source_items.content_enc',
              id,
              content,
            ),
            contentHash: randomUUID(),
          })
          .returning({ id: sourceItems.id });
        ids.push((row as { id: string }).id);
      }
      return ids;
    });
  /**
   * Adds sources whose content is `size` random bytes in base64, and returns their ids. Stored
   * compressed (format v2), they keep about three quarters of their length: 6 bits a character.
   */
  const addSources = (count: number, size: number) =>
    addContents(Array.from({ length: count }, () => randomBytes(size).toString('base64')));

  it('finishes a download that is read slowly but steadily, though one page takes longer than the idle timeout', async () => {
    await addSources(25, 40_000); // about 1 MB deflated, all in one page of sources
    // The export sends a statement once a third of the timer has passed, after a write completes.
    // The reader waits a quarter of the timer after each 64 KB write (WRITE_BYTES in export.ts),
    // so that statement is never late. The page of sources is some 16 writes: about 8 seconds to
    // read, far more than the timer.
    const idleTimeoutMs = 2_000;
    const zip = await exportWorkspace(ctx, owner, { idleTimeoutMs });
    const entries = await readSteadily(zip.stream, 65_536 / (idleTimeoutMs / 4));
    const sources = strFromU8(entries['sources.jsonl'] ?? new Uint8Array())
      .trim()
      .split('\n');
    expect(sources).toHaveLength(26); // 1 from the first test
    expect(JSON.parse(strFromU8(entries['manifest.json'] ?? new Uint8Array())).counts.sources).toBe(
      26,
    );
    await expect.poll(idleInTransaction).toBe(0);
  });

  it('ends a page of sources at the byte limit', async () => {
    const pageBytes = 120_000; // two of the sources above (about 40 KB stored each) a page
    const sizes = (
      await admin.$client`select octet_length(content_enc)::int as n from source_items order by id`
    ).map((row) => row.n as number);
    // The pages the rule makes: each takes rows while their stored bytes fit, and at least one.
    let pages = 0;
    let used = Number.POSITIVE_INFINITY;
    for (const size of sizes) {
      if (used + size > pageBytes) {
        pages += 1;
        used = 0;
      }
      used += size;
    }
    expect(pages).toBeGreaterThan(10);
    const statements: string[] = [];
    const db = drizzle(database.connect('app').$client, {
      casing: 'snake_case',
      logger: { logQuery: (query) => statements.push(query) },
    }) as unknown as Db;
    const entries = await unzipStream(
      (await exportWorkspace({ ...ctx, db }, owner, { pageBytes })).stream,
    );
    const ids = strFromU8(entries['sources.jsonl'] ?? new Uint8Array())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).id);
    expect(new Set(ids).size).toBe(sizes.length);
    expect(
      statements.filter((query) => /^\s*with "sized" .*"source_items"/s.test(query)),
    ).toHaveLength(pages);
  });

  it('exports a source larger than the byte limit, alone in its page, and the export is complete', async () => {
    const [big] = await addSources(1, 150_000); // 200 KB of text, about 150 KB stored
    const entries = await unzipStream(
      (await exportWorkspace(ctx, owner, { pageBytes: 120_000 })).stream,
    );
    const sources = strFromU8(entries['sources.jsonl'] ?? new Uint8Array())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const [stored] = await admin.$client`select count(*)::int as n from source_items`;
    expect(sources).toHaveLength(stored?.n);
    expect(sources.find((source) => source.id === big)?.content).toHaveLength(200_000);
    expect(JSON.parse(strFromU8(entries['manifest.json'] ?? new Uint8Array())).counts.sources).toBe(
      stored?.n,
    );
  });

  it('decrypts a page of compressed sources in parts of about the byte limit of text, however small they are stored', async () => {
    // 100,800 characters each, under 100 bytes stored: a page by stored bytes takes all five.
    // Their ids sort before every random one, so the five are read in a row in the first page and
    // its parts must split them. With random ids they scattered among the 40 KB sources, and in
    // some orders no page needed a second part: the check below then failed (14
    // parts for 14 pages).
    const text = 'Acme asked about the renewal again. '.repeat(2_800);
    const added = await addContents(
      Array.from({ length: 5 }, () => text),
      Array.from({ length: 5 }, (_, n) => `00000000-0000-4000-8000-00000000000${n + 1}`),
    );
    const pageBytes = 120_000;
    const rows = await admin.$client`
      select id, content_enc, octet_length(content_enc)::int as n from source_items order by id`;
    const lengths = await withPrincipal(ctx.db, owner, (tx) =>
      withFieldDecrypter(tx, ctx, owner.workspaceId, (decrypt) =>
        rows.map((row) => decrypt('source_items.content_enc', row.id, row.content_enc).length),
      ),
    );
    // The pages by stored bytes (the test above), then the parts of each by text: a part takes
    // rows while its text is under the limit, so it ends at most one row past it. A part is
    // decrypted a batch at a time, each with its own read of the key: a batch ends at 50 rows or
    // 64 KB of text (BATCH and BATCH_CHARS in export.ts), and with its part.
    const pages: number[][] = [];
    let used = Number.POSITIVE_INFINITY;
    for (const [i, row] of rows.entries()) {
      if (used + row.n > pageBytes) {
        pages.push([]);
        used = 0;
      }
      used += row.n;
      pages.at(-1)?.push(lengths[i] as number);
    }
    let parts = 0;
    let batches = 0;
    for (const page of pages) {
      let inPart = Number.POSITIVE_INFINITY;
      let batch = { rows: 50, chars: 0 };
      for (const length of page) {
        if (inPart >= pageBytes) {
          parts += 1;
          inPart = 0;
          batch = { rows: 50, chars: 0 };
        }
        if (batch.rows >= 50 || batch.chars >= 65_536) {
          batches += 1;
          batch = { rows: 0, chars: 0 };
        }
        inPart += length;
        batch.rows += 1;
        batch.chars += length;
      }
    }
    expect(parts).toBeGreaterThan(pages.length);
    expect(batches).toBeGreaterThan(parts);
    const statements: string[] = [];
    const db = drizzle(database.connect('app').$client, {
      casing: 'snake_case',
      logger: { logQuery: (query) => statements.push(query) },
    }) as unknown as Db;
    const entries = await unzipStream(
      (await exportWorkspace({ ...ctx, db }, owner, { pageBytes })).stream,
    );
    const sources = strFromU8(entries['sources.jsonl'] ?? new Uint8Array())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(sources).toHaveLength(rows.length);
    expect(sources.filter((source) => added.includes(source.id)).map((s) => s.content)).toEqual(
      added.map(() => text),
    );
    // Each batch of each part reads the key once before it is decrypted: count the reads between
    // the first page of sources and the first read of improvements, which come next.
    const first = statements.findIndex((query) => /^\s*with "sized" .*"source_items"/s.test(query));
    const next = statements.findIndex((query, i) => i > first && /from "improvements"/.test(query));
    const keyReads = statements
      .slice(first, next)
      .filter((query) => /from "workspace_keys"/.test(query));
    expect(keyReads).toHaveLength(batches);
  });

  it('stops at the next page once a revoke commits mid-download', async () => {
    const zip = await exportWorkspace(ctx, owner);
    const reader = zip.stream.getReader();
    await reader.read(); // the first bytes; the export waits for the next read
    // The snapshot cannot see this commit; the check between pages does.
    await admin.$client`update workspace_keys set state = 'revoked' where workspace_id = ${owner.workspaceId}`;
    try {
      const rest = async () => {
        for (let part = await reader.read(); !part.done; part = await reader.read()) {}
      };
      await expect(rest()).rejects.toMatchObject({ code: 'key_revoked' });
      await expect.poll(idleInTransaction).toBe(0);
    } finally {
      await admin.$client`update workspace_keys set state = 'active' where workspace_id = ${owner.workspaceId}`;
    }
  });

  // Hardening 18: the key is checked before a page is decrypted, not after the page before it was
  // sent, so a revoke that commits while a page's rows are being read stops the export before it
  // decrypts them. Relies on the rows the tests above wrote: memories, sources and improvements
  // are sent first, the page of files last.
  it('decrypts no page once a revoke commits, not even the one whose rows it was reading', async () => {
    // In the zip only if the page of files is decrypted: each file's entry is written from its body.
    const marker = `after-revoke-${randomUUID()}`;
    await putFile(ctx, owner, { path: `notes/${marker}.md`, body: 'Read late', baseVersion: 0 });
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let asked = () => {};
    const filesAsked = new Promise<void>((resolve) => {
      asked = resolve;
    });
    // The select of the page of files waits for the gate: every page before it was sent by then.
    const db = holdBack(/^\s*with "sized" .*"file_versions"/s, gate, asked);
    const zip = await exportWorkspace({ ...ctx, db }, owner);
    const sent: Uint8Array[] = [];
    const reader = zip.stream.getReader();
    const reading = (async () => {
      for (let part = await reader.read(); !part.done; part = await reader.read()) {
        sent.push(part.value);
      }
    })();
    reading.catch(() => {}); // awaited below, once the revoke is in
    try {
      await filesAsked;
      await admin.$client`update workspace_keys set state = 'revoked' where workspace_id = ${owner.workspaceId}`;
      open();
      await expect(reading).rejects.toMatchObject({ code: 'key_revoked' });
      const bytes = Buffer.concat(sent);
      // Pages before it went out: the zip names an entry once its first compressed bytes are out.
      expect(bytes.includes('sources.jsonl')).toBe(true);
      expect(bytes.includes(marker)).toBe(false);
      await expect.poll(idleInTransaction).toBe(0);
    } finally {
      open();
      await admin.$client`update workspace_keys set state = 'active' where workspace_id = ${owner.workspaceId}`;
    }
  });

  it("refuses any call to a page's decrypter once its page is done", async () => {
    const kept = await withPrincipal(ctx.db, owner, (tx) =>
      withFieldDecrypter(tx, ctx, owner.workspaceId, (decrypt) => decrypt),
    );
    expect(() => kept('memories.text_enc', randomUUID(), new Uint8Array(64))).toThrow(
      'A decrypter was used after its batch ended',
    );
  });

  // DEV-17152: the export held one repeatable-read transaction open for the whole download, up to
  // 6 hours, so a slow client pinned the xmin horizon and vacuum could clean no table meanwhile.
  it('holds no transaction and no snapshot while its client does not read, and breaks off the download once the client has taken nothing for the idle limit', async () => {
    // A pool of 2: a connection lost to the stalled export would leave one, and the two reads at
    // the end would wait for ever.
    const db = createDb(database.appUrl, { max: 2 });
    try {
      const idleTimeoutMs = 3_000;
      const zip = await exportWorkspace({ ...ctx, db }, owner, { idleTimeoutMs });
      const stalled = Date.now();
      const reader = zip.stream.getReader();
      await reader.read(); // then nothing more is read
      // The export reads pages until a write waits on the client, and holds nothing in the
      // database while it waits: no session of this database is in a transaction for 500 ms.
      const quiet = async () => {
        for (const end = Date.now() + 500; Date.now() < end; ) {
          if ((await inTransaction()) !== 0) return false;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        return true;
      };
      await expect.poll(quiet, { interval: 0, timeout: idleTimeoutMs - 500 }).toBe(true);
      // Once the client has taken nothing for the limit, the download breaks off rather than ends,
      // while the client still reads nothing: the server can then close the connection. An abort
      // through the writer would wait for the write in flight, which this client never takes.
      let ended: unknown = 'open';
      reader.closed.then(
        () => {
          ended = 'done';
        },
        (error: unknown) => {
          ended = error;
        },
      );
      await expect
        .poll(() => ended, { timeout: idleTimeoutMs + 5_000 })
        .toMatchObject({ message: expect.stringContaining('took no data') });
      expect(Date.now() - stalled).toBeGreaterThanOrEqual(idleTimeoutMs);
      const rest = async () => {
        for (let part = await reader.read(); !part.done; part = await reader.read()) {}
      };
      await expect(rest()).rejects.toThrow('took no data');
      const one = () => withPrincipal(db, owner, (tx) => tx.execute(sql`select 1 as one`));
      expect(await Promise.all([one(), one()])).toHaveLength(2);
      // Its slot is free again: two exports run at once, and neither answers 429.
      const both = await Promise.all([exportWorkspace(ctx, owner), exportWorkspace(ctx, owner)]);
      for (const zip of both)
        expect(await unzipStream(zip.stream)).toHaveProperty(['manifest.json']);
    } finally {
      await closeDb(db);
    }
  });

  // Task 40: a total limit, so a client that keeps taking a little data cannot hold an export slot
  // for ever.
  it('ends a download that is still read steadily once it has run for the total limit, and frees its slot', async () => {
    const db = createDb(database.appUrl, { max: 2 });
    try {
      // The idle cut-off (60 s) cannot fire here: only the total limit ends this export.
      const zip = await exportWorkspace({ ...ctx, db }, owner, { totalTimeoutMs: 1_000 });
      const started = Date.now();
      // About 0.2 MB/s over the sources above (more than 1 MB deflated): some 6 seconds in all.
      await expect(readSteadily(zip.stream, 200)).rejects.toThrow('limit');
      expect(Date.now() - started).toBeLessThan(4_000);
      await expect.poll(inTransaction).toBe(0);
      // Both connections answer.
      const one = () => withPrincipal(db, owner, (tx) => tx.execute(sql`select 1 as one`));
      expect(await Promise.all([one(), one()])).toHaveLength(2);
      const both = await Promise.all([exportWorkspace(ctx, owner), exportWorkspace(ctx, owner)]);
      for (const zip of both)
        expect(await unzipStream(zip.stream)).toHaveProperty(['manifest.json']);
    } finally {
      await closeDb(db);
    }
  });

  it('finishes an export that ends inside its total limit', async () => {
    const entries = await unzipStream(
      (await exportWorkspace(ctx, owner, { totalTimeoutMs: 30_000 })).stream,
    );
    const [stored] = await admin.$client`select count(*)::int as n from source_items`;
    const sources = strFromU8(entries['sources.jsonl'] ?? new Uint8Array())
      .trim()
      .split('\n');
    expect(sources).toHaveLength(stored?.n);
    expect(JSON.parse(strFromU8(entries['manifest.json'] ?? new Uint8Array())).counts.sources).toBe(
      stored?.n,
    );
    await expect.poll(idleInTransaction).toBe(0);
  });

  it('ends its transaction when the download stops early', async () => {
    const zip = await exportWorkspace(ctx, owner);
    const reader = zip.stream.getReader();
    await reader.read();
    await reader.cancel(); // what the server does when the client goes away
    await expect.poll(idleInTransaction).toBe(0);
  });

  // DEV-17152: the snapshot held one connection for the whole download while each page's
  // decrypter took a second one, so two exports held 4 of the API's 10. Now an export holds at
  // most one at a time, and none between its pages: it finishes on a pool of one connection.
  it('finishes on a pool of one connection', async () => {
    const db = createDb(database.appUrl, { max: 1 });
    try {
      const done = unzipStream((await exportWorkspace({ ...ctx, db }, owner)).stream);
      const late = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('The export waited for a second connection')), 15_000);
      });
      const entries = await Promise.race([done, late]);
      const [stored] = await admin.$client`select count(*)::int as n from source_items`;
      expect(
        JSON.parse(strFromU8(entries['manifest.json'] ?? new Uint8Array())).counts.sources,
      ).toBe(stored?.n);
    } finally {
      await closeDb(db);
    }
  });

  // DEV-17152: each page is read in a short transaction of its own, so the zip is not one snapshot:
  // a row is as it was when its page was read (docs/export-format.md). The manifest, written last,
  // counts what the zip holds.
  it('takes a source added while it runs when its page comes later, and counts it in the manifest', async () => {
    const zip = await exportWorkspace(ctx, owner);
    const reader = zip.stream.getReader();
    const parts: Uint8Array[] = [];
    const first = await reader.read(); // the first page is out; the export waits on the client
    if (first.value) parts.push(first.value);
    // The highest id there is: its page of sources comes after every other.
    const [late] = await addContents(
      ['Saved during the export'],
      ['ffffffff-ffff-4fff-bfff-ffffffffffff'],
    );
    try {
      for (let part = await reader.read(); !part.done; part = await reader.read()) {
        parts.push(part.value);
      }
      const entries = unzipSync(new Uint8Array(Buffer.concat(parts)));
      const sources = strFromU8(entries['sources.jsonl'] ?? new Uint8Array())
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(sources.find((source) => source.id === late)?.content).toBe('Saved during the export');
      const manifest = JSON.parse(strFromU8(entries['manifest.json'] ?? new Uint8Array()));
      expect(manifest.counts.sources).toBe(sources.length);
      // manifest.json is the zip's last entry.
      expect(Object.keys(entries).at(-1)).toBe('manifest.json');
      // The event recorded the counts as the export started, before the source was added.
      const [event] = await admin.$client`
        select detail from audit_events where action = 'workspace.export' order by seq desc limit 1`;
      expect(event?.detail.sources).toBe(sources.length - 1);
    } finally {
      await admin.$client`delete from source_items where id = ${late as string}`;
    }
  });
});

/** Reads an export stream to its end and unzips it. */
async function unzipStream(stream: ReadableStream<Uint8Array>) {
  return unzipSync(new Uint8Array(await new Response(stream).arrayBuffer()));
}

/**
 * Reads an export stream as a slow client on a steady line would, `bytesPerMs` at a time: after
 * each part, it waits as long as that part takes to arrive. Then unzips it.
 */
async function readSteadily(stream: ReadableStream<Uint8Array>, bytesPerMs: number) {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    parts.push(part.value);
    await new Promise((resolve) => setTimeout(resolve, part.value.length / bytesPerMs));
  }
  return unzipSync(new Uint8Array(Buffer.concat(parts)));
}
