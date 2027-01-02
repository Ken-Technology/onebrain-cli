import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import type { Socket } from 'node:net';

/** How long a file store's client may take to connect, and to go with no byte moving either way. */
export type SilenceLimits = { connectMs: number; silenceMs: number };

/**
 * The bytes still waiting to leave on the TCP connection beneath a TLS socket, or 0. Over TLS a
 * write drains below the socket Node times, whose own queue stays the same for the whole drain;
 * `_parent` of its handle is the TCP handle (Node's lib/_tls_wrap.js). That is not a public field,
 * so where it is missing this reads 0 and the socket is closed as before: the HTTPS run of the
 * "keeps moving" test in cloud-silence.test.ts is what shows that a later Node moved it.
 */
const tcpQueued = (socket: Socket): number => {
  const tls = socket as unknown as { _handle?: { _parent?: { writeQueueSize?: unknown } } };
  const queued = tls._handle?._parent?.writeQueueSize;
  return typeof queued === 'number' ? queued : 0;
};

/**
 * The agent a file store's client connects through, for URLs of `protocol`. A socket that has not
 * connected in connectMs, or on which no byte has moved either way for silenceMs, is closed: the
 * call fails as on a dropped connection, and the client retries it the same way. An upload counts
 * as moving only when the kernel takes more of it into the connection's send buffer, which it does
 * about half that buffer (a few MB) at a time: an upload that moves at least that much per limit is
 * never cut, and a slower one can be. On plain TCP Node counts that as movement on the socket it
 * times; over TLS the timer is set again while the TCP queue beneath still changes, so there a
 * store that stops reading mid-upload is cut after up to about three limits. A socket the agent
 * keeps for the next request is closed when it sits idle that long, and gets silenceMs again when
 * it is reused, whatever shorter time a server's Keep-Alive header gave it.
 */
export function silenceAgent(protocol: string, limits: SilenceLimits): HttpAgent {
  const options = { keepAlive: true, timeout: limits.silenceMs };
  const agent = protocol === 'https:' ? new HttpsAgent(options) : new HttpAgent(options);
  const connect = agent.createConnection.bind(agent);
  agent.createConnection = (...args) => {
    const socket = connect(...args) as Socket;
    socket.setTimeout(limits.connectMs);
    socket.once('connect', () => socket.setTimeout(limits.silenceMs));
    let queued = 0;
    socket.on('timeout', () => {
      const now = tcpQueued(socket);
      if (now > 0 && now !== queued) {
        queued = now;
        socket.setTimeout(limits.silenceMs);
        return;
      }
      socket.destroy();
    });
    return socket;
  };
  const reuse = agent.reuseSocket.bind(agent);
  agent.reuseSocket = (socket, request) => {
    (socket as Socket).setTimeout(limits.silenceMs);
    reuse(socket, request);
  };
  return agent;
}
