// DEV-35560: an export opened and deflated each page of 1,000 rows in one go on the API's one
// thread, so a request beside two exports of a large workspace took 6 to 7 times as long. It now
// handles a batch of rows at a time with a turn of the event loop in between, and Node's zlib
// deflates the entries, the .jsonl ones on libuv's thread pool. The zip must open as before: the
// same entries in the same order with the same text, and a revoke that commits while a page is
// being opened must stop it no later than it did.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Zlib from 'node:zlib';
import { loadEnv } from '@onebrain/core';
import { type Caller, type Db, memories, sourceItems, withPrincipal } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { strToU8, Zip, ZipDeflate } from 'fflate';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootstrap } from '../src/bootstrap.ts';
import type * as Aes from '../src/crypto/aes.ts';
import { sealV1 } from '../src/crypto/aes.ts';
import { aadV1, dataKey } from '../src/crypto/fields.ts';
import { encryptField, LocalKeyStore } from '../src/crypto/index.ts';
import { putFile } from '../src/files/put.ts';
import { buildExportZip, type ExportData, exportWorkspace } from '../src/lifecycle/export.ts';
import type { Ctx } from '../src/types.ts';
import { testCaller } from './helpers.ts';

// Every value the export opens, with the turn of the event loop it was opened in, every deflate
// stream it made, and the turn of each entry it deflated in one go.
const seen = vi.hoisted(() => ({
  turn: 0,
  opened: [] as { turn: number; bytes: number }[],
  /** Called as each value is about to be opened, after it is counted. */
  onOpen: null as (() => void) | null,
  deflates: [] as { destroyed: boolean }[],
  inline: [] as number[],
}));
vi.mock('../src/crypto/aes.ts', async (importOriginal) => {
  const real = await importOriginal<typeof Aes>();
  const openWith: typeof real.openWith = (header, key, bytes, aad) => {
    seen.opened.push({ turn: seen.turn, bytes: bytes.length });
    seen.onOpen?.();
    return real.openWith(header, key, bytes, aad);
  };
  return { ...real, openWith };
});
vi.mock('node:zlib', async (importOriginal) => {
  const real = await importOriginal<typeof Zlib>();
  const createDeflateRaw: typeof real.createDeflateRaw = (options) => {
    const stream = real.createDeflateRaw(options);
    seen.deflates.push(stream);
    return stream;
  };
  const deflateRawSync: typeof real.deflateRawSync = (buffer, options) => {
    seen.inline.push(seen.turn);
    return real.deflateRawSync(buffer, options);
  };
  return {
    ...real,
    default: { ...real, createDeflateRaw, deflateRawSync },
    createDeflateRaw,
    deflateRawSync,
  };
});
// The real ones, for reading the zip.
const { crc32, inflateRawSync } = await vi.importActual<typeof Zlib>('node:zlib');

/** Rows of memories: a page of 1,000 and part of a second. */
const MEMORIES = 1_200;
/** Characters of each long source: more than a batch's text (BATCH_CHARS in export.ts), so each is a batch of its own. */
const SOURCE_CHARS = 200_000;
/** A file longer than BATCH_CHARS, which is deflated as the .jsonl entries are, and a short one. */
const LONG_FILE = Array.from({ length: 9_000 }, (_, n) => `- Line ${n} of a long file.\n`).join('');
const SHORT_FILE = '# Notes\nShort.';
/** Short files beside those two: several batches of them, wherever the long one falls in their order. */
const SHORT_FILES = 300;
/** Characters JSON escapes, UTF-8 widens or a careless writer drops, in the owner's private file. */
const ODD = 'é😀\u2028"\\\n\t𝒳\u0000</script>';
const PRIVATE_FILE = `My notes ${ODD}`;
/** The page sizes the zip is compared at: the default, and two that cut the sources and files into many pages. */
const PAGE_SIZES = [undefined, 100_000, 1_000];

/**
 * An entry of a zip as its directory names it, with its text inflated by Node's zlib. `headers` are
 * its two headers' bytes but for what depends on the clock and on the deflate that wrote it: the
 * time, the compressed size and where the entry starts.
 */
type Entry = {
  name: string;
  method: number;
  flags: number;
  crc: number;
  size: number;
  data: Buffer;
  headers: Buffer;
};

/**
 * A zip read as a strict reader does (unzip, Python's zipfile), which refuses what a lenient one
 * lets by: the end record closes the file with no comment and counts the directory, the directory
 * starts where the last entry ends, each entry starts where the one before it ended, its local
 * header says what the directory says of it, its data descriptor follows its last compressed byte
 * with the same CRC and sizes, and its text inflates to that size and CRC. A name with a character
 * outside ASCII is flagged UTF-8, and no other. fflate's unzipSync, which the other tests read
 * with, never compares an entry's CRC or size with its text.
 */
function readZip(zip: Buffer): Entry[] {
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  // One disk, and no comment behind the record.
  expect([
    zip.readUInt16LE(end + 4),
    zip.readUInt16LE(end + 6),
    zip.readUInt16LE(end + 20),
  ]).toEqual([0, 0, 0]);
  const count = zip.readUInt16LE(end + 10);
  expect(zip.readUInt16LE(end + 8)).toBe(count);
  const directory = zip.readUInt32LE(end + 16);
  expect(directory + zip.readUInt32LE(end + 12)).toBe(end);
  const entries: Entry[] = [];
  let at = directory;
  let next = 0; // where the next entry's local header must start
  for (let n = 0; n < count; n += 1) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const packed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const nameBytes = zip.subarray(at + 46, at + 46 + nameLength);
    const name = nameBytes.toString('utf8');
    expect(local, name).toBe(next);
    expect(zip.readUInt32LE(local), name).toBe(0x04034b50);
    // Version needed, flags and method, and the name, in both headers.
    expect(zip.subarray(local + 4, local + 10).equals(zip.subarray(at + 6, at + 12)), name).toBe(
      true,
    );
    expect(zip.subarray(local + 30, local + 30 + nameLength).equals(nameBytes), name).toBe(true);
    expect(Buffer.from(name, 'utf8').equals(nameBytes), name).toBe(true);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the range of ASCII
    expect((flags & 0x800) !== 0, name).toBe(/[^\x00-\x7f]/.test(name));
    // The sizes follow the data (flag bit 3), as a writer that streams must put them.
    expect(flags & 8, name).toBe(8);
    const start = local + 30 + nameLength + zip.readUInt16LE(local + 28);
    const descriptor = start + packed;
    expect(
      [0, 4, 8, 12].map((field) => zip.readUInt32LE(descriptor + field)),
      name,
    ).toEqual([0x08074b50, crc, packed, size]);
    next = descriptor + 16;
    const data = inflateRawSync(zip.subarray(start, descriptor));
    expect(data.length, name).toBe(size);
    expect(crc32(data), name).toBe(crc);
    const central = Buffer.from(zip.subarray(at, at + 46 + nameLength));
    central.fill(0, 12, 16); // time and date
    central.fill(0, 20, 24); // compressed size
    central.fill(0, 42, 46); // where the entry starts
    const header = Buffer.from(zip.subarray(local, start));
    header.fill(0, 10, 14); // time and date
    entries.push({
      name,
      method,
      flags,
      crc,
      size,
      data,
      headers: Buffer.concat([central, header]),
    });
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  expect(next).toBe(directory);
  expect(at).toBe(end);
  return entries;
}

/**
 * The zip as `main` wrote it before DEV-35560 (exportZip in export.ts at 2ce4ae002): fflate's own
 * deflate at level 6, each entry's text pushed as it was, then its end.
 */
function zipAsBefore(entries: { name: string; data: Buffer }[]): Buffer {
  const out: Uint8Array[] = [];
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    out.push(chunk);
  });
  for (const { name, data } of entries) {
    const entry = new ZipDeflate(name, { level: 6 });
    zip.add(entry);
    entry.push(strToU8(data.toString('utf8')));
    entry.push(new Uint8Array(0), true);
  }
  zip.end();
  return Buffer.concat(out);
}

/**
 * Holds a zip against the one `main`'s writer makes of the same entries: the same names in the
 * same order, the same bytes after inflating, and the same headers but for the time, the compressed
 * size and the offsets. Both are read strictly.
 */
function expectAsBefore(zip: Buffer): Entry[] {
  const entries = readZip(zip);
  const before = readZip(zipAsBefore(entries));
  expect(entries.map((entry) => entry.name)).toEqual(before.map((entry) => entry.name));
  for (const [n, entry] of entries.entries()) {
    const was = before[n] as Entry;
    expect(entry.data.equals(was.data), entry.name).toBe(true);
    expect([entry.method, entry.flags, entry.crc, entry.size], entry.name).toEqual([
      was.method,
      was.flags,
      was.crc,
      was.size,
    ]);
    expect(entry.headers.equals(was.headers), entry.name).toBe(true);
  }
  return entries;
}

describe('exportWorkspace, a batch of rows at a time', () => {
  let database: TestDatabase;
  let admin: Db;
  let ctx: Ctx;
  let owner: Caller;
  let sourceIds: string[];
  /** Each long source's content by its id. */
  const sourceText = new Map<string, string>();
  /** The files' entries in id order, as the export writes them. */
  let fileOrder: string[];
  /** The export of the workspace before anything was written to it. */
  let emptyZip: Buffer;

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
    emptyZip = await exported();
    // One ciphertext a row, sealed with the data key read once (lifecycle-export.test.ts).
    const bulk = await withPrincipal(ctx.db, owner, async (tx) => {
      const key = await dataKey(tx, ctx, owner.workspaceId);
      return Array.from({ length: MEMORIES }, (_, n) => {
        const id = randomUUID();
        return {
          id,
          workspaceId: owner.workspaceId,
          ownerPrincipalId: owner.principalId,
          authorPrincipalId: owner.principalId,
          textEnc: sealV1(
            key,
            Buffer.from(`Memory ${n}`, 'utf8'),
            aadV1(owner.workspaceId, 'memories.text_enc', id),
          ),
          dedupeKey: `bulk-${n}`,
        };
      });
    });
    await admin.insert(memories).values(bulk);
    // Random bytes in base64 stay about three quarters of their length when stored compressed.
    sourceIds = await withPrincipal(ctx.db, owner, async (tx) => {
      const ids: string[] = [];
      for (let n = 0; n < 4; n += 1) {
        const id = randomUUID();
        const content = randomBytes((SOURCE_CHARS * 3) / 4).toString('base64');
        await tx.insert(sourceItems).values({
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
        });
        sourceText.set(id, content);
        ids.push(id);
      }
      return ids;
    });
    await putFile(ctx, owner, { path: 'notes/long.md', body: LONG_FILE, baseVersion: 0 });
    await putFile(ctx, owner, { path: 'notes/short.md', body: SHORT_FILE, baseVersion: 0 });
    await putFile(ctx, owner, { path: 'me/notes.md', body: PRIVATE_FILE, baseVersion: 0 });
    for (let n = 0; n < SHORT_FILES; n += 1) {
      await putFile(ctx, owner, { path: `notes/many/${n}.md`, body: `Note ${n}.`, baseVersion: 0 });
    }
    const files = await admin.$client<{ path: string }[]>`
      select path from nodes where kind = 'file' and deleted_at is null order by id`;
    fileOrder = files.map(({ path }) =>
      path.startsWith('me/') ? `private/admin@test/${path}` : `files/${path}`,
    );
  }, 300_000);
  afterAll(() => database?.drop());

  /** Counts the event loop's turns into seen.turn until the returned function is called. */
  const countTurns = () => {
    let counting = true;
    const next = () => {
      seen.turn += 1;
      if (counting) setImmediate(next);
    };
    setImmediate(next);
    return () => {
      counting = false;
    };
  };

  const exported = async (options: { pageBytes?: number } = {}) =>
    Buffer.from(
      await new Response((await exportWorkspace(ctx, owner, options)).stream).arrayBuffer(),
    );

  it('opens at most a batch of rows, or one long row, between two turns of the event loop', async () => {
    seen.opened.length = 0;
    const stop = countTurns();
    const zip = await exported().finally(stop);
    // Everything was opened: the memories, the sources and the files.
    expect(seen.opened.length).toBeGreaterThanOrEqual(
      MEMORIES + sourceIds.length + 3 + SHORT_FILES,
    );
    expect(
      readZip(zip)
        .find((entry) => entry.name === 'memories.jsonl')
        ?.data.toString(),
    ).toMatch(new RegExp(`^(.*"text":"Memory \\d+".*\n){${MEMORIES}}$`));
    const turns = new Map<number, { values: number; long: number }>();
    for (const { turn, bytes } of seen.opened) {
      const at = turns.get(turn) ?? { values: 0, long: 0 };
      at.values += 1;
      if (bytes > SOURCE_CHARS / 2) at.long += 1;
      turns.set(turn, at);
    }
    const most = (count: (turn: { values: number; long: number }) => number) =>
      Math.max(...[...turns.values()].map(count));
    // A batch is 50 rows (BATCH). A page of memories was 1,000 values opened in one turn; the bound
    // is two batches, for a batch that ends as the counter's own turn begins.
    expect(most((turn) => turn.values)).toBeLessThanOrEqual(100);
    // The four long sources were one page, opened in one turn. Now each is a batch of its own.
    expect(most((turn) => turn.long)).toBeLessThanOrEqual(2);
  });

  /** The most of these turns that are one and the same turn. */
  const mostInOneTurn = (turns: number[]) => {
    const counts = new Map<number, number>();
    for (const turn of turns) counts.set(turn, (counts.get(turn) ?? 0) + 1);
    return Math.max(...counts.values());
  };

  it('turns at most a batch of rows to JSON between two turns of the event loop', async () => {
    const lines: number[] = [];
    const stringify = JSON.stringify;
    const spy = vi.spyOn(JSON, 'stringify').mockImplementation(((value: unknown, ...rest: []) => {
      const text = (value as { text?: unknown } | null)?.text;
      if (typeof text === 'string' && /^Memory \d+$/.test(text)) lines.push(seen.turn);
      return stringify(value, ...rest);
    }) as typeof JSON.stringify);
    const stop = countTurns();
    try {
      await exported();
    } finally {
      stop();
      spy.mockRestore();
    }
    expect(lines.length).toBe(MEMORIES);
    // A page of memories was 1,000 lines made in one turn. The bound is two batches, as above.
    expect(mostInOneTurn(lines)).toBeLessThanOrEqual(100);
  });

  // The batch's other limit, 64 KB of text (BATCH_CHARS): the four long sources are far fewer than
  // 50 rows, so by the count of rows alone they are one batch. With 48 sessions of 2 MB that held
  // the API's thread 229 ms in the second check, where 51 ms is what this limit leaves.
  it('turns at most one long row to JSON between two turns of the event loop', async () => {
    const lines: number[] = [];
    const stringify = JSON.stringify;
    const spy = vi.spyOn(JSON, 'stringify').mockImplementation(((value: unknown, ...rest: []) => {
      const content = (value as { content?: unknown } | null)?.content;
      if (typeof content === 'string' && content.length === SOURCE_CHARS) lines.push(seen.turn);
      return stringify(value, ...rest);
    }) as typeof JSON.stringify);
    const stop = countTurns();
    try {
      await exported();
    } finally {
      stop();
      spy.mockRestore();
    }
    expect(lines.length).toBe(sourceIds.length);
    // Without the limit all four are made, and deflated, in one turn. Two, as above: for a row
    // that ends as the counter's own turn begins.
    expect(mostInOneTurn(lines)).toBeLessThanOrEqual(2);
  });

  it('deflates each .jsonl entry and a long file on a stream, and at most a batch of short files between two turns', async () => {
    seen.deflates.length = 0;
    seen.inline.length = 0;
    const stop = countTurns();
    await exported().finally(stop);
    // The six .jsonl entries and notes/long.md, whose deflate runs off the API's thread.
    expect(seen.deflates.length).toBe(7);
    // The short files and the manifest are each deflated in one go, on the API's thread.
    expect(seen.inline.length).toBe(SHORT_FILES + 3);
    // A page of files was deflated in one turn: here the short ones before the long file, and
    // those after it. The bound is two batches, as above.
    expect(mostInOneTurn(seen.inline)).toBeLessThanOrEqual(100);
  });

  it('writes a zip a strict reader opens: each entry deflated, with the CRC and the size of its text, in the documented order', async () => {
    const entries = readZip(await exported());
    expect(entries.map((entry) => entry.name)).toEqual([
      'memories.jsonl',
      'sources.jsonl',
      'improvements.jsonl',
      'agent-talks.jsonl',
      'agent-messages.jsonl',
      'agent-jobs.jsonl',
      ...fileOrder,
      'manifest.json',
    ]);
    for (const entry of entries) {
      expect(entry.method, entry.name).toBe(8);
      expect(entry.data.length, entry.name).toBe(entry.size);
      expect(crc32(entry.data), entry.name).toBe(entry.crc);
    }
    const text = (name: string) => entries.find((entry) => entry.name === name)?.data.toString();
    // The long file went through a deflate stream, the short one was deflated at once.
    expect(text('files/notes/long.md') === LONG_FILE).toBe(true);
    expect(text('files/notes/short.md')).toBe(SHORT_FILE);
    expect(text('improvements.jsonl')).toBe('');
    const sources = (text('sources.jsonl') ?? '')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(sources.map((source) => source.id).sort()).toEqual([...sourceIds].sort());
    expect(sources.every((source) => source.content.length === SOURCE_CHARS)).toBe(true);
    expect(text('private/admin@test/me/notes.md')).toBe(PRIVATE_FILE);
    expect(JSON.parse(text('manifest.json') ?? '').counts).toEqual({
      files: 3 + SHORT_FILES,
      memories: MEMORIES,
      sources: sourceIds.length,
      improvements: 0,
      agentTalks: 0,
      agentMessages: 0,
      agentJobs: 0,
    });
  });

  it('streams the entries buildExportZip gives for the same rows, name for name and byte for byte', async () => {
    const streamed = readZip(await exported());
    const text = (name: string) =>
      streamed.find((entry) => entry.name === name)?.data.toString() ?? '';
    const rows = (name: string) =>
      text(name)
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    const manifest = JSON.parse(text('manifest.json'));
    const data: ExportData = {
      workspace: manifest.workspace,
      exportedAt: manifest.exportedAt,
      files: streamed.flatMap((entry): ExportData['files'] => {
        const [, shared, owner, mine] =
          /^(?:files\/(.*)|private\/([^/]*)\/(.*))$/s.exec(entry.name) ?? [];
        const body = entry.data.toString();
        if (shared)
          return [{ path: shared, visibility: 'workspace', owner: null, version: 1, body }];
        if (mine && owner) return [{ path: mine, visibility: 'private', owner, version: 1, body }];
        return [];
      }),
      memories: rows('memories.jsonl'),
      sources: rows('sources.jsonl'),
      improvements: rows('improvements.jsonl'),
      agentTalks: rows('agent-talks.jsonl'),
      agentMessages: rows('agent-messages.jsonl'),
      agentJobs: rows('agent-jobs.jsonl'),
    };
    const built = readZip(Buffer.from(buildExportZip(data)));
    expect(built.map((entry) => entry.name)).toEqual(streamed.map((entry) => entry.name));
    for (const [n, entry] of built.entries()) {
      expect(entry.data.equals(streamed[n]?.data as Buffer), entry.name).toBe(true);
      expect(entry.crc, entry.name).toBe(streamed[n]?.crc);
    }
  });

  // What `main` wrote, held at each page size: the pages cut the rows differently, never the text.
  it.each(PAGE_SIZES)(
    'writes the entries main wrote, byte for byte after inflating and header for header, at a page of %s bytes',
    async (pageBytes) => {
      const entries = expectAsBefore(await exported(pageBytes === undefined ? {} : { pageBytes }));
      expect(entries.map((entry) => entry.name)).toEqual([
        'memories.jsonl',
        'sources.jsonl',
        'improvements.jsonl',
        'agent-talks.jsonl',
        'agent-messages.jsonl',
        'agent-jobs.jsonl',
        ...fileOrder,
        'manifest.json',
      ]);
      const text = (name: string) =>
        entries.find((entry) => entry.name === name)?.data.toString() ?? '';
      const lines = (name: string) => text(name).split('\n').slice(0, -1);
      // Each line is one row as JSON.stringify writes it, and the entry ends with a line's end.
      for (const name of ['memories.jsonl', 'sources.jsonl']) {
        expect(text(name).endsWith('\n'), name).toBe(true);
        for (const line of lines(name)) expect(JSON.stringify(JSON.parse(line))).toBe(line);
      }
      // What was written to the workspace, and nothing else: the memories in id order, each once.
      const memories = lines('memories.jsonl').map((line) => JSON.parse(line));
      const ids = memories.map((memory) => memory.id);
      expect(ids).toEqual([...ids].sort());
      expect(memories.map((memory) => memory.text).sort()).toEqual(
        Array.from({ length: MEMORIES }, (_, n) => `Memory ${n}`).sort(),
      );
      const sources = lines('sources.jsonl').map((line) => JSON.parse(line));
      expect(sources.map((source) => source.id)).toEqual([...sourceIds].sort());
      for (const source of sources) {
        expect(source.content === sourceText.get(source.id), source.id).toBe(true);
      }
      expect(text('files/notes/long.md') === LONG_FILE).toBe(true);
      expect(text('files/notes/short.md')).toBe(SHORT_FILE);
      expect(text('private/admin@test/me/notes.md')).toBe(PRIVATE_FILE);
      for (let n = 0; n < SHORT_FILES; n += 1) {
        expect(text(`files/notes/many/${n}.md`)).toBe(`Note ${n}.`);
      }
      for (const name of [
        'improvements.jsonl',
        'agent-talks.jsonl',
        'agent-messages.jsonl',
        'agent-jobs.jsonl',
      ]) {
        expect(text(name), name).toBe('');
      }
      expect(JSON.parse(text('manifest.json')).counts).toEqual({
        files: 3 + SHORT_FILES,
        memories: MEMORIES,
        sources: sourceIds.length,
        improvements: 0,
        agentTalks: 0,
        agentMessages: 0,
        agentJobs: 0,
      });
    },
  );

  it('writes an empty workspace as main did: six empty .jsonl entries and the manifest', () => {
    const entries = expectAsBefore(emptyZip);
    expect(entries.map((entry) => [entry.name, entry.size]).slice(0, -1)).toEqual([
      ['memories.jsonl', 0],
      ['sources.jsonl', 0],
      ['improvements.jsonl', 0],
      ['agent-talks.jsonl', 0],
      ['agent-messages.jsonl', 0],
      ['agent-jobs.jsonl', 0],
    ]);
    const manifest = JSON.parse(entries.at(-1)?.data.toString() ?? '');
    expect(entries.at(-1)?.name).toBe('manifest.json');
    expect(manifest.workspace).toBe('kenso');
    expect(Object.values(manifest.counts)).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });

  it('names an entry with characters outside ASCII as main did, streamed and built', async () => {
    // A private file goes under its owner's email, the one part of a name that is not held to
    // ASCII: a path is (normalizePath).
    const email = 'zoë.日本😀@tést.example';
    await admin.$client`update principals set email = ${email} where id = ${owner.principalId}`;
    try {
      const entries = expectAsBefore(await exported());
      const mine = entries.find((entry) => entry.name.startsWith('private/'));
      expect(mine?.name).toBe(`private/${email}/me/notes.md`);
      expect(mine?.data.toString()).toBe(PRIVATE_FILE);
      expect(entries.filter((entry) => (entry.flags & 0x800) !== 0)).toEqual([mine]);
    } finally {
      await admin.$client`update principals set email = 'admin@test' where id = ${owner.principalId}`;
    }
    // buildExportZip holds no name to ASCII: a long file and a short one, shared and private.
    const file = { visibility: 'workspace', owner: null, version: 1 } as const;
    const built = expectAsBefore(
      Buffer.from(
        buildExportZip({
          workspace: 'kenso',
          exportedAt: '2026-12-27T00:00:00.000Z',
          files: [
            { ...file, path: 'заметки/naïve café.md', body: ODD },
            { ...file, path: '日本語/長い.md', body: LONG_FILE },
            { ...file, path: 'e\u0301/😀.md', body: '' },
            { ...file, visibility: 'private', owner: email, path: 'me/ñ.md', body: 'Mine' },
          ],
          memories: [],
          sources: [],
          improvements: [],
          agentTalks: [],
          agentMessages: [],
          agentJobs: [],
        }),
      ),
    );
    expect(built.map((entry) => entry.name).slice(6, -1)).toEqual([
      'files/заметки/naïve café.md',
      'files/日本語/長い.md',
      'files/e\u0301/😀.md',
      `private/${email}/me/ñ.md`,
    ]);
    expect(built.find((entry) => entry.name === 'files/日本語/長い.md')?.data.toString()).toBe(
      LONG_FILE,
    );
  });

  // On `main` a page was opened in one go inside the transaction that read its key, so nothing
  // ran between that read and the page's last value. A page is now opened a batch at a time with
  // other requests in between: each batch reads the key's state first, so a revoke that commits
  // while a page is being opened stops the export at the next batch, and the page is not sent.
  it('opens at most the batch it was opening once a revoke commits while a page is being opened', async () => {
    seen.opened.length = 0;
    let openedAtCommit = -1;
    let revoke: Promise<void> | undefined;
    seen.onOpen = () => {
      // The 60th value is in the second batch of the first page of 1,000 memories.
      if (seen.opened.length !== 60) return;
      revoke = admin.$client`
        update workspace_keys set state = 'revoked' where workspace_id = ${owner.workspaceId}`.then(
        () => {
          openedAtCommit = seen.opened.length;
        },
      );
    };
    let sent = 0;
    try {
      const reader = (await exportWorkspace(ctx, owner)).stream.getReader();
      const rest = async () => {
        for (let part = await reader.read(); !part.done; part = await reader.read()) {
          sent += part.value.length;
        }
      };
      await expect(rest()).rejects.toMatchObject({ code: 'key_revoked' });
      await revoke;
    } finally {
      seen.onOpen = null;
      await admin.$client`
        update workspace_keys set state = 'active' where workspace_id = ${owner.workspaceId}`;
    }
    expect(openedAtCommit).toBeGreaterThanOrEqual(60);
    // A batch is 50 rows (BATCH): the one whose read of the key was on its way as the revoke
    // committed. A page opened with one read of the key opened its other 900 values after it.
    expect(seen.opened.length - openedAtCommit).toBeLessThanOrEqual(50);
    expect(seen.opened.length).toBeLessThan(1_000);
    // Nothing of the page it was opening went out: the first page's bytes leave once it is written.
    expect(sent).toBe(0);
  });

  it('leaves no deflate stream open when the download stops early', async () => {
    seen.deflates.length = 0;
    const zip = await exportWorkspace(ctx, owner);
    const reader = zip.stream.getReader();
    // The first bytes of some 700 KB: the export goes on until it waits on its client, with
    // memories.jsonl or sources.jsonl open, since nobody takes the rest.
    await reader.read();
    await reader.cancel(); // what the server does when the client goes away
    expect(seen.deflates.length).toBeGreaterThanOrEqual(1);
    const allClosed = () => seen.deflates.every((stream) => stream.destroyed);
    await expect.poll(allClosed, { timeout: 30_000 }).toBe(true);
    // Its slot is free: two more start, the most that run at once.
    const more = await Promise.all([exportWorkspace(ctx, owner), exportWorkspace(ctx, owner)]);
    await Promise.all(more.map((next) => next.stream.cancel()));
    await expect.poll(allClosed, { timeout: 30_000 }).toBe(true);
  });
});
