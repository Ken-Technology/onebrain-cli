import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOneBrain, type Message, OneBrainError, toTranscript } from '../src/index.ts';
import {
  lineEnds,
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
 * can step in first, for a 429.
 */
function server(maxBytes: number, answer?: (posted: Posted) => Answer | null) {
  const posted: Posted[] = [];
  const stored = new Map<string, string>();
  const route = async (sent: Sent): Promise<Answer> => {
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
  return { brain, posted, sent: fake.sent };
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
