-- ===========================================================================
-- StyleNow — database setup (Supabase, or any Postgres)
--
-- Run this whole file once in the Supabase SQL editor. It is safe to run
-- again at any time; it deletes no data.
--
-- How the database is used: ONLY the StyleNow server talks to it, through
-- DATABASE_URL (see docs/LAUNCH.md). Browsers never do. The Supabase project
-- is a Postgres host and nothing more — its public ("anon" / publishable) key
-- must not be able to read or write a single row. This file makes that true:
--
--   1. creates the server's tables with row-level security on and no policy,
--   2. closes the tables and functions of the old browser-direct mode, which
--      earlier versions of this file opened to the public key,
--   3. prints one line saying whether everything is closed.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. The server's tables.
--
-- stylenow_records: the server engine's state, one row per record (each
--   booking, salon, account, message thread, lead …).
-- stylenow_backups: one full snapshot per day, the last 14 kept.
-- stylenow_state:   the old single-row format; read once for migration.
--
-- The server also creates and locks these on start-up
-- (apps/web/src/lib/server-persistence.ts); they are listed here so a fresh
-- project is closed before the first start.
-- ---------------------------------------------------------------------------
create table if not exists public.stylenow_records (
  kind       text        not null,
  id         text        not null,
  doc        jsonb       not null,
  seq        bigserial,
  updated_at timestamptz not null default now(),
  primary key (kind, id)
);
alter table public.stylenow_records enable row level security;

create table if not exists public.stylenow_backups (
  taken_at timestamptz primary key default now(),
  doc      jsonb not null
);
alter table public.stylenow_backups enable row level security;

create table if not exists public.stylenow_state (
  id         text primary key,
  doc        jsonb       not null,
  updated_at timestamptz not null default now()
);
alter table public.stylenow_state enable row level security;

-- ---------------------------------------------------------------------------
-- 2. Close everything to the public key.
--
-- For the server's tables and for every table the removed browser-direct mode
-- used (bookings with guest names and phone numbers, shop_state with customer
-- notes and messages, …): switch row-level security on, drop every policy,
-- and take the table rights away from the public roles. The three functions
-- that let any visitor write bookings are dropped.
--
-- The data in the old tables is kept, only unreachable. Nothing in the app
-- reads it any more; section 4 at the end deletes it when you are ready.
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
  r text;
  p record;
begin
  foreach t in array array[
    'stylenow_records', 'stylenow_backups', 'stylenow_state',
    'bookings', 'staff_occupancy', 'rule_state', 'service_overrides',
    'shop_logos', 'custom_categories', 'profiles', 'shop_applications',
    'shop_state', 'waitlist'
  ] loop
    if to_regclass(format('public.%I', t)) is null then
      continue;
    end if;
    execute format('alter table public.%I enable row level security', t);
    for p in select policyname from pg_policies where schemaname = 'public' and tablename = t loop
      execute format('drop policy %I on public.%I', p.policyname, t);
    end loop;
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then
        execute format('revoke all on public.%I from %I', t, r);
      end if;
    end loop;
  end loop;
end $$;

drop function if exists public.create_hold(jsonb, jsonb);
drop function if exists public.set_booking(text, jsonb, boolean);
drop function if exists public.reschedule_booking(text, jsonb, jsonb);

-- ---------------------------------------------------------------------------
-- 3. The result. One row: "OK …" or a list of what is still open.
-- ---------------------------------------------------------------------------
with known(name) as (
  values ('stylenow_records'), ('stylenow_backups'), ('stylenow_state'),
         ('bookings'), ('staff_occupancy'), ('rule_state'), ('service_overrides'),
         ('shop_logos'), ('custom_categories'), ('profiles'), ('shop_applications'),
         ('shop_state'), ('waitlist')
),
open_items as (
  select k.name || ' (row-level security is off)' as item
    from known k join pg_class c on c.oid = to_regclass('public.' || k.name)
   where not c.relrowsecurity
  union all
  select pol.tablename || ' (policy ' || pol.policyname || ')'
    from pg_policies pol join known k on k.name = pol.tablename
   where pol.schemaname = 'public'
  union all
  select 'function ' || pr.proname
    from pg_proc pr join pg_namespace n on n.oid = pr.pronamespace
   where n.nspname = 'public' and pr.proname in ('create_hold', 'set_booking', 'reschedule_booking')
)
select case
         when count(*) = 0 then 'OK — no StyleNow table can be read or written with the public key'
         else 'NOT CLOSED: ' || string_agg(item, ', ')
       end as result
  from open_items;

-- ---------------------------------------------------------------------------
-- 4. Optional, and the only part that deletes data: remove the old
-- browser-direct tables altogether. They may hold guest names, phone numbers,
-- customer notes and messages from the time that mode was in use. The server
-- never reads them. Remove the two comment markers and run this block once
-- you are sure you do not need that old data.
-- ---------------------------------------------------------------------------
/*
drop table if exists public.staff_occupancy, public.bookings, public.rule_state,
  public.service_overrides, public.shop_logos, public.custom_categories,
  public.profiles, public.shop_applications, public.shop_state, public.waitlist;
*/
