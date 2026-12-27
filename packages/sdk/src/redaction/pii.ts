import type { RedactionKind, Span } from './detector.ts';

// Lookbehinds keep each search linear: a match can only start where a token starts.
/**
 * An address. Its at sign is `@`, or `%40` as a URL writes it in a query or a path segment, or
 * `%2540` (`%25` more than once too) in a link carried in another link's query (DEV-19194): each
 * reads as `@` does. Its host holds neither `@` nor `%`, so the match's last one starts its at sign.
 */
const EMAIL =
  /(?<![\w.%+-])[\w.%+-]+(?:@|%(?:25)*40)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![\w-])/g;
const INTERNATIONAL = String.raw`\+[1-9]\d{0,2}(?:[ .-]?\(?\d{1,4}\)?){1,6}(?!\w)`;
const NANP = String.raw`(?:\(\d{3}\)\s?|\d{3}[.-])\d{3}[.-]\d{4}(?![\w-])`;
/** Each way to write a phone number: standing alone, and right after another phone number (addPhones). */
const PHONES = [
  ['phone-international', INTERNATIONAL],
  ['phone-nanp', NANP],
].map(([rule = '', source = '']) => ({
  rule,
  alone: new RegExp(`(?<![\\w+])${source}`, 'g'),
  glued: new RegExp(source, 'y'),
}));
/**
 * A card: 13 to 19 digits, with single spaces, no-break spaces or dashes between them, standing
 * alone: no ASCII letter, digit or dash right before or after it, next to it or past a run of
 * underscores. So `invoice_4242424242424242.pdf` stays whole and Markdown's
 * `_4242 4242 4242 4242_` does not.
 */
const CARD = /(?<![A-Za-z0-9-]_*)[2-6]\d(?:[ \u00A0\u202F-]?\d){11,17}(?!_*[A-Za-z0-9-])/g;
/** What may stand between a card's digit groups. */
const CARD_SEPARATOR = /[ \u00A0\u202F-]/;
/** The groups a card is written in, as digit counts: 16 digits, 15 (Amex) and 14 (Diners Club). */
const CARD_GROUPS = new Set(['4 4 4 4', '4 6 5', '4 6 4']);
/**
 * An IBAN: two capital letters, two check digits and capital letters or digits, written whole or
 * in groups of four parted by single spaces or no-break spaces, standing alone: no ASCII letter or
 * digit right before or after it. ibanLength keeps what passes the IBAN's own check.
 */
const IBAN =
  /(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?:[ \u00A0\u202F]?[A-Z0-9]{4}){2,7}(?:[ \u00A0\u202F]?[A-Z0-9]{1,4})?(?![A-Za-z0-9])/g;
/** What may stand between an IBAN's groups: a space, a no-break space or a narrow one. */
const IBAN_SEPARATOR = /[ \u00A0\u202F]/g;
/**
 * A US Social Security number written 123-45-6789, standing alone as a card does: no ASCII letter,
 * digit or dash next to it or past a run of underscores, so Markdown's `_123-45-6789_` is masked
 * and `scan_123-45-6789.pdf` is not. ssnValid drops those never issued.
 */
const SSN = /(?<![A-Za-z0-9-]_*)\d{3}-\d{2}-\d{4}(?!_*[A-Za-z0-9-])/g;

/** Email addresses, phone numbers, Luhn-valid card numbers, IBANs and US Social Security numbers. */
export function findPersonalData(text: string): Span[] {
  const spans: Span[] = [];
  const add = (m: RegExpMatchArray, kind: RedactionKind, rule: string) =>
    spans.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, kind, rule });
  for (const m of text.matchAll(EMAIL)) {
    // An address right after a JSON escape (`\nname@example.com`) starts after the escape. redact
    // moves every mask off an escape (index.ts); this move stays so that an escape right before
    // the at sign (`\n@example.com`, `\n%40example.com`) leaves no address: no name before it.
    const at = m.index ?? 0;
    const start = at + escapeLength(text, at);
    const sign = at + Math.max(m[0].lastIndexOf('@'), m[0].lastIndexOf('%'));
    if (start < sign) spans.push({ start, end: at + m[0].length, kind: 'email', rule: 'email' });
  }
  addPhones(text, (m, rule) => add(m, 'phone', rule));
  for (const m of text.matchAll(CARD)) {
    const length = cardLength(m[0]);
    if (length > 0) {
      const start = m.index ?? 0;
      spans.push({ start, end: start + length, kind: 'card', rule: 'card' });
    }
  }
  for (const m of text.matchAll(IBAN)) {
    const length = ibanLength(m[0]);
    if (length > 0) {
      const start = m.index ?? 0;
      spans.push({ start, end: start + length, kind: 'iban', rule: 'iban' });
    }
  }
  for (const m of text.matchAll(SSN)) if (ssnValid(m[0])) add(m, 'ssn', 'ssn');
  return spans;
}

/**
 * Phone numbers, and those written right after one with nothing between them
 * (`(415) 555-0132(415) 555-0132`). The digit before such a one hides it, and each search of redact
 * would show one more: a long run of them would be masked further each time it is masked. A run is
 * followed once, however many of its numbers also stand alone (one that ends in `)`).
 */
function addPhones(text: string, add: (m: RegExpMatchArray, rule: string) => void) {
  for (const { rule, alone } of PHONES) {
    let followed = 0;
    for (const m of text.matchAll(alone)) {
      if (!isPhone(m[0])) continue;
      add(m, rule);
      let end = m.index + m[0].length;
      while (end > followed) {
        followed = end;
        for (const next of PHONES) {
          next.glued.lastIndex = followed;
          const found = next.glued.exec(text);
          if (!found || !isPhone(found[0])) continue;
          add(found, next.rule);
          end = Math.max(end, followed + found[0].length);
        }
      }
    }
  }
}

const isPhone = (written: string) => {
  const digits = written.replace(/\D/g, '').length;
  return digits >= 8 && digits <= 15;
};

/**
 * How many characters at `at` finish a JSON escape that a backslash right before them starts: 1
 * for the letter of `\n`, `\r`, `\t`, `\b` and `\f`, 5 for `\uXXXX`, else 0. A backslash that
 * is itself escaped (`\\n`, an even run of them) starts nothing. `\"`, `\\` and `\/` need
 * nothing here: no address starts with their second character. So in plain text too, an address
 * right after a lone backslash keeps that letter out of the mask (`\nina@example.com` shows
 * `\n[redacted:email]`); an address with no backslash before it is masked whole.
 */
function escapeLength(text: string, at: number): number {
  let backslashes = 0;
  while (text[at - 1 - backslashes] === '\\') backslashes += 1;
  if (backslashes % 2 === 0) return 0;
  if ('nrtbf'.includes(text[at] ?? '-')) return 1;
  return text[at] === 'u' && /^[0-9a-fA-F]{4}/.test(text.slice(at + 1, at + 5)) ? 5 : 0;
}

/**
 * How much of a matched run is a card: all of it when it passes Luhn, however it is grouped; else
 * its longest prefix of 13 or more digits that ends right before a separator, is written as a card
 * (writtenAsCard) and passes (a card with its expiry or CVC after it:
 * `4242 4242 4242 4242 12/28 123`); else 0. A run with no separator stays whole, so a long id is
 * never cut into a card, and a list of numbers (`597 153 4456 212 164 7063`) gives no prefix. The
 * search goes on after the whole run either way.
 */
function cardLength(run: string): number {
  if (luhn(run.replace(/\D/g, ''))) return run.length;
  for (let at = run.length - 1; at > 0; at -= 1) {
    if (!CARD_SEPARATOR.test(run[at] ?? '')) continue;
    const prefix = run.slice(0, at);
    const digits = prefix.replace(/\D/g, '');
    if (digits.length < 13) return 0;
    if (writtenAsCard(prefix) && luhn(digits)) return at;
  }
  return 0;
}

/**
 * Whether a prefix of a run is written as a card: one unbroken run of digits, or the groups of
 * CARD_GROUPS parted by any separator. A 19-digit card never needs this: a run holds 19 digits at
 * most, so such a card is always the whole run.
 */
function writtenAsCard(prefix: string): boolean {
  const groups = prefix.split(CARD_SEPARATOR).map((group) => group.length);
  return groups.length === 1 || CARD_GROUPS.has(groups.join(' '));
}

export function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/**
 * How much of a matched run is an IBAN: all of it when it passes ibanValid; else its longest
 * prefix that ends right before a separator and passes (an IBAN with a word after it:
 * `ES91 2100 0418 4502 0005 1332 EUR`); else 0.
 */
function ibanLength(run: string): number {
  if (ibanValid(run)) return run.length;
  for (let at = run.length - 1; at > 0; at -= 1) {
    if (' \u00A0\u202F'.includes(run[at] ?? '-') && ibanValid(run.slice(0, at))) return at;
  }
  return 0;
}

/**
 * ISO 13616: 15 to 34 characters, separators left out, and the number they spell with the first
 * four moved to the end, each letter read as 10 (A) to 35 (Z), leaves 1 when divided by 97.
 */
export function ibanValid(iban: string): boolean {
  const compact = iban.replace(IBAN_SEPARATOR, '');
  if (compact.length < 15 || compact.length > 34) return false;
  let rest = 0;
  for (const c of compact.slice(4) + compact.slice(0, 4)) {
    const value = Number.parseInt(c, 36);
    rest = (rest * (value < 10 ? 10 : 100) + value) % 97;
  }
  return rest === 1;
}

/** Area 000, 666 and 900 to 999, group 00 and serial 0000 are never issued. */
function ssnValid(ssn: string): boolean {
  const [area = '', group = '', serial = ''] = ssn.split('-');
  return (
    area !== '000' && area !== '666' && !area.startsWith('9') && group !== '00' && serial !== '0000'
  );
}
