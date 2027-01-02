// What a browser gets where the web app was. The admin page is the only page left, so `/` leads
// there (app.ts), and an address no route has answers one page that says where One Brain works now.
// The web app's own addresses started with a workspace's name (`/acme/home`), and mails and
// messages still link to them: none can be told from any other unknown address, so all get the same.
import { pagesUrl } from '@onebrain/core';
import type { Ctx } from '@onebrain/domain';
import type { Context } from 'hono';
import { html } from 'hono/html';
import { adminFrame, adminPage } from './admin/index.ts';
import type { AppDeps, AppEnv } from './routes/shared.ts';

// Paths the API owns: a miss on or under one of them keeps the JSON 404, for a browser too.
// Under /admin that JSON becomes the admin page's own 404 (adminFrame).
const API_PATHS = ['/v1', '/mcp', '/admin', '/.well-known', '/healthz'];

/** A browser opening a page: what an API client, a script tag or a form never is. */
function opensPage({ req }: Context<AppEnv>): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (API_PATHS.some((path) => req.path === path || req.path.startsWith(`${path}/`))) return false;
  return (req.header('accept') ?? '').includes('text/html');
}

/**
 * The page for an address no route has, with the admin page's headers. null when no browser is
 * opening a page: app.ts then answers the JSON 404. It says nothing of the address, and the same
 * for one that was a page and one that never was.
 */
export function oldAddresses(deps: AppDeps) {
  const frame = adminFrame(deps);
  return async (c: Context<AppEnv>): Promise<Response | null> => {
    if (!opensPage(c)) return null;
    await frame(c, async () => {
      const content = html`<p>One Brain works inside your agents now. Admins: open /admin.</p>
<p><a class="button primary" href="/admin">Open the admin page</a></p>`;
      c.res = await c.html(adminPage('There is no page here', content), 404);
    });
    return c.res;
  };
}

/**
 * Strict-Transport-Security: 180 days, this host only (no includeSubDomains, no preload). Sent only
 * where the server's address (transportSecurity) is https on the default port, as for a server of a team's,
 * reached through a proxy over HTTPS: the header binds the whole host name on every port, so a
 * shared host (https on its own port), a local http:// stack, the browser tests'
 * stack and the acceptance image send none. A browser ignores the header on a reply over plain
 * HTTP (RFC 6797, section 8.1).
 */
const HSTS = 'max-age=15552000';

/**
 * The header above for a page on the host `requestUrl` names, when the address with that host is https
 * with no port (443 is dropped as the default): One Brain then owns the whole host. That address is
 * PUBLIC_URL, or PAGES_URL where the pages have one of their own, so a mistake in the second takes
 * nothing from the pages of the first. A host that neither names (a proxy rewrote it) can stand for
 * both, and both have to be. By name and not by port, as the header binds. Every page sends it
 * (admin/index.ts).
 */
export function transportSecurity(
  { env }: Pick<Ctx, 'env'>,
  requestUrl: string,
): Record<string, string> {
  const addresses = [env.PUBLIC_URL, pagesUrl(env)].map((address) => new URL(address));
  const { hostname } = new URL(requestUrl);
  const named = addresses.find((address) => address.hostname === hostname);
  const owned = (named ? [named] : addresses).every(
    ({ protocol, port }) => protocol === 'https:' && port === '',
  );
  return owned ? { 'Strict-Transport-Security': HSTS } : {};
}
