import {
  codeOf,
  errorBody,
  errorOf,
  type OneBrainError,
  type Reply,
  retryAfterOf,
} from './errors.ts';
import type { components } from './schema.ts';

type Source = components['schemas']['Source'];

/**
 * Which part of a session a post carries. `maskedBy`, on a part masked here before the cut, names
 * the rules: a post sends it in MASK_RULES_HEADER, and a server that masks by other rules refuses
 * the part (409) and stores nothing of it.
 */
export type Part = { n: number; of: number; maskedBy?: string };
/** Posts the whole session, or with `part` one part of it, as its own source. */
export type PostSource = (content: Uint8Array, part?: Part) => Promise<Reply<Source>>;

/**
 * Masks a whole session and gives it back in pieces: the masked text between `cuts`, the offsets
 * into `text`, one more than there are cuts (`redactInParts` of `@useonebrain/sdk/redaction` with
 * `toolOutput`). Null when it cannot, as with no redactor. It must mask as the server does: it is
 * also asked what the server stores of one part read alone.
 */
export type MaskParts = (
  text: string,
  cuts: readonly number[],
) => string[] | null | Promise<string[] | null>;

/**
 * The response header that names the rules the server masks a source by, a fingerprint of its
 * redactor. An older server sends none.
 */
export const MASK_RULES_HEADER = 'OneBrain-Mask-Rules';

/**
 * A caller's redactor for a session sent in parts: `parts` masks the session whole, by the rules
 * `rules` is the fingerprint of. Used only for a server that names the same rules.
 */
export type SessionMask = { rules: string; parts: MaskParts };

/**
 * Why a session over the cap is cut before it is masked though the caller gave a `mask`. `rules`:
 * the server names other rules, or none. `rules-changed`: it changed them while the parts went.
 * `redactor`: the caller has none.
 */
export type CutFirst = 'rules' | 'rules-changed' | 'redactor';

/** What happened to one part of a session over the cap (`maxBytes`), as it happens. */
export type PartOutcome = { part: Part; bytes: number; maxBytes: number } & (
  | { stored: Source }
  | { refused: OneBrainError }
  | { rateLimited: OneBrainError }
);

/**
 * What uploadSession did. `whole`: the server's answer to the whole session is the outcome,
 * whatever it was but "too large", or a refusal for another reason (busy, 429, 5xx) before any part
 * went. `parts`: the session was over `maxBytes` and went in parts.
 */
export type UploadOutcome =
  | { whole: Reply<Source> }
  | {
      maxBytes: number;
      /** Every part, in order. */
      parts: number;
      stored: Source[];
      /** How many of the stored parts had been stored before. */
      duplicates: number;
      /** A part still busy after its retries is the last one here: the parts after it were not sent. */
      refused: { part: Part; bytes: number; error: OneBrainError }[];
      /** The part a second 429 stopped at, and that 429; the parts from it on were not sent. */
      rateLimited: { part: Part; error: OneBrainError } | null;
      notSent: number;
    };

/** The largest source the server stores, from a 413 source_too_large; else null. */
function capFrom(reply: Reply): number | null {
  const error = errorBody(reply);
  return reply.response.status === 413 &&
    error.code === 'source_too_large' &&
    typeof error.maxBytes === 'number'
    ? error.maxBytes
    : null;
}

/** The largest SOURCE_MAX_BYTES a server takes: no server stores a session over it whole. */
export const LARGEST_CAP_BYTES = 8_000_000;

/**
 * Whether a post failed as Node's fetch does when the other side closes while the body is still
 * going: a server answers 413 before it reads a body over its limit, and fetch then loses the
 * answer.
 */
function closedWhileSending(error: unknown): boolean {
  const { code } = ((error instanceof TypeError && error.cause) || {}) as { code?: unknown };
  return code === 'EPIPE' || code === 'ECONNRESET' || code === 'UND_ERR_SOCKET';
}

/**
 * The cap when the server refused the whole session as too large, else the reply to answer as
 * `whole`. A 413 source_too_large carries the cap. payload_too_large does not: then a body of
 * spaces half as long, and half again, asks for it. The server checks size first and refuses spaces
 * as empty, so a probe stores nothing.
 */
async function capOf(
  whole: Reply<Source>,
  size: number,
  post: PostSource,
): Promise<number | Reply<Source>> {
  let reply = whole;
  for (let probe = Math.floor(size / 2); ; probe = Math.floor(probe / 2)) {
    const cap = capFrom(reply);
    if (cap !== null) return cap;
    // A probe that was stored (no server stores blanks today) never stands in for the session.
    if (codeOf(reply) !== 'payload_too_large') return reply.response.ok ? whole : reply;
    if (probe === 0) return whole;
    reply = await post(new Uint8Array(probe).fill(0x20));
    if (codeOf(reply) === 'invalid_request') return probe; // under the cap: a part this size fits
  }
}

/** The byte offsets after each line end, and the end: where a session of JSON lines may be cut. */
export function lineEnds(bytes: Uint8Array): number[] {
  const ends: number[] = [];
  for (let at = 0; at < bytes.length; ) {
    const newline = bytes.indexOf(0x0a, at);
    at = newline === -1 ? bytes.length : newline + 1;
    ends.push(at);
  }
  return ends;
}

/**
 * The session in parts of at most `maxBytes` bytes, each cut only at one of `ends` (increasing
 * byte offsets where a message ends; by default after each line end, as for a transcript of one
 * JSON record per line). Joined, the parts give back the session byte for byte. A message longer
 * than `maxBytes` is a part of its own.
 */
export function splitSession(
  bytes: Uint8Array,
  maxBytes: number,
  ends: readonly number[] = lineEnds(bytes),
): Uint8Array[] {
  const parts: Uint8Array[] = [];
  let start = 0; // where the current part starts
  let end = 0; // where its last whole message ends
  for (const next of [...ends, bytes.length]) {
    if (next <= end || next > bytes.length) continue;
    if (next - start > maxBytes && end > start) {
      parts.push(bytes.subarray(start, end));
      start = end;
    }
    end = next;
  }
  if (end > start) parts.push(bytes.subarray(start, end));
  return parts;
}

/**
 * What every part after the first starts with, so each part read alone is read as its session: a
 * Codex rollout's session_meta line (it says whether a person types into it), or a Gemini CLI
 * session's first line (whose it is). Empty otherwise, and for a line over half of `maxBytes`.
 */
export function partHead(bytes: Uint8Array, maxBytes: number): Uint8Array {
  const none = new Uint8Array(0);
  const end = bytes.indexOf(0x0a) + 1;
  if (end === 0 || end * 2 > maxBytes) return none;
  const first = bytes.subarray(0, end);
  try {
    const record: unknown = JSON.parse(new TextDecoder().decode(first));
    const { type, payload, sessionId, projectHash } = (record ?? {}) as Record<string, unknown>;
    if (typeof sessionId === 'string' && typeof projectHash === 'string') {
      return new TextEncoder().encode(`${JSON.stringify({ sessionId, projectHash })}\n`);
    }
    const isObject = typeof payload === 'object' && payload !== null && !Array.isArray(payload);
    return type === 'session_meta' && isObject ? first : none;
  } catch {
    return none;
  }
}

/**
 * A part as it is sent, and where in the session it stands: it holds the session's parts as they are
 * cut (splitSession) from `first` up to `next`, or a piece of them where they are cut again.
 */
type Cut = { bytes: Uint8Array; first: number; next: number };

/** `head`, then `part`. */
function headed(head: Uint8Array, part: Uint8Array): Uint8Array {
  const joined = new Uint8Array(head.length + part.length);
  joined.set(head);
  joined.set(part, head.length);
  return joined;
}

/** The UTF-8 bytes of a text. */
const utf8 = (text: string) => new TextEncoder().encode(text);

/**
 * A part's text as the server reads it before masking: `Blob.text()` drops one leading byte order
 * mark and nothing else. The redactor reads differently with a mark in front.
 */
const asRead = (text: string) => (text.startsWith('\uFEFF') ? text.slice(1) : text);

/** Whether the server refuses a text as empty: it holds nothing but blanks (createSource). */
const isBlank = (text: string) => text.trim() === '';

/** The most characters from the start of a text whose UTF-8 bytes are at most `room`. */
function charsIn(text: string, room: number): number {
  let bytes = 0;
  for (let at = 0; at < text.length; ) {
    const code = text.codePointAt(at) as number;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (bytes > room) return at;
    at += code < 0x10000 ? 1 : 2;
  }
  return text.length;
}

/**
 * Where a masked text with no end in it may be cut so that its start fits `room` bytes, the best
 * first: after one of the last blanks that fit, else at the last character that fits. Never inside
 * a mask.
 */
function cutsInside(text: string, room: number): number[] {
  let most = charsIn(text, room);
  const mask = text.lastIndexOf('[redacted:', most - 1);
  if (mask !== -1 && !text.slice(mask, most).includes(']')) most = mask;
  const at: number[] = [];
  for (let end = most; end > 0 && at.length < 4; end--) {
    if (/\s/.test(text[end - 1] as string)) at.push(end);
  }
  return most > 0 && !at.includes(most) ? [...at, most] : at;
}

/**
 * The parts a session over `maxBytes` is sent in: cut by splitSession, each after the first with
 * partHead in front.
 *
 * With `mask` the session is masked whole first and cut at the same ends, because a part alone can
 * keep a secret the whole session gives away. A mask can make a part longer than `maxBytes`. Such a
 * part goes: as it is, if the server alone masks it the same; else cut again at its own line ends;
 * else, for one line, cut at a blank outside every mask that the server reads the same on both
 * sides. Failing that it goes masked and whole and the server refuses it: it is never sent with a
 * secret the whole session masks. A part left with no text is dropped, its line ends going to the
 * part before.
 *
 * Masking holds the event loop for seconds, so it gets two turns afterwards to drop a connection
 * the server closed meanwhile.
 */
async function partsOf(
  bytes: Uint8Array,
  maxBytes: number,
  ends: readonly number[] | undefined,
  mask: MaskParts | undefined,
): Promise<Cut[]> {
  const head = partHead(bytes, maxBytes);
  const cut = splitSession(bytes, maxBytes - head.length, ends);
  const withHead = (parts: Cut[], front: Uint8Array) =>
    parts.map((part, index) =>
      index === 0 || front.length === 0 ? part : { ...part, bytes: headed(front, part.bytes) },
    );
  const asCut = () =>
    withHead(
      cut.map((part, index) => ({ bytes: part, first: index, next: index + 1 })),
      head,
    );
  if (!mask || cut.length < 2) return asCut();

  const partEnds = new Set<number>();
  let sent = 0;
  for (const part of cut) {
    sent += part.length;
    partEnds.add(sent);
  }
  // Each part read by itself, as the server reads it, then joined, so the cut offsets are those of
  // the masked text whatever the bytes are. A character an end falls into goes whole to the later
  // piece; a byte order mark stays, so an unmasked part is sent byte for byte.
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const cuts: number[] = [];
  const closes: boolean[] = []; // of each piece between two cuts, whether its part ends with it
  let text = '';
  let from = 0;
  for (const end of ends ? [...ends, bytes.length] : partEnds) {
    if (end <= from || end > bytes.length) continue; // as splitSession reads them
    const last = partEnds.has(end);
    text += decoder.decode(bytes.subarray(from, end), { stream: !last });
    if (end < bytes.length) cuts.push(text.length);
    closes.push(last);
    from = end;
  }
  const masked = await mask(text, cuts);
  if (masked === null) return asCut();
  if (masked.length !== closes.length) throw new Error('mask gave another number of parts');

  /** A piece of the session between two cuts: as it is, and as the whole session masks it. */
  type Piece = { raw?: string; masked: string };
  const join = (pieces: Piece[], of: 'raw' | 'masked' = 'masked') =>
    pieces.length === 1 ? (pieces[0]?.[of] ?? '') : pieces.map((piece) => piece[of]).join('');
  // The parts as the session is cut, each with its pieces. `fits`: the part as it is is one the
  // server takes; one that is not is a line or a message over `maxBytes` by itself.
  // `from` and `to`: where the part stands in `text`; `first` and `next`: in `cut` (Cut).
  type Whole = { pieces: Piece[]; all: string; fits: boolean; from: number; to: number } & Omit<
    Cut,
    'bytes'
  >;
  const whole: Whole[] = [];
  let open: Piece[] = [];
  let closed = 0;
  let start = 0;
  for (const [index, piece] of masked.entries()) {
    const to = cuts[index] ?? text.length;
    open.push({ raw: text.slice(cuts[index - 1] ?? 0, to), masked: piece });
    if (!closes[index]) continue;
    // The first part goes without the head in front, so it may be as long as the server takes.
    const fits = (cut[closed]?.length ?? 0) <= maxBytes - (closed === 0 ? 0 : head.length);
    closed += 1;
    const all = join(open);
    const before = whole.at(-1);
    if (before && isBlank(all)) {
      before.pieces.push(...open);
      before.all += all;
      before.to = to;
      before.next = closed;
    } else {
      whole.push({ pieces: open, all, fits, from: start, to, first: closed - 1, next: closed });
    }
    open = [];
    start = to;
  }
  const encoded = whole.flatMap((part) =>
    isBlank(part.all) ? [] : [{ ...part, bytes: utf8(part.all) }],
  );
  const maskedHead = partHead(encoded[0]?.bytes ?? new Uint8Array(0), maxBytes);
  const headText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(maskedHead);
  const room = maxBytes - maskedHead.length;

  /** Whether the server, reading a text alone behind the head, stores `stored` of it. */
  const stores = async (sends: string, stored: string, isFirst: boolean) => {
    const front = isFirst ? '' : headText;
    return (await mask(asRead(front + sends), []))?.[0] === asRead(front + stored);
  };
  /** The piece or part as it is, when it fits and the server masks it to the same text. */
  const asItIs = async (piece: Piece, limit: number, isFirst: boolean) => {
    if (piece.raw === undefined) return null;
    const sends = utf8(piece.raw);
    const same = sends.length <= limit && (await stores(piece.raw, piece.masked, isFirst));
    return same ? sends : null;
  };
  /** A masked piece over the cap, cut inside (cutsInside) where the server changes neither side. */
  const cutInside = async (piece: string, isFirst: boolean) => {
    const out: string[] = [];
    let rest = piece;
    while (utf8(rest).length > room) {
      let cutAt = 0;
      for (const at of cutsInside(rest, room)) {
        const start = rest.slice(0, at);
        if (!isBlank(start) && (await stores(start, start, isFirst && out.length === 0))) {
          cutAt = at;
          break;
        }
      }
      if (cutAt === 0) return null;
      out.push(rest.slice(0, cutAt));
      rest = rest.slice(cutAt);
    }
    if (isBlank(rest)) return out.length > 0 ? out.map(utf8) : null;
    return (await stores(rest, rest, false)) ? [...out, rest].map(utf8) : null;
  };
  /**
   * The lines of a part, each as it is and as the whole session masks it: the mask is asked once
   * more, with the part's own line ends as cuts. Where it cannot say, the masked lines alone.
   */
  const linesOf = async ({ all, from, to }: Whole): Promise<Piece[]> => {
    const ends: number[] = [];
    for (let at = text.indexOf('\n', from) + 1; at > 0 && at < to; ) {
      ends.push(at);
      at = text.indexOf('\n', at) + 1;
    }
    const first = from > 0 ? 1 : 0;
    const asked = [...(first ? [from] : []), ...ends, ...(to < text.length ? [to] : [])];
    const again = asked.length > 0 ? await mask(text, asked) : null;
    const lines = again?.slice(first, first + ends.length + 1) ?? [];
    if (again?.length !== asked.length + 1 || lines.join('') !== all) {
      return (all.match(/[^\n]*\n|[^\n]+$/g) ?? []).map((line) => ({ masked: line }));
    }
    return lines.map((line, index) => ({
      raw: text.slice(ends[index - 1] ?? from, ends[index] ?? to),
      masked: line,
    }));
  };
  /** A part whose masked text is over what the server takes, in what is sent of it. */
  const fitted = async (whole: Whole, isFirst: boolean): Promise<Uint8Array[]> => {
    const { pieces, all } = whole;
    const part = { raw: join(pieces, 'raw'), masked: all };
    const same = await asItIs(part, isFirst ? maxBytes : room, isFirst);
    if (same) return [same];
    const out: Uint8Array[] = [];
    let held = '';
    let size = 0;
    const close = () => {
      if (!isBlank(held)) out.push(utf8(held));
      held = '';
      size = 0;
    };
    // A piece with no text goes with the one before it (the first, with the one after) where the
    // two fit a part: left to open a part of its own, it would be no part, and its blanks lost.
    const together: Piece[] = [];
    for (const piece of ends ? pieces : await linesOf(whole)) {
      const before = together.at(-1);
      const glued = before && (isBlank(piece.masked) || isBlank(before.masked));
      const both = glued ? { masked: before.masked + piece.masked } : null;
      if (both && utf8(both.masked).length <= room) {
        const raw =
          before?.raw === undefined || piece.raw === undefined
            ? {}
            : { raw: before.raw + piece.raw };
        together[together.length - 1] = { ...both, ...raw };
      } else together.push(piece);
    }
    for (const piece of together) {
      const length = utf8(piece.masked).length;
      if (length > room) {
        close();
        const first = isFirst && out.length === 0;
        const fits =
          (await asItIs(piece, first ? maxBytes : room, first)) ??
          (await cutInside(piece.masked, first));
        out.push(...(fits ? (Array.isArray(fits) ? fits : [fits]) : [utf8(piece.masked)]));
        continue;
      }
      if (size + length > room) close();
      held += piece.masked;
      size += length;
    }
    close();
    return out;
  };

  const parts: Cut[] = [];
  for (const [index, part] of encoded.entries()) {
    // A part over `maxBytes` as it is goes whole, and the server refuses it, as it always did.
    const goes = !part.fits || part.bytes.length <= (index === 0 ? maxBytes : room);
    const { first, next } = part;
    for (const bytes of goes ? [part.bytes] : await fitted(part, index === 0)) {
      parts.push({ bytes, first, next });
    }
  }
  // Two turns of the event loop: its timers, then what arrived while it was held.
  await wait(0);
  await wait(0);
  return withHead(parts, maskedHead);
}

/** Resolves after `seconds`; rejects with `signal`'s reason as soon as it aborts. */
const wait = (seconds: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, seconds * 1000);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/**
 * Times a request answered 503 busy is sent again: the server's line was full, or the database
 * ended the request as a deadlock victim, and nothing was changed either way.
 */
const BUSY_RETRIES = 3;
/** The longest wait before one, whatever Retry-After says. */
const BUSY_MAX_WAIT_SECONDS = 10;

/** Whether a reply is 503 busy. */
const isBusy = (reply: Reply) => reply.response.status === 503 && codeOf(reply) === 'busy';

/**
 * What ends sendAgainWhileBusy early. `signal`: when it aborts, it rejects at once with the
 * signal's reason, mid-wait or mid-request. `deadline` (a Date.now() time): a wait that would end
 * after it is not started, so the last busy is answered, and a request still out at it is aborted
 * (it rejects with a TimeoutError, as it does at once, sending nothing, when the deadline has
 * already passed). Only a request sent with the signal `send` gets can be aborted.
 */
export type BusyLimits = { signal?: AbortSignal; deadline?: number };

/**
 * What `send` answers, sent again after a 503 busy up to BUSY_RETRIES times, each after
 * Retry-After (1 second when the answer has none, at most BUSY_MAX_WAIT_SECONDS). It answers the
 * first other reply, or the last busy. uploadSession sends every post through it, and
 * createOneBrain its workspace lookup, there within `limits`.
 */
export async function sendAgainWhileBusy<R extends Reply>(
  send: (signal?: AbortSignal) => Promise<R>,
  limits: BusyLimits = {},
): Promise<R> {
  const { deadline } = limits;
  limits.signal?.throwIfAborted();
  if (deadline !== undefined && Date.now() >= deadline) {
    throw new DOMException('The deadline passed', 'TimeoutError'); // nothing is sent
  }
  // A timer of its own, not AbortSignal.timeout: it is cleared when this returns.
  const late = deadline === undefined ? null : new AbortController();
  const timer =
    late &&
    setTimeout(
      () => late.abort(new DOMException('The deadline passed', 'TimeoutError')),
      Math.max(0, (deadline as number) - Date.now()),
    );
  const signals = [limits.signal, late?.signal].filter((one) => one !== undefined);
  const stop = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  try {
    let reply = await send(stop);
    for (let retry = 0; retry < BUSY_RETRIES && isBusy(reply); retry++) {
      const seconds = Math.min(retryAfterOf(reply) ?? 1, BUSY_MAX_WAIT_SECONDS);
      if (deadline !== undefined && Date.now() + seconds * 1000 >= deadline) break;
      await wait(seconds, stop);
      reply = await send(stop);
    }
    return reply;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * `post`, where one of over twice LARGEST_CAP_BYTES that failed as closedWhileSending answers what
 * the server said and nobody read: 413 payload_too_large. A smaller post every server reads before
 * it answers, so one that fails so was cut by the network, and throws.
 */
function readingRefusal(post: PostSource): PostSource {
  return async (content, part) => {
    try {
      return await post(content, part);
    } catch (error) {
      if (content.length <= 2 * LARGEST_CAP_BYTES || !closedWhileSending(error)) throw error;
      const message = 'The server closed the connection: the request body is over what it reads';
      const body = { error: { code: 'payload_too_large', message } };
      return { error: body, response: Response.json(body, { status: 413 }) };
    }
  };
}

/**
 * Whether the server refused a part for what holds for the whole session: the sign-in, the place,
 * the ref, a limit, a fault of its own. Not for the part's own size, or because it is blank.
 */
function refusesSession(reply: Reply, content: Uint8Array): boolean {
  if (reply.response.ok) return false;
  const code = codeOf(reply);
  if (code === 'source_too_large' || code === 'payload_too_large') return false;
  return code !== 'invalid_request' || new TextDecoder().decode(content).trim() !== '';
}

/** A source the route refuses as blank and never stores: its answer still names the rules. */
const BLANK = new TextEncoder().encode(' ');

/** `post`, sent again after a 503 busy (sendAgainWhileBusy). */
function retryingBusy(post: PostSource): PostSource {
  return (content, part) => sendAgainWhileBusy(() => post(content, part));
}

/**
 * Posts a session as a source: whole, and when that is over the largest source the server stores,
 * again in parts (`<ref>#part-<n>`), each after the first headed by partHead.
 *
 * The session is masked here before the cut (partsOf) only for a server that names the rules of
 * `mask`: text masked by older rules first can keep what the server's own would mask. When the
 * server changes its rules midway it refuses the next part (409), `onCutFirst` hears
 * `rules-changed`, and the rest goes unmasked, numbered on (restOf).
 *
 * A 429 is waited out once, then the upload stops. A busy 503 is retried up to 3 times, then the
 * upload stops. A part refused for another reason is reported and the rest still go. Nothing
 * `onPart` hears holds content.
 *
 * A session over LARGEST_CAP_BYTES is not sent whole: `cap` is asked, and a first part refused for
 * anything but its size answers for the session (`whole`). With a `mask` one blank source goes
 * first, to learn the server's rules; the route stores nothing of it.
 */
export async function uploadSession(options: {
  bytes: Uint8Array;
  post: PostSource;
  /** Where a part may end; by default after each line end. */
  ends?: readonly number[];
  /**
   * The largest source the server stores, asked without sending anything of the session (GET
   * capture/config, `sourceMaxBytes`), or null when the server does not say. Asked once, and only
   * for a session over LARGEST_CAP_BYTES. One that throws counts as null.
   */
  cap?: () => Promise<number | null | undefined>;
  onPart?: (outcome: PartOutcome) => void;
  /**
   * The caller's redactor (SessionMask), or null where it has none: asked for once, and only for
   * a session that is sent in parts. Its `parts` masks the whole session before it is cut
   * (partsOf), for a server that names its `rules`: once with the session, then once for each part
   * its masks made longer than the server takes, with that part alone. Without it the parts go as
   * they are.
   */
  mask?: () => SessionMask | null | Promise<SessionMask | null>;
  /** Hears, once each, why a session with a `mask` is cut before it is masked (CutFirst). */
  onCutFirst?: (why: CutFirst) => void;
}): Promise<UploadOutcome> {
  const { bytes } = options;
  // The rules the server named with its last answer: null for none, as from an older server, and
  // for an answer that never reached the route (a 503 busy, a 429, a request body too large).
  let serverRules: string | null = null;
  const read = readingRefusal(options.post);
  const post = retryingBusy(async (content, part) => {
    const reply = await read(content, part);
    serverRules = reply.response.headers.get(MASK_RULES_HEADER);
    return reply;
  });
  const isLarge = bytes.length > LARGEST_CAP_BYTES;
  const asked = isLarge ? await options.cap?.().catch(() => null) : null;
  // Whether the cap is known without the session sent whole.
  const isKnown =
    typeof asked === 'number' && Number.isSafeInteger(asked) && asked > 0 && bytes.length > asked;
  const maxBytes = isKnown ? asked : await capOf(await post(bytes), bytes.length, post);
  if (typeof maxBytes !== 'number') return { whole: maxBytes };

  // The answer that said the cap came from the route, so it names the server's rules. The capture
  // settings said it without them, so a blank source asks for them, where a mask waits for them.
  if (isKnown && options.mask) {
    const blank = await post(BLANK);
    if (refusesSession(blank, BLANK)) return { whole: blank };
  }
  const named = serverRules;
  const cutFirst = () => partsOf(bytes, maxBytes, options.ends, undefined);
  let parts = await cutFirst();
  let mask: SessionMask | null = null;
  // A session that is one part is not cut: the server masks it whole.
  if (options.mask && parts.length > 1) {
    mask = await options.mask();
    if (mask?.rules === named) parts = await partsOf(bytes, maxBytes, options.ends, mask.parts);
    else {
      options.onCutFirst?.(mask ? 'rules' : 'redactor');
      mask = null;
    }
  }
  const { onPart } = options;

  // One part after another.
  const stored: Source[] = [];
  const refused: { part: Part; bytes: number; error: OneBrainError }[] = [];
  let duplicates = 0;
  let waited = false;
  let rateLimited: { part: Part; error: OneBrainError } | null = null;
  for (let index = 0; index < parts.length; index++) {
    const content = (parts[index] as Cut).bytes;
    const part = { n: index + 1, of: parts.length };
    const about = { part, bytes: content.length, maxBytes };
    // The post hears which rules the part was masked by, so that it can tell the server.
    const sending = mask === null ? part : { ...part, maskedBy: mask.rules };
    let reply = await post(content, sending);
    // Refused for the rules it was masked by, the first part is no answer for the session: see below.
    const isForRules = mask !== null && reply.response.status === 409 && serverRules !== mask.rules;
    if (isKnown && index === 0 && !isForRules && refusesSession(reply, content)) {
      return { whole: reply };
    }
    if (reply.response.status === 429 && !waited) {
      waited = true;
      await wait(retryAfterOf(reply) ?? 1);
      reply = await post(content, sending);
    }
    if (reply.response.status === 429) {
      rateLimited = { part, error: errorOf(reply) };
      onPart?.({ ...about, rateLimited: rateLimited.error });
      break;
    }
    const source = reply.response.ok ? reply.data : undefined;
    // A server that masks by other rules now: it refused the part and stored nothing of it, or, not
    // told what the part was masked by, stored it. Only these two answers say so: any other one may
    // come from before the route, which names no rules.
    if (mask && (source || reply.response.status === 409) && serverRules !== mask.rules) {
      if (source) onPart?.({ ...about, stored: source });
      mask = null;
      options.onCutFirst?.('rules-changed');
      parts = [...parts.slice(0, index), ...restOf(parts, index, await cutFirst())];
      index -= 1;
      continue;
    }
    if (source) {
      stored.push(source);
      if (source.duplicate) duplicates += 1;
      onPart?.({ ...about, stored: source });
      continue;
    }
    const error = errorOf(reply);
    refused.push({ part, bytes: content.length, error });
    onPart?.({ ...about, refused: error });
    if (isBusy(reply)) break;
  }
  return {
    maxBytes,
    parts: parts.length,
    stored,
    duplicates,
    refused,
    rateLimited,
    notSent: parts.length - stored.length - refused.length,
  };
}

/**
 * What is left to send of a session masked here once the server masks by other rules, from the part
 * at `index` on: the session's parts as they are (`cutFirst`), from the one that part starts in, as a
 * client that never masked would send them to this server.
 *
 * But where that part is a later piece of a part that was cut again (partsOf), the pieces before it
 * are sent, so that part of the session is not started again: its other pieces go as the whole
 * session masked them, not named as masked, and what is as it is starts after it.
 */
function restOf(parts: readonly Cut[], index: number, cutFirst: readonly Cut[]): Cut[] {
  const { first, next } = parts[index] as Cut;
  if (parts[index - 1]?.first !== first) return cutFirst.slice(first);
  const pieces = parts.slice(index).filter((part) => part.first === first);
  return [...pieces, ...cutFirst.slice(next)];
}
