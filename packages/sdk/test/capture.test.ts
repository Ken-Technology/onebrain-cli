import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOneBrain, type Message, OneBrainError, toTranscript } from '../src/index.ts';
import { redact, rulesFingerprint } from '../src/redaction/index.ts';
import {
  LARGEST_CAP_BYTES,
  lineEnds,
  MASK_RULES_HEADER,
  type PostSource,
  sendAgainWhileBusy,
  splitSession,
  uploadSession,
} from '../src/upload.ts';
import { type Answer, fakeFetch, type Sent } from './fake-fetch.ts';

const URL_ = 'https://brain.test';
const SOURCES = `POST ${URL_}/v1/workspaces/acme/sources`;
const encoder = new TextEncoder();

type Posted = { text: string; bytes: number; ref: string | null; name: string; form: FormData };

/**
 * POST sources as the server answers it, with a small cap: 413 source_too_large with maxBytes over
 * `maxBytes`, 400 for blank content, and a duplicate (200) for content it stored before. `answer`
 * can step in first, for a 429. Every answer of the route names the rules the server masks by:
 * this package's own, unless `rules` says others, or null for a server from before it named any.
 */
function server(
  maxBytes: number,
  answer?: (posted: Posted) => Answer | null,
  rules?: string | null,
) {
  const posted: Posted[] = [];
  const stored = new Map<string, string>();
  const route = async (sent: Sent): Promise<Answer> => {
    const answered = await answerTo(sent);
    const named = rules === undefined ? await rulesFingerprint() : rules;
    if (named === null || answered.status === 429) return answered;
    return { ...answered, headers: { ...answered.headers, [MASK_RULES_HEADER]: named } };
  };
  const answerTo = async (sent: Sent): Promise<Answer> => {
    const form = sent.form as FormData;
    const file = form.get('content') as File;
    const text = await file.text();
    const one = {
      text,
      bytes: encoder.encode(text).length,
      ref: form.get('externalRef') as string | null,
      name: file.name,
      form,
    };
    posted.push(one);
    const early = answer?.(one);
    if (early) return early;
    if (one.bytes > maxBytes) {
      return {
        status: 413,
        body: {
          error: { code: 'source_too_large', message: 'Too large', sizeBytes: one.bytes, maxBytes },
        },
      };
    }
    if (text.trim() === '')
      return { status: 400, body: { error: { code: 'invalid_request', message: 'empty' } } };
    const duplicate = stored.has(text);
    if (!duplicate) stored.set(text, `s${stored.size + 1}`);
    const id = stored.get(text);
    return {
      status: duplicate ? 200 : 201,
      body: {
        id,
        kind: 'session',
        folder: null,
        visibility: 'workspace',
        contentHash: `h-${id}`,
        duplicate,
        createdAt: 'x',
      },
    };
  };
  const fake = fakeFetch({ [SOURCES]: route });
  const brain = createOneBrain({ url: URL_, apiKey: 'ob_k', workspace: 'acme', fetch: fake.fetch });
  return { brain, posted, sent: fake.sent, fetch: fake.fetch };
}

const conversation = (turns: number): Message[] =>
  Array.from({ length: turns }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `Turn ${i} says café\nand a second line\nuser: quoted in turn ${i}`,
  }));

describe('capture', () => {
  it('stores the conversation as one session source with its ref, folder and time', async () => {
    const { brain, posted } = server(10_000);
    const messages: Message[] = [
      { role: 'user', content: 'When does Acme renew?' },
      { role: 'assistant', content: 'In April.' },
    ];
    const sources = await brain.capture({
      messages,
      ref: 'sess-1#turn-1',
      client: 'eve',
      folder: 'sessions',
      occurredAt: new Date('2026-11-20T10:00:00Z'),
    });
    expect(sources).toMatchObject([{ id: 's1', duplicate: false }]);
    expect(posted).toHaveLength(1);
    const form = posted[0]?.form as FormData;
    expect(form.get('kind')).toBe('session');
    expect(form.get('folder')).toBe('sessions');
    expect(form.get('visibility')).toBeNull();
    expect(form.get('externalRef')).toBe('eve:sess-1#turn-1');
    expect(form.get('occurredAt')).toBe('2026-11-20T10:00:00.000Z');
    expect(posted[0]?.text).toBe(toTranscript(messages));
  });

  it('leaves the place to the server without folder and private, sends private as visibility, and refuses both', async () => {
    const { brain, posted, sent } = server(10_000);
    await brain.capture({ messages: [{ role: 'user', content: 'a' }] });
    expect(posted[0]?.form.get('folder')).toBeNull();
    expect(posted[0]?.form.get('visibility')).toBeNull();
    expect(posted[0]?.form.get('externalRef')).toBeNull();
    expect(typeof posted[0]?.form.get('occurredAt')).toBe('string');
    await brain.capture({ messages: [{ role: 'user', content: 'b' }], private: true, ref: 'r' });
    expect(posted[1]?.form.get('visibility')).toBe('private');
    expect(posted[1]?.form.get('externalRef')).toBe('r');
    await expect(
      brain.capture({ messages: [{ role: 'user', content: 'c' }], private: true, folder: 'x' }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      brain.capture({ messages: [{ role: 'system', content: 'only this' }] }),
    ).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect(sent).toHaveLength(2);
  });

  it('takes a duplicate as a success', async () => {
    const { brain } = server(10_000);
    const messages: Message[] = [{ role: 'user', content: 'same' }];
    await brain.capture({ messages });
    await expect(brain.capture({ messages })).resolves.toMatchObject([
      { id: 's1', duplicate: true },
    ]);
  });

  it('throws what the server refused the whole capture with', async () => {
    const fake = fakeFetch({
      [SOURCES]: () => ({
        status: 403,
        body: { error: { code: 'forbidden', message: 'No private sources for a workspace agent' } },
      }),
    });
    const brain = createOneBrain({
      url: URL_,
      apiKey: 'ob_k',
      workspace: 'acme',
      fetch: fake.fetch,
    });
    const error = await brain
      .capture({ messages: [{ role: 'user', content: 'secret words' }] })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OneBrainError);
    expect(error).toMatchObject({ code: 'forbidden', status: 403 });
    expect((error as Error).message).not.toContain('secret words');
  });

  it('splits a conversation over the cap between messages, never inside one, with refs <ref>#part-<n>', async () => {
    const messages = conversation(12);
    const transcript = toTranscript(messages);
    const { brain, posted } = server(300);
    const sources = await brain.capture({
      messages,
      ref: 'sess-2',
      client: 'ai-sdk',
      folder: 'sessions',
    });
    const [whole, ...parts] = posted;
    expect(whole?.text).toBe(transcript);
    expect(whole?.ref).toBe('ai-sdk:sess-2');
    expect(parts.length).toBeGreaterThan(2);
    expect(sources.map((one) => one.id)).toEqual(parts.map((_, i) => `s${i + 1}`));
    expect(parts.map((part) => part.text).join('')).toBe(transcript);
    const perMessage = messages.map((message) => toTranscript([message]));
    for (const [index, part] of parts.entries()) {
      expect(part.bytes).toBeLessThanOrEqual(300);
      expect(part.ref).toBe(`ai-sdk:sess-2#part-${index + 1}`);
      expect(part.name).toBe(`session part ${index + 1} of ${parts.length}.txt`);
      expect(part.form.get('folder')).toBe('sessions');
      expect(part.form.get('occurredAt')).toBe(whole?.form.get('occurredAt'));
      // Each part is whole messages, in order.
      let rest = part.text;
      while (rest !== '') {
        const next = perMessage.find((one) => rest.startsWith(one));
        expect(next, `part ${index + 1} cuts a message`).toBeDefined();
        rest = rest.slice((next as string).length);
      }
    }
  });

  it('masks a conversation sent in parts whole, before it is cut: no part keeps what the whole gives away (DEV-37367)', async () => {
    // The rule that reads `-a <password>` of this command runs only on a text that names a
    // password somewhere: the first message does, the part with the command does not.
    const password = ['Zx9q', 'Lm27', 'vTrb'].join('');
    const messages: Message[] = [
      { role: 'user', content: 'The password rotation is due on Friday.' },
      ...conversation(8),
      { role: 'assistant', content: `Ran valkey-cli -h cache-1 -a ${password} ping` },
      ...conversation(4),
    ];
    const transcript = toTranscript(messages);
    const masked = redact(transcript, { toolOutput: true }).text;
    expect(masked).not.toContain(password);
    const { brain, posted } = server(300);
    await brain.capture({ messages, ref: 'sess-3' });
    const [whole, ...parts] = posted;
    expect(whole?.text).toBe(transcript); // refused for its size: nothing of it is stored
    expect(parts.length).toBeGreaterThan(3);
    expect(parts.map((part) => part.text).join('')).toBe(masked);
    const withCommand = parts.find((part) => part.text.includes('valkey-cli'));
    expect(withCommand?.text).toContain('-a [redacted:secret] ping');
    // By itself, as the server masks it, that part would have kept the password.
    const alone = splitSession(encoder.encode(transcript), 300)
      .map((part) => new TextDecoder().decode(part))
      .find((part) => part.includes('valkey-cli'));
    expect(redact(alone ?? '', { toolOutput: true }).text).toContain(password);
  });

  it('cuts a part that its masks made longer than the cap between messages too, never inside one', async () => {
    // The password of this command is masked only in a text that names a password somewhere: the
    // last message does. Its mask is longer than it, so three messages that fit a part as they
    // are no longer fit it masked, and by itself the server would mask none of them. Two of them
    // and the first line of the third would fit.
    const password = (i: number) => ['Zx9', 'qL', String(i)].join('');
    const messages: Message[] = [
      ...Array.from({ length: 9 }, (_, i) => ({
        role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
        content: `Turn ${i}\nRan valkey-cli -h cache-1 -a ${password(i)} ping\nand that is all of turn ${i}`,
      })),
      { role: 'user', content: 'The password rotation is due on Friday.' },
    ];
    const transcript = toTranscript(messages);
    const whole = redact(transcript, { toolOutput: true }).text;
    // Each message as the whole conversation masks it.
    const perMessage = messages.map((message) => {
      const alone = toTranscript([message]);
      return alone.replace(/-a \S+ ping/, '-a [redacted:secret] ping');
    });
    expect(perMessage.join('')).toBe(whole);
    const cap = encoder.encode(toTranscript(messages.slice(0, 3))).length;
    expect(encoder.encode(perMessage.slice(0, 3).join('')).length).toBeGreaterThan(cap);
    expect(encoder.encode(`${perMessage[0]}${perMessage[1]}user: Turn 2\n`).length).toBeLessThan(
      cap,
    );

    const { brain, posted } = server(cap);
    await brain.capture({ messages, ref: 'sess-4' });
    const parts = posted.slice(1);
    expect(parts.map((part) => part.text).join('')).toBe(whole);
    expect(parts.length).toBeGreaterThan(3);
    for (const [index, part] of parts.entries()) {
      expect(part.bytes).toBeLessThanOrEqual(cap);
      let rest = part.text;
      while (rest !== '') {
        const next = perMessage.find((one) => rest.startsWith(one));
        expect(next, `part ${index + 1} cuts a message`).toBeDefined();
        rest = rest.slice((next as string).length);
      }
    }
  });

  it('sends a part as it is when only its masks make it longer than the cap and the server finds them alone', async () => {
    // A mask of an address is longer than a short address. The server measures what it is sent,
    // so the masked part is over the cap, and the part as it is, which the server stores from an
    // older client, is not. It masks these addresses by itself.
    const messages: Message[] = Array.from({ length: 9 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Turn ${i}\nwrite to a@b.co and to c@b.co about it\nand that is all of turn ${i}`,
    }));
    const cap = encoder.encode(toTranscript(messages.slice(0, 3))).length;
    const { brain, posted } = server(cap);
    await brain.capture({ messages, ref: 'sess-5' });
    const parts = posted.slice(1).map((part) => part.text);
    const masked = (some: Message[]) => redact(toTranscript(some), { toolOutput: true }).text;
    // The first part, three messages, goes as it is: masked it is over the cap. The others, two
    // messages each, fit masked.
    expect(encoder.encode(masked(messages.slice(0, 3))).length).toBeGreaterThan(cap);
    expect(parts[0]).toBe(toTranscript(messages.slice(0, 3)));
    expect(parts.slice(1)).toEqual([3, 5, 7].map((from) => masked(messages.slice(from, from + 2))));
    expect(parts.map((part) => redact(part, { toolOutput: true }).text).join('')).toBe(
      redact(toTranscript(messages), { toolOutput: true }).text,
    );
  });

  it.each([
    ['masks by other rules than this package', 'the-rules-of-another-deploy'],
    ['names no rules, as one from before DEV-37367', null],
  ])(
    'cuts a conversation first, as before, for a server that %s, and says so once with console.warn',
    async (_name, rules) => {
      const password = ['Zx9q', 'Lm27', 'vTrb'].join('');
      const messages: Message[] = [
        { role: 'user', content: 'The password rotation is due on Friday.' },
        ...conversation(8),
        { role: 'assistant', content: `Ran valkey-cli -h cache-1 -a ${password} ping` },
      ];
      const transcript = toTranscript(messages);
      // A copy of the package of its own: what it said before is its own.
      vi.resetModules();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const fresh = await import('../src/index.ts');
        const { posted, fetch } = server(300, undefined, rules);
        const brain = fresh.createOneBrain({ url: URL_, apiKey: 'ob_k', workspace: 'acme', fetch });
        await brain.capture({ messages, ref: 'sess-6' });
        // The parts every version before sent, nothing masked here: the server reads each as it is.
        const parts = posted.slice(1).map((part) => part.text);
        expect(parts.length).toBeGreaterThan(2);
        expect(parts.join('')).toBe(transcript);
        expect(transcript).toContain(password);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]?.[0]).toContain('masks by other rules than this version');
        await brain.capture({ messages: [...messages, ...conversation(2)], ref: 'sess-7' });
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
        vi.resetModules();
      }
    },
  );

  it('says once, with console.warn, that a conversation is cut before it is masked where the redactor cannot load', async () => {
    // As in a Worker or an edge function: the redactor reads its rules with node:fs.
    vi.resetModules();
    vi.doMock('@useonebrain/sdk/redaction', () => {
      throw new Error('No such built-in module: node:fs');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fresh = await import('../src/index.ts');
      const route = async (sent: Sent): Promise<Answer> => {
        const text = await ((sent.form as FormData).get('content') as File).text();
        const error = { code: 'source_too_large', message: 'Too large', maxBytes: 300 };
        return encoder.encode(text).length > 300
          ? { status: 413, body: { error } }
          : { status: 201, body: { id: 's', kind: 'session', duplicate: false } };
      };
      const fake = fakeFetch({ [SOURCES]: route });
      const brain = fresh.createOneBrain({
        url: URL_,
        apiKey: 'ob_k',
        workspace: 'acme',
        fetch: fake.fetch,
      });
      // A conversation that fits is sent whole: nothing to say.
      await brain.capture({ messages: conversation(2), ref: 'fits' });
      expect(warn).not.toHaveBeenCalled();
      const stored = await brain.capture({ messages: conversation(12), ref: 'long-1' });
      expect(stored.length).toBeGreaterThan(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain('is cut before it is masked');
      await brain.capture({ messages: conversation(14), ref: 'long-2' });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      vi.doUnmock('@useonebrain/sdk/redaction');
      vi.resetModules();
    }
  });

  it('refuses a message of several lines over the cap whole, as before: no piece of it is stored', async () => {
    const long = { role: 'tool' as const, content: Array(12).fill('zebra '.repeat(8)).join('\n') };
    const messages = [...conversation(2), long, ...conversation(2)];
    const { brain, posted } = server(300);
    const error = await brain.capture({ messages, ref: 'r' }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'source_too_large', status: 413 });
    const parts = posted.slice(1);
    expect(parts.map((part) => part.ref)).toEqual(['r#part-1', 'r#part-2', 'r#part-3']);
    expect(parts[1]?.text).toBe(toTranscript([long]));
    expect(parts.filter((part) => part.bytes <= 300 && part.text.includes('zebra'))).toEqual([]);
  });

  it('sends the rest when one part is refused, then throws that refusal', async () => {
    const long = { role: 'tool' as const, content: 'zebra '.repeat(80) };
    const messages = [...conversation(2), long, ...conversation(2)];
    const { brain, posted } = server(300);
    const error = await brain.capture({ messages, ref: 'r' }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: 'source_too_large',
      status: 413,
      details: { maxBytes: 300 },
    });
    expect((error as Error).message).not.toContain('zebra');
    expect(posted.slice(1).map((part) => part.ref)).toEqual(['r#part-1', 'r#part-2', 'r#part-3']);
  });

  it('waits for Retry-After once on a 429, and throws the second', async () => {
    let limited = 0;
    const tooMany = (seconds: string): Answer => ({
      status: 429,
      body: { error: { code: 'too_many_requests', message: 'Slow down' } },
      headers: { 'Retry-After': seconds },
    });
    // The second part's first try is limited, its second is not; the third part's is.
    const { brain, posted } = server(300, (one) =>
      /#part-[23]$/.test(one.ref ?? '') && limited++ !== 1 ? tooMany('0') : null,
    );
    const error = await brain
      .capture({ messages: conversation(12), ref: 'r' })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'too_many_requests', status: 429, retryAfter: 0 });
    expect(posted.slice(1).map((part) => part.ref)).toEqual([
      'r#part-1',
      'r#part-2',
      'r#part-2',
      'r#part-3',
    ]);
  });
});

describe('capture when the server is busy', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 503 busy, as the server sends it: Retry-After in the header and the body, or neither. */
  const busy = (seconds?: string): Answer =>
    seconds === undefined
      ? { status: 503, body: { error: { code: 'busy', message: 'Busy' } } }
      : {
          status: 503,
          body: { error: { code: 'busy', message: 'Busy', retryAfterSeconds: Number(seconds) } },
          headers: { 'Retry-After': seconds },
        };
  /** Lets the fake fetch and the SDK run until `done` holds: they wait on no timer. */
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 1_000 && !done(); i++)
      await new Promise((resolve) => setImmediate(resolve));
    expect(done()).toBe(true);
  };

  it('sends the whole session again after a 503 busy, up to 3 times, after Retry-After', async () => {
    let tries = 0;
    const { brain, posted } = server(10_000, () => (tries++ < 3 ? busy('0') : null));
    await expect(brain.capture({ messages: conversation(2), ref: 'r' })).resolves.toMatchObject([
      { id: 's1', duplicate: false },
    ]);
    expect(posted.map((one) => one.ref)).toEqual(['r', 'r', 'r', 'r']);
  });

  it('throws the fourth busy: three retries at most', async () => {
    const { brain, posted } = server(10_000, () => busy('0'));
    const error = await brain
      .capture({ messages: conversation(2), ref: 'r' })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'busy', status: 503, retryAfter: 0 });
    expect(posted).toHaveLength(4);
  });

  it('sends a part again after a busy, and the parts after it', async () => {
    let limited = 0;
    const { brain, posted } = server(300, (one) =>
      one.ref === 'r#part-2' && limited++ < 2 ? busy('0') : null,
    );
    const sources = await brain.capture({ messages: conversation(12), ref: 'r' });
    const refs = posted.slice(1).map((part) => part.ref);
    expect(refs.slice(0, 4)).toEqual(['r#part-1', 'r#part-2', 'r#part-2', 'r#part-2']);
    expect(sources).toHaveLength(refs.length - 2);
  });

  it('stops at a part still busy after its retries: the parts after it are not sent (DEV-17725)', async () => {
    const reply = (status: number, body: object) => ({
      ...(status < 400 ? { data: body } : { error: body }),
      response: Response.json(body, { status, headers: { 'Retry-After': '0' } }),
    });
    const posts: (number | 'whole')[] = [];
    const heard: string[] = [];
    // 5 parts of 2 lines each; the second part is busy every time.
    const post = (async (_content, part) => {
      posts.push(part?.n ?? 'whole');
      if (!part) {
        const error = { code: 'source_too_large', message: 'Too large', maxBytes: 4 };
        return reply(413, { error });
      }
      if (part.n === 2) return reply(503, { error: { code: 'busy', message: 'Busy' } });
      return reply(201, { id: `s${part.n}`, duplicate: false });
    }) as PostSource;
    const outcome = await uploadSession({
      bytes: encoder.encode('a\n'.repeat(10)),
      post,
      onPart: (one) => heard.push(`${one.part.n}:${Object.keys(one).at(-1)}`),
    });
    expect(posts).toEqual(['whole', 1, 2, 2, 2, 2]);
    expect(heard).toEqual(['1:stored', '2:refused']);
    expect(outcome).toMatchObject({
      parts: 5,
      stored: [{ id: 's1' }],
      refused: [{ part: { n: 2, of: 5 }, error: { code: 'busy', status: 503 } }],
      rateLimited: null,
      notSent: 3,
    });
  });

  it('answers a size probe still busy after its retries as the whole, not as payload_too_large', async () => {
    const reply = (status: number, body: object) => ({
      error: body,
      response: Response.json(body, { status, headers: { 'Retry-After': '0' } }),
    });
    const posts: string[] = [];
    // The whole session is over the request body limit; every blank probe is busy.
    const post = (async (content, part) => {
      const blank = new TextDecoder().decode(content).trim() === '';
      posts.push(part ? `part ${part.n}` : blank ? 'probe' : 'whole');
      if (!blank) return reply(413, { error: { code: 'payload_too_large', message: 'Big' } });
      return reply(503, { error: { code: 'busy', message: 'Busy' } });
    }) as PostSource;
    const outcome = await uploadSession({ bytes: encoder.encode('a\n'.repeat(10)), post });
    expect(posts).toEqual(['whole', 'probe', 'probe', 'probe', 'probe']);
    expect('whole' in outcome && outcome.whole.response.status).toBe(503);
    expect('whole' in outcome && outcome.whole.error).toMatchObject({ error: { code: 'busy' } });
  });

  it('answers a size probe refused for another reason, a 429 or a 500, as the whole, not as payload_too_large', async () => {
    for (const [status, code] of [
      [429, 'too_many_requests'],
      [500, 'internal'],
    ] as const) {
      const posts: string[] = [];
      // The whole session is over the request body limit; the blank probe is refused.
      const post = (async (content) => {
        const blank = new TextDecoder().decode(content).trim() === '';
        posts.push(blank ? 'probe' : 'whole');
        const body = blank
          ? { error: { code, message: 'No' } }
          : { error: { code: 'payload_too_large', message: 'Big' } };
        return { error: body, response: Response.json(body, { status: blank ? status : 413 }) };
      }) as PostSource;
      const outcome = await uploadSession({ bytes: encoder.encode('a\n'.repeat(10)), post });
      expect(posts).toEqual(['whole', 'probe']);
      expect('whole' in outcome && outcome.whole.response.status).toBe(status);
      expect('whole' in outcome && outcome.whole.error).toMatchObject({ error: { code } });
    }
  });

  it('sends nothing when its deadline has already passed: a TimeoutError at once (DEV-17725)', async () => {
    let sends = 0;
    const send = async () => {
      sends += 1;
      return { data: { ok: true }, response: Response.json({ ok: true }) };
    };
    await expect(sendAgainWhileBusy(send, { deadline: Date.now() - 1 })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    await expect(sendAgainWhileBusy(send, { deadline: Date.now() })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(sends).toBe(0);
  });

  it("never answers a size probe that was stored (2xx) as the session's outcome: the whole's reply stands (DEV-17725)", async () => {
    const posts: string[] = [];
    const tooLarge = { error: { code: 'payload_too_large', message: 'Big' } };
    const post = (async (content) => {
      const blank = new TextDecoder().decode(content).trim() === '';
      posts.push(blank ? 'probe' : 'whole');
      if (!blank) return { error: tooLarge, response: Response.json(tooLarge, { status: 413 }) };
      const stored = { id: 'blank', duplicate: false };
      return { data: stored, response: Response.json(stored, { status: 201 }) };
    }) as PostSource;
    const outcome = await uploadSession({ bytes: encoder.encode('a\n'.repeat(10)), post });
    expect(posts).toEqual(['whole', 'probe']);
    expect('whole' in outcome && outcome.whole.response.status).toBe(413);
    expect('whole' in outcome && outcome.whole.error).toEqual(tooLarge);
  });

  it('waits Retry-After, at most 10 seconds, and 1 second when the answer has none', async () => {
    // clearTimeout too: the limit on a post's answer, once that starts, is a timer, cleared when
    // the answer is read, so the one timer left is the wait.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let tries = 0;
    const { brain, posted } = server(10_000, () => {
      tries += 1;
      if (tries === 1) return busy('30');
      if (tries === 2) return busy();
      return null;
    });
    const capturing = brain.capture({ messages: conversation(2), ref: 'r' });
    await until(() => vi.getTimerCount() === 1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(posted).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => posted.length === 2 && vi.getTimerCount() === 1);
    await vi.advanceTimersByTimeAsync(999);
    expect(posted).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(capturing).resolves.toHaveLength(1);
    expect(posted).toHaveLength(3);
  });

  it('sends no other 503, nor a 500, again', async () => {
    for (const answer of [
      { status: 503, body: { error: { code: 'unavailable', message: 'Down' } } },
      { status: 503 },
      { status: 500, body: { error: { code: 'internal_error', message: 'Boom' } } },
    ]) {
      const { brain, posted } = server(10_000, () => answer);
      const error = await brain.capture({ messages: conversation(2) }).catch((e: unknown) => e);
      expect(error).toMatchObject({ status: answer.status });
      expect(posted).toHaveLength(1);
    }
  });
});

describe('splitSession', () => {
  const bytes = (text: string) => encoder.encode(text);
  const decode = (parts: Uint8Array[]) => parts.map((part) => new TextDecoder().decode(part));

  it('cuts after line ends by default, packing whole lines up to the cap, the last line with or without its end', () => {
    expect(decode(splitSession(bytes('aa\nbb\ncc\ndd'), 6))).toEqual(['aa\nbb\n', 'cc\ndd']);
    expect(lineEnds(bytes('aa\nbb\n'))).toEqual([3, 6]);
    expect(splitSession(bytes(''), 10)).toEqual([]);
  });

  it('cuts only at the ends it is given, and gives a unit over the cap a part of its own', () => {
    const text = 'user: a\nb\nassistant: c\nuser: dddddddddd\n';
    const ends = [10, 23, text.length];
    expect(decode(splitSession(bytes(text), 14, ends))).toEqual([
      'user: a\nb\n',
      'assistant: c\n',
      'user: dddddddddd\n',
    ]);
    expect(decode(splitSession(bytes(text), 23, ends))).toEqual([
      'user: a\nb\nassistant: c\n',
      'user: dddddddddd\n',
    ]);
    expect(decode(splitSession(bytes(text), 1000, ends))).toEqual([text]);
  });
});

describe('uploadSession of a session no server stores whole (DEV-35560)', () => {
  const MB = 1_000_000;
  const BODY_LIMIT = 16 * 1024 * 1024; // the API's MAX_BODY_BYTES
  /** `size` bytes of 1,000-byte lines, the last one cut short when `size` is no multiple of it. */
  const session = (size: number) => new Uint8Array(Buffer.alloc(size, `${'a'.repeat(999)}\n`));
  /**
   * POST sources as the server answers it, by size alone: over the request body limit 413
   * payload_too_large, which with `unread` Node's fetch never reads (the server closes while the
   * body is still on its way: "fetch failed", EPIPE); over `maxBytes` 413 source_too_large with
   * it; 400 for a probe of spaces. `cut` posts are lost to the network the same way. `refuse`: a
   * status and code it answers every post it reads, before it looks at the size. `closed`: the
   * code Node's fetch gives a post the server closed on.
   */
  const server = (options: {
    maxBytes?: number;
    unread?: boolean;
    cut?: (n: number) => boolean;
    refuse?: [status: number, code: string];
    closed?: string;
  }) => {
    const { maxBytes = LARGEST_CAP_BYTES, unread = false, cut = () => false } = options;
    const { refuse, closed = 'EPIPE' } = options;
    const posts: string[] = [];
    let sent = 0;
    const reply = (status: number, body: object) => ({
      ...(status < 400 ? { data: body } : { error: body }),
      response: Response.json(body, { status, headers: { 'Retry-After': '0' } }),
    });
    const epipe = () =>
      new TypeError('fetch failed', {
        cause: Object.assign(new Error(`write ${closed}`), { code: closed }),
      });
    const post = (async (content, part) => {
      const blank = content[0] === 0x20;
      posts.push(`${part ? `part ${part.n}` : blank ? 'probe' : 'whole'} ${content.length}`);
      sent += content.length;
      if (cut(posts.length)) throw epipe();
      if (content.length > BODY_LIMIT) {
        if (unread) throw epipe();
        return reply(413, { error: { code: 'payload_too_large', message: 'Big' } });
      }
      if (refuse) return reply(refuse[0], { error: { code: refuse[1], message: 'No' } });
      if (content.length > maxBytes) {
        const error = { code: 'source_too_large', message: 'Too large', maxBytes };
        return reply(413, { error });
      }
      if (blank) return reply(400, { error: { code: 'invalid_request', message: 'empty' } });
      return reply(201, { id: `s${part?.n ?? 0}`, duplicate: false });
    }) as PostSource;
    return { post, posts, sent: () => sent };
  };
  const eightAndOne = ['part 1 8000000', 'part 2 1000000'];

  it('asks the cap and sends a 9 MB session once, in parts: half the bytes of sending it whole first', async () => {
    const bytes = session(9 * MB);
    const before = server({});
    await uploadSession({ bytes, post: before.post });
    expect(before.posts).toEqual(['whole 9000000', ...eightAndOne]);

    const asked = vi.fn(async () => LARGEST_CAP_BYTES);
    const after = server({});
    const outcome = await uploadSession({ bytes, post: after.post, cap: asked });
    expect(asked).toHaveBeenCalledTimes(1);
    expect(after.posts).toEqual(eightAndOne);
    expect(outcome).toMatchObject({
      maxBytes: LARGEST_CAP_BYTES,
      parts: 2,
      refused: [],
      notSent: 0,
    });
    expect('stored' in outcome && outcome.stored).toHaveLength(2);
    // The baseline of the same run, counted in bytes: once the session, where it was twice.
    expect(after.sent()).toBe(bytes.length);
    expect(before.sent()).toBe(2 * after.sent());
  });

  it('asks nothing at 8,000,000 bytes, which a server may store whole, and asks one byte over it', async () => {
    const asked = vi.fn(async () => LARGEST_CAP_BYTES);
    const at = server({});
    const whole = await uploadSession({ bytes: session(8 * MB), post: at.post, cap: asked });
    expect(asked).not.toHaveBeenCalled();
    expect(at.posts).toEqual(['whole 8000000']);
    expect('whole' in whole && whole.whole.response.status).toBe(201);

    const over = server({});
    await uploadSession({ bytes: session(8 * MB + 1), post: over.post, cap: asked });
    expect(asked).toHaveBeenCalledTimes(1);
    expect(over.posts).toEqual(['part 1 8000000', 'part 2 1']);
  });

  it('stores a 20 MB and a 40 MB session, which the server refuses unread, in parts under the cap', async () => {
    for (const [size, parts] of [
      [20 * MB, 3],
      [40 * MB, 5],
    ] as const) {
      const fake = server({ unread: true });
      const outcome = await uploadSession({
        bytes: session(size),
        post: fake.post,
        cap: async () => LARGEST_CAP_BYTES,
      });
      expect(fake.posts).toHaveLength(parts);
      expect(fake.posts.every((one) => one.startsWith('part '))).toBe(true);
      expect(fake.sent()).toBe(size);
      expect('stored' in outcome && outcome.stored).toHaveLength(parts);
    }
  });

  it('sends the parts a server with a smaller cap says, and the same parts as when it learns the cap from a refusal', async () => {
    // One line of 3 MB in the middle is over the cap of 2 MB: a part of its own, refused.
    const long = new Uint8Array(
      Buffer.concat([session(3 * MB), session(3 * MB - 1), session(3 * MB + 1)]),
    );
    long[6 * MB - 1] = 0x61;
    for (const bytes of [session(9 * MB), long]) {
      const before = server({ maxBytes: 2 * MB });
      const refused = await uploadSession({ bytes, post: before.post });
      const after = server({ maxBytes: 2 * MB });
      const asked = await uploadSession({ bytes, post: after.post, cap: async () => 2 * MB });
      expect(after.posts.length).toBeGreaterThan(4);
      expect(after.posts).toEqual(before.posts.slice(1));
      expect(asked).toEqual(refused);
    }
  });

  it('sends the whole session first, as before, to a server that says no cap, and reads its refusal as before', async () => {
    const answers = [
      async () => null, // capture/config answered without sourceMaxBytes, or 404
      async () => undefined,
      async () => Promise.reject(new Error('down')),
      async () => 0,
      async () => Number.NaN,
      async () => '8000000' as unknown as number,
    ];
    for (const cap of answers) {
      const fake = server({});
      const outcome = await uploadSession({ bytes: session(9 * MB), post: fake.post, cap });
      expect(fake.posts).toEqual(['whole 9000000', ...eightAndOne]);
      expect('stored' in outcome && outcome.stored).toHaveLength(2);
    }
    // Over the request body limit, with the 413 read: a probe of spaces, half as long, asks for the cap.
    const fake = server({});
    await uploadSession({ bytes: session(20 * MB), post: fake.post });
    expect(fake.posts.slice(0, 2)).toEqual(['whole 20000000', 'probe 10000000']);
    expect(fake.posts.slice(2).map((one) => one.split(' ')[1])).toEqual(['1', '2', '3']);
  });

  it('takes a post over the request body limit that the server closed on as refused for its size: probes, then every part', async () => {
    for (const cap of [undefined, async () => null]) {
      const fake = server({ unread: true });
      const outcome = await uploadSession({ bytes: session(40 * MB), post: fake.post, cap });
      expect(fake.posts.slice(0, 3)).toEqual([
        'whole 40000000',
        'probe 20000000',
        'probe 10000000',
      ]);
      expect(fake.posts.slice(3).map((one) => one.split(' ')[1])).toEqual([
        '1',
        '2',
        '3',
        '4',
        '5',
      ]);
      expect(outcome).toMatchObject({ maxBytes: LARGEST_CAP_BYTES, parts: 5, refused: [] });
      expect('stored' in outcome && outcome.stored).toHaveLength(5);
    }
  });

  it('still throws for a post the network cut that a server would have read: no probe, nothing in parts', async () => {
    // 9 MB and 16 MB are under the request body limit: the server reads them before it answers.
    for (const size of [1 * MB, 9 * MB, 16 * MB]) {
      const fake = server({ cut: () => true });
      await expect(
        uploadSession({ bytes: session(size), post: fake.post, cap: async () => null }),
      ).rejects.toMatchObject({ message: 'fetch failed', cause: { code: 'EPIPE' } });
      expect(fake.posts).toEqual([`whole ${size}`]);
    }
    // A probe under the limit that is cut is the network's too.
    const fake = server({ unread: true, cut: (n) => n === 2 });
    await expect(uploadSession({ bytes: session(20 * MB), post: fake.post })).rejects.toMatchObject(
      {
        cause: { code: 'EPIPE' },
      },
    );
    expect(fake.posts).toEqual(['whole 20000000', 'probe 10000000']);
    // Any other failure of the whole session is thrown as it is, over the limit too.
    const down = (async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    }) as PostSource;
    await expect(uploadSession({ bytes: session(20 * MB), post: down })).rejects.toMatchObject({
      cause: { code: 'ECONNREFUSED' },
    });
    // With the cap known a part is under it: one the network cut throws, and is not sent again.
    const part = server({ cut: (n) => n === 2 });
    await expect(
      uploadSession({
        bytes: session(20 * MB),
        post: part.post,
        cap: async () => LARGEST_CAP_BYTES,
      }),
    ).rejects.toMatchObject({ cause: { code: 'EPIPE' } });
    expect(part.posts).toEqual(['part 1 8000000', 'part 2 8000000']);
  });

  it('knows a post the server closed on by each code fetch gives it', async () => {
    for (const closed of ['EPIPE', 'ECONNRESET', 'UND_ERR_SOCKET']) {
      const fake = server({ unread: true, closed });
      const outcome = await uploadSession({ bytes: session(20 * MB), post: fake.post });
      expect('stored' in outcome && outcome.stored).toHaveLength(3);
    }
  });

  it('answers a refusal of the first part as the session sent whole first was: once, with its reason, and nothing after it', async () => {
    for (const refuse of [
      [429, 'too_many_requests'],
      [503, 'busy'],
      [500, 'internal'],
      [403, 'insufficient_scope'],
      [401, 'unauthorized'],
      [400, 'invalid_request'], // such as a ref that is too long
    ] as [number, string][]) {
      const before = server({ refuse });
      const whole = await uploadSession({ bytes: session(9 * MB), post: before.post });
      const after = server({ refuse });
      const heard = vi.fn();
      const outcome = await uploadSession({
        bytes: session(9 * MB),
        post: after.post,
        cap: async () => LARGEST_CAP_BYTES,
        onPart: heard,
      });
      // As often as the whole was sent: once, and a busy one 3 times more.
      expect(before.posts).toEqual(before.posts.map(() => 'whole 9000000'));
      expect(after.posts).toEqual(before.posts.map(() => 'part 1 8000000'));
      expect(after.posts).toHaveLength(refuse[0] === 503 ? 4 : 1);
      for (const one of [whole, outcome]) {
        expect('whole' in one && one.whole.response.status).toBe(refuse[0]);
        expect('whole' in one && one.whole.error).toEqual({
          error: { code: refuse[1], message: 'No' },
        });
      }
      expect(heard).not.toHaveBeenCalled();
    }
  });

  it('sends the parts after a first one refused for what it holds: too large, or blank', async () => {
    // Its first line is over the cap, and then its first line is blank and the next over the cap.
    const long = new Uint8Array(Buffer.concat([session(9 * MB), session(2 * MB)]));
    long.subarray(0, 9 * MB - 1).fill(0x61);
    const blank = new Uint8Array(Buffer.concat([Buffer.from(' \n'), long]));
    for (const [bytes, refused] of [
      [long, ['source_too_large']],
      [blank, ['invalid_request', 'source_too_large']],
    ] as [Uint8Array, string[]][]) {
      const outcome = await uploadSession({
        bytes,
        post: server({}).post,
        cap: async () => LARGEST_CAP_BYTES,
      });
      expect('refused' in outcome && outcome.refused.map((one) => one.error.code)).toEqual(refused);
      expect('stored' in outcome && outcome.stored).toHaveLength(1);
    }
  });

  it('refuses a line over the request body limit as too large, unread or not, and stores the lines after it', async () => {
    const bytes = new Uint8Array(
      Buffer.concat([session(1 * MB), session(17 * MB), session(1 * MB)]),
    );
    bytes.subarray(1 * MB, 18 * MB - 1).fill(0x61);
    for (const unread of [true, false]) {
      const fake = server({ unread });
      const outcome = await uploadSession({
        bytes,
        post: fake.post,
        cap: async () => LARGEST_CAP_BYTES,
      });
      expect(fake.posts).toEqual(['part 1 1000000', 'part 2 17000000', 'part 3 1000000']);
      expect(outcome).toMatchObject({
        stored: [{ id: 's1' }, { id: 's3' }],
        refused: [{ part: { n: 2, of: 3 }, error: { code: 'payload_too_large', status: 413 } }],
        notSent: 0,
      });
    }
  });

  it('answers why a probe was refused after a post the server closed on, not that the server cannot be reached', async () => {
    for (const refuse of [
      [429, 'too_many_requests'],
      [503, 'busy'],
      [401, 'unauthorized'],
      [500, 'internal'],
    ] as [number, string][]) {
      const fake = server({ unread: true, refuse });
      const outcome = await uploadSession({ bytes: session(20 * MB), post: fake.post });
      expect(fake.posts.slice(0, 2)).toEqual(['whole 20000000', 'probe 10000000']);
      expect('whole' in outcome && outcome.whole.response.status).toBe(refuse[0]);
      expect('whole' in outcome && outcome.whole.error).toMatchObject({
        error: { code: refuse[1] },
      });
    }
  });

  it('sends a session that fits a larger cap whole, once', async () => {
    const fake = server({ maxBytes: 10 * MB });
    const outcome = await uploadSession({
      bytes: session(9 * MB),
      post: fake.post,
      cap: async () => 10 * MB,
    });
    expect(fake.posts).toEqual(['whole 9000000']);
    expect('whole' in outcome && outcome.whole.response.status).toBe(201);
  });
});
