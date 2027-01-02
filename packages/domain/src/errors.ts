export const ERROR_STATUS = {
  invalid_request: 400,
  agent_is_owned: 400,
  unauthorized: 401,
  forbidden: 403,
  insufficient_scope: 403,
  not_invited: 403,
  key_paused: 403, // an agent key paused after 50 large deletions, deletes or forgets in 10 minutes, or 1,000 in 24 hours
  not_found: 404,
  invite_not_valid: 404, // an invite link that is unknown, used, over or revoked: never which
  conflict: 409,
  evidence_restricted: 409, // a loop proposal whose evidence not every reader of the file may read any more
  outdated: 409, // a loop proposal that rests on a memory that was corrected or forgotten, or an agent's restore that may state one again (error.path)
  forgotten: 409, // a save that matches what a person forgot in this place (error.forgottenId)
  large_deletion: 409, // an agent's write that would cut most of a file (error.path, error.keptPercent)
  already_known: 409, // a save that restates what a file the caller can read already says (error.duplicateOf)
  stale_cursor: 410, // a cursor of the coding agents that is ahead, of a chat that is gone or of another form: read a snapshot
  file_too_large: 413, // a file body over FILE_MAX_BYTES
  source_too_large: 413, // a session or upload over SOURCE_MAX_BYTES
  untrusted_content: 422, // a file write, not a person's in the web app, with instructions aimed at an AI (error.path)
  key_revoked: 423,
  too_many_requests: 429,
  limit_exceeded: 429, // a limit somebody set on a tree of coding agents, which the message names
  not_implemented: 501,
  // A deadlock or a serialization failure, a database that cannot be reached (busyError), or no
  // slot free in the API for 5 s (apps/api/src/gate.ts): nothing changed, send it again.
  busy: 503,
  // The coding agents did not answer (coding-agents/bridge.ts). Unlike busy, a change may have been made.
  unavailable: 503,
} as const;
export type ErrorCode = keyof typeof ERROR_STATUS;

/** The one error the domain throws on purpose. The API turns it into { error: { code, message, ...extra } }. */
export class DomainError extends Error {
  readonly code: ErrorCode;
  readonly extra: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.extra = extra;
  }
}

/** SQLSTATE our own SQL raises to refuse a caller on purpose: a trigger or definer function. 403. */
export const SQLSTATE_FORBIDDEN = 'OB403';
/**
 * SQLSTATE raised when a query runs without app.workspace_id: a bug, 500. An agent key that is refused
 * raises OB401 instead, which askSigningIn (@onebrain/db) answers as no row: nothing behind it ran.
 */
export const SQLSTATE_NO_WORKSPACE = 'OB001';
/**
 * SQLSTATE note_key_guard_event raises for a key that is already paused, with paused_at as ISO
 * 8601 in DETAIL (99-key-pause-state.sql). countGuardEvent turns it into key_paused.
 */
export const SQLSTATE_KEY_PAUSED = 'OBPAU';
/**
 * SQLSTATE nodes_parent_guard raises (102-node-parent-guard.sql) for a node written from a parent
 * that a folder move or a folder delete changed meanwhile. 409: nothing was written.
 */
export const SQLSTATE_FOLDER_CHANGED = 'OB409';
/** A deadlock and a serialization failure: Postgres rolled the transaction back. */
const SQLSTATE_BUSY = ['40P01', '40001'];
/** Three seconds fits a short database restart, where one second is right for a deadlock. */
export const DATABASE_AWAY_RETRY_SECONDS = 3;
/**
 * postgres.js throws these before a connection is ready. ECONNREFUSED rejects the TCP connect,
 * CONNECT_TIMEOUT stops it or the startup exchange, and 57P03 is Postgres refusing a startup
 * packet while starting or stopping. No application statement ran, so sending again cannot
 * repeat a write. ECONNREFUSED and CONNECT_TIMEOUT require the driver's shape, not only a code:
 * a failed fetch has the same cause for another service. Other socket codes can mean an
 * established connection dropped after a write or COMMIT went out; 57P01 and 57P02 likewise
 * end an established session. A commit may then already have succeeded without its
 * acknowledgement arriving, so those stay 500.
 */
/** Whether `error` is a database failure known to happen before any statement ran. */
export function isDatabaseAway(error: unknown): boolean {
  const code = pgErrorCode(error);
  if (code === '57P03') return true;
  if (code !== 'ECONNREFUSED' && code !== 'CONNECT_TIMEOUT') return false;
  const wrapped = error as {
    name?: unknown;
    cause?: unknown;
    query?: unknown;
    params?: unknown;
  };
  const cause = wrapped.cause as { name?: unknown } | undefined;
  if (
    !(error instanceof Error) ||
    !['Error', 'DrizzleQueryError', 'AggregateError'].includes(wrapped.name as string) ||
    (wrapped.name === 'DrizzleQueryError' &&
      (typeof wrapped.query !== 'string' || !Array.isArray(wrapped.params))) ||
    (cause !== undefined &&
      !(cause instanceof Error) &&
      !['Error', 'AggregateError'].includes(cause?.name as string))
  ) {
    return false;
  }
  // A failed fetch is a TypeError whose cause carries these same code and syscall fields for
  // another service. postgres.js makes plain connect Errors, and an AggregateError for several
  // refused addresses. Drizzle wraps either, with its SQL on the outer error, not the raw cause.
  const found = pgError(error) as {
    errors?: unknown;
  };
  const connectErrors =
    Array.isArray(found.errors) && found.errors.length > 0 ? found.errors : [found];
  return connectErrors.every((failed) => {
    if (
      !(failed instanceof Error) ||
      failed.name !== 'Error' ||
      Object.prototype.propertyIsEnumerable.call(failed, 'query')
    ) {
      return false;
    }
    const socket = failed as {
      syscall?: unknown;
      errno?: unknown;
      address?: unknown;
      port?: unknown;
    };
    return (
      (failed as { code?: unknown }).code === code &&
      typeof socket.port === 'number' &&
      typeof socket.address === 'string' &&
      ((code === 'ECONNREFUSED' &&
        socket.syscall === 'connect' &&
        typeof socket.errno === 'number') ||
        (code === 'CONNECT_TIMEOUT' && socket.syscall === undefined && socket.errno === code))
    );
  });
}

type PgError = { code?: unknown; message?: unknown; detail?: unknown };

/** The Postgres error under a Drizzle error (error.cause), or a postgres.js error itself. */
function pgError(error: unknown): PgError | undefined {
  if (error instanceof DomainError || typeof error !== 'object' || error === null) return undefined;
  const { cause } = error as { cause?: PgError };
  return cause?.code !== undefined ? cause : (error as PgError);
}

/** The Postgres SQLSTATE under a Drizzle error (error.cause) or a postgres.js error. */
export function pgErrorCode(error: unknown): string | undefined {
  const code = pgError(error)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** An error as a log line takes it: a database error's message holds the query's parameters. */
export const errorFields = (error: unknown) => ({
  name: error instanceof Error ? error.name : 'Error',
  code: pgErrorCode(error),
});

// Postgres's own words for a missing grant and for a row-level security refusal, the latter with
// or without the policy's name and "(USING expression)". Each names only a table, a function or a
// policy, never a value; any other message does not match.
const REFUSAL =
  /^(?:permission denied for (?:table|function|procedure|schema|sequence|view|materialized view) [\w."]{1,130}|permission denied for column [\w"]{1,65} of relation [\w"]{1,65}|new row violates row-level security policy (?:"\w{1,63}" )?(?:\(USING expression\) )?for table "\w{1,63}")$/;

/**
 * What a 42501 refused, in Postgres's words ("permission denied for function node_at"), or
 * undefined for any other error or any other message. Safe to store and log: REFUSAL lets through
 * names only, so a job's log can say which grant or policy is missing (DEV-13721).
 */
export function pgRefusal(error: unknown): string | undefined {
  const found = pgError(error);
  if (found?.code !== '42501' || typeof found.message !== 'string') return undefined;
  return REFUSAL.test(found.message) ? found.message : undefined;
}

/** The DETAIL of a Postgres error under a Drizzle error, or of a postgres.js error. */
export function pgErrorDetail(error: unknown): string | undefined {
  const detail = pgError(error)?.detail;
  return typeof detail === 'string' ? detail : undefined;
}

/**
 * busy (503) for a deadlock (40P01) or a serialization failure (40001), or a database failure
 * before any statement ran (isDatabaseAway), else null. The first two happen in normal use, an
 * accept against a source delete or a folder delete against a step of the loop, and Postgres
 * rolled the transaction back. All three are safe to send again. The API's error handler answers
 * with Retry-After and the MCP tools pass it on; none records an event.
 */
export function busyError(error: unknown): DomainError | null {
  const code = pgErrorCode(error);
  if (isDatabaseAway(error)) {
    return new DomainError(
      'busy',
      'The database cannot be reached right now. Send the request again in a few seconds.',
      { retryAfterSeconds: DATABASE_AWAY_RETRY_SECONDS },
    );
  }
  if (code === undefined || !SQLSTATE_BUSY.includes(code)) return null;
  return new DomainError(
    'busy',
    'The database was busy with another change. Send the request again in a second.',
  );
}

/**
 * The DomainError for a database error the caller caused, or null. Two refusals are the caller's:
 * it may not change this, so 403. One is row-level security (42501 whose message says
 * "row-level security"). The other is OB403 (SQLSTATE_FORBIDDEN): SQL that refuses a caller on
 * purpose raises with `using errcode = 'OB403'`. A third is nobody's fault: OB409
 * (SQLSTATE_FOLDER_CHANGED), a file or folder written into a folder that was moved or deleted
 * while the write ran, so 409 conflict, and the same request sent again reads the folder where
 * it is now. Any other 42501 is a missing grant, and OB001 (SQLSTATE_NO_WORKSPACE,
 * app.workspace_id is not set) a query without its scope: both are bugs, so null, and the caller
 * answers 500 and logs an error.
 * The API's error handler and the MCP server both use this, and answer with the status of the
 * code it returns.
 */
export function fromDatabaseError(error: unknown): DomainError | null {
  const found = pgError(error);
  if (found?.code === SQLSTATE_FOLDER_CHANGED) {
    return new DomainError(
      'conflict',
      'That folder was moved or deleted while you were saving. Try again.',
    );
  }
  if (
    found?.code === SQLSTATE_FORBIDDEN ||
    (found?.code === '42501' &&
      typeof found.message === 'string' &&
      found.message.includes('row-level security'))
  ) {
    return new DomainError('forbidden', 'You may not change this');
  }
  return null;
}
