import { setImmediate as turn } from 'node:timers/promises';
import { crc32, createDeflateRaw, type DeflateRaw, deflateRawSync } from 'node:zlib';
import { log } from '@onebrain/core';
import {
  type Caller,
  fileVersions,
  improvements,
  memories,
  nodes,
  principals,
  sourceItems,
  type Tx,
  withPrincipal,
} from '@onebrain/db';
import {
  type AnyColumn,
  and,
  asc,
  count,
  eq,
  gt,
  isNull,
  lte,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { Zip, type ZipInputFile } from 'fflate';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive, withFieldDecrypter } from '../crypto/fields.ts';
import { DomainError, pgErrorCode } from '../errors.ts';
import { requirePerson } from '../identity/roles.ts';
import { startLongJob } from '../long-jobs.ts';
import { namingOnlyReadable, onlyReadable } from '../memories/shape.ts';
import {
  type AgentJobLine,
  type AgentMessageLine,
  type AgentTalkLine,
  countBoard,
  exportJobs,
  exportMessages,
  exportTalks,
} from '../messages/board-export.ts';
import { withoutJit } from '../no-jit.ts';
import {
  BODY_READS_AT_ONCE,
  type FetchedBody,
  fetchSourceBodies,
  fetchSourceBody,
  logMissingBody,
  NOT_IN_STORE,
  SourceBodyMissingError,
  type SourceBodyRow,
} from '../sources/body.ts';
import { type SourceSummary, sourceSummarySchema } from '../transcripts/shared.ts';
import type { Ctx } from '../types.ts';

export type ExportData = {
  workspace: string;
  exportedAt: string;
  // owner: for a private file its owner's email (its principal id when it has none); null for a shared file
  files: {
    path: string;
    visibility: 'workspace' | 'private';
    owner: string | null;
    version: number;
    body: string;
  }[];
  memories: {
    id: string;
    text: string;
    folder: string | null;
    visibility: string;
    status: string;
    kind: string | null;
    validFrom: string;
    validTo: string | null;
    supersedesId: string | null;
    createdAt: string;
  }[];
  sources: {
    id: string;
    kind: string;
    folder: string | null;
    externalRef: string | null;
    occurredAt: string | null;
    createdAt: string;
    content: string | null; // null once removed at its keep time, or when its object is missing
    summary: SourceSummary | null;
    contentRemovedAt: string | null;
  }[];
  improvements: {
    id: string;
    path: string;
    status: string;
    baseVersion: number;
    title: string;
    why: string;
    newBody: string;
    createdAt: string;
  }[];
  agentTalks: AgentTalkLine[];
  agentMessages: AgentMessageLine[];
  agentJobs: AgentJobLine[];
};
type Counts = Record<Exclude<keyof ExportData, 'workspace' | 'exportedAt'>, number>;
type ExportFile = ExportData['files'][number];

/** An export as it is written: the zip's bytes arrive while the rows are still being read. */
export type ExportStream = { filename: string; stream: ReadableStream<Uint8Array> };

/** Rows per page: memory holds one page, never the whole workspace. */
const PAGE = 1_000;
/**
 * Stored bytes per page of sources or files, so its deflate and memory stay bounded. A larger row is
 * a page of its own; a compressed one opens to several times that, so it is decrypted in parts.
 */
const PAGE_BYTES = 32 * 1024 * 1024;
/** Bytes per write to the client: each completed write says the client is still taking data. */
const WRITE_BYTES = 64 * 1024;
/**
 * Rows handled before other requests get their turn (about a millisecond of the API's thread), and
 * fewer once their text passes BATCH_CHARS. Also the most rows opened with one read of the key.
 */
const BATCH = 50;
/**
 * A batch's text, and one write to deflate. Under the 128 KB from which the C library maps each
 * buffer on its own.
 */
const BATCH_CHARS = 64 * 1024;

/** Says of each row handled, by its text's length, whether it ends a batch (BATCH, BATCH_CHARS). */
function batches() {
  let rows = 0;
  let chars = 0;
  return (length: number): boolean => {
    rows += 1;
    chars += length;
    if (rows < BATCH && chars < BATCH_CHARS) return false;
    rows = 0;
    chars = 0;
    return true;
  };
}

/** Deflate as the export always wrote it: level 6. Its output leaves in writes of WRITE_BYTES. */
const DEFLATE = { level: 6, chunkSize: WRITE_BYTES };

/**
 * The export format (docs/export-format.md): the .jsonl files, then files/<path> for shared files and
 * private/<owner>/<path> for private ones, and manifest.json last with the counts. take() hands over
 * the bytes so far. fflate writes headers and directory; entries are deflated by zlib, a third of the
 * CPU: open() on libuv's thread pool, inline() at once.
 */
function exportZip() {
  const out: Uint8Array[] = [];
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    out.push(chunk);
  });
  /** A new entry: deflate (8) and no flag, as fflate's own deflate at level 6 named itself. */
  const add = (filename: string) => {
    const entry: ZipInputFile = { filename, compression: 8, flag: 0, crc: 0, size: 0 };
    zip.add(entry);
    return {
      /** The text's bytes, counted into the entry's size and CRC. */
      bytes: (text: string) => {
        const bytes = Buffer.from(text, 'utf8');
        entry.crc = crc32(bytes, entry.crc);
        entry.size += bytes.length;
        return bytes;
      },
      // zlib's buffers are never shared ones, which is all fflate's type asks.
      deflated: (chunk: Uint8Array, final: boolean) =>
        entry.ondata?.(null, chunk as Uint8Array<ArrayBuffer>, final),
    };
  };
  // The stream of the entry being written, so close() can free it when the export stops early.
  let stream: DeflateRaw | null = null;
  const open = (name: string) => {
    const entry = add(name);
    const deflate = createDeflateRaw(DEFLATE);
    stream = deflate;
    deflate.on('data', (chunk: Buffer) => entry.deflated(chunk, false));
    const ended = new Promise<void>((resolve, reject) => {
      deflate.once('end', resolve).once('error', reject);
    });
    ended.catch(() => {}); // a write that fails says so itself
    return {
      /** Resolves once the text is deflated: its bytes so far are with take(). */
      write: (text: string) =>
        new Promise<void>((resolve, reject) => {
          deflate.write(entry.bytes(text), (error) => (error ? reject(error) : resolve()));
        }),
      end: async () => {
        deflate.end();
        await ended;
        entry.deflated(new Uint8Array(0), true);
        stream = null;
      },
    };
  };
  const inline = (name: string, text: string) => {
    const entry = add(name);
    entry.deflated(deflateRawSync(entry.bytes(text), DEFLATE), true);
  };
  return {
    open,
    inline,
    /** One entry of this text: a short one at once, a long one off this thread. */
    file: async (name: string, text: string) => {
      if (text.length < BATCH_CHARS) return inline(name, text);
      const entry = open(name);
      await entry.write(text);
      await entry.end();
    },
    manifest: (workspace: string, exportedAt: string, counts: Counts) =>
      inline('manifest.json', `${JSON.stringify({ workspace, exportedAt, counts }, null, 2)}\n`),
    end: () => zip.end(),
    take: () => out.splice(0),
    /** Frees the entry left open by an export that stopped before its end. */
    close: () => stream?.destroy(),
  };
}

const jsonl = (rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');
const entryName = (file: ExportFile) =>
  file.visibility === 'private' ? `private/${file.owner}/${file.path}` : `files/${file.path}`;

/** The whole zip from rows in memory, in the layout exportWorkspace streams. For tests and the doc. */
export function buildExportZip(data: ExportData): Uint8Array {
  const zip = exportZip();
  const { files, memories, sources, improvements, agentTalks, agentMessages, agentJobs } = data;
  const counts = {
    files: files.length,
    memories: memories.length,
    sources: sources.length,
    improvements: improvements.length,
    agentTalks: agentTalks.length,
    agentMessages: agentMessages.length,
    agentJobs: agentJobs.length,
  };
  zip.inline('memories.jsonl', jsonl(memories));
  zip.inline('sources.jsonl', jsonl(sources));
  zip.inline('improvements.jsonl', jsonl(improvements));
  zip.inline('agent-talks.jsonl', jsonl(agentTalks));
  zip.inline('agent-messages.jsonl', jsonl(agentMessages));
  zip.inline('agent-jobs.jsonl', jsonl(agentJobs));
  for (const file of files) zip.inline(entryName(file), file.body);
  zip.manifest(data.workspace, data.exportedAt, counts);
  zip.end();
  return Buffer.concat(zip.take());
}

const iso = (at: Date | null) => at?.toISOString() ?? null;

/**
 * Exports at once in one API process; a third answers 429. Each is a long job reading on ctx.longDb,
 * one short transaction at a time.
 */
export const MAX_EXPORTS = 2;
export const EXPORT_RETRY_SECONDS = 30;
let running = 0;

/**
 * How long one write to the client may wait: a client that stopped reading is cut off and its slot
 * freed. No transaction is open while it waits.
 */
const IDLE_TIMEOUT_MS = 60_000;
/** How long an export may run in all, so a slow steady client cannot hold a slot for ever. */
const TOTAL_TIMEOUT_MS = 6 * 60 * 60_000;

/**
 * GET export: a zip of everything the caller can read, for a person, never an agent. Row-level
 * security decides what each select returns; nothing is filtered here.
 * The key is checked and the workspace.export event recorded first, so a revoked workspace answers
 * 423 before the first byte. Then rows are read a page at a time in id order, each page in its own
 * read-only transaction, and decrypted in another, a batch at a time with a key read for that batch:
 * a revoke that commits stops the export there, and the key copy is zeroed after each batch. Other
 * requests get their turn between batches.
 * No transaction stays open across a write to the client (a slow download must not hold back
 * vacuum). The price is no single snapshot: a row changed while the export runs may or may not be in
 * the zip. A refusal comes before the first byte; a failure after it breaks off the download. Tests
 * set short timeouts and a small `pageBytes`.
 */
export async function exportWorkspace(
  ctx: Ctx,
  caller: Caller,
  options: { idleTimeoutMs?: number; totalTimeoutMs?: number; pageBytes?: number } = {},
): Promise<ExportStream> {
  requireScope(caller, 'read');
  requirePerson(caller);
  if (running >= MAX_EXPORTS) {
    throw new DomainError(
      'too_many_requests',
      `${MAX_EXPORTS} exports are already running; try again in ${EXPORT_RETRY_SECONDS} seconds`,
    );
  }
  // Before the event, so an export refused here records nothing.
  const endLongJob = startLongJob();
  running += 1;
  let held = true;
  const release = () => {
    if (held) {
      running -= 1;
      endLongJob();
    }
    held = false;
  };
  try {
    const limits = {
      idleTimeoutMs: options.idleTimeoutMs ?? IDLE_TIMEOUT_MS,
      totalTimeoutMs: options.totalTimeoutMs ?? TOTAL_TIMEOUT_MS,
      pageBytes: options.pageBytes ?? PAGE_BYTES,
    };
    return await streamExport(ctx, caller, limits, release);
  } catch (error) {
    release();
    throw error;
  }
}

async function streamExport(
  ctx: Ctx,
  caller: Caller,
  {
    idleTimeoutMs,
    totalTimeoutMs,
    pageBytes,
  }: { idleTimeoutMs: number; totalTimeoutMs: number; pageBytes: number },
  release: () => void,
): Promise<ExportStream> {
  const deadline = Date.now() + totalTimeoutMs;
  // The key first: a revoked workspace answers 423, even one with nothing to decrypt, and records
  // nothing. The event's counts are those as the export starts.
  await withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId);
    await withoutJit(tx); // countRows counts improvements
    await recordAudit(tx, caller, {
      action: 'workspace.export',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: await countRows(tx),
    });
  });
  // Every read after the event: a short read-only transaction of its own on the API's pool for
  // long jobs, which holds a connection only while it runs, and ends before what it
  // read goes to the client.
  const short: Short = (use) =>
    withPrincipal(ctx.longDb ?? ctx.db, caller, use, { accessMode: 'read only' });
  // A page is decrypted after its rows are read, in its own transaction, a batch at a time, each with
  // the key's state read again (openRows).
  const decryptPage: DecryptPage = (use) =>
    short((tx) => use((open) => withFieldDecrypter(tx, ctx, caller.workspaceId, open)));
  const read: Read = { short, decryptPage, pageBytes };
  const exportedAt = new Date().toISOString();
  // breakOff errors both ends of the stream at once, so the download ends even while its client
  // reads nothing. An abort through the writer would wait for the write in flight, which a client
  // that stopped reading never takes: its connection would stay open until it read again.
  let breakOff = (_reason: unknown) => {};
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
    start: (controller) => {
      breakOff = (reason) => controller.error(reason);
    },
  });
  const writer = writable.getWriter();
  const zip = exportZip();
  // Bytes to the client. A write completes once the client takes the bytes before it; one that
  // waits past the idle limit, or past the total limit, breaks off the download.
  const send = async (bytes: Uint8Array) => {
    const left = deadline - Date.now();
    const idle = idleTimeoutMs < left;
    const late = () =>
      cutOff(
        idle
          ? `The client took no data for ${idleTimeoutMs / 1000} seconds`
          : `The export reached its limit of ${totalTimeoutMs / 1000} seconds`,
      );
    if (left <= 0) throw late();
    await within(writer.write(bytes), idle ? idleTimeoutMs : left, late);
  };
  // A page's bytes to the client, WRITE_BYTES at a time. Joined first: zlib hands them over in
  // pieces, a few to a page, and each write is a turn the idle limit counts from.
  const flush = async () => {
    const bytes = Buffer.concat(zip.take());
    for (let at = 0; at < bytes.length; at += WRITE_BYTES) {
      await send(bytes.subarray(at, at + WRITE_BYTES));
    }
  };
  /** Writes each page as it comes, a batch at a time to deflate, and returns the number of rows. */
  const lines = async (name: string, pages: AsyncIterable<unknown[]>) => {
    const entry = zip.open(name);
    let rows = 0;
    for await (const page of pages) {
      const full = batches();
      let text = '';
      for (const row of page) {
        const line = `${JSON.stringify(row)}\n`;
        text += line;
        if (!full(line.length)) continue;
        if (text.length < BATCH_CHARS) {
          await turn();
        } else {
          await entry.write(text);
          text = '';
        }
      }
      if (text) await entry.write(text);
      rows += page.length;
      await flush();
    }
    await entry.end();
    return rows;
  };
  const done = (async () => {
    const memories = await lines('memories.jsonl', readMemories(read, caller));
    const sources = await lines('sources.jsonl', readSources(read, ctx, caller));
    const improvements = await lines('improvements.jsonl', readImprovements(read));
    // By the board's own rights and in its own words (messages/board-export.ts).
    const board = <T>(name: string, page: BoardPage<T>) =>
      lines(name, readBoard(read, ctx, caller, page));
    const agentTalks = await board('agent-talks.jsonl', exportTalks);
    const agentMessages = await board('agent-messages.jsonl', exportMessages);
    const agentJobs = await board('agent-jobs.jsonl', exportJobs);
    let files = 0;
    for await (const page of readFiles(read)) {
      const full = batches();
      for (const file of page) {
        await zip.file(entryName(file), file.body);
        if (full(file.body.length)) await turn();
      }
      files += page.length;
      await flush();
    }
    zip.manifest(caller.workspaceSlug, exportedAt, {
      files,
      memories,
      sources,
      improvements,
      agentTalks,
      agentMessages,
      agentJobs,
    });
    zip.end();
    await flush();
    await writer.close();
  })();
  done.then(release, release);
  done.catch((error: unknown) => {
    breakOff(error);
    zip.close();
    // The caller already has its 200: a cancelled or stalled download, a revoke, or a failure.
    log.warn('An export stopped before its end', {
      requestId: caller.requestId,
      name: error instanceof Error ? error.name : 'cancelled',
      code: error instanceof DomainError ? error.code : pgErrorCode(error),
    });
  });
  return { filename: `${caller.workspaceSlug}-export.zip`, stream: readable };
}

/** The error a download is broken off with when its client is too slow. Its message names no content. */
const cutOff = (message: string) => Object.assign(new Error(message), { name: 'ExportCutOff' });

/** `work`, or `late()` thrown once `ms` have passed first. */
async function within<T>(work: Promise<T>, ms: number, late: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(late()), ms);
  });
  // A write left waiting rejects once the download is broken off: nothing waits for it then.
  work.catch(() => {});
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

type Decrypt = (column: string, rowId: string, bytes: Uint8Array) => string;
/**
 * Reads the key's state, then runs `open` at once with a decrypter that refuses any call once `open`
 * has returned.
 */
type DecryptBatch = <T>(open: (decrypt: Decrypt) => T) => Promise<T>;
/**
 * Runs `use` in a short transaction for one page already read: it decrypts and waits for nothing
 * else.
 */
type DecryptPage = <T>(use: (batch: DecryptBatch) => Promise<T>) => Promise<T>;
/** Runs `use` in a short read-only transaction of its own, ended before its result is used. */
type Short = <T>(use: (tx: Tx) => Promise<T>) => Promise<T>;
/** What each read below needs: a short transaction for each page, a page's decrypter, and the page's byte limit. */
type Read = { short: Short; decryptPage: DecryptPage; pageBytes: number };

/**
 * Every row of a select in id order, a page at a time, each in a short transaction. A page cut by
 * bytes says how many rows it chose from (`candidates`).
 */
async function* paged<T extends { id: string; candidates?: number }>(
  read: Read,
  select: (tx: Tx, after: string | null) => PromiseLike<T[]>,
): AsyncGenerator<T[]> {
  for (let after: string | null = null; ; ) {
    const from: string | null = after;
    const rows: T[] = await read.short(async (tx) => await select(tx, from));
    if (rows.length > 0) yield rows;
    const last = rows.at(-1);
    const listed = last?.candidates ?? rows.length;
    if (!last || (listed < PAGE && rows.length === listed)) return;
    after = last.id;
  }
}

/** A page's candidates with their stored bytes and running total. octet_length reads no content. */
const sizes = (stored: SQL.Aliased | AnyColumn, id: AnyColumn) => ({
  bytes: sql<number>`octet_length(${stored})`.as('bytes'),
  total: sql<number>`sum(octet_length(${stored})) over (order by ${id})`.as('total'),
});

/**
 * Keeps a page within `pageBytes`: every candidate whose running total fits, and always the first.
 */
const fits = (pageBytes: number, sized: { bytes: SQL.Aliased; total: SQL.Aliased }) =>
  or(lte(sized.total, pageBytes), eq(sized.total, sized.bytes));

/**
 * Opens rows in order until the text reaches `limit`, a batch at a time, each with its own key read,
 * so other requests run meanwhile and a committed revoke stops the export.
 */
async function openRows<R, T>(
  batch: DecryptBatch,
  rows: R[],
  from: number,
  limit: number,
  open: (decrypt: Decrypt, row: R) => T,
  length: (item: T) => number,
): Promise<T[]> {
  const opened: T[] = [];
  let text = 0;
  while (from + opened.length < rows.length && text < limit) {
    await batch((decrypt) => {
      const full = batches();
      for (let next = from + opened.length; next < rows.length && text < limit; next += 1) {
        const item = open(decrypt, rows[next] as R);
        opened.push(item);
        const chars = length(item);
        text += chars;
        if (full(chars)) break;
      }
    });
  }
  return opened;
}

/**
 * A page decrypted in parts of about `pageBytes` characters of text, each with its own decryptPage:
 * compressed rows open to several times their stored size.
 */
async function* decryptParts<R, T>(
  read: Read,
  rows: R[],
  open: (decrypt: Decrypt, row: R) => T,
  length: (item: T) => number,
): AsyncGenerator<T[]> {
  let next = 0;
  while (next < rows.length) {
    const part = await read.decryptPage((batch) =>
      openRows(batch, rows, next, read.pageBytes, open, length),
    );
    next += part.length;
    yield part;
  }
}

// The current version of every file that is not deleted.
const currentVersion = and(
  eq(fileVersions.nodeId, nodes.id),
  eq(fileVersions.version, nodes.currentVersion),
);
const liveFile = and(eq(nodes.kind, 'file'), isNull(nodes.deletedAt));

/**
 * What the reads below would return, for the workspace.export event. Not agent messages: counting a
 * year of them would hold up the first byte. Call withoutJit first (no-jit.ts).
 */
async function countRows(tx: Tx): Promise<Omit<Counts, 'agentMessages'>> {
  const n = async (query: PromiseLike<{ n: number }[]>) => (await query)[0]?.n ?? 0;
  return {
    files: await n(
      tx.select({ n: count() }).from(nodes).innerJoin(fileVersions, currentVersion).where(liveFile),
    ),
    memories: await n(tx.select({ n: count() }).from(memories)),
    sources: await n(tx.select({ n: count() }).from(sourceItems)),
    improvements: await n(
      tx
        .select({ n: count() })
        .from(improvements)
        .innerJoin(nodes, eq(nodes.id, improvements.nodeId)),
    ),
    ...(await countBoard(tx)),
  };
}

type BoardPage<T> = (
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  page: { after: string | null; limit: number },
) => Promise<{ id: string; line: T | undefined }[]>;

/**
 * What agents wrote to each other, a page at a time, decrypted before its transaction ends with a key
 * read after its rows.
 */
async function* readBoard<T>(
  read: Read,
  ctx: Ctx,
  caller: Caller,
  page: BoardPage<T>,
): AsyncGenerator<T[]> {
  const pages = paged(read, async (tx, after) => {
    await withoutJit(tx); // as for improvements: the board prices each row through its policies
    return page(tx, ctx, caller, { after, limit: PAGE });
  });
  for await (const rows of pages) yield rows.flatMap(({ line }) => (line ? [line] : []));
}

async function* readFiles(read: Read): AsyncGenerator<ExportFile[]> {
  const owner = alias(principals, 'owner');
  const pages = paged(read, (tx, after) => {
    // The next PAGE live files by id with their sizes; the page takes those that fit.
    const sized = tx.$with('sized').as(
      tx
        .select({ id: nodes.id, ...sizes(fileVersions.bodyEnc, nodes.id) })
        .from(nodes)
        .innerJoin(fileVersions, currentVersion)
        .where(and(liveFile, after ? gt(nodes.id, after) : undefined))
        .orderBy(asc(nodes.id))
        .limit(PAGE),
    );
    return tx
      .with(sized)
      .select({
        id: nodes.id,
        path: nodes.path,
        visibility: nodes.visibility,
        ownerPrincipalId: nodes.ownerPrincipalId,
        ownerEmail: owner.email,
        version: fileVersions.version,
        versionId: fileVersions.id,
        bodyEnc: fileVersions.bodyEnc,
        candidates: sql<number>`(select count(*) from ${sized})::int`,
      })
      .from(sized)
      .innerJoin(nodes, eq(nodes.id, sized.id))
      .innerJoin(fileVersions, currentVersion)
      .leftJoin(owner, eq(owner.id, nodes.ownerPrincipalId))
      .where(fits(read.pageBytes, sized))
      .orderBy(asc(nodes.id));
  });
  for await (const rows of pages) {
    yield* decryptParts(
      read,
      rows,
      (decrypt, row) => ({
        path: row.path,
        visibility: row.visibility,
        owner: row.visibility === 'private' ? (row.ownerEmail ?? row.ownerPrincipalId) : null,
        version: row.version,
        body: decrypt('file_versions.body_enc', row.versionId, row.bodyEnc),
      }),
      (file) => file.body.length,
    );
  }
}

async function* readMemories(read: Read, caller: Caller): AsyncGenerator<ExportData['memories']> {
  const folder = alias(nodes, 'folder');
  const pages = paged(read, async (tx, after) => {
    const rows = await tx
      .select({
        id: memories.id,
        textEnc: memories.textEnc,
        folder: folder.path,
        folderVisibility: folder.visibility,
        status: memories.status,
        kind: memories.kind,
        validFrom: memories.validFrom,
        validTo: memories.validTo,
        supersedesId: memories.supersedesId,
        createdAt: memories.createdAt,
      })
      .from(memories)
      .leftJoin(folder, eq(folder.id, memories.folderNodeId))
      .where(after ? gt(memories.id, after) : undefined)
      .orderBy(asc(memories.id))
      .limit(PAGE);
    // The older memory may be on another page, or hidden from the caller.
    const readable = await onlyReadable(
      tx,
      caller,
      rows.map((row) => row.supersedesId),
    );
    return rows.map((row) => ({ ...row, supersedesId: readable(row.supersedesId) }));
  });
  for await (const rows of pages) {
    yield await read.decryptPage((batch) =>
      openRows(
        batch,
        rows,
        0,
        Number.POSITIVE_INFINITY,
        (decrypt, row) => ({
          id: row.id,
          text: decrypt('memories.text_enc', row.id, row.textEnc),
          folder: row.folder,
          visibility: row.folderVisibility ?? 'private', // no folder: private to its owner
          status: row.status,
          kind: row.kind,
          validFrom: row.validFrom.toISOString(),
          validTo: iso(row.validTo),
          supersedesId: row.supersedesId,
          createdAt: row.createdAt.toISOString(),
        }),
        (memory) => memory.text.length,
      ),
    );
  }
}

/** A source's sealed body as the export writes it, when it was removed, and whether it is missing. */
type SealedBody = { sealed: Uint8Array | null; removedAt: Date | null; missing: boolean };

/**
 * A source's body as fetched after its page's transaction, and when it was removed. Expiry stamps
 * content_removed_at then deletes the object, and an erasure moves the row to a new object, so on a
 * miss both are read again. Removed since: null with the stamp. Moved: fetched once from the new
 * one. Still naming a missing object (rows restored to before the delete): exported without a body.
 * A moved body missing again throws.
 */
async function sealedBody(
  read: Read,
  ctx: Ctx,
  row: SourceBodyRow,
  fetched: FetchedBody,
): Promise<SealedBody> {
  if (fetched !== NOT_IN_STORE) {
    return { sealed: fetched, removedAt: row.contentRemovedAt, missing: false };
  }
  const [now] = await read.short((tx) =>
    tx
      .select({ removedAt: sourceItems.contentRemovedAt, blob: sourceItems.contentBlob })
      .from(sourceItems)
      .where(eq(sourceItems.id, row.id)),
  );
  if (now?.removedAt) return { sealed: null, removedAt: now.removedAt, missing: false };
  if (now?.blob && now.blob !== row.contentBlob) {
    const moved = await fetchSourceBody(ctx, { ...row, contentBlob: now.blob });
    if (moved !== NOT_IN_STORE) return { sealed: moved, removedAt: null, missing: false };
    // Moved again since the re-read: the body exists somewhere, so the try fails, as before.
    logMissingBody(row);
    throw new SourceBodyMissingError();
  }
  logMissingBody(row);
  return { sealed: null, removedAt: null, missing: true };
}

/**
 * A page's rows in runs of at most BODY_READS_AT_ONCE bodies from the transcripts store, so at most
 * that many wait to be decrypted.
 */
function storeRuns<R extends SourceBodyRow>(rows: R[]): R[][] {
  const runs: R[][] = [];
  let run: R[] = [];
  let inStore = 0;
  for (const row of rows) {
    const fromStore = row.contentRemovedAt === null && row.contentBlob !== null;
    if (fromStore && inStore === BODY_READS_AT_ONCE) {
      runs.push(run);
      run = [];
      inStore = 0;
    }
    run.push(row);
    if (fromStore) inStore += 1;
  }
  if (run.length > 0) runs.push(run);
  return runs;
}

async function* readSources(
  read: Read,
  ctx: Ctx,
  caller: Caller,
): AsyncGenerator<ExportData['sources']> {
  const { workspaceId } = caller;
  const folder = alias(nodes, 'folder');
  // A body's stored bytes (the column's, or content_bytes for one in the transcripts store; a
  // removed body counts as none, whatever its row still says) and its summary's. Read by length,
  // so each value is read once, below.
  const stored = sql<number>`case when ${sourceItems.contentRemovedAt} is not null then 0
      else coalesce(octet_length(${sourceItems.contentEnc}), ${sourceItems.contentBytes}, 0) end
    + coalesce(octet_length(${sourceItems.summaryEnc}), 0)`;
  const pages = paged(read, async (tx, after) => {
    // The next PAGE sources by id with their sizes; the page takes those that fit.
    const sized = tx.$with('sized').as(
      tx
        .select({
          id: sourceItems.id,
          bytes: sql<number>`${stored}`.as('bytes'),
          total: sql<number>`sum(${stored}) over (order by ${sourceItems.id})`.as('total'),
        })
        .from(sourceItems)
        .where(after ? gt(sourceItems.id, after) : undefined)
        .orderBy(asc(sourceItems.id))
        .limit(PAGE),
    );
    const rows = await tx
      .with(sized)
      .select({
        id: sourceItems.id,
        workspaceId: sourceItems.workspaceId,
        kind: sourceItems.kind,
        folder: folder.path,
        externalRef: sourceItems.externalRef,
        occurredAt: sourceItems.occurredAt,
        createdAt: sourceItems.createdAt,
        contentEnc: sourceItems.contentEnc,
        contentBlob: sourceItems.contentBlob,
        contentRemovedAt: sourceItems.contentRemovedAt,
        summaryEnc: sourceItems.summaryEnc,
        candidates: sql<number>`(select count(*) from ${sized})::int`,
      })
      .from(sized)
      .innerJoin(sourceItems, eq(sourceItems.id, sized.id))
      .leftJoin(folder, eq(folder.id, sourceItems.folderNodeId))
      .where(fits(read.pageBytes, sized))
      .orderBy(asc(sourceItems.id));
    // A forget's source names its memory (forget:<id>), which a rule may hide from whoever may
    // read the source, as GET sources/{id} does.
    const named = await namingOnlyReadable(
      tx,
      caller,
      rows.map((row) => ({ ...row, source_ref: row.externalRef })),
    );
    return named.map(({ source_ref, ...row }) => ({ ...row, externalRef: source_ref }));
  });
  // The sessions whose object is missing, in one line once the sources are written or stop.
  let missing = 0;
  try {
    for await (const rows of pages) {
      // Sealed bodies are fetched outside any transaction, a run at a time; then the run is decrypted.
      for (const run of storeRuns(rows)) {
        const bodies: ({ row: (typeof rows)[number] } & SealedBody)[] = [];
        for await (const { item: row, fetched } of fetchSourceBodies(ctx, run, (row) => row)) {
          const body = await sealedBody(read, ctx, row, fetched);
          if (body.missing) missing += 1;
          bodies.push({ row, ...body });
        }
        yield* decryptParts(
          read,
          bodies,
          (decrypt, { row, sealed, removedAt }) => ({
            id: row.id,
            kind: row.kind,
            folder: row.folder,
            externalRef: row.externalRef,
            occurredAt: iso(row.occurredAt),
            createdAt: row.createdAt.toISOString(),
            content: sealed === null ? null : decrypt('source_items.content_enc', row.id, sealed),
            // Opened with its batch's decrypter, then parsed as readSourceSummary parses it.
            summary:
              row.summaryEnc === null
                ? null
                : sourceSummarySchema.parse(
                    JSON.parse(decrypt('source_items.summary_enc', row.id, row.summaryEnc)),
                  ),
            contentRemovedAt: iso(removedAt),
          }),
          (source) => (source.content?.length ?? 0) + (source.summary?.text.length ?? 0),
        );
      }
    }
  } finally {
    if (missing > 0) {
      log.warn('An export wrote sessions whose transcript object is missing without their body', {
        workspaceId,
        sessions: missing,
      });
    }
  }
}

async function* readImprovements(read: Read): AsyncGenerator<ExportData['improvements']> {
  const pages = paged(read, async (tx, after) => {
    // A page reads each improvement through its policy, which the planner prices past the JIT
    // threshold, as it does the count (no-jit.ts). The setting ends with the page's transaction.
    await withoutJit(tx);
    return tx
      .select({
        id: improvements.id,
        path: nodes.path,
        status: improvements.status,
        baseVersion: improvements.baseVersion,
        titleEnc: improvements.titleEnc,
        whyEnc: improvements.whyEnc,
        newBodyEnc: improvements.newBodyEnc,
        createdAt: improvements.createdAt,
      })
      .from(improvements)
      .innerJoin(nodes, eq(nodes.id, improvements.nodeId))
      .where(after ? gt(improvements.id, after) : undefined)
      .orderBy(asc(improvements.id))
      .limit(PAGE);
  });
  for await (const rows of pages) {
    yield await read.decryptPage((batch) =>
      openRows(
        batch,
        rows,
        0,
        Number.POSITIVE_INFINITY,
        (decrypt, row) => ({
          id: row.id,
          path: row.path,
          status: row.status,
          baseVersion: row.baseVersion,
          title: decrypt('improvements.title_enc', row.id, row.titleEnc),
          why: decrypt('improvements.why_enc', row.id, row.whyEnc),
          newBody: decrypt('improvements.new_body_enc', row.id, row.newBodyEnc),
          createdAt: row.createdAt.toISOString(),
        }),
        (improvement) => improvement.newBody.length,
      ),
    );
  }
}
