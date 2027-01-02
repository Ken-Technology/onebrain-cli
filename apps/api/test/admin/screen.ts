// What the tests of a screen share: a stack with one team, its admin's session, and the page as a
// browser without scripts uses it, by its links and forms.
import type { Ctx } from '@onebrain/domain';
import { expect } from 'vitest';
import { createApp } from '../../src/app.ts';
import { SESSION_COOKIE, SESSION_HEADER } from '../../src/routes/session.ts';
import { type Stack, startStack } from '../acceptance/helpers.ts';

const ORIGIN = 'https://app.onebrain.test';
const OWN = { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' };

/** What a person sees after a page or a form: `text` without its tags, `html` as it came. */
export type Page = { status: number; html: string; text: string; headers: Headers };

export async function startScreen(settings: Partial<Ctx['env']> = {}) {
  const stack: Stack = await startStack();
  await stack.bootstrap('Kenso', 'owner@test', 'kenso');
  const theirs = stack.ctx as Ctx;
  const ctx: Ctx = { ...theirs, env: { ...theirs.env, ...settings } };
  const app = createApp({ ctx });
  const token = await stack.token('owner@test');
  const signIn = async (email: string) => {
    const response = await app.request(`${ORIGIN}/v1/session`, {
      method: 'POST',
      headers: {
        ...OWN,
        [SESSION_HEADER]: '1',
        Authorization: `Bearer ${await stack.token(email)}`,
      },
    });
    expect(response.status).toBe(204);
    return /=([^;]+)/.exec(response.headers.get('set-cookie') ?? '')?.[1] as string;
  };
  const session = `${SESSION_COOKIE}=${await signIn('owner@test')}`;
  const read = async (response: Response): Promise<Page> => {
    const html = await response.text();
    const text = html
      .replaceAll('<wbr>', '') // where an email may break
      .replace(/<[^>]*>/g, ' ')
      .replaceAll('&#39;', "'")
      .replace(/\s+/g, ' ');
    return { status: response.status, html, text, headers: response.headers };
  };
  const get = async (path: string, cookie = session) =>
    read(await app.request(`${ORIGIN}${path}`, { headers: { Cookie: cookie } }));

  return {
    stack,
    /** The app's own: a test may change its env, as an operator does and restarts. */
    ctx,
    api: stack.api(token),
    get,
    /** The cookie of a session this person starts, for `get` and `post`. */
    signIn: async (email: string) => `${SESSION_COOKIE}=${await signIn(email)}`,
    /** Sends a form and follows where it leads, as a browser does. */
    async post(
      path: string,
      fields: Record<string, string | string[]>,
      cookie = session,
    ): Promise<Page> {
      const body = new URLSearchParams({ workspace: 'kenso' });
      for (const [name, value] of Object.entries(fields)) {
        for (const one of [value].flat()) body.append(name, one);
      }
      const response = await app.request(`${ORIGIN}${path}`, {
        method: 'POST',
        headers: { ...OWN, Cookie: cookie },
        body,
      });
      if (response.status !== 303) return read(response);
      const message = response.headers.getSetCookie()[0]?.split(';')[0];
      return get(response.headers.get('location') as string, `${cookie}; ${message}`);
    },
    /** The detail of the newest audit event of this action. */
    async lastEvent(action: string): Promise<unknown> {
      const [event] = await stack.adminSql`
        select detail from audit_events where action = ${action} order by seq desc limit 1`;
      return event?.detail;
    },
  };
}
export type Screen = Awaited<ReturnType<typeof startScreen>>;
