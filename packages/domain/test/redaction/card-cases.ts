/**
 * Where a card number is masked: only where it stands alone (no ASCII letter, digit or dash right
 * before or after it, next to it or past a run of underscores), 13 to 19 digits with single
 * spaces, no-break spaces or dashes between them, passing Luhn. A run that fails Luhn gives its
 * longest prefix of 13 or more digits that ends before a separator, is written as a card (one
 * unbroken run, or groups of 4-4-4-4, 4-6-5 or 4-6-4 digits) and passes: a card followed by its
 * expiry or CVC. A list of numbers is not written as a card, so it stays as written. Each row is a
 * name, an input and the text redact gives for it. Every number masked here passes Luhn;
 * `fails Luhn` and `fails Luhn, then expiry` do not. redaction.test.ts runs the table on the
 * server's redact, and apps/desktop/scripts/redaction-fixture.ts writes it into the fixture the Mac
 * helper's port is held to.
 */
export const cardCases: ReadonlyArray<readonly [name: string, input: string, text: string]> = [
  ['grouped by spaces', 'Card: 4242 4242 4242 4242.', 'Card: [redacted:card].'],
  ['grouped by dashes', 'card 4242-4242-4242-4242 today', 'card [redacted:card] today'],
  ['in parentheses', '(4242424242424242)', '([redacted:card])'],
  ['in a JSON value', '{"card":"4242424242424242"}', '{"card":"[redacted:card]"}'],
  [
    'right after a JSON escape',
    '{"text":"paid with\\n4242424242424242 ok"}',
    '{"text":"paid with\\n[redacted:card] ok"}',
  ],
  ['after a tab', 'card:\t4242424242424242', 'card:\t[redacted:card]'],
  ['Amex grouped 4-6-5', 'amex 3782 822463 10005', 'amex [redacted:card]'],
  ['Amex in one run', '378282246310005', '[redacted:card]'],
  ['Mastercard', '5555 5555 5555 4444', '[redacted:card]'],
  ['Discover', '6011 1111 1111 1117', '[redacted:card]'],
  ['13 digits', '4222222222222', '[redacted:card]'],
  ['19 digits', '4242424242424242428', '[redacted:card]'],
  ['fails Luhn', 'Order 4242 4242 4242 4241 shipped', 'Order 4242 4242 4242 4241 shipped'],
  [
    'inside a hex hash',
    'sha256 9fa4242424242424242c1e0d5b7a9f3e2d4c6b8a',
    'sha256 9fa4242424242424242c1e0d5b7a9f3e2d4c6b8a',
  ],
  [
    'at the end of a UUID',
    'request a7b9c3d1-e5f2-4a6b-8c42-424242424242',
    'request a7b9c3d1-e5f2-4a6b-8c42-424242424242',
  ],
  ['a timestamp in a file name', 'export_20261119184612349.json', 'export_20261119184612349.json'],
  ['inside a short id', 'mka3b3350294185265', 'mka3b3350294185265'],
  ['glued to letters before', 'ORD4242424242424242', 'ORD4242424242424242'],
  ['glued to a letter after', '4242424242424242x', '4242424242424242x'],
  [
    'between an underscore and a dot',
    'invoice_4242424242424242.pdf',
    'invoice_4242424242424242.pdf',
  ],
  [
    'card, then expiry and CVC',
    'Card 4242 4242 4242 4242 12/28 123',
    'Card [redacted:card] 12/28 123',
  ],
  ['card, then CVC', '4242 4242 4242 4242 123', '[redacted:card] 123'],
  ['Mastercard, then expiry and CVC', '5555 5555 5555 4444 12/28 123', '[redacted:card] 12/28 123'],
  ['grouped by dashes, then CVC', '4242-4242-4242-4242 123', '[redacted:card] 123'],
  ['one run, then expiry', '4242424242424242 12/28', '[redacted:card] 12/28'],
  ['Amex, then CID', 'amex 3782 822463 10005 1234', 'amex [redacted:card] 1234'],
  ['grouped by no-break spaces', '4242\u00A04242\u00A04242\u00A04242', '[redacted:card]'],
  ['grouped by narrow no-break spaces', '4242\u202F4242\u202F4242\u202F4242', '[redacted:card]'],
  ['in Markdown italics', '_4242 4242 4242 4242_', '_[redacted:card]_'],
  ['in Markdown bold', '__4242424242424242__', '__[redacted:card]__'],
  ['glued after an underscore and a letter', 'x_4242424242424242', 'x_4242424242424242'],
  ['glued before an underscore and a letter', '4242424242424242_x', '4242424242424242_x'],
  ['a long id with no separator', '424242424242424212 ok', '424242424242424212 ok'],
  ['fails Luhn, then expiry', 'Order 4242 4242 4242 4241 12/28', 'Order 4242 4242 4242 4241 12/28'],
  ['a phone list written with spaces', '597 153 4456 212 164 7063', '597 153 4456 212 164 7063'],
  ['a list of scores', 'Scores: 26 34 51 60 42 36 52 49 33', 'Scores: 26 34 51 60 42 36 52 49 33'],
  [
    "a card's digits not grouped as a card, then expiry",
    '42424 2424 2424 242 12/28',
    '42424 2424 2424 242 12/28',
  ],
  [
    'Diners Club grouped 4-6-4, then expiry',
    'diners 3056 930902 5904 12/28',
    'diners [redacted:card] 12/28',
  ],
  ['a whole run passing Luhn, grouped oddly', '42 4242 4242 4242 42', '[redacted:card]'],
  ['mixed separators, then CVC', '4242-4242 4242-4242 123', '[redacted:card] 123'],
  [
    'grouped by dashes, then a dash and four digits',
    '4242-4242-4242-4242-1234',
    '4242-4242-4242-4242-1234',
  ],
  [
    'three cards in a row',
    '4242 4242 4242 4242 5555 5555 5555 4444 6011 1111 1111 1117',
    '[redacted:card] [redacted:card] [redacted:card]',
  ],
  ['in three underscores', '___4242424242424242___', '___[redacted:card]___'],
  ['glued past three underscores', 'x___4242424242424242', 'x___4242424242424242'],
  ['before three underscores and a letter', '4242424242424242___x', '4242424242424242___x'],
  [
    'a no-break space after it',
    '4242\u00A04242\u00A04242\u00A04242\u00A0',
    '[redacted:card]\u00A0',
  ],
  [
    'grouped by no-break spaces, then expiry',
    '4242\u00A04242\u00A04242\u00A04242\u00A012/28',
    '[redacted:card]\u00A012/28',
  ],
];
