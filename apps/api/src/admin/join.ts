// The page a connect link opens in a browser: <PUBLIC_URL>/join#<secret>. The link is for the
// `onebrain` command, so all this page does is say which line to run. A browser never sends what
// stands after the #, and no script runs here to read it: the person pastes the link themselves.
import { Hono } from 'hono';
import { html } from 'hono/html';
import type { AppEnv } from '../routes/shared.ts';
import { adminPage } from './index.ts';

export const JOIN_PATH = '/join';

/** Mounted only on a server with no provider (app.ts), as the links work nowhere else. */
export function joinPageRoutes(): Hono<AppEnv> {
  const router = new Hono<AppEnv>();
  router.get(JOIN_PATH, (c) =>
    c.html(
      adminPage(
        'Connect your machine',
        html`<p>This link connects One Brain to the machine you work on. It is used in a terminal, not in a browser.</p>
<p>Open a terminal there and run this line, with your link between the quotes:</p>
<p><code>npx @useonebrain/cli connect "paste your link here"</code></p>
<p class="hint">Copy the whole link you were sent, with the part after the #. It works once, and whoever uses it becomes you: do not pass it on. If it does not work any more, ask an admin of your team for a new one.</p>`,
      ),
    ),
  );
  return router;
}
