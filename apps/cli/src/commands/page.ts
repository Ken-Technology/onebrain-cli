import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { ApiError, apiUrl, CliError, type Command, unwrap } from '../client.ts';
import { system32 } from '../private.ts';

const USAGE = 'Usage: onebrain page [--no-open]';

type Env = Record<string, string | undefined>;

/** What opens an address in this computer's browser, or null where nobody sits in front of one. */
export function openerOf(platform: string, env: Env): [string, ...string[]] | null {
  // Over ssh the browser would open on the other computer's screen.
  if (env.SSH_CONNECTION || env.SSH_TTY) return null;
  if (platform === 'darwin') return ['open'];
  // Not `start`: cmd would read an & in the address as the end of the command.
  if (platform === 'win32') return [system32('rundll32.exe'), 'url.dll,FileProtocolHandler'];
  return env.DISPLAY || env.WAYLAND_DISPLAY ? ['xdg-open'] : null;
}

/** Tests replace `open`. It answers whether something was started, not whether a page came up. */
export const browser = {
  open: (url: string, env: Env): Promise<boolean> => {
    const opener = openerOf(process.platform, env);
    if (!opener) return Promise.resolve(false);
    const [file, ...args] = opener;
    return new Promise((resolve) => {
      const child = spawn(file, [...args, url], {
        detached: true, // a browser that starts now outlives this command
        stdio: 'ignore',
        env: env as NodeJS.ProcessEnv,
      });
      child.once('error', () => resolve(false));
      child.once('spawn', () => resolve(true));
      child.unref();
    });
  },
};

export default {
  name: 'page',
  describe: `Open the page To decide in your browser, where you say who may see what One Brain was not sure about\n\n${USAGE}\n\nOn a server that signs people in itself it asks for an address with this machine's own key. That\naddress works once, for 15 minutes, and signs in whoever opens it, as the person this machine acts\nfor. Where people sign in at a provider, it opens the page and you sign in there.\nThe address is printed too, for a computer without a browser.\n\nOn a computer where other people have accounts of their own, use --no-open, which only prints the\naddress, and paste it into your browser: they can read the command that starts a browser.`,
  run: async (args, io) => {
    let printOnly = false;
    try {
      const { values } = parseArgs({ args, options: { 'no-open': { type: 'boolean' } } });
      printOnly = values['no-open'] === true;
    } catch {
      io.stderr(`${USAGE}\n`);
      return 2;
    }
    const { api } = await io.client({ needWorkspace: false });
    const page = await api
      .POST('/v1/device/page')
      .then(unwrap)
      .catch((error: unknown) => {
        if (!(error instanceof ApiError) || error.status !== 404) throw error;
        throw new CliError(
          `The One Brain server at ${apiUrl(io.env, io.home)} does not know onebrain page yet. Ask whoever runs it to update it.`,
        );
      });
    // It goes to a program of this computer, which would open a file or another app's address too.
    if (!URL.canParse(page?.url) || !/^https?:$/.test(new URL(page.url).protocol)) {
      throw new CliError('The server did not answer as One Brain does. Check its address.');
    }
    const { href } = new URL(page.url);
    // Before the browser: the address is there to copy, whatever happens to the browser.
    io.stdout(`${href}\n`);
    io.stdout(
      page.expiresAt
        ? 'This address works once, for 15 minutes, and signs in whoever opens it: send it to nobody.\n'
        : 'Sign in there to open the page To decide.\n',
    );
    io.stdout(
      !printOnly && (await browser.open(href, io.env))
        ? 'Opening it in your browser. If nothing opens, open it yourself.\n'
        : 'Open it in a browser.\n',
    );
    return 0;
  },
} satisfies Command;
