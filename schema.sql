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

create table if not exists chats (
  id uuid primary key default gen_random_uuid(),
  family_id uuid not null references families on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists chat_members (
  chat_id uuid references chats on delete cascade,
  user_id uuid references profiles on delete cascade,
  last_read_at timestamptz not null default now(),
  primary key (chat_id, user_id)
);

create table if not exists messages (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references chats on delete cascade,
  sender_id uuid not null default auth.uid() references profiles on delete cascade,
  kind text not null default 'text' check (kind in ('text', 'snap')),
  body text check (body is null or (length(trim(body)) > 0 and length(body) <= 1000)),
  file_key text,
  view_once boolean not null default false,
  max_views integer check (max_views is null or max_views > 0),
  view_count integer not null default 0 check (view_count >= 0),
  opened_at timestamptz,
  consumed boolean not null default false,
  created_at timestamptz not null default now(),
  check (
    (kind = 'text' and body is not null and file_key is null)
    or (kind = 'snap' and file_key is not null)
  )
);

create table if not exists join_requests (
  id uuid primary key default gen_random_uuid(),
  family_id uuid not null references families on delete cascade,
  user_id uuid not null references profiles on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references profiles on delete set null,
  unique (family_id, user_id)
);

create table if not exists push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references profiles on delete cascade,
  endpoint text not null unique check (
    endpoint like 'https://%'
    and char_length(endpoint) <= 2048
    and endpoint !~ '[[:space:]]'
    and endpoint ~ '^https://[^/@:?#[:space:]]+(/|$)'
    and endpoint !~* '^https://(localhost|127\.[^/]*|10\.[^/]*|192\.168\.[^/]*|172\.(1[6-9]|2[0-9]|3[01])\.[^/]*|169\.254\.[^/]*|0\.0\.0\.0|\[[^/]*|[^/]*\.(local|internal|localhost|supabase\.co|supabase\.in))(/|$)'
  ),
  p256dh text not null check (char_length(p256dh) between 10 and 512),
  auth text not null check (char_length(auth) between 8 and 256),
  user_agent text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table messages add column if not exists max_views integer;
alter table messages add column if not exists view_count integer not null default 0;
alter table messages add column if not exists last_opened_at timestamptz;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'messages_max_views_check') then
    alter table messages add constraint messages_max_views_check check (max_views is null or max_views > 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'messages_view_count_check') then
    alter table messages add constraint messages_view_count_check check (view_count >= 0);
  end if;
end $$;

create index if not exists join_requests_family_status_idx on join_requests (family_id, status, created_at asc);

create index if not exists photos_family_created_idx on photos (family_id, created_at desc, id desc);
create index if not exists photos_family_album_created_idx on photos (family_id, album, created_at desc, id desc);
create index if not exists photo_comments_photo_created_idx on photo_comments (photo_id, created_at asc);
create index if not exists chat_members_user_idx on chat_members (user_id, chat_id);
create index if not exists messages_chat_created_idx on messages (chat_id, created_at desc, id desc);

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
$$ select exists(
  select 1 from photos ph join members m on m.family_id = ph.family_id
  where ph.id = p
    and ph.owner_id = auth.uid()
    and is_member(ph.family_id)
    and m.user_id = u
) $$;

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

create or replace function is_chat_member(c uuid) returns boolean
language sql security definer stable set search_path = public as
$$ select exists(
  select 1 from chat_members cm
  join chats ch on ch.id = cm.chat_id
  where cm.chat_id = c and cm.user_id = auth.uid() and is_member(ch.family_id)
) $$;

create or replace function can_view_snap(obj_name text) returns boolean
language sql security definer stable set search_path = public as
$$ select exists(
  select 1 from messages m
  where m.file_key = obj_name
    and is_chat_member(m.chat_id)
    and m.consumed = false
    and (
      m.sender_id = auth.uid()
      or (m.view_once = false and m.max_views is null)
      or (
        m.last_opened_at is not null
        and m.last_opened_at <= now()
        and m.last_opened_at > now() - interval '30 seconds'
        and m.view_count <= coalesce(m.max_views, 1)
      )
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

drop function if exists join_family(uuid);
create function join_family(code uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  fam record;
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  if not exists(select 1 from profiles where id = uid) then
    raise exception 'Save your display name first';
  end if;
  select id, name, created_by into fam from families where invite_code = code;
  if not found then raise exception 'Invalid invite code'; end if;

  if exists(select 1 from members where family_id = fam.id and user_id = uid) then
    return jsonb_build_object('status', 'member', 'family_id', fam.id, 'family_name', fam.name);
  end if;

  if fam.created_by = uid then
    insert into members values (fam.id, uid) on conflict do nothing;
    return jsonb_build_object('status', 'member', 'family_id', fam.id, 'family_name', fam.name);
  end if;

  insert into join_requests (family_id, user_id, status, created_at, reviewed_at, reviewed_by)
  values (fam.id, uid, 'pending', now(), null, null)
  on conflict (family_id, user_id) do update
    set status = 'pending',
        created_at = now(),
        reviewed_at = null,
        reviewed_by = null;

  return jsonb_build_object('status', 'pending', 'family_id', fam.id, 'family_name', fam.name);
end $$;

create or replace function get_join_requests(f uuid) returns jsonb
language plpgsql security definer set search_path = public, auth as $$
declare
  uid uuid := auth.uid();
  res jsonb;
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  if not exists(select 1 from public.families fam where fam.id = f and fam.created_by = uid) then
    raise exception 'Only the family creator can view join requests';
  end if;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', jr.id,
      'user_id', jr.user_id,
      'name', coalesce(p.name, 'Member'),
      'email', coalesce(u.email, ''),
      'created_at', jr.created_at
    ) order by jr.created_at asc
  ), '[]'::jsonb)
  into res
  from public.join_requests jr
  left join public.profiles p on p.id = jr.user_id
  left join auth.users u on u.id = jr.user_id
  where jr.family_id = f and jr.status = 'pending';

  return res;
end $$;

create or replace function review_join_request(req_id uuid, approve boolean) returns void
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  jr record;
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  select * into jr from join_requests where id = req_id;
  if not found then raise exception 'Join request not found'; end if;
  if not exists(select 1 from families fam where fam.id = jr.family_id and fam.created_by = uid) then
    raise exception 'Only the family creator can review join requests';
  end if;

  update join_requests
  set status = case when approve then 'approved' else 'rejected' end,
      reviewed_at = now(),
      reviewed_by = uid
  where id = req_id;

  if approve then
    insert into members (family_id, user_id) values (jr.family_id, jr.user_id) on conflict do nothing;
  end if;
end $$;

create or replace function get_my_join_requests() returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  res jsonb;
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', jr.id,
      'family_id', jr.family_id,
      'family_name', fam.name,
      'status', jr.status,
      'created_at', jr.created_at
    ) order by jr.created_at desc
  ), '[]'::jsonb)
  into res
  from join_requests jr
  join families fam on fam.id = jr.family_id
  where jr.user_id = uid and jr.status in ('pending', 'rejected');

  return res;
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
  delete from chat_members cm
  using chats ch
  where cm.chat_id = ch.id and ch.family_id = f and cm.user_id = target_user;
  delete from chats ch
  where ch.family_id = f and (select count(*) from chat_members cm where cm.chat_id = ch.id) < 2;
  delete from join_requests where family_id = f and user_id = target_user;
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
  delete from chat_members cm
  using chats ch
  where cm.chat_id = ch.id and ch.family_id = f and cm.user_id = uid;
  delete from chats ch
  where ch.family_id = f and (select count(*) from chat_members cm where cm.chat_id = ch.id) < 2;
  delete from join_requests where family_id = f and user_id = uid;
  delete from members where family_id = f and user_id = uid;
end $$;

create or replace function get_or_create_dm(f uuid, target_user uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  cid uuid;
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  if target_user is null or target_user = uid then raise exception 'Choose another family member'; end if;
  if not exists(select 1 from members where family_id = f and user_id = uid)
     or not exists(select 1 from members where family_id = f and user_id = target_user) then
    raise exception 'Both users must belong to this family';
  end if;

  select c.id into cid
  from chats c
  join chat_members m1 on m1.chat_id = c.id and m1.user_id = uid
  join chat_members m2 on m2.chat_id = c.id and m2.user_id = target_user
  where c.family_id = f
    and (select count(*) from chat_members cm where cm.chat_id = c.id) = 2
  limit 1;

  if cid is null then
    insert into chats(family_id) values (f) returning id into cid;
    insert into chat_members(chat_id, user_id) values (cid, uid), (cid, target_user);
  end if;
  return cid;
end $$;

drop function if exists open_snap(uuid);
create function open_snap(msg_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  rec record;
  eff_max integer;
  new_views integer;
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  select * into rec from messages where id = msg_id and kind = 'snap';
  if not found then raise exception 'Snap not found'; end if;
  if not is_chat_member(rec.chat_id) then raise exception 'Snap not found'; end if;

  eff_max := coalesce(rec.max_views, case when rec.view_once then 1 else null end);

  if rec.consumed then
    return jsonb_build_object('file_key', null, 'view_once', rec.view_once, 'max_views', eff_max, 'view_count', rec.view_count, 'opened_at', rec.opened_at, 'consumed', true);
  end if;

  if rec.sender_id <> uid then
    update messages
    set view_count = view_count + 1,
        opened_at = coalesce(opened_at, now()),
        last_opened_at = now()
    where id = msg_id and not consumed and (eff_max is null or view_count < eff_max)
    returning view_count into new_views;
    if not found then
      update messages set consumed = true where id = msg_id and not consumed;
      return jsonb_build_object('file_key', null, 'view_once', rec.view_once, 'max_views', eff_max, 'view_count', rec.view_count, 'opened_at', coalesce(rec.opened_at, now()), 'consumed', true);
    end if;
    rec.view_count := new_views;
    if rec.opened_at is null then rec.opened_at := now(); end if;
  end if;

  return jsonb_build_object('file_key', rec.file_key, 'view_once', rec.view_once, 'max_views', eff_max, 'view_count', rec.view_count, 'opened_at', rec.opened_at, 'consumed', rec.consumed);
end $$;

create or replace function consume_snap(msg_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  rec record;
  eff_max integer;
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  select * into rec from messages where id = msg_id and kind = 'snap';
  if not found then return; end if;
  if not is_chat_member(rec.chat_id) then return; end if;
  eff_max := coalesce(rec.max_views, case when rec.view_once then 1 else null end);
  if rec.sender_id <> uid and eff_max is not null and rec.view_count >= eff_max then
    update messages set consumed = true, opened_at = coalesce(opened_at, now()) where id = msg_id;
  end if;
end $$;

create or replace function delete_chat(cid uuid) returns text[]
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  owned_keys text[] := array[]::text[];
begin
  if uid is null then raise exception 'Not authenticated'; end if;
  if not is_chat_member(cid) then raise exception 'Chat not found'; end if;

  delete from public.chat_members where chat_id = cid and user_id = uid;
  if not exists(select 1 from public.chat_members where chat_id = cid) then
    select coalesce(array_agg(m.file_key), array[]::text[])
    into owned_keys
    from public.messages m
    where m.chat_id = cid and m.sender_id = uid and m.file_key is not null;
    delete from public.chats where id = cid;
  end if;
  return owned_keys;
end $$;

revoke all on function is_member(uuid) from public;
grant execute on function is_member(uuid) to authenticated;
revoke all on function owns_photo(uuid) from public;
grant execute on function owns_photo(uuid) to authenticated;
revoke all on function is_shared_with_me(uuid) from public;
grant execute on function is_shared_with_me(uuid) to authenticated;
revoke all on function can_receive(uuid, uuid) from public;
grant execute on function can_receive(uuid, uuid) to authenticated;
revoke all on function can_view_photo(uuid) from public;
grant execute on function can_view_photo(uuid) to authenticated;
revoke all on function is_chat_member(uuid) from public;
grant execute on function is_chat_member(uuid) to authenticated;
revoke all on function create_family(text) from public;
grant execute on function create_family(text) to authenticated;
revoke all on function join_family(uuid) from public;
grant execute on function join_family(uuid) to authenticated;
revoke all on function get_join_requests(uuid) from public;
grant execute on function get_join_requests(uuid) to authenticated;
revoke all on function review_join_request(uuid, boolean) from public;
grant execute on function review_join_request(uuid, boolean) to authenticated;
revoke all on function get_my_join_requests() from public;
grant execute on function get_my_join_requests() to authenticated;
revoke all on function rotate_invite_code(uuid) from public;
grant execute on function rotate_invite_code(uuid) to authenticated;
revoke all on function remove_member(uuid, uuid) from public;
grant execute on function remove_member(uuid, uuid) to authenticated;
revoke all on function leave_family(uuid) from public;
grant execute on function leave_family(uuid) to authenticated;
revoke all on function get_or_create_dm(uuid, uuid) from public;
grant execute on function get_or_create_dm(uuid, uuid) to authenticated;
revoke all on function open_snap(uuid) from public;
grant execute on function open_snap(uuid) to authenticated;
revoke all on function consume_snap(uuid) from public;
grant execute on function consume_snap(uuid) to authenticated;
revoke all on function can_view_snap(text) from public;
grant execute on function can_view_snap(text) to authenticated;
revoke all on function delete_chat(uuid) from public;
grant execute on function delete_chat(uuid) to authenticated;

-- Security rules
alter table profiles enable row level security;
alter table families enable row level security;
alter table members enable row level security;
alter table photos enable row level security;
alter table photo_shares enable row level security;
alter table photo_reactions enable row level security;
alter table photo_comments enable row level security;
alter table chats enable row level security;
alter table chat_members enable row level security;
alter table messages enable row level security;
alter table join_requests enable row level security;
alter table push_subscriptions enable row level security;

drop policy if exists own_profile on profiles;
drop policy if exists own_profile_select on profiles;
drop policy if exists own_profile_insert on profiles;
drop policy if exists own_profile_update on profiles;
create policy own_profile_select on profiles for select using (id = auth.uid());
create policy own_profile_insert on profiles for insert with check (id = auth.uid());
create policy own_profile_update on profiles for update using (id = auth.uid()) with check (id = auth.uid());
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
    and file_key not like '%..%'
    and file_key not like '%//%'
    and file_key not like auth.uid()::text || '/snaps/%'
    and (thumb_key is null or (
      thumb_key like auth.uid()::text || '/%'
      and thumb_key not like '%..%'
      and thumb_key not like '%//%'
      and thumb_key not like auth.uid()::text || '/snaps/%'
    ))
  );
drop policy if exists edit_photos on photos;
create policy edit_photos on photos for update
  using (owner_id = auth.uid() and is_member(family_id))
  with check (
    owner_id = auth.uid()
    and is_member(family_id)
    and file_key like auth.uid()::text || '/%'
    and file_key not like '%..%'
    and file_key not like '%//%'
    and file_key not like auth.uid()::text || '/snaps/%'
    and (thumb_key is null or (
      thumb_key like auth.uid()::text || '/%'
      and thumb_key not like '%..%'
      and thumb_key not like '%//%'
      and thumb_key not like auth.uid()::text || '/snaps/%'
    ))
  );

create or replace function protect_photo_immutable_fields() returns trigger
language plpgsql set search_path = public as $$
begin
  if auth.uid() is not null then
    if new.id is distinct from old.id
       or new.family_id is distinct from old.family_id
       or new.owner_id is distinct from old.owner_id
       or new.file_key is distinct from old.file_key
       or new.thumb_key is distinct from old.thumb_key
       or new.media_type is distinct from old.media_type then
      raise exception 'Cannot modify immutable photo fields';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists photos_immutable_fields on photos;
create trigger photos_immutable_fields
  before update on photos
  for each row execute function protect_photo_immutable_fields();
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
drop policy if exists update_reactions on photo_reactions;
create policy update_reactions on photo_reactions for update
  using (user_id = auth.uid() and can_view_photo(photo_id))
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

drop policy if exists see_chats on chats;
create policy see_chats on chats for select
  using (is_chat_member(id));

drop policy if exists see_chat_members on chat_members;
create policy see_chat_members on chat_members for select
  using (is_chat_member(chat_id));
drop policy if exists mark_chat_read on chat_members;
create policy mark_chat_read on chat_members for update
  using (user_id = auth.uid() and is_chat_member(chat_id))
  with check (user_id = auth.uid() and is_chat_member(chat_id));

drop policy if exists see_messages on messages;
create policy see_messages on messages for select
  using (is_chat_member(chat_id));
drop policy if exists add_messages on messages;
create policy add_messages on messages for insert
  with check (
    sender_id = auth.uid()
    and is_chat_member(chat_id)
    and (file_key is null or (
      file_key like auth.uid()::text || '/snaps/%'
      and file_key not like '%..%'
      and file_key not like '%//%'
    ))
    and view_count = 0
    and opened_at is null
    and last_opened_at is null
    and consumed = false
  );
drop policy if exists remove_messages on messages;
create policy remove_messages on messages for delete
  using (sender_id = auth.uid() and is_chat_member(chat_id));

drop policy if exists see_join_requests on join_requests;
create policy see_join_requests on join_requests for select
  using (
    user_id = auth.uid()
    or exists(select 1 from families f where f.id = join_requests.family_id and f.created_by = auth.uid())
  );
drop policy if exists cancel_join_request on join_requests;
create policy cancel_join_request on join_requests for delete
  using (user_id = auth.uid() and status in ('pending', 'rejected'));

drop policy if exists own_push_subs on push_subscriptions;
create policy own_push_subs on push_subscriptions for all
  using (user_id = auth.uid()) with check (user_id = auth.uid());

create or replace function validate_push_subscription() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.endpoint is null
     or char_length(new.endpoint) > 2048
     or new.endpoint ~ '[[:space:]]'
     or new.endpoint !~ '^https://[^/@:?#[:space:]]+(/|$)'
     or new.endpoint ~* '^https://(localhost|127\.[^/]*|10\.[^/]*|192\.168\.[^/]*|172\.(1[6-9]|2[0-9]|3[01])\.[^/]*|169\.254\.[^/]*|0\.0\.0\.0|\[[^/]*|[^/]*\.(local|internal|localhost|supabase\.co|supabase\.in))(/|$)' then
    raise exception 'Invalid push subscription endpoint';
  end if;
  return new;
end $$;

drop trigger if exists push_subscriptions_validate on push_subscriptions;
create trigger push_subscriptions_validate
  before insert or update on push_subscriptions
  for each row execute function validate_push_subscription();

do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin alter publication supabase_realtime add table public.messages; exception when duplicate_object then null; end;
    begin alter publication supabase_realtime add table public.photos; exception when duplicate_object then null; end;
    begin alter publication supabase_realtime add table public.photo_comments; exception when duplicate_object then null; end;
    begin alter publication supabase_realtime add table public.join_requests; exception when duplicate_object then null; end;
  end if;
end $$;

notify pgrst, 'reload schema';
