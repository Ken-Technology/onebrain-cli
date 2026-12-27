import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import page, { browser, openerOf } from '../src/commands/page.ts';
import { saveDevice } from '../src/device.ts';
import { type FakeReply, fakeApi, homeVars, testIo } from './helpers.ts';

const LINK = `https://brain.test/admin/enter/decide/${'s'.repeat(43)}`;
const PLAIN = 'https://brain.test/admin/decide?workspace=kenso';
const ONCE =
  'This address works once, for 15 minutes, and signs in whoever opens it: send it to nobody.';

const opened = vi.spyOn(browser, 'open');
beforeEach(() => {
  opened.mockReset().mockResolvedValue(true);
});

function run(reply: FakeReply) {
  const { api, calls } = fakeApi({ 'POST /v1/device/page': () => reply });
  const t = testIo({ api });
  saveDevice(t.home, {
    url: 'https://brain.test',
    workspace: 'kenso',
    key: 'ob_x',
    agentId: '11111111-1111-4111-8111-111111111111',
  });
  return { ...t, calls };
}
const link = { body: { url: LINK, expiresAt: '2026-12-25T10:15:00.000Z' } };
const refusal = (status: number, code: string, message: string) => ({
  status,
  body: { error: { code, message } },
});

describe('onebrain page', () => {
  it('opens the address in the browser, prints it too, and says what it is in one sentence', async () => {
    const t = run(link);
    expect(await page.run([], t.io)).toBe(0);
    expect(opened.mock.calls).toEqual([[LINK, t.io.env]]);
    expect(t.stdout()).toBe(
      `${LINK}\n${ONCE}\nOpening it in your browser. If nothing opens, open it yourself.\n`,
    );
    expect(t.stderr()).toBe('');
  });

  it('prints the address where there is no browser to open', async () => {
    opened.mockResolvedValue(false);
    const t = run(link);
    expect(await page.run([], t.io)).toBe(0);
    expect(t.stdout()).toBe(`${LINK}\n${ONCE}\nOpen it in a browser.\n`);
  });

  it('starts no browser with --no-open: the address is printed, and is on no command line', async () => {
    const t = run(link);
    expect(await page.run(['--no-open'], t.io)).toBe(0);
    expect(opened).not.toHaveBeenCalled();
    expect(t.stdout()).toBe(`${LINK}\n${ONCE}\nOpen it in a browser.\n`);
  });

  it('opens the plain address where people sign in at a provider, and calls it no link', async () => {
    const t = run({ body: { url: PLAIN, expiresAt: null } });
    expect(await page.run([], t.io)).toBe(0);
    expect(opened.mock.calls).toEqual([[PLAIN, t.io.env]]);
    expect(t.stdout()).toContain(`${PLAIN}\nSign in there to open the page To decide.\n`);
    expect(t.stdout()).not.toContain('works once');
  });

  it('says to update a server that does not know the route', async () => {
    const t = run(refusal(404, 'not_found', 'No such route'));
    await expect(page.run([], t.io)).rejects.toThrow(
      'The One Brain server at https://brain.test does not know onebrain page yet. Ask whoever runs it to update it.',
    );
    expect([t.stdout(), opened.mock.calls]).toEqual(['', []]);
  });

  it("passes on the server's refusal, and opens nothing", async () => {
    const words = 'Only a machine that a person connected can open their page';
    const t = run(refusal(403, 'forbidden', words));
    await expect(page.run([], t.io)).rejects.toThrow(words);
    expect([t.stdout(), opened.mock.calls]).toEqual(['', []]);
  });

  it('hands nothing to the browser but a web address', async () => {
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', '--help', undefined]) {
      const t = run({ body: { url, expiresAt: null } });
      await expect(page.run([], t.io)).rejects.toThrow('did not answer as One Brain does');
      expect([url, t.stdout(), opened.mock.calls]).toEqual([url, '', []]);
    }
  });

  it('takes nothing else', async () => {
    for (const args of [['decide'], ['--open'], ['--no-open=1'], ['--no-open', 'decide']]) {
      const t = run(link);
      expect([args, await page.run(args, t.io)]).toEqual([args, 2]);
      expect([t.stderr(), t.calls]).toEqual(['Usage: onebrain page [--no-open]\n', []]);
    }
    expect(opened).not.toHaveBeenCalled();
  });

  it('says that the server cannot be reached, as every command does', () => {
    const home = mkdtempSync(join(tmpdir(), 'onebrain-page-'));
    const cli = fileURLToPath(new URL('../src/index.ts', import.meta.url));
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, 'page'], {
      encoding: 'utf8',
      env: {
        ...homeVars(home),
        PATH: '',
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        ONEBRAIN_URL: 'http://127.0.0.1:9',
        ONEBRAIN_API_KEY: 'ob_x',
      },
    });
    expect([status, stdout]).toEqual([1, '']);
    expect(stderr).toMatch(/^error: cannot reach the One Brain API \(/);
  });
});

describe('the browser', () => {
  it('is found on each system, and not over ssh or without a screen', () => {
    expect(openerOf('darwin', {})).toEqual(['open']);
    // By its full path: Windows looks for a bare name in the folder the command is started in first.
    const [file, ...args] = openerOf('win32', {}) ?? [];
    expect(file?.replaceAll('/', '\\')).toMatch(/^[A-Z]:\\Windows\\System32\\rundll32\.exe$/i);
    expect(args).toEqual(['url.dll,FileProtocolHandler']);
    expect(openerOf('linux', { DISPLAY: ':0' })).toEqual(['xdg-open']);
    expect(openerOf('linux', { WAYLAND_DISPLAY: 'wayland-0' })).toEqual(['xdg-open']);
    expect(openerOf('linux', {})).toBeNull();
    for (const platform of ['darwin', 'win32', 'linux']) {
      const env = { DISPLAY: ':0', SSH_CONNECTION: '192.0.2.1 1 192.0.2.2 22' };
      expect(openerOf(platform, env)).toBeNull();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'answers that nothing opened when the program is missing',
    async () => {
      opened.mockRestore();
      expect(await browser.open(LINK, { DISPLAY: ':0', PATH: '/nowhere' })).toBe(false);
    },
  );
});
