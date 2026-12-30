import { answering, type Io, unwrap } from '../../client.ts';
import { chunksOf, linesOf } from '../mcp.ts';
import { chatHeader } from './call.ts';
import { agentsClient } from './key.ts';
import { type Obj, obj, str } from './print.ts';

/** One event of a stream: its name, the cursor after it or '', and what it says. */
type Told = { event: string; id: string; data: Obj };

/** A stream says something every 25 seconds. One that says nothing for this long is dead. */
export const SILENT_MS = 70_000;

/**
 * Opens streams with one sign-in: the thread of a chat as it happens, from a cursor on. Null where there
 * is none: a server from before it had one, or one behind something that lets nothing through. A stream
 * ends when its connection does, however that ended: whoever reads it goes on from the last cursor.
 */
export function streams(io: Io, silentMs = SILENT_MS) {
  let signedIn: ReturnType<typeof agentsClient> | undefined;
  // The fetch of every other call waits for the end of an answer, and a stream has none.
  const bounded = answering();
  const sender = ((input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(typeof input === 'object' && 'url' in input ? input.url : input);
    return (pathname.endsWith('/stream') ? fetch : bounded)(input, init);
  }) as typeof fetch;
  const client = async () => {
    // Whatever there is to say about the key was said when the first question was asked.
    signedIn ??= agentsClient({ ...io, stderr: () => {} }, { fetch: sender });
    try {
      return await signedIn;
    } catch (error) {
      signedIn = undefined;
      throw error;
    }
  };

  return async (
    { id, cursor, types, descendants }: Obj,
    left?: AbortSignal,
  ): Promise<AsyncGenerator<Told, void> | null> => {
    const silent = new AbortController();
    const signal = left ? AbortSignal.any([left, silent.signal]) : silent.signal;
    let timer: NodeJS.Timeout | undefined;
    const over = () => clearTimeout(timer);
    const heard = () => {
      over();
      timer = setTimeout(() => silent.abort(), silentMs);
    };
    heard();
    try {
      const { api, workspace } = await client();
      const query = {
        cursor: str(cursor),
        ...(types ? { types: str(types) } : {}),
        ...(descendants ? { descendants: true } : {}),
      };
      const { error, response } = await api.GET(
        '/v1/workspaces/{workspace}/coding-agents/{id}/stream',
        {
          params: { path: { workspace, id: str(id) }, query },
          headers: chatHeader(io),
          parseAs: 'stream',
          signal,
        },
      );
      if (response.status !== 404) {
        unwrap({ error, response });
        const lines = linesOf(chunksOf(response.body as ReadableStream<Uint8Array>, signal));
        // It says at once that it is open.
        if (!(await lines.next()).done) return eventsOf(lines, heard, over);
      }
    } catch (error) {
      if (!silent.signal.aborted) {
        over();
        throw error;
      }
    }
    over();
    return null;
  };
}

async function* eventsOf(
  lines: AsyncGenerator<string>,
  heard: () => void,
  over: () => void,
): AsyncGenerator<Told, void> {
  let told: Told & { said?: true } = { event: 'message', id: '', data: {} };
  try {
    for await (const line of lines) {
      heard();
      // `s`: a text may hold U+2028, a line end to a pattern and to nobody else here.
      const [, name, value = ''] = /^(event|id|data): ?(.*)$/s.exec(line) ?? [];
      if (name === 'event') told.event = value;
      else if (name === 'id') told.id = value;
      else if (name === 'data') told = { ...told, data: obj(JSON.parse(value)), said: true };
      else if (line === '') {
        if (told.said) yield told;
        told = { event: 'message', id: '', data: {} };
      }
    }
  } catch {
    // The connection broke, or it went silent. An event that did not come whole was not told.
  } finally {
    over();
  }
}
