import { type AddressInfo, connect, createServer } from 'node:net';

/** Splits a stream of Postgres messages: `each` gets the type and the body of every whole one. */
const messages = (each: (type: string, body: Buffer) => void, starts: boolean) => {
  let rest = Buffer.alloc(0);
  let first = starts; // a client's first message has no type
  return (bytes: Buffer) => {
    rest = Buffer.concat([rest, bytes]);
    for (;;) {
      const head = first ? 0 : 1;
      if (rest.length < head + 4) return;
      const end = head + rest.readInt32BE(head);
      if (rest.length < end) return;
      if (!first) each(String.fromCharCode(rest[0] as number), rest.subarray(5, end));
      first = false;
      rest = rest.subarray(end);
    }
  };
};

/**
 * A way to the Postgres at `url` that writes down what goes through it, for one connection: the text
 * of each statement in order (`sent`, with BEGIN and COMMIT), how many transactions ended, and how
 * often the client waited for an answer. It counts what Postgres gets, whichever call sent it.
 *
 * `after` sets what happens when Postgres has run a statement and the client does not know it yet: a
 * change that another connection makes right then, or with 'lost' the connection breaks there, and the
 * client never gets that answer. `before` holds a statement back: Postgres gets it, and what the same
 * connection sent with it and behind it, once what this gives is done.
 */
export async function wire(url: string) {
  const { hostname, port } = new URL(url);
  let sent: string[] = [];
  let commits = 0;
  let trips = 0;
  let waits = true;
  let ran: Ran | undefined;
  let goes: Goes | undefined;
  const server = createServer((client) => {
    const postgres = connect(Number(port), hostname);
    // The statements Postgres has still to run, by the sync that ends them: it answers each sync once.
    const open: string[][] = [[]];
    let parsed = '';
    // A prepared statement is parsed once, under a name, and from then on only bound.
    const prepared = new Map<string, string>();
    let fresh = '';
    const asked = messages((type, body) => {
      const [first, second] = body.toString('utf8').split('\0') as [string, string];
      if (type === 'P') {
        parsed = second;
        fresh = first;
        prepared.set(first, second);
      }
      const again = type === 'B' && second !== '' && second !== fresh;
      if (type === 'B') {
        parsed = prepared.get(second) as string;
        fresh = '';
      }
      const text = type === 'Q' ? body.toString('utf8', 0, body.length - 1) : parsed;
      if (type === 'Q' || type === 'P' || again) sent.push(text);
      if (type === 'Q') open.splice(-1, 0, [text]);
      if (type === 'E') open.at(-1)?.push(parsed); // execute
      if (type === 'S') open.push([]);
    }, true);
    let done: string[] = [];
    const answered = messages((type, body) => {
      if (type === 'C') done.push(...(open[0]?.splice(0, 1) ?? [])); // it ran
      if (type === 'Z' && open.length > 1) open.shift();
      if (type === 'Z' && body.toString() === 'I') commits += 1; // ready again, in no transaction
    }, false);
    let gone: Promise<void> | undefined; // what was held back, and all behind it
    client.on('data', (bytes: Buffer) => {
      if (waits) trips += 1;
      waits = false;
      const had = sent.length;
      asked(bytes);
      if (!goes && !gone) return void postgres.write(bytes);
      const these = sent.slice(had);
      gone = (gone ?? Promise.resolve()).then(async () => {
        for (const statement of these) await goes?.(statement.replace(/\s+/g, ' ').trim());
        postgres.write(bytes);
      });
    });
    let passed = Promise.resolve();
    postgres.on('data', (bytes: Buffer) => {
      waits = true;
      answered(bytes);
      const these = done;
      done = [];
      passed = passed.then(async () => {
        for (const statement of these) {
          if ((await ran?.(statement.replace(/\s+/g, ' ').trim())) === 'lost') client.destroy();
        }
        if (!client.destroyed) client.write(bytes);
      });
    });
    client.on('close', () => postgres.destroy()).on('error', () => {});
    postgres.on('close', () => passed.then(() => client.destroy())).on('error', () => {});
  });
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  const through = new URL(url);
  through.hostname = '127.0.0.1';
  through.port = String((server.address() as AddressInfo).port);
  return {
    url: through.href,
    sent: () => sent.map((text) => text.replace(/\s+/g, ' ').trim()),
    commits: () => commits,
    trips: () => trips,
    reset: () => {
      sent = [];
      commits = 0;
      trips = 0;
    },
    after: (then?: Ran) => {
      ran = then;
    },
    before: (then?: Goes) => {
      goes = then;
    },
    close: () => server.close(),
  };
}

/** What a test does once Postgres ran `statement`. 'lost': the client never gets the answer. */
type Ran = (statement: string) => Promise<'lost' | undefined> | 'lost' | undefined;
/** What a test does before Postgres gets `statement`. */
type Goes = (statement: string) => Promise<unknown> | undefined;
