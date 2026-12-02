import { describe, expect, it } from 'vitest';
import type { Command } from '../src/client.ts';
import { loadCommands, main } from '../src/index.ts';
import { testIo } from './helpers.ts';

const fixtures = new URL('./fixtures/commands/', import.meta.url);

describe('command loader', () => {
  it('loads top-level command files and skips folders', async () => {
    const names = (await loadCommands(fixtures)).map((c) => c.name);
    expect(names).toEqual(['fail', 'hello']);
  });

  it('runs a command, strips the global --workspace flag and maps errors to exit codes', async () => {
    const commands = await loadCommands(fixtures);
    const t = testIo();
    expect(await main(['hello', '--workspace', 'x', 'ana'], t.io, commands)).toBe(0);
    expect(t.stdout()).toBe('hello ana\n');
    expect(await main(['fail'], t.io, commands)).toBe(1);
    expect(t.stderr()).toContain('error: not_found: No such file');
    expect(await main(['nope'], t.io, commands)).toBe(2);
    expect(await main(['hello', '--help'], t.io, commands)).toBe(0);
    expect(t.stdout()).toContain('Usage: onebrain hello <name>');
  });

  it("says it cannot reach the API only for fetch's own TypeError, fetch failed, and throws any other", async () => {
    const throwing = (error: Error) =>
      ({
        name: 'net',
        describe: 'Throws\n\nUsage: onebrain net',
        run: async () => {
          throw error;
        },
      }) satisfies Command;
    const t = testIo();
    const unreachable = new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    expect(await main(['net'], t.io, [throwing(unreachable)])).toBe(1);
    expect(t.stderr()).toBe('error: cannot reach the One Brain API (ECONNREFUSED)\n');

    const ours = new TypeError("Cannot read properties of undefined (reading 'slug')");
    await expect(main(['net'], testIo().io, [throwing(ours)])).rejects.toBe(ours);

    // A URL that does not parse is a setting to fix, not a crash. The API's own is named by
    // apiUrl before any request; this is any other, such as an issuer's.
    const badUrl = (() => {
      try {
        return new Request('not a url/token');
      } catch (error) {
        return error as TypeError;
      }
    })() as TypeError;
    const bad = testIo();
    expect(await main(['net'], bad.io, [throwing(badUrl)])).toBe(1);
    expect(bad.stderr()).toBe('error: not a valid URL (not a url/token)\n');
  });
});
