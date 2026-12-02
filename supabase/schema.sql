-- TaskList schema. Only the shared board login may read or write; public sign-up is turned off in Auth settings.
create table if not exists public.tasks (
  id text primary key check (id ~ '^[A-Za-z0-9._:-]{1,120}$'),
  title text not null check (length(title) between 1 and 600),
  source text not null default 'Manual' check (source in ('Meeting','Dashboard','Jira','Telegram','Chief of Staff','Manual')),
  status text not null default 'todo' check (status in ('todo','doing','blocked','done','deleted')),
  priority smallint not null default 3 check (priority between 1 and 3),
  rank double precision not null default 1e9,
  due date,
  raised date,
  from_label text check (length(from_label) <= 160),
  from_url text check (from_url is null or from_url ~ '^https://'),
  notes text check (length(notes) <= 4000),
  ids text[] not null default '{}',
  done_at timestamptz,
  updated_at timestamptz not null default now(),
  updated_by text not null default 'person' check (updated_by in ('person','claude'))
);
create index if not exists tasks_ids_gin on public.tasks using gin (ids);
create table if not exists public.board_meta (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.tasks enable row level security;
alter table public.board_meta enable row level security;
drop policy if exists board_login_tasks on public.tasks;
create policy board_login_tasks on public.tasks for all to authenticated
  using ((auth.jwt() ->> 'email') = 'taskboard@techtranspire.com')
  with check ((auth.jwt() ->> 'email') = 'taskboard@techtranspire.com');
drop policy if exists board_login_meta_read on public.board_meta;
create policy board_login_meta_read on public.board_meta for select to authenticated
  using ((auth.jwt() ->> 'email') = 'taskboard@techtranspire.com');
revoke all on public.tasks, public.board_meta from anon;
create or replace function public.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;
drop trigger if exists tasks_touch on public.tasks;
create trigger tasks_touch before update on public.tasks for each row execute function public.touch_updated_at();
do $$ begin
  if not exists (select 1 from pg_publication_tables where pubname='supabase_realtime' and tablename='tasks') then
    alter publication supabase_realtime add table public.tasks;
  end if;
end $$;
