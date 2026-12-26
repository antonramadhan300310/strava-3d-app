-- Tahap 3: Garasi Gear (Sepeda & Sepatu)
--
-- Run this in the Supabase SQL Editor when the app should keep the garage in
-- the cloud. The client falls back to localStorage while this table is absent,
-- so applying it can be done at any time without breaking an installed app.
--
-- Columns mirror src/lib/gearGarage.ts (GearItem) and src/lib/gearStorage.ts.

create table if not exists public.user_gear (
  id text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  name text not null,
  category text not null check (category in ('bike', 'shoes')),
  sport_type text not null check (sport_type in ('cycling', 'running', 'hiking')),
  brand text,
  initial_distance_km numeric not null default 0 check (initial_distance_km >= 0),
  max_distance_km numeric not null default 700 check (max_distance_km > 0),
  is_default boolean not null default false,
  retired boolean not null default false,
  notes text,
  created_at timestamptz not null default now()
);

create index if not exists user_gear_user_id_created_at_idx
  on public.user_gear (user_id, created_at desc);

-- No unique default index on purpose: the client clears the previous default
-- right after the upsert, and a same-statement race would otherwise reject the
-- new default. `resolveDefaultGear` always picks the first active default.

alter table public.user_gear enable row level security;

drop policy if exists "user_gear_select_own" on public.user_gear;
create policy "user_gear_select_own"
  on public.user_gear for select
  using (auth.uid() = user_id);

drop policy if exists "user_gear_insert_own" on public.user_gear;
create policy "user_gear_insert_own"
  on public.user_gear for insert
  with check (auth.uid() = user_id);

drop policy if exists "user_gear_update_own" on public.user_gear;
create policy "user_gear_update_own"
  on public.user_gear for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "user_gear_delete_own" on public.user_gear;
create policy "user_gear_delete_own"
  on public.user_gear for delete
  using (auth.uid() = user_id);
