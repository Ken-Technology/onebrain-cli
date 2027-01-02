import { parentPort, workerData } from 'node:worker_threads';
import type { ThreadInput } from './async.ts';
import { redact } from './index.ts';

// The thread redactAsync (async.ts) starts for a long text: redact it, send the result, end.
const { text, rules } = workerData as ThreadInput;
parentPort?.postMessage(redact(text, rules));
