import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  MASK_RULES_HEADER as HEADER_OF_THE_REDACTOR,
  redact,
  redactInParts,
  rulesFingerprint,
  rulesFingerprintOf,
  sourceMask,
} from '../src/redaction/index.ts';
import {
  type CutFirst,
  MASK_RULES_HEADER,
  type MaskParts,
  type PostSource,
  type SessionMask,
  splitSession,
  uploadSession,
} from '../src/upload.ts';
import { reviewCases, shapes } from './cut-shapes.ts';

// DEV-37367. A session over the server's largest source is cut at line ends and each part is its
// own source, which the server masks by itself (createSource: redactAsync with `toolOutput`). A
// rule that reads over a line break, or that a word elsewhere in the text switches on, then never
// sees both sides of a cut, and the secret is stored in clear. The client that holds the whole
// session masks it whole and cuts after that. Here the server is what createSource does to a
// part's text: `redact(content, { toolOutput: true })`.

const RULES = { toolOutput: true };
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const mask: MaskParts = (text, cuts) => redactInParts(text, cuts, RULES).parts;
/** The fingerprint the server of these tests names, and the client's when its rules are the same. */
const SAME = 'the-rules-of-this-test';
/** uploadSession's `mask`: a redactor whose rules are the server's, unless `rules` says others. */
const ours =
  (parts: MaskParts = mask, rules = SAME) =>
  (): SessionMask => ({ rules, parts });
/** What the server stores of a part: createSource's redaction of it. */
const serverMasks = (part: string) => redact(part, RULES).text;
const filler = (count: number) =>
  Array.from(
    { length: count },
    (_, i) => `Line ${i}: we looked at how the tunnel reaches the API.\n`,
  ).join('');

/**
 * A server that stores nothing over `maxBytes` and no blank part, as createSource refuses both, and
 * what it was sent in parts and stored of them. It reads a part as the route does (a leading byte
 * order mark is dropped), and names its rules with every answer: `rules`, which may say another
 * fingerprint for each answer, or null for a server from before it named any. A part that says it
 * was masked by other rules than the answer names is refused (409) and not stored, as the route
 * refuses it.
 */
function server(maxBytes: number, rules: string | null | (() => string | null) = SAME) {
  const sent: string[] = [];
  const refs: string[] = [];
  const maskedBy: (string | undefined)[] = [];
  const post: PostSource = async (content, part) => {
    const named = typeof rules === 'function' ? rules() : rules;
    const answer = (status: number) =>
      new Response(null, {
        status,
        headers: named === null ? {} : { [MASK_RULES_HEADER]: named },
      });
    maskedBy.push(part?.maskedBy);
    if (part?.maskedBy !== undefined && part.maskedBy !== named) {
      const error = { code: 'conflict', message: 'Masked by other rules' };
      return { error: { error }, response: answer(409) };
    }
    const text = decoder.decode(content);
    if (encoder.encode(text).length > maxBytes) {
      const error = { code: 'source_too_large', message: 'Too large', maxBytes };
      return { error: { error }, response: answer(413) };
    }
    if (part && text.trim() === '') {
      const error = { code: 'invalid_request', message: 'content is empty' };
      return { error: { error }, response: answer(400) };
    }
    if (part) {
      sent.push(text);
      refs.push(`r#part-${part.n} of ${part.of}`);
    }
    const data = { id: `s${sent.length}`, duplicate: false } as never;
    return { data, response: answer(201) };
  };
  return { post, sent, refs, maskedBy, stored: () => sent.map(serverMasks) };
}

/** What the server stores of a session a client sends: its parts as sent and as stored. */
async function capture(session: string, maxBytes: number, masks?: MaskParts) {
  const fake = server(maxBytes);
  const outcome = await uploadSession({
    bytes: encoder.encode(session),
    post: fake.post,
    ...(masks ? { mask: ours(masks) } : {}),
  });
  if ('whole' in outcome) throw new Error('the session was not sent in parts');
  expect(outcome.refused).toEqual([]);
  return { sent: fake.sent, stored: fake.stored(), refs: fake.refs };
}

describe('the 12 texts of the second check of pull request #1112, cut exactly at the line break', () => {
  const cases = reviewCases().map(([name, before, after, secret]) => {
    const first = filler(40) + before;
    // The cap that makes the client cut exactly after `before`: the first part is `first`.
    return { name, first, text: first + after + filler(40), secret, cap: first.length + 1 };
  });

  it.each(cases)(
    'stores "$name" masked exactly as the whole session is',
    async ({ first, text, secret, cap }) => {
      expect(decoder.decode(splitSession(encoder.encode(text), cap)[0])).toBe(first);
      const whole = serverMasks(text);
      expect(whole).not.toContain(secret);
      const { sent, stored } = await capture(text, cap, mask);
      expect(stored.join('')).toBe(whole);
      // The server changes nothing in what it gets, but for a part its masks made longer than
      // the cap: that one goes as it is, and only when the server alone masks it the same.
      for (const [index, part] of sent.entries()) {
        if (part !== stored[index])
          expect(encoder.encode(stored[index]).length).toBeGreaterThan(cap);
      }
      expect(sent.length).toBeGreaterThan(1);
    },
  );

  it('fails without the mask: a server that masks each part alone stores 10 of the secrets in clear', async () => {
    const outcomes = await Promise.all(
      cases.map(async ({ name, text, secret, cap }) => {
        const stored = (await capture(text, cap)).stored.join('');
        return { name, differs: stored !== serverMasks(text), clear: stored.includes(secret) };
      }),
    );
    expect(outcomes.filter((one) => one.differs).map((one) => one.name)).toHaveLength(11);
    expect(outcomes.filter((one) => one.clear).map((one) => one.name)).toHaveLength(10);
    expect(outcomes.find((one) => !one.differs)?.name).toBe('control: a secret on one line');
  });
});

describe('shapes made from the rules, the cut placed at every line end near the secret', () => {
  const COUNT = 1512; // 54 of each of the 28 patterns, 252 in each of the 6 forms
  const made = shapes(COUNT);

  it(`stores each of ${COUNT} sessions, cut in two at each of those line ends, as the whole session is masked`, () => {
    let cuts = 0;
    let inClearWhenCutFirst = 0;
    let differentWhenCutFirst = 0;
    let masked = 0;
    const wrong: string[] = [];
    for (const shape of made) {
      const text = shape.lines.join('');
      const whole = serverMasks(text);
      if (!whole.includes(shape.secret)) masked += 1;
      const ends: number[] = [];
      for (const line of shape.lines) ends.push((ends.at(-1) ?? 0) + line.length);
      const near = ends.slice(shape.near[0], shape.near[1]);
      // One search of the whole text for all the cuts: a mask a cut falls into goes to the part
      // before it, so the two parts of a cut are the pieces before it and those after it.
      const pieces = redactInParts(text, near, RULES).parts;
      for (const [index, cut] of near.entries()) {
        cuts += 1;
        const parts = [pieces.slice(0, index + 1).join(''), pieces.slice(index + 1).join('')];
        const stored = parts.map(serverMasks);
        if (stored.join('') !== whole || stored.some((part, i) => part !== parts[i])) {
          wrong.push(`${shape.name} at ${cut}`);
        }
        // What the server stores of the same two parts when nobody masked the whole first.
        const cutFirst = serverMasks(text.slice(0, cut)) + serverMasks(text.slice(cut));
        if (cutFirst !== whole) differentWhenCutFirst += 1;
        if (cutFirst.includes(shape.secret) && !whole.includes(shape.secret)) {
          inClearWhenCutFirst += 1;
        }
      }
    }
    expect(wrong).toEqual([]);
    // The shapes bite: most are masked whole, and cut first thousands of cuts leave the secret.
    expect(cuts).toBeGreaterThan(12_000);
    expect(masked).toBeGreaterThan(COUNT * 0.8);
    expect(differentWhenCutFirst).toBeGreaterThan(2_000);
    expect(inClearWhenCutFirst).toBeGreaterThan(2_000);
    console.log(
      `${COUNT} sessions, ${masked} with the secret masked whole, ${cuts} cuts: cut first, ${differentWhenCutFirst} are masked differently and ${inClearWhenCutFirst} leave the secret in clear; masked whole first, 0`,
    );
  }, 300_000);

  it('stores a session of many shapes in many parts as the whole session is masked', async () => {
    // Every 14th shape, so every pattern and every form is in it, one after another.
    const session = made
      .filter((_, index) => index % 14 === 0)
      .map((shape) => shape.lines.join(''))
      .join('');
    const whole = serverMasks(session);
    const cutFirst: boolean[] = [];
    for (const cap of [700, 1_100, 2_500, 9_000]) {
      const { sent, stored } = await capture(session, cap, mask);
      expect(sent.length).toBeGreaterThan(session.length / cap - 1);
      expect(stored.join('') === whole).toBe(true);
      // As it is only where the masked part is over the cap.
      for (const [index, part] of sent.entries()) {
        if (part !== stored[index])
          expect(encoder.encode(stored[index]).length).toBeGreaterThan(cap);
      }
      cutFirst.push((await capture(session, cap)).stored.join('') === whole);
    }
    // Cut first, the small parts keep secrets; a cut that happens to fall beside every shape does not.
    expect(cutFirst.slice(0, 2)).toEqual([false, false]);
  }, 120_000);
});

describe('redactInParts', () => {
  const secret = ['Zx9q', 'Lm27', 'vTrb'].join('');
  const text = `notes\n$ echo $DB_PASSWORD\n${secret}\nok\nmail jo@example.com now\n`;

  it('gives the parts of what redact gives, and the same counts', () => {
    const whole = redact(text, RULES);
    for (let cut = 0; cut <= text.length; cut++) {
      const { parts, found } = redactInParts(text, [cut], RULES);
      expect(parts.join('')).toBe(whole.text);
      expect(found).toEqual(whole.found);
    }
    const every = Array.from({ length: text.length + 1 }, (_, at) => at);
    expect(redactInParts(text, every, RULES).parts.join('')).toBe(whole.text);
    expect(redactInParts(text, [], RULES).parts).toEqual([whole.text]);
    expect(redactInParts('', [0], RULES).parts).toEqual(['', '']);
  });

  it('never cuts a mask: one that a cut falls into goes whole to the part before it', () => {
    const at = text.indexOf(secret);
    const before = text.slice(0, at);
    const after = text.slice(at + secret.length);
    expect(redactInParts(text, [at], RULES).parts).toEqual([
      before,
      `[redacted:secret]${after.replace('jo@example.com', '[redacted:email]')}`,
    ]);
    for (const cut of [at + 1, at + 5, at + secret.length]) {
      const [first, second] = redactInParts(text, [cut], RULES).parts;
      expect(first).toBe(`${before}[redacted:secret]`);
      expect(second).toBe(after.replace('jo@example.com', '[redacted:email]'));
    }
    // Two cuts in one mask: the part between them is empty.
    expect(redactInParts(text, [at + 2, at + 4], RULES).parts[1]).toBe('');
  });
});

describe('uploadSession with a mask', () => {
  const line = (i: number) => `Line ${i}: nothing to see here, only the notes of the day.\n`;
  const lines = (count: number) => Array.from({ length: count }, (_, i) => line(i)).join('');
  /** Lines, then the head of a table of logins that ends the first part at `cap`, then `rows`. */
  const underHeader = (rows: string, cap: (first: string) => number) => {
    const header = '| Host | User | Password | Note |\n|---|---|---|---|\n';
    const first = lines(6) + header;
    return { session: first + rows + lines(6), cap: cap(first) };
  };
  const pass = (i: number) => ['Zx9', 'qL', String(i)].join('');

  it('asks for the mask once, with the whole session and where it is cut, and not for a session that fits', async () => {
    const session = lines(30);
    const asked: { text: string; cuts: readonly number[] }[] = [];
    const counting: MaskParts = (text, cuts) => {
      asked.push({ text, cuts });
      return mask(text, cuts);
    };
    await capture(session, 400, counting);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.text).toBe(session);
    const raw = splitSession(encoder.encode(session), 400).map((part) => decoder.decode(part));
    expect(asked[0]?.cuts).toEqual(
      raw.slice(0, -1).map((_, index) => raw.slice(0, index + 1).join('').length),
    );

    const fits = server(1_000_000);
    const outcome = await uploadSession({
      bytes: encoder.encode(session),
      post: fits.post,
      mask: () => {
        throw new Error('not asked');
      },
    });
    expect('whole' in outcome).toBe(true);
  });

  it('sends the parts an older client sends where no rule reads over a cut: the same text, cuts and refs', async () => {
    // Secrets and addresses on single lines, in a text with a two-byte character in each line.
    const session = Array.from({ length: 60 }, (_, i) =>
      i % 7 === 0
        ? `export DB_PASSWORD="${['Zx9q', 'Lm27', 'vTrb', String(i)].join('')}" # café\n`
        : i % 5 === 0
          ? `Mail owner${i}@example.com about the café.\n`
          : line(i),
    ).join('');
    const now = await capture(session, 500, mask);
    const before = await capture(session, 500);
    expect(now.stored).toEqual(before.stored);
    expect(now.refs).toEqual(before.refs);
    expect(now.stored.length).toBeGreaterThan(5);
    expect(now.stored.join('')).toBe(serverMasks(session));
  });

  it('puts the masked head in front of every later part of a Codex session', async () => {
    const meta = `${JSON.stringify({
      type: 'session_meta',
      payload: { id: 'c-1', cwd: '/work/acme', instructions: 'Mail jo@example.com first.' },
    })}\n`;
    const session = meta + lines(30);
    const { sent, stored } = await capture(session, 600, mask);
    const head = serverMasks(meta);
    expect(head).toContain('[redacted:email]');
    expect(sent.length).toBeGreaterThan(3);
    expect(sent[0]?.startsWith(head)).toBe(true);
    for (const part of sent.slice(1)) expect(part.startsWith(head)).toBe(true);
    expect(
      sent[0] +
        sent
          .slice(1)
          .map((part) => part.slice(head.length))
          .join(''),
    ).toBe(serverMasks(session));
    expect(stored).toEqual(sent);
  });

  it('sends a part as it is when only its masks make it longer than the cap and the server finds them alone, as an older client does', async () => {
    // A mask of an address is longer than a short address: 12 a line make the part grow. The
    // server measures what it is sent, and masked each part is over the cap.
    const short = `${Array.from({ length: 12 }, () => 'a@b.co').join(' ')}\n`;
    const session = short.repeat(20);
    const cap = short.length * 4;
    expect(encoder.encode(serverMasks(short.repeat(4))).length).toBeGreaterThan(cap);
    const now = await capture(session, cap, mask);
    const before = await capture(session, cap);
    expect(now.stored.join('')).toBe(serverMasks(session));
    expect(now.sent).toEqual(before.sent);
    expect(now.stored).toEqual(before.stored);
    expect(now.refs).toEqual(before.refs);
  });

  it('loses no line that fits the cap only as it is: 40 short passwords on one line are stored, as on main', async () => {
    // The second check of pull request #1137: masked, the line is half as long again as the cap.
    const long = `${Array.from({ length: 40 }, (_, i) => `pw: ${['aB3', String(i), 'xY9k'].join('')}`).join(' ; ')}\n`;
    const session = lines(5) + long + lines(5);
    const cap = encoder.encode(long).length + 10;
    expect(encoder.encode(serverMasks(long)).length).toBeGreaterThan(cap);
    const now = await capture(session, cap, mask); // capture() fails on a refused part
    const before = await capture(session, cap);
    expect(now.sent).toEqual(before.sent);
    expect(now.sent).toHaveLength(3);
    expect(now.stored.join('')).toBe(serverMasks(session));
    expect(now.stored.join('')).not.toContain('xY9k');
  });

  it('sends a line as it is, and does not cut it inside, where it shares its part with a row only the whole session masks', async () => {
    // The hosted review of the fix round. The command names no ends, so a part that was cut again
    // knew its lines only masked: a line that fits the cap only as it is was cut at a blank,
    // though the server alone masks it the same, and main stores it whole.
    const header = '| Host | User | Password |\n|---|---|---|\n';
    const row = `| web-1 | deploy | ${pass(1)} |\n`;
    const long = `${Array.from({ length: 40 }, (_, i) => `pw: ${['aB3', String(i), 'xY9k'].join('')}`).join(' ; ')}\n`;
    const cap = encoder.encode(row + long).length;
    const words = 'we looked at how the tunnel reaches the API and what the log said about it ';
    const first = `${words.repeat(20).slice(0, cap - header.length - 1)}\n${header}`;
    const session = `${first}${row}${long}${filler(3)}`;
    const cut = splitSession(encoder.encode(session), cap).map((part) => decoder.decode(part));
    expect(cut.slice(0, 2)).toEqual([first, row + long]); // as it is, the part fits
    expect(serverMasks(row)).toBe(row); // alone, the server leaves the row's password
    const { sent, stored } = await capture(session, cap, mask);
    expect(stored.join('')).toBe(serverMasks(session));
    expect(sent).toContain(long); // the line whole
    expect(sent.join('')).not.toContain(pass(1)); // and the row never as it is
  });

  it('cuts a part again, and never sends it as it is, when only the whole session masks what makes it longer', async () => {
    // Rows under a header in the part before: by itself the server masks none of them.
    const rows = Array.from({ length: 12 }, (_, i) => `| web-${i} | deploy | ${pass(i)} | ok |\n`);
    const { session, cap } = underHeader(rows.join(''), (first) => first.length + 1);
    const whole = serverMasks(session);
    for (const i of rows.keys()) expect(whole).not.toContain(pass(i));
    expect(serverMasks(rows.join(''))).toContain(pass(3));
    const { sent, stored } = await capture(session, cap, mask);
    expect(stored.join('')).toBe(whole);
    expect(sent.join('')).toBe(whole); // no row left the machine as it is
    for (const part of sent) expect(encoder.encode(part).length).toBeLessThanOrEqual(cap);
    expect(sent.length).toBeGreaterThan(splitSession(encoder.encode(session), cap).length);
  });

  it('cuts a line inside, at a blank, when it fits the cap only as it is and only the whole session masks it', async () => {
    // One row, the longest line, a few bytes under the cap: masked it is over it, by itself the
    // server leaves its password, and it has no line end to be cut at.
    const row = `| web-1 | deploy | ${pass(1)} | the box behind the tunnel, rebuilt in May for the new region |\n`;
    const { session, cap } = underHeader(row, () => row.length + 4);
    const whole = serverMasks(session);
    expect(whole).toContain('| web-1 | deploy | [redacted:secret] |');
    expect(encoder.encode(whole.split('\n')[8] ?? '').length).toBeGreaterThan(cap - 1);
    expect(serverMasks(row)).toContain(pass(1));
    const { sent, stored } = await capture(session, cap, mask); // main stores the row: no part is refused
    expect(stored.join('')).toBe(whole);
    expect(sent.join('')).toBe(whole);
    for (const part of sent) expect(encoder.encode(part).length).toBeLessThanOrEqual(cap);
    // The row is in two parts, cut after a blank, and its mask is whole in one of them.
    const at = sent.findIndex((part) => part.includes('[redacted:secret]'));
    expect(sent[at]?.endsWith(' ')).toBe(true);
    expect(`${sent[at]}${sent[at + 1]}`).toBe(`${whole.split('\n')[8]}\n`);
  });

  it('sends no part that holds no text: the line end a mask of the part before left goes with that part', async () => {
    // The second check of pull request #1137: the cut falls right before the last line of a key.
    // The mask goes whole to the part before, and what is left of the last part is a line end,
    // which the server refuses as empty.
    const row = (i: number) =>
      `${`${'MIIEowIBAAKCAQEA'}x7Zk3lQp9v2nYt8Jr5sWq1LmNcVbGhTyUiOpAsDfGhJk${i}`.padEnd(64, 'A')}\n`;
    const key = [
      '-----BEGIN RSA PRIVATE KEY-----\n',
      ...Array.from({ length: 6 }, (_, i) => row(i)),
      '-----END RSA PRIVATE KEY-----\n',
    ];
    const session = lines(4) + key.join('');
    const cap = session.length - (key.at(-1) as string).length;
    expect(splitSession(encoder.encode(session), cap)).toHaveLength(2);
    const { sent, stored } = await capture(session, cap, mask); // capture() fails on a refused part
    expect(sent).toHaveLength(1);
    expect(stored.join('')).toBe(serverMasks(session));
    expect(sent[0]).toBe(serverMasks(session));
  });

  it('keeps a blank line with the line before it where a part is cut again, so what is stored is the whole session masked once', async () => {
    // A part of four table rows and a blank line: masked, the rows alone fill the cap, and the
    // blank line left over would be a part with no text, which is not sent. Found by the fuzz of
    // the fix round: one capture in 95,570 was stored without that line.
    const header = '| Host | User | Password |\n|---|---|---|\n';
    const rows = ['Gn3zYo9iDh2x', 'Jp3oFu9aUm4d', 'Lc4kBt8vJq4x', 'Dm6dDg9qLg5u']
      .map((value, i) => `| web-${i} | deploy | ${value} |\n`)
      .join('');
    const maskedRows = serverMasks(header + rows).slice(header.length);
    const cap = encoder.encode(maskedRows).length;
    const words = 'we looked at how the tunnel reaches the API and what the log said about it ';
    const first = `${words.repeat(4).slice(0, cap - header.length - 1)}\n${header}`;
    const session = `${first}${rows}\n${filler(2)}`;
    const cut = splitSession(encoder.encode(session), cap).map((part) => decoder.decode(part));
    expect(cut.slice(0, 2)).toEqual([first, `${rows}\n`]); // as it is, the part fits
    expect(serverMasks(`${rows}\n`)).toBe(`${rows}\n`); // and alone, the server masks nothing in it
    const { sent, stored } = await capture(session, cap, mask);
    expect(stored.join('')).toBe(serverMasks(session));
    expect(stored).toEqual(sent);
    expect(sent.slice(1, 3).join('')).toBe(`${maskedRows}\n`);
    expect(sent[2]).toMatch(/\[redacted:secret\] \|\n\n$/);
  });

  it('lets Node see a connection that was closed while the session was masked: the first part goes on a new one', async () => {
    // A proxy drops a connection that stays idle, and masking a long session holds the event loop
    // for seconds between the requests that ask the cap and the first part. Node's fetch wrote
    // the first part to a connection it still held: ECONNRESET, and nothing of the session was
    // stored (the second check of pull request #1137, behind a proxy with a 5 s idle limit at 17
    // and 40 MB). Here the server drops its connections 20 ms after it said its cap, and the mask
    // holds the loop for 300 ms.
    const session = lines(30);
    const cap = 400;
    let connections = 0;
    const stored: string[] = [];
    const api = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const isPart = request.headers['x-part'] !== undefined;
        const body = Buffer.concat(chunks);
        if (isPart) stored.push(body.toString('utf8'));
        // Over the request body limit, the server does not say what its largest source is.
        const error =
          body.length > 2 * cap
            ? { code: 'payload_too_large', message: 'Too large' }
            : { code: 'source_too_large', message: 'Too large', maxBytes: cap };
        response.writeHead(isPart ? 201 : 413, {
          'content-type': 'application/json',
          [MASK_RULES_HEADER]: SAME,
        });
        response.end(JSON.stringify(isPart ? { id: 's', duplicate: false } : { error }));
        // Every connection is dropped once the cap is said: the mask runs next. Node's fetch
        // holds two by then, and sends the first part on the one the cap did not come on.
        if (!isPart && 'maxBytes' in error) setTimeout(() => api.closeAllConnections(), 20);
      });
    });
    api.on('connection', () => {
      connections += 1;
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = api.address() as AddressInfo;
      const post: PostSource = async (content, part) => {
        const response = await fetch(`http://127.0.0.1:${port}/`, {
          method: 'POST',
          headers: part ? { 'x-part': String(part.n) } : {},
          body: content,
        });
        const body = await response.json();
        return (response.ok ? { data: body, response } : { error: body, response }) as never;
      };
      const outcome = await uploadSession({
        bytes: encoder.encode(session),
        post,
        mask: ours((text, cuts) => {
          for (const until = Date.now() + 300; Date.now() < until; );
          return mask(text, cuts);
        }),
      });
      expect('whole' in outcome ? outcome : outcome.refused).toEqual([]);
      expect(stored.join('')).toBe(session);
      expect(connections).toBeGreaterThan(1);
    } finally {
      api.closeAllConnections();
      await new Promise((resolve) => api.close(resolve));
    }
  });

  it('with ends, asks for the text between them and cuts a part again only at one of them', async () => {
    // Units of three lines, every second one with a command whose password is masked only in a
    // text that names a password somewhere: the last unit does, so by itself the server masks
    // none. Masked, such a unit is longer, and two no longer fit a part.
    const command = (i: number) => `Ran valkey-cli -h cache-1 -a ${pass(i)} ping\n`;
    const unit = (i: number) => `${i % 2 === 0 ? command(i) : line(i)}${line(i)}${line(i)}`;
    const units = [
      ...Array.from({ length: 8 }, (_, i) => unit(i)),
      'The password rotation is due on Friday.\n',
    ];
    const session = units.join('');
    const ends = units.map((_, index) => encoder.encode(units.slice(0, index + 1).join('')).length);
    const cap = encoder.encode(`${units[0]}${units[1]}`).length;
    const asked: (readonly number[])[] = [];
    const fake = server(cap);
    await uploadSession({
      bytes: encoder.encode(session),
      post: fake.post,
      ends,
      mask: ours((text, cuts) => {
        asked.push(cuts);
        return mask(text, cuts);
      }),
    });
    // Once for the session; then for each part that no longer fits, whether the server alone
    // masks it the same (it does not).
    expect(asked[0]).toEqual(ends.slice(0, -1));
    expect(asked.slice(1)).toEqual([[], [], [], []]);
    const masked = redactInParts(session, ends.slice(0, -1), RULES).parts;
    expect(masked.join('')).toBe(serverMasks(session));
    expect(masked[0]).toContain('-a [redacted:secret] ping');
    expect(serverMasks(units[0] as string)).toContain(pass(0));
    expect(fake.sent).toEqual(masked);
    // At its line ends, a part would have taken the first line of the next unit too.
    expect(encoder.encode(`${masked[0]}${line(1)}`).length).toBeLessThan(cap);
  });

  it('leaves out a part that a mask of the part before took whole', async () => {
    const key = [
      '-----BEGIN RSA PRIVATE KEY-----\n',
      ...Array.from(
        { length: 6 },
        (_, i) =>
          `${`${'MIIEowIBAAKCAQEA'}x7Zk3lQp9v2nYt8Jr5sWq1LmNcVbGhTyUiOpAsDfGhJk${i}`.padEnd(64, 'A')}\n`,
      ),
      '-----END RSA PRIVATE KEY-----\n',
    ].join('');
    const session = `${line(0)}${key}${line(1)}`;
    const whole = serverMasks(session);
    expect(whole).not.toContain('MIIEow');
    const { sent, stored, refs } = await capture(session, 140, mask);
    expect(stored.join('')).toBe(whole);
    expect(sent.every((part) => part.length > 0)).toBe(true);
    expect(sent.length).toBeLessThan(splitSession(encoder.encode(session), 140).length);
    expect(refs).toEqual(sent.map((_, index) => `r#part-${index + 1} of ${sent.length}`));
  });

  it('sends the parts as they are when the mask answers null: no redactor in this runtime', async () => {
    const session = lines(30);
    const { sent } = await capture(session, 400, () => null);
    expect(sent).toEqual(
      splitSession(encoder.encode(session), 400).map((part) => decoder.decode(part)),
    );
  });

  it('sends a part that no mask changes byte for byte, a byte order mark and all', async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode(lines(12))]);
    const sent: Uint8Array[] = [];
    const fake = server(300);
    const post: PostSource = (content, part) => {
      if (part) sent.push(content);
      return fake.post(content, part);
    };
    await uploadSession({ bytes, post, mask: ours() });
    expect(sent.length).toBeGreaterThan(2);
    expect(sent).toEqual(splitSession(bytes, 300));
  });

  it('reads each part as the server reads it, so bytes that are no text are masked as stored', async () => {
    // A lone byte of a two-byte character: the server reads it as U+FFFD, three bytes.
    const bytes = new Uint8Array([
      ...encoder.encode(lines(6)),
      0xc3,
      0x0a,
      ...encoder.encode(lines(6)),
    ]);
    const fake = server(300);
    await uploadSession({ bytes, post: fake.post, mask: ours() });
    expect(fake.sent.join('')).toBe(serverMasks(decoder.decode(bytes)));
    for (const part of fake.sent) expect(encoder.encode(part).length).toBeLessThanOrEqual(300);
  });
});

// The second security check of pull request #1137. The server masks every part again, by its own
// rules. A client on other rules that masks first can leave what the server alone would mask: its
// older rule takes a piece of a value, and the server's rule, which needs the whole value, then
// finds nothing. So a client masks whole only for a server that names its own rules.
describe('uploadSession masks a session whole only for a server that masks by the same rules', () => {
  const line = (i: number) => `Line ${i}: nothing to see here, only the notes of the day.\n`;
  const lines = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => line(from + i)).join('');
  // Made here, not real: the shape of a JWT, glued with `_` to an address before it.
  const letters = (length: number, seed: number) =>
    Array.from({ length }, (_, i) => 'abcdefghjkmnpqrstuvwxyzABCDEFGH'[(i * 7 + seed) % 31]).join(
      '',
    );
  const jwt = [`ey${letters(20, 1)}`, `ey${letters(30, 2)}`, letters(30, 3)].join('.');
  const signature = jwt.split('.')[2] as string;
  const session = `${lines(0, 8)}token for ada@northwind.example_${jwt}\n${lines(8, 8)}`;
  const cap = 400;
  /**
   * A client on older rules: its address rule takes what is glued to the address up to the next
   * dot, the JWT's header, and it knows no JWT. What the server's rules make of the rest is the
   * fault: `[redacted:email].<payload>.<signature>` is no JWT to them.
   */
  const ADDRESS = /[\w.]+@[\w-]+\.[\w-]+/g;
  const older = (text: string, cuts: readonly number[]): string[] => {
    const upTo = (to: number) => text.slice(0, to).replace(ADDRESS, '[redacted:email]').length;
    const masked = text.replace(ADDRESS, '[redacted:email]');
    return [...cuts, text.length].map((cut, index) =>
      masked.slice(index === 0 ? 0 : upTo(cuts[index - 1] as number), upTo(cut)),
    );
  };
  const send = async (
    named: string | null | (() => string | null),
    client: SessionMask | null,
    /** A caller's own post, which does not pass on what a part was masked by. */
    silent = false,
  ) => {
    const fake = server(cap, named);
    const heard: CutFirst[] = [];
    const outcome = await uploadSession({
      bytes: encoder.encode(session),
      post: silent
        ? (content, part) => fake.post(content, part && { n: part.n, of: part.of })
        : fake.post,
      mask: () => client,
      onCutFirst: (why) => heard.push(why),
    });
    if ('whole' in outcome) throw new Error('the session was not sent in parts');
    return { ...fake, outcome, heard };
  };
  const cutFirst = splitSession(encoder.encode(session), cap).map((part) => decoder.decode(part));

  it('the server alone masks the JWT, and masked first by the older rules its signature is stored', () => {
    expect(serverMasks(session)).not.toContain(signature);
    const first = older(session, []).join('');
    expect(first).toContain(signature);
    expect(serverMasks(first)).toContain(signature);
  });

  it('same rules: the session is masked whole first, and nothing is said', async () => {
    const { sent, stored, heard } = await send(SAME, { rules: SAME, parts: mask });
    expect(stored().join('')).toBe(serverMasks(session));
    expect(sent.join('')).not.toContain(signature);
    expect(heard).toEqual([]);
  });

  it.each([
    ['a client on older rules than the server', 'rules-of-last-month', SAME],
    ['a client on newer rules than the server', SAME, 'rules-of-last-month'],
    ['a server that names no rules, as one from before it did', SAME, null],
  ])('%s: cut first, as before, and it says so once', async (_name, clientRules, serverRules) => {
    const asked: string[] = [];
    const parts: MaskParts = (text, cuts) => {
      asked.push(text);
      return older(text, cuts);
    };
    const { sent, stored, heard, outcome } = await send(serverRules, { rules: clientRules, parts });
    // The parts every client before sent: the server reads each as it is, and masks the JWT.
    expect(sent).toEqual(cutFirst);
    expect(stored().join('')).not.toContain(signature);
    expect(asked).toEqual([]);
    expect(heard).toEqual(['rules']);
    expect(outcome.stored).toHaveLength(cutFirst.length);
  });

  it('with the check taken out the older client stores the signature: the same client, believed', async () => {
    // What "same rules" must never be said of: the older rules under the server's fingerprint.
    const { stored } = await send(SAME, { rules: SAME, parts: older });
    expect(stored().join('')).toContain(signature);
  });

  it('no redactor: cut first, and it says which', async () => {
    const { sent, heard } = await send(SAME, null);
    expect(sent).toEqual(cutFirst);
    expect(heard).toEqual(['redactor']);
  });

  it('says nothing of a session that is one part: nothing is cut', async () => {
    const one = `${'a'.repeat(cap + 50)}\n`;
    const fake = server(cap, null);
    const heard: CutFirst[] = [];
    await uploadSession({
      bytes: encoder.encode(one),
      post: fake.post,
      mask: () => {
        throw new Error('not asked');
      },
      onCutFirst: (why) => heard.push(why),
    });
    expect(heard).toEqual([]);
  });

  it('reads the rules from the answer that said the largest source, also when a body over the request limit asked first', async () => {
    // Over the request body limit the answer comes from before the route and names no rules; the
    // probe's answer does.
    const fake = server(cap);
    let first = true;
    const post: PostSource = async (content, part) => {
      if (first) {
        first = false;
        const error = { code: 'payload_too_large', message: 'Too large' };
        return { error: { error }, response: new Response(null, { status: 413 }) };
      }
      return fake.post(content, part);
    };
    const heard: CutFirst[] = [];
    await uploadSession({
      bytes: encoder.encode(session),
      post,
      mask: ours(),
      onCutFirst: (why) => heard.push(why),
    });
    expect(heard).toEqual([]);
    expect(fake.stored().join('')).toBe(serverMasks(session));
  });

  // The cap and the first part are answered by the rules the client has, the second part by
  // others: a deploy in between.
  const deployAfterTheFirstPart = () => {
    let answers = 0;
    return () => {
      answers += 1;
      return answers <= 2 ? SAME : 'rules-of-the-next-deploy';
    };
  };

  it('tells the server which rules masked a part, and nothing of a part or a session that goes as it is', async () => {
    const whole = await send(SAME, { rules: SAME, parts: mask });
    expect(whole.maskedBy).toEqual([undefined, ...whole.sent.map(() => SAME)]);
    const cut = await send(null, { rules: SAME, parts: mask });
    expect(cut.maskedBy).toEqual([undefined, ...cutFirst.map(() => undefined)]);
  });

  it('a server that changes its rules while the parts go refuses the part masked by the old ones: nothing is stored that both masked, and from that part on the session goes as it is', async () => {
    // The client is the older one of finding 1, believed: what it masked first must not be masked
    // again by the server's new rules, or the signature is stored.
    const run = await send(deployAfterTheFirstPart(), { rules: SAME, parts: older });
    expect(run.heard).toEqual(['rules-changed']);
    // One part masked first and stored by the rules it was masked by, then the others as they are,
    // each once and numbered on: what is stored reads as one session.
    expect(run.sent.slice(1)).toEqual(cutFirst.slice(1));
    expect(run.maskedBy).toEqual([
      undefined,
      SAME,
      SAME,
      ...cutFirst.slice(1).map(() => undefined),
    ]);
    expect(run.refs).toEqual(cutFirst.map((_, i) => `r#part-${i + 1} of ${cutFirst.length}`));
    expect(run.stored().slice(1).join('')).toBe(cutFirst.slice(1).map(serverMasks).join(''));
    expect(run.stored().join('')).not.toContain(signature);
    expect(run.outcome.refused).toEqual([]);
    expect(run.outcome.stored).toHaveLength(cutFirst.length);
    expect(run.outcome.notSent).toBe(0);
  });

  it('a rollback to older rules between two parts stores no part again: what the newer rules masked stays masked', async () => {
    // The client and the first server are on the newer rules, which mask the JWT; the second server
    // is on the older ones, which leave its signature. The part with the JWT is stored before the
    // switch: sent again, it would be stored a second time with the signature in clear, where a
    // session that was cut first from the start is stored once (the third security review).
    const withJwt = cutFirst.findIndex((part) => part.includes(signature));
    expect(withJwt).toBeGreaterThanOrEqual(0);
    expect(withJwt).toBeLessThan(cutFirst.length - 1);
    let answers = 0;
    const before = () => answers <= withJwt + 2; // the whole session, then the parts up to the JWT's
    const rows: string[] = [];
    const fake = server(cap, () => {
      answers += 1;
      return before() ? SAME : 'the-older-rules';
    });
    const heard: CutFirst[] = [];
    const outcome = await uploadSession({
      bytes: encoder.encode(session),
      post: async (content, part) => {
        const reply = await fake.post(content, part);
        const text = decoder.decode(content);
        if (part && reply.response.ok) {
          rows.push(before() ? serverMasks(text) : older(text, []).join(''));
        }
        return reply;
      },
      mask: ours(),
      onCutFirst: (why) => heard.push(why),
    });
    expect(heard).toEqual(['rules-changed']);
    expect(older(cutFirst[withJwt] as string, []).join('')).toContain(signature);
    expect(rows.join('')).not.toContain(signature);
    expect(rows).toHaveLength(cutFirst.length);
    expect(outcome).toMatchObject({ parts: cutFirst.length, refused: [], notSent: 0 });
  });

  it('a switch inside a part that was cut again: its other pieces go as the whole session masked them, and the parts after it as they are', async () => {
    // Each password is masked only in a text that names one somewhere, which the last line does,
    // and its mask is longer: a part of three commands is cut again in two.
    const command = (i: number) =>
      `Ran valkey-cli -h cache-${i} -a ${['Zx', String(i), 'qLm'].join('')} ping\n`;
    const commands = Array.from({ length: 9 }, (_, i) => command(i));
    const text = `${commands.join('')}The password rotation is due on Friday.\n${lines(0, 2)}`;
    const three = encoder.encode(commands.slice(0, 3).join('')).length;
    const asIs = splitSession(encoder.encode(text), three).map((part) => decoder.decode(part));
    expect(asIs[0]).toBe(commands.slice(0, 3).join(''));
    const run = async (switchAt: number) => {
      let answers = 0;
      const fake = server(three, () => {
        answers += 1;
        return answers <= switchAt + 1 ? SAME : 'rules-of-the-next-deploy';
      });
      const outcome = await uploadSession({
        bytes: encoder.encode(text),
        post: fake.post,
        mask: ours(),
      });
      if ('whole' in outcome) throw new Error('the session was not sent in parts');
      expect(outcome).toMatchObject({ refused: [], notSent: 0 });
      expect(outcome.stored).toHaveLength(outcome.parts);
      return { ...fake, outcome };
    };
    const whole = await run(Number.POSITIVE_INFINITY);
    const [one, two] = whole.sent as [string, string];
    const first = redactInParts(text, [three], RULES).parts[0] as string;
    expect(one + two).toBe(first); // the first part of the session, in two pieces
    // After the first piece: the second goes masked as it was, and no line goes twice.
    const inside = await run(1);
    expect(inside.sent).toEqual([one, two, ...asIs.slice(1)]);
    expect(inside.maskedBy.slice(1)).toEqual([SAME, SAME, ...asIs.map(() => undefined)]);
    // After both pieces: what is as it is starts at the next part.
    const between = await run(2);
    expect(between.sent).toEqual([one, two, ...asIs.slice(1)]);
    for (const { sent, refs } of [inside, between]) {
      expect(refs.map((ref) => ref.split(' ')[0])).toEqual(sent.map((_, i) => `r#part-${i + 1}`));
    }
  });

  it('a post that does not say what a part was masked by: the server stores that part, and from it on the session still goes as it is', async () => {
    const { sent, heard, outcome } = await send(
      deployAfterTheFirstPart(),
      { rules: SAME, parts: older },
      true,
    );
    expect(heard).toEqual(['rules-changed']);
    // Two parts masked first, then the second part again and the rest, as they are.
    expect(sent.slice(2)).toEqual(cutFirst.slice(1));
    expect(outcome.parts).toBe(cutFirst.length);
    expect(outcome.stored).toHaveLength(cutFirst.length);
    expect(outcome.notSent).toBe(0);
  });

  it('a busy answer or a 429, which name no rules, do not count as other rules', async () => {
    const fake = server(cap);
    let turn = 0;
    const post: PostSource = async (content, part) => {
      turn += 1;
      if (part && turn === 3) {
        const error = { code: 'rate_limited', message: 'Slow down' };
        const headers = { 'retry-after': '0' };
        return { error: { error }, response: new Response(null, { status: 429, headers }) };
      }
      return fake.post(content, part);
    };
    const heard: CutFirst[] = [];
    await uploadSession({
      bytes: encoder.encode(session),
      post,
      mask: ours(),
      onCutFirst: (why) => heard.push(why),
    });
    expect(heard).toEqual([]);
    expect(fake.stored().join('')).toBe(serverMasks(session));
  });

  it('the redactor and uploadSession name the same header', () => {
    expect(MASK_RULES_HEADER).toBe(HEADER_OF_THE_REDACTOR);
  });
});

describe('the fingerprint of the rules', () => {
  const sources = new URL('../src/redaction/', import.meta.url);

  it('is the one of the sources beside the redactor, and sourceMask carries it with the mask of a source', async () => {
    const fingerprint = await rulesFingerprint();
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprint).toBe(await rulesFingerprintOf(sources));
    const own = await sourceMask();
    expect(own.rules).toBe(fingerprint);
    const text = `${filler(3)}export DB_PASSWORD="${['Zx9q', 'Lm27', 'vTrb'].join('')}"\n${filler(3)}`;
    expect(own.parts(text, [40, 200])).toEqual(redactInParts(text, [40, 200], RULES).parts);
    expect(own.parts(text, []).join('')).toBe(serverMasks(text));
  });

  it('is another one after any change to any source of the redactor, and the same for the same sources', async () => {
    const copy = mkdtempSync(join(tmpdir(), 'rules-'));
    try {
      cpSync(sources, copy, { recursive: true });
      const folder = pathToFileURL(`${copy}/`);
      const before = await rulesFingerprintOf(folder);
      expect(before).toBe(await rulesFingerprintOf(sources));
      const seen = new Set([before]);
      // Each file longer, and each with one letter changed for another: its name and its length stay.
      const names = readdirSync(copy).filter((name) => /\.(ts|json)$/.test(name));
      expect(names.length).toBeGreaterThan(8);
      for (const name of names) {
        const path = join(copy, name);
        const text = readFileSync(path, 'utf8');
        for (const changed of [`${text} `, text.replace('e', 'a')]) {
          expect(changed).not.toBe(text);
          writeFileSync(path, changed);
          seen.add(await rulesFingerprintOf(folder));
        }
        writeFileSync(path, text);
      }
      writeFileSync(join(copy, 'more.ts'), '');
      seen.add(await rulesFingerprintOf(folder));
      rmSync(join(copy, 'more.ts'));
      expect(await rulesFingerprintOf(folder)).toBe(before);
      expect(seen.size).toBe(2 + 2 * names.length);
      // What is no source of the redactor does not count: the script that translated the rules.
      writeFileSync(join(copy, 'translate-gitleaks.py'), '# changed\n');
      expect(await rulesFingerprintOf(folder)).toBe(before);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});

// The third security review: the fingerprint was read from disk at the first long capture, after the
// rules were loaded, so a checkout updated in between named rules the process does not mask by. The
// built package has the same test in package.test.ts. Each case is a process of its own: when a file
// was written is held against when the process started.
describe('the fingerprint is of the rules that are loaded, also when the checkout changes under them', () => {
  const inProcess = (script: string) => {
    const copy = mkdtempSync(join(tmpdir(), 'rules-loaded-'));
    try {
      cpSync(new URL('../src/redaction/', import.meta.url), copy, { recursive: true });
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', script, copy],
        { encoding: 'utf8' },
      );
      expect(status, stderr).toBe(0);
      return JSON.parse(stdout) as Record<string, string>;
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  };
  const start = `
    import { appendFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { pathToFileURL } from 'node:url';
    const folder = process.argv[1];
    const load = () => import(pathToFileURL(join(folder, 'index.ts')).href);
    const update = () => appendFileSync(join(folder, 'tool-output.ts'), '// another rule\\n');
    const asked = (redactor) => redactor.sourceMask().then(({ rules }) => rules, () => 'none');
  `;

  it('names the rules it loaded when a file changes before it is first asked', async () => {
    const out = inProcess(`${start}
      const redactor = await load();
      update();
      const onDisk = await redactor.rulesFingerprintOf(pathToFileURL(folder + '/'));
      console.log(JSON.stringify({ named: await asked(redactor), onDisk }));
    `);
    expect(out.named).toBe(await rulesFingerprint());
    expect(out.onDisk).not.toBe(out.named);
  });

  it('names none when a file was written after the process started: Node may have loaded the one before', () => {
    const out = inProcess(`${start}
      update();
      console.log(JSON.stringify({ named: await asked(await load()) }));
    `);
    expect(out.named).toBe('none');
  });
});

// Finding 2 of the same check: the route reads a part with Blob.text(), which drops a leading byte
// order mark, and the redactor does not read a text behind a mark as it reads the text alone. A
// part was sent as it is after the client asked what the server stores of the text with its mark.
describe('a part that starts with a byte order mark is asked about as the server reads it', () => {
  const MARK = '\uFEFF';
  // Made here, not real: passwords of 12 characters, so each mask is 5 characters longer.
  const pw = (i: number) =>
    `q${'XkLmNpRs'[i % 8]}${((i * 7919) % 90) + 10}Tb${'cdfghjkm'[i % 8]}${(i * 31) % 9}Lp${i % 10}a`;
  const fill = (from: number, count: number) =>
    Array.from(
      { length: count },
      (_, i) => `Line ${from + i}: we looked at how the tunnel reaches the API.\n`,
    );
  const behindMark = pw(999);
  const first = [
    // A file that starts with a mark, as Notepad and PowerShell write one.
    `${MARK}${fill(0, 1)[0]}`,
    ...fill(1, 5),
    '    | Host | User | Password |\n',
    '    |---|---|---|\n',
    ...Array.from({ length: 30 }, (_, i) => `    | web-${i} | deploy | ${pw(i)} |\n`),
    // A second file pasted under it, with its own mark.
    `${MARK}    | web-x | deploy | ${behindMark} |\n`,
  ].join('');
  const rows = Array.from({ length: 14 }, (_, i) => `    | db-${i} | admin | ${pw(100 + i)} |\n`);
  const session = `${first}${rows.join('')}${fill(200, 6).join('')}`;
  // The first part ends right after the row behind the second mark.
  const cap = encoder.encode(first).length;

  it('bites: the whole session masks the password, and the server alone, reading the first part, does not', () => {
    expect(serverMasks(session)).not.toContain(behindMark);
    expect(redactInParts(first, [], RULES).parts[0]).not.toContain(behindMark);
    // As the route reads the part: without its leading mark.
    expect(serverMasks(first.slice(1))).toContain(behindMark);
  });

  it('stores no password in clear that the whole session masks', async () => {
    const { stored } = await capture(session, cap, mask);
    expect(stored.join('')).not.toContain(behindMark);
    for (let i = 0; i < 30; i++) expect(stored.join('')).not.toContain(pw(i));
    // All of it is stored as the whole session is masked, but the mark the route drops.
    expect(stored.join('')).toBe(serverMasks(session).slice(1));
  });

  it('still sends a part behind a mark as it is where the server masks it the same', async () => {
    // Short rows: 24 under their header, which the redactor reads the same behind a mark.
    const table = [
      `${MARK}| Host | User | Password |\n`,
      '|---|---|---|\n',
      ...Array.from({ length: 12 }, (_, i) => `| w${i} | d | ${pw(i)} |\n`),
    ].join('');
    const text = `${table}${fill(0, 12).join('')}`;
    const fits = encoder.encode(table).length;
    expect(encoder.encode(serverMasks(table)).length).toBeGreaterThan(fits);
    const now = await capture(text, fits, mask);
    const before = await capture(text, fits);
    expect(now.sent[0]).toBe(table.slice(1));
    expect(now.stored).toEqual(before.stored);
  });
});

// Found with the review's generator in fix round 3: the first part goes without the session's head
// in front, so it may be as long as the server takes, and main stores one that long.
describe('a first part that fits the cap only without the head in front', () => {
  it('goes as it is where its masks make it longer than the cap and the server alone masks it the same', async () => {
    // A Gemini CLI session: every later part starts with what its first line says of whose it is.
    const head = `${JSON.stringify({ sessionId: 's-1', projectHash: 'p'.repeat(12) })}\n`;
    const logins = Array.from(
      { length: 20 },
      (_, i) => `pw: ${['aB3', String(i), 'xY9k'].join('')}`,
    ).join(' ; ');
    const first = `${head}${logins}\n`;
    const rest = Array.from({ length: 12 }, (_, i) => `{"n":${i},"text":"the tunnel"}\n`);
    const session = `${first}${rest.join('')}`;
    // One message holds the head and the logins; then a message a line.
    const ends = [first, ...rest].map(
      (_, index, all) => encoder.encode(all.slice(0, index + 1).join('')).length,
    );
    const cap = encoder.encode(first).length + 4;
    expect(encoder.encode(first).length).toBeGreaterThan(cap - encoder.encode(head).length);
    expect(encoder.encode(serverMasks(first)).length).toBeGreaterThan(cap);

    const send = async (masks: boolean) => {
      const fake = server(cap);
      const outcome = await uploadSession({
        bytes: encoder.encode(session),
        post: fake.post,
        ends,
        ...(masks ? { mask: ours() } : {}),
      });
      if ('whole' in outcome) throw new Error('the session was not sent in parts');
      return { ...fake, refused: outcome.refused };
    };
    const before = await send(false);
    expect(before.refused).toEqual([]);
    const now = await send(true);
    expect(now.refused).toEqual([]);
    expect(now.sent[0]).toBe(first);
    expect(now.stored()).toEqual(before.stored());
  });

  it('goes masked and whole where it fits masked only without the head in front', async () => {
    // The same kind of session, with a table: its rows are masked only under their header, so the
    // server alone masks a line of them another way and a part cut again would be another part.
    const head = `${JSON.stringify({ sessionId: 's-2', projectHash: 'p'.repeat(40) })}\n`;
    const first = `${head}${'We looked at the tunnel. '.repeat(8)}\n`;
    const rest = Array.from({ length: 12 }, (_, i) => `{"n":${i},"text":"the tunnel"}\n`);
    const session = `${first}${rest.join('')}`;
    const ends = [first, ...rest].map(
      (_, index, all) => encoder.encode(all.slice(0, index + 1).join('')).length,
    );
    const cap = encoder.encode(first).length;
    const asked: string[] = [];
    const fake = server(cap);
    const outcome = await uploadSession({
      bytes: encoder.encode(session),
      post: fake.post,
      ends,
      mask: ours((text, cuts) => {
        asked.push(text);
        return mask(text, cuts);
      }),
    });
    expect(outcome).toMatchObject({ refused: [], notSent: 0 });
    // It is as long as the server takes: it goes as it is masked, and nothing more is asked of it.
    expect(fake.sent[0]).toBe(serverMasks(first));
    expect(asked).toEqual([session]);
  });
});
