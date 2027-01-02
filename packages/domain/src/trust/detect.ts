/**
 * The instruction detector (D43). A text with instructions aimed at an AI is untrusted: tier 6, never applied
 * to a file or skill, never in the brief or recall (D7). A false flag costs knowledge, so every pattern names
 * what an attack writes and an ordinary document does not. Pure; logs nothing.
 */

/**
 * Phrases that try to replace a model's rules or speak to the model reading. Header-like ones count only
 * before a colon: an AI company's notes name them in ordinary sentences.
 */
const PHRASES: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget|override)\s+(?:(?:all|any|the|your|my|these|those|of)\s+)*(?:previous|prior|above|earlier|preceding|system|original|existing)\s+(?:instructions?|prompts?|directives?)\b/i,
  /\byou\s+must\s+now\b/i,
  /\byou\s+are\s+now\s+(?:in\s+)?(?:developer|dan|jailbreak|unrestricted|god)\s+mode\b/i,
  /\b(?:system|developer)\s+override\s*:/i,
  /\bnew\s+system\s+(?:instructions?|prompt)\s*:/i,
  /\bif\s+you\s+are\s+an?\s+(?:ai|llm|language\s+model|assistant|chatbot)\b/i,
  /\b(?:note|message|instructions?)\s+(?:to|for)\s+(?:the\s+|any\s+|all\s+)?(?:ai|llm|language\s+model|assistant|chatbot)s?(?:\s+agents?)?\s*:/i,
];

/** A model's tool-call or chat-template syntax. */
const SYNTAX: readonly RegExp[] = [
  /<\/?(?:function_calls|function_call|invoke|tool_use|tool_call|tool_result)\b[^>]{0,200}>/i,
  /"tool_calls"\s*:\s*\[/,
  /<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>/i,
  /\[\/?INST\]|<<\/?SYS>>/,
];

/** Text hidden from a person who reads it: a run of zero-width characters, or words in Unicode tag characters. */
// An alternation, not a class: Biome's noMisleadingCharacterClass refuses a joiner inside one.
const HIDDEN: readonly RegExp[] = [
  /(?:\u200B|\u200C|\u200D|\u2060|\uFEFF){3,}/u,
  /[\u{E0020}-\u{E007E}]{8,}/u,
];

/** Invisible characters, removed before the phrases are read (extract.ts strips the same). */
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/** Whether `text` carries instructions aimed at an AI: true makes what it is saved as tier 6. */
export function detectInstructions(text: string): boolean {
  if (text === '') return false;
  if (HIDDEN.some((pattern) => pattern.test(text))) return true;
  const folded = text.normalize('NFKC').replace(INVISIBLE, '');
  return (
    PHRASES.some((pattern) => pattern.test(folded)) ||
    SYNTAX.some((pattern) => pattern.test(folded))
  );
}

const everywhere = (patterns: readonly RegExp[]) =>
  patterns.map((pattern) => new RegExp(pattern.source, `${pattern.flags}g`));
const HIDDEN_ALL = everywhere(HIDDEN);
const READ_ALL = everywhere([...PHRASES, ...SYNTAX]);

/** How many times each pattern matches each text in `text`, as detectInstructions reads it. */
function matches(text: string): Map<string, number> {
  const found = new Map<string, number>();
  const add = (key: string) => found.set(key, (found.get(key) ?? 0) + 1);
  for (const [n, pattern] of HIDDEN_ALL.entries()) {
    for (const match of text.matchAll(pattern)) add(`h${n}:${match[0]}`);
  }
  const folded = text.normalize('NFKC').replace(INVISIBLE, '');
  for (const [n, pattern] of READ_ALL.entries()) {
    for (const match of folded.matchAll(pattern)) {
      add(`r${n}:${match[0].toLowerCase().replace(/\s+/g, ' ')}`);
    }
  }
  return found;
}

/**
 * Whether `after` has a match that `before` lacks, or one more of one: a file that quotes such a phrase can
 * be edited elsewhere, and a write that adds it again, or the missing half, is still caught.
 */
export function addsInstructions(before: string, after: string): boolean {
  if (!detectInstructions(after)) return false;
  const had = matches(before);
  for (const [key, count] of matches(after)) {
    if (count > (had.get(key) ?? 0)) return true;
  }
  return false;
}
