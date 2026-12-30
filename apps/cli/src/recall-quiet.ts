import { typedWords } from './hook.ts';

/**
 * Prompts with no subject of their own, for which `onebrain recall` asks the server nothing
 * (DEV-32630): a bare confirmation ("yes", "undo that"), a prompt left with at most one word that
 * carries meaning once the common words of its language are dropped ("make it shorter"), and a
 * slash command whose arguments, if any, are such a prompt ("/compact"). The server would answer
 * nothing for most of them anyway; asking costs a person time on every such prompt. When in doubt
 * it asks: a second word that carries meaning ("center the div"), a name after the first word, a
 * number, or a script written without spaces, where words cannot be counted. A question needs only
 * one word that carries meaning ("when do we deploy?"): it is what a team's memory is for. With none
 * ("why?", "what is this?") it has no subject either. Nor has a prompt that nobody typed, as Claude
 * Code sends one when a background command ends (typedWords in hook.ts): what would be sent of it is
 * ids and paths, and it takes one of the searches a minute that all agents with the key share.
 * Keep the lists short: the server's own bar is what keeps recall quiet.
 */

/** At most this many words that carry meaning, and a prompt that is no question has no subject. */
const MEANINGFUL_MAX = 1;

/** Whole prompts that only confirm, refuse or repeat, in any of the languages below. */
const CONFIRMATIONS = new Set([
  'yes',
  'y',
  'yep',
  'yeah',
  'no',
  'n',
  'nope',
  'ok',
  'okay',
  'k',
  'sure',
  'fine',
  'go',
  'go on',
  'go ahead',
  'do it',
  'ok do it',
  'continue',
  'proceed',
  'next',
  'again',
  'try again',
  'retry',
  'undo',
  'undo that',
  'revert that',
  'stop',
  'wait',
  'thanks',
  'thank you',
  'thx',
  'great',
  'perfect',
  'nice',
  'cool',
  'good',
  'looks good',
  'lgtm',
  'correct',
  'right',
  'agreed',
  'done',
  'that didn t work',
  'it didn t work',
  'that worked',
  'it works',
  'ja',
  'nein',
  'danke',
  'weiter',
  'oui',
  'non',
  'merci',
  'continue',
  'sí',
  'si',
  'gracias',
  'vale',
  'sigue',
  'da',
  'nu',
  'mersi',
  'continuă',
  '是',
  '好',
  '好的',
  '不',
  '继续',
  '谢谢',
  'はい',
  'いいえ',
  '続けて',
  'ありがとう',
]);

/** Scripts written without spaces between words: a whole sentence reads as one word. */
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** The common words of each language: words that never name what a prompt is about. */
const COMMON: Record<string, Set<string>> = {
  en: new Set(
    `a an the this that these those it its it's is are was were be been being am do does did done
    doing have has had i me my mine we us our you your he she they them their his her what which who
    whom whose when where why how to of in on at by for with from up down out over into onto about
    as and or but not no so if then than too very just also again now here there all any some more
    most such only own same can could should would will shall may might must let lets let's please
    pls make made get got put use using want need like try give show tell see look one ones thing
    things something anything bit little lot way instead each every other another both few many much
    i'm i've i'll you're don't can't isn't doesn't didn't won't`.split(/\s+/),
  ),
  de: new Set(
    `der die das ein eine einen einem einer und oder aber nicht kein keine ich du er sie es wir ihr
    mein dein sein unser euer ist sind war waren bin bist hat habe haben wird werden kann können
    soll sollte muss mit von zu im in am an auf für aus bei nach über unter vor wie was wer wo warum
    wann dass bitte mach mache machen noch mal auch nur schon jetzt hier da dies diese dieser dieses`.split(
      /\s+/,
    ),
  ),
  fr: new Set(
    `le la les un une des du de et ou mais ne pas plus je tu il elle on nous vous ils elles me te se
    mon ton son notre votre leur est sont était être ai as avons avez ont fait faire peux peut
    pouvez dois doit avec sans pour par dans sur sous en au aux que qui quoi où quand comment
    pourquoi ce cet cette ces ça cela ici là encore aussi juste très s'il plaît stp svp`.split(
      /\s+/,
    ),
  ),
  es: new Set(
    `el la los las un una unos unas y o pero no ni yo tú él ella nosotros vosotros ellos ellas me te
    se mi tu su nuestro es son era ser estar está están he ha hemos han hace hacer haz puedes puede
    debo debe con sin para por en sobre de del al que quien qué cuál dónde cuándo cómo por qué este
    esta esto estos estas eso aquí allí ahí también solo muy más favor`.split(/\s+/),
  ),
};

/** How a question begins in each language, in one word or more. */
const OPENERS: Record<string, string[]> = {
  en: 'what|which|who|whom|whose|when|where|why|how'.split('|'),
  de: 'was|wer|wen|wem|wo|wann|warum|wieso|weshalb|wie|welche|welcher|welches'.split('|'),
  fr: "que|qui|quoi|où|quand|comment|pourquoi|quel|quelle|combien|est ce|qu'est|c'est quoi".split(
    '|',
  ),
  es: 'qué|quién|quien|cuál|dónde|cuándo|cómo|cuánto|por qué|por que'.split('|'),
};

/** The common words of a question: those of its language, and the words that open one. */
const COMMON_ASKING: Record<string, Set<string>> = Object.fromEntries(
  Object.entries(COMMON).map(([language, common]) => [
    language,
    new Set([...common, ...(OPENERS[language] ?? []).flatMap((opener) => opener.split(' '))]),
  ]),
);

/** The words of a prompt: letters, digits and inner apostrophes, lower case. */
const wordsOf = (prompt: string) =>
  prompt.toLowerCase().match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu) ?? [];

const covered = (common: Set<string>, words: string[]) =>
  words.filter((word) => common.has(word)).length;

/** The language whose common words cover most of the prompt; English when none covers more. */
function languageOf(words: string[], lists: Record<string, Set<string>>): Set<string> {
  let best = lists.en as Set<string>;
  for (const common of Object.values(lists)) {
    if (covered(common, words) > covered(best, words)) best = common;
  }
  return best;
}

/**
 * True for a question: a question mark at the end, or an opener at the start. The rest must read
 * as the opener's language at least as well as any other: "comment" asks in French, not in
 * "comment it out".
 */
function isQuestion(text: string, words: string[]): boolean {
  if (/[?？؟]$/.test(text)) return true;
  const [first = '', ...rest] = words;
  const most = covered(languageOf(rest, COMMON_ASKING), rest);
  return Object.entries(OPENERS).some(
    ([language, openers]) =>
      (openers.includes(first) || openers.includes(`${first} ${rest[0]}`)) &&
      covered(COMMON_ASKING[language] as Set<string>, rest) === most,
  );
}

/** True when the prompt has no subject of its own: then recall sends no request at all. */
export function quietPrompt(prompt: string): boolean {
  // A slash command: a name after the slash, not a path such as /etc/hosts. What follows it is the
  // prompt: "/tmp is full of exports" starts the same way and has a subject.
  const text = typedWords(prompt).replace(/^\/[\p{L}][\p{L}\p{N}:_-]*(\s+|$)/u, '');
  if (text === '') return true;
  const words = wordsOf(text.replace(/['’]/g, "'"));
  if (CONFIRMATIONS.has(words.join(' ').replace(/'/g, ' '))) return true;
  if (UNSPACED.test(text)) return false;
  // A name or a number says what the prompt is about, however short it is. The first word and
  // "I" are capitalized anyway, so a name alone does not count as one.
  const named = text
    .split(/\s+/)
    .slice(1)
    .some((word) => /^\p{Lu}/u.test(word) && !/^I(['’]|$)/u.test(word));
  if (named || /\p{N}/u.test(text)) return false;
  // "what's" is "what", and "Acme's" is still a name.
  const asked = words.map((word) => word.replace(/'(?:s|re|d|ll|ve)$/, ''));
  if (isQuestion(text, asked)) {
    const common = languageOf(asked, COMMON_ASKING);
    return asked.every((word) => common.has(word));
  }
  const common = languageOf(words, COMMON);
  const meaningful = new Set(words.filter((word) => !common.has(word)));
  return meaningful.size <= MEANINGFUL_MAX;
}
