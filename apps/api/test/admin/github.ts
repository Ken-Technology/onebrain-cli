// A GitHub that knows a few accounts, for the tests of inviting people by username (DEV-39849).
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

type Account = { id: number; login: string; name?: string | null; type?: string };

/** `accounts` may change while it runs, as people rename themselves. `status` other than 200 is its bad day. */
export async function startGithub(accounts: Account[]) {
  const github = {
    accounts,
    status: 200,
    headers: {},
    asked: [] as string[],
    url: '',
    stop: async () => {},
  };
  const server = createServer((request, response) => {
    const [, kind, who = ''] = (request.url ?? '').split('/');
    github.asked.push(request.url ?? '');
    const found = github.accounts.find((one) =>
      kind === 'users' ? one.login.toLowerCase() === who.toLowerCase() : String(one.id) === who,
    );
    const status = github.status === 200 && !found ? 404 : github.status;
    response.writeHead(status, { 'Content-Type': 'application/json', ...github.headers });
    response.end(JSON.stringify(status === 200 ? { type: 'User', name: null, ...found } : {}));
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  github.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  github.stop = () => new Promise((done) => void server.close(() => done()));
  return github;
}
