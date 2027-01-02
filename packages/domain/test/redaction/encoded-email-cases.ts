type Row = readonly [name: string, input: string, text: string];

/** A row whose input redact keeps as it is. */
const keep = (name: string, input: string): Row => [name, input, input];

/**
 * An email address whose at sign is percent-encoded (DEV-19194): `%40`, as a URL writes it in a
 * query or a path segment, or `%2540`, a link carried in another link's query and encoded again.
 * It is masked as one with `@` is, in a page's ref and in text, and the rest of a URL stays. A
 * `%40` with no name before it or no host after it (an npm scope, a package's version, a mention)
 * stays. Each row is a name, an input and the text redact gives for it. redaction.test.ts runs the
 * table on the server's redact, and apps/desktop/scripts/redaction-fixture.ts writes it into the
 * fixture the Mac helper's port is held to. Made-up addresses only.
 */
export const encodedEmailCases: ReadonlyArray<Row> = [
  [
    'a query value with %40, as DEV-19194 found it',
    'page:https://app.example.com/orders/2026-11-18/12345?user=ada%40northwind.example',
    'page:https://app.example.com/orders/2026-11-18/12345?user=[redacted:email]',
  ],
  [
    'a query value with %40 before more of the query and a fragment',
    'page:https://app.example.com/x?user=ada%40northwind.example&tab=2#top',
    'page:https://app.example.com/x?user=[redacted:email]&tab=2#top',
  ],
  [
    'a path segment with %40',
    'page:https://app.example.com/users/ada%40northwind.example/settings',
    'page:https://app.example.com/users/[redacted:email]/settings',
  ],
  [
    'a query value with %2540, encoded twice',
    'page:https://app.example.com/x?user=ada%2540northwind.example&tab=2',
    'page:https://app.example.com/x?user=[redacted:email]&tab=2',
  ],
  // The link's encoded path is part of the run of address characters before the at sign, as it
  // is with a plain `@`: the mask takes it too, up to the outer `=`, and the outer URL stays.
  [
    'a link in a query value, with %2540',
    'page:https://login.example.com/?next=%2Fusers%3Fuser%3Dada%2540northwind.example%26tab%3D2&lang=en',
    'page:https://login.example.com/?next=[redacted:email]%26tab%3D2&lang=en',
  ],
  [
    'an encoded plus in the name',
    'page:https://app.example.com/x?user=ada%2B1%40northwind.example',
    'page:https://app.example.com/x?user=[redacted:email]',
  ],
  [
    'two addresses in one query, one with %40',
    'page:https://mail.example.com/compose?from=ada%40northwind.example&to=bob@contoso.example',
    'page:https://mail.example.com/compose?from=[redacted:email]&to=[redacted:email]',
  ],
  ['text with %40', 'Mail ada%40northwind.example today', 'Mail [redacted:email] today'],
  [
    'a URL with %40 in a JSON record',
    '{"url":"https://app.example.com/x?user=ada%40northwind.example"}',
    '{"url":"https://app.example.com/x?user=[redacted:email]"}',
  ],
  [
    'an address with %40 right after a JSON escape',
    '{"note":"Mail\\nada%40northwind.example"}',
    '{"note":"Mail\\n[redacted:email]"}',
  ],
  // `@ada@northwind.example`, encoded: masked whole, its first %40 with it.
  [
    'a handle written as an address, encoded',
    'page:https://share.example.com/?text=%40ada%40northwind.example',
    'page:https://share.example.com/?text=[redacted:email]',
  ],
  keep('an npm scope', 'page:https://www.npmjs.com/package/%40types%2Fnode'),
  keep(
    'an npm scope at a version',
    'page:https://cdn.jsdelivr.net/npm/%40scope%2Fpkg%401.2.3/dist/index.min.js',
  ),
  keep('a %40 with no host after it', 'page:https://shop.example.com/search?q=50%40off&sort=new'),
  keep('a mention with %40', 'page:https://social.example.com/%40ada?tab=posts'),
  keep('a JSON escape right before %40', '{"note":"Write to\\n%40example.com"}'),
  keep(
    'a URL with a commit, a UUID and a ticket id',
    'page:https://git.example.com/org/repo/commit/0123456789abcdef0123456789abcdef01234567?run=6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f&ref=DEV-19194',
  ),
];
