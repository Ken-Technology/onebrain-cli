// DEV-35560, the third round: a caller's own fetch need not answer as Node's does. The second
// check's two, which worked before there was a limit and failed on every call with one.
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOneBrain } from '../src/index.ts';

const found = { data: [], vector: true };
const brainWith = (own: unknown) =>
  createOneBrain({
    url: 'https://brain.test',
    apiKey: 'ob_abcdefabcdef_secretsecretsecret',
    workspace: 'w',
    fetch: own as typeof fetch,
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a caller's own fetch, under the default limit", () => {
  /** An answer as a wrapper around node-fetch gives it: the body is Node's stream, with no getReader. */
  const asNodeFetch = (status: number, value: unknown) => {
    const text = JSON.stringify(value);
    return {
      ok: status < 300,
      status,
      statusText: '',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: Readable.from([text]),
      text: async () => text,
      json: async () => value,
    };
  };

  it("may answer with Node's stream for a body, as node-fetch does: the answer is handed on unread", async () => {
    await expect(
      brainWith(async () => asNodeFetch(200, found)).search({ query: 'x' }),
    ).resolves.toEqual(found);
  });

  it('does not reject a remember the API stored, for the shape of its answer', async () => {
    const sent: string[] = [];
    const memory = { id: 'm1', text: 'the renewal is on 1 March' };
    const brain = brainWith(async (request: Request) => {
      sent.push(`${request.method} ${new URL(request.url).pathname}`);
      return asNodeFetch(201, memory);
    });
    await expect(brain.remember({ text: memory.text })).resolves.toEqual(memory);
    expect(sent).toEqual(['POST /v1/workspaces/w/memories']);
  });

  it("works where the global Blob is not Node's, as in a jsdom test with a fetch of its own", async () => {
    class OtherBlob {
      readonly parts: unknown[];
      constructor(parts: unknown[]) {
        this.parts = parts;
      }
    }
    vi.stubGlobal('Blob', OtherBlob);
    await expect(
      brainWith(async () => Response.json(found)).search({ query: 'x' }),
    ).resolves.toEqual(found);
  });

  it("still reads an answer of Node's own Response, in pieces", async () => {
    const pieces = JSON.stringify(found).match(/.{1,7}/g) as string[];
    const body = new ReadableStream({
      start(controller) {
        for (const piece of pieces) controller.enqueue(new TextEncoder().encode(piece));
        controller.close();
      },
    });
    await expect(
      brainWith(
        async () => new Response(body, { headers: { 'content-type': 'application/json' } }),
      ).search({ query: 'x' }),
    ).resolves.toEqual(found);
  });
});
