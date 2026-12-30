import type { Io } from '../../client.ts';
import { cell, clock, command, type Obj, obj, objs, str } from './print.ts';

/** What happens in a thread that a person has no use for. `--types` shows it all the same. */
const QUIET = ['text.delta', 'usage', 'native.changed', 'prompt_suggestion', 'checkpoint'];

type Said = [label: string, text: string] | null;

/** Behind an option that also allows what the agent asks later (`lasting`): one yes for many things. */
const lasting = (option: Obj): string =>
  option.lasting === true
    ? ' (lasting: it also allows what the agent asks later, and needs agents:admin)'
    : '';

/** One request of a chat: what it asks, what can be answered, and the commands that do. */
export function asked(io: Io, chat: string, request: Obj): string {
  const id = str(request.chat_id) || str(request.chat) || chat;
  const answer = (...words: string[]) =>
    `  ${command(io, 'answer', id, str(request.request), ...words)}`;
  const head = `${id} asks (request ${cell(request.request)})`;
  const questions = objs(request.questions);
  if (questions.length === 0) {
    const options = objs(request.options).map(
      (one) => `${answer('--option', str(one.id))}   ${cell(one.label)}${lasting(one)}`,
    );
    return [`${head}: ${cell(request.title ?? request.tool)}`, 'Answer it with one of:', ...options]
      .join('\n')
      .concat('\n');
  }
  const about = questions.flatMap((one) => [
    `  ${cell(one.question)} (${cell(one.id)}${one.multi ? ', several can be chosen' : ''})`,
    ...objs(one.options).map(
      (option) =>
        `    ${cell(option.id)}: ${cell(option.label)}${lasting(option)}${option.description ? ` - ${cell(option.description)}` : ''}`,
    ),
  ]);
  const [only] = questions;
  const each =
    questions.length === 1 && only
      ? objs(only.options).map((one) => answer('--answer', `${str(only.id)}=${str(one.id)}`))
      : [answer(...questions.flatMap((one) => ['--answer', `${str(one.id)}=<option or words>`]))];
  const words = only ? [answer('--answer', `${str(only.id)}=your own words`)] : [];
  const how = each.length > 1 || questions.length === 1 ? [...each, ...words] : each;
  return `${[`${head}:`, ...about, 'Answer it with:', ...how].join('\n')}\n`;
}

/** A command as somebody would type it. */
const typed = ({ command: name, args }: Obj): string =>
  `/${cell(name)}${args ? ` ${str(args)}` : ''}`;

/** What an event says, under a short name. Null for one that says nothing by itself. */
function saidBy(io: Io, chat: string, event: Obj): Said {
  const { type, text } = event;
  const by = event.by ? ` by ${cell(event.by)}` : '';
  switch (type) {
    case 'chat.started':
      return ['started', `on ${cell(event.box)}, ${cell(event.harness)} ${cell(event.model)}`];
    case 'user':
      return ['user', `${event.by ? `${cell(event.by)}: ` : ''}${str(event.shown) || str(text)}`];
    case 'text':
    case 'thinking':
    case 'notice':
    case 'error':
      return [type, str(text)];
    case 'tool.start':
      return ['tool', `${cell(event.title ?? event.tool)} (${cell(event.item)})`];
    case 'tool.end':
      return event.ok === false
        ? ['tool', `failed (${cell(event.item)}): ${str(event.output)}`]
        : null;
    case 'approval.request':
    case 'question.request':
      return ['asks', asked(io, chat, event)];
    case 'approval.resolved':
      return ['answered', `${cell(event.request)}: ${cell(event.option)}${by}`];
    case 'question.resolved':
      return ['answered', `${cell(event.request)}: ${cell(event.answers)}${by}`];
    case 'subagent.start':
      return ['child', `started: ${cell(event.title)} (${cell(event.chat ?? event.child)})`];
    case 'subagent.end':
      return ['child', `${event.ok ? 'done' : 'failed'} (${cell(event.child)}): ${str(text)}`];
    case 'status':
      return ['ended', 'error', 'waiting_dialog', 'unreachable'].includes(str(event.state))
        ? ['state', `${cell(event.state)}${event.detail ? `: ${str(event.detail)}` : ''}`]
        : null;
    case 'command.run':
      return ['command', `${event.by ? `${cell(event.by)}: ` : ''}${typed(event)}`];
    case 'command.result': {
      // One that is a turn of the agent has no text of its own: its words are the events before.
      const said = str(text) ? `: ${str(text)}` : event.ok === false ? '' : ' is done';
      return [event.ok === false ? 'failed' : 'result', `${typed(event)}${said}`];
    }
    case 'command.done':
      return event.ok === false ? ['refused', str(event.error)] : null;
    case 'turn.end':
      return ['turn end', cell(event.reason)];
    default: {
      const { type: _, at: __, seq: ___, chat_id: ____, ...rest } = event;
      return [cell(type), cell(rest)];
    }
  }
}

/** One event as text: when, what, and its text, whose further lines stand further in. */
export function eventText(io: Io, chat: string, event: Obj, all = false): string {
  if (!all && QUIET.includes(str(event.type))) return '';
  const said = saidBy(io, chat, event) ?? (all ? ([cell(event.type), cell(event)] as const) : null);
  if (!said) return '';
  const [label, text] = said;
  const child = str(event.chat_id);
  const whose = child && child !== chat ? `[${child}] ` : '';
  const before = `${clock(event.at).padEnd(8)}  ${label.padEnd(8)}  `;
  return `${before}${`${whose}${text.trimEnd()}`.replace(/\n/g, `\n${' '.repeat(20)}`)}\n`;
}

/** The chats of an answer whose server gave none. */
export const missingText = ({ missing }: Obj): string =>
  objs(missing)
    .map((one) => `${cell(one.chat_id)} is missing here: ${cell(one.why)}\n`)
    .join('');

/** An answer of `events`, or a snapshot of `read`: what happened, what is open and who did not answer. */
export function threadText(io: Io, chat: string, answer: Obj, all = false): string {
  const events = [...objs(answer.messages), ...objs(answer.events)];
  return [
    ...events.map((event) => eventText(io, chat, event, all)),
    ...objs(answer.requests).map((request) => asked(io, chat, obj(request))),
    missingText(answer),
  ].join('');
}
