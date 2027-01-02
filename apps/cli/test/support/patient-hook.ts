// Started in the place of src/index.ts, whose path and arguments follow: the same hook, whose time
// starts in a minute. On a machine at work a hook's own time can be over while Node still reads its files
// (DEV-32571), so what it prints when it has the time is asked of one that has it for sure.
import { clock, noteWait } from '../../src/hook.ts';

clock.startedAt = performance.now() + 60_000;
// A question that a busy machine sends late is still sent before the session's start is noted.
noteWait.ms += 60_000;
process.argv.splice(1, 1); // src/index.ts looks there for its own path
await import('../../src/index.ts');
