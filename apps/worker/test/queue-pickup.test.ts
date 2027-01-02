// What starts a job of each queue (PICKUP in src/pickup.ts, DEV-35560): every queue has its line,
// and the ones that do not start at their insert are named here, each with why. A queue that is
// added, or one that changes its kind, fails here until the list below says so on purpose.
import { QUEUES } from '@onebrain/core';
import { expect, it } from 'vitest';
import { PICKUP, POLLED } from '../src/pickup.ts';

const of = (kind: (typeof PICKUP)[keyof typeof PICKUP]) =>
  Object.values(QUEUES)
    .filter((name) => PICKUP[name] === kind)
    .sort();

it('says for every queue what starts its jobs, and for no name that is not a queue', () => {
  expect(Object.keys(PICKUP).sort()).toEqual(Object.values(QUEUES).sort());
  for (const name of Object.values(QUEUES))
    expect(['notify', 'soon', 'look', 'poll']).toContain(PICKUP[name]);
});

it('polls the queues whose job counts on starting late, and starts no other late', () => {
  expect(of('poll')).toEqual(
    [
      QUEUES.erasure, // erases what is there, and a save that began before the request commits later
      QUEUES.keyRevoke, // deletes what a send that began before the revoke still writes
    ].sort(),
  );
  expect([...POLLED].sort()).toEqual(of('poll'));
  // A burst's messages share one job and one call to the model.
  expect(of('soon')).toEqual([QUEUES.messageCheck]);
  // A save's check waits for the vector its chunk job stores.
  expect(of('look')).toEqual([QUEUES.memoryVerify]);
  expect(of('notify')).toHaveLength(Object.values(QUEUES).length - 4);
});
