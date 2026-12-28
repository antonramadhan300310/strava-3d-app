-- ALLMOVA Beacon — live location sharing (free for every tier)
--
-- One row per sharing session, addressed by an unguessable token that also
-- forms the public viewer link (`https://…/beacon?t=<token>`). The phone
-- rewrites the same row from its GPS callback (throttled ~18 s), so the family
-- link follows the rider without any per-viewer request.
--
-- Apply in the Supabase SQL editor or with `supabase db push`. The script is
-- idempotent so it can be re-run on a database that already has the table.

begin;

create table if not exists public.live_beacons (
  id uuid primary key default gen_random_uuid(),
  token text not null unique,
  user_id uuid references auth.users (id) on delete cascade,
  display_name text,
  activity_type text,
  status text not null default 'active'
    check (status in ('active', 'paused', 'finished')),
  lat double precision,
  lng double precision,
  speed_kmh double precision,
  distance_m double precision,
  duration_sec integer,
  battery_pct integer,
  -- [lat, lng] pairs, already downsampled to ≤ 150 points by the client.
  track_points jsonb not null default '[]'::jsonb,
  planned_route jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '24 hours'
);

alter table public.live_beacons add column if not exists token text;
alter table public.live_beacons add column if not exists user_id uuid references auth.users (id) on delete cascade;
alter table public.live_beacons add column if not exists display_name text;
alter table public.live_beacons add column if not exists activity_type text;
alter table public.live_beacons add column if not exists status text not null default 'active';
alter table public.live_beacons add column if not exists lat double precision;
alter table public.live_beacons add column if not exists lng double precision;
alter table public.live_beacons add column if not exists speed_kmh double precision;
alter table public.live_beacons add column if not exists distance_m double precision;
alter table public.live_beacons add column if not exists duration_sec integer;
alter table public.live_beacons add column if not exists battery_pct integer;
alter table public.live_beacons add column if not exists track_points jsonb not null default '[]'::jsonb;
alter table public.live_beacons add column if not exists planned_route jsonb;
alter table public.live_beacons add column if not exists created_at timestamptz not null default now();
alter table public.live_beacons add column if not exists updated_at timestamptz not null default now();
alter table public.live_beacons add column if not exists expires_at timestamptz not null default now() + interval '24 hours';

create unique index if not exists live_beacons_token_idx on public.live_beacons (token);
create index if not exists live_beacons_expires_idx on public.live_beacons (expires_at);

alter table public.live_beacons enable row level security;

-- The token is the secret: the public viewer link reads the row without an
-- account, but only until it expires.
drop policy if exists live_beacons_read_shared on public.live_beacons;
create policy live_beacons_read_shared
  on public.live_beacons
  for select
  to anon, authenticated
  using (expires_at > now());

-- Only the owner can create, rewrite and stop their own beacon.
drop policy if exists live_beacons_owner_insert on public.live_beacons;
create policy live_beacons_owner_insert
  on public.live_beacons
  for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists live_beacons_owner_update on public.live_beacons;
create policy live_beacons_owner_update
  on public.live_beacons
  for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists live_beacons_owner_delete on public.live_beacons;
create policy live_beacons_owner_delete
  on public.live_beacons
  for delete
  to authenticated
  using (auth.uid() = user_id);

grant select on public.live_beacons to anon, authenticated;
grant insert, update, delete on public.live_beacons to authenticated;

-- Keeps `updated_at` honest even when a write omits it.
create or replace function public.touch_live_beacons_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists live_beacons_touch_updated_at on public.live_beacons;
create trigger live_beacons_touch_updated_at
  before update on public.live_beacons
  for each row
  execute function public.touch_live_beacons_updated_at();

commit;
