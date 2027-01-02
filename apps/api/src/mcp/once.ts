const made = new Map<string, unknown>();

/**
 * What describes a tool to every caller alike: its texts and its input. Made with the first request and
 * kept, as each request has a server of its own and its Zod schemas were half of what that costs. Nothing
 * of a request, its caller or their rights may go in here: that belongs in the tool's handler.
 */
export function once<T>(tool: string, describe: () => T): T {
  if (!made.has(tool)) made.set(tool, describe());
  return made.get(tool) as T;
}
