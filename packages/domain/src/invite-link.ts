import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { builtInSignIn, type Env, loadEnv, requireSetting } from '@onebrain/core';
import { auditEvents, closeDb, createDb, type Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { DomainError } from './errors.ts';
import { type InviteKind, inviteUrl } from './identity/invites.ts';
import { hashWebSecret, newWebSecret } from './identity/web-credential.ts';

/** For a workspace of another name than the server's settings say, and for one that was deleted. */
export const NO_WORKSPACE = 'That workspace is not on this server, or was deleted';

/**
 * How the first admin gets in, and one who lost every session. Runs as onebrain_owner, so whoever may run it
 * could change the database anyway. Without an email it is for the one admin; with several the error names
 * them. A DomainError is for the person running it.
 */
export async function inviteLink(options: {
  databaseUrl: string;
  env: Pick<Env, 'PUBLIC_URL' | 'OIDC_ISSUER'>;
  workspace: string;
  email?: string | undefined;
  kind: InviteKind;
}): Promise<string> {
  const { env, kind } = options;
  if (!builtInSignIn(env)) {
    throw new DomainError(
      'not_found',
      'OIDC_ISSUER is set: people sign in there, and an invite link opens nothing',
    );
  }
  const secret = newWebSecret();
  const db = createDb(options.databaseUrl, { max: 1 });
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local role onebrain_owner`);
      // First, and in a sentence of its own. Without it the answer is that the person is no member,
      // and whoever reads that looks for the fault in the person.
      const [there] = await tx.execute(sql`
        select 1 from workspaces
         where slug = ${options.workspace} and delete_requested_at is null`);
      if (!there) throw new DomainError('not_found', NO_WORKSPACE);
      const email = options.email?.trim().toLowerCase() ?? (await onlyAdmin(tx, options.workspace));
      const [made] = await tx.execute<{ id: string; workspace: string; person: string }>(sql`
        select i.id, w.id as workspace, p.id as person
          from workspaces w
          join principals p on p.kind = 'user' and p.email = ${email}
         cross join lateral add_invite(w.id, p.id, ${kind}::text, ${hashWebSecret(secret)}::text,
                                       null) i
         where w.slug = ${options.workspace} and w.delete_requested_at is null`);
      if (!made) {
        throw new DomainError(
          'not_found',
          kind === 'page'
            ? 'No admin of that workspace has this email'
            : 'No member of that workspace has this email',
        );
      }
      await tx.insert(auditEvents).values({
        workspaceId: made.workspace,
        actorPrincipalId: made.person,
        action: 'invite.create',
        resourceKind: 'invite',
        resourceId: made.id,
        requestId: `invite-link:${randomUUID()}`,
        detail: { kind, principalId: made.person, by: 'server' },
      });
    });
  } finally {
    await closeDb(db);
  }
  return inviteUrl(env, kind, secret);
}

async function onlyAdmin(tx: Tx, workspace: string): Promise<string> {
  const admins = await tx.execute<{ email: string }>(sql`
    select p.email from workspaces w
      join workspace_members m on m.workspace_id = w.id and m.role = 'admin'
      join principals p on p.id = m.principal_id
     where w.slug = ${workspace} and w.delete_requested_at is null
       and p.kind = 'user' and p.deleted_at is null and p.email is not null
     order by p.email`);
  const [one, ...others] = admins.map(({ email }) => email);
  if (!one) throw new DomainError('not_found', 'That workspace has no admin');
  if (others.length > 0) {
    throw new DomainError(
      'invalid_request',
      `There are several admins. Name one with --email: ${[one, ...others].join(', ')}`,
    );
  }
  return one;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      workspace: { type: 'string' },
      email: { type: 'string' },
      kind: { type: 'string' },
    },
  });
  const { workspace, email, kind } = values;
  const whose = kind === 'page' || (kind === 'connect' && email);
  if (!workspace || !whose) {
    console.error(
      'Usage: node packages/domain/src/invite-link.ts --workspace <slug> (--kind connect --email <member> | --kind page [--email <admin>])',
    );
    process.exit(2);
  }
  const env = loadEnv();
  const databaseUrl = requireSetting(env, 'DATABASE_URL');
  try {
    // Standard output is the link alone, so a script can capture it.
    console.log(await inviteLink({ databaseUrl, env, workspace, email, kind }));
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  }
}
