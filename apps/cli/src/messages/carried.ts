import { existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { type CliClient, unwrap } from '../client.ts';
import { heldBy, type Mail, mailDir, putMail, readCard, writeWhole } from './mail.ts';
import { carry, keyOf } from './moved.ts';
import { leftBy } from './show.ts';
import { STATE, wordsIn } from './wake.ts';

/**
 * AMEM-171: an agent of Claude Code that goes on under another account goes on as another session, a fork,
 * in another Claude Code. To One Brain it was a new agent then: the old address ended, everybody who had
 * asked it read "ended without an answer" and its person was asked instead, and the new one knew of none of
 * it. `moved.ts` keeps the address where one Claude Code goes on, after a /clear or a fork. This does it from
 * one Claude Code to the next, for who starts that one (Pulse, `onebrain message --carry`).
 *
 * It is called twice. Before the old Claude Code ends, it leaves this file in the folder, with the session
 * it goes on as: `onebrain mcp` then says goodbye without a word that the agent has ended (line.ts). Once
 * that one is gone, the folder gets the new name, and the next `onebrain mcp` finds it.
 */
const GOES = 'goes';
/** For how long the file counts: a Claude Code that did not end after all says it when it does. */
const GOES_MS = 30 * 60_000;
/** For how long the second call waits for the old `onebrain mcp`, which goes a moment after its Claude Code. */
const GONE_MS = 10_000;

/** The session that the agent of a folder goes on as, or null when it goes nowhere. */
export function goesAs(dir: string): string | null {
  const since = statSync(join(dir, GOES), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  return Date.now() - since < GOES_MS ? wordsIn(dir, GOES) : null;
}

/** The questions that were handed to an agent and have no answer from it, oldest first. */
export async function unanswered({ api, workspace }: CliClient, session: string): Promise<Mail[]> {
  const path = '/v1/workspaces/{workspace}/agent-messages/unanswered';
  const params = { path: { workspace }, query: { session } };
  return unwrap(await api.GET(path, { params })).data;
}

/** `questions`: how many came along, null when One Brain did not say. */
export type Carried =
  | 'nobody'
  | 'noted'
  | 'held'
  | 'taken'
  | { address: string; questions: number | null };

/**
 * The agent of session `from` goes on as session `to`. `nobody`: it has no address. `noted`: it still
 * runs, so this is the first call. `held`: it still runs, and this was the second. `taken`: session `to`
 * runs already, as an agent of its own, so this one has ended, and whoever asked it hears that.
 */
export async function carryOver(
  home: string,
  from: string,
  to: string,
  client: () => Promise<CliClient>,
  waits = GONE_MS,
): Promise<Carried> {
  const [old, next] = [mailDir(home, 'claude-code', from), mailDir(home, 'claude-code', to)];
  const address = old && readCard(old)?.address;
  if (!old || !next || old === next || !address) return 'nobody';
  if (heldBy(old) !== null) {
    if (goesAs(old) !== to) {
      writeWhole(old, GOES, `${to}\n`);
      return 'noted';
    }
    for (const until = Date.now() + waits; heldBy(old) !== null; await sleep(100)) {
      if (Date.now() >= until) return 'held';
    }
  }
  const key = keyOf(old);
  // It was handed them and they may be gone from its context, which was compacted. With the mail that
  // waits they come in front of it, oldest first. Without them it goes on all the same.
  const open = await client()
    .then((one) => unanswered(one, address))
    .catch(() => null);
  // As after any end: the next `onebrain mcp` ends its sub-agents, and begins it anew.
  writeFileSync(join(old, STATE), 'ended\n', { mode: 0o600 });
  if (!carry(old, next, process.pid) || !existsSync(next)) {
    // Nobody goes on under this address, and its `onebrain mcp` kept that to itself (line.ts).
    rmSync(join(old, GOES), { force: true });
    const { api, workspace } = await client();
    unwrap(
      await api.PUT('/v1/workspaces/{workspace}/agent-sessions', {
        params: { path: { workspace } },
        body: { harness: 'claude-code', session: key, state: 'ended' },
      }),
    );
    return 'taken';
  }
  rmSync(join(next, GOES), { force: true });
  for (const mail of open ?? []) putMail(next, mail.agent === '' ? mail : (leftBy(mail) ?? mail));
  return { address, questions: open?.length ?? null };
}
