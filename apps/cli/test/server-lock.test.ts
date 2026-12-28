import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { type Answer, endStandIns } from './support/fake-docker.ts';
import {
  answers,
  bin,
  calls,
  command,
  contents,
  dir,
  env,
  err,
  give,
  HALT,
  hangingRestore,
  holdData,
  holdServer,
  home,
  locks,
  made,
  restored,
  run,
} from './support/restore-bench.ts';

// One run at a time changes the machine's server, whatever folder a command names. What a restore
// leaves that was killed is in server-restore-switch.test.ts.

const settings = (folder: string) => JSON.parse(contents(folder)['settings.json'] as string);
const COMMANDS = ['up', 'link', 'status', 'down', 'restore'] as const;
const go = (name: (typeof COMMANDS)[number], ...args: string[]) =>
  name === 'restore' ? run('--replace', ...args) : command(name, ...args);

describe.skipIf(process.platform === 'win32')('a machine has one server', () => {
  let other: string;
  beforeEach(() => {
    other = join(home, 'other');
  });

  it('shows every command a restore that runs in another folder, and no more once it is cut off', async () => {
    const held: [string, Answer][] = [['cat .*backup.json', { code: 1 }], ...holdServer()];
    const cut = await hangingRestore('pg_is_in_recovery', held, '--dir', other);
    calls();
    for (const name of [...COMMANDS, 'back'] as const) {
      expect(await (name === 'back' ? command('restore', '--back') : go(name)), name).toBe(1);
      expect(err).toContain(
        `Another run is changing this server (process ${cut.process.pid}), with the folder ${other}`,
      );
    }
    // None of them did anything: the restore has the server stopped, and it stays so.
    expect(calls().join('\n')).not.toMatch(/\b(up|down|run|stop)\b/);
    expect(contents()).toEqual(made?.files);
    await cut.end('SIGKILL');
    // It blocks nobody then. What it still ran ends with the server that is stopped.
    answers(...held);
    expect(await command('down'), err).toBe(0);
    expect(calls()).toEqual([HALT, 'down']);
    expect(await command('up'), err).toBe(0);
    expect(await go('restore', '--dir', other), err).toBe(0);
    expect(locks()).toEqual([]);
    expect(await command('up'), err).toBe(0);
  });

  it('leaves no docker behind that never came to its first line', async () => {
    answers(['^stuck', { hangs: true }]);
    const stuck = spawn(join(bin, 'docker'), ['stuck'], { stdio: 'ignore' });
    const ended = new Promise((done) => stuck.once('exit', (_, signal) => done(signal)));
    // It is there and does nothing, so it does not end by itself either.
    stuck.kill('SIGSTOP');
    expect(endStandIns()).toEqual([stuck.pid]);
    expect(await ended).toBe('SIGKILL');
  });

  it('looks again once an up is alone: a person may take long to answer', async () => {
    holdServer();
    const before = contents();
    const flags = ['--model', 'openai', '--model-key', '-'];
    const meanwhile = (what: () => unknown) =>
      give({
        stdin: async () => {
          await what();
          return 'sk-new';
        },
      });
    // A whole restore: this must not write the old settings into the server that is here now.
    meanwhile(() => run('--replace'));
    expect(await command('up', ...flags)).toBe(1);
    expect(err).toContain('Another run changed this server in the meantime');
    expect(contents()).toEqual(before);
    expect(settings(restored()).model).toEqual(JSON.parse(before['settings.json'] as string).model);
    expect(locks()).toEqual([]);
    // Another `up` that came to its end: nor over what that wrote.
    expect(await command('restore', '--back'), err).toBe(0);
    const changed = { ...settings(dir()), lines: [{ line: 2 }] };
    meanwhile(() => writeFileSync(join(dir(), 'settings.json'), JSON.stringify(changed)));
    expect(await command('up', ...flags)).toBe(1);
    expect(err).toContain('Another run changed this server in the meantime');
    expect(settings(dir())).toEqual(changed);
    expect(locks()).toEqual([]);
  });

  it('makes no new server over one that came while a person answered', async () => {
    give({
      stdin: async () => {
        holdData();
        return 'sk-new';
      },
    });
    const me = ['--email', 'boss@acme.test', '--team', 'Acme', '--model', 'openai'];
    const file = ['--recovery-key-file', 'new.pem'];
    expect(await command('up', ...me, '--model-key', '-', ...file)).toBe(1);
    expect(err).toContain('This machine holds the data of a One Brain server already');
    expect(existsSync(join(home, 'new.pem'))).toBe(false);
    expect(existsSync(dir())).toBe(false);
  });

  /** A run that holds the lock, or did. */
  const plant = (more: object) => {
    mkdirSync(join(bin, 'volumes'), { recursive: true });
    const link = { token: 'planted', pid: process.ppid, start: '', at: Date.now(), dir: other };
    writeFileSync(join(bin, 'volumes', 'onebrain_run'), JSON.stringify({ ...link, ...more }));
  };

  it('shows no recovery key while another run is at work', async () => {
    plant({});
    const flags = ['--email', 'boss@acme.test', '--team', 'Acme', '--recovery-key-file', 'new.pem'];
    expect(await command('up', '--dir', other, ...flags)).toBe(1);
    expect(err).toContain(`Another run is changing this server (process ${process.ppid})`);
    expect(existsSync(join(home, 'new.pem'))).toBe(false);
    expect(existsSync(other)).toBe(false);
  });

  it('is not held by a run that was killed, nor by one from before a restart', async () => {
    holdServer();
    const gone = spawnSync(process.execPath, ['--version']).pid;
    const dead: object[] = [{ pid: gone }, { at: 0 }];
    if (process.platform === 'linux') dead.push({ start: '1' }); // its number is another program's
    for (const link of dead) {
      plant(link);
      expect(await command('up'), JSON.stringify(link) + err).toBe(0);
      expect(locks()).toEqual([]);
    }
  });

  it('lets one of several runs in that start at the same moment, also after one that was killed', async () => {
    const at = (file: string) =>
      JSON.stringify(new URL(`../src/server/${file}`, import.meta.url).href);
    const racer = `import { docker } from ${at('docker.ts')};
      import { takeLock } from ${at('lock.ts')};
      const [folder, start] = process.argv.slice(1);
      while (Date.now() < Number(start));
      await takeLock(docker(process.env), folder).then(() => console.log('in'), (error) => console.log(error.message));
      setTimeout(() => {}, Math.max(0, Number(start) + 6000 - Date.now()));`;
    for (const killed of [false, true]) {
      if (killed) plant({ at: 0 });
      const start = String(Date.now() + 2000);
      const said = await Promise.all(
        Array.from({ length: 6 }, (_, index) => {
          const args = ['--input-type=module', '--eval', racer, join(home, `${index}`), start];
          const child = spawn(process.execPath, args, {
            env,
            stdio: ['ignore', 'pipe', 'inherit'],
          });
          let text = '';
          child.stdout.on('data', (part) => {
            text += part;
          });
          return new Promise<string>((done) => child.once('close', () => done(text.trim())));
        }),
      );
      expect(said.filter((text) => text === 'in')).toHaveLength(1);
      for (const text of said) expect(text).toMatch(/^in$|^Another run is changing this server/);
      // They are gone, and left nothing that is in the way.
      expect(await run('--replace'), err).toBe(0);
      expect(locks()).toEqual([]);
    }
  }, 120_000); // it waits 16 seconds by itself, and six processes start at once
});
