import type { Caller, Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { recordAudit } from '../audit/record.ts';
import { DomainError, fromDatabaseError, pgErrorCode } from '../errors.ts';
import { FIXED_ADDRESS_RULE, isFixedAddress } from './address.ts';

/** reserved_name: what set_agent_address raises for a name that was another owner's. */
const WAS_ANOTHERS = '42939';

const rule = () => new DomainError('invalid_request', `A fixed address is ${FIXED_ADDRESS_RULE}`);

/**
 * Gives an agent or member its fixed address, a new one, or with null none, and records it. The caller's
 * function checked that they may and set_agent_address checks again (434-agent-addresses.sql, which also has
 * the name rule). A name somebody else has is 409; one that was another owner's is 403 unless a workspace
 * admin, as its next message would reach whoever took it first. `read` runs before the event. Not exported
 * from index.ts.
 */
export async function nameAddress<T = void>(
  tx: Tx,
  caller: Caller,
  of: { kind: 'agent' | 'member'; id: string },
  address: string | null,
  read?: () => Promise<T>,
): Promise<T> {
  if (address !== null && !isFixedAddress(address)) throw rule();
  await tx
    .execute(sql`select set_agent_address(${of.id}::uuid, ${address}::text)`)
    .catch((error) => {
      const code = pgErrorCode(error);
      if (code === '23505') {
        throw new DomainError('conflict', 'Another one in this workspace has this address');
      }
      if (code === '22023') throw rule();
      if (code === WAS_ANOTHERS) {
        throw new DomainError(
          'forbidden',
          "This address was another owner's before: a workspace admin gives it to a new owner",
        );
      }
      throw fromDatabaseError(error) ?? error;
    });
  const answer = (await read?.()) as T;
  await recordAudit(tx, caller, {
    action: 'agent.address',
    resourceKind: of.kind,
    resourceId: of.id,
    detail: { address },
  });
  return answer;
}
