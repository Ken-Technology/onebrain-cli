/**
 * Where an IBAN or a US Social Security number is masked. An IBAN: two capital letters, two check
 * digits and capital letters or digits, written whole or in groups of four parted by single
 * spaces or no-break spaces, with no ASCII letter or digit on either side, 15 to 34 characters,
 * passing mod 97; when the run fails, its longest prefix ending before a separator that passes. An
 * SSN: 3-2-4 digits parted by dashes, with no ASCII letter, digit or dash on either side, next to
 * it or past a run of underscores (as a card), never area 000, 666 or 9xx, group 00 or serial
 * 0000. Each row is a name, an input and the text redact gives for it.
 * redaction.test.ts runs the table on the server's redact, and
 * apps/desktop/scripts/redaction-fixture.ts writes it into the fixture the Mac helper's port is
 * held to.
 */
export const ibanSsnCases: ReadonlyArray<readonly [name: string, input: string, text: string]> = [
  ['IBAN in groups of four', 'Pay DE89 3704 0044 0532 0130 00 today', 'Pay [redacted:iban] today'],
  ['IBAN written whole', 'IBAN: DE89370400440532013000.', 'IBAN: [redacted:iban].'],
  ['IBAN with letters in its account part', 'GB82 WEST 1234 5698 7654 32', '[redacted:iban]'],
  ['IBAN of 15 characters', 'konto NO93 8601 1117 947', 'konto [redacted:iban]'],
  ['IBAN of 27 characters', 'FR14 2004 1010 0505 0001 3M02 606 ok', '[redacted:iban] ok'],
  ['IBAN then a word of capitals', 'ES91 2100 0418 4502 0005 1332 EUR', '[redacted:iban] EUR'],
  ['IBAN then a full stop', 'to NL91 ABNA 0417 1643 00.', 'to [redacted:iban].'],
  ['IBAN in a JSON value', '{"iban":"DE89370400440532013000"}', '{"iban":"[redacted:iban]"}'],
  [
    'IBAN right after a JSON escape',
    '{"text":"pay\\nDE89370400440532013000 ok"}',
    '{"text":"pay\\n[redacted:iban] ok"}',
  ],
  [
    'two IBANs',
    'IBANs DE89370400440532013000 GB82WEST12345698765432',
    'IBANs [redacted:iban] [redacted:iban]',
  ],
  // Its digits after the first space pass as a card: the IBAN starts first and wins the merge.
  [
    'IBAN whose digits pass as a card',
    'Pay DE86 3704 0044 0532 0446 76 today',
    'Pay [redacted:iban] today',
  ],
  [
    'IBAN grouped by no-break spaces',
    'Pay DE89\u00A03704\u00A00044\u00A00532\u00A00130\u00A000 today',
    'Pay [redacted:iban] today',
  ],
  [
    'IBAN grouped by narrow no-break spaces',
    'Pay DE89\u202F3704\u202F0044\u202F0532\u202F0130\u202F00 today',
    'Pay [redacted:iban] today',
  ],
  [
    'IBAN grouped by no-break spaces, then a word of capitals',
    'ES91\u00A02100\u00A00418\u00A04502\u00A00005\u00A01332\u00A0EUR',
    '[redacted:iban]\u00A0EUR',
  ],
  [
    'IBAN with a wrong check, grouped by no-break spaces',
    'GB82\u00A0WEST\u00A01234\u00A05698\u00A07654\u00A033',
    'GB82\u00A0WEST\u00A01234\u00A05698\u00A07654\u00A033',
  ],
  ['IBAN with a wrong check', 'GB82 WEST 1234 5698 7654 33', 'GB82 WEST 1234 5698 7654 33'],
  ['IBAN glued to a word', 'XDE89370400440532013000', 'XDE89370400440532013000'],
  ['IBAN in lower case', 'de89 3704 0044 0532 0130 00', 'de89 3704 0044 0532 0130 00'],
  ['an order id', 'order AB12CD34EF56GH78', 'order AB12CD34EF56GH78'],
  ['SSN', 'SSN 123-45-6789.', 'SSN [redacted:ssn].'],
  ['SSN in a JSON value', '{"ssn":"123-45-6789"}', '{"ssn":"[redacted:ssn]"}'],
  [
    'SSN right after a JSON escape',
    '{"text":"ssn\\n123-45-6789"}',
    '{"text":"ssn\\n[redacted:ssn]"}',
  ],
  ['SSN in Markdown italics', '_123-45-6789_', '_[redacted:ssn]_'],
  ['SSN in Markdown bold', '__123-45-6789__', '__[redacted:ssn]__'],
  ['SSN glued after an underscore and a letter', 'x_123-45-6789', 'x_123-45-6789'],
  ['SSN glued before an underscore and a letter', '123-45-6789_x', '123-45-6789_x'],
  ['SSN in a file name', 'scan_123-45-6789.pdf', 'scan_123-45-6789.pdf'],
  ['SSN area 000', '000-12-3456', '000-12-3456'],
  ['SSN area 666', '666-12-3456', '666-12-3456'],
  ['SSN area 900 to 999', '912-12-3456', '912-12-3456'],
  ['SSN group 00', '123-00-4567', '123-00-4567'],
  ['SSN serial 0000', '123-45-0000', '123-45-0000'],
  ['SSN glued to a word', 'a123-45-6789', 'a123-45-6789'],
  ['SSN inside a longer number', '123-45-6789-1', '123-45-6789-1'],
  ['SSN written with spaces', '123 45 6789', '123 45 6789'],
  ['a date', 'shipped 2026-11-23', 'shipped 2026-11-23'],
];
