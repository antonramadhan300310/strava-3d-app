-- ALLMOVA — announcement actions (deep link / OTA trigger) + Realtime
--
-- Apply in the Supabase SQL editor or with `supabase db push`. The script is
-- idempotent so it can be re-run on a database that already has part of it.
--
-- `announcements` stays editorial content: the mobile client only reads active
-- rows, while inserts/updates are made from the dashboard / admin panel with
-- the service role. No client write policy is granted on purpose.

begin;

-- ---------------------------------------------------------------------------
-- Optional CTA columns. A row without them behaves exactly like before.
--   action_type  'ota_check' | 'url' | 'tab' | null
--   action_url   external http(s) URL, or the internal tab target for 'tab'
--   action_label short button text, e.g. "Cek Pembaruan"
-- ---------------------------------------------------------------------------
alter table public.announcements add column if not exists action_type text;
alter table public.announcements add column if not exists action_url text;
alter table public.announcements add column if not exists action_label text;

-- ---------------------------------------------------------------------------
-- `kind` now also accepts 'ota' (neon accent in the bell). Older constraints
-- may be named differently (the table can be created by the admin panel), so
-- every check constraint that touches `kind` is dropped first.
-- NOT VALID keeps pre-existing rows readable while new writes are checked.
-- ---------------------------------------------------------------------------
do $$
declare
  existing record;
begin
  for existing in
    select con.conname
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace ns on ns.oid = rel.relnamespace
    where ns.nspname = 'public'
      and rel.relname = 'announcements'
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%kind%'
  loop
    execute format('alter table public.announcements drop constraint if exists %I', existing.conname);
  end loop;
end;
$$;

alter table public.announcements
  add constraint announcements_kind_check
  check (kind in ('info', 'warning', 'success', 'promo', 'ota'))
  not valid;

-- ---------------------------------------------------------------------------
-- Realtime: the bell subscribes to INSERT/UPDATE/DELETE so the badge appears
-- without opening the sheet. Adding a table that is already published raises
-- an error, hence the catalog check.
-- ---------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1
       from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'announcements'
     )
  then
    alter publication supabase_realtime add table public.announcements;
  end if;
end;
$$;

commit;

-- ---------------------------------------------------------------------------
-- Example action rows (optional, safe to delete).
-- ---------------------------------------------------------------------------
-- insert into public.announcements (title, body, kind, action_type, action_label)
-- values (
--   'Pembaruan ALLMOVA tersedia',
--   'Versi baru membawa perbaikan filter GPS. Periksa sekarang.',
--   'ota',
--   'ota_check',
--   'Cek Pembaruan'
-- );
--
-- insert into public.announcements (title, body, kind, action_type, action_url, action_label)
-- values (
--   'Panduan penggunaan',
--   'Pelajari cara merencanakan rute 3D dan mengekspor GPX.',
--   'info',
--   'url',
--   'https://allmova.vercel.app/tutorial',
--   'Buka Panduan'
-- );
