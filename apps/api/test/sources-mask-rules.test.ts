import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { log } from '@onebrain/core';
import { createOneBrain, MASK_RULES_HEADER, type Message, toTranscript } from '@useonebrain/sdk';
import { redact, rulesFingerprint } from '@useonebrain/sdk/redaction';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { splitSession } from '../../../packages/sdk/src/upload.ts';
import { getClient, type Io } from '../../cli/src/client.ts';
import capture from '../../cli/src/commands/capture.ts';
import { rest, type Stack, setupKenso, startStack } from './acceptance/helpers.ts';

// DEV-37367, the second security check of pull request #1137. A client that holds a whole session
// masks it before it cuts it in parts, and the server masks every part again by its own rules. A
// client on other rules that masks first can leave what the server alone would mask, so the route
// names the rules it masks by, and a client masks first only when they are its own. Here the real
// route, the real `onebrain capture` and the SDK's capture(), and what is stored read back from
// the rows. A server on other rules, or one from before it named any, is this one behind a proxy
// that changes or drops the header. A client says in the same header which rules it masked a part
// by, and the route refuses a part masked by others: a deploy between two parts of a session is
// the proxy standing for the new server from one post on.

/** Whether the server cannot name its rules, as where its sources were written after it started. */
const server = vi.hoisted(() => ({ isUnnamed: false }));
vi.mock('@onebrain/domain', async (importOriginal) => {
  const domain = await importOriginal<typeof import('@onebrain/domain')>();
  const rulesFingerprint = async () => {
    if (server.isUnnamed) throw new Error('written after this process started');
    return domain.rulesFingerprint();
  };
  return { ...domain, rulesFingerprint };
});

const RULES = { toolOutput: true };
const serverMasks = (text: string) => redact(text, RULES).text;
/** A part as the route reads it: without a leading byte order mark. */
const asRead = (text: string) => (text.startsWith('\uFEFF') ? text.slice(1) : text);

let stack: Stack;
let token: string;
let workspaceId: string;
let home: string;
let own: string;
const proxies: Server[] = [];

beforeAll(async () => {
  stack = await startStack();
  ({ admin: token } = await setupKenso(stack));
  // One caller sends every part here: the limit on writes is another test's.
  (stack.ctx as NonNullable<Stack['ctx']>).env.RATE_LIMIT_WRITES_PER_MINUTE = 0;
  const made = await rest(stack, token).post('folders', { path: 'sessions' });
  expect([201, 409]).toContain(made.status);
  const [workspace] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
  workspaceId = workspace?.id as string;
  home = mkdtempSync(join(tmpdir(), 'onebrain-mask-rules-'));
  own = await rulesFingerprint();
}, 120_000);

afterAll(async () => {
  for (const proxy of proxies) {
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
  }
  await stack?.stop();
}, 120_000);

const setCap = (cap: number) => {
  (stack.ctx as NonNullable<Stack['ctx']>).env.SOURCE_MAX_BYTES = cap;
};

/**
 * The server behind a proxy that names `rules` where the server names its own, or none (null).
 * With `deployAt`, the proxy stands for that other server only from that post of a source on, the
 * posts counted from 1: a deploy. To the route, what a client says it masked a part by is then
 * other rules than its own, as it is to a server that was deployed with new ones.
 */
async function behindProxy(
  rules: string | null,
  deployAt = 1,
): Promise<{ url: string; statuses: number[] }> {
  const statuses: number[] = [];
  let posts = 0;
  const proxy = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const isPost = request.method === 'POST' && (request.url ?? '').endsWith('/sources');
    if (isPost) posts += 1;
    const isOther = !isPost || posts >= deployAt;
    const headers = new Headers();
    for (const name of ['authorization', 'content-type', 'x-onebrain-via']) {
      const value = request.headers[name];
      if (typeof value === 'string') headers.set(name, value);
    }
    const maskedBy = request.headers[MASK_RULES_HEADER.toLowerCase()];
    if (typeof maskedBy === 'string') {
      headers.set(MASK_RULES_HEADER, isOther ? `the-rules-before-${rules}` : maskedBy);
    }
    const answer = await fetch(`${stack.url}${request.url}`, {
      method: request.method ?? 'GET',
      headers,
      ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
    });
    const out: Record<string, string> = {};
    for (const name of ['content-type', 'retry-after']) {
      const value = answer.headers.get(name);
      if (value !== null) out[name] = value;
    }
    const named = answer.headers.get(MASK_RULES_HEADER);
    if (named !== null && !isOther) out[MASK_RULES_HEADER] = named;
    else if (named !== null && rules !== null) out[MASK_RULES_HEADER] = rules;
    if (isPost) statuses.push(answer.status);
    response.writeHead(answer.status, out);
    response.end(Buffer.from(await answer.arrayBuffer()));
  });
  proxies.push(proxy);
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, statuses };
}

/** What the server holds under a ref's parts, whichever post stored it. */
async function heldUnder(ref: string): Promise<string[]> {
  const rows = await stack.adminSql`
    select id from source_items where external_ref like ${`${ref}#part-%`}`;
  return storedOf(rows.map((row) => row.id as string));
}

/** The stored text of these sources, in the order asked, decrypted from their rows. */
async function storedOf(ids: string[]): Promise<string[]> {
  const rows = await stack.adminSql`
    select id, content_enc from source_items where id = any(${ids}::uuid[])`;
  const byId = new Map<string, string>();
  for (const row of rows) {
    byId.set(
      row.id,
      await stack.decrypt(workspaceId, 'source_items.content_enc', row.id, row.content_enc),
    );
  }
  return ids.map((id) => byId.get(id) ?? '<missing>');
}

let files = 0;
/** `onebrain capture <file>` against `url`, and what it stored. */
async function byCommand(text: string, url = stack.url) {
  const file = join(home, `session-${files++}.txt`);
  writeFileSync(file, text);
  let out = '';
  let err = '';
  const env = { ONEBRAIN_URL: url, ONEBRAIN_TOKEN: token, ONEBRAIN_WORKSPACE: 'kenso', HOME: home };
  const io: Io = {
    stdout: (said) => {
      out += said;
    },
    stderr: (said) => {
      err += said;
    },
    readStdin: async () => null,
    env,
    home,
    cwd: home,
    client: (options) => getClient({ ...options, env, home }),
  };
  const ref = `ref-${files}`;
  const code = await capture.run([file, '--folder', 'sessions', '--ref', ref], io);
  return { code, err, ref, stored: await storedOf(out.split('\n').filter(Boolean)) };
}

/** One post of a source; with `maskedBy`, as a client that says which rules it masked it by. */
const post = (content: string, bearer: string | null, maskedBy?: string, ref?: string) => {
  const form = new FormData();
  form.append('kind', 'session');
  form.append('folder', 'sessions');
  if (ref) form.append('externalRef', ref);
  form.append('content', new Blob([content], { type: 'text/plain' }), 'session.txt');
  return fetch(`${stack.url}/v1/workspaces/kenso/sources`, {
    method: 'POST',
    headers: {
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      ...(maskedBy ? { [MASK_RULES_HEADER]: maskedBy } : {}),
    },
    body: form,
  });
};

const notes = (from: number, count: number) =>
  Array.from(
    { length: count },
    (_, i) => `Line ${from + i}: we looked at how the tunnel reaches the API.\n`,
  ).join('');
// Made here, not real.
const password = ['Zx9q', 'Lm27', 'vTrb'].join('');
/** A table of logins: the rule knows a password by the header of its column, lines above it. */
const head = `${notes(0, 4)}| Host | User | Password |\n|---|---|---|\n`;
const table = `${head}| web-1 | deploy | ${password} |\n| web-2 | deploy | ${password}2 |\n\n${notes(4, 4)}`;
/** The cap that cuts the table right under its header. */
const underHeader = Buffer.byteLength(head) + 1;

describe('POST sources names the rules the server masks by', () => {
  it('to a signed-in caller with every answer, a refusal too, and to no one else', async () => {
    setCap(2_000);
    const stored = await post('Call with Acme about the renewal', token);
    expect(stored.status).toBe(201);
    expect(stored.headers.get(MASK_RULES_HEADER)).toBe(own);
    expect(own).toMatch(/^[0-9a-f]{64}$/);
    // The answer a client reads it from: the one that says the largest source.
    const tooLarge = await post(notes(0, 60), token);
    expect(tooLarge.status).toBe(413);
    expect(((await tooLarge.json()) as { error: { code: string } }).error.code).toBe(
      'source_too_large',
    );
    expect(tooLarge.headers.get(MASK_RULES_HEADER)).toBe(own);
    // And the one a probe of blanks gets, where the request body limit hid the size.
    const blank = await post('   ', token);
    expect(blank.status).toBe(400);
    expect(blank.headers.get(MASK_RULES_HEADER)).toBe(own);

    const nobody = await post('Call with Acme about the renewal', null);
    expect(nobody.status).toBe(401);
    expect(nobody.headers.has(MASK_RULES_HEADER)).toBe(false);
    const wrong = await post('Call with Acme about the renewal', 'not-a-token');
    expect(wrong.status).toBe(401);
    expect(wrong.headers.has(MASK_RULES_HEADER)).toBe(false);
  }, 120_000);

  it('refuses a part that says it was masked by other rules, and stores nothing of it; one masked by its own rules is stored', async () => {
    setCap(2_000);
    const other = await post(
      'A part an older client masked: [redacted:email].payload.signature',
      token,
      'the-rules-of-last-month',
      'masked-by#part-1',
    );
    expect(other.status).toBe(409);
    expect(((await other.json()) as { error: { code: string } }).error.code).toBe('conflict');
    // The answer names the rules the client is to compare with its own.
    expect(other.headers.get(MASK_RULES_HEADER)).toBe(own);
    expect(await heldUnder('masked-by')).toEqual([]);

    const same = await post(
      'A part masked by the rules of this server',
      token,
      own,
      'masked-by#part-2',
    );
    expect(same.status).toBe(201);
    expect(await heldUnder('masked-by')).toEqual(['A part masked by the rules of this server']);
  }, 120_000);

  it('answers a key that may not store with the same 403 whatever rules a part says: the refusal comes after the scope', async () => {
    setCap(2_000);
    const admin = rest(stack, token);
    const agent = await admin.post('agents', { name: 'reads-only', owner: 'admin@test' });
    expect(agent.status).toBe(201);
    const made = await admin.post(`agents/${agent.body.id}/keys`, { scopes: ['read'] });
    expect(made.status).toBe(201);
    const { key } = made.body;
    const answers = await Promise.all(
      [undefined, own, 'the-rules-of-last-month'].map(async (maskedBy) => {
        const answer = await post('A part of a session', key, maskedBy);
        return { status: answer.status, body: await answer.json() };
      }),
    );
    expect(answers[0]).toMatchObject({
      status: 403,
      body: { error: { code: 'insufficient_scope' } },
    });
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
  }, 120_000);

  it('where it cannot name them: says so in the log once, names none, stores a source all the same, and refuses one a client masked', async () => {
    setCap(2_000);
    const warned = vi.spyOn(log, 'warn');
    server.isUnnamed = true;
    try {
      const stored = await post('A session while the rules have no name', token);
      expect(stored.status).toBe(201);
      expect(stored.headers.has(MASK_RULES_HEADER)).toBe(false);
      const masked = await post('A part of it a client masked', token, own, 'unnamed#part-1');
      expect(masked.status).toBe(409);
      expect(await heldUnder('unnamed')).toEqual([]);
      const said = warned.mock.calls.filter(([line]) => line.includes('masking rules'));
      expect(said).toEqual([
        [expect.any(String), { reason: 'written after this process started' }],
      ]);
    } finally {
      server.isUnnamed = false;
      warned.mockRestore();
    }
  }, 120_000);
});

describe('a session over the cap, captured by the real command against the real route', () => {
  it('same rules: masked whole first, stored as the whole session is masked, and nothing said', async () => {
    setCap(underHeader);
    const { code, err, stored } = await byCommand(table);
    expect(code).toBe(0);
    expect(err).not.toContain('cut before it is masked');
    expect(stored.length).toBeGreaterThan(1);
    expect(stored.join('')).toBe(serverMasks(table));
    expect(stored.join('')).not.toContain(password);
  }, 120_000);

  it.each([
    ['on other rules than the command', 'the-rules-of-another-deploy'],
    ['that names no rules, as one from before it did', null],
  ])(
    'a server %s: cut first, each part stored as the server alone masks it, and one line says so',
    async (_name, rules) => {
      // Lines of its own, so that no part is one the test above stored.
      const own = (text: string) => text.replaceAll('Line', `Line ${rules ?? 'none'}`);
      const session = own(table);
      const cap = Buffer.byteLength(own(head)) + 1;
      setCap(cap);
      const { code, err, stored } = await byCommand(session, (await behindProxy(rules)).url);
      expect(code).toBe(0);
      const said = err.split('\n').filter((line) => line.includes('cut before it is masked'));
      expect(said).toHaveLength(1);
      expect(err).toContain('the server masks by other rules than this onebrain');
      // As every command before stored it: each part as the server alone masks it, so the part
      // under the header keeps the table's rows.
      const cutFirst = splitSession(new TextEncoder().encode(session), cap).map((part) =>
        new TextDecoder().decode(part),
      );
      expect(stored).toEqual(cutFirst.map(serverMasks));
      expect(stored.join('')).toContain(password);
    },
    120_000,
  );

  it('a deploy with other rules between two parts: the part masked by the old rules is refused and never stored, and from it on the session is stored as the new server alone masks it', async () => {
    const own = (text: string) => text.replaceAll('Line', 'Line deploy');
    // Three posts of the old server (the whole session, which says the cap, and two parts), then
    // the new one.
    const session = own(`${notes(0, 8)}${table}`);
    const cap = Buffer.byteLength(own(notes(0, 8)));
    setCap(cap);
    const cutFirst = splitSession(new TextEncoder().encode(session), cap).map((part) =>
      new TextDecoder().decode(part),
    );
    expect(cutFirst.length).toBeGreaterThan(2);
    const proxy = await behindProxy('the-rules-of-the-next-deploy', 4);
    const { code, err, ref, stored } = await byCommand(session, proxy.url);
    expect(code).toBe(0);
    expect(err).toContain("the server's masking rules changed while the parts went");
    // The whole session, two parts the old server stored, the part the new one refused, and then
    // that part and the ones after it as they are.
    expect(proxy.statuses.slice(0, 4)).toEqual([413, 201, 201, 409]);
    expect(proxy.statuses.slice(4).every((status) => status === 200 || status === 201)).toBe(true);
    expect(proxy.statuses).toHaveLength(4 + cutFirst.length - 2);
    // The command names each part once: two of the session masked whole, as the old server took
    // them, and the others as the new server alone masks them.
    const whole = serverMasks(session);
    expect(whole.startsWith(stored.slice(0, 2).join(''))).toBe(true);
    expect(stored.slice(2)).toEqual(cutFirst.slice(2).map(serverMasks));
    expect(err).toContain(`in ${cutFirst.length} parts: ${cutFirst.length} stored`);
    // And no more is held: no part twice, and none that the old rules masked and then the new.
    expect((await heldUnder(ref)).sort()).toEqual([...stored].sort());
  }, 120_000);

  it('a part behind a byte order mark is stored masked: the command asks about it as the route reads it', async () => {
    // A file that starts with a mark, a table of logins whose last row stands behind a second
    // mark, and the cap right after that row. The route drops the leading mark, and the redactor
    // then reads the part another way than with it.
    const MARK = '\uFEFF';
    const pw = (i: number) =>
      `q${'XkLmNpRs'[i % 8]}${((i * 7919) % 90) + 10}Tb${'cdfghjkm'[i % 8]}${(i * 31) % 9}Lp${i % 10}a`;
    const behindMark = pw(999);
    const first = [
      `${MARK}${notes(0, 6)}`,
      '    | Host | User | Password |\n',
      '    |---|---|---|\n',
      ...Array.from({ length: 30 }, (_, i) => `    | web-${i} | deploy | ${pw(i)} |\n`),
      `${MARK}    | web-x | deploy | ${behindMark} |\n`,
    ].join('');
    const rows = Array.from({ length: 14 }, (_, i) => `    | db-${i} | admin | ${pw(100 + i)} |\n`);
    const session = `${first}${rows.join('')}${notes(200, 6)}`;
    expect(serverMasks(session)).not.toContain(behindMark);
    expect(serverMasks(asRead(first))).toContain(behindMark);
    setCap(Buffer.byteLength(first));
    const { code, stored } = await byCommand(session);
    expect(code).toBe(0);
    expect(stored.join('')).not.toContain(behindMark);
    expect(stored.join('')).toBe(asRead(serverMasks(session)));
  }, 120_000);
});

describe('a conversation over the cap, captured by the SDK against the real route', () => {
  const messages: Message[] = [
    { role: 'user', content: 'The password rotation is due on Friday.' },
    ...Array.from({ length: 8 }, (_, i) => ({
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `Turn ${i} is about the tunnel and how it reaches the API.`,
    })),
    // Its password is masked only in a text that names a password somewhere: the first message.
    { role: 'assistant', content: `Ran valkey-cli -h cache-1 -a ${password} ping` },
  ];

  it('same rules: masked whole first; a server that names none: cut first, with one console.warn', async () => {
    setCap(300);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const brain = createOneBrain({ url: stack.url, apiKey: token, workspace: 'kenso' });
      const same = await brain.capture({ messages, folder: 'sessions', ref: 'sdk-same' });
      const whole = (await storedOf(same.map((source) => source.id))).join('');
      expect(whole).toBe(serverMasks(toTranscript(messages)));
      expect(whole).not.toContain(password);
      expect(warn).not.toHaveBeenCalled();

      const older = createOneBrain({
        url: (await behindProxy(null)).url,
        apiKey: token,
        workspace: 'kenso',
      });
      const said = [...messages, { role: 'user' as const, content: 'And that is all.' }];
      const cut = await older.capture({ messages: said, folder: 'sessions', ref: 'sdk-none' });
      const parts = (await storedOf(cut.map((source) => source.id))).join('');
      // As every version before stored it: the part with the command names no password.
      expect(parts).toContain(password);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain('is cut before it is masked');
    } finally {
      warn.mockRestore();
    }
  }, 120_000);

  it('a deploy with other rules between two parts: the SDK says by which rules it masked a part, the new server refuses it, and from that part on the conversation goes as it is', async () => {
    setCap(300);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // The whole conversation, which says the cap, and one part: then the new server.
      const proxy = await behindProxy('the-rules-of-the-next-deploy', 3);
      const brain = createOneBrain({ url: proxy.url, apiKey: token, workspace: 'kenso' });
      const said = [
        ...messages,
        { role: 'user' as const, content: 'Then the server was deployed.' },
      ];
      const sources = await brain.capture({
        messages: said,
        folder: 'sessions',
        ref: 'sdk-deploy',
      });
      // The first part is one an earlier test stored (200) or new (201).
      expect([proxy.statuses[0], proxy.statuses[2]]).toEqual([413, 409]);
      expect([200, 201]).toContain(proxy.statuses[1]);
      expect(proxy.statuses.slice(3).every((status) => status === 200 || status === 201)).toBe(
        true,
      );
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain("the server's masking rules changed");
      // As the new server alone masks each part: the part with the command names no password.
      expect((await storedOf(sources.map((source) => source.id))).join('')).toContain(password);
    } finally {
      warn.mockRestore();
    }
  }, 120_000);
});
