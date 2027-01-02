/** What a workspace slug looks like: lowercase letters, digits and hyphens, 2 to 63 characters. */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/;

/** Words no workspace slug may take: the web app's and API's first path segments. */
export const RESERVED_SLUGS: readonly string[] = [
  'signin',
  'signup',
  'invite',
  'auth',
  'not-invited',
  'onboarding',
  'desktop',
  'v1',
  'mcp',
  'assets',
  'healthz',
  'api',
  'static',
  'downloads',
  'admin',
];

/** Whether a new workspace may take this slug. */
export function isValidSlug(slug: string): boolean {
  return SLUG_PATTERN.test(slug) && !RESERVED_SLUGS.includes(slug);
}
