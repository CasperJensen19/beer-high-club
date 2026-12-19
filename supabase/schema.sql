-- Beer-high club database setup.
-- Paste this whole file into Supabase → SQL Editor → New query, and press Run.
-- Safe to run again: it only creates what is missing and replaces the functions and policies.

-- ---------- Tables ----------
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  handle text not null unique check (handle ~ '^[a-z0-9_]{3,20}$'),
  display_name text not null check (char_length(display_name) between 1 and 40),
  home_country text check (home_country ~ '^[A-Z]{2}$'),
  invite_code text not null unique default substr(md5(gen_random_uuid()::text), 1, 10),
  created_at timestamptz not null default now()
);

create table if not exists public.checkins (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  iata text not null check (iata ~ '^[A-Z0-9]{3}$'),
  airport_name text not null default '',
  city text not null default '',
  country text not null default '' check (country = '' or country ~ '^[A-Z]{2}$'),
  lat double precision not null default 0,
  lon double precision not null default 0,
  beer text not null check (char_length(beer) between 1 and 120),
  rating smallint not null check (rating between 1 and 5),
  drank_on date not null default current_date,
  price text not null default '' check (char_length(price) <= 30),
  note text not null default '' check (char_length(note) <= 500),
  photo_path text,
  created_at timestamptz not null default now()
);
-- Location proof: the app checks the phone's position against the airport when you check in.
alter table public.checkins add column if not exists verified boolean not null default false;
alter table public.checkins add column if not exists distance_km real;
-- Volume in ml (optional). The app shows it in cl.
alter table public.checkins add column if not exists volume_ml smallint check (volume_ml between 10 and 5000);

create index if not exists checkins_user_idx on public.checkins (user_id, drank_on desc);
create index if not exists checkins_created_idx on public.checkins (created_at desc);

-- One row per pair, always stored with user_a < user_b.
create table if not exists public.friendships (
  user_a uuid not null references public.profiles (id) on delete cascade,
  user_b uuid not null references public.profiles (id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'accepted')),
  requested_by uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_a, user_b),
  check (user_a < user_b),
  check (requested_by in (user_a, user_b))
);

-- Cheers (one-tap like) and comments on a beer. Seen by whoever can see the beer.
create table if not exists public.cheers (
  checkin_id uuid not null references public.checkins (id) on delete cascade,
  user_id uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (checkin_id, user_id)
);
create table if not exists public.comments (
  id uuid primary key default gen_random_uuid(),
  checkin_id uuid not null references public.checkins (id) on delete cascade,
  user_id uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  body text not null check (char_length(btrim(body)) between 1 and 300),
  created_at timestamptz not null default now()
);
create index if not exists comments_checkin_idx on public.comments (checkin_id, created_at);

-- ---------- Helpers ----------
create or replace function public.is_friend(a uuid, b uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from friendships
    where user_a = least(a, b) and user_b = greatest(a, b) and status = 'accepted'
  );
$$;

create or replace function public.knows(a uuid, b uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select a = b or exists (
    select 1 from friendships where user_a = least(a, b) and user_b = greatest(a, b)
  );
$$;

-- Can user a see beer c? (their own, or a friend's)
create or replace function public.can_see_checkin(a uuid, c uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from checkins where id = c and (user_id = a or public.is_friend(a, user_id)));
$$;

-- Open an invite link: become friends with its owner straight away.
create or replace function public.accept_invite(code text)
returns table (id uuid, handle text, display_name text)
language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  them uuid;
begin
  if me is null then raise exception 'Sign in first'; end if;
  select p.id into them from profiles p where p.invite_code = code;
  if them is null then raise exception 'That invite link is not valid any more'; end if;
  if them <> me then
    insert into friendships (user_a, user_b, status, requested_by)
    values (least(me, them), greatest(me, them), 'accepted', them)
    on conflict (user_a, user_b) do update set status = 'accepted';
  end if;
  return query select p.id, p.handle, p.display_name from profiles p where p.id = them;
end;
$$;

-- Send a friend request by handle (the other person accepts it).
create or replace function public.request_friend(target_handle text)
returns table (id uuid, handle text, display_name text)
language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  them uuid;
begin
  if me is null then raise exception 'Sign in first'; end if;
  select p.id into them from profiles p where p.handle = lower(trim(leading '@' from target_handle));
  if them is null then raise exception 'Nobody has that handle'; end if;
  if them = me then raise exception 'That is you'; end if;
  insert into friendships (user_a, user_b, status, requested_by)
  values (least(me, them), greatest(me, them), 'pending', me)
  on conflict (user_a, user_b) do nothing;
  return query select p.id, p.handle, p.display_name from profiles p where p.id = them;
end;
$$;

create or replace function public.reset_invite_code()
returns text language sql security definer set search_path = public as $$
  update profiles set invite_code = substr(md5(gen_random_uuid()::text), 1, 10)
  where id = auth.uid() returning invite_code;
$$;

-- Leaderboard for you and your friends. since = null means all time.
create or replace function public.leaderboard(since date default null)
returns table (user_id uuid, handle text, display_name text, airports bigint, countries bigint, beers bigint)
language sql stable security definer set search_path = public as $$
  with club as (
    select auth.uid() as id
    union
    select case when f.user_a = auth.uid() then f.user_b else f.user_a end
    from friendships f
    where f.status = 'accepted' and auth.uid() in (f.user_a, f.user_b)
  )
  select p.id, p.handle, p.display_name,
         count(distinct c.iata), count(distinct nullif(c.country, '')), count(c.id)
  from club join profiles p on p.id = club.id
  left join checkins c on c.user_id = p.id and (since is null or c.drank_on >= since)
  group by p.id, p.handle, p.display_name
  order by 4 desc, 5 desc, 6 desc, p.handle;
$$;

-- ---------- Row level security ----------
alter table public.profiles enable row level security;
alter table public.checkins enable row level security;
alter table public.friendships enable row level security;
alter table public.cheers enable row level security;
alter table public.comments enable row level security;

drop policy if exists "profiles: see self and people you know" on public.profiles;
create policy "profiles: see self and people you know" on public.profiles
  for select to authenticated using (public.knows(auth.uid(), id));
drop policy if exists "profiles: create own" on public.profiles;
create policy "profiles: create own" on public.profiles
  for insert to authenticated with check (id = auth.uid());
drop policy if exists "profiles: edit own" on public.profiles;
create policy "profiles: edit own" on public.profiles
  for update to authenticated using (id = auth.uid()) with check (id = auth.uid());
drop policy if exists "profiles: delete own" on public.profiles;
create policy "profiles: delete own" on public.profiles
  for delete to authenticated using (id = auth.uid());

drop policy if exists "checkins: see own and friends" on public.checkins;
create policy "checkins: see own and friends" on public.checkins
  for select to authenticated using (user_id = auth.uid() or public.is_friend(auth.uid(), user_id));
drop policy if exists "checkins: write own" on public.checkins;
create policy "checkins: write own" on public.checkins
  for insert to authenticated with check (user_id = auth.uid());
drop policy if exists "checkins: edit own" on public.checkins;
create policy "checkins: edit own" on public.checkins
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "checkins: delete own" on public.checkins;
create policy "checkins: delete own" on public.checkins
  for delete to authenticated using (user_id = auth.uid());

drop policy if exists "friendships: see own" on public.friendships;
create policy "friendships: see own" on public.friendships
  for select to authenticated using (auth.uid() in (user_a, user_b));
drop policy if exists "friendships: accept a request sent to you" on public.friendships;
create policy "friendships: accept a request sent to you" on public.friendships
  for update to authenticated
  using (auth.uid() in (user_a, user_b) and requested_by <> auth.uid())
  with check (status = 'accepted');
drop policy if exists "friendships: remove" on public.friendships;
create policy "friendships: remove" on public.friendships
  for delete to authenticated using (auth.uid() in (user_a, user_b));
drop policy if exists "cheers: see on beers you can see" on public.cheers;
create policy "cheers: see on beers you can see" on public.cheers
  for select to authenticated using (public.can_see_checkin(auth.uid(), checkin_id));
drop policy if exists "cheers: give own" on public.cheers;
create policy "cheers: give own" on public.cheers
  for insert to authenticated with check (user_id = auth.uid() and public.can_see_checkin(auth.uid(), checkin_id));
drop policy if exists "cheers: take back own" on public.cheers;
create policy "cheers: take back own" on public.cheers
  for delete to authenticated using (user_id = auth.uid());

drop policy if exists "comments: see on beers you can see" on public.comments;
create policy "comments: see on beers you can see" on public.comments
  for select to authenticated using (public.can_see_checkin(auth.uid(), checkin_id));
drop policy if exists "comments: write own" on public.comments;
create policy "comments: write own" on public.comments
  for insert to authenticated with check (user_id = auth.uid() and public.can_see_checkin(auth.uid(), checkin_id));
drop policy if exists "comments: delete own or on your beer" on public.comments;
create policy "comments: delete own or on your beer" on public.comments
  for delete to authenticated using (
    user_id = auth.uid() or exists (select 1 from checkins where id = checkin_id and user_id = auth.uid()));
revoke update on public.cheers, public.comments from authenticated;
-- New friendships are only made through accept_invite and request_friend.

-- The profile owner can edit only these columns.
revoke update on public.profiles from authenticated;
grant update (handle, display_name, home_country) on public.profiles to authenticated;
revoke update on public.friendships from authenticated;
grant update (status) on public.friendships to authenticated;

-- ---------- Photo storage ----------
-- Private bucket; files live at <user id>/<file>.jpg and are shown with short-lived signed links.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('photos', 'photos', false, 2097152, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

drop policy if exists "photos: upload own" on storage.objects;
create policy "photos: upload own" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'photos' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists "photos: see own and friends" on storage.objects;
create policy "photos: see own and friends" on storage.objects
  for select to authenticated
  using (bucket_id = 'photos' and (
    (storage.foldername(name))[1] = auth.uid()::text
    or public.is_friend(auth.uid(), ((storage.foldername(name))[1])::uuid)));
drop policy if exists "photos: delete own" on storage.objects;
create policy "photos: delete own" on storage.objects
  for delete to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = auth.uid()::text);
