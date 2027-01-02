import { once } from 'node:events';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { cloneRawRequest } from 'hono/request';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createBodyBudget, readBodyFirst } from '../src/gate.ts';
import type { AppEnv } from '../src/routes/shared.ts';

// readBodyFirst reads a small body with its length straight from Node, and any other one through a web
// stream (gate.ts). A route must not see which: each body here is sent both ways, with its length and
// in chunks, over a real socket. What it does with late, large and cut off ones is in read-body.test.
let server: Server;
let url: string;

const hex = (bytes: ArrayBuffer | Uint8Array) => Buffer.from(bytes as Uint8Array).toString('hex');
const READS: Record<string, (c: Context<AppEnv>) => Promise<unknown>> = {
  json: (c) => c.req.json(),
  text: (c) => c.req.text(),
  bytes: async (c) => hex(await c.req.arrayBuffer()),
  form: async (c) => {
    const parts = [...(await c.req.formData()).entries()];
    return Promise.all(
      parts.map(async ([name, part]) =>
        typeof part === 'string'
          ? [name, part]
          : [name, part.name, part.type, hex(await part.arrayBuffer())],
      ),
    );
  },
  parsed: async (c) => Object.keys(await c.req.parseBody()),
  'text, then json': async (c) => [await c.req.text(), await c.req.json()],
  'bytes, then text': async (c) => [hex(await c.req.arrayBuffer()), await c.req.text()],
  // As a library reads that is given the web Request, and not Hono's: it finds every byte there too.
  'the raw request': async (c) => hex(await c.req.raw.arrayBuffer()),
  'the raw request, twice': async (c) => [await c.req.raw.text(), await c.req.raw.text()],
  "the raw request's stream": async (c) => hex(await new Response(c.req.raw.body).arrayBuffer()),
  'a clone of the raw request, then the route': async (c) => [
    hex(await c.req.raw.clone().arrayBuffer()),
    hex(await c.req.arrayBuffer()),
  ],
  'a Request made of the raw one': async (c) => hex(await new Request(c.req.raw).arrayBuffer()),
  'the form of the raw request': async (c) => [...(await c.req.raw.formData()).keys()],
  'the route, then a clone as Hono makes one': async (c) => [
    await c.req.text(),
    await (await cloneRawRequest(c.req)).text(),
  ],
};
/** What the route below was given, when it ran. */
const made: unknown[] = [];

beforeAll(async () => {
  const app = new OpenAPIHono<AppEnv>();
  app.use(
    readBodyFirst({
      maxBytes: 1024 * 1024,
      budget: createBodyBudget(1e9, 1e9),
      tooLarge: (c) => c.text('too large', 413),
      firstBytesMs: 5_000,
    }),
  );
  // A route as the API's are, whose body may leave everything out, as a new key's may: what it then
  // makes has every right. zod-openapi asks the raw request whether a body without a type came.
  const Made = z.object({ scopes: z.array(z.string()).default(['read', 'write', 'remember']) });
  app.openapi(
    createRoute({
      method: 'post',
      path: '/made',
      request: { body: { required: true, content: { 'application/json': { schema: Made } } } },
      responses: { 201: { description: 'What was made' } },
    }),
    (c) => {
      made.push(c.req.valid('json'));
      return c.json(c.req.valid('json'), 201);
    },
  );
  app.all('/:read', async (c) => {
    const read = READS[c.req.param('read')] as (typeof READS)[string];
    return c.json({
      type: c.req.header('content-type') ?? null,
      got: await read(c).catch((error: Error) => ({ threw: error.name })),
    });
  });
  server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as Server;
  if (!server.listening) await once(server, 'listening');
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

const every = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
const form = Buffer.concat([
  Buffer.from('--b\r\nContent-Disposition: form-data; name="path"\r\n\r\na/é.bin\r\n'),
  Buffer.from('--b\r\nContent-Disposition: form-data; name="file"; filename="x.bin"\r\n'),
  Buffer.from('Content-Type: application/octet-stream\r\n\r\n'),
  every,
  Buffer.from('\r\n--b--\r\n'),
]);
const BODIES: [what: string, type: string | undefined, body: Buffer][] = [
  ['JSON', 'application/json', Buffer.from('{"a":"é 👍","b":[1,null]}')],
  ['JSON with a byte order mark', 'application/json', Buffer.from('\ufeff{"a":1}')],
  ['JSON that is cut off', 'application/json; charset=utf-8', Buffer.from('{"a":')],
  ['JSON that is not UTF-8', 'application/json', Buffer.from([0x22, 0xff, 0xfe, 0x22])],
  ['a form with a file of every byte', 'multipart/form-data; boundary=b', form],
  ['a form in the address style', 'application/x-www-form-urlencoded', Buffer.from('a=1&b=%C3%A9')],
  ['bytes of no known kind', undefined, every],
  ['nothing', 'application/json', Buffer.alloc(0)],
];

it.each(BODIES)('a route reads %s as it would from a web stream', async (_, type, body) => {
  const headers = type === undefined ? undefined : { 'Content-Type': type };
  for (const read of Object.keys(READS)) {
    const ask = async (sent: Uint8Array<ArrayBuffer> | ReadableStream) => {
      const answer = await fetch(`${url}/${read}`, {
        method: 'POST',
        headers,
        body: sent,
        duplex: 'half',
      } as RequestInit);
      return [answer.status, await answer.json()];
    };
    const inChunks = new Blob([new Uint8Array(body)]).stream();
    expect(await ask(new Uint8Array(body)), read).toEqual(await ask(inChunks));
  }
});

it('takes a request with neither a length nor chunks as one with an empty body', async () => {
  const answer = await fetch(`${url}/text`, { method: 'DELETE' });
  expect(await answer.json()).toEqual({ type: null, got: '' });
});

/**
 * One request by Node's own client: it sends the headers it is given, one line for each value, and
 * names no type itself. fetch joins a header that is sent twice.
 */
function post(
  path: string,
  headers: Record<string, string | string[]>,
  body: Buffer,
  inChunks: boolean,
): Promise<[status: number | undefined, body: unknown]> {
  return new Promise((resolve, reject) => {
    const sent = request(
      `${url}${path}`,
      {
        method: 'POST',
        headers: {
          ...headers,
          ...(inChunks
            ? { 'Transfer-Encoding': 'chunked' }
            : { 'Content-Length': String(body.byteLength) }),
        },
      },
      (answer) => {
        const parts: Buffer[] = [];
        answer.on('data', (part: Buffer) => parts.push(part));
        answer.on('end', () => {
          const text = Buffer.concat(parts).toString();
          resolve([answer.statusCode, text.startsWith('{') ? JSON.parse(text) : text]);
        });
      },
    );
    sent.on('error', reject).end(body);
  });
}

const wanted = Buffer.from('{"scopes":["read"]}');
const UNSUPPORTED = [415, 'Unsupported Media Type'];
// Each with what the route answers: one in chunks goes the way every body went before (DEV-33894).
const TYPES: [what: string, headers: Record<string, string | string[]>, body: Buffer, unknown][] = [
  ['no type', {}, wanted, UNSUPPORTED],
  ['an empty type', { 'Content-Type': '' }, wanted, UNSUPPORTED],
  ['a type of spaces', { 'Content-Type': '  ' }, wanted, UNSUPPORTED],
  ['no type and one byte', {}, Buffer.from(' '), UNSUPPORTED],
  ['another type', { 'Content-Type': 'text/plain' }, wanted, UNSUPPORTED],
  [
    'its type twice',
    { 'Content-Type': ['application/json', 'application/json'] },
    wanted,
    UNSUPPORTED,
  ],
  ['two types', { 'Content-Type': ['application/json', 'text/plain'] }, wanted, UNSUPPORTED],
  [
    'two types, the other first',
    { 'Content-Type': ['text/plain', 'application/json'] },
    wanted,
    UNSUPPORTED,
  ],
  ['an empty type and its own', { 'Content-Type': ['', 'application/json'] }, wanted, UNSUPPORTED],
  ['its type', { 'Content-Type': 'application/json' }, wanted, [201, { scopes: ['read'] }]],
  [
    'its type in capitals',
    { 'CONTENT-TYPE': 'APPLICATION/JSON' },
    wanted,
    [201, { scopes: ['read'] }],
  ],
  [
    'its type with a charset',
    { 'content-type': 'Application/Json; Charset=UTF-8' },
    wanted,
    [201, { scopes: ['read'] }],
  ],
  // Nothing was sent, so nothing was left out of what was sent: the defaults are what was asked for.
  ['no type and no body', {}, Buffer.alloc(0), [201, { scopes: ['read', 'write', 'remember'] }]],
  [
    'its type and no body',
    { 'Content-Type': 'application/json' },
    Buffer.alloc(0),
    [400, 'Malformed JSON in request body'],
  ],
];

it.each(TYPES)(
  'a route with a schema is given a body with %s as one in chunks',
  async (_, headers, body, answer) => {
    for (const inChunks of [false, true]) {
      made.length = 0;
      const got = await post('/made', headers, body, inChunks);
      expect([inChunks, ...got]).toEqual([inChunks, ...(answer as unknown[])]);
      // Refused, it made nothing: never what its defaults say.
      expect([inChunks, made]).toEqual([inChunks, got[0] === 201 ? [got[1]] : []]);
    }
  },
);

it.each(TYPES)(
  'the raw request holds a body with %s as one in chunks',
  async (_, headers, body) => {
    for (const read of Object.keys(READS)) {
      const withLength = await post(`/${read}`, headers, body, false);
      expect([read, ...withLength]).toEqual([
        read,
        ...(await post(`/${read}`, headers, body, true)),
      ]);
    }
  },
);
