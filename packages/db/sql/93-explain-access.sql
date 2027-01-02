-- Why a principal has the level it has on a node: the rules of access_level (30-access.sql), asked
-- about any principal, with the rule that decided. packages/domain/test/access/explain.test.ts
-- holds it to node_access and to readers_of (73-readers-of.sql): change none without the others.
-- Unlike access_level it also answers for someone who cannot sign in: a deleted principal, and a
-- person who is not a member (or an agent of one), have no access whatever their grants say.
--
-- Definer: it reads members, groups and grants for someone else. Who may ask: about yourself (the
-- caller or the person it acts for), or about anyone as a workspace admin. Anything else raises
-- OB403. It answers {"found": false} and nothing else for a principal or a node that is not here,
-- for a node the asker cannot read (unless the asker is an admin), and for a private node that is
-- not the asker's own, admins included. Safe to run again.
create or replace function explain_access(p_principal uuid, p_node uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_admin boolean := is_workspace_admin();
  v_asker uuid := app_acts_as();
  v_nothing constant jsonb := jsonb_build_object('found', false);
  v_p record;              -- the principal asked about
  v_n record;              -- the node
  v_who uuid;              -- whose access applies: an owned agent's person, else the principal
  v_gone boolean;          -- the principal, or the person it acts for, is deleted
  v_role text;             -- the member role of v_who, or null
  v_deleted boolean;       -- the node or a folder above it is deleted
  v_restricted_at uuid;    -- the nearest restricted folder on the way down, the node included
  v_grants jsonb := '[]'::jsonb;
  v_grant_level int := 0;  -- 0 none, 1 view, 2 edit, 3 manage
  v_role_level int;
  v_level int;
  v_reason text;
begin
  if not v_admin and p_principal is distinct from app_principal_id()
     and p_principal is distinct from v_asker then
    raise exception 'only a workspace admin asks about someone else' using errcode = 'OB403';
  end if;

  -- A person, or an agent of this workspace. An agent of another workspace is not here.
  select p.id, p.kind::text as kind, p.deleted_at is not null as deleted,
         p.owner_kind::text as owner_kind, p.owner_principal_id
    into v_p
    from principals p
   where p.id = p_principal and (p.kind::text = 'user' or p.workspace_id = v_ws);
  if not found then
    return v_nothing;
  end if;
  select n.visibility::text as visibility, n.owner_principal_id, n.ancestors || n.id as chain
    into v_n
    from nodes n
   where n.id = p_node and n.workspace_id = v_ws;
  if not found
     or (v_n.visibility = 'private' and v_n.owner_principal_id is distinct from v_asker)
     or (not v_admin and node_access(p_node) is null) then
    return v_nothing;
  end if;

  v_who := case when v_p.kind = 'agent' and v_p.owner_kind = 'user'
                then v_p.owner_principal_id else v_p.id end;
  v_gone := v_p.deleted or coalesce(
    (select o.deleted_at is not null from principals o where o.id = v_who), true);
  select m.role::text into v_role
    from workspace_members m
   where m.workspace_id = v_ws and m.principal_id = v_who;

  -- The way down: the node and every folder above it. A deeper path is longer than its
  -- ancestor's, so the longest restricted one is the nearest.
  select coalesce(bool_or(p.deleted_at is not null), false),
         (select r.id from nodes r
           where r.workspace_id = v_ws and r.id = any (v_n.chain) and r.access::text = 'restricted'
           order by length(r.path) desc limit 1)
    into v_deleted, v_restricted_at
    from nodes p
   where p.workspace_id = v_ws and p.id = any (v_n.chain);

  -- Every grant on the way down that reaches v_who, itself or through a group. Under me/ grants
  -- do not count, so none is listed.
  if v_n.visibility <> 'private' then
    select coalesce(jsonb_agg(jsonb_build_object(
             'grantId', g.id, 'nodeId', g.node_id, 'role', g.role::text,
             'through', case when g.grantee_kind::text = 'group' then 'group' else 'direct' end,
             'groupId', case when g.grantee_kind::text = 'group' then g.grantee_id end)
             order by length(gn.path), g.id), '[]'::jsonb),
           coalesce(max(case g.role::text when 'manage' then 3 when 'edit' then 2 else 1 end), 0)
      into v_grants, v_grant_level
      from grants g
      join nodes gn on gn.workspace_id = g.workspace_id and gn.id = g.node_id
     where g.workspace_id = v_ws
       and g.node_id = any (v_n.chain)
       and ((g.grantee_kind::text = 'principal' and g.grantee_id = v_who)
         or (g.grantee_kind::text = 'group' and g.grantee_id in (
               select gm.group_id from group_members gm
                where gm.workspace_id = v_ws and gm.principal_id = v_who)));
  end if;

  v_role_level := case
    when v_role = 'editor' and v_restricted_at is null then 2
    when v_role is not null and v_restricted_at is null then 1
    else 0 end;
  v_level := greatest(v_grant_level, v_role_level);
  if v_gone then
    v_level := 0;
    v_reason := 'principal_deleted';
  elsif v_role is null and (v_p.kind = 'user' or v_p.owner_kind = 'user') then
    v_level := 0;  -- sign-in refuses a person who is not a member, and an agent of one
    v_reason := 'not_member';
  elsif v_deleted then
    v_level := 0;
    v_reason := 'node_deleted';
  elsif v_n.visibility = 'private' then
    v_level := case when v_n.owner_principal_id = v_who then 3 else 0 end;
    v_reason := 'private_owner';
  elsif v_role = 'admin' then
    v_level := 3;
    v_reason := 'admin_role';
  elsif v_level = 0 then  -- no role reaches here and no grant; a workspace agent has no role
    v_reason := case when v_restricted_at is null then 'not_member' else 'restricted_no_grant' end;
  else
    v_reason := case when v_grant_level > v_role_level then 'grant' else 'member_role' end;
  end if;

  return jsonb_build_object(
    'found', true,
    'level', (array['none', 'view', 'edit', 'manage'])[v_level + 1],
    -- effective_write_policy_v2 is made in 204-stier-slice.sql; plpgsql looks it up when it runs.
    'writePolicy', effective_write_policy_v2(p_node),
    'subject', jsonb_build_object(
      'id', v_p.id, 'kind', v_p.kind, 'actsAs', case when v_who <> v_p.id then v_who end,
      'role', v_role, 'member', v_role is not null, 'deleted', v_gone),
    'restrictedAt', v_restricted_at,
    'grants', v_grants,
    'reason', v_reason);
end $$;

revoke execute on function explain_access(uuid, uuid) from public;
grant execute on function explain_access(uuid, uuid) to onebrain_app;
