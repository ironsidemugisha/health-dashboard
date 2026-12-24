-- Private health dashboard: tables and access rules.
create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated, service_role;

create table private.config (k text primary key, v text not null);
insert into private.config values ('tz','America/New_York'), ('hr_keep_days','90'), ('hr_max','185');
alter table private.config enable row level security;

create function private.cfg(key text) returns text language sql stable security definer set search_path='' as
$$ select v from private.config where k = key and key in ('tz','hr_keep_days','hr_max') $$;

create function private.is_owner() returns boolean language sql stable security definer set search_path='' as
$$ select exists (select 1 from private.config where k='owner' and v = (select auth.uid())::text) $$;

-- Raw readings -------------------------------------------------------------
create table public.raw_samples (
  id uuid primary key, type text not null, start_at timestamptz not null, end_at timestamptz not null,
  value double precision, category smallint, source text not null, created_at timestamptz not null default now());
create index on public.raw_samples (type, end_at);

create table public.raw_hr (id uuid primary key, t timestamptz not null, bpm real not null, source text not null);
create index on public.raw_hr (t);

create table public.raw_workouts (
  id uuid primary key, type text not null, start_at timestamptz not null, end_at timestamptz not null,
  duration_s double precision not null, kcal double precision, distance_m double precision,
  avg_hr double precision, max_hr double precision, hr_derived boolean not null default false,
  source text not null, origin text not null default 'live');
create index on public.raw_workouts (start_at);

-- Daily values ---------------------------------------------------------------
-- Every source's own number for a metric and day; `daily` holds the one that is used.
create table public.candidates (
  day date not null, metric text not null, source text not null, origin text not null,
  value double precision not null, n int not null default 1, detail jsonb, updated_at timestamptz not null default now(),
  primary key (day, metric, source, origin));
create table public.daily (
  day date not null, metric text not null, value double precision not null, source text not null, detail jsonb,
  first_at timestamptz not null default now(), updated_at timestamptz not null default now(), primary key (metric, day));
create table public.workouts (
  id uuid primary key, day date not null, start_at timestamptz not null, end_at timestamptz not null, type text not null,
  duration_s double precision not null, kcal double precision, distance_m double precision, avg_hr double precision,
  effort double precision not null, load double precision not null, sources text[] not null, copies int not null);
create index on public.workouts (day);
create table public.scores (
  day date not null, kind text not null check (kind in ('final','forecast')), status text not null,
  score int, detail jsonb not null, updated_at timestamptz not null default now(), primary key (kind, day));
create table public.dirty_days (day date primary key);

-- Sync bookkeeping -----------------------------------------------------------
create table public.sources (
  key text primary key, kind text not null, last_received_at timestamptz, last_data_at timestamptz,
  first_seen_at timestamptz not null default now());
create table public.inventory (
  channel text not null, source text not null, type text not null, n bigint not null default 0,
  first_at timestamptz, last_at timestamptz, primary key (channel, source, type));
create table public.ingest_tokens (
  id bigint generated always as identity primary key, label text not null check (label in ('pulshealth','shortcut')),
  hash text not null unique check (hash ~ '^[0-9a-f]{64}$'), created_at timestamptz not null default now(),
  last_used_at timestamptz, revoked_at timestamptz);
create table public.push_subs (
  endpoint text primary key check (endpoint like 'https://%'), p256dh text not null, auth text not null,
  created_at timestamptz not null default now(), last_ok_at timestamptz);
create table public.alerts (
  id bigint generated always as identity, kind text not null, key text not null, title text not null, body text not null,
  created_at timestamptz not null default now(), tries int not null default 0, sent_at timestamptz, sent_to int,
  error text, primary key (kind, key));

-- Row-level security: one owner, nobody else ------------------------------------
do $$
declare t text;
begin
  foreach t in array array['raw_samples','raw_hr','raw_workouts','candidates','daily','workouts','scores','dirty_days',
                           'sources','inventory','ingest_tokens','push_subs','alerts'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('create policy owner_read on public.%I for select to authenticated using ((select private.is_owner()))', t);
  end loop;
  foreach t in array array['raw_workouts','candidates','dirty_days','inventory','ingest_tokens','push_subs'] loop
    execute format('grant insert, update on public.%I to authenticated', t);
    execute format('create policy owner_insert on public.%I for insert to authenticated with check ((select private.is_owner()))', t);
    execute format('create policy owner_update on public.%I for update to authenticated using ((select private.is_owner())) with check ((select private.is_owner()))', t);
  end loop;
  grant delete on public.push_subs to authenticated;
  create policy owner_delete on public.push_subs for delete to authenticated using ((select private.is_owner()));
end $$;

-- Sign-ups are closed: only the one-time setup call can create the owner.
create function private.block_signups() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if coalesce(new.raw_app_meta_data->>'claimed','') <> 'true' or exists (select 1 from private.config where k='owner') then
    raise exception 'sign-ups are closed';
  end if;
  return new;
end $$;
create trigger only_owner before insert on auth.users for each row execute function private.block_signups();
