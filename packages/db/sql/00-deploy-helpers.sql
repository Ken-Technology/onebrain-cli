-- How a re-run of this folder leaves a table alone when nothing about it changed (DEV-14240).
-- migrate.ts runs every file again, in one transaction, whenever one of them changed. Run bare,
-- `alter table ... enable row level security`, `drop policy` + `create policy` and `drop trigger` +
-- `create trigger` take an access exclusive lock on their table even when they change nothing, and
-- `create index if not exists` a share lock. A re-run then waited behind live requests on every
-- table and lost deadlocks to them. So the files make these through the helpers below:
-- - row_security(table) enables and forces row-level security where it is not yet on.
-- - index(statement) runs a `create [unique] index if not exists <name> on <table> ...` only when no
--   relation in the table's schema has that name, and refuses to on a table of over 100,000 rows: build that one by hand
--   first, concurrently (the error gives the statement). It refuses an invalid index of that name,
--   which a failed concurrent build leaves, with the drop to run first.
-- - policy(table, name, statement) and trigger(table, name, statement) drop the policy or trigger of
--   that name and run the statement, unless the one there now is what the statement makes: the
--   statement runs on an empty copy of the table's columns first, which no request uses, and the
--   two definitions are compared. The statement names its table right after `on` the way Postgres
--   prints it (`on organizations`, not `on public.organizations`), or they refuse it.
-- - drop(kind, table, name) removes the policy or trigger of that name. To rename one, drop() the
--   old name and state the new one.
-- Inside migrate.ts's transaction (onebrain_deploy.defer = on) policy(), trigger() and drop() only
-- note what they were given, the last one for a name wins, and apply_definitions() makes them at
-- the end: a policy that several files replace in turn is compared with what the last of them says.
-- It compares every one first, which locks nothing a request waits for, then locks the tables of
-- those that differ, all or none (lock_together()), and only then makes them: a table stays locked
-- for the few that changed, not while the other 200 are compared or while another table is waited
-- for. It waits no longer than the shortest lock_timeout in effect where one of them was stated (102
-- sets its own). Called outside it, they act at once.
-- So no file alters, renames, enables, disables or drops a policy or trigger bare: what an earlier
-- file noted would make it again at the end (a test in migrate.test.ts refuses such a statement).
-- And until the end, the database keeps the policies and triggers it had before the run. A file
-- that states a policy or trigger again without a function or column, and then drops that function
-- or column or changes the column's type, runs `select onebrain_deploy.apply_definitions();` before
-- the drop: else the old policy still uses it and the drop fails (2BP01). So does a file whose
-- backfill needs a trigger that a `drop function ... cascade` removed and the file stated again.
-- They live in onebrain_deploy, which migrate.ts makes and the app roles cannot use.

-- The statements noted inside migrate.ts's transaction, emptied by apply_definitions().
create table if not exists onebrain_deploy.pending_definitions (
  seq integer generated always as identity,
  kind text not null,
  table_id oid not null,
  name text not null,
  statement text not null,
  lock_timeout text not null,
  primary key (kind, table_id, name)
);

-- The policy or trigger `p_name` on table `p_table` as the catalog has it, or null. A trigger's
-- definition names its table: `p_as` is the table name to write in its place.
create or replace function onebrain_deploy.definition_of(p_kind text, p_table oid, p_name text,
                                                         p_as text)
returns text language sql stable as $$
  select format('%s %s %s %L %L', p.polcmd, p.polpermissive, p.polroles,
                pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid))
    from pg_policy p
   where p_kind = 'policy' and p.polrelid = p_table and p.polname = p_name
  union all
  select format('%s %s',
                replace(pg_get_triggerdef(t.oid),
                        format(' ON %I.%I ', n.nspname, c.relname), format(' ON %s ', p_as)),
                t.tgenabled)
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
   where p_kind = 'trigger' and t.tgrelid = p_table and t.tgname = p_name and not t.tgisinternal
$$;

-- `p_statement` with its `on <table>` naming the empty copy definition_by() makes, in this schema
-- under the table's name. A statement that does not name the table right after `on` the way
-- Postgres prints it (`on organizations`, not `on public.organizations`) is refused: it could never
-- be compared, so it would be made again, with its table's exclusive lock, on every deploy.
create or replace function onebrain_deploy.on_copy(p_kind text, p_table oid, p_name text,
                                                   p_statement text)
returns text language plpgsql stable as $$
declare
  v_table text := p_table::regclass::text;
  v_copy text := format('onebrain_deploy.%I', (select c.relname from pg_class c where c.oid = p_table));
  v_statement text := regexp_replace(p_statement,
    '\mon\s+' || regexp_replace(v_table, '(\W)', '\\\1', 'g') || '(?=\s|$)', 'on ' || v_copy, 'i');
begin
  if v_statement = p_statement then
    raise exception 'The statement for % % must name its table as "on %", the way Postgres prints it: %',
      p_kind, p_name, v_table, left(regexp_replace(p_statement, '\s+', ' ', 'g'), 120);
  end if;
  return v_statement;
end $$;

-- What `p_statement` makes, made on an empty copy of the table's columns: the table itself is not
-- touched. Null when the statement fails on the copy. The copy has the table's name, in this
-- schema, so a subquery that names a column by its table reads the same; a table name in the
-- statement's expressions still means public's table, as this schema is not on the search path.
create or replace function onebrain_deploy.definition_by(p_kind text, p_table oid, p_name text,
                                                         p_statement text)
returns text language plpgsql as $$
declare
  v_table text := p_table::regclass::text;
  v_copy text := format('onebrain_deploy.%I', (select c.relname from pg_class c where c.oid = p_table));
  v_statement text := onebrain_deploy.on_copy(p_kind, p_table, p_name, p_statement);
  v_definition text;
begin
  begin
    execute format('create table %s (like %s)', v_copy, v_table);
    execute v_statement;
    v_definition := onebrain_deploy.definition_of(p_kind, v_copy::regclass, p_name, v_table);
    raise exception using errcode = 'OB999';  -- undoes the copy and what was made on it
  exception
    when sqlstate 'OB999' then null;
    when others then return null;
  end;
  return v_definition;
end $$;

-- Whether the database already has what `p_statement` makes, or has none of that name when the
-- statement is empty (drop()). It locks nothing that a request waits for.
create or replace function onebrain_deploy.stands(p_kind text, p_table oid, p_name text,
                                                  p_statement text)
returns boolean language plpgsql as $$
declare
  v_now text := onebrain_deploy.definition_of(p_kind, p_table, p_name, p_table::regclass::text);
begin
  if p_statement = '' or v_now is null then
    return p_statement = '' and v_now is null;
  end if;
  return coalesce(
    v_now = onebrain_deploy.definition_by(p_kind, p_table, p_name, p_statement), false);
end $$;

-- Makes the policy or trigger with `p_statement` in place of the one there now, or drops that one
-- when the statement is empty. Both take the table's exclusive lock.
create or replace function onebrain_deploy.replace_definition(p_kind text, p_table oid, p_name text,
                                                              p_statement text)
returns void language plpgsql as $$
declare
  v_table text := p_table::regclass::text;
begin
  execute format('drop %s if exists %I on %s', p_kind, p_name, v_table);
  if p_statement = '' then
    return;
  end if;
  execute p_statement;
  if onebrain_deploy.definition_of(p_kind, p_table, p_name, v_table) is null then
    raise exception 'The statement for % % on % made no % of that name',
      p_kind, p_name, v_table, p_kind;
  end if;
end $$;

-- replace_definition(), unless the database already has what the statement makes. True when it made
-- or dropped it.
create or replace function onebrain_deploy.make(p_kind text, p_table oid, p_name text,
                                                p_statement text)
returns boolean language plpgsql as $$
begin
  if onebrain_deploy.stands(p_kind, p_table, p_name, p_statement) then
    return false;
  end if;
  perform onebrain_deploy.replace_definition(p_kind, p_table, p_name, p_statement);
  return true;
end $$;

create or replace function onebrain_deploy.define(p_kind text, p_table text, p_name text,
                                                  p_statement text)
returns void language plpgsql as $$
begin
  if p_kind not in ('policy', 'trigger') then
    raise exception 'Not a policy or a trigger: %', p_kind;
  end if;
  if p_statement <> '' then
    perform onebrain_deploy.on_copy(p_kind, p_table::regclass, p_name, p_statement);
  end if;
  if current_setting('onebrain_deploy.defer', true) = 'on' then
    insert into onebrain_deploy.pending_definitions (kind, table_id, name, statement, lock_timeout)
    values (p_kind, p_table::regclass, p_name, p_statement, current_setting('lock_timeout'))
    on conflict (kind, table_id, name) do update
      set statement = excluded.statement, lock_timeout = excluded.lock_timeout;
  else
    perform onebrain_deploy.make(p_kind, p_table::regclass, p_name, p_statement);
  end if;
end $$;

create or replace function onebrain_deploy.policy(p_table text, p_name text, p_statement text)
returns void language sql as $$
  select onebrain_deploy.define('policy', p_table, p_name, p_statement)
$$;

create or replace function onebrain_deploy.trigger(p_table text, p_name text, p_statement text)
returns void language sql as $$
  select onebrain_deploy.define('trigger', p_table, p_name, p_statement)
$$;

create or replace function onebrain_deploy.drop(p_kind text, p_table text, p_name text)
returns void language sql as $$
  select onebrain_deploy.define(p_kind, p_table, p_name, '')
$$;

-- Takes the exclusive lock of every table in `p_tables`, all or none, in short tries, and gives up
-- with the last try's error once `p_within` has passed (null: never).
--
-- A request reads memories and then chunks, or the other way round. Locked one after the other, the
-- first table stayed locked while the second was waited for, and a request that held the second and
-- came to the first was a deadlock, which Postgres ends after a second by killing one of the two
-- (DEV-32609). So a try lasts 200 ms at most, well under that second, and one that fails lets go of
-- all it took: the exception block is a subtransaction.
--
-- With requests in both orders most tries fail, so what they cost decides whether one gets through
-- in time. Measured with 8 clients that send short requests without a pause: whole 200 ms tries that
-- always began with the same table never did in 5 s, these did. But they need a gap between
-- requests: 2 clients with requests of 300 ms in both orders and never a pause kept them out, and 6
-- clients with requests of up to 400 ms and pauses of up to 300 ms did not. A deploy that is kept
-- out on every attempt (LOCK_SCHEDULE, migrate.ts) fails with 55P03 and changes nothing, and the
-- next one tries again.
-- - Only the first table is waited for that long. Whoever keeps a later one for more than 50 ms is
--   most likely waiting for the first, and nothing but letting go helps.
-- - The next try begins with the table this one did not get.
-- - The pause is short: the requests that waited all move on at once, which leaves a moment when
--   none of them is between its two tables. It is random, so as not to miss that moment every time.
create or replace function onebrain_deploy.lock_together(p_tables oid[], p_within interval)
returns void language plpgsql as $$
declare
  v_until constant timestamptz := clock_timestamp() + p_within;
  v_tables oid[] := p_tables;
  v_try_until timestamptz;
  v_wait_ms integer;
  v_table oid;
begin
  loop
    begin
      v_try_until := least(clock_timestamp() + interval '200 milliseconds', v_until);
      v_wait_ms := 200;
      foreach v_table in array v_tables loop
        perform set_config('lock_timeout', greatest(1, least(v_wait_ms,
          ceil(1000 * extract(epoch from v_try_until - clock_timestamp()))))::integer::text, true);
        execute format('lock table %s in access exclusive mode', v_table::regclass);
        v_wait_ms := 50;
      end loop;
      return;
    exception when lock_not_available or deadlock_detected then
      if clock_timestamp() >= v_until then
        raise;
      end if;
      v_tables := array_prepend(v_table, array_remove(v_tables, v_table));
    end;
    perform pg_sleep(0.02 * random());
  end loop;
end $$;

-- Makes what the files noted so far and the database does not have yet, in the order they first
-- named each, and forgets the notes. A file calls it where a later step needs them made (see the top
-- of this file); migrate.ts calls it at the end. Returns what this and the earlier calls of the
-- transaction made or dropped, as `<kind> <name> on <table>`, for the log.
--
-- Compare, lock, make: three steps on purpose (DEV-32609). A lock taken here stays until the
-- transaction ends, and comparing all of them takes a second or more: made as it was met, a changed
-- policy on memories kept every read of memories waiting while the rest were compared. No definition
-- depends on another, so comparing them all first finds the same ones.
create or replace function onebrain_deploy.apply_definitions() returns text[]
language plpgsql as $$
declare
  r record;
  v_made text[] := coalesce(nullif(current_setting('onebrain_deploy.made', true), ''), '{}')::text[];
  v_lock_timeout text := current_setting('lock_timeout');
  v_tables oid[];
  v_within interval;
begin
  for r in select * from onebrain_deploy.pending_definitions order by seq loop
    perform set_config('lock_timeout', r.lock_timeout, true);
    if onebrain_deploy.stands(r.kind, r.table_id, r.name, r.statement) then
      delete from onebrain_deploy.pending_definitions p where p.seq = r.seq;
    end if;
  end loop;
  -- A lock_timeout of 0 is no limit.
  select array_agg(distinct p.table_id), min(nullif(p.lock_timeout, '0')::interval)
    into v_tables, v_within
    from onebrain_deploy.pending_definitions p;
  if v_tables is not null then
    perform onebrain_deploy.lock_together(v_tables, v_within);
  end if;
  for r in select * from onebrain_deploy.pending_definitions order by seq loop
    perform set_config('lock_timeout', r.lock_timeout, true);
    perform onebrain_deploy.replace_definition(r.kind, r.table_id, r.name, r.statement);
    v_made := v_made || format('%s %s on %s', r.kind, r.name, r.table_id::regclass);
  end loop;
  perform set_config('lock_timeout', v_lock_timeout, true);
  perform set_config('onebrain_deploy.made', v_made::text, true);
  delete from onebrain_deploy.pending_definitions;
  return v_made;
end $$;

create or replace function onebrain_deploy.row_security(p_table text) returns void
language plpgsql as $$
declare
  v_on boolean;
  v_forced boolean;
begin
  select c.relrowsecurity, c.relforcerowsecurity into v_on, v_forced
    from pg_class c where c.oid = p_table::regclass;
  if not v_on then
    execute format('alter table %s enable row level security', p_table::regclass);
  end if;
  if not v_forced then
    execute format('alter table %s force row level security', p_table::regclass);
  end if;
end $$;

-- A missing index on a table of over 100,000 rows is refused, never built here (DEV-17151): this
-- folder runs in one transaction while the old worker still runs, so the build would hold a SHARE
-- lock on the table until the run ends, and every write to it would wait, for minutes on a big
-- table (an HNSW or GIN index). The error gives the `create index concurrently` to run by hand
-- first; the name then exists, and this passes it. The rows are ANALYZE's estimate (reltuples). It
-- is -1 for a table never analyzed or vacuumed: one made in this run, or a partitioned table's
-- parent, which autovacuum never analyzes, however big its partitions (public has none). A test
-- database's tables are small. A statement whose table this cannot find is refused, so that no
-- index is built here unchecked, and so is an invalid index of that name in the table's schema,
-- with the drop to run first.
create or replace function onebrain_deploy.index(p_statement text) returns void
language plpgsql as $$
declare
  v_match text[] := regexp_match(p_statement,
    '^\s*create\s+(?:unique\s+)?index\s+if\s+not\s+exists\s+(\w+)\s+on\s+(?:only\s+)?("[^"]+"|[\w.]+)',
    'i');
  v_name text := v_match[1];
  v_table regclass := to_regclass(v_match[2]);
  v_rows real := (select c.reltuples from pg_class c where c.oid = v_table);
  -- An index is made in its table's schema.
  v_schema text := (select n.nspname from pg_class c join pg_namespace n on n.oid = c.relnamespace
                     where c.oid = v_table);
  v_index regclass;
  -- The statement to run by hand: as written, with `concurrently` after `index` and the whitespace
  -- around it trimmed, so a comment or a string in it means there what it means here. A comment on
  -- its last line would swallow the semicolon, which then gets a line of its own.
  v_by_hand text := regexp_replace(regexp_replace(p_statement, '^\s+|\s+$', '', 'g'),
    '^(create\s+(unique\s+)?index)', '\1 concurrently', 'i');
begin
  if v_name is null then
    raise exception 'Not a create index if not exists <name> on <table>: %', left(p_statement, 80);
  end if;
  if v_table is null then
    raise exception 'Cannot find the table of %: name it right after "on", as <table> or <schema>.<table>: %',
      v_name, left(p_statement, 120);
  end if;
  -- Unquoted, as the statement names it (v_name is \w+), so it folds to lower case as it did there.
  v_index := to_regclass(quote_ident(v_schema) || '.' || v_name);
  if v_index is not null then
    -- A concurrent build that failed or was cancelled leaves its index, invalid: no query uses it,
    -- and passing it would leave it so for good.
    if (select not i.indisvalid from pg_index i where i.indexrelid = v_index) then
      raise exception '% is an invalid index, as a failed concurrent build leaves one, so drop it by hand before this deploy, outside a transaction: %',
        v_name, format('drop index concurrently %I.%I;', v_schema,
                       (select c.relname from pg_class c where c.oid = v_index))
        using detail = 'Then deploy again, which builds it or gives the statement to build it by hand. '
          'If a build of it is still running (pg_stat_progress_create_index), wait for '
          'it to end instead.';
    end if;
    return;
  end if;
  if v_rows > 100000 then
    raise exception '% has about % rows, so % must be built by hand before this deploy, outside a transaction: %',
      v_table, to_char(v_rows, 'FM999,999,999,990'), v_name,
      v_by_hand || case when v_by_hand ~ '--[^\n]*$' then E'\n;' else ';' end
      using detail = format('Built here, inside migrate''s transaction, it would hold a SHARE lock on %s '
        'for the whole build, and every write to the table would wait. Run the statement '
        'with the admin connection (DATABASE_URL), outside a transaction, then deploy again. A concurrent '
        'build that fails leaves an invalid index: drop it and build again.', v_table);
  end if;
  execute p_statement;
end $$;

revoke execute on function onebrain_deploy.definition_of(text, oid, text, text),
  onebrain_deploy.on_copy(text, oid, text, text), onebrain_deploy.definition_by(text, oid, text, text),
  onebrain_deploy.stands(text, oid, text, text),
  onebrain_deploy.replace_definition(text, oid, text, text),
  onebrain_deploy.make(text, oid, text, text), onebrain_deploy.define(text, text, text, text),
  onebrain_deploy.policy(text, text, text), onebrain_deploy.trigger(text, text, text),
  onebrain_deploy.drop(text, text, text),
  onebrain_deploy.lock_together(oid[], interval), onebrain_deploy.apply_definitions(),
  onebrain_deploy.row_security(text),
  onebrain_deploy.index(text) from public;
