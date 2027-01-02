import { type Caller, MESSAGE_KINDS, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { withFieldDecrypter } from '../crypto/fields.ts';
import type { Ctx } from '../types.ts';
import { noAgent } from './address.ts';
import { heardBy } from './heard.ts';
import { TEXT_COLUMN } from './send.ts';
import { folderKeyHas, sessionAt } from './sessions.ts';
import { requireMessages } from './settings.ts';
import type { LoggedMessage } from './types.ts';

type Row = Omit<LoggedMessage, 'text' | 'sentAt'> & {
  textEnc: Buffer | null;
  sentAt: string | Date;
};

/**
 * GET agent-messages: what was said between agents, newest first, one page. `with` one agent's address,
 * `before` the last of the previous page, `kind` the kinds (comma separated; most are One Brain's notices).
 * No event.
 *
 * Everybody in the workspace reads every talk; what stays out is the row policies' to say alone
 * (421-agent-talks.sql), so no condition here names a person, state or session. A folder key reads less: its
 * own sessions, and at a closed fixed address what it may hear (heard.ts).
 *
 * A session turned private takes its earlier messages with it: they stay with its person and with whoever
 * sent or got one, who then sees the address as null and `fromWho`/`toWho` still set.
 */
export async function listMessages(
  ctx: Ctx,
  caller: Caller,
  input: {
    with?: string | undefined;
    limit: number;
    before?: string | undefined;
    kind?: string | undefined;
  },
): Promise<LoggedMessage[]> {
  requireScope(caller, 'read');
  await requireMessages(ctx, caller);
  const { with: address, limit, before } = input;
  // Only the kinds there are: the words go into the statement as they stand.
  const kinds = MESSAGE_KINDS.filter((one) => (input.kind ?? '').split(',').includes(one));
  const ofKind =
    input.kind === undefined
      ? sql``
      : sql.raw(`and m.kind in (${kinds.map((one) => `'${one}'`).join(', ') || 'null'})`);
  return withPrincipal(ctx.db, caller, async (tx) => {
    // No incremental sort for this transaction, or Postgres may read all newer messages looking for a busy
    // agent's. Set inside this statement, or it is one more per page.
    const agent =
      address === undefined
        ? undefined
        : await sessionAt(
            tx,
            sql`s.address = ${address}
                and set_config('enable_incremental_sort', 'off', true) = 'off'`,
          );
    if (address !== undefined && !agent) throw noAgent();
    // The sessions give the addresses and decide nothing. For a limited key the agent id is not enough, as
    // one agent can have a wide key too: its sessions are those marked `limited`, and at a closed fixed
    // address what it may hear (heardBy).
    const own = (s: SQL, side: 'got' | 'sent') => sql`
      (${s}.principal_id = ${caller.principalId} and ${folderKeyHas(s)}
       and ${heardBy(sql`m`, s, side)})`;
    const seen = sql`
        from agent_messages m
        left join agent_sessions t on t.id = m.to_id
        left join agent_sessions f on f.id = m.from_id
       where m.workspace_id = app_workspace_id()
             ${
               caller.pathPrefix === null
                 ? sql``
                 : sql`and (${own(sql`t`, 'got')} or ${own(sql`f`, 'sent')})`
             }`;
    // By the row itself where the page starts: the time we answer is cut to milliseconds. The first
    // condition is for the index. One the reader does not see starts no page.
    const start =
      before === undefined
        ? sql``
        : sql`start as materialized (select m.created_at, m.id ${seen} and m.id = ${before}),`;
    const older =
      before === undefined
        ? sql``
        : sql`and m.created_at <= (select created_at from start)
              and (m.created_at, m.id) < (select created_at, id from start)`;
    const page = (which: SQL) => sql`
      (select m.*, f.address as from_address, t.address as to_address ${seen} ${which} ${ofKind}
              ${older}
        order by m.created_at desc, m.id desc limit ${limit})`;
    // One agent's messages are what it sent and what it got, each read newest first from its own
    // index and no further than the page needs, however many there are.
    const rows = await tx.execute<Row>(sql`
      with ${start} page as (${
        agent
          ? sql`${page(sql`and m.from_id = ${agent.id}`)} union all
                ${page(sql`and m.to_id = ${agent.id} and m.from_id is distinct from ${agent.id}`)}
                order by created_at desc, id desc limit ${limit}`
          : page(sql``)
      })
      select m.id, m.kind, m.from_address as "from",
             case when m.kind <> 'notice' then coalesce(fp.display_name, 'unknown') end as "fromWho",
             m.to_address as "to", coalesce(tp.display_name, 'unknown') as "toWho",
             m.text_enc as "textEnc", m.state, m.reply_to as "replyTo", m.created_at as "sentAt"
        from page m
        left join principals fp on fp.id = m.from_person_id
        left join principals tp on tp.id = m.to_person_id
       order by m.created_at desc, m.id desc`);
    if (rows.length === 0) return [];
    return withFieldDecrypter(tx, ctx, caller.workspaceId, (decrypt) =>
      rows.map(({ textEnc, sentAt, ...row }) => ({
        ...row,
        text: textEnc && decrypt(TEXT_COLUMN, row.id, textEnc),
        sentAt: new Date(sentAt).toISOString(),
      })),
    );
  });
}
