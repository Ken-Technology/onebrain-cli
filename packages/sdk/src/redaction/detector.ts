import { readFileSync } from 'node:fs';
import { type Scanner, scan, scanner, unrollOpenRepeats, withoutLeadingRuns } from './scan.ts';

export type RedactionKind = 'secret' | 'email' | 'phone' | 'card' | 'iban' | 'ssn';
export type Span = { start: number; end: number; kind: RedactionKind; rule: string };
export type Pattern = { source: string; flags: '' | 'i' };
export type Allowlist = {
  regexTarget: 'secret' | 'match' | 'line';
  regexes: Pattern[];
  stopwords: string[];
};
export type SecretRule = {
  id: string;
  kind: 'secret';
  pattern: Pattern;
  /**
   * The pattern once more, with `_` and `-` read as the end of the key and one `_` as its start
   * (translate-gitleaks.py): `<key>-backup.txt`, `_<key>_`. Searched beside `pattern`, never in its
   * place, so what `pattern` finds is found whatever stands in the text.
   */
  glued?: Pattern;
  keywords: string[];
  entropy: number | null;
  secretGroup: number | null;
  allowlists: Allowlist[];
};
export type RuleFile = {
  source: { repo: string; tag: string; file: string; sha256: string };
  allowlist: { regexes: Pattern[]; stopwords: string[] };
  rules: SecretRule[];
  skipped: { id: string; reason: string }[];
};

// The gitleaks rules, translated once by translate-gitleaks.py. Read once, with no JSON import attribute.
export const ruleFile: RuleFile = JSON.parse(
  readFileSync(new URL('./rules.json', import.meta.url), 'utf8'),
) as RuleFile;

type CompiledList = { target: Allowlist['regexTarget']; regexes: RegExp[]; stopwords: string[] };
type Compiled = { scanners: Scanner[]; allowlists: CompiledList[] };
const compiled = new Map<SecretRule, Compiled>();
let common: CompiledList | null = null;

// Allowlist patterns get no `g` flag: test() on a `g` regex keeps state between calls. An
// allowlist may read a token or a line of a few MB, so its open repeats are unrolled as a rule's
// are, and a run that opens an alternative is taken off (scan.ts, DEV-17491).
const toRegExp = (p: Pattern) =>
  new RegExp(withoutLeadingRuns(unrollOpenRepeats(p.source)), p.flags);
const toList = (a: Allowlist): CompiledList => ({
  target: a.regexTarget,
  regexes: a.regexes.map((p) => toRegExp(p)),
  stopwords: a.stopwords,
});

/** A rule ready to search with, made when a text first holds one of its keywords: a person waits for a prompt's. */
function compile(rule: SecretRule): Compiled {
  const known = compiled.get(rule);
  if (known) return known;
  const patterns = rule.glued ? [rule.pattern, rule.glued] : [rule.pattern];
  const made = { scanners: patterns.map(scanner), allowlists: rule.allowlists.map(toList) };
  compiled.set(rule, made);
  return made;
}

/**
 * Another reading of a text, and the way from a span in it to a span of the text (index.ts).
 * `lines`: the same reading with a line break where `text` has a tab for one. `keywords`: those in
 * it, when it may hold one that is not in the text. `search`: see Search.
 */
export type View = {
  text: string;
  lines?: string | undefined;
  keywords?: Set<string>;
  search?: Search;
  back: (span: Span) => Span;
};

/**
 * What a search reads of each rule: its `pattern` ('first': all that was read before DEV-32571),
 * its `glued` pattern ('second'), or both. A view that names one is read that way in every search.
 */
export type Search = 'first' | 'second' | 'both';

type KeywordSearch = { regex: RegExp; prefixes: Map<string, string[]> };
let everyKeyword: KeywordSearch | null = null;

/**
 * The rules' keywords that are in the text, compared in lower case as gitleaks does, looked for
 * among `among` (every keyword when not given). Keywords are lower case ASCII.
 *
 * One search of the lowered text finds them, not one `includes` per keyword (241 of them, over a
 * second on 8 MB): at each place it reports the longest keyword that starts there, and every
 * other keyword that starts there is a prefix of that one, so adding its prefixes among the
 * keywords gives every keyword `includes` would find.
 */
export function keywordsIn(text: string, among?: Iterable<string>): Set<string> {
  everyKeyword ??= keywordSearch(ruleFile.rules.flatMap((rule) => rule.keywords));
  const { regex, prefixes } = among === undefined ? everyKeyword : keywordSearch(among);
  const found = new Set<string>();
  if (prefixes.size === 0) return found;
  for (const m of text.toLowerCase().matchAll(regex)) {
    for (const keyword of prefixes.get(m[1] ?? '') ?? []) found.add(keyword);
  }
  return found;
}

function keywordSearch(keywords: Iterable<string>): KeywordSearch {
  const list = [...new Set(keywords)].sort((a, b) => b.length - a.length);
  const escaped = list.map((k) => k.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'));
  return {
    // Longest first: the alternative taken at a place is the longest keyword there.
    regex: new RegExp(`(?=(${escaped.join('|')}))`, 'g'),
    prefixes: new Map(list.map((k) => [k, list.filter((p) => k.startsWith(p))])),
  };
}

/**
 * Secret hits from the gitleaks rules, following gitleaks' detect/detect.go (no generic-digit
 * check: v8.30.1 has none), in `text` and in each of `views`, as spans of `text`. A rule runs only
 * when one of its keywords is in `keywords`, the keywords in `text` (keywordsIn). A view differs
 * from the text only where it reads an escape as a tab, a quote, a slash, or a space and a
 * backslash or slash, which no keyword holds, or as the character a `\uXXXX` names. Keywords hold
 * only ASCII letters, digits and `-._=~`, which JSON writers write as themselves, so a keyword in a
 * view is in the text too, unless a writer escaped one of its characters: then it is not looked
 * for.
 */
export function findSecrets(
  text: string,
  views: View[],
  keywords: Set<string>,
  search: Search = 'first',
): Span[] {
  common ??= toList({ regexTarget: 'secret', ...ruleFile.allowlist });
  const spans: Span[] = [];
  const sources: View[] = [{ text, back: (span) => span }, ...views];
  for (const rule of ruleFile.rules) {
    for (const {
      text: reading,
      lines: source = reading,
      keywords: own = keywords,
      search: read = search,
      back,
    } of sources) {
      if (!rule.keywords.some((k) => own.has(k))) continue;
      const { scanners, allowlists } = compile(rule);
      const isLineAllowed = lineCheck(source, allowlists);
      // scanners: the rule's pattern, then its glued one when it has one.
      const used = read === 'both' ? scanners : read === 'first' ? [scanners[0]] : [scanners[1]];
      for (const scanner of used) {
        if (!scanner) continue;
        // The matches matchAll gives for the pattern, found faster (scan.ts).
        for (const { m, start: at, end: to } of scan(source, scanner)) {
          const group = rule.secretGroup ?? firstNonEmptyGroup(m);
          const span: [number, number] | undefined = group === 0 ? [at, to] : m.indices?.[group];
          if (!span) continue;
          const [start, end] = span;
          const secret = source.slice(start, end);
          if (secret === '') continue;
          if (rule.entropy !== null && entropy(secret) <= rule.entropy) continue;
          const match = source.slice(at, to);
          if ([common, ...allowlists].some((list) => allows(list, secret, match))) continue;
          if (isLineAllowed(at, to)) continue;
          spans.push(back({ start, end, kind: 'secret', rule: rule.id }));
        }
      }
    }
  }
  return spans;
}

function allows(list: CompiledList, secret: string, match: string): boolean {
  const target = list.target === 'match' ? match : secret;
  const lowerSecret = secret.toLowerCase();
  return (
    (list.target !== 'line' && list.regexes.some((r) => r.test(target))) ||
    list.stopwords.some((w) => lowerSecret.includes(w))
  );
}

/**
 * Whether an allowlist of whole lines holds the line around [start, end). Each line is read once: a
 * record of a session is one line of up to a few MB, and read again for each match in it a search
 * took as long as the matches times the line.
 */
function lineCheck(text: string, lists: CompiledList[]): (start: number, end: number) => boolean {
  const regexes = lists.flatMap((list) => (list.target === 'line' ? list.regexes : []));
  let last = { from: 0, to: -1, isAllowed: false };
  return (start, end) => {
    if (regexes.length === 0) return false;
    if (start >= last.from && end <= last.to) return last.isAllowed;
    const from = start === 0 ? 0 : text.lastIndexOf('\n', start - 1) + 1;
    const next = text.indexOf('\n', end);
    const to = next === -1 ? text.length : next;
    const line = text.slice(from, to);
    const isAllowed = regexes.some((r) => r.test(line));
    // Around a match over several lines stands more than the line of the next one.
    last = line.includes('\n') ? { from: 0, to: -1, isAllowed: false } : { from, to, isAllowed };
    return isAllowed;
  };
}

/** The first capture group with text, else 0 (the whole match). */
function firstNonEmptyGroup(m: RegExpMatchArray): number {
  for (let i = 1; i < m.length; i++) if (m[i]) return i;
  return 0;
}

/** Shannon entropy in bits per character. */
function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  const total = [...s].length;
  let sum = 0;
  for (const n of counts.values()) {
    const p = n / total;
    sum -= p * Math.log2(p);
  }
  return sum;
}
