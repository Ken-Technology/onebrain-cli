import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import type { Ctx } from '@onebrain/domain';
import type { Context } from 'hono';
import { fail } from './routes/shared.ts';

const PREFIX = '/downloads/';
/** The update feed: every check must see a new release at once. */
const FEED = 'latest.json';
const TYPES: Record<string, string> = {
  '.json': 'application/json',
  '.gz': 'application/gzip',
  '.dmg': 'application/x-apple-diskimage',
  '.zip': 'application/zip',
  '.sig': 'text/plain; charset=utf-8',
  '.sha256': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/** A plain name: not empty, not hidden (so neither . nor ..), no backslash, no NUL. */
const plain = (part: string) => part !== '' && !part.startsWith('.') && !/[\\\0]/.test(part);

export type DownloadsHandler = (c: Context) => Promise<Response>;

/**
 * Serves the files under DOWNLOADS_DIR at /downloads/: the Mac app's update feed. Read from disk
 * on each request, since releases are copied in while the API runs. No listing, nothing outside
 * the folder (a link is resolved and must stay inside). null when DOWNLOADS_DIR is unset.
 */
export function createDownloadsHandler(ctx: Ctx): DownloadsHandler | null {
  if (!ctx.env.DOWNLOADS_DIR) return null;
  const root = resolve(ctx.env.DOWNLOADS_DIR);
  const missing = (c: Context) => {
    c.header('Cache-Control', 'no-store');
    return c.json(fail('not_found', 'No such file'), 404);
  };

  return async (c) => {
    if (!c.req.path.startsWith(PREFIX)) return missing(c); // /downloads itself
    let parts: string[];
    try {
      parts = decodeURIComponent(c.req.path.slice(PREFIX.length)).split('/');
    } catch {
      return missing(c); // a bad escape such as %E0%A4%A
    }
    if (!parts.every(plain)) return missing(c);
    let file: string;
    let size: number;
    try {
      const top = await realpath(root);
      file = await realpath(join(top, ...parts));
      if (!file.startsWith(`${top}${sep}`)) return missing(c); // a link that leads outside
      const info = await stat(file);
      if (!info.isFile()) return missing(c); // a folder: no listing
      size = info.size;
    } catch {
      return missing(c); // not there, or the folder itself is not there yet
    }
    const name = parts[parts.length - 1] ?? '';
    const headers = {
      'Content-Type': TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': String(size),
      'Cache-Control': name === FEED ? 'no-cache' : 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    };
    if (c.req.method === 'HEAD' || size === 0) return new Response(null, { headers });
    // Streamed: an archive is about 30 MB. Never more bytes than Content-Length says, even if the
    // file grows while it is read.
    const stream = createReadStream(file, { end: size - 1 });
    return new Response(Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>, {
      headers,
    });
  };
}
