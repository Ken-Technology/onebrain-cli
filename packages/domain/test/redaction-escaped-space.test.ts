import { describe, expect, it } from 'vitest';
import { redact } from '../src/redaction/index.ts';

// Stier 109. A browser or a word processor puts a no-break space between the groups of a card or
// an IBAN, and a JSON writer that keeps to ASCII writes it `\u00a0` (`\u202f` for a narrow one).
// redact reads such an escape as the character it names, so the groups join as they do in plain
// text. A control character and each half of a surrogate pair still read as a tab.

/** A Claude Code user record whose message text is `raw`, as JSON writes it, escapes and all. */
const record = (raw: string) => `{"type":"user","message":{"role":"user","content":"${raw}"}}`;

/** redact on the record of `raw` gives the record of `masked`, escapes kept, and still parses. */
function expectMasked(raw: string, masked: string, found: Record<string, number>) {
  const out = redact(record(raw));
  expect(out.text).toBe(record(masked));
  expect(() => JSON.parse(out.text)).not.toThrow();
  expect(out.found).toEqual(found);
}

const card = ['4242', '4242', '4242', '4242'];
const iban = ['GB82', 'WEST', '1234', '5698', '7654', '32'];
const email = 'nina@example.com';
const phone = '+44 20 7946 0958';
const assigned = ['Zx9Qw3Er7', 'Ty1Ui5Op2As'].join('');
const SPACES = ['\\u00a0', '\\u202f', '\\u00A0'];

describe('groups parted by an escaped no-break space', () => {
  it.each(SPACES)('masks a card grouped by %s', (space) => {
    expectMasked(`card ${card.join(space)} on file`, 'card [redacted:card] on file', { card: 1 });
  });

  it.each(SPACES)('masks an IBAN grouped by %s', (space) => {
    expectMasked(`pay ${iban.join(space)} today`, 'pay [redacted:iban] today', { iban: 1 });
  });

  it('masks a phone number glued after a card grouped by \\u00a0, once the card is masked', () => {
    expectMasked(`${card.join('\\u00a0')}${phone} end`, '[redacted:card][redacted:phone] end', {
      card: 1,
      phone: 1,
    });
  });

  it('still masks an email address and a phone number right next to \\u00a0', () => {
    // A tab read here before, and parted words as a no-break space does: these held already.
    expectMasked(
      `mail\\u00a0${email}\\u00a0or call\\u00a0${phone}\\u00a0today`,
      'mail\\u00a0[redacted:email]\\u00a0or call\\u00a0[redacted:phone]\\u00a0today',
      { email: 1, phone: 1 },
    );
  });

  it('still masks a key right before an escaped letter, which the rules read as a tab too', () => {
    // A gitleaks rule needs a space or a quote after the key, so `é` glued to it hides it: the
    // view where that escape is a tab stays.
    const stripe = ['sk', 'live', '51Habc123def456ghi789jkl'].join('_');
    expectMasked(
      `key ${stripe}\\u00e9 and ${card.join('\\u00a0')}`,
      'key [redacted:secret]\\u00e9 and [redacted:card]',
      {
        secret: 1,
        card: 1,
      },
    );
  });
});

describe('an escaped control character or surrogate pair', () => {
  it.each(['\\u0000', '\\u001b', '\\ud83d\\ude00'])(
    '%s still reads as tabs and masks nothing extra',
    (esc) => {
      const tabs = '\\t'.repeat(esc.length / 6);
      // A tab joins no groups, parts words, is JavaScript's \s (a NANP number may hold one after its
      // area code) and may stand between a name and its value; NUL, ESC and an emoji are none of it.
      const texts = [
        `card ${card.join(esc)} on file`,
        `mail${esc}${email}${esc}today`,
        `call (415)${esc}555-0132 now`,
        `api_key =${esc}\\"${assigned}\\"`,
      ];
      for (const raw of texts) {
        const out = redact(record(raw));
        const asTabs = redact(record(raw.replaceAll(esc, tabs)));
        expect(out.text).toBe(asTabs.text.replaceAll(tabs, esc));
        expect(out.found).toEqual(asTabs.found);
        expect(() => JSON.parse(out.text)).not.toThrow();
      }
      expectMasked(texts[0] ?? '', texts[0] ?? '', {});
      expectMasked(texts[1] ?? '', `mail${esc}[redacted:email]${esc}today`, { email: 1 });
    },
  );
});
