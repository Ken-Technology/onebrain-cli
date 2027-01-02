// Preloaded into a hook (hook-limit.test.ts): writes to NOTE_ORDER when its question goes out, when it
// loads what notes where the session starts, and when it is gone.
import { appendFileSync } from 'node:fs';
import { ClientRequest } from 'node:http';
import { registerHooks } from 'node:module';
import { clock } from '../../src/hook.ts';

const say = (what: string) => appendFileSync(process.env.NOTE_ORDER as string, `${what}\n`);
registerHooks({
  load(url, context, next) {
    if (url.endsWith('/capture/early.ts')) {
      say('note');
      if (endsAtNote) setImmediate(() => process.exit(0));
    }
    return next(url, context);
  },
});
// For a server whose connection never opens: the hook gets a minute more than its own time, and ends once
// it has loaded the note. A note that waited for the end of that time would not be there when the test stops it.
const endsAtNote = process.env.NOTE_ENDS === '1';
if (endsAtNote) clock.startedAt = performance.now() + 60_000;
const { end } = ClientRequest.prototype;
ClientRequest.prototype.end = function (this: ClientRequest, ...args: unknown[]) {
  say('question');
  return Reflect.apply(end, this, args);
};
process.on('exit', () => say('gone'));
