/**
 * Commands this CLI once had, each with the command to use instead, if any. An old script or habit
 * gets a line that says so, not "unknown command".
 */
const RETIRED = new Map<string, string | null>([
  ['write', 'remember'],
  ['review', null],
  ['skills', null],
  ['digest', null],
  ['who', 'search'],
]);

/** The line a retired command answers, or null for any other word. */
export function retiredLine(name: string): string | null {
  const instead = RETIRED.get(name);
  if (instead === undefined) return null;
  const use = instead ? ` Use onebrain ${instead}.` : '';
  return `onebrain ${name} is gone: One Brain keeps memories only.${use}`;
}
