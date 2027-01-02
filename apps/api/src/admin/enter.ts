// The page a page link opens (DEV-32631): <PUBLIC_URL>/admin/enter/<secret>, and the one that a link
// from `onebrain page` does (DEV-33811): <PUBLIC_URL>/admin/enter/decide/<secret>. Chat tools and mail
// scanners open links by themselves, so opening it changes nothing and asks the database nothing:
// the button posts the secret, which starts the web session and leads to /admin. The post goes to
// a path without the secret, since an error logs its path (app.ts).
import { createHash } from 'node:crypto';
import type { Env } from '@onebrain/core';
import { DomainError, ERROR_STATUS, enter, enterDecide, isWebSecret } from '@onebrain/domain';
import { type Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { checkLinkRate } from '../rate-limit.ts';
import { isOwnOrigin, sessionCookies, sessionSetCookie } from '../routes/session.ts';
import type { AppDeps, AppEnv } from '../routes/shared.ts';
import { link } from './page.ts';

// The colors and sizes are the dark ones of tokens.css beside this file, written out: the page loads no
// file. It has no light ones: a browser sends no SameSite=Strict cookie with a link out of a chat.
const STYLE = `
:root { color-scheme: dark; --bg: #1e1916; --text: #f2ebe4; --soft: #dfd8cf; --focus: #b7c4a0; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg);
  color: var(--text); font: 14px/21px system-ui, sans-serif; }
main { max-width: 22rem; padding: 1.5rem; }
h1 { margin: 0 0 .5rem; font-size: 20px; line-height: 28px; font-weight: 600; }
p { margin: 0 0 1.5rem; color: var(--soft); }
button { min-height: 44px; padding: 0 1.25rem; border: 0; border-radius: 8px; cursor: pointer;
  background: var(--text); color: var(--bg); font: inherit; font-weight: 500; }
button:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
`;
const POLICY = [
  "default-src 'none'",
  `style-src 'sha256-${createHash('sha256').update(STYLE).digest('base64')}'`,
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** The web page's headers (web.ts), with a policy that lets this page load nothing. */
function setHeaders(c: Context<AppEnv>, env: Env): void {
  c.header('Cache-Control', 'no-store, no-transform'); // as HEADERS in index.ts
  c.header('Referrer-Policy', 'no-referrer'); // the address holds the secret
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Cross-Origin-Opener-Policy', 'same-origin');
  c.header('Content-Security-Policy', POLICY);
  const { protocol, port } = new URL(env.PUBLIC_URL);
  if (protocol === 'https:' && port === '') {
    c.header('Strict-Transport-Security', 'max-age=15552000');
  }
}

/** `content` is this file's own text and a checked secret, never what a request said. */
function page(
  c: Context<AppEnv>,
  env: Env,
  status: ContentfulStatusCode,
  title: string,
  content: string,
) {
  setHeaders(c, env);
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title} - One Brain</title><style>${STYLE}</style></head><body><main><h1>${title}</h1>${content}</main></body></html>`,
    status,
  );
}

/**
 * Whether the page above sent this form: else another site could sign a visitor in as someone
 * else. Its no-referrer policy makes a browser send `Origin: null` with the form, so there
 * Sec-Fetch-Site decides, which no page can set. A browser that sends none names its Origin.
 */
function fromThisPage(c: Context<AppEnv>): boolean {
  const origin = c.req.header('origin');
  const site = c.req.header('sec-fetch-site');
  if (site !== undefined && site !== 'same-origin') return false;
  return (site !== undefined && origin === 'null') || isOwnOrigin(origin, c.req.url);
}

/** Mounted only on a server with no provider (app.ts). */
export function enterRoutes({ ctx }: AppDeps) {
  const router = new Hono<AppEnv>();

  /** The page with the button. `kind` tells the post which of the two links the secret is of. */
  const ask = (c: Context<AppEnv>, kind: 'page' | 'decide', says: string, button: string) => {
    const given = c.req.param('secret') ?? '';
    const secret = isWebSecret(given) ? given : ''; // else the button answers that it is no link
    return page(
      c,
      ctx.env,
      200,
      'Sign in to One Brain',
      `<p>${says} It works once.</p><form method="post" action="/admin/enter"><input type="hidden" name="kind" value="${kind}"><input type="hidden" name="secret" value="${secret}"><button type="submit">${button}</button></form>`,
    );
  };
  router.get('/admin/enter/:secret', (c) =>
    ask(c, 'page', 'This link opens the admin page in this browser.', 'Open the admin page'),
  );
  router.get('/admin/enter/decide/:secret', (c) =>
    ask(
      c,
      'decide',
      'This link opens the page To decide in this browser, as the person whose computer made it.',
      'Open To decide',
    ),
  );

  router.post('/admin/enter', async (c) => {
    try {
      if (!fromThisPage(c)) {
        throw new DomainError('forbidden', 'Open the link again and use its button.');
      }
      checkLinkRate(c, 'POST /admin/enter');
      // A body that is no form holds no secret: the answer of a link that does not work.
      const sent: Record<string, unknown> = await c.req.parseBody().catch(() => ({}));
      const secret = typeof sent.secret === 'string' ? sent.secret : '';
      const [replaces = null] = sessionCookies(c.req.header('cookie'));
      if (sent.kind === 'decide') {
        const { workspace, started } = await enterDecide(ctx, secret, replaces);
        setHeaders(c, ctx.env);
        if (started) c.header('Set-Cookie', sessionSetCookie(started));
        return c.redirect(link({ workspace: { slug: workspace } }, 'decide'), 303);
      }
      const started = await enter(ctx, secret, replaces);
      setHeaders(c, ctx.env);
      c.header('Set-Cookie', sessionSetCookie(started));
      return c.redirect('/admin', 303);
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      const status = ERROR_STATUS[error.code] as ContentfulStatusCode;
      // A conflict: the browser stays signed in, as somebody else (enterDecide).
      const title = error.code === 'conflict' ? 'To decide did not open' : 'You are not signed in';
      return page(c, ctx.env, status, title, `<p>${error.message}</p>`);
    }
  });
  return router;
}
