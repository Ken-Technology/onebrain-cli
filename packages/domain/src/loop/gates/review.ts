/**
 * The status a loop proposal is created with in a folder whose effective write policy is an
 * explicit review: deferred, so the gate applies or drops it as anywhere else (S-tier D1). A
 * review folder still holds a person's or an agent's write for a reviewer (files/put.ts): that is
 * the admin's choice for people, not for the loop.
 */
export function reviewFolderStatus(): 'pending' | 'deferred' {
  return 'deferred';
}
