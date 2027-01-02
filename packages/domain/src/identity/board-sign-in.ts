// A self-hosted board signs a person in with a device code (RFC 8628): they allow a short code on this server
// and the board gets a token that acts as them. Storage and lifetimes: 382-board-sign-in.sql; routes:
// apps/api/src/routes/board-sign-in.ts; what it opens: auth.ts. No audit event, as it belongs to no
// workspace.
import { randomInt, randomUUID } from 'node:crypto';
import { boardSignIn } from '@onebrain/core';
import { withUser } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { DomainError } from '../errors.ts';
import type { Ctx } from '../types.ts';
import { BOARD_TOKEN_PREFIX, isBoardToken } from './board-credential.ts';
import { OauthError } from './oauth.ts';
import { hashWebSecret, isWebSecret, newWebSecret } from './web-credential.ts';

/** The one client of this flow. Public, as every program can say it is the board. */
export const BOARD_CLIENT = 'onebrain-board';
export const BOARD_TOKEN_SECONDS = 60 * 60;
export const BOARD_CODE_SECONDS = 10 * 60;

/** No vowels, so no words, and no two letters that look alike (RFC 8628 6.1). */
const LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';
const CODE = new RegExp(`^[${LETTERS}]{8}$`);

type Board = Pick<Ctx, 'db' | 'env'>;

function requireBoard(ctx: Pick<Ctx, 'env'>): void {
  if (!boardSignIn(ctx.env)) throw new DomainError('not_found', 'No such route');
}

/** The hash of a code as a person types it, or null for what cannot be one. */
function codeHash(typed: string): string | null {
  if (typed.length > 32) return null;
  const code = typed.toUpperCase().replace(/[\s-]/g, '');
  return CODE.test(code) ? hashWebSecret(code) : null;
}

const newToken = () => `${BOARD_TOKEN_PREFIX}${newWebSecret()}`;

/** A new code: the long one the board keeps, and the short one it shows the person. */
export async function openBoardCode(ctx: Board): Promise<{ deviceCode: string; userCode: string }> {
  requireBoard(ctx);
  for (let tried = 0; tried < 5; tried += 1) {
    const code = Array.from({ length: 8 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
    const deviceCode = newWebSecret();
    // The raw handle only calls the definer functions of 382-board-sign-in.sql: nobody is known yet.
    const [row] = await ctx.db.execute<{ ok: boolean }>(
      sql`select add_board_code(${hashWebSecret(deviceCode)}::text, ${hashWebSecret(code)}::text) as ok`,
    );
    if (row?.ok) return { deviceCode, userCode: `${code.slice(0, 4)}-${code.slice(4)}` };
  }
  throw new Error('board_codes: five codes in a row were taken');
}

/** Whether a typed code waits for this person's answer. Asking marks it opened (add_board_code). */
export async function boardCodeWaits(
  ctx: Board,
  principalId: string,
  typed: string,
): Promise<boolean> {
  return askAsPerson(ctx, principalId, typed, (hash) => sql`board_code_waits(${hash}::text)`);
}

/** The person's yes or no. False when the code waits no more. */
export async function decideBoardCode(
  ctx: Board,
  principalId: string,
  typed: string,
  allow: boolean,
): Promise<boolean> {
  const decide = (hash: string) => sql`decide_board_code(${hash}::text, ${allow}::boolean)`;
  return askAsPerson(ctx, principalId, typed, decide);
}

/** What one function of 382-board-sign-in.sql answers this person about a code they typed. */
async function askAsPerson(
  ctx: Board,
  principalId: string,
  typed: string,
  ask: (hash: string) => SQL,
): Promise<boolean> {
  requireBoard(ctx);
  const hash = codeHash(typed);
  if (!hash) return false;
  const [row] = await withUser(ctx.db, { principalId, requestId: randomUUID() }, (tx) =>
    tx.execute<{ ok: boolean }>(sql`select ${ask(hash)} as ok`),
  );
  return row?.ok === true;
}

export type BoardTokens = { access: string; refresh: string };

const SAYS = {
  authorization_pending: 'Nobody decided yet. Ask again in a few seconds.',
  access_denied: 'The person did not allow it',
  expired_token: 'This code does not work, or not any more. Start again.',
} as const;

/** The tokens of a code a person allowed, once. An OauthError of RFC 8628 3.5 for any other. */
export async function tradeBoardCode(ctx: Board, deviceCode: string): Promise<BoardTokens> {
  requireBoard(ctx);
  if (!isWebSecret(deviceCode)) throw new OauthError('expired_token', SAYS.expired_token);
  const tokens = { access: newToken(), refresh: newToken() };
  const [row] = await ctx.db.execute<{ said: 'ok' | keyof typeof SAYS }>(
    sql`select trade_board_code(${hashWebSecret(deviceCode)}::text,
                                ${hashWebSecret(tokens.access)}::text,
                                ${hashWebSecret(tokens.refresh)}::text) as said`,
  );
  const said = row?.said ?? 'expired_token';
  if (said !== 'ok') throw new OauthError(said, SAYS[said]);
  return tokens;
}

/** The next two tokens for a refresh token, once. A second use ends the sign-in. */
export async function renewBoardTokens(ctx: Board, refresh: string): Promise<BoardTokens> {
  requireBoard(ctx);
  const tokens = { access: newToken(), refresh: newToken() };
  const [row] = isBoardToken(refresh)
    ? await ctx.db.execute<{ ok: boolean }>(
        sql`select renew_board_tokens(${hashWebSecret(refresh)}::text,
                                      ${hashWebSecret(tokens.access)}::text,
                                      ${hashWebSecret(tokens.refresh)}::text) as ok`,
      )
    : [];
  if (!row?.ok) {
    throw new OauthError('invalid_grant', 'This sign-in is over. Connect One Brain again.');
  }
  return tokens;
}

/** Ends the sign-in a token belongs to. Says nothing of whether there was one. */
export async function endBoardSignIn(ctx: Board, token: string): Promise<void> {
  requireBoard(ctx);
  if (!isBoardToken(token)) return;
  await ctx.db.execute(sql`select end_board_sign_in(${hashWebSecret(token)}::text)`);
}

/** Ends every sign-in of this person from the board. How many there were. */
export async function endMyBoardSignIns(ctx: Board, principalId: string): Promise<number> {
  requireBoard(ctx);
  const [row] = await withUser(ctx.db, { principalId, requestId: randomUUID() }, (tx) =>
    tx.execute<{ n: number }>(sql`select end_my_board_sign_ins() as n`),
  );
  return row?.n ?? 0;
}
