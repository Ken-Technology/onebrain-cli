import { clientHooks, type OtherClient } from '../messages/client-hooks.ts';
import {
  captureMarker,
  child,
  contextMarkers,
  findHook,
  findMcpUrl,
  HOOK_TIMEOUT_S,
  parseHookInput,
  putClientHooks,
  removeCaptureHooks,
  type Shape,
  updateJson,
  upsertHook,
} from './files.ts';
import type { AgentClient, ClientName, ContextHooks, Env } from './index.ts';

type Doc = Record<string, unknown>;
type Place = (home: string, env?: Env) => string;

/** What differs between the clients in their hooks. */
export type Hooks = {
  name: ClientName;
  label: string;
  file: Place;
  shape: Shape;
  /** The events after a turn, at session start and end, and before a prompt (null: none). */
  events: { turn: string; start: string; end: string; prompt: string | null };
  /** 1 where it counts timeouts in seconds, 1000 in milliseconds. */
  perSecond: 1 | 1000;
  /** More fields a hook needs for its command. */
  handler?: (command: string) => Doc;
  /** What puts the message hooks in, or null where this system cannot run them. */
  messages: (node: string, cli: string) => ((doc: Doc) => void) | null;
};

/** Where the client keeps its MCP servers. */
export type Mcp = Pick<AgentClient, 'mcpUrl' | 'registerMcp' | 'registerStdioMcp'>;

/** The MCP servers of a client that keeps them in a JSON file, under `mcpServers`. */
export function jsonMcp(
  file: Place,
  http: (url: string, keyEnv: string | null) => Doc,
  stdio: (command: string, args: string[]) => Doc = (command, args) => ({ command, args }),
): Mcp {
  const register = (home: string, key: string, entry: Doc, env?: Env) => {
    const path = file(home, env);
    updateJson(path, (doc) => {
      child(doc, 'mcpServers')[key] = entry;
    });
    return path;
  };
  return {
    mcpUrl: (home, env) => findMcpUrl(file(home, env)),
    registerMcp: (home, server, env) =>
      register(home, server.name, http(server.url, server.keyEnv), env),
    registerStdioMcp: (home, { name: key, command, args }, env) =>
      register(home, key, stdio(command, args), env),
  };
}

/** The message hooks of a client that runs them with sh, which Windows has not. */
export const shMessages =
  (client: OtherClient, shape: Shape): Hooks['messages'] =>
  (node, cli) =>
    process.platform === 'win32'
      ? null
      : (doc) => putClientHooks(doc, shape, client, clientHooks(client, node, cli));

/** Puts the brief's hook and the recall's into a settings document, each in the place of the one there. */
export function putContextHooks(spec: Hooks, doc: Doc, hooks: ContextHooks): void {
  const { name, shape, events, perSecond, handler } = spec;
  const marker = contextMarkers(name);
  upsertHook(doc, shape, events.start, hooks.start, marker.start, {
    timeout: HOOK_TIMEOUT_S.start * perSecond,
    ...handler?.(hooks.start),
  });
  if (events.prompt === null) return;
  upsertHook(doc, shape, events.prompt, hooks.prompt, marker.prompt, {
    timeout: HOOK_TIMEOUT_S.prompt * perSecond,
    ...handler?.(hooks.prompt),
  });
}

export function hookClient(spec: Hooks, mcp: Mcp): AgentClient {
  const { name, label, file, shape, events, perSecond, handler } = spec;
  const mark = captureMarker(name);
  const edit = (home: string, env: Env | undefined, change: (doc: Doc) => void) => {
    const path = file(home, env);
    updateJson(path, change);
    return path;
  };
  return {
    name,
    label,
    mcpUrl: mcp.mcpUrl,
    registerMcp: mcp.registerMcp,
    registerStdioMcp: mcp.registerStdioMcp,
    installCaptureHooks: (home, command, env) =>
      edit(home, env, (doc) => {
        for (const event of [events.turn, events.start, events.end]) {
          upsertHook(doc, shape, event, command, mark, {
            timeout: HOOK_TIMEOUT_S.capture * perSecond,
            ...handler?.(command),
          });
        }
      }),
    removeCaptureHooks: (home, env) => removeCaptureHooks(file(home, env), name),
    installContextHooks: (home, hooks, env) => ({
      file: edit(home, env, (doc) => putContextHooks(spec, doc, hooks)),
      prompt: events.prompt !== null,
    }),
    installMessageHooks(home, node, cli, env) {
      const put = spec.messages(node, cli);
      return put ? edit(home, env, put) : null;
    },
    installedHook: (home, env) => findHook(file(home, env), shape, events.end, mark),
    readHook: parseHookInput,
  };
}
