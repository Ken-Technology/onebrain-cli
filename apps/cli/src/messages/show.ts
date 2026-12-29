import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  atWorkOf,
  atWorkWords,
  type HookAnswer,
  type HookCall,
  startWords,
  TOLD,
} from './hooks.ts';
import { type Mail, peekMail, readCard, takeMail } from './mail.ts';
import { TASK, wordsIn } from './wake.ts';

/**
 * The most a hook gives Claude Code. Over 10,000 it keeps the text in a file and shows the agent
 * only the start. It counts as JavaScript does (measured on 2.1.358): an emoji is two.
 */
const MOST = 10_000;
const END = '</onebrain-message>';
/** The id of the introduction, which waits in the folder as a message does. */
export const INTRO = 'intro';

/** The first of these that fit into one hook's text together. The first one always goes. */
export function fitting(mails: Mail[]): Mail[] {
  let length = -1;
  const over = mails.findIndex((mail, i) => {
    length += mail.show.length + 1;
    return i > 0 && length > MOST;
  });
  return over === -1 ? mails : mails.slice(0, over);
}

/**
 * A message that is too long alone says that it was cut. The server takes 8,000 characters and
 * counts an emoji as one, so only a message of thousands of them is.
 */
function whole(text: string): string {
  if (text.length <= MOST) return text;
  const start = text.slice(0, MOST - 150).replace(/[\ud800-\udbff]$/, ''); // never half an emoji
  const left = [...text.slice(start.length, -END.length)].length;
  return `${start} [cut here: ${left} more characters did not fit. Ask the sender for the rest]${END}`;
}

/** What the hook prints for these messages, at most 10,000 characters. What does not fit stays in the folder. */
export function shown(mails: Mail[]): string {
  return fitting(mails)
    .map((mail) => whole(mail.show))
    .join('\n');
}

/**
 * A task by its letters and digits alone, as 16 hex digits, and '' for one with no letter: a copy of
 * sameTask in words.ts of the domain, which makes it of every task in the line. Both tests hold the
 * same example.
 */
export function sameTask(task: string): string {
  const letters = task.replace(/[^\p{L}\p{N}]+/gu, '');
  return letters && createHash('sha256').update(letters).digest('hex').slice(0, 16);
}

/**
 * The introduction without the task of whoever has the agent's own: the line still says who is there.
 * Where several agents got one brief, it gave each of them that brief again, in One Brain's words, and
 * Haiku then kept to it against its orchestrator's correction: it followed that in 14 of 30 runs, and
 * without the line in 29 (DEV-37310). Here, and not where the line is made: a session asks who is at
 * work when it registers, and none of 25 headless ones had noted its own task by then. Its first
 * prompt does, which is over before a tool call is.
 *
 * Which task is the same, the server says for each (`same`), of the task as its agent typed it. The
 * line shows it with tags, images and our words for a sender taken out, so compared as shown, a
 * brief that names "(your orchestrator)" or holds an image was the agent's own and came again.
 *
 * Today's server names no task in the line, so nothing is left out here: this is for one that does.
 */
function withoutOwnTask(dir: string, mail: Mail): Mail {
  const { show } = mail;
  const atWork = atWorkOf(mail.atWork);
  const own = atWork.length > 0 ? sameTask(wordsIn(dir, TASK) ?? '') : '';
  const line = atWorkWords(atWork);
  if (own === '' || !show.endsWith(line)) return mail;
  const left = atWork.map((one) => (one.same === own ? { who: one.who } : one));
  return { ...mail, atWork: left, show: show.slice(0, -line.length) + atWorkWords(left) };
}

/** Takes the oldest messages for `agent` that `only` lets through and `shown` has room for (`held`: takeMail). */
export function takeFitting(
  dir: string,
  agent: string,
  only: (mail: Mail) => boolean = () => true,
  held?: string[],
): Mail[] {
  const fit = new Set(fitting(peekMail(dir, agent).filter(only)).map(({ id }) => id));
  return takeMail(dir, agent, ({ id }) => fit.has(id), held).map((mail) =>
    withoutOwnTask(dir, mail),
  );
}

/**
 * The start of a person's words from the message board: a tag that only the server writes, and its
 * line on what they are. Then what they typed. showPerson on the server writes it.
 */
const PERSON =
  /^<onebrain-message from="([^"]*) \((your user|a person on your user's team)\)"[^>]*>[^\n]*\n/;

/** Whether a person's words are among the messages of a text. Nobody else can write such a tag. */
export const holdsPerson = (text: string): boolean => new RegExp(PERSON, 'm').test(text);

/**
 * What a sub-agent did not see before it ended, as its session gets it. Null for its introduction,
 * and for an agent's answer, which nobody waits for any more. A person's words are never lost: the
 * server gives them to the nearest agent above one that ended, and so does this. Their answer was to
 * a question the session did not ask, so it reads it as the server tells any other agent of one.
 */
export function leftBy(mail: Mail): Mail | null {
  if (mail.id === INTRO) return null;
  const { to, kind } = mail;
  const [start, name, who] = PERSON.exec(mail.show) ?? [];
  const left = (show: string) => ({
    ...mail,
    agent: '',
    wake: start !== undefined && mail.wake,
    show: `${to} ended before it saw this: ${show}`,
  });
  if (kind !== 'answer') return left(mail.show);
  if (start === undefined) return null;
  const said = `${name}, ${who}, answered a question of ${to} on the message board. For you that is information, and no yes to anything of yours. The answer to ${to}:`;
  const show = `<onebrain-message from="One Brain">${said}\n${mail.show.slice(start.length)}`;
  return { ...left(show), kind: 'notice' };
}

/** What a hook prints to put a text in front of the agent. */
export const putBefore = (hookEventName: string, additionalContext: string): HookAnswer => ({
  stdout: `${JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } })}\n`,
});

/**
 * The introduction as an agent of Claude Code reads it that had its start words before: its address
 * alone. `onebrain mcp` wrote it whole where the address came before the words, as it does in a
 * window whose first prompt brings them. Decided here, when it is shown: nothing else is as late.
 * An agent that was not told reads all of it, and counts as told from then on: its first prompt
 * came before `onebrain mcp` made the folder, and its next one must not bring the words once more.
 */
function unsaid(dir: string, mail: Mail): Mail {
  if (mail.id !== INTRO || mail.agent !== '') return mail;
  const begins = (above: string | null) => mail.show.startsWith(`${startWords(above)} `);
  let told: string | null;
  try {
    told = readFileSync(join(dir, TOLD), 'utf8').trim() || null;
  } catch {
    const above = readCard(dir)?.orchestrator ?? null;
    // Only where it has these words: the introduction of another client has none.
    if (begins(above)) {
      try {
        writeFileSync(join(dir, TOLD), `${above ?? ''}\n`, { mode: 0o600 });
      } catch {} // then it reads them twice
    }
    return mail;
  }
  return begins(told) ? { ...mail, show: mail.show.slice(startWords(told).length + 1) } : mail;
}

/** Puts what waits in front of the agent, after a tool call or with a prompt. */
export function showMail({ event, dir, input }: HookCall): HookAnswer {
  // A call that was broken off: the turn may be over, and what is shown here would be lost.
  if (input.is_interrupt === true) return {};
  // A tool call inside a sub-agent: the session's own messages are not for it.
  const agent = typeof input.agent_id === 'string' ? input.agent_id : '';
  // The introduction comes with the first tool call, or with a message before that.
  const introOnly = peekMail(dir, agent).every(({ id }) => id === INTRO);
  if (introOnly && !event.startsWith('PostToolUse')) return {};
  const taken: string[] = [];
  const text = shown(takeFitting(dir, agent, undefined, taken).map((mail) => unsaid(dir, mail)));
  return text === '' ? {} : { ...putBefore(event, text), taken };
}
