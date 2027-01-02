// Who a GitHub username is, asked of GitHub's public API without a key (60 questions an hour for the
// server: two for each person added, and one a day for each account whose page is opened). Only the
// admin page asks.
import { DomainError, type GithubAccount } from '@onebrain/domain';
import { z } from 'zod';

const WAIT_MS = 4_000;
/** A username, also one with an underscore that a company's GitHub gives (Enterprise Managed Users). */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;

/** What GitHub answers about an account, as far as we read it. */
const Account = z.object({
  id: z.number().int().positive(),
  login: z.string().regex(LOGIN),
  name: z.string().nullish(),
  type: z.string(),
});

/** A person's account at GitHub, with the name on their profile when they wrote one. */
export type GithubPerson = GithubAccount & { name: string | null };

/** The username in what somebody typed: also @ana, or the address of her profile. */
const loginIn = (typed: string): string =>
  typed
    .trim()
    .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '')
    .replace(/^@/, '')
    .replace(/\/$/, '');

/** Where GitHub keeps the picture of an account. */
export const AVATARS = 'https://avatars.githubusercontent.com';
/** None for another GitHub (GITHUB_API_URL): its numbers are its own, and there they name somebody else. */
export const avatarOf = (api: string, id: string): string | null =>
  new URL(api).hostname === 'api.github.com' ? `${AVATARS}/u/${id}?s=64&v=4` : null;

/** GitHub answers this server no more for now. It says until when, in seconds since 1970. */
function usedUp(response: Response): DomainError {
  const until = new Date(Number(response.headers.get('x-ratelimit-reset')) * 1000);
  const when =
    until.getTime() > Date.now() ? `after ${until.toISOString().slice(11, 16)} UTC` : 'in an hour';
  return new DomainError(
    'unavailable',
    `GitHub takes no more questions from this server for now. Try again ${when}, or add them by email`,
  );
}

async function ask(api: string, path: string): Promise<GithubPerson | null> {
  const unavailable = new DomainError(
    'unavailable',
    'GitHub did not answer. Try again in a minute, or add them by email',
  );
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(`${api.replace(/\/+$/, '')}/${path}`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'One-Brain' },
      signal: AbortSignal.timeout(WAIT_MS),
    });
    if (response.status === 404) return null;
    body = await response.json();
  } catch {
    throw unavailable;
  }
  if (response.headers.get('x-ratelimit-remaining') === '0' && !response.ok) throw usedUp(response);
  const account = Account.safeParse(body);
  if (!response.ok || !account.success) throw unavailable;
  const { id, login, name, type } = account.data;
  // An organization has a page like a person's, and nobody signs in as one.
  if (type !== 'User') return null;
  return { id: String(id), login, name: name?.trim() || null };
}

/** The person with this username. Says what is wrong with one that is nobody's. */
export async function githubPerson(api: string, typed: string): Promise<GithubPerson> {
  const login = loginIn(typed);
  if (!LOGIN.test(login)) {
    throw new DomainError('invalid_request', 'Write their GitHub username, such as octocat');
  }
  const found = await ask(api, `users/${login}`);
  if (!found) {
    throw new DomainError('not_found', `GitHub has no person called ${login}: check the spelling`);
  }
  return found;
}

/** The username an account has now, or null when GitHub does not say. */
export const githubLogin = (api: string, id: string): Promise<string | null> =>
  ask(api, `user/${id}`).then(
    (found) => found?.login ?? null,
    () => null,
  );
