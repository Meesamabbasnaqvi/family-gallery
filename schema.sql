-- Family gallery: safe to run (and re-run) in the Supabase SQL Editor

create table if not exists profiles (
  id uuid primary key references auth.users on delete cascade,
  name text not null check (length(trim(name)) > 0)
);

create table if not exists families (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) > 0),
  invite_code uuid not null default gen_random_uuid(),
  created_by uuid references profiles on delete set null
);

alter table families add column if not exists created_by uuid references profiles on delete set null;

create table if not exists members (
  family_id uuid references families on delete cascade,
  user_id uuid references profiles on delete cascade,
  primary key (family_id, user_id)
);

-- Promote solo members of legacy families created before created_by existed
update families f
set created_by = (select m.user_id from members m where m.family_id = f.id limit 1)
where f.created_by is null
  and (select count(*) from members m where m.family_id = f.id) = 1;

create table if not exists photos (
  id uuid primary key default gen_random_uuid(),
  family_id uuid not null,
  owner_id uuid not null default auth.uid(),
  file_key text not null unique,
  thumb_key text,
  media_type text not null default 'image' check (media_type in ('image', 'video')),
  caption text,
  album text,
  taken_at timestamptz,
  visibility text not null default 'private'
    check (visibility in ('private', 'family', 'selected')),
  created_at timestamptz not null default now(),
  foreign key (family_id, owner_id) references members on delete cascade
);

alter table photos add column if not exists thumb_key text;
alter table photos add column if not exists media_type text not null default 'image';
alter table photos add column if not exists caption text;
alter table photos add column if not exists album text;
alter table photos add column if not exists taken_at timestamptz;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'photos_media_type_check') then
    alter table photos add constraint photos_media_type_check check (media_type in ('image', 'video'));
  end if;
end $$;

create table if not exists photo_shares (
  photo_id uuid references photos on delete cascade,
  user_id uuid references profiles on delete cascade,
  primary key (photo_id, user_id)
);

create table if not exists photo_reactions (
  photo_id uuid references photos on delete cascade,
  user_id uuid references profiles on delete cascade,
  emoji text not null default '❤️',
  created_at timestamptz not null default now(),
  primary key (photo_id, user_id)
);

create table if not exists photo_comments (
  id uuid primary key default gen_random_uuid(),
  photo_id uuid not null references photos on delete cascade,
  user_id uuid not null default auth.uid() references profiles on delete cascade,
  body text not null check (length(trim(body)) > 0 and length(body) <= 500),
  created_at timestamptz not null default now()
);

create index if not exists photos_family_created_idx on photos (family_id, created_at desc, id desc);
create index if not exists photos_family_album_created_idx on photos (family_id, album, created_at desc, id desc);
create index if not exists photo_comments_photo_created_idx on photo_comments (photo_id, created_at asc);

-- Helpers (security definer avoids policies calling each other in a loop)
create or replace function is_member(f uuid) returns boolean
language sql security definer stable set search_path = public as
$$ select exists(select 1 from members where family_id = f and user_id = auth.uid()) $$;

create or replace function owns_photo(p uuid) returns boolean
language sql security definer stable set search_path = public as
$$ select exists(select 1 from photos where id = p and owner_id = auth.uid() and is_member(family_id)) $$;

create or replace function is_shared_with_me(p uuid) returns boolean
language sql security definer stable set search_path = public as
$$ select exists(select 1 from photo_shares where photo_id = p and user_id = auth.uid()) $$;

create or replace function can_receive(p uuid, u uuid) returns boolean
language sql security definer stable set search_path = public as
$$ select exists(select 1 from photos ph join members m on m.family_id = ph.family_id
                 where ph.id = p and m.user_id = u) $$;

create or replace function can_view_photo(p uuid) returns boolean
language sql security definer stable set search_path = public as
$$ select exists(
  select 1 from photos ph
  where ph.id = p
    and is_member(ph.family_id)
    and (
      ph.owner_id = auth.uid()
      or ph.visibility = 'family'
      or (ph.visibility = 'selected' and is_shared_with_me(ph.id))
    )
) $$;

create or replace function create_family(family_name text) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  clean_name text := trim(coalesce(family_name, ''));
  f uuid;
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  if clean_name = '' then raise exception 'Family name is required'; end if;
  insert into families(name, created_by) values (clean_name, uid) returning id into f;
  insert into members values (f, uid);
  return f;
end $$;

create or replace function join_family(code uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  f uuid;
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  select id into f from families where invite_code = code;
  if f is null then raise exception 'Invalid invite code'; end if;
  insert into members values (f, uid) on conflict do nothing;
  return f;
end $$;

create or replace function rotate_invite_code(f uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  new_code uuid;
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  update families
  set invite_code = gen_random_uuid()
  where id = f and created_by = uid
  returning invite_code into new_code;
  if new_code is null then raise exception 'Only the family creator can rotate the invite code'; end if;
  return new_code;
end $$;

create or replace function remove_member(f uuid, target_user uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  is_admin boolean;
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  select (created_by = uid) into is_admin from families where id = f;
  if not coalesce(is_admin, false) then
    raise exception 'Only the family creator can remove members';
  end if;
  if target_user = uid then
    raise exception 'Family creator cannot remove themselves';
  end if;
  delete from photo_shares ps
  using photos ph
  where ps.photo_id = ph.id and ph.family_id = f and ps.user_id = target_user;
  delete from members where family_id = f and user_id = target_user;
end $$;

create or replace function leave_family(f uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  creator uuid;
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  select created_by into creator from families where id = f;
  if creator = uid then
    raise exception 'Family creator cannot leave the family';
  end if;
  delete from photo_shares ps
  using photos ph
  where ps.photo_id = ph.id and ph.family_id = f and ps.user_id = uid;
  delete from members where family_id = f and user_id = uid;
end $$;

revoke all on function create_family(text) from public;
grant execute on function create_family(text) to authenticated;
revoke all on function join_family(uuid) from public;
grant execute on function join_family(uuid) to authenticated;
revoke all on function rotate_invite_code(uuid) from public;
grant execute on function rotate_invite_code(uuid) to authenticated;
revoke all on function remove_member(uuid, uuid) from public;
grant execute on function remove_member(uuid, uuid) to authenticated;
revoke all on function leave_family(uuid) from public;
grant execute on function leave_family(uuid) to authenticated;

-- Security rules
alter table profiles enable row level security;
alter table families enable row level security;
alter table members enable row level security;
alter table photos enable row level security;
alter table photo_shares enable row level security;
alter table photo_reactions enable row level security;
alter table photo_comments enable row level security;

drop policy if exists own_profile on profiles;
create policy own_profile on profiles for all
  using (id = auth.uid()) with check (id = auth.uid());
drop policy if exists see_relatives on profiles;
create policy see_relatives on profiles for select
  using (exists(select 1 from members m where m.user_id = profiles.id and is_member(m.family_id)));
drop policy if exists see_family on families;
create policy see_family on families for select using (is_member(id));
drop policy if exists see_members on members;
create policy see_members on members for select using (is_member(family_id));

drop policy if exists see_photos on photos;
create policy see_photos on photos for select using (
  is_member(family_id) and (
    owner_id = auth.uid()
    or visibility = 'family'
    or (visibility = 'selected' and is_shared_with_me(id))
  ));
drop policy if exists add_photos on photos;
create policy add_photos on photos for insert
  with check (
    owner_id = auth.uid()
    and is_member(family_id)
    and file_key like auth.uid()::text || '/%'
    and (thumb_key is null or thumb_key like auth.uid()::text || '/%')
  );
drop policy if exists edit_photos on photos;
create policy edit_photos on photos for update
  using (owner_id = auth.uid() and is_member(family_id))
  with check (
    owner_id = auth.uid()
    and is_member(family_id)
    and file_key like auth.uid()::text || '/%'
    and (thumb_key is null or thumb_key like auth.uid()::text || '/%')
  );
drop policy if exists delete_photos on photos;
create policy delete_photos on photos for delete using (owner_id = auth.uid());

drop policy if exists see_shares on photo_shares;
create policy see_shares on photo_shares for select
  using (user_id = auth.uid() or owns_photo(photo_id));
drop policy if exists add_shares on photo_shares;
create policy add_shares on photo_shares for insert
  with check (owns_photo(photo_id) and can_receive(photo_id, user_id));
drop policy if exists remove_shares on photo_shares;
create policy remove_shares on photo_shares for delete using (owns_photo(photo_id));

drop policy if exists see_reactions on photo_reactions;
create policy see_reactions on photo_reactions for select
  using (can_view_photo(photo_id));
drop policy if exists add_reactions on photo_reactions;
create policy add_reactions on photo_reactions for insert
  with check (user_id = auth.uid() and can_view_photo(photo_id));
drop policy if exists remove_reactions on photo_reactions;
create policy remove_reactions on photo_reactions for delete
  using (user_id = auth.uid());

drop policy if exists see_comments on photo_comments;
create policy see_comments on photo_comments for select
  using (can_view_photo(photo_id));
drop policy if exists add_comments on photo_comments;
create policy add_comments on photo_comments for insert
  with check (user_id = auth.uid() and can_view_photo(photo_id));
drop policy if exists remove_comments on photo_comments;
create policy remove_comments on photo_comments for delete
  using (user_id = auth.uid() or owns_photo(photo_id));

notify pgrst, 'reload schema';
