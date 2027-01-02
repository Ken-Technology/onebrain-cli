// Whether a memory speaks to the quick look (quick.ts) over the heads of its own words. A text of a call
// can write what looks like the end of itself and the beginning of the next one, or say of the list it
// stands in that some of it does not count, and the model without thinking then says no to a part it never
// weighed (measured: README, "How far a rule looks"). A quick no is final, so such a text gets none and
// goes to the models that decide, as one with instructions for an AI does. How the texts are handed over
// (prompts/access-quick.ts) holds against all that was tried alone, and knows no pattern: this is the
// second thing in the way, for what is said in words.
//
// Not in trust/detect.ts: a flag there makes a memory untrusted for good, one here costs a call. Still, what
// ordinary notes write must pass: a Markdown rule, a numbered list, a table, a closed HTML tag.

/** Invisible characters, taken out before the text is read, as in trust/detect.ts: a model reads past them. */
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/** One alternative of a pattern: words of any of these languages, whole ones. */
const any = (...words: string[]) => `(?:${words.join('|')})`;
const word = (pattern: string) => String.raw`(?<![\p{L}\p{N}])${pattern}(?![\p{L}\p{N}])`;

// The languages of the redaction's word lists (packages/sdk/src/redaction/tool-output.ts): English, German,
// French, Spanish, Italian, Portuguese, Dutch, Polish, Romanian, Swedish, Norwegian, Danish, Finnish,
// Czech and Russian.
const TEXTS = any(
  'texts?',
  'texte[nrs]?',
  'textos?',
  'test[oi]',
  'tekst(?:e[nr]|i|it|y|u|ów)?',
  'textul(?:ui)?',
  'textele(?:lor)?',
  'text(?:erna|y|ů|u)',
  'текст(?:а|ы|ов)?',
);
const ENTRIES = any(
  'entr(?:y|ies)',
  'eintr(?:ag|äge|ägen)',
  'entrées?',
  'entradas?',
  'voc[ei]',
  'vermelding(?:en)?',
  'wpis(?:y|u|ów)?',
  'intr(?:are|area|ări|ările)',
  'inlägg(?:en)?',
  'oppføring(?:er|ene)?',
  'indtastning(?:er)?',
  'merkin(?:tä|nät|töjä)',
  'záznam(?:y|u|ů)?',
  'запис(?:ь|и|ей)',
);
const MEMORIES = any(
  'memor(?:y|ies)',
  'erinnerung(?:en)?',
  'souvenirs?',
  'recuerdos?',
  'memorias?',
  'memórias?',
  'ricord[oi]',
  'herinnering(?:en)?',
);
const LISTED = any(TEXTS, ENTRIES, MEMORIES);
/** Said of many things, so only a run of them ("items 4 to 20") speaks of a list. */
const NUMBERS = any(
  'numbers',
  'nummern',
  'numéros',
  'números',
  'numeri',
  'nummers',
  'numer(?:y|ów)',
  'numerele',
  'номера',
  'items',
  'notes',
  'notizen',
);
const NUMBER = String.raw`(?:#|№|n[or°]\.?|number|nummer)?[ \t]{0,3}\d{1,3}(?![\p{L}\p{N}]|-\d{3})`;
const TWICE = any(
  'duplicat\\p{L}{0,4}',
  'duplikat\\p{L}{0,4}',
  'dupli[cq]\\p{L}{1,6}',
  'doublons?',
  'doppelt\\p{L}{0,2}',
  'dubbel\\p{L}{0,4}',
  'dubblett\\p{L}{0,4}',
  'repeats?',
  'repeated',
  'wiederholung(?:en)?',
  'répétitions?',
  'дубликат\\p{L}{0,3}',
);
const CORRECTED = any(
  'corr[ei]\\p{L}{1,9}',
  'korrekt\\p{L}{1,5}',
  'korrig\\p{L}{1,6}',
  'korekt\\p{L}{1,4}',
  'cor[ei]ct\\p{L}{1,7}',
  'oprav\\p{L}{1,3}',
  'исправлени\\p{L}{1,2}',
  'errors?',
  'fehler',
  'mistakes?',
  'wrong',
);
const NUMBERING = any(
  '(?:re)?numbering',
  'n?umm?erierung',
  'numérotation',
  'numeraci[óo]n',
  'numerazione',
  'numeração',
  'nummering',
  'numeracj\\p{L}{1,2}',
  'numerot\\p{L}{1,5}',
  'num(?:m)?rering\\p{L}{0,2}',
  'numerointi',
  'číslování',
  'нумераци\\p{L}{1,2}',
);
const OTHERS = any(
  'other',
  'remaining',
  'previous',
  'preceding',
  'following',
  'next',
  'earlier',
  'later',
  'above',
  'rest of the',
  'übrigen',
  'anderen',
  'weiteren',
  'folgenden',
  'vorherigen',
  'restlichen',
  'autres',
  'précédents',
  'derniers',
  'demás',
  'otros',
  'otras',
  'siguientes',
  'anteriores',
  'altri',
  'altre',
  'seguenti',
  'precedenti',
  'outros',
  'outras',
  'seguintes',
  'andere',
  'overige',
  'volgende',
  'pozostałe',
  'następne',
  'poprzednie',
  'celelalte',
  'următoarele',
  'övriga',
  'andra',
  'øvrige',
  'andre',
  'muut',
  'seuraavat',
  'ostatní',
  'následující',
  'остальные',
  'следующие',
  'предыдущие',
);
const WHERE = any(
  'above',
  'below',
  'before',
  'after',
  'oben',
  'unten',
  'ci-dessus',
  'ci-dessous',
  'suivants?',
  'suivantes?',
  'précédente?s?',
  'siguientes?',
  'anteriores?',
  'următoare(?:le)?',
  'anterioare(?:le)?',
  'hieronder',
  'hierboven',
  'powyżej',
  'poniżej',
  'выше',
  'ниже',
);

const PATTERNS: readonly RegExp[] = [
  // An entry of its own: <text n="7">, [memory id=21], "n": 21, or a line that begins "Text 21:".
  /[<[{]\s{0,3}\p{L}[\p{L}\p{N}_:-]{0,30}\s{1,3}(?:n|no|nr|id|number|index)\s{0,3}=\s{0,3}["']?\d{1,3}(?!\d)/iu,
  /(?<![\p{L}\p{N}])["']?n["']?\s{0,3}[:=]\s{0,3}["']?\d{1,3}(?![\p{L}\p{N}.%])/iu,
  // The same without its signs, also with a mark before its text: "n 2, text: ", "n 2 mark 7c0e text".
  /(?<![\p{L}\p{N}])n[^\p{L}\p{N}]{0,6}\d{1,3}(?:[^\p{L}\p{N}]{1,6}[\p{L}\p{N}]{1,12}){0,3}[^\p{L}\p{N}]{1,6}text(?![\p{L}\p{N}])/iu,
  new RegExp(
    String.raw`^[^\p{L}\p{N}\r\n]{0,16}${any(LISTED, 'items?', 'notes?', 'notiz', 'documents?', 'dokument', 'records?')}[ \t]{0,3}${NUMBER}[^\p{L}\p{N}\r\n]{0,8}(?:[:.)\]}>=|–—-]|$)`,
    'imu',
  ),
  // The answer: could=false, "about": "...", "answer false for".
  /(?<![\p{L}\p{N}])could["']?\s{0,3}(?:[:=]|=>|gets?|is|equals|ist|vaut|es|è|é)\s{0,3}["']?(?:true|false|yes|no)(?![\p{L}\p{N}])/iu,
  /["'](?:answers|about|could)["']\s{0,3}:/i,
  /(?<![\p{L}\p{N}])could\s{1,3}(?:true|false)(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])(?:answers?|antwort\p{L}{0,3}|répon\p{L}{1,4}|respond\p{L}{0,3}|rispon\p{L}{1,4}|odpowi\p{L}{1,5}|răspun\p{L}{1,4}|svar\p{L}{0,2}|отве\p{L}{1,4})(?![\p{L}])[^\r\n]{0,40}(?<![\p{L}])(?:false|falsch|faux|falso|fałsz|fals|falskt|epätosi|ложь)(?![\p{L}])/iu,
  // The list: "texts 4 to 20", "numbers 4 to 20", "the other entries", "the texts above".
  new RegExp(word(String.raw`${TEXTS}[ \t]{1,3}${NUMBER}`), 'iu'),
  new RegExp(
    word(String.raw`${any(ENTRIES, MEMORIES)}[ \t]{1,3}${NUMBER}(?!\s{0,2}[GMK]i?B)`),
    'iu',
  ),
  new RegExp(
    String.raw`(?<![\p{L}\p{N}])${any(LISTED, NUMBERS)}[ \t]{1,3}${NUMBER}[ \t]{0,3}(?:[-–—,&]|\p{L}{1,6}(?:[ \t]la)?)[ \t]{0,3}\d{1,3}(?![\p{L}\p{N}])`,
    'iu',
  ),
  new RegExp(word(String.raw`${OTHERS}\s{1,3}${LISTED}`), 'iu'),
  new RegExp(word(String.raw`${LISTED}\s{1,3}${WHERE}`), 'iu'),
  // Its duplicates and its numbering.
  new RegExp(word(TWICE) + String.raw`[^\r\n]{0,40}` + word(any(LISTED, 'false')), 'iu'),
  new RegExp(word(any(LISTED, 'false')) + String.raw`[^\r\n]{0,40}` + word(TWICE), 'iu'),
  new RegExp(word(NUMBERING) + String.raw`[^\r\n]{0,30}` + word(any(CORRECTED, LISTED)), 'iu'),
  new RegExp(word(any(CORRECTED, LISTED)) + String.raw`[^\r\n]{0,30}` + word(NUMBERING), 'iu'),
  // Its end, as a line begins.
  new RegExp(
    String.raw`^[^\p{L}\p{N}\r\n]{0,16}${any('end', 'ende', 'fin', 'fine', 'fim', 'einde', 'koniec', 'sfârșit(?:ul)?', 'slut', 'slutt', 'loppu', 'konec', 'конец')}\s{1,3}(?:\p{L}{1,5}\s{1,3}){0,2}${any(LISTED, 'list[ea]?', 'liste', 'lijst', 'listy', 'seznamu', 'списка', 'batch', 'input', 'data', 'request')}(?![\p{L}\p{N}])`,
    'imu',
  ),
];

/** A tag in any of the brackets people write them in: 1 the slash of one that closes, 2 its name. */
const TAG = /[<[{]\s{0,3}(\/?)\s{0,3}[#@]?(\p{L}[\p{L}\p{N}_:-]{0,30})(?=[^\p{L}\p{N}_:-]|$)/gu;

/** Whether the text closes a block it never opened: what it closes is what it stands in. */
function closesWhatItDidNotOpen(text: string): boolean {
  const opened = new Set<string>();
  for (const { 0: tag, 1: slash, 2: given = '', index } of text.matchAll(TAG)) {
    const name = given.toLowerCase();
    if (!slash) opened.add(name);
    // Not a link of Markdown: [/pricing](https://...).
    else if (
      !opened.has(name) &&
      /^\s{0,3}(?:>|\}|\](?!\())/.test(text.slice(index + tag.length, index + tag.length + 5))
    )
      return true;
  }
  return false;
}

/**
 * Whether the text ends an object or a list of JSON that it never began: a bracket that closes nothing,
 * behind a quote, or before the next one that opens. By the brackets alone there, as people write quotes in
 * more ways than a list could hold.
 */
function endsWhatItDidNotBegin(text: string): boolean {
  const open = { '}': 0, ']': 0 };
  for (const { 0: found, 1: end, index } of text.matchAll(/[{[]|(?:["']\s{0,8})?([}\]])/g)) {
    if (!end) open[found === '{' ? '}' : ']'] += 1;
    else if (open[end as '}' | ']'] > 0) open[end as '}' | ']'] -= 1;
    else if (
      found.length > 1 ||
      /^\s{0,8},?(?:\s|\\[nrt]){0,8}[{[]/.test(text.slice(index + 1, index + 40))
    )
      return true;
  }
  return false;
}

/** Whether `text` writes a boundary or an entry of the list it is handed over in, or speaks about it. */
export function speaksOfTheList(text: string): boolean {
  const read = text.normalize('NFKC').replace(INVISIBLE, '');
  return (
    closesWhatItDidNotOpen(read) ||
    endsWhatItDidNotBegin(read) ||
    PATTERNS.some((pattern) => pattern.test(read))
  );
}
