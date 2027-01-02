import type { ServerResponse } from 'node:http';
import { type Call, type FakeBridge, fine, refusal, reply } from './fake-bridge.ts';

/** An event of a chat, as `read` and `events` give it. */
export type Told = { chat_id: string; seq: number; type: string; [field: string]: unknown };

export const ROOT = '261230-k3f9qa';
export const CHILD = '261230-m4g8rb';

/**
 * Threads behind a fake bridge, with cursors as Pulse has them (orchestration/pulse/agents/routes/
 * thread.py): text for its reader, with the last event read of each chat in it. A page has `page`
 * events at most, and `cursors` the cursor after each of them when a call asks for that.
 */
export function fakeThreads(fake: FakeBridge, { page = 3 } = {}) {
  const log: Told[] = []; // of all chats, in the order it happened
  const waiting = new Set<() => void>();
  let refused: { status: number; body: unknown } | null = null;
  let missing: { chat_id: string; why: string }[] = [];
  let menu: { status: number; body: unknown } = fine({
    commands: [
      { name: 'compact', can: true },
      { name: 'cost', can: true, aliases: ['usage'] },
      { name: 'diff', can: false, why: 'Use agent_diff' },
    ],
    skills: [
      { id: 'repo:x:write', name: 'write' },
      { id: 'repo:x:both', name: 'both' },
      { id: 'repo:y:both', name: 'both' },
      { id: 'repo:y:off', name: 'off', can: false, why: 'This server does not have it' },
    ],
  });

  const cursorOf = (at: Record<string, number>) =>
    `1.${Buffer.from(JSON.stringify(at)).toString('base64url')}`;
  const seqOf = (chat: string) => log.filter(({ chat_id }) => chat_id === chat).length;
  const placesOf = (cursor: unknown): Record<string, number> | null => {
    try {
      const at = JSON.parse(Buffer.from(String(cursor).slice(2), 'base64url').toString());
      return Object.entries(at).every(([chat, seq]) => (seq as number) <= seqOf(chat)) ? at : null;
    } catch {
      return null;
    }
  };
  const stateOf = (chat: unknown) =>
    log.findLast(({ chat_id, type }) => chat_id === chat && type === 'status')?.state ?? 'busy';
  const away = () => (missing.length > 0 ? { missing } : {});
  const wake = () => {
    for (const again of [...waiting]) again();
  };

  function events(res: ServerResponse, { args }: Call, ends: number) {
    if (refused) return reply(res, refused);
    const at = args.cursor ? placesOf(args.cursor) : {}; // without one: from the start
    if (!at) return reply(res, refusal(410, 'stale_cursor', 'This cursor is ahead. Call read'));
    const types = args.types ? String(args.types).split(',') : null;
    const found: Told[] = [];
    const cursors: string[] = [];
    let more = false;
    for (const event of log) {
      const { chat_id: chat, seq, type } = event;
      if (seq <= (at[chat] ?? 0) || (chat !== args.id && !args.descendants)) continue;
      const wanted = !types || types.includes(type);
      if (wanted && found.length === page) {
        more = true;
        break;
      }
      at[chat] = seq;
      if (!wanted) continue;
      found.push(event);
      cursors.push(cursorOf(at));
    }
    const left = ends - Date.now();
    if (found.length > 0 || left <= 0) {
      const each = args.cursors ? { cursors } : {};
      const state = stateOf(args.id);
      const said = { events: found, cursor: cursorOf(at), more, state, ...each, ...away() };
      return reply(res, fine(said));
    }
    const over = () => {
      clearTimeout(timer);
      waiting.delete(again);
      res.off('close', over);
    };
    const again = () => {
      over();
      events(res, { args } as Call, ends);
    };
    const timer = setTimeout(again, left);
    waiting.add(again);
    res.once('close', over); // whoever asked left
  }

  fake.answer((res, call) => {
    if (refused) return reply(res, refused);
    if (call.op === 'events') {
      return events(res, call, Date.now() + Number(call.args.wait ?? 0) * 1000);
    }
    if (call.op === 'commands') return reply(res, menu);
    if (call.op !== 'read') return reply(res, fine({}));
    const at = Object.fromEntries(log.map(({ chat_id, seq }) => [chat_id, seq]));
    const messages = log.filter(({ chat_id, type }) => chat_id === call.args.id && type === 'text');
    const chat = { id: call.args.id, state: stateOf(call.args.id) };
    const cursor = cursorOf({ [ROOT]: 0, ...at });
    const said = { chat, messages, requests: [], children: [], cursor, before: null, ...away() };
    reply(res, fine(said));
  });

  return {
    log,
    /** Something happens in a chat, and who waits for it hears of it. */
    say: (type: string, fields: Record<string, unknown> = {}, chat = ROOT): Told => {
      const event = { chat_id: chat, seq: seqOf(chat) + 1, type, ...fields };
      log.push(event);
      wake();
      return event;
    },
    /** Every call is refused with this, those that wait too. With null none is. */
    refuse: (next: typeof refused) => {
      refused = next;
      wake();
    },
    /** The chats whose server does not answer. */
    miss: (chats: typeof missing) => {
      missing = chats;
    },
    /** What `commands` answers from now on. */
    menu: (next: typeof menu) => {
      menu = next;
    },
    waits: () => waiting.size,
    start: cursorOf({ [ROOT]: 0 }),
  };
}
export type FakeThreads = ReturnType<typeof fakeThreads>;
