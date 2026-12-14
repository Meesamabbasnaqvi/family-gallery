-- Family gallery: run once in the Supabase SQL Editor

create table profiles (
  id uuid primary key references auth.users on delete cascade,
  name text not null
);

create table families (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  invite_code uuid not null default gen_random_uuid()
);

create table members (
  family_id uuid references families on delete cascade,
  user_id uuid references profiles on delete cascade,
  primary key (family_id, user_id)
);

create table photos (
  id uuid primary key default gen_random_uuid(),
  family_id uuid not null,
  owner_id uuid not null default auth.uid(),
  file_key text not null unique,   -- path of the file in R2
  visibility text not null default 'private'
    check (visibility in ('private','family','selected')),
  created_at timestamptz not null default now(),
  foreign key (family_id, owner_id) references members on delete cascade
);

create table photo_shares (
  photo_id uuid references photos on delete cascade,
  user_id uuid references profiles on delete cascade,
  primary key (photo_id, user_id)
);

-- Helpers (security definer avoids policies calling each other in a loop)
create function is_member(f uuid) returns boolean
language sql security definer stable set search_path = public as
$$ select exists(select 1 from members where family_id = f and user_id = auth.uid()) $$;

create function owns_photo(p uuid) returns boolean
language sql security definer stable set search_path = public as
$$ select exists(select 1 from photos where id = p and owner_id = auth.uid() and is_member(family_id)) $$;

create function is_shared_with_me(p uuid) returns boolean
language sql security definer stable set search_path = public as
$$ select exists(select 1 from photo_shares where photo_id = p and user_id = auth.uid()) $$;

create function can_receive(p uuid, u uuid) returns boolean
language sql security definer stable set search_path = public as
$$ select exists(select 1 from photos ph join members m on m.family_id = ph.family_id
                 where ph.id = p and m.user_id = u) $$;

create function create_family(family_name text) returns uuid
language plpgsql security definer set search_path = public as $$
declare f uuid;
begin
  insert into families(name) values (family_name) returning id into f;
  insert into members values (f, auth.uid());
  return f;
end $$;

create function join_family(code uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare f uuid;
begin
  select id into f from families where invite_code = code;
  if f is null then raise exception 'Invalid invite code'; end if;
  insert into members values (f, auth.uid()) on conflict do nothing;
  return f;
end $$;

-- Security rules
alter table profiles enable row level security;
alter table families enable row level security;
alter table members enable row level security;
alter table photos enable row level security;
alter table photo_shares enable row level security;

create policy own_profile on profiles for all
  using (id = auth.uid()) with check (id = auth.uid());
create policy see_relatives on profiles for select
  using (exists(select 1 from members m where m.user_id = profiles.id and is_member(m.family_id)));
create policy see_family on families for select using (is_member(id));
create policy see_members on members for select using (is_member(family_id));

create policy see_photos on photos for select using (
  is_member(family_id) and (
    owner_id = auth.uid()
    or visibility = 'family'
    or (visibility = 'selected' and is_shared_with_me(id))
  ));
create policy add_photos on photos for insert
  with check (owner_id = auth.uid() and is_member(family_id)
              and file_key like auth.uid()::text || '/%');
create policy edit_photos on photos for update
  using (owner_id = auth.uid() and is_member(family_id))
  with check (owner_id = auth.uid() and is_member(family_id)
              and file_key like auth.uid()::text || '/%');
create policy delete_photos on photos for delete using (owner_id = auth.uid());

create policy see_shares on photo_shares for select
  using (user_id = auth.uid() or owns_photo(photo_id));
create policy add_shares on photo_shares for insert
  with check (owns_photo(photo_id) and can_receive(photo_id, user_id));
create policy remove_shares on photo_shares for delete using (owns_photo(photo_id));
