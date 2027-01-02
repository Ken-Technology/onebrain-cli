import { DomainError, type ErrorCode, fromDatabaseError, pgErrorCode } from '../errors.ts';

type Code = 'P0002' | '23505' | '22023' | 'OB403';

const CODES: Record<Code, [ErrorCode, string]> = {
  P0002: ['not_found', 'No such thing'],
  '23505': ['conflict', 'That already exists'],
  '22023': ['invalid_request', 'The request is not valid'],
  OB403: ['forbidden', 'You may not change this'],
};

const known = (code: string | undefined): code is Code =>
  code !== undefined && Object.hasOwn(CODES, code);

/**
 * Maps this folder's SQL errors to DomainError (P0002, 23505, 22023, OB403) with `messages[code]` or generic,
 * never the database's, which can hold parameters. Else fromDatabaseError or rethrow, so a missing grant
 * stays a 500.
 */
export function mapPgError(error: unknown, messages: Partial<Record<Code, string>> = {}): never {
  const code = pgErrorCode(error);
  if (known(code)) {
    const [errorCode, fallback] = CODES[code];
    throw new DomainError(errorCode, messages[code] ?? fallback);
  }
  throw fromDatabaseError(error) ?? error;
}
