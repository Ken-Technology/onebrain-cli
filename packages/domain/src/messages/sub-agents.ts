import { log } from '@onebrain/core';
import { type Caller, literal, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { DomainError } from '../errors.ts';
import type { Ctx } from '../types.ts';
import { hasEnded } from './ended.ts';
import { isThere } from './find.ts';
import type { sendMessage } from './send.ts';
import { ownSession } from './sessions.ts';
import type { SendInput, SentMessage } from './types.ts';

/**
 * One message to each live sub-agent: those in the sender's session and sessions it started. `send` is
 * sendMessage, passed in to avoid an import cycle. One transaction each, or the audit event's lock would hold
 * up every other write.
 */
export async function toSubAgents(
  ctx: Ctx,
  caller: Caller,
  input: Extract<SendInput, { to: string }>,
  send: typeof sendMessage,
): Promise<SentMessage[]> {
  const started = await withPrincipal(ctx.db, caller, async (tx) => {
    const from = await ownSession(tx, caller, input.from);
    // A private or folder-key sender writes to its person's own agents alone, so a team agent's session it
    // started is left out, as sendMessage would refuse it.
    return tx.execute<{ address: string; there: boolean; ended: boolean }>(sql`
      select s.address, ${isThere} as there, ${hasEnded(sql`s`, sql`r`)} as ended
        from agent_sessions s join agent_sessions r on r.id = s.root_id
       where s.workspace_id = app_workspace_id() and s.parent_id = ${literal(from.id)}
         and (not ${from.ownOnly}
              or agent_own((select message_person()), (select app_principal_id()),
                           s.person_id, agent_session_reader(s.id)))
       order by s.started_at, s.id`);
  });
  const agents = started.filter(({ there }) => there);
  const sent: SentMessage[] = [];
  // What the key's sign-in read of the switch holds for the first send. Each one after it waited for
  // the one before, so it reads the switch again, as a caller does whose sign-in did not read it.
  const { agentMessages: _, ...later } = caller;
  for (const [nth, { address }] of agents.entries()) {
    try {
      sent.push(...(await send(ctx, nth === 0 ? caller : later, { ...input, to: address })));
    } catch (error) {
      const code = error instanceof DomainError ? error.code : undefined;
      if (code === 'conflict' || code === 'not_found') continue; // it ended meanwhile
      if (sent.length === 0) throw error;
      // Answered all the same: told of an error, the sender would write to those again.
      log.warn('A message did not go to every sub-agent', {
        requestId: caller.requestId,
        name: (error as Error).name,
        code,
        sent: sent.length,
        agents: agents.length,
      });
      break;
    }
  }
  if (sent.length === 0) {
    const quiet = started
      .filter(({ there, ended }) => !there && !ended)
      .map(({ address }) => address);
    throw new DomainError(
      'not_found',
      noneThere(started.length - agents.length - quiet.length, quiet),
    );
  }
  return sent;
}

/**
 * What a sender to `sub-agents` hears when none is there. The server knows an agent from its first call, so
 * it says what it knows: how many ended (`ended`), that one may still come, and `quiet`, not there but not
 * ended (a client with no hooks, hasEnded), which its address still reaches.
 */
export function noneThere(ended: number, quiet: string[] = []): string {
  const parts = [
    ...(ended === 0 ? [] : [`${ended} ${ended === 1 ? 'has' : 'have'} ended`]),
    ...(quiet.length === 0
      ? []
      : [
          `${quiet.join(', ')} ${quiet.length === 1 ? 'is quiet but has not ended, write to its address' : 'are quiet but have not ended, write to their addresses'}`,
        ]),
  ];
  const known = parts.length === 0 ? '' : `: ${parts.join('; ')}`;
  return `No sub-agent of yours is connected${known}. One you just started may not have begun yet: send again in a minute`;
}
