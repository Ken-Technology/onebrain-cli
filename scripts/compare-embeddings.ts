// Compares the local embedding model with a remote one over a question set. See "Compare embedding
// providers" in docs/measurements.md.
import { main } from '../apps/worker/src/compare.ts';

process.exitCode = await main(process.argv.slice(2), process.env);
