-- Web wiring, Stage 3, close 79f-2 (DEV-11994): the deleted list counts what a restore brings
-- back.
--
-- deleted_nodes (104-deleted.sql) counted every row of a delete's batch. restore_batch, in the
-- same file, leaves out the empty file the loop made for a new-file proposal that was superseded
-- while its folder was deleted: a file with no version and no pending proposal. So a folder that
-- held one was listed with one item more than its restore brought back. This file replaces
-- deleted_nodes of 104-deleted.sql, so it sorts after it; the only change is the count, which
-- leaves that file out by restore_batch's own rule. Same signature, columns and grants. Safe to
-- run again.

-- The delete roots of the current workspace the caller may restore, newest delete first, at
-- most p_limit. p_under keeps the roots at or under that path. (p_before, p_before_id) is the
-- last row of the page before. The candidates are walked newest first and the access rule is
-- asked only until the page is full: for a manager of everything that is one page of calls.
-- A file with no version is never a root: it has no body to bring back.
create or replace function deleted_nodes(p_under text, p_before timestamptz, p_before_id uuid,
                                         p_limit integer)
returns table (id uuid, kind text, name text, path text, visibility text,
               deleted_at timestamptz, deleted_us text, node_count integer)
language plpgsql stable security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  v_ws uuid := app_workspace_id();
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 201);
  v_found integer := 0;
  v_row record;
  v_level text;
begin
  -- An agent restores nothing. Inside a definer function access_level would give an owned
  -- agent its person's level, so the caller's own kind is asked first.
  if not exists (select 1 from principals p
                  where p.id = app_principal_id() and p.kind::text = 'user'
                    and p.deleted_at is null) then
    return;
  end if;
  for v_row in
    select n.id, n.kind::text as kind, n.name, n.path, n.visibility::text as visibility,
           n.deleted_at, n.ancestors, n.owner_principal_id, n.access::text as access
      from nodes n
     where n.workspace_id = v_ws
       and n.deleted_at is not null
       and n.deleted_at >= now() - interval '30 days'
       and (n.kind::text <> 'file' or coalesce(n.current_version, 0) > 0)
       and (n.parent_id is null
            or exists (select 1 from nodes p
                        where p.workspace_id = n.workspace_id and p.id = n.parent_id
                          and p.deleted_at is null))
       and (p_under is null or n.path = p_under or starts_with(n.path, p_under || '/'))
       and (p_before is null or (n.deleted_at, n.id) < (p_before, p_before_id))
     order by n.deleted_at desc, n.id desc
  loop
    v_level := access_level(v_row.id, v_row.ancestors, v_row.visibility,
                            v_row.owner_principal_id, v_row.access, false);
    continue when v_level is null
      or (v_row.kind = 'file' and v_level not in ('edit', 'manage'))
      or (v_row.kind <> 'file' and v_level <> 'manage');
    id := v_row.id;
    kind := v_row.kind;
    name := v_row.name;
    path := v_row.path;
    visibility := v_row.visibility;
    deleted_at := v_row.deleted_at;
    deleted_us := (extract(epoch from v_row.deleted_at) * 1000000)::bigint::text;
    -- What a restore brings back (restore_batch): not an empty file nobody's proposal waits on.
    select count(*)::int into node_count
      from nodes d
     where d.workspace_id = v_ws
       and (d.id = v_row.id or d.ancestors @> array[v_row.id])
       and d.deleted_at = v_row.deleted_at
       and not (d.kind::text = 'file' and coalesce(d.current_version, 0) = 0
                and not exists (select 1 from improvements i
                                 where i.workspace_id = v_ws and i.node_id = d.id
                                   and i.status = 'pending'));
    return next;
    v_found := v_found + 1;
    exit when v_found >= v_limit;
  end loop;
end $$;

revoke execute on function deleted_nodes(text, timestamptz, uuid, integer) from public;
grant execute on function deleted_nodes(text, timestamptz, uuid, integer) to onebrain_app;
