// The board of a self-hosted server signs a person in with a device code (RFC 8628, DEV-32584). The
// board calls the two POSTs for programs, a person's browser opens the page. The tokens come from
// POST /oauth/token (oauth.ts), and what they open is in auth.ts. What a code and a token are good
// for: packages/domain/src/identity/board-sign-in.ts. None of it is in the OpenAPI document.
import {
  BOARD_CLIENT,
  BOARD_CODE_SECONDS,
  boardCodeWaits,
  DomainError,
  decideBoardCode,
  endBoardSignIn,
  endMyBoardSignIns,
  type Me,
  OauthError,
  openBoardCode,
} from '@onebrain/domain';
import { type Context, Hono } from 'hono';
import { html } from 'hono/html';
import { adminPage, signedIn } from '../admin/index.ts';
import { type Html, notice } from '../admin/page.ts';
import { serverOrigin } from '../mcp/metadata.ts';
import { need, one, onPage, signInPage, toApp } from './oauth.ts';
import { isFromOwnPage } from './session.ts';
import type { AppDeps, AppEnv } from './shared.ts';

export const DEVICE_PATH = '/oauth/device';

const formOf = async (c: Context<AppEnv>) => new URLSearchParams(await c.req.text());

function onlyBoard(form: URLSearchParams): void {
  if (need(form, 'client_id') !== BOARD_CLIENT) {
    throw new OauthError('invalid_client', 'Only the board signs in this way');
  }
}

const codeOver = () => new OauthError('expired_token', 'This code does not work, or not any more.');
const AGAIN = 'If the board does not say that it is connected, press Connect there again.';

/** `code`: the one they decide on, which the page they sign in on leads back to. */
const askToSignIn = (code: string | undefined): Html =>
  signInPage(
    code ? `${DEVICE_PATH}?${new URLSearchParams({ user_code: code })}` : DEVICE_PATH,
    'The board where your agents ask wants to sign in to One Brain as you.',
    html`For now only an admin can connect the board.`,
  );

const whoIs = ({ principal }: Me) => principal.email ?? principal.displayName;

/**
 * `code` waits for a decision, so it is eight letters, however they were typed. Any program can ask
 * for one as the board, so the page does not say that the board did: the person sees that there.
 */
function decidePage(me: Me, code: string, board: string): Html {
  const letters = code.toUpperCase().replace(/[\s-]/g, '');
  const shown = `${letters.slice(0, 4)}-${letters.slice(4)}`; // as the board shows it
  return adminPage(
    'Connect the board',
    html`<p>A program that says it is the board at <strong>${board}</strong> wants to sign in to One Brain as you, <strong>${whoIs(me)}</strong>.</p>
<p>Its code is <strong><code>${shown}</code></strong>.</p>
${notice('note', 'Allow it only when you pressed Connect on the board at that address yourself, and it shows this same code right now.')}
<form method="post" action="${DEVICE_PATH}">
<input type="hidden" name="user_code" value="${shown}">
<p class="hint">The board then searches and saves memories as you, and reads and answers your agents' messages. It cannot invite people, change rules or make keys.</p>
<p><button class="primary" name="decision" value="allow">Allow</button>
<button name="decision" value="deny">Do not allow</button></p>
</form>`,
  );
}

const startPage = (me: Me): Html =>
  adminPage(
    'Connect the board',
    html`<form method="get" action="${DEVICE_PATH}">
<label for="user_code">The code the board shows</label>
<input id="user_code" name="user_code" autocomplete="off" autocapitalize="characters" spellcheck="false" required>
<p><button class="primary">Go on</button></p>
</form>
<form method="post" action="${DEVICE_PATH}">
<p>You are signed in as <strong>${whoIs(me)}</strong>. Lost a machine, or not sure who is connected? This ends every board's sign-in as you. You can connect again at any time.</p>
<p><button name="decision" value="end">End every board sign-in of mine</button></p>
</form>`,
  );

const donePage = (title: string, says: string): Html => adminPage(title, html`<p>${says}</p>`);

/** Mounted only where boardSignIn says so (app.ts). */
export function boardSignInRoutes(deps: AppDeps): Hono<AppEnv> {
  const { ctx } = deps;
  const router = new Hono<AppEnv>();

  router.post('/oauth/device_authorization', (c) =>
    toApp(c, 'POST /oauth/device_authorization', async () => {
      onlyBoard(await formOf(c));
      const { deviceCode, userCode } = await openBoardCode(ctx);
      const page = `${serverOrigin(ctx.env)}${DEVICE_PATH}`;
      return c.json({
        device_code: deviceCode,
        user_code: userCode,
        verification_uri: page,
        verification_uri_complete: `${page}?user_code=${userCode}`,
        expires_in: BOARD_CODE_SECONDS,
        interval: 5,
      });
    }),
  );

  // RFC 7009: 200 also for a token nobody knows, so an answer tells nothing.
  router.post('/oauth/revoke', (c) =>
    toApp(c, 'POST /oauth/revoke', async () => {
      const form = await formOf(c);
      onlyBoard(form);
      await endBoardSignIn(ctx, need(form, 'token'));
      return c.json({});
    }),
  );

  router.get(DEVICE_PATH, (c) =>
    onPage(
      c,
      async () => {
        const code = one(new URL(c.req.url).searchParams, 'user_code');
        const me = await signedIn(c, deps);
        if (!me) return c.html(askToSignIn(code));
        if (!code) return c.html(startPage(me));
        if (!(await boardCodeWaits(ctx, me.principal.id, code))) throw codeOver();
        return c.html(decidePage(me, code, ctx.env.BOARD_URL ?? ''));
      },
      AGAIN,
    ),
  );

  router.post(DEVICE_PATH, (c) =>
    onPage(
      c,
      async () => {
        // Before the cookie is looked at. The board and the pages agents write can be on this very
        // host, on other ports, where the browser sends this cookie too: the Origin tells them apart.
        if (!isFromOwnPage(c)) {
          const says = 'Open the link the board shows, and use the button here';
          throw new DomainError('forbidden', says);
        }
        const form = await formOf(c);
        const decision = need(form, 'decision');
        const code = one(form, 'user_code');
        const me = await signedIn(c, deps);
        if (!me) return c.html(askToSignIn(code));
        if (decision === 'end') {
          await endMyBoardSignIns(ctx, me.principal.id);
          return c.html(donePage('Every board is signed out', 'No board acts as you any more.'));
        }
        const allow = decision === 'allow';
        if (!code || !(await decideBoardCode(ctx, me.principal.id, code, allow))) throw codeOver();
        return c.html(
          allow
            ? donePage('Connected', 'Go back to the board. It says connected in a few seconds.')
            : donePage('Not allowed', 'The board was not signed in.'),
        );
      },
      AGAIN,
    ),
  );
  return router;
}
