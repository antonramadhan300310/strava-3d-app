-- ALLMOVA — hike waypoints ("Tandai Pos") for Mode Hike recordings
--
-- Apply in the Supabase SQL editor or with `supabase db push`. The script is
-- idempotent so it can be re-run on a database that already has the column.
--
-- The pins are a JSON array (never null) so the client can always read a list.
-- Activities saved before this migration keep working: they simply read as an
-- empty array, and the client also accepts a `waypoints` copy inside the
-- GeoJSON properties as a fallback.

begin;

alter table public.activities
  add column if not exists waypoints jsonb not null default '[]'::jsonb;

comment on column public.activities.waypoints is
  'Hike waypoints: [{ id, name, category, lat, lng, elevation, distanceFromStart, elapsedSeconds, createdAt }]';

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'activities_waypoints_is_array'
  ) then
    alter table public.activities
      add constraint activities_waypoints_is_array
      check (jsonb_typeof(waypoints) = 'array');
  end if;
end $$;

commit;
