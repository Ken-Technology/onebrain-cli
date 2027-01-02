import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { log } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import {
  type AgentLine,
  atWorkLine,
  atWorkNamed,
  type Ctx,
  clientAddress,
  clientSender,
  DomainError,
  findSessions,
  foundLine,
  MESSAGES_ROOM,
  maskSecrets,
  mayBeBusy,
  pgErrorCode,
  requireMessages,
  sayBusy,
  sendMessage,
  takeNow,
  unansweredMessages,
} from '@onebrain/domain';
import { z } from 'zod';
import { allowedHosts, cleanText } from './clean.ts';
import { once } from './once.ts';
import type { ToolResult } from './tools.ts';

const ANSWER_COMES = 'The answer comes with your next One Brain call';
// A client that /mcp gave no session gets nothing behind its other calls (tools.ts).
const ANSWER_WAITS = 'Nothing brings the answer to you: ask for it with take';
const NOT_CONNECTED = 'This client is not connected for messages. Run onebrain connect';
const PASS_ONE = 'Pass find alone, take alone, unanswered alone, or text with to or reply_to';
// An agent writes all it knows into find, and reads who fits the most of it as who fits it all.
const NEAREST = 'Nobody fits every word: these fit the most of them';

type Input = {
  find?: string | undefined;
  take?: boolean | undefined;
  unanswered?: boolean | undefined;
  to?: string | undefined;
  text?: string | undefined;
  needs_reply?: boolean | undefined;
  reply_to?: string | undefined;
  at_work?: unknown;
  busy_until?: string | undefined;
};

/** What a call asks for, or what is wrong with it: known before anybody asks who sends it. */
type Ask =
  | { kind: 'wrong'; why: string }
  | { kind: 'unanswered' }
  | { kind: 'take'; busyUntil: string | undefined }
  /** onebrain mcp asks who else is at work, for the line at a session's start. */
  | { kind: 'atWork' }
  | { kind: 'find'; words: string }
  | {
      kind: 'send';
      text: string;
      busyUntil: string | undefined;
      /** A message or a question of its own, or the answer to one. */
      message:
        | { to: string; needsReply: boolean | undefined }
        | { replyTo: string; to: string | undefined };
    };

const wrong = (why: string): Ask => ({ kind: 'wrong', why });

function asked(input: Input): Ask {
  const { find, take, to, text, needs_reply: needsReply, reply_to: replyTo } = input;
  const busyUntil = input.busy_until;
  const given = (...fields: unknown[]) => fields.some((one) => one !== undefined);
  // at_work stands alone. No model reads of it, so it gets no words of its own.
  if (input.at_work !== undefined) {
    return given(find, to, text, replyTo, take, input.unanswered, busyUntil) || needsReply
      ? wrong(PASS_ONE)
      : { kind: 'atWork' };
  }
  if (input.unanswered) {
    return given(find, to, text, replyTo, take, busyUntil) || needsReply
      ? wrong(PASS_ONE)
      : { kind: 'unanswered' };
  }
  // An agent says it when it is woken and cannot work, or with its answer (sayBusy in the domain).
  if (busyUntil !== undefined && !take && replyTo === undefined) {
    return wrong('busy_until goes with take or reply_to');
  }
  if (take) {
    return given(find, to, text, replyTo) || needsReply
      ? wrong('take only hands you what waits. Pass it alone')
      : { kind: 'take', busyUntil };
  }
  if (find !== undefined) {
    if (given(to, replyTo)) return wrong(PASS_ONE);
    return text !== undefined || needsReply
      ? wrong('find only lists agents. Send with to and text')
      : { kind: 'find', words: find };
  }
  // An answer goes to who asked. Agents name them in `to` as well, and refused they sent it again as a
  // note, which leaves the question open (DEV-33777). sendMessage refuses a `to` that names another.
  const address = to ?? replyTo;
  if (!address) return wrong(PASS_ONE);
  if (text === undefined) return wrong('Pass text');
  // One message is an answer or a question: its tag names one id, the question's (show in words.ts
  // of the domain), and whoever waits is let go by that id. Told only to pass needs_reply with to,
  // an agent sent the question alone and left the answer out (DEV-35730): so both steps are named.
  if (replyTo !== undefined && needsReply) {
    return wrong(
      'An answer cannot ask. Send the answer with reply_to alone, then your question with to and needs_reply',
    );
  }
  const message = replyTo === undefined ? { to: address, needsReply } : { replyTo, to };
  return { kind: 'send', text, busyUntil, message };
}

/**
 * The tool an agent finds and messages another one with (DEV-33602, DEV-33769). Every session of a
 * workspace that has messages on pays for its words, and for what comes back: both stay as short as
 * they can be. When to write is not said here: an agent reads that at its start (startWords in
 * hooks.ts of the CLI and atWorkWords in its at-work.ts), long before it loads this. With the same
 * said here, three models had as many of 60 jobs right as without (DEV-33777).
 */
export function registerMessage(
  server: McpServer,
  ctx: Ctx,
  answer: (
    tool: string,
    work: (caller: Caller, say: (note: string) => void, took: () => void) => Promise<unknown>,
  ) => Promise<ToolResult>,
  clientSession?: string,
): void {
  server.registerTool(
    'message',
    once('message', () => ({
      title: 'Message',
      // Adds only. A second call sends a second message.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      description:
        'Message another AI agent at work now: your orchestrator, your sub-agent or another. Ask one what no file says. Never to thank, confirm or report progress.',
      // SendAgentMessageBody. `from` is not in the list: onebrain mcp fills it in, and a model that
      // reads of it could write another agent's address there. Loose, or the SDK would drop it.
      // `at_work` is not either: onebrain mcp asks with it who else is at work, for the line at a
      // session's start (othersAtWork in line.ts of the CLI). A server from before refuses it, so
      // its answer to find is never taken for that line (DEV-37310).
      inputSchema: z.looseObject({
        find: z
          .string()
          .max(200)
          .optional()
          .describe('Lists agents at work by repo, branch, task or person'),
        take: z.boolean().optional().describe('Pass alone: your waiting messages, questions first'),
        unanswered: z
          .boolean()
          .optional()
          .describe('Pass alone: the questions you have not answered'),
        to: z
          .string()
          .optional()
          .describe('An address like k7f2 or help-bot, orchestrator or sub-agents'),
        text: z.string().min(1).max(8000).optional(),
        needs_reply: z
          .boolean()
          .optional()
          .describe('Ask a question. The answer comes to you by itself: do not wait or poll'),
        reply_to: z.string().optional(),
        busy_until: z
          .string()
          .optional()
          .describe('With take or reply_to: no pool task before this ISO time'),
      }),
    })),
    async (input) => {
      const ask = asked(input);
      // The time that holds now, as the server cut it. Nothing for a caller that is in no pool.
      const busyFor = async (caller: Caller, until: string) => {
        const { busyUntil: holds } = await sayBusy(ctx, caller, until);
        return holds ? { busy_until: holds } : {};
      };
      // Beside an answer, which is sent by now: a failure is said next to it and hides none of it, or
      // the agent would send its answer again.
      const busyBeside = async (caller: Caller, until: string, say: (note: string) => void) => {
        try {
          return await busyFor(caller, until);
        } catch (error) {
          log.error('An answer was sent and its busy_until was not set', {
            requestId: caller.requestId,
            name: (error as Error).name,
            code: error instanceof DomainError ? error.code : pgErrorCode(error),
          });
          const why = error instanceof DomainError ? `: ${error.message}` : '';
          say(`Your answer was sent. busy_until was not set${why}.`);
          return {};
        }
      };
      const given = typeof input.from === 'string' ? input.from : '';
      // Filled in by onebrain mcp. A client without it is known by its fixed address, or by the
      // session /mcp gave it (hookless.ts).
      const client = given ? undefined : clientSession;
      const result = await answer('message', async (caller, say, took) => {
        // Off, it says that before anything else, as sendMessage does, and looks nobody up.
        await requireMessages(ctx, caller);
        const refuse = (why: string): never => {
          throw new DomainError('invalid_request', why);
        };
        if (ask.kind === 'wrong') return refuse(ask.why);
        // Before the answer it goes with is sent. With take, sayBusy says it before anything is taken.
        if (ask.kind === 'send' && ask.busyUntil !== undefined) {
          await mayBeBusy(ctx, caller, ask.busyUntil);
        }
        // An agent with a fixed address is known by its key, with a client session or without one.
        const hookless = given === '';
        if (ask.kind === 'unanswered') {
          const own = hookless ? await clientAddress(ctx, caller, client) : given;
          if (!own) return refuse(NOT_CONNECTED);
          if (own.includes('.'))
            return refuse('Only the session itself is told: it answers for you');
          const open = await unansweredMessages(ctx, caller, own);
          // As much as an answer with take carries. Once these have their answer the others come.
          let room = MESSAGES_ROOM;
          const past = open.findIndex(({ show }, i) => {
            room -= show.length + 1;
            return i > 0 && room < 0;
          });
          const fit = past === -1 ? open : open.slice(0, past);
          if (fit.length > 0) say(fit.map(({ show }) => show).join('\n'));
          const more = open.length - fit.length;
          return { you: own, unanswered: fit.length, ...(more > 0 ? { more } : {}) };
        }
        if (ask.kind === 'take') {
          // Beside onebrain mcp a hook hands each message to its agent, and marks it.
          if (!hookless) return refuse('Your messages reach you by themselves: do not take them');
          // First: what its pools gave it and it did not take goes to another member, not to it.
          const busy = ask.busyUntil === undefined ? {} : await busyFor(caller, ask.busyUntil);
          const taken = await takeNow(ctx, caller, client);
          if (!taken) return refuse(NOT_CONNECTED);
          took();
          if (taken.intro) say(taken.intro);
          if (taken.messages.length > 0) say(taken.messages.map(({ show }) => show).join('\n'));
          const { address, messages, more } = taken;
          return {
            you: address,
            messages: messages.length,
            ...(more > 0 ? { more } : {}),
            ...busy,
          };
        }
        if (ask.kind === 'find' || ask.kind === 'atWork') {
          const from = hookless ? await clientAddress(ctx, caller, client) : given;
          const words = ask.kind === 'find' ? ask.words : '';
          const only = words.trim() === '' ? { atWork: true } : { nearest: true };
          return { agents: await findSessions(ctx, caller, { find: words, from, ...only }) };
        }
        const { text, message } = ask;
        const sender = hookless ? await clientSender(ctx, caller, client) : { address: given };
        if (!sender) return refuse(NOT_CONNECTED);
        // Said also when the message then fails: the next call finds the session there.
        if (sender.intro) say(sender.intro);
        const sent = await sendMessage(ctx, caller, {
          from: sender.address,
          text,
          ...message,
        });
        // sendMessage masks them. onebrain mcp tells its agent itself.
        const count = hookless ? maskSecrets(text).masked : 0;
        if (count > 0) {
          const secrets =
            count === 1 ? '1 secret in your text was' : `${count} secrets in your text were`;
          say(`${secrets} masked before it was sent.`);
        }
        // Nothing wakes the agent of such a client: it must not wait for the answer.
        const needsReply = 'needsReply' in message && message.needsReply;
        const note = hookless && needsReply ? { note: client ? ANSWER_COMES : ANSWER_WAITS } : {};
        const [first] = sent;
        const busy =
          ask.busyUntil === undefined ? {} : await busyBeside(caller, ask.busyUntil, say);
        // A list whenever it went to sub-agents, also to a single one: the agent asked for all. An
        // answer goes to the one that asked.
        if (message.to === 'sub-agents' && !('replyTo' in message)) {
          return needsReply
            ? { asked: sent.map((one) => ({ to: one.to, id: one.ref })), ...note }
            : { sent: sent.map((one) => one.to) };
        }
        // A pool's member that got it is named beside the pool: a follow-up can go to either.
        const member = first?.member ? { member: first.member } : {};
        return first?.ref
          ? { asked: first.to, ...member, id: first.ref, ...note }
          : { sent: first?.to, ...member, ...busy, ...(first?.note ? { note: first.note } : {}) };
      });
      const [first, ...more] = result.content;
      if ((ask.kind !== 'find' && ask.kind !== 'atWork') || !first || result.isError) return result;
      // The lines are made last. Cleaned after that, as every answer is, an image taken out of a
      // branch's name left a tag or a label of ours.
      const { agents } = JSON.parse(first.text) as { agents: AgentLine[] };
      const hosts = allowedHosts(ctx.env.LINK_ALLOWLIST, ctx.env.PUBLIC_URL);
      const clean = (typed: string) => cleanText(typed, hosts);
      const said = (): object => {
        // For the line that says who else is at work, under a key of its own: who each agent is and
        // whose, and no task. A task is what another agent typed, and the line is One Brain's own
        // sentence at every session's start: unmarked, a task ended that sentence and went on as an
        // order or an approval, and in quotes it made a small model miss its orchestrator's
        // correction in 23 of 30 runs beside three such tasks (DEV-37310, README). No repository
        // either, which is its session's word too: so nothing here is cleaned, as nothing is typed.
        if (ask.kind === 'atWork') return { at_work: agents.map((agent) => atWorkNamed(agent)) };
        // Without a word: an agent has heard of its orchestrator, and one that waits for its person
        // has no work to spoil.
        if (ask.words.trim() === '')
          return { agents: agents.map((agent) => atWorkLine(agent, clean)) };
        const lines = agents.map((agent) => foundLine(agent, clean));
        return agents.some((agent) => agent.nearest)
          ? { note: NEAREST, agents: lines }
          : { agents: lines };
      };
      const text = JSON.stringify(said());
      return { ...result, content: [{ ...first, text }, ...more] };
    },
  );
}
