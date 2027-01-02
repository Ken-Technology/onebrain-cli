// The admin page: five screens for a team's admins and one for everyone on it (To decide), plain HTML
// the API serves itself (page.ts). A person gets in by the session cookie (routes/session.ts), never
// by a bearer, so an agent key opens nothing here. Every form is a POST that only a page of this
// server can send. The server signs people in for it itself (signin.ts).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type Caller, MEMORY_SCOPES } from '@onebrain/db';
import {
  busyError,
  callerOfPerson,
  DomainError,
  decideSession,
  ERROR_STATUS,
  exchangeWebSession,
  fromDatabaseError,
  type Me,
  recordDenied,
} from '@onebrain/domain';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { html } from 'hono/html';
import { routePath } from 'hono/route';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { AVATARS } from '../github.ts';
import { ADMIN_PAGE, checkSessionRate } from '../rate-limit.ts';
import { isFromOwnPage, sessionCookies } from '../routes/session.ts';
import type { AppDeps, AppEnv } from '../routes/shared.ts';
import { transportSecurity } from '../web.ts';
import {
  type AdminContext,
  type AdminScreen,
  formPath,
  type Html,
  link,
  notice,
  page,
} from './page.ts';
import { decide } from './screens/decide.ts';
import { keys } from './screens/keys.ts';
import { people } from './screens/people.ts';
import { rules } from './screens/rules.ts';
import { settings } from './screens/settings.ts';
import { status } from './screens/status.ts';
import { linksPage, onPagesUrl, providerOf, signInLink } from './signin.ts';

/** In navigation order. */
export const screens: AdminScreen[] = [people, rules, decide, keys, status, settings];

/** The policy of every page. Its one other site has the pictures of GitHub accounts. The page that asks about an app adds one address (routes/oauth.ts). */
export const ADMIN_CSP = `default-src 'none'; style-src 'self'; img-src 'self' data: ${AVATARS}; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;
const HEADERS = {
  'Content-Security-Policy': ADMIN_CSP,
  // Not no-referrer: a form would then send `Origin: null`, and be refused.
  'Referrer-Policy': 'same-origin',
  // no-transform: Cloudflare would else put a placeholder where an address is, and the script that
  // turns it back never runs here.
  'Cache-Control': 'no-store, no-transform',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

const file = (name: string) => readFileSync(new URL(name, import.meta.url));
// tokens.css and light.css lie beside this file, so the server's image has them.
const CSS = `${file('./tokens.css')}\n${file('./style.css')}`;
// Its hash in the address: a page never meets the stylesheet of an older deploy.
const STYLESHEET = `/admin/style.css?v=${createHash('sha256').update(CSS).digest('hex').slice(0, 12)}`;

/**
 * What a person who picked the light colors gets after the stylesheet: the values that differ, and the
 * other one of the two buttons (themeForm).
 */
const LIGHT = `${file('./light.css')}
.to-light { display: none; }
.to-dark { display: inline-flex; }
`;
const THEME_COOKIE = 'ob_admin_theme';
const YEAR = 365 * 24 * 60 * 60;

/** By file name, with the version of the font in it: a font that changes gets a new name. */
const FONTS = new Map(
  ['inter-4.001', 'jetbrains-mono-2.211']
    .flatMap((font) => ['latin', 'latin-ext', 'cyrillic'].map((part) => `${font}-${part}.woff2`))
    .map((name) => [name, new Uint8Array(file(`./fonts/${name}`))]),
);

/** The same words for no admin, no member and no such workspace: they tell nobody which it is. */
const ONLY_ADMINS = 'Only an admin of this team can open this page';
const ONLY_THE_TEAM = 'Only the people of this team can open this page';
const FROM_THERE = 'Open the admin page and send the form from there';

/**
 * The message a form leaves for the page after it, in a cookie and not in the address: it can name
 * a person, addresses are logged, and a link of someone else's could then write on this page.
 */
const MESSAGE_COOKIE = 'ob_admin_message';
/** Before a message that is a note (ActionResult). */
const NOTE = 'note:';
const MESSAGE = { path: '/', secure: true, httpOnly: true, sameSite: 'Strict' } as const;

/** Ends the session, where the server signs people in itself (signin.ts). */
export const signOutForm = html`<form method="post" action="/signout"><button>Sign out</button></form>`;

/** Both buttons are in the page, and the stylesheet shows the one for the colors that are not on. */
const themeForm = html`<form method="post"><button class="to-light" formaction="/admin/theme/light">Light colors</button><button class="to-dark" formaction="/admin/theme/dark">Dark colors</button></form>`;

/**
 * Around everything under /admin, what the body limit and the gate refuse included: the headers on
 * every answer, and an error the API writes as JSON (app.onError) as a page with its message.
 * `signOut`: the server signs people in itself, so a refusal (a member who is no admin) also
 * offers a way out to sign in as someone else. It has no link: every one would lead to the same.
 */
export function adminFrame({ ctx }: AppDeps, { signOut = false } = {}): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next();
    if (c.res.headers.get('content-type')?.startsWith('application/json')) {
      const { error } = (await c.res.json()) as { error: { message: string } };
      const out = signOut && c.res.status === 403 ? signOutForm : '';
      const closed = [ONLY_ADMINS, ONLY_THE_TEAM].includes(error.message);
      const content = html`${notice('refused', error.message)}
${closed ? '' : html`<p><a href="/admin">Open the admin page</a></p>`}
${out}`;
      const title = 'This did not work';
      const answer = page({ title, stylesheet: STYLESHEET, content });
      c.res = await c.html(answer, c.res.status as ContentfulStatusCode);
    }
    const headers = { ...HEADERS, ...transportSecurity(ctx, c.req.url) };
    for (const [name, value] of Object.entries(headers)) {
      if (!c.res.headers.has(name)) c.res.headers.set(name, value);
    }
  };
}

/**
 * The person whose session cookie the request carries, or null: no cookie, two of them, or one that
 * names no live session or one for To decide alone (visitor below). Counted per address, apart from
 * the web app's own exchanges. A request without the cookie is not counted, so another site, whose
 * requests never carry it (SameSite=Strict), cannot use the count up.
 */
export async function signedIn(c: Context<AppEnv>, { ctx }: AppDeps): Promise<Me | null> {
  const [cookie, ...more] = sessionCookies(c.req.header('cookie'));
  if (!cookie || more.length > 0) return null;
  checkSessionRate(c, ctx, ADMIN_PAGE);
  try {
    return (await exchangeWebSession(ctx, cookie)).me;
  } catch (error) {
    if (error instanceof DomainError && error.code === 'unauthorized') return null;
    throw error;
  }
}

/** Who looks at the admin page. `machineId`: their session came through that machine of theirs. */
type Visitor = { me: Me; machineId?: string };

/**
 * As signedIn, and also a person whose session `onebrain page` started. In that one they are no admin
 * (decideSession), so it opens the one page that everyone on the team has. Only the screens ask here:
 * whatever else asks signedIn, such as the page that lets an app in, takes that session for none.
 */
async function visitor(c: Context<AppEnv>, deps: AppDeps): Promise<Visitor | null> {
  const me = await signedIn(c, deps);
  if (me) return { me };
  const [cookie, ...more] = sessionCookies(c.req.header('cookie'));
  return cookie && more.length === 0 ? decideSession(deps.ctx, cookie) : null;
}

/** The slug of the person's workspace when they have just one, else ''. */
const onlyWorkspace = ({ workspaces: [first, ...more] }: Me): string =>
  first && more.length === 0 ? first.slug : '';

/** Whoever may open the screen in the workspace `slug` names. Everyone else is refused in the same words. */
async function opens(
  c: Context<AppEnv>,
  { ctx }: AppDeps,
  { me, machineId }: Visitor,
  slug: string,
  { everyone }: AdminScreen,
): Promise<AdminContext> {
  const refusal = everyone ? ONLY_THE_TEAM : ONLY_ADMINS;
  const workspace = me.workspaces.find((one) => one.slug === slug);
  if (!workspace) throw new DomainError('forbidden', refusal);
  const person = await callerOfPerson(ctx, me.principal.id, slug, 'rest');
  // Through a machine, the role is what that session makes of it, and the log names the machine. It has no
  // scope over the coding agents: the key that started it may have none, and its link says nothing of them.
  const role = workspace.role as Caller['role'];
  const caller = machineId ? { ...person, role, scopes: [...MEMORY_SCOPES], machineId } : person;
  // `who` first: app.onError records the refusal of a caller it knows.
  c.set('who', caller);
  if (!('workspaceId' in caller) || caller.kind !== 'user' || !caller.role) {
    throw new DomainError('forbidden', refusal);
  }
  if (!everyone && caller.role !== 'admin') throw new DomainError('forbidden', refusal);
  const { id, name } = workspace;
  return { ctx, caller, workspace: { id, slug, name }, url: new URL(c.req.url) };
}

/** A page outside the screens: sign-in's (signin.ts), the one about an app (routes/oauth.ts). */
export const adminPage = (title: string, content: Html): Html =>
  page({ title, stylesheet: STYLESHEET, content });

/** The page of a person who is not signed in. `here`: the address they asked for, where both links lead. */
function signInPage({ ctx }: AppDeps, here: string): Html {
  if (!providerOf(ctx)) return linksPage(here);
  // The browser leaves a SameSite=Strict cookie out when a link in a mail or a chat opened the
  // page. A click on this page sends it, so "Try again" is all a signed-in person needs.
  const content = html`<p>Sign in to One Brain to open this page.</p>
<p><a class="button primary" href="${signInLink(here)}">Sign in</a></p>
<p>Signed in already, and came here from a link? <a href="${here}">Try again</a></p>`;
  return page({ title: 'Sign in', stylesheet: STYLESHEET, content });
}

/**
 * What a person who is not signed in gets for a page's address: the page above, on PAGES_URL where the
 * provider signs people in there alone. A form gets the page itself, as a browser holds a form's
 * redirect to the form-action rule: its button and its link lead there.
 */
function askToSignIn(c: Context<AppEnv>, deps: AppDeps, here: string) {
  const there = providerOf(deps.ctx) ? onPagesUrl(c.req.url, deps.ctx.env) : null;
  return there ? c.redirect(there) : c.html(signInPage(deps, here));
}

/**
 * The page of a person with several workspaces who named none. Where they are no admin, a team leads to
 * what they can open there.
 */
function pickPage(screen: AdminScreen, me: Me): Html {
  const may = (one: Me['workspaces'][number]) => screen.everyone || one.role === 'admin';
  if (!me.workspaces.some(may)) throw new DomainError('forbidden', ONLY_ADMINS);
  const content = html`<ul class="pick">${me.workspaces.map(
    (workspace) =>
      html`<li><a href="${link({ workspace }, (may(workspace) ? screen : decide).path)}">${workspace.name}</a></li>`,
  )}</ul>`;
  return page({ title: 'Pick a team', stylesheet: STYLESHEET, content });
}

/**
 * A screen's page: the team, the navigation, then `content` under the screen's title. `signOut`:
 * the server signs people in itself, so the page has its own way out. `answers`: the page is a form's
 * own answer, such as a new key or a refusal. No address shows that again, so it has no button for
 * the colors, which would lead away from it.
 */
function screenPage(
  c: AdminContext,
  me: Me,
  screen: AdminScreen,
  content: Html,
  signOut: boolean,
  answers = false,
): Html {
  const open = screens.filter((one) => one.everyone || c.caller.role === 'admin');
  const items = open.map(
    (one) =>
      html`<li><a href="${link(c, one.path)}" ${one === screen ? html`aria-current="page"` : ''}>${one.title}</a></li>`,
  );
  const header = html`<p class="team">${c.workspace.name}${
    me.workspaces.length > 1 ? html` <a href="/admin/${screen.path}">Pick another team</a>` : ''
  }</p>
<nav aria-label="Admin"><ul>${items}</ul></nav>
${answers ? '' : themeForm}
${signOut ? signOutForm : ''}`;
  return page({ title: screen.title, stylesheet: STYLESHEET, header, content });
}

const flash = (message: string): Html =>
  message.startsWith(NOTE) ? notice('note', message.slice(NOTE.length)) : notice('done', message);

/** What a refused form says and its status, or null for a fault, which app.onError answers. */
function refusalOf(error: unknown): DomainError | null {
  return error instanceof DomainError ? error : (busyError(error) ?? fromDatabaseError(error));
}

/** `signOut`: the server signs people in itself (signin.ts), so each screen offers sign-out. */
export function adminRoutes(deps: AppDeps, { signOut = false } = {}): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  // What the sign-in opens: the people for an admin, and for anybody else the one page they have.
  router.get('/admin', async (c) => {
    const { search } = new URL(c.req.url);
    const who = await visitor(c, deps);
    if (!who) return askToSignIn(c, deps, `/admin${search}`);
    const slug = c.req.query('workspace');
    const teams = who.me.workspaces.filter((one) => !slug || one.slug === slug);
    const { path } = teams.some(({ role }) => role === 'admin') ? people : decide;
    return c.redirect(slug ? link({ workspace: { slug } }, path) : `/admin/${path}`);
  });
  router.get('/admin/style.css', (c) =>
    c.body(CSS, 200, {
      'Content-Type': 'text/css; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    }),
  );
  // By the person's own cookie, so no browser and no proxy keeps it (HEADERS).
  router.get('/admin/theme-style.css', (c) =>
    c.body(getCookie(c, THEME_COOKIE, 'host') === 'light' ? LIGHT : '', 200, {
      'Content-Type': 'text/css; charset=utf-8',
    }),
  );
  router.get('/admin/fonts/:name', (c) => {
    const font = FONTS.get(c.req.param('name'));
    if (!font) return c.notFound();
    return c.body(font, 200, {
      'Content-Type': 'font/woff2',
      'Cache-Control': `public, max-age=${YEAR}, immutable`,
    });
  });
  // Changes how the page looks in this browser and nothing else, so it looks at no session: whoever
  // sees a screen has the button, also a person in a session for To decide alone.
  router.post('/admin/theme/:colors', (c) => {
    if (!isFromOwnPage(c)) throw new DomainError('forbidden', FROM_THERE);
    const colors = c.req.param('colors');
    if (colors !== 'light' && colors !== 'dark') return c.notFound();
    setCookie(c, THEME_COOKIE, colors, { ...MESSAGE, prefix: 'host', maxAge: YEAR });
    // Back to the page the button was on: a page of ours names itself (Referrer-Policy).
    const from = c.req.header('referer') ?? '';
    const { pathname, search } = new URL(URL.canParse(from) ? from : '/admin', c.req.url);
    return c.redirect(pathname.startsWith('/admin/') ? pathname + search : '/admin', 303);
  });

  for (const screen of screens) {
    router.get(`/admin/${screen.path}`, async (c) => {
      const url = new URL(c.req.url);
      const who = await visitor(c, deps);
      if (!who) return askToSignIn(c, deps, url.pathname + url.search);
      const { me } = who;
      const slug = c.req.query('workspace') || onlyWorkspace(me);
      if (!slug) return c.html(pickPage(screen, me));
      const admin = await opens(c, deps, who, slug, screen);
      const message = getCookie(c, MESSAGE_COOKIE, 'host');
      if (message) deleteCookie(c, MESSAGE_COOKIE, { ...MESSAGE, prefix: 'host' });
      const content = await screen.render(admin);
      return c.html(
        screenPage(admin, me, screen, html`${message ? flash(message) : ''}${content}`, signOut),
      );
    });

    for (const [name, action] of Object.entries(screen.actions ?? {})) {
      const path = `/admin/${formPath(screen.path, name)}` as const;
      /** The screen the form is on, with the workspace the form's address names, if any. */
      const back = (c: Context<AppEnv>) => {
        const slug = c.req.query('workspace');
        return slug ? link({ workspace: { slug } }, screen.path) : `/admin/${screen.path}`;
      };
      // Reached by the address bar, after a refused form left its path there.
      router.get(path, (c) => c.redirect(back(c)));
      router.post(path, async (c) => {
        // Before the cookie is looked at, so a refusal says nothing about it.
        if (!isFromOwnPage(c)) {
          throw new DomainError('forbidden', FROM_THERE);
        }
        const who = await visitor(c, deps);
        if (!who) return c.html(signInPage(deps, back(c)));
        const { me } = who;
        const form = await c.req.formData().catch(() => {
          throw new DomainError('invalid_request', 'The form did not arrive whole: send it again');
        });
        const slug = String(form.get('workspace') || c.req.query('workspace') || onlyWorkspace(me));
        const admin = await opens(c, deps, who, slug, screen);
        try {
          const { message, show, note, query } = await action(admin, form);
          if (show) {
            const content = html`${notice(note ? 'note' : 'done', message)}${show}
<p><a href="${link(admin, screen.path)}">Back to ${screen.title}</a></p>`;
            return c.html(screenPage(admin, me, screen, content, signOut, true));
          }
          const kept = { ...MESSAGE, prefix: 'host', maxAge: 60 } as const;
          setCookie(c, MESSAGE_COOKIE, `${note ? NOTE : ''}${message}`, kept);
          return c.redirect(link(admin, screen.path, query), 303);
        } catch (error) {
          const refusal = refusalOf(error);
          if (!refusal) throw error;
          const { code, message } = refusal;
          // As app.onError does for a refusal nobody caught.
          if (code === 'forbidden') {
            const route = routePath(c, -1);
            await recordDenied(deps.ctx.db, admin.caller, { method: c.req.method, route, code });
          }
          admin.refused = { form, message };
          const content = html`${notice('refused', message)}${await screen.render(admin)}`;
          return c.html(
            screenPage(admin, me, screen, content, signOut, true),
            ERROR_STATUS[code] as ContentfulStatusCode,
          );
        }
      });
    }
  }
  return router;
}
