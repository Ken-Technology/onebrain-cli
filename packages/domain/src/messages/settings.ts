import { type Caller, literal, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { DomainError } from '../errors.ts';
import type { Ctx } from '../types.ts';

/** Whether an admin let the workspace's agents message each other (updateWorkspace). Off by default. */
export async function messagesOn(tx: Tx, workspaceId: string): Promise<boolean> {
  const [workspace] = await tx.execute<{ on: boolean }>(
    sql`select agent_messages as on from workspaces where id = ${literal(workspaceId)}`,
  );
  return workspace?.on === true;
}

/** messagesOn for a caller. The sign-in of a key and of a person read the switch a moment ago. */
export async function messagesAreOn(ctx: Pick<Ctx, 'db'>, caller: Caller): Promise<boolean> {
  return (
    caller.agentMessages ??
    withPrincipal(ctx.db, caller, (tx) => messagesOn(tx, caller.workspaceId))
  );
}

/**
 * Throws not_found "Agent messages are off" unless the workspace switched them on, in the caller's
 * transaction. On these words `onebrain mcp` takes the mail folder of its session away
 * (apps/cli/src/messages/line.ts).
 */
export async function requireMessagesIn(tx: Tx, caller: Caller): Promise<void> {
  if (!(await messagesOn(tx, caller.workspaceId))) {
    throw new DomainError('not_found', 'Agent messages are off');
  }
}

/** requireMessagesIn in a transaction of its own, but for a caller whose sign-in said that they are on. */
export async function requireMessages(ctx: Ctx, caller: Caller): Promise<void> {
  if (!caller.agentMessages)
    await withPrincipal(ctx.db, caller, (tx) => requireMessagesIn(tx, caller));
}
