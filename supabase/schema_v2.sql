-- TaskList v2: the team work board (spaces, statuses, work types, items, comments, attachments, links, history).
-- Run in the Supabase SQL editor after supabase/schema.sql. Safe to re-run.
-- Access: a person may read or write only when their login is linked to a people row with role admin or member.
-- Logins are created by an admin in Supabase Auth (public sign-up stays off); a new login is linked to its person
-- automatically (public.link_user). The GitHub Actions (service role) may write imports and the daily feed; they
-- mark their writes with the x-tl-source request header so history records where a change came from.

create extension if not exists pgcrypto;

-- People ----------------------------------------------------------------------------------------------------------
create table if not exists public.people (
  id uuid primary key default gen_random_uuid(),
  display_name text not null check (length(display_name) between 1 and 120),
  email text unique check (email is null or email = lower(email)),
  user_id uuid unique references auth.users(id) on delete set null,
  role text not null default 'none' check (role in ('admin', 'member', 'none')),
  name_key text,
  jira_ids text[] not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists people_jira_ids on public.people using gin (jira_ids);
create index if not exists people_name_key on public.people (name_key);

-- Spaces, statuses, work types ------------------------------------------------------------------------------------
create table if not exists public.spaces (
  id text primary key check (id ~ '^[A-Z][A-Z0-9]{1,9}$'),
  name text not null check (length(name) between 1 and 80),
  position int not null default 0,
  next_number int not null default 1 check (next_number > 0),
  created_at timestamptz not null default now()
);
create table if not exists public.statuses (
  id uuid primary key default gen_random_uuid(),
  space_id text not null references public.spaces(id) on delete cascade,
  name text not null check (length(name) between 1 and 60),
  category text not null check (category in ('todo', 'doing', 'done')),
  position int not null default 0,
  unique (space_id, name)
);
create table if not exists public.work_types (
  id uuid primary key default gen_random_uuid(),
  space_id text not null references public.spaces(id) on delete cascade,
  name text not null check (length(name) between 1 and 60),
  level smallint not null default 0 check (level between -1 and 3),
  unique (space_id, name)
);

-- Items -----------------------------------------------------------------------------------------------------------
create table if not exists public.items (
  id uuid primary key default gen_random_uuid(),
  space_id text not null references public.spaces(id),
  number int not null check (number > 0),
  key text generated always as (space_id || '-' || number::text) stored,
  type_id uuid not null references public.work_types(id),
  parent_id uuid references public.items(id) on delete set null,
  title text not null check (length(btrim(title)) between 1 and 1000),
  description text check (length(description) <= 100000),
  status_id uuid not null references public.statuses(id),
  priority smallint not null default 3 check (priority between 1 and 5),
  assignee_id uuid references public.people(id) on delete set null,
  reporter_id uuid references public.people(id) on delete set null,
  departments text[] not null default '{}',
  due_date date,
  start_date date,
  rank text collate "C" not null check (rank ~ '^[0-9A-Za-z]{1,255}$'),
  fields jsonb not null default '{}' check (jsonb_typeof(fields) = 'object'),
  resolution text check (length(resolution) <= 60),
  resolved_at timestamptz,
  source text not null default 'app' check (source in ('app', 'jira', 'feed')),
  source_ids text[] not null default '{}',
  jira_id text unique,
  jira_updated timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (space_id, number),
  check (parent_id is null or parent_id <> id)
);
create index if not exists items_board on public.items (space_id, status_id, rank) where deleted_at is null;
create index if not exists items_parent on public.items (parent_id);
create index if not exists items_assignee on public.items (assignee_id);
create index if not exists items_source_ids on public.items using gin (source_ids);

create table if not exists public.comments (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.items(id) on delete cascade,
  author_id uuid references public.people(id) on delete set null,
  body text not null check (length(btrim(body)) between 1 and 50000),
  jira_id text unique,
  created_at timestamptz not null default now(),
  edited_at timestamptz,
  deleted_at timestamptz
);
create index if not exists comments_item on public.comments (item_id, created_at);

create table if not exists public.attachments (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.items(id) on delete cascade,
  author_id uuid references public.people(id) on delete set null,
  filename text not null check (length(filename) between 1 and 255),
  mime text check (length(mime) <= 200),
  size bigint check (size >= 0),
  path text not null unique check (length(path) <= 500 and path ~ '^[A-Za-z0-9][A-Za-z0-9._/-]*$'),
  jira_id text unique,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index if not exists attachments_item on public.attachments (item_id);

create table if not exists public.links (
  id uuid primary key default gen_random_uuid(),
  outward text not null check (length(outward) between 1 and 60),
  inward text not null check (length(inward) between 1 and 60),
  from_id uuid not null references public.items(id) on delete cascade,
  to_id uuid not null references public.items(id) on delete cascade,
  jira_id text unique,
  created_at timestamptz not null default now(),
  check (from_id <> to_id),
  unique (from_id, to_id, outward)
);
create index if not exists links_to on public.links (to_id);

create table if not exists public.events (
  id bigserial primary key,
  item_id uuid not null references public.items(id) on delete cascade,
  actor_id uuid references public.people(id) on delete set null,
  at timestamptz not null default now(),
  field text not null check (length(field) between 1 and 80),
  old_value text,
  new_value text,
  source text not null default 'app' check (source in ('app', 'jira', 'feed', 'system')),
  jira_id text unique
);
create index if not exists events_item on public.events (item_id, at);

-- Helpers ---------------------------------------------------------------------------------------------------------
create or replace function public.is_service() returns boolean language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '') = 'service_role'
$$;
create or replace function public.me() returns uuid language sql stable security definer set search_path = public as $$
  select id from public.people where user_id = auth.uid() and role in ('admin', 'member')
$$;
create or replace function public.is_member() returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.people where user_id = auth.uid() and role in ('admin', 'member'))
$$;
create or replace function public.is_admin() returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.people where user_id = auth.uid() and role = 'admin')
$$;
create or replace function public.request_source() returns text language sql stable as $$
  select case
    when not public.is_service() then 'app'
    when lower(coalesce(nullif(current_setting('request.headers', true), '')::jsonb ->> 'x-tl-source', '')) in ('jira', 'feed')
      then lower(nullif(current_setting('request.headers', true), '')::jsonb ->> 'x-tl-source')
    else 'system' end
$$;
create or replace function public.priority_label(p smallint) returns text language sql immutable as $$
  select case p when 1 then 'Highest' when 2 then 'High' when 3 then 'Medium' when 4 then 'Low' when 5 then 'Lowest' end
$$;

-- Item rules ------------------------------------------------------------------------------------------------------
create or replace function public.items_before_write() returns trigger language plpgsql security definer set search_path = public as $$
declare
  svc boolean := public.is_service();
  cat text; sname text; tlevel smallint; plevel smallint; pspace text;
begin
  if tg_op = 'UPDATE' and not svc then
    new.id := old.id; new.space_id := old.space_id; new.number := old.number; new.source := old.source;
    new.source_ids := old.source_ids; new.jira_id := old.jira_id; new.jira_updated := old.jira_updated;
    new.created_at := old.created_at; new.reporter_id := old.reporter_id;
  end if;
  if tg_op = 'INSERT' then
    if new.number is null or not svc then
      update public.spaces set next_number = next_number + 1 where id = new.space_id returning next_number - 1 into new.number;
      if new.number is null then raise exception 'Unknown space %', new.space_id; end if;
    else
      update public.spaces set next_number = greatest(next_number, new.number + 1) where id = new.space_id;
    end if;
    if not svc then
      new.source := 'app'; new.source_ids := '{}'; new.jira_id := null; new.jira_updated := null;
      new.created_at := now(); new.deleted_at := null; new.reporter_id := public.me();
    end if;
  end if;

  select s.category, s.name into cat, sname from public.statuses s where s.id = new.status_id and s.space_id = new.space_id;
  if cat is null then raise exception 'That status does not belong to space %', new.space_id; end if;
  select w.level into tlevel from public.work_types w where w.id = new.type_id and w.space_id = new.space_id;
  if tlevel is null then raise exception 'That work type does not belong to space %', new.space_id; end if;
  if new.parent_id is not null then
    select w.level, i.space_id into plevel, pspace from public.items i join public.work_types w on w.id = i.type_id where i.id = new.parent_id;
    if pspace is not null and (pspace <> new.space_id or plevel <= tlevel) then
      raise exception 'A % item cannot sit under that parent', (select name from public.work_types where id = new.type_id);
    end if;
  end if;

  new.title := btrim(new.title);
  new.departments := coalesce((select array_agg(distinct d order by d) from (
    select upper(btrim(x)) as d from unnest(new.departments) as x) s where d <> '' and length(d) <= 40), '{}');
  if cardinality(new.departments) > 12 then raise exception 'An item can have at most 12 departments'; end if;

  if cat = 'done' then
    if tg_op = 'INSERT' or old.status_id is distinct from new.status_id then
      if not svc or new.resolved_at is null then new.resolved_at := now(); end if;
      if not svc or new.resolution is null then new.resolution := sname; end if;
    end if;
  else
    new.resolved_at := null; new.resolution := null;
  end if;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists items_before_write on public.items;
create trigger items_before_write before insert or update on public.items for each row execute function public.items_before_write();

-- History ---------------------------------------------------------------------------------------------------------
create or replace function public.items_history() returns trigger language plpgsql security definer set search_path = public as $$
declare
  src text := public.request_source();
  actor uuid := public.me();
  k text;
begin
  if src = 'jira' then return null; end if;
  if tg_op = 'INSERT' then
    insert into public.events (item_id, actor_id, field, new_value, source) values (new.id, coalesce(actor, new.reporter_id), 'created', left(new.title, 2000), src);
    return null;
  end if;
  if new.title is distinct from old.title then
    insert into public.events (item_id, actor_id, field, old_value, new_value, source) values (new.id, actor, 'title', left(old.title, 2000), left(new.title, 2000), src);
  end if;
  if new.description is distinct from old.description then
    insert into public.events (item_id, actor_id, field, old_value, new_value, source) values (new.id, actor, 'description', left(old.description, 2000), left(new.description, 2000), src);
  end if;
  if new.status_id is distinct from old.status_id then
    insert into public.events (item_id, actor_id, field, old_value, new_value, source) values (new.id, actor, 'status',
      (select name from public.statuses where id = old.status_id), (select name from public.statuses where id = new.status_id), src);
  end if;
  if new.type_id is distinct from old.type_id then
    insert into public.events (item_id, actor_id, field, old_value, new_value, source) values (new.id, actor, 'type',
      (select name from public.work_types where id = old.type_id), (select name from public.work_types where id = new.type_id), src);
  end if;
  if new.priority is distinct from old.priority then
    insert into public.events (item_id, actor_id, field, old_value, new_value, source) values (new.id, actor, 'priority', public.priority_label(old.priority), public.priority_label(new.priority), src);
  end if;
  if new.assignee_id is distinct from old.assignee_id then
    insert into public.events (item_id, actor_id, field, old_value, new_value, source) values (new.id, actor, 'assignee',
      (select display_name from public.people where id = old.assignee_id), (select display_name from public.people where id = new.assignee_id), src);
  end if;
  if new.departments is distinct from old.departments then
    insert into public.events (item_id, actor_id, field, old_value, new_value, source) values (new.id, actor, 'departments', array_to_string(old.departments, ', '), array_to_string(new.departments, ', '), src);
  end if;
  if new.due_date is distinct from old.due_date then
    insert into public.events (item_id, actor_id, field, old_value, new_value, source) values (new.id, actor, 'due date', old.due_date::text, new.due_date::text, src);
  end if;
  if new.start_date is distinct from old.start_date then
    insert into public.events (item_id, actor_id, field, old_value, new_value, source) values (new.id, actor, 'start date', old.start_date::text, new.start_date::text, src);
  end if;
  if new.parent_id is distinct from old.parent_id then
    insert into public.events (item_id, actor_id, field, old_value, new_value, source) values (new.id, actor, 'parent',
      (select key from public.items where id = old.parent_id), (select key from public.items where id = new.parent_id), src);
  end if;
  if (new.deleted_at is null) <> (old.deleted_at is null) then
    insert into public.events (item_id, actor_id, field, new_value, source) values (new.id, actor, case when new.deleted_at is null then 'restored' else 'deleted' end, null, src);
  end if;
  if new.fields is distinct from old.fields then
    for k in select x from (select jsonb_object_keys(old.fields) as x union select jsonb_object_keys(new.fields)) u order by 1 loop
      if (old.fields -> k) is distinct from (new.fields -> k) then
        insert into public.events (item_id, actor_id, field, old_value, new_value, source)
        values (new.id, actor, left(k, 80), left(old.fields ->> k, 2000), left(new.fields ->> k, 2000), src);
      end if;
    end loop;
  end if;
  return null;
end $$;
drop trigger if exists items_history on public.items;
create trigger items_history after insert or update on public.items for each row execute function public.items_history();

-- Comments and attachments ----------------------------------------------------------------------------------------
create or replace function public.comments_before_write() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if public.is_service() then return new; end if;
  if tg_op = 'INSERT' then
    new.author_id := public.me(); new.created_at := now(); new.edited_at := null; new.deleted_at := null; new.jira_id := null;
  else
    new.id := old.id; new.item_id := old.item_id; new.author_id := old.author_id; new.created_at := old.created_at; new.jira_id := old.jira_id;
    if new.body is distinct from old.body then new.edited_at := now(); end if;
  end if;
  return new;
end $$;
drop trigger if exists comments_before_write on public.comments;
create trigger comments_before_write before insert or update on public.comments for each row execute function public.comments_before_write();

create or replace function public.attachments_before_write() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if public.is_service() then return new; end if;
  if tg_op = 'INSERT' then
    new.author_id := public.me(); new.created_at := now(); new.deleted_at := null; new.jira_id := null;
    if new.path not like (select space_id || '/' from public.items where id = new.item_id) || '%' then
      raise exception 'Attachment path must start with the item''s space';
    end if;
  else
    new.id := old.id; new.item_id := old.item_id; new.author_id := old.author_id; new.path := old.path;
    new.created_at := old.created_at; new.jira_id := old.jira_id; new.filename := old.filename; new.size := old.size; new.mime := old.mime;
  end if;
  return new;
end $$;
drop trigger if exists attachments_before_write on public.attachments;
create trigger attachments_before_write before insert or update on public.attachments for each row execute function public.attachments_before_write();

create or replace function public.attachments_history() returns trigger language plpgsql security definer set search_path = public as $$
declare src text := public.request_source();
begin
  if src = 'jira' then return null; end if;
  if tg_op = 'INSERT' then
    insert into public.events (item_id, actor_id, field, new_value, source) values (new.item_id, coalesce(public.me(), new.author_id), 'attachment added', new.filename, src);
  elsif (new.deleted_at is null) <> (old.deleted_at is null) then
    insert into public.events (item_id, actor_id, field, new_value, source)
    values (new.item_id, public.me(), case when new.deleted_at is null then 'attachment restored' else 'attachment removed' end, new.filename, src);
  end if;
  return null;
end $$;
drop trigger if exists attachments_history on public.attachments;
create trigger attachments_history after insert or update on public.attachments for each row execute function public.attachments_history();

-- Linking logins to people, admin claim, merging duplicates -------------------------------------------------------
create or replace function public.link_user(uid uuid, mail text) returns void language plpgsql security definer set search_path = public as $$
declare e text := lower(btrim(mail)); k text; pid uuid; n int;
begin
  if uid is null or e is null or e = '' or e = 'taskboard@techtranspire.com' then return; end if;
  perform set_config('tl.trusted', '1', true);
  if exists (select 1 from public.people where user_id = uid) then return; end if;
  select id into pid from public.people where email = e;
  k := lower(substring(split_part(e, '@', 1) from '^[a-z]+'));
  if pid is null and k is not null and length(k) >= 3 then
    select count(*), (array_agg(id))[1] into n, pid from public.people where user_id is null and name_key = k;
    if n <> 1 then pid := null; end if;
  end if;
  if pid is null then
    insert into public.people (display_name, email, user_id, role, name_key)
    values (initcap(coalesce(k, split_part(e, '@', 1))), e, uid, 'member', k);
  else
    update public.people set user_id = uid, email = e, role = case when role = 'none' then 'member' else role end where id = pid;
  end if;
end $$;
create or replace function public.link_new_user() returns trigger language plpgsql security definer set search_path = public as $$
begin perform public.link_user(new.id, new.email); return new; end $$;
drop trigger if exists tl_link_new_user on auth.users;
create trigger tl_link_new_user after insert on auth.users for each row execute function public.link_new_user();

create or replace function public.claim_admin() returns boolean language plpgsql security definer set search_path = public as $$
begin
  perform pg_advisory_xact_lock(814201);
  if exists (select 1 from public.people where role = 'admin') then return false; end if;
  update public.people set role = 'admin' where user_id = auth.uid() and role = 'member';
  return found;
end $$;

create or replace function public.merge_people(keep uuid, drop_id uuid) returns void language plpgsql security definer set search_path = public as $$
declare d public.people;
begin
  if not public.is_admin() then raise exception 'Only an admin can merge people'; end if;
  perform set_config('tl.trusted', '1', true);
  if keep = drop_id then raise exception 'Pick two different people'; end if;
  select * into d from public.people where id = drop_id for update;
  if d.id is null or not exists (select 1 from public.people where id = keep) then raise exception 'Person not found'; end if;
  if d.user_id is not null and exists (select 1 from public.people where id = keep and user_id is not null) then
    raise exception 'Both people have a login; remove one login first';
  end if;
  update public.items set assignee_id = keep where assignee_id = drop_id;
  update public.items set reporter_id = keep where reporter_id = drop_id;
  update public.comments set author_id = keep where author_id = drop_id;
  update public.attachments set author_id = keep where author_id = drop_id;
  update public.events set actor_id = keep where actor_id = drop_id;
  delete from public.people where id = drop_id;
  update public.people p set
    jira_ids = (select coalesce(array_agg(distinct j), '{}') from unnest(p.jira_ids || d.jira_ids) j),
    user_id = coalesce(p.user_id, d.user_id), email = coalesce(p.email, d.email),
    role = case when 'admin' in (p.role, d.role) then 'admin' when 'member' in (p.role, d.role) then 'member' else 'none' end
  where p.id = keep;
end $$;

create or replace function public.people_guard() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if public.is_service() or current_setting('tl.trusted', true) = '1' then return new; end if;
  new.id := old.id; new.user_id := old.user_id; new.email := old.email; new.jira_ids := old.jira_ids; new.created_at := old.created_at;
  if old.role = 'admin' and new.role <> 'admin' and not exists (select 1 from public.people where role = 'admin' and id <> old.id) then
    raise exception 'The board needs at least one admin';
  end if;
  return new;
end $$;
drop trigger if exists people_guard on public.people;
create trigger people_guard before update on public.people for each row execute function public.people_guard();

-- Row-level security ----------------------------------------------------------------------------------------------
alter table public.people enable row level security;
alter table public.spaces enable row level security;
alter table public.statuses enable row level security;
alter table public.work_types enable row level security;
alter table public.items enable row level security;
alter table public.comments enable row level security;
alter table public.attachments enable row level security;
alter table public.links enable row level security;
alter table public.events enable row level security;

drop policy if exists people_read on public.people;
create policy people_read on public.people for select to authenticated using (public.is_member());
drop policy if exists people_admin on public.people;
create policy people_admin on public.people for update to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists spaces_read on public.spaces;
create policy spaces_read on public.spaces for select to authenticated using (public.is_member());
drop policy if exists statuses_read on public.statuses;
create policy statuses_read on public.statuses for select to authenticated using (public.is_member());
drop policy if exists statuses_admin on public.statuses;
create policy statuses_admin on public.statuses for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists work_types_read on public.work_types;
create policy work_types_read on public.work_types for select to authenticated using (public.is_member());

drop policy if exists items_read on public.items;
create policy items_read on public.items for select to authenticated using (public.is_member());
drop policy if exists items_insert on public.items;
create policy items_insert on public.items for insert to authenticated with check (public.is_member());
drop policy if exists items_update on public.items;
create policy items_update on public.items for update to authenticated using (public.is_member()) with check (public.is_member());

drop policy if exists comments_read on public.comments;
create policy comments_read on public.comments for select to authenticated using (public.is_member());
drop policy if exists comments_insert on public.comments;
create policy comments_insert on public.comments for insert to authenticated with check (public.is_member());
drop policy if exists comments_update on public.comments;
create policy comments_update on public.comments for update to authenticated using (public.is_member() and author_id = public.me()) with check (author_id = public.me());

drop policy if exists attachments_read on public.attachments;
create policy attachments_read on public.attachments for select to authenticated using (public.is_member());
drop policy if exists attachments_insert on public.attachments;
create policy attachments_insert on public.attachments for insert to authenticated with check (public.is_member());
drop policy if exists attachments_update on public.attachments;
create policy attachments_update on public.attachments for update to authenticated using (public.is_member()) with check (public.is_member());

drop policy if exists links_read on public.links;
create policy links_read on public.links for select to authenticated using (public.is_member());
drop policy if exists links_insert on public.links;
create policy links_insert on public.links for insert to authenticated with check (public.is_member());
drop policy if exists links_delete on public.links;
create policy links_delete on public.links for delete to authenticated using (public.is_member());

drop policy if exists events_read on public.events;
create policy events_read on public.events for select to authenticated using (public.is_member());

revoke all on public.people, public.spaces, public.statuses, public.work_types, public.items, public.comments,
  public.attachments, public.links, public.events from anon;
revoke insert, update, delete on public.events from authenticated;
revoke delete on public.items, public.comments, public.attachments, public.people, public.spaces, public.work_types from authenticated;
revoke all on function public.claim_admin(), public.merge_people(uuid, uuid), public.link_user(uuid, text) from public, anon;
grant execute on function public.claim_admin(), public.merge_people(uuid, uuid) to authenticated;

-- Attachment storage (private; files are served through short-lived signed URLs) -----------------------------------
insert into storage.buckets (id, name, public, file_size_limit)
values ('attachments', 'attachments', false, 52428800)
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit;
drop policy if exists tl_attachments_read on storage.objects;
create policy tl_attachments_read on storage.objects for select to authenticated using (bucket_id = 'attachments' and public.is_member());
drop policy if exists tl_attachments_insert on storage.objects;
create policy tl_attachments_insert on storage.objects for insert to authenticated with check (bucket_id = 'attachments' and public.is_member());

-- Realtime --------------------------------------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['items', 'comments', 'attachments'] loop
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- Link logins that already exist -----------------------------------------------------------------------------------
do $$
declare u record;
begin
  for u in select id, email from auth.users loop perform public.link_user(u.id, u.email); end loop;
end $$;

-- Attachment paths: Postgres caps regex repetition at 255, so the length is checked separately.
alter table public.attachments drop constraint if exists attachments_path_check;
alter table public.attachments add constraint attachments_path_check check (length(path) <= 500 and path ~ '^[A-Za-z0-9][A-Za-z0-9._/-]*$');

-- Board notes (last feed refresh, last import) are readable by every member.
drop policy if exists board_meta_members on public.board_meta;
create policy board_meta_members on public.board_meta for select to authenticated using (public.is_member());

-- Saved filters: every member sees them, the owner (or an admin) changes them; stars are personal.
create table if not exists public.filters (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default public.me() references public.people(id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 80),
  query jsonb not null default '{}' check (jsonb_typeof(query) = 'object' and length(query::text) <= 4000),
  created_at timestamptz not null default now()
);
create table if not exists public.filter_stars (
  filter_id uuid not null references public.filters(id) on delete cascade,
  person_id uuid not null default public.me() references public.people(id) on delete cascade,
  primary key (filter_id, person_id)
);
alter table public.filters enable row level security;
alter table public.filter_stars enable row level security;
drop policy if exists filters_read on public.filters;
create policy filters_read on public.filters for select to authenticated using (public.is_member());
drop policy if exists filters_insert on public.filters;
create policy filters_insert on public.filters for insert to authenticated with check (public.is_member() and owner_id = public.me());
drop policy if exists filters_update on public.filters;
create policy filters_update on public.filters for update to authenticated using (owner_id = public.me()) with check (owner_id = public.me());
drop policy if exists filters_delete on public.filters;
create policy filters_delete on public.filters for delete to authenticated using (owner_id = public.me() or public.is_admin());
drop policy if exists filter_stars_own on public.filter_stars;
create policy filter_stars_own on public.filter_stars for all to authenticated using (person_id = public.me()) with check (person_id = public.me());
revoke all on public.filters, public.filter_stars from anon;
