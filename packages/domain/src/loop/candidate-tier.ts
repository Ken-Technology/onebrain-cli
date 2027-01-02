import { tierFor, tierOf } from '../salience/tier.ts';
import { detectInstructions } from '../trust/detect.ts';
import type { SourceTier } from '../types.ts';
import { NOT_TYPED } from './transcript.ts';
import { sessionMessages } from './windows.ts';

/** A tool call the transcript reader writes: `assistant: [tool <name>] <input>` (transcript.ts). */
const TOOL_CALL = /^assistant\s*:\s*\[tool ([^\]\s]+)\]\s?([\s\S]*)$/i;
/** A tool's output: `tool: <text>` (transcript.ts). */
const TOOL_OUTPUT = /^tool\s*:/i;
/** What the person or the assistant wrote. */
const SAID = /^(?:user|human|assistant|system)\s*:/i;
/**
 * The person's own turn. The reader writes what the person typed as `user:`, and a message a
 * program or an agent wrote in the person's place (a headless run's prompt, a subagent's brief, a
 * message from another agent, a plain transcript's line: transcript.ts) as `user:` NOT_TYPED,
 * which is not.
 */
const PERSON = /^(?:user|human)\s*:/i;
const NOT_PERSON = `user: ${NOT_TYPED}`;
const isPersonTurn = (text: string) => PERSON.test(text) && !text.startsWith(NOT_PERSON);
/**
 * A message of One Brain, read in the session that got it (transcript.ts). A hook writes it after
 * the call it ran for, so it can stand between the outputs of calls made together.
 */
const isReceived = (text: string) =>
  text.startsWith(NOT_PERSON) &&
  /^ (?:<|&lt;)onebrain-message /.test(text.slice(NOT_PERSON.length, NOT_PERSON.length + 30));
/** A tool whose output is a web page or an email someone else wrote (S-tier D6: tier 6). */
const OUTSIDE_TOOL =
  /web|fetch|brows|scrap|crawl|playwright|puppeteer|firecrawl|chrome|http|url|mail|inbox|outlook|superhuman|composio/i;
/** A shell call that downloads a page. */
const DOWNLOAD = /\b(?:curl|wget)\b[^\n]*https?:\/\//i;
/** A call whose input reaches mail or the web through another tool: Composio's CLI, or a mail or crawl action's slug. */
const OUTSIDE_INPUT = /\bcomposio\b|\b(?:GMAIL|OUTLOOK|SUPERHUMAN|FIRECRAWL)_\w+/i;
/** What storable() strips from a stored quote (extract.ts INVISIBLE). */
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** How much of a quote's start and of its end places it: long enough to be specific, short enough to sit in one message. */
const PROBE = 24;

type Origin = 'said' | 'tool' | 'outside' | 'unknown';
type Message = { text: string; flat: string; origin: Origin };

const flat = (text: string) =>
  text.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * The window's messages, each with where its text came from. A run of outputs pairs with the calls
 * made since the run before it, in order, only when the two runs are as long: the reader leaves out
 * an output with no text (an image a Read returned), and a window can begin between calls made
 * together. Otherwise none of those outputs can be told apart: each is `outside` when any of those
 * calls is, else `unknown`.
 */
function messagesOf(window: string): Message[] {
  const messages: Message[] = [];
  let calls: Origin[] = [];
  let outputs: Message[] = [];
  const pairOutputs = () => {
    if (outputs.length === 0) return;
    const any: Origin = calls.includes('outside') ? 'outside' : 'unknown';
    outputs.forEach((m, i) => {
      m.origin = calls.length === outputs.length ? (calls[i] ?? 'unknown') : any;
    });
    calls = [];
    outputs = [];
  };
  for (const text of sessionMessages(window)) {
    const message: Message = { text, flat: flat(text), origin: 'unknown' };
    messages.push(message);
    if (TOOL_OUTPUT.test(text)) {
      outputs.push(message);
      continue;
    }
    if (isReceived(text)) {
      message.origin = 'said';
      continue;
    }
    pairOutputs();
    const call = TOOL_CALL.exec(text);
    if (call) {
      const input = call[2] ?? '';
      const outside =
        OUTSIDE_TOOL.test(call[1] ?? '') || DOWNLOAD.test(input) || OUTSIDE_INPUT.test(input);
      calls.push(outside ? 'outside' : 'tool');
      message.origin = 'said';
    } else if (SAID.test(text)) {
      message.origin = 'said';
    }
  }
  pairOutputs();
  return messages;
}

/**
 * The trust tier of one extracted item (S-tier D6, D33). An upload has the tier createSource
 * stored from who uploaded it (`source.tier`: 1 from a person in the web app, 4 from anyone else,
 * 6 for text that carries instructions), or 1 when it has none (stored before that). A
 * session's comes from where the quote lies in the window the model read: the output of a known
 * tool call is 2; the output of a web, browser or mail tool, of a shell call that downloads a URL,
 * or of a Composio call, is 6; a quote that cannot be placed is 6 when the window holds such
 * output; anything else, including output whose call is not in the window or cannot be paired, is
 * 3. A message that holds the quote, of any origin, that the instruction detector flags makes it
 * 6, and so does any flagged message of the window for a quote it cannot place (D43): the model
 * may quote only the part of a turn after its instructions (S-tier F5). A session an agent key
 * posted is no stronger than the tier 4 createSource stored on it (S-tier F3). Pure.
 */
export function candidateTier(
  source: { kind: string; tier?: number | null },
  item: { quote: string },
  window: string,
): SourceTier {
  if (source.kind === 'upload') {
    if (detectInstructions(window)) return 6;
    return source.tier == null ? 1 : tierOf({ sourceTier: source.tier });
  }
  const agent = { callerKind: 'agent', via: 'worker' } as const;
  const messages = messagesOf(window);
  const holding = holdingOf(messages, item.quote);
  // A quote it cannot place (storable strips links and masks emails, so its ends may have changed)
  // could have come from any message: any web or mail output in the window makes it 6.
  const among = holding.length > 0 ? holding : messages;
  const untrusted = among.some((m) => m.origin === 'outside' || detectInstructions(m.text));
  const toolOutput = holding.length > 0 && holding.every((m) => m.origin === 'tool');
  const tier = tierFor({ ...agent, sourceKind: 'session', toolOutput, untrusted });
  return source.tier == null
    ? tier
    : (Math.max(tier, tierOf({ sourceTier: source.tier })) as SourceTier);
}

/**
 * Whether an extracted item's quote is a line the person typed in a session (S-tier F8): every
 * message of the window that holds it is the person's own turn (isPersonTurn), never a message no
 * person typed, the assistant's, a tool call or a tool's output, and the instruction detector
 * flags none of them (F5). Such an item is tier 3 (candidateTier, which reads a message no person
 * typed as tier 3 too), and its memory starts at WEIGHTS.personTurn. A quote it cannot place, a
 * session an agent key posted (its stored tier, F3), an upload and any other kind of source:
 * false. Pure.
 */
export function typedByPerson(
  source: { kind: string; tier?: number | null },
  item: { quote: string },
  window: string,
): boolean {
  if (source.kind !== 'session' || source.tier != null) return false;
  const holding = holdingOf(messagesOf(window), item.quote);
  return (
    holding.length > 0 && holding.every((m) => isPersonTurn(m.text) && !detectInstructions(m.text))
  );
}

/** The messages that hold a quote: its first or its last PROBE characters, or all of a shorter one. */
function holdingOf(messages: Message[], quote: string): Message[] {
  const flatQuote = flat(quote);
  if (flatQuote === '') return [];
  const probes =
    flatQuote.length <= PROBE ? [flatQuote] : [flatQuote.slice(0, PROBE), flatQuote.slice(-PROBE)];
  return messages.filter((m) => probes.some((p) => m.flat.includes(p)));
}
