-- ALLMOVA — FCM device tokens for push announcements
--
-- Apply in the Supabase SQL editor or with `supabase db push`. The script is
-- idempotent so it can be re-run on a database that already has part of it.
--
-- One row per device. The token is unique because FCM reissues the same token
-- to the same app install; when another account signs in on that device the
-- client deletes the old row before inserting its own.

begin;

create table if not exists public.user_push_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  token text not null unique,
  platform text not null default 'android',
  updated_at timestamptz not null default now()
);

create index if not exists user_push_tokens_user_id_idx
  on public.user_push_tokens (user_id);

alter table public.user_push_tokens enable row level security;

-- Clients only ever touch their own rows. The Edge Function reads every token
-- with the service role, which bypasses RLS.
drop policy if exists user_push_tokens_select_own on public.user_push_tokens;
create policy user_push_tokens_select_own
  on public.user_push_tokens
  for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists user_push_tokens_insert_own on public.user_push_tokens;
create policy user_push_tokens_insert_own
  on public.user_push_tokens
  for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists user_push_tokens_update_own on public.user_push_tokens;
create policy user_push_tokens_update_own
  on public.user_push_tokens
  for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists user_push_tokens_delete_own on public.user_push_tokens;
create policy user_push_tokens_delete_own
  on public.user_push_tokens
  for delete
  to authenticated
  using (auth.uid() = user_id);

grant select, insert, update, delete on public.user_push_tokens to authenticated;

commit;
