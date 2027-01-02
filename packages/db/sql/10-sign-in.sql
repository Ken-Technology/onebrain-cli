-- Sign-in runs before any workspace or principal is known, so it cannot go through the policies.
-- Each function does one named thing as onebrain_owner. Only onebrain_app may call them. A
-- deleted principal never signs in.

-- A person has several sign-ins (DEV-38976): the first in principals.subject, each further one in
-- principal_subjects. Whoever asks whose a subject is asks resolve_subject, never the column, so
-- every sign-in of a person counts alike everywhere.

select onebrain_deploy.row_security('principal_subjects');

-- 0000's default privileges gave the API and the worker all four on every new table. No role reads
-- or writes this one: the two functions below do.
revoke all on principal_subjects from onebrain_app, onebrain_worker, onebrain_loop;

-- Every table has a policy for the API role (packages/db/test/rls.test.ts). This one admits no row.
select onebrain_deploy.policy('principal_subjects', 'principal_subjects_app', $ddl$
create policy principal_subjects_app on principal_subjects for select to onebrain_app
  using (false)
$ddl$);

-- A person's GitHub account (github_accounts, DEV-39849) is theirs by its number, which Auth0 writes as
-- github|<number>. Either GitHub proved an address of the person (claim_principal), or an admin said
-- whose it is (link_github_account, 447-github-accounts.sql).
select onebrain_deploy.row_security('github_accounts');
revoke all on github_accounts from onebrain_app, onebrain_worker, onebrain_loop;
select onebrain_deploy.policy('github_accounts', 'github_accounts_app', $ddl$
create policy github_accounts_app on github_accounts for select to onebrain_app
  using (false)
$ddl$);

-- What an admin asked of a person who signs in already (447-github-accounts.sql).
select onebrain_deploy.row_security('ways_in_asked');
revoke all on ways_in_asked from onebrain_app, onebrain_worker, onebrain_loop;
select onebrain_deploy.policy('ways_in_asked', 'ways_in_asked_app', $ddl$
create policy ways_in_asked_app on ways_in_asked for select to onebrain_app
  using (false)
$ddl$);

-- Whoever gets a subject has signed in, whatever gave it: an issuer, or a link (380-invites.sql). Who had
-- one before this column has no time here until their subject changes or goes, and must_ask
-- (447-github-accounts.sql) takes the subject for it until then. So no migration fills the column.
create or replace function note_first_sign_in() returns trigger
  language plpgsql set search_path = public, pg_temp as $$
begin
  if new.signed_in_at is null
     and (new.subject is not null or tg_op = 'UPDATE' and old.subject is not null) then
    new.signed_in_at := now();
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('principals', 'principals_first_sign_in', $ddl$
  create trigger principals_first_sign_in before insert or update of subject on principals
    for each row execute function note_first_sign_in()
$ddl$);

-- The number in a subject github|<number>, or null for any other. 15 digits fit a JavaScript number.
create or replace function github_id_of(p_subject text) returns bigint
  language sql immutable set search_path = public, pg_temp as $$
  select case when p_subject ~ '^github\|[0-9]{1,15}$' then substr(p_subject, 8)::bigint end
$$;

-- The person bound to this issuer subject, or null.
create or replace function resolve_subject(p_subject text) returns uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select p.id from principals p
   where p.subject = p_subject and p.kind = 'user' and p.deleted_at is null
  union all
  select p.id from principal_subjects s join principals p on p.id = s.principal_id
   where s.subject = p_subject and p.kind = 'user' and p.deleted_at is null
  union all
  select p.id from github_accounts g join principals p on p.id = g.principal_id
   where g.github_id = github_id_of(p_subject) and p.kind = 'user' and p.deleted_at is null
$$;

-- The same for a token of the issuer. The first one of a GitHub account that an admin linked marks it
-- as used: the person has signed in.
create or replace function resolve_sign_in(p_subject text) returns uuid
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id uuid := resolve_subject(p_subject);
begin
  if v_id is not null and github_id_of(p_subject) is not null then
    update github_accounts g set used_at = now()
     where g.github_id = github_id_of(p_subject) and g.principal_id = v_id and g.used_at is null;
    if found then
      update principals p set signed_in_at = now() where p.id = v_id and p.signed_in_at is null;
    end if;
  end if;
  return v_id;
end $$;

-- The first sign-in with a subject: binds it to the person an admin added by email, whose address
-- the issuer verified. Null when nobody was added under that email, when the subject is somebody's
-- already (also a deleted person's), and in the two cases below.
--   A person with no subject gets this one as their first. So does one with a local: subject, which
--   is no issuer's: the built-in sign-in gave it (380-invites.sql), and a server that switches an
--   issuer on moves its people over here. Their web sessions end with the old subject.
--   A person who has one gets this as a further one, when it is of a provider they have none of yet:
--   the part before the first '|', as Auth0 writes it (google-oauth2|123, github|456). A second one
--   of a provider they have is refused, as the mailbox may have changed hands, and so is a subject
--   that names no provider. For the same reason a person who left every workspace gets no further
--   one, also after an admin added them again (invite_member, 20-identity.sql).
--   A person whose GitHub account is known, by a sign-in or by an admin's word, gets no second one.
create or replace function claim_principal(p_email text, p_subject text) returns uuid
  language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id uuid;
  v_first text;
  v_again timestamptz;
  v_provider text := split_part(p_subject, '|', 1);
begin
  -- A subject is in one of two tables, so no index alone keeps it one person's: one claim of it at
  -- a time. Then the person's row, so two claims for one person take turns too.
  perform pg_advisory_xact_lock(hashtextextended('sign-in:' || p_subject, 0));
  select p.id, p.subject, p.added_again_at into v_id, v_first, v_again from principals p
   where p.kind = 'user' and p.email = lower(p_email) and p.deleted_at is null
     for no key update;
  if v_id is null or exists (select 1 from principals p where p.subject = p_subject)
     or exists (select 1 from principal_subjects s where s.subject = p_subject)
     or exists (select 1 from github_accounts g where g.github_id = github_id_of(p_subject))
     or v_provider = 'github' and exists (select 1 from github_accounts g where g.principal_id = v_id) then
    return null;
  end if;
  if v_first is null and v_again is not null then
    return null; -- they signed in with a GitHub account an admin linked, and had left since
  end if;
  if v_first is null or v_first like 'local:%' then
    update principals p set subject = p_subject where p.id = v_id;
    insert into github_accounts (principal_id, github_id, used_at)
    select v_id, github_id_of(p_subject), now() where github_id_of(p_subject) is not null;
    return v_id;
  end if;
  if strpos(p_subject, '|') < 2 or split_part(v_first, '|', 1) = v_provider
     or v_again is not null
     or not exists (select 1 from workspace_members m where m.principal_id = v_id) then
    return null;
  end if;
  insert into principal_subjects (subject, principal_id) values (p_subject, v_id)
  on conflict do nothing; -- principal_subjects_provider_idx: they have one of this provider
  if not found then
    return null;
  end if;
  insert into github_accounts (principal_id, github_id, used_at)
  select v_id, github_id_of(p_subject), now() where github_id_of(p_subject) is not null;
  return v_id;
end $$;

-- The caller's role in one workspace, by slug. No row when it is not a member. A workspace an
-- admin deleted frees its slug at the request (DEV-19510: workspaces_slug_live_idx), so the slug
-- may name a live workspace and, until the worker's job removes them, some being deleted: the
-- live one wins, else the one marked last. So its members still reach a workspace being deleted at
-- its address (a repeat DELETE, GET until 404, DEV-19275) until a workspace of theirs takes the slug.
create or replace function resolve_membership(p_principal uuid, p_slug text)
  returns table (workspace_id uuid, slug text, role text)
  language sql stable security definer set search_path = public, pg_temp as $$
  select w.id, w.slug, m.role
    from workspaces w
    join workspace_members m on m.workspace_id = w.id
   where w.slug = p_slug and m.principal_id = p_principal
   order by w.delete_requested_at desc nulls first, w.id
   limit 1
$$;

revoke execute on function note_first_sign_in(), github_id_of(text), resolve_subject(text), resolve_sign_in(text),
  claim_principal(text, text), resolve_membership(uuid, text) from public;
grant execute on function resolve_subject(text), resolve_sign_in(text), claim_principal(text, text),
  resolve_membership(uuid, text) to onebrain_app;
