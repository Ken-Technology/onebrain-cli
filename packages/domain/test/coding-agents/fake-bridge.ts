import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';

/** A call as the coding agents get it. */
export type Call = {
  v: number;
  op: string;
  args: Record<string, unknown>;
  once: string | null;
  caller: Record<string, unknown>;
};
type Answer = { status: number; body: unknown } | ((res: ServerResponse, call: Call) => void);

export const fine = (result: unknown) => ({
  status: 200,
  body: { v: 1, ok: true, result },
});
export const refusal = (status: number, code: string, message: string) => ({
  status,
  body: { v: 1, ok: false, error: { code, message } },
});

export function reply(res: ServerResponse, { status, body }: { status: number; body: unknown }) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

/** A stand-in for the coding agents' own server: answers what the test set and keeps every call. */
export async function startFakeBridge() {
  const calls: { method?: string; url?: string; headers: IncomingHttpHeaders; body: Call }[] = [];
  let answer: Answer = fine({});
  const server = createServer(async (req, res) => {
    const { method, url, headers } = req;
    const body = method === 'POST' ? ((await json(req)) as Call) : ({} as Call);
    calls.push({ ...(method ? { method } : {}), ...(url ? { url } : {}), headers, body });
    if (typeof answer === 'function') return answer(res, body);
    reply(res, answer);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/agents/call`,
    calls,
    answer: (next: Answer) => {
      answer = next;
    },
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
export type FakeBridge = Awaited<ReturnType<typeof startFakeBridge>>;
