-- Checks for the live Postgres database (the one behind DATABASE_URL). Each
-- query returns one row: the check's name and how many rows violate it
-- (0 = healthy).
-- Run directly with: psql "$DATABASE_URL" -At -F $'\t' -f db/checks.sql
-- or through scripts/db-check.ts (npm run db:check) with DATABASE_URL set.
-- Needs the server's tables: start the server once or run db/supabase/schema.sql.

-- ---- nothing is reachable with the public (anon) key -----------------------

select 'tables in public without row-level security', count(*)
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity;

select 'policies that open a table to the public key', count(*)
  from pg_policies
 where schemaname = 'public'
   and tablename in ('stylenow_records', 'stylenow_backups', 'stylenow_state',
                     'bookings', 'staff_occupancy', 'rule_state', 'service_overrides',
                     'shop_logos', 'custom_categories', 'profiles', 'shop_applications',
                     'shop_state', 'waitlist');

select 'old browser-direct booking functions still present', count(*)
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public' and p.proname in ('create_hold', 'set_booking', 'reschedule_booking');

-- ---- the server's own state -------------------------------------------------

select 'server state missing (the server never saved)', count(*) from (select 1) x
  where not exists (select 1 from public.stylenow_records);

select 'server records with an empty document', count(*) from public.stylenow_records
  where doc = 'null'::jsonb and id <> '*'; -- a '*' row is a single setting, which may be unset

select 'no backup in the last 2 days', count(*) from (select 1) x
  where exists (select 1 from public.stylenow_records)
    and not exists (select 1 from public.stylenow_backups where taken_at > now() - interval '2 days');

-- ---- bookings, as the server stores them (kind = 'bookings') ---------------

select 'bookings with an unknown status', count(*) from public.stylenow_records
  where kind = 'bookings'
    and doc->>'status' not in ('hold','pending_payment','confirmed','completed','no_show','cancelled_by_customer','cancelled_by_shop');

select 'holds without an expiry', count(*) from public.stylenow_records
  where kind = 'bookings' and doc->>'status' = 'hold' and doc->>'holdExpiresAt' is null;

select 'paid more than the total', count(*) from public.stylenow_records
  where kind = 'bookings'
    and coalesce((doc->>'paidCents')::numeric, 0) > coalesce((doc->'quote'->>'totalCents')::numeric, 0);

select 'negative money amounts', count(*) from public.stylenow_records
  where kind = 'bookings'
    and (coalesce((doc->>'paidCents')::numeric, 0) < 0
      or coalesce((doc->>'refundedCents')::numeric, 0) < 0
      or coalesce((doc->'quote'->>'totalCents')::numeric, 0) < 0);

select 'deposit above the total', count(*) from public.stylenow_records
  where kind = 'bookings'
    and coalesce((doc->'quote'->>'depositCents')::numeric, 0) > coalesce((doc->'quote'->>'totalCents')::numeric, 0);
