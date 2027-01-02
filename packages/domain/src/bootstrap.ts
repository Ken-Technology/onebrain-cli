import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { type Env, type KeyStore, loadEnv, requireSetting } from '@onebrain/core';
import {
  auditEvents,
  closeDb,
  createDb,
  organizationMembers,
  organizations,
  principals,
  workspaceMembers,
  workspaces,
} from '@onebrain/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { createWorkspaceKey } from './crypto/fields.ts';
import { LocalKeyStore } from './crypto/local-key-store.ts';
import { openKeyStore } from './crypto/open-key-store.ts';
import { isValidSlug, SLUG_PATTERN } from './identity/slugs.ts';
import { addSessionsFolder, SESSIONS_FOLDER } from './identity/workspaces.ts';

export type BootstrapOptions = {
  databaseUrl: string;
  keys: KeyStore;
  // KEY_RECOVERY_PUBLIC_KEY set: the new workspace's key gets its recovery copy, as through the API.
  env?: Pick<Env, 'KEY_RECOVERY_PUBLIC_KEY'>;
  org: string;
  ownerEmail: string;
  workspace?: string;
};

/**
 * Creates the first organization, its owner and, with `workspace`, a first workspace with its data
 * key and the folder its sessions are shared in. Runs as onebrain_owner over the admin connection.
 * Safe to run again: it reuses what exists, and changes nothing of it.
 */
export async function bootstrap(
  options: BootstrapOptions,
): Promise<{ organizationId: string; ownerPrincipalId: string; workspaceId: string | null }> {
  const email = options.ownerEmail.trim().toLowerCase();
  const slug = options.workspace;
  if (!email.includes('@')) {
    throw new Error('The owner email is not an email address');
  }
  if (slug !== undefined && !SLUG_PATTERN.test(slug)) {
    throw new Error(
      'A workspace slug is lowercase letters, digits and hyphens, 2 to 63 characters',
    );
  }
  const db = createDb(options.databaseUrl, { max: 1 });
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`set local role onebrain_owner`);

      const foundOwner = await tx
        .select({ id: principals.id })
        .from(principals)
        .where(eq(principals.email, email));
      const ownerPrincipalId =
        foundOwner[0]?.id ??
        (
          await tx
            .insert(principals)
            .values({ kind: 'user', displayName: email.split('@')[0] || email, email })
            .returning({ id: principals.id })
        )[0]?.id;
      if (!ownerPrincipalId) throw new Error('Could not create the owner');

      const foundOrg = await tx
        .select({ id: organizations.id })
        .from(organizations)
        .innerJoin(organizationMembers, eq(organizationMembers.organizationId, organizations.id))
        .where(
          and(
            eq(organizations.name, options.org),
            eq(organizationMembers.principalId, ownerPrincipalId),
          ),
        );
      let organizationId = foundOrg[0]?.id;
      if (!organizationId) {
        organizationId = (
          await tx
            .insert(organizations)
            .values({ name: options.org })
            .returning({ id: organizations.id })
        )[0]?.id;
        if (!organizationId) throw new Error('Could not create the organization');
        await tx
          .insert(organizationMembers)
          .values({ organizationId, principalId: ownerPrincipalId, role: 'owner' });
      }

      let workspaceId: string | null = null;
      if (slug !== undefined) {
        // The workspace of that slug that is not deleted: one an admin deleted frees it at the request, and is
        // never reused (DEV-19510).
        const foundWorkspace = await tx
          .select({ id: workspaces.id, organizationId: workspaces.organizationId })
          .from(workspaces)
          .where(and(eq(workspaces.slug, slug), isNull(workspaces.deleteRequestedAt)));
        if (foundWorkspace[0] && foundWorkspace[0].organizationId !== organizationId) {
          throw new Error(`The slug ${slug} is taken by another organization`);
        }
        workspaceId = foundWorkspace[0]?.id ?? null;
        if (!workspaceId) {
          // Only a new workspace: one that already holds a reserved word is reused like any other,
          // so running this again stays safe whatever its slug.
          if (!isValidSlug(slug)) {
            throw new Error(`The slug ${slug} is a reserved word: a new workspace cannot take it`);
          }
          workspaceId =
            (
              await tx
                .insert(workspaces)
                .values({ organizationId, name: options.org, slug, captureFolder: SESSIONS_FOLDER })
                .returning({ id: workspaces.id })
            )[0]?.id ?? null;
          if (!workspaceId) throw new Error('Could not create the workspace');
          await tx
            .insert(workspaceMembers)
            .values({ workspaceId, principalId: ownerPrincipalId, role: 'admin' });
          await createWorkspaceKey(tx, options, workspaceId);
          await tx
            .update(principals)
            .set({ currentWorkspaceId: workspaceId })
            .where(eq(principals.id, ownerPrincipalId));
          const requestId = `bootstrap:${randomUUID()}`;
          // The workspace's first audit event. Its folder's follows.
          await tx.insert(auditEvents).values({
            workspaceId,
            actorPrincipalId: ownerPrincipalId,
            action: 'workspace.create',
            resourceKind: 'workspace',
            resourceId: workspaceId,
            requestId,
          });
          await addSessionsFolder(tx, { workspaceId, principalId: ownerPrincipalId, requestId });
        }
      }
      return { organizationId, ownerPrincipalId, workspaceId };
    });
  } finally {
    await closeDb(db);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      org: { type: 'string' },
      'owner-email': { type: 'string' },
      workspace: { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  if (!values.org || !values['owner-email']) {
    console.error(
      'Usage: node packages/domain/src/bootstrap.ts --org <name> --owner-email <email> [--workspace <slug>] [--json]',
    );
    process.exit(2);
  }
  const env = loadEnv();
  // The key store is only used when a workspace is created: without one, no key is needed.
  const keys = values.workspace ? await openKeyStore(env) : new LocalKeyStore('');
  const result = await bootstrap({
    databaseUrl: requireSetting(env, 'DATABASE_URL'),
    keys,
    env,
    org: values.org,
    ownerEmail: values['owner-email'],
    ...(values.workspace ? { workspace: values.workspace } : {}),
  });
  // Standard output is the organization id alone, or with --json every id, so a script can capture it.
  console.log(values.json ? JSON.stringify(result) : result.organizationId);
}
