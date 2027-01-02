import {
  BULK_PRIORITY,
  FRESH_EXTRACT_PRIORITY,
  log,
  loopExtractionKey,
  QUEUES,
  sendJob,
} from '@onebrain/core';
import { type Tx, withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { decodeHTML } from 'entities';
import type { z } from 'zod';
import { recordAudit } from '../audit/record.ts';
import { encryptField } from '../crypto/index.ts';
import { assertCanCall, callModelWithMeta } from '../models/call.ts';
import { findEndpoint } from '../models/endpoints.ts';
import { BadAnswer, type EndpointTroubleKind, LoopWait } from '../models/errors.ts';
import { requestSchema } from '../models/parse.ts';
import { redact } from '../redaction/index.ts';
import {
  bodyRow,
  type RawBodyColumns,
  readSourceBody,
  type SourceBodyRow,
} from '../sources/body.ts';
import { detectInstructions } from '../trust/detect.ts';
import type { BatchItem, CallMeta, LoopDeps, PreparedCall, SourceTier } from '../types.ts';
import { judgeCandidates } from './audience.ts';
import { usesBatch } from './batches.ts';
import { candidateTier, typedByPerson } from './candidate-tier.ts';
import { type LoopState, loadLoopState, loopCaller } from './guard.ts';
import { onlyOnce } from './in-flight.ts';
import {
  EXTRACT_SOURCE_KINDS,
  ExtractAnswer,
  ExtractItem,
  ExtractReply,
  extractPrompt,
} from './prompts/extract.ts';
import { type CandidatePlace, screenCandidates } from './screen.ts';
import { hasLinkOrImage, stripLinksAndImages } from './strip.ts';
import { cutBefore, type Thresholds, thresholds, type WindowCut } from './thresholds.ts';
import { CUT_MARKER } from './transcript.ts';
import { cutWindows } from './windows.ts';

// Extraction of one window of one source: the windows (windows.ts), the rules per item (screenItems), what may be stored (storable).

/**
 * One item kept from an answer, as extractions.candidates_enc stores it. The model is never asked
 * for the fields added here. tier: candidateTier's answer, or 6 for instructions aimed at an AI
 * (detectInstructions); a row without one is read as 3. personTurn: the quote is a line the person
 * typed (typedByPerson) and the item is not tier 6. refusedAt: when the merge's embedder first
 * refused its text while it answered other text. access: what the access rules say of its text
 * (judgeCandidates); left out where nobody was asked, which the merge reads as undecided while a
 * rule is active.
 */
export type Candidate = z.infer<typeof ExtractItem> & {
  tier?: SourceTier;
  personTurn?: true;
  refusedAt?: string;
  access?: { ruleIds: string[]; versions: Record<string, number>; unsure: boolean };
};

/**
 * The shortest quote that proves anything, white space collapsed. A word or two ("Acme") is a
 * passage of nearly every session about it, so an invented memory could carry it.
 */
export const MIN_QUOTE_CHARS = 12;
/** The most rows dueExtractions answers at once. The batch job cuts the list to its own size. */
export const MAX_DUE_EXTRACTIONS = 1_000;
/**
 * Why a row was set `skipped`. Its window no longer exists: a row keeps its cut, so only for a
 * source with fewer windows than its ordinal says. `endpoint_refused`: see waitForEndpoint.
 */
export type SkipReason =
  | 'folder_deleted'
  | 'kind'
  | 'no_window'
  | 'endpoint_refused'
  | 'content_removed';

const CANDIDATES_COLUMN = 'extractions.candidates_enc';
const MAX_ATTEMPTS = 3;
const ERROR_KIND = /^[a-z_]{1,40}$/;
// A masked value is written [redacted:kind]. With one of these right behind it, Markdown reads it
// as the label of a link or of a link definition.
const MASK_AS_LABEL = /(?<=\[redacted:[^\]\s]+)\](?=[([:])/g;
// And with a '!' right before it, as an image.
const MASK_AS_IMAGE = /!(?=\[redacted:[^\]\s]+\])/g;
// And with a '<' right before it and a '>' behind, as an address in angle brackets: the mask
// holds a colon. A number written `<+1 415 555 0100>` would take its whole item with it.
const MASK_AFTER_ANGLE = /<(?=\[redacted:[^\]\s]+\])/g;
// What a page does not show: format characters and the other code points Unicode says to ignore.
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
// A backslash before ASCII punctuation: Markdown shows the punctuation mark alone.
const ESCAPED = /\\([!-/:-@[-`{-~])/g;
// What a reader reads past: the marks of emphasis, strike-through and code (`jo@exam**ple**.com`),
// and a backslash that is no escape.
const READ_PAST = /[*~`\\]/g;
// A '_' that is not between two letters or digits: Markdown may read it as a mark of emphasis,
// which a page does not show (`_jo@example.com_`, `+1 415 _555_ 0100`).
const LONE_UNDERSCORE = /(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu;

/**
 * Characters dropped from model text, none of which shows on a page: C0 and C1 controls but newline
 * and tab (an answer can carry the escape codes a terminal obeys), and the format characters no
 * spelling needs (soft hyphen, zero-width space, direction overrides, word joiner, isolates, byte
 * order mark). The joiners and direction marks (U+200C to U+200F) stay: Persian, Arabic-script and
 * Indic words and emoji are spelled with them. A value split by one of them is redactForReader's to
 * catch.
 */
const isDropped = (code: number) =>
  (code < 0x20 && code !== 0x0a && code !== 0x09) ||
  (code >= 0x7f && code <= 0x9f) ||
  code === 0xad ||
  code === 0x200b ||
  (code >= 0x202a && code <= 0x202e) ||
  (code >= 0x2060 && code <= 0x2069) ||
  code === 0xfeff;

/** The text without control and invisible format characters (isDropped). Newline and tab stay. */
function dropControls(text: string): string {
  let out = '';
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    if (!isDropped(text.charCodeAt(i))) continue;
    out += text.slice(from, i);
    from = i + 1;
  }
  return from === 0 ? text : out + text.slice(from);
}

/**
 * The text as a reader of the rendered page sees it, as far as the redactor cares: escapes and
 * character references resolved, no invisible character or mark a reader reads past, one plain space
 * and one plain hyphen for every kind. Only ever read by the redactor, never stored.
 */
const readerView = (text: string) =>
  decodeHTML(text.replace(ESCAPED, '$1'))
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .replace(READ_PAST, '')
    .replace(LONE_UNDERSCORE, '')
    .replace(/\s+/g, ' ')
    .replace(/[\p{Pd}\u2212]/gu, '-');

/**
 * The text with everything the redactor knows masked, or null when some value in it is written so
 * that the redactor misses it, or masks only part of it, and a reader sees it whole.
 * So the redactor reads it twice more, as a reader sees it (readerView): it is refused when
 * something is still found in the view of the masked text, and when that view is not what masking
 * the reader's view gives. What was masked is compared, not how many: a count stays level when one
 * value is masked and another only shows in the view. The text keeps its own spelling.
 * A mask must not become a link in turn, so a space parts it from a bracket, a colon, a '!' or a
 * '<' next to it. Nothing is stripped: the caller decides what a link means.
 */
export function redactForReader(text: string): string | null {
  const masked = redact(text).text;
  const seen = readerView(masked);
  if (Object.keys(redact(seen).found).length > 0) return null;
  if (seen !== redact(readerView(text)).text) return null;
  return masked
    .replace(MASK_AS_LABEL, '] ')
    .replace(MASK_AS_IMAGE, '! ')
    .replace(MASK_AFTER_ANGLE, '< ');
}

/**
 * What a model wrote, as it may be stored: no control character, no link or image, nothing the
 * redactor knows. Controls and links go first, so the redactor reads the text as it will be stored.
 * '' when the text hides a value from the redactor or still holds a link.
 */
export function storable(text: string): string {
  const kept = storableWhy(text);
  return 'text' in kept ? kept.text : '';
}

/**
 * storable, with the reason when it keeps nothing: `empty`, or `hidden` when the text hides a value
 * from the redactor or still holds a link once its masks are parted.
 */
export function storableWhy(text: string): { text: string } | { drop: 'empty' | 'hidden' } {
  const stripped = stripLinksAndImages(dropControls(text));
  if (stripped.trim() === '') return { drop: 'empty' };
  const stored = redactForReader(stripped)?.trim();
  if (stored === undefined || stored === '' || hasLinkOrImage(stored)) return { drop: 'hidden' };
  return { text: stored };
}

/** Why an item of an answer is not kept. One reason per item: the first rule it breaks, in this order. */
export const DROP_REASONS = [
  'shape',
  'extra',
  'quote',
  'length',
  'empty',
  'hidden',
  'prompt',
  'duplicate',
] as const;
export type DropReason = (typeof DROP_REASONS)[number];

/** An item whose text shares a run of this many characters with the system prompt only restates the prompt. */
const RESTATE_MIN = 40;
/** What core's redact puts where it found something. */
const MASK = /\[redacted:[^\]\s]+\]/g;
/**
 * What the reader of a session writes before a message (transcript.ts). It is no text of the
 * session and a model may copy it into the start of a quote, so screenItems reads the quote without
 * it. The window keeps it: the quote's tier is read from its line.
 */
export const READER_PREFIX =
  /^\s*(?:(?:user|human|assistant|tool)\s*:\s*)?(?:\[tool [^\]\s]+\]\s*|\[not typed by the person\]\s*)?/i;

/** A JSON string escape: \uXXXX, a letter for a control character, or a quote, backslash or slash. */
const JSON_ESCAPE = /\\(?:u([0-9a-fA-F]{4})|([bfnrt])|(["\\/]))/g;
const CONTROL: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const unescapeJson = (text: string) =>
  text.replace(JSON_ESCAPE, (_escape, hex?: string, letter?: string, kept?: string) =>
    hex ? String.fromCharCode(Number.parseInt(hex, 16)) : (CONTROL[letter ?? ''] ?? kept ?? ''),
  );
const collapse = (text: string) => text.replace(/\s+/g, ' ').trim();
/**
 * A text two ways, for finding a quote, white space collapsed: as written, and with its JSON
 * escapes read. A session can hold JSON lines, whose escapes a model does not copy.
 */
const views = (text: string): [asWritten: string, unescaped: string] => [
  collapse(text),
  collapse(unescapeJson(text)),
];
/** Whether one view of a quote is a passage of one view of a text. */
const within = (quote: string[], text: string[]) =>
  quote.some((passage) => text.some((view) => view.includes(passage)));
/**
 * Whether a view of a quote is in a view of the source, or, across the marker of a cut
 * (CUT_MARKER), in parts: the text before and after each marker, each at least MIN_QUOTE_CHARS, in
 * that order.
 */
const inSource = (quote: string[], source: string[]) =>
  within(quote, source) ||
  quote.some((passage) => {
    const parts = passage.split(CUT_MARKER).map((part) => part.trim());
    if (parts.length === 1 || parts.some((part) => part.length < MIN_QUOTE_CHARS)) return false;
    return source.some((view) => inOrder(parts, view));
  });

/** Whether each part is a passage of the text, each after the one before it. */
function inOrder(parts: string[], text: string): boolean {
  let from = 0;
  for (const part of parts) {
    const at = text.indexOf(part, from);
    if (at === -1) return false;
    from = at + part.length;
  }
  return true;
}
/** For comparing statements: core's dedupe rule, so case and runs of white space do not count. */
const fold = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim();

function restates(text: string, system: string): boolean {
  for (let at = 0; at + RESTATE_MIN <= text.length; at += 1) {
    if (system.includes(text.slice(at, at + RESTATE_MIN))) return true;
  }
  return false;
}

/**
 * Decides which items of a model's answer are kept. Nothing of the answer is trusted. Each item is
 * read on its own and dropped for the first rule it breaks:
 * - shape: it is not one ExtractItem;
 * - extra: it comes after the first maxItems;
 * - quote: under MIN_QUOTE_CHARS, or no passage of the window or of the source. The source check
 *   keeps a quote to text of the session, never text the reader wrote (a role prefix, the marker of
 *   left-out recall, the joint between messages). The source is also read with its escapes read
 *   twice: Codex and Grok keep a call's input as a JSON string inside the JSON line;
 * - length: text over itemTextMax or quote over quoteMax, as the model gave them;
 * - empty, hidden: storableWhy keeps nothing, or no letter or digit is left outside the masks;
 * - prompt: its text shares a run of RESTATE_MIN characters with the system prompt;
 * - duplicate: an item kept before it says the same.
 * What is kept is the stored text and quote. Pure.
 */
export function screenItems(
  items: unknown[],
  context: { window: string; source: string; system: string },
  t: Pick<Thresholds, 'maxItems' | 'itemTextMax' | 'quoteMax'>,
): { kept: Candidate[]; droppedBy: Record<DropReason, number> } {
  const window = views(context.window);
  const source = [...views(context.source), collapse(unescapeJson(unescapeJson(context.source)))];
  const system = fold(context.system);
  const droppedBy = Object.fromEntries(DROP_REASONS.map((reason) => [reason, 0])) as Record<
    DropReason,
    number
  >;
  const kept: Candidate[] = [];
  const seen = new Set<string>();
  const screen = (raw: unknown): Candidate | DropReason => {
    const parsed = ExtractItem.safeParse(raw);
    if (!parsed.success) return 'shape';
    const { text, kind } = parsed.data;
    const quote = parsed.data.quote.replace(READER_PREFIX, '');
    const quoted = views(quote);
    // A short quote, and an empty one above all, is a passage of nearly everything.
    if (
      quoted[1].length < MIN_QUOTE_CHARS ||
      !within(quoted, window) ||
      !inSource(quoted, source)
    ) {
      return 'quote';
    }
    if (text.trim().length > t.itemTextMax || quote.trim().length > t.quoteMax) return 'length';
    const storedText = storableWhy(text);
    if ('drop' in storedText) return storedText.drop;
    const storedQuote = storableWhy(quote);
    if ('drop' in storedQuote) return storedQuote.drop;
    if (!/[\p{L}\p{N}]/u.test(storedText.text.replace(MASK, ''))) return 'empty';
    const key = fold(storedText.text);
    if (restates(key, system)) return 'prompt';
    if (seen.has(key)) return 'duplicate';
    seen.add(key);
    return { text: storedText.text, quote: storedQuote.text, kind };
  };
  items.forEach((raw, index) => {
    const result = index < t.maxItems ? screen(raw) : 'extra';
    if (typeof result === 'string') droppedBy[result] += 1;
    else kept.push(result);
  });
  return { kept, droppedBy };
}

/** The workspace an extraction belongs to (sql/79-extraction-workspace.sql), or null for an unknown id. */
async function workspaceOf(deps: LoopDeps, extractionId: string): Promise<string | null> {
  // A definer function granted to onebrain_loop only: an id in, an id out. No tenant row is read
  // here, so there is no workspace to scope this statement to yet.
  const [row] = await deps.db.execute<{ id: string | null }>(
    sql`select extraction_workspace(${extractionId}::uuid) as id`,
  );
  return row?.id ?? null;
}

type Found = {
  state: string;
  ordinal: number;
  /**
   * The numbers the row's source is cut with (extractions.cut): those of the day its first row was
   * queued. Null on a row from before rows kept them, which is read with the cut of then
   * (cutBefore).
   */
  cut: WindowCut | null;
  sourceId: string;
  kind: string;
  /**
   * The tier createSource stored on an upload from who uploaded it; null for a session
   * and for an upload stored before that.
   */
  tier: number | null;
  /** Where the source was captured: what screenCandidates compares against. */
  place: CandidatePlace;
  /** False when the folder the source was captured in is deleted: such a source is never read. */
  live: boolean;
  /**
   * Where the source's body is (sources/body.ts), still encrypted; null when find was asked not
   * to read it.
   */
  body: SourceBodyRow | null;
};

/**
 * The extraction and its source, still encrypted, or null when either is gone. `lock` holds the row.
 * Without `content` the source's text is not read: a job that already holds the cut skips its TOAST.
 */
async function find(
  tx: Tx,
  workspaceId: string,
  extractionId: string,
  lock: boolean,
  content = true,
): Promise<Found | null> {
  const [row] = await tx.execute<
    {
      state: string;
      ordinal: number;
      cut: WindowCut | null;
      source_item_id: string;
      kind: string;
      source_tier: number | null;
      folder_node_id: string | null;
      owner_principal_id: string | null;
      live: boolean;
    } & RawBodyColumns
  >(sql`
    select e.state, e.ordinal, e.cut, e.source_item_id, s.kind, s.source_tier,
           ${content ? sql`s.content_enc` : sql`null::bytea`} as content_enc,
           s.content_blob, s.content_removed_at,
           s.folder_node_id, s.owner_principal_id,
           ${sourceIsLive(sql`s`)} as live
    from extractions e
    join source_items s on s.workspace_id = e.workspace_id and s.id = e.source_item_id
    where e.workspace_id = ${workspaceId} and e.id = ${extractionId}
    ${lock ? sql`for update of e` : sql``}`);
  if (!row) return null;
  return {
    state: row.state,
    ordinal: row.ordinal,
    cut: row.cut,
    sourceId: row.source_item_id,
    kind: row.kind,
    tier: row.source_tier,
    place: { folderNodeId: row.folder_node_id, ownerPrincipalId: row.owner_principal_id },
    live: row.live,
    body: content ? bodyRow(row.source_item_id, workspaceId, row) : null,
  };
}

/**
 * The SQL test that a source may still be read: it has no folder, or its folder is not deleted.
 * Deleting a folder keeps its sources, which must not be sent to a model afterwards.
 */
export function sourceIsLive(source: SQL): SQL {
  return sql`(${source}.folder_node_id is null or exists (
    select 1 from nodes f
    where f.workspace_id = ${source}.workspace_id and f.id = ${source}.folder_node_id
      and f.deleted_at is null))`;
}

/**
 * One source decrypted and cut for one window: the whole text (what a quote must be in) and the
 * window. A direct job reads it once and its write uses the same: a source changes only by an
 * erasure, which sets its queued and submitted rows `skipped`. Never cached.
 */
type Cut = { text: string; window: string; count: number };

/**
 * Window `found.ordinal` of the source, cut again from the text with the row's own thresholds, so a
 * later change of them moves no window of a waiting source and a batch result is screened against
 * the window the model read. Or why there is none; a kind with no prompt and a removed body are not
 * decrypted.
 */
async function windowOf(
  tx: Tx,
  deps: LoopDeps,
  found: Found,
): Promise<Cut | { skip: 'kind' | 'no_window' | 'content_removed' }> {
  if (!(EXTRACT_SOURCE_KINDS as readonly string[]).includes(found.kind)) return { skip: 'kind' };
  if (found.body === null) throw new Error('The source was read without its text');
  // From the transcripts store or the column; null once removed at its keep time.
  const text = await readSourceBody(tx, deps, found.body);
  if (text === null) return { skip: 'content_removed' };
  const windows = cutWindows({ kind: found.kind, text }, found.cut ?? cutBefore(deps.env));
  const window = windows[found.ordinal];
  return window === undefined ? { skip: 'no_window' } : { text, window, count: windows.length };
}

/**
 * Sets a row `skipped`, in the caller's transaction, which holds it: never sent, merged or tried
 * again. Its candidates go. The event names ids and the reason only.
 */
export async function skipExtraction(
  tx: Tx,
  agentId: string,
  row: { workspaceId: string; extractionId: string; sourceId: string; ordinal: number },
  reason: SkipReason,
): Promise<void> {
  await tx.execute(sql`
    update extractions set state = 'skipped', error_kind = ${reason}, candidates_enc = null,
      updated_at = now()
    where workspace_id = ${row.workspaceId} and id = ${row.extractionId}`);
  await recordAudit(tx, loopCaller(row.workspaceId, agentId), {
    action: 'loop.extract',
    resourceKind: 'source',
    resourceId: row.sourceId,
    detail: {
      extractionId: row.extractionId,
      ordinal: row.ordinal,
      kept: 0,
      dropped: 0,
      model: '',
      skipped: reason,
    },
  });
}

/**
 * The call for one queued extraction, or null when there is nothing to do (not queued, source gone,
 * or set `skipped` here). The first read of ordinal 0 adds a queued row for each further window,
 * with the cut of its own row. Holds no lock or transaction when it returns.
 */
export async function prepareExtraction(
  deps: LoopDeps,
  extractionId: string,
): Promise<PreparedCall | null> {
  return (await prepareRead(deps, extractionId))?.call ?? null;
}

/**
 * The rows the first read of a source added, whether the workspace waits, and whether the source is
 * fresh. The direct path sends these rows (runExtraction).
 */
type Further = { rows: { id: string }[]; paused: boolean; fresh: boolean };

/** A source stored this recently is fresh: its further windows go before the backlog. */
const FRESH_WITHIN = sql`interval '1 day'`;

/**
 * Sends loop-extract for queued rows, after the commit that made them. A lost send is the tick's to
 * repeat and does not stop the ones after it.
 */
export async function sendExtractions(
  deps: Pick<LoopDeps, 'queue'>,
  workspaceId: string,
  rows: { id: string }[],
  priority?: number,
): Promise<void> {
  for (const row of rows) {
    const job = { workspaceId, extractionId: row.id };
    try {
      await sendJob(deps.queue, QUEUES.loopExtract, job, {
        singletonKey: loopExtractionKey(job),
        ...(priority === undefined ? {} : { priority }),
      });
    } catch (error) {
      log.warn('Could not queue the extraction', { workspaceId, name: (error as Error).name });
    }
  }
}

/** prepareExtraction, with the cut it read: a direct job hands it to its write (applyRead). */
async function prepareRead(
  deps: LoopDeps,
  extractionId: string,
): Promise<{ call: PreparedCall; cut: Cut; further: Further | null } | null> {
  const workspaceId = await workspaceOf(deps, extractionId);
  if (!workspaceId) return null;
  const read = await withLoop(deps.db, workspaceId, async (tx, agentId) => {
    const found = await find(tx, workspaceId, extractionId, true);
    if (found?.state !== 'queued') return null;
    const row = { workspaceId, extractionId, sourceId: found.sourceId, ordinal: found.ordinal };
    if (!found.live) {
      await skipExtraction(tx, agentId, row, 'folder_deleted');
      return null;
    }
    const cut = await windowOf(tx, deps, found);
    if ('skip' in cut) {
      await skipExtraction(tx, agentId, row, cut.skip);
      return null;
    }
    let further: Further | null = null;
    if (found.ordinal === 0 && cut.count > 1) {
      // Ids only, like the tick's rows, so no audit event here: loop.extract follows as each window is read.
      // Each with this row's cut, the one that counted them, null when this row has none.
      const rows = await tx.execute<{ id: string }>(sql`
        insert into extractions (workspace_id, source_item_id, ordinal, state, cut)
        select ${workspaceId}::uuid, ${found.sourceId}::uuid, ordinal, 'queued',
               (select cut from extractions
                 where workspace_id = ${workspaceId} and id = ${extractionId})
        from generate_series(1, ${cut.count - 1}::int) as ordinal
        on conflict (source_item_id, ordinal) do nothing
        returning id`);
      if (rows.length > 0) {
        const [about] = await tx.execute<{ paused: boolean; fresh: boolean }>(sql`
          select l.paused_reason is not null as paused,
                 s.created_at > now() - ${FRESH_WITHIN} as fresh
          from loop_settings l
          join source_items s on s.workspace_id = l.workspace_id and s.id = ${found.sourceId}
          where l.workspace_id = ${workspaceId}`);
        further = { rows: [...rows], paused: about?.paused ?? true, fresh: about?.fresh ?? false };
      }
    }
    return { kind: found.kind, cut, further };
  });
  if (!read) return null;
  const { system, user } = extractPrompt(read.kind, read.cut.window);
  const call: PreparedCall = {
    request: {
      system,
      messages: [{ role: 'user', content: user }],
      maxTokens: 2_000,
      ...requestSchema('extract_answer', ExtractAnswer),
    },
    schema: ExtractReply,
    charsRead: read.cut.window.length,
    jobKind: 'extract',
  };
  return { call, cut: read.cut, further: read.further };
}

/**
 * Stores what a model answered for one extraction, in one transaction that first locks the row. The
 * row must be `queued` for a direct answer and `submitted` for a batch one (`meta.batch`): any
 * other state means an answer was written already. So a result applied twice is written once.
 * Nothing of the answer is trusted (ExtractReply, then screenItems). The stored model name is the
 * endpoint entry's, never one a provider answered with.
 */
export async function applyExtraction(
  deps: LoopDeps,
  extractionId: string,
  answer: unknown,
  meta: CallMeta,
): Promise<void> {
  await applyRead(deps, extractionId, answer, meta, null);
}

/**
 * applyExtraction. With `read`, what this job's prepare decrypted and cut (Cut), the source is
 * neither read nor decrypted again: every check on the row and its folder still runs first.
 */
async function applyRead(
  deps: LoopDeps,
  extractionId: string,
  answer: unknown,
  meta: CallMeta,
  read: Cut | null,
): Promise<void> {
  const parsed = ExtractReply.safeParse(answer);
  const workspaceId = await workspaceOf(deps, extractionId);
  if (!workspaceId) return;
  const expected = meta.batch ? 'submitted' : 'queued';
  const model = findEndpoint(deps.env, meta.endpoint)?.model ?? 'unknown';
  const t = thresholds(deps.env);
  const kept = await withLoop(deps.db, workspaceId, async (tx, agentId) => {
    const found = await find(tx, workspaceId, extractionId, true, read === null);
    if (found?.state !== expected) return null;
    const row = { workspaceId, extractionId, sourceId: found.sourceId, ordinal: found.ordinal };
    if (!found.live) {
      await skipExtraction(tx, agentId, row, 'folder_deleted');
      return null;
    }
    if (!parsed.success) {
      await spendAttempt(tx, agentId, workspaceId, extractionId, 'wrong_shape', [expected]);
      return null;
    }
    // A row's source and ordinal never change, so the job's own read is this row's window.
    const cut = read ?? (await windowOf(tx, deps, found));
    if ('skip' in cut) {
      await skipExtraction(tx, agentId, row, cut.skip);
      return null;
    }
    const { kept: first, droppedBy } = screenItems(
      parsed.data.items,
      {
        window: cut.window,
        source: cut.text,
        system: extractPrompt(found.kind, cut.window).system,
      },
      t,
    );
    // The second screen, then the trust tier of each item it kept, and whether the
    // person typed its quote. An item whose quote or text carries instructions aimed at an AI is
    // tier 6 and never the person's, whatever turn it came from (D43): a line pasted into a prompt
    // or an assistant's restatement of a page would otherwise start at the recall floor.
    const second = await screenCandidates(tx, deps, found.place, first);
    const candidates: Candidate[] = second.kept.map((item) =>
      detectInstructions(item.quote) || detectInstructions(item.text)
        ? { ...item, tier: 6 }
        : {
            ...item,
            tier: candidateTier({ kind: found.kind, tier: found.tier }, item, cut.window),
            ...(typedByPerson({ kind: found.kind, tier: found.tier }, item, cut.window)
              ? { personTurn: true as const }
              : {}),
          },
    );
    const stored = candidates.length
      ? Buffer.from(
          await encryptField(
            tx,
            deps,
            workspaceId,
            CANDIDATES_COLUMN,
            extractionId,
            JSON.stringify(candidates),
          ),
        )
      : null;
    await tx.execute(sql`
      update extractions set state = ${stored ? 'extracted' : 'done'}, candidates_enc = ${stored},
        model = ${model}, error_kind = null, updated_at = now()
      where workspace_id = ${workspaceId} and id = ${extractionId}`);
    // Read: a session leaves source_items_outcomes_due_idx, which every tick's look walks.
    await tx.execute(sql`
      update source_items set outcomes_at = now()
      where id = ${found.sourceId} and kind = 'session' and outcomes_at is null`);
    await recordAudit(tx, loopCaller(workspaceId, agentId), {
      action: 'loop.extract',
      resourceKind: 'source',
      resourceId: found.sourceId,
      detail: {
        extractionId,
        ordinal: found.ordinal,
        kept: candidates.length,
        dropped: parsed.data.items.length - candidates.length,
        droppedBy,
        // Counts by code, only when there is something to say: an event of today keeps its shape.
        ...(Object.keys(second.dropped).length > 0 ? { screened: second.dropped } : {}),
        model,
      },
    });
    return candidates.length;
  });
  if (!kept) return;
  // After the commit, and before the merge. A batch result's own merge job does it (audience.ts).
  if (!meta.batch) await judgeCandidates(deps, { workspaceId, extractionId });
  // A lost send is the tick's to repeat: it sends loop-merge for every extracted row.
  try {
    const job = { workspaceId, extractionId };
    await sendJob(deps.queue, QUEUES.loopMerge, job, { singletonKey: loopExtractionKey(job) });
  } catch (error) {
    log.warn('Could not queue the merge', { workspaceId, name: (error as Error).name });
  }
}

/**
 * One more attempt for a row in one of the states `from`: back to queued, failed at the third. The
 * text went to the model, so the event is recorded.
 */
async function spendAttempt(
  tx: Tx,
  agentId: string,
  workspaceId: string,
  extractionId: string,
  errorKind: string,
  from: string[],
): Promise<void> {
  const [row] = await tx.execute<{
    source_item_id: string;
    ordinal: number;
    attempts: number;
  }>(sql`
    update extractions set attempts = attempts + 1,
      state = case when attempts + 1 >= ${MAX_ATTEMPTS} then 'failed' else 'queued' end,
      error_kind = ${errorKind}, updated_at = now()
    where workspace_id = ${workspaceId} and id = ${extractionId}
      and state in (${sql.join(
        from.map((state) => sql`${state}`),
        sql`, `,
      )})
    returning source_item_id, ordinal, attempts`);
  if (!row) return;
  await recordAudit(tx, loopCaller(workspaceId, agentId), {
    action: 'loop.extract',
    resourceKind: 'source',
    resourceId: row.source_item_id,
    detail: {
      extractionId,
      ordinal: row.ordinal,
      kept: 0,
      dropped: 0,
      model: '',
      error: errorKind,
      attempts: row.attempts,
    },
  });
}

/**
 * spendAttempt for a call that came back wrong. An `errorKind` that does not look like a code is
 * stored as `provider_error`, so nothing a provider wrote reaches the row or the audit log.
 */
async function fail(
  deps: LoopDeps,
  extractionId: string,
  errorKind: string,
  from: string[],
): Promise<void> {
  const workspaceId = await workspaceOf(deps, extractionId);
  if (!workspaceId) return;
  const kind = ERROR_KIND.test(errorKind) ? errorKind : 'provider_error';
  await withLoop(deps.db, workspaceId, (tx, agentId) =>
    spendAttempt(tx, agentId, workspaceId, extractionId, kind, from),
  );
}

/**
 * Endpoint trouble that can be the row's own: a window the endpoint cannot finish in time. A 429,
 * another 5xx, a refused key or connection meet any row. A request too large or malformed for the
 * endpoint is a BadAnswer, which spends an attempt.
 */
const ROW_TROUBLE: readonly EndpointTroubleKind[] = ['timeout'];

/**
 * A row the endpoint turns away (not with a 429) while it answers others is skipped this long after
 * its first such refusal (extractions.refused_at).
 */
export const REFUSED_FOR_HOURS = 24;

/**
 * A call of this row met endpoint trouble. The row stays queued and its updated_at moves, so the
 * tick's one probe goes on to the row tried least recently.
 * It was `refused`, the row and not the workspace, when the pause began after the row last waited
 * (only an answer lifts a pause, so the endpoint answered since), and either a tick passed (this
 * call was the probe) or another extraction finished since. An outage answers nobody. Then:
 * - trouble that may be its own (ROW_TROUBLE) spends an attempt, and the third skips the row, so it
 *   does not cost a call every tick;
 * - a 429 does nothing: the key is busy, the row is not at fault;
 * - any other trouble spends nothing, and skips the row REFUSED_FOR_HOURS after its first such
 *   refusal, so it stops pausing the workspace. Only a row that waited before is on that clock: a
 *   row never sent may meet an outage that began later. The tick clears refused_at while the
 *   workspace waits for the cap.
 */
async function waitForEndpoint(
  deps: LoopDeps,
  workspaceId: string,
  extractionId: string,
  trouble: EndpointTroubleKind | undefined,
): Promise<void> {
  const mayCount = trouble !== undefined && ROW_TROUBLE.includes(trouble);
  // The `exists` below reads every finished window of the workspace, so it runs only where `refused`
  // is used: for a timeout (mayCount) or a refusal on the row's clock (onClock), never for a 429.
  await withLoop(deps.db, workspaceId, async (tx, agentId) => {
    const [row] = await tx.execute<{
      source_item_id: string;
      ordinal: number;
      attempts: number;
      refused: boolean;
      clocked: boolean;
      refused_long: boolean;
    }>(sql`
      select e.source_item_id, e.ordinal, e.attempts,
             coalesce(l.paused_reason = 'endpoint' and l.updated_at > e.updated_at
                      and (l.updated_at <= now() - interval '5 minutes'
                           or (${trouble !== 'rate_limited'}
                               and (${mayCount} or e.updated_at > e.created_at)
                               and exists (select 1 from extractions o
                                           where o.workspace_id = e.workspace_id and o.id <> e.id
                                             and o.state in ('extracted', 'done')
                                             and o.updated_at > e.updated_at))),
                      false) as refused,
             e.updated_at > e.created_at as clocked,
             coalesce(e.refused_at <= now() - make_interval(hours => ${REFUSED_FOR_HOURS}), false)
               as refused_long
      from extractions e
      join loop_settings l on l.workspace_id = e.workspace_id
      where e.workspace_id = ${workspaceId} and e.id = ${extractionId} and e.state = 'queued'
      for update of e`);
    if (!row) return;
    const skip = () =>
      skipExtraction(
        tx,
        agentId,
        { workspaceId, extractionId, sourceId: row.source_item_id, ordinal: row.ordinal },
        'endpoint_refused',
      );
    if (row.refused && mayCount) {
      if (row.attempts + 1 >= MAX_ATTEMPTS) return skip();
      return spendAttempt(tx, agentId, workspaceId, extractionId, 'endpoint_refused', ['queued']);
    }
    // A refusal on the row's clock: any other trouble but a 429, for a row that waited before.
    const onClock = row.refused && row.clocked && trouble !== 'rate_limited';
    if (onClock && row.refused_long) return skip();
    await tx.execute(sql`
      update extractions set updated_at = now()
        ${onClock ? sql`, refused_at = coalesce(refused_at, now())` : sql``}
      where workspace_id = ${workspaceId} and id = ${extractionId}`);
  });
}

/**
 * The batch kind's `fail`: acts on a `queued` or `submitted` row, as the batch job may have set it
 * back already.
 */
export const failExtraction = (
  deps: LoopDeps,
  extractionId: string,
  errorKind: string,
): Promise<void> => fail(deps, extractionId, errorKind, ['queued', 'submitted']);

/**
 * The direct path of loop-extract: cheap checks with nothing decrypted (guard, row still queued,
 * cap and key), the read, one call with no transaction open, the write from the same read. Trouble
 * or the cap leaves the row queued with its attempts, and the tick sends it again. A wrong answer
 * spends an attempt only while the row is still `queued`: one a batch took meanwhile is the
 * batch's, and setting it back would pay for it twice. A second job for a running row does nothing.
 */
export async function runExtraction(
  deps: LoopDeps,
  job: { workspaceId: string; extractionId: string },
): Promise<void> {
  await onlyOnce(`extract ${job.extractionId}`, () => extractOnce(deps, job));
}

async function extractOnce(
  deps: LoopDeps,
  job: { workspaceId: string; extractionId: string },
): Promise<void> {
  // The loop's state and the room under the cap, one read for the job.
  const state = await loadLoopState(deps, job.workspaceId, { room: true });
  if (!state) return;
  if ((await workspaceOf(deps, job.extractionId)) !== job.workspaceId) return;
  const [row] = await withLoop(
    deps.db,
    job.workspaceId,
    (tx) =>
      tx.execute<{ state: string }>(sql`
        select state from extractions
        where workspace_id = ${job.workspaceId} and id = ${job.extractionId}`),
    { readOnly: true },
  );
  if (row?.state !== 'queued') return;
  let answered: { value: unknown; meta: CallMeta };
  let read: Cut;
  try {
    // A job that has to wait reads no source: the wait is found before anything is decrypted.
    const checked = await assertCanCall(deps, job.workspaceId, { state });
    const prepared = await prepareRead(deps, job.extractionId);
    if (!prepared) return;
    read = prepared.cut;
    // The further windows of a long source go out now, not at the next tick: not those of a
    // workspace that batches (they are the batch job's, as the tick leaves them), and never while
    // the workspace waits, where the tick's one probe holds. Before the call, so other readers take
    // them at once. A backlog's go at the priority the tick gives them (queueExtractions).
    const further = prepared.further;
    if (further && !further.paused && !usesBatch(deps, state, 'extract')) {
      const backlog = state.mode === 'batch' ? BULK_PRIORITY : undefined;
      await sendExtractions(
        deps,
        job.workspaceId,
        further.rows,
        further.fresh ? FRESH_EXTRACT_PRIORITY : backlog,
      );
    }
    answered = await callModelWithMeta(deps, {
      workspaceId: job.workspaceId,
      jobKind: prepared.call.jobKind,
      charsRead: prepared.call.charsRead,
      request: prepared.call.request,
      schema: prepared.call.schema,
      checked, // the cap is checked once, above
    });
  } catch (error) {
    if (error instanceof LoopWait) {
      if (error.reason === 'endpoint') {
        await waitForEndpoint(deps, job.workspaceId, job.extractionId, error.trouble);
      }
      return;
    }
    if (error instanceof BadAnswer) return fail(deps, job.extractionId, error.kind, ['queued']);
    throw error;
  }
  // The source as prepare decrypted and cut it: one read of it per job, not two.
  await applyRead(deps, job.extractionId, answered.value, answered.meta, read);
}

/**
 * The queued extractions of a workspace, oldest source first: what the batch job may submit. A row
 * whose source may not be read is listed too: prepareExtraction skips it.
 */
export async function dueExtractions(deps: LoopDeps, state: LoopState): Promise<BatchItem[]> {
  const rows = await withLoop(deps.db, state.workspaceId, (tx) =>
    tx.execute<{ id: string }>(sql`
      select e.id
      from extractions e
      join source_items s on s.workspace_id = e.workspace_id and s.id = e.source_item_id
      where e.workspace_id = ${state.workspaceId} and e.state = 'queued'
      order by s.created_at, s.id, e.ordinal
      limit ${MAX_DUE_EXTRACTIONS}`),
  );
  return rows.map(({ id }) => ({ customId: id, kind: 'extract' as const, extractionId: id }));
}
