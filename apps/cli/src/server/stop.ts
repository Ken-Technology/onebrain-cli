import { CliError } from '../client.ts';

/** A terminal that is closed takes no more text. Without this, that would end the process. */
const ignore = () => {};

/**
 * Ctrl-C, closed terminal and shutdown signal the work, which puts things back. A second Ctrl-C
 * ends the process (a hung Docker).
 */
export function stopper(say: (line: string) => void) {
  const stop = new AbortController();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  const end = () => {
    for (const name of signals) process.off(name, heard);
  };
  const heard = (name: NodeJS.Signals) => {
    if (stop.signal.aborted) {
      if (name !== 'SIGINT') return; // a closed terminal may say so twice
      end();
      process.kill(process.pid, name);
      return;
    }
    say('Stopping. Wait until everything is put in order.');
    stop.abort(new CliError('It was stopped.'));
  };
  const listen = () => {
    for (const name of signals) process.on(name, heard);
    for (const out of [process.stdout, process.stderr])
      out.off('error', ignore).on('error', ignore);
  };
  return { signal: stop.signal, listen, end };
}
