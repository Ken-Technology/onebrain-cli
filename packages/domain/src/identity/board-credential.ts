// The token a person's sign-in from the board gives it (DEV-32584). In a file of its own, as
// sign-in.ts asks it and board-sign-in.ts needs what sign-in.ts exports.
import { boardSignIn } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { BOARD_TOKEN_PREFIX } from '../agents/key-format.ts';
import { DomainError } from '../errors.ts';
import type { Ctx } from '../types.ts';
import { hashWebSecret, isWebSecret } from './web-credential.ts';

export { BOARD_TOKEN_PREFIX };

export const isBoardToken = (value: string): boolean =>
  value.startsWith(BOARD_TOKEN_PREFIX) && isWebSecret(value.slice(BOARD_TOKEN_PREFIX.length));

/** The person a board's token acts for. Unauthorized for any that does not work, never why. */
export async function personOfBoardToken(
  ctx: Pick<Ctx, 'db' | 'env'>,
  bearer: string,
): Promise<string> {
  const refused = new DomainError('unauthorized', 'The token is not valid');
  if (!boardSignIn(ctx.env) || !isBoardToken(bearer)) throw refused;
  // The raw handle only calls the definer function in packages/db/sql/382-board-sign-in.sql:
  // nothing is known yet that a policy could scope to.
  const [row] = await ctx.db.execute<{ id: string | null }>(
    sql`select person_of_board_token(${hashWebSecret(bearer)}::text) as id`,
  );
  if (!row?.id) throw refused;
  return row.id;
}
