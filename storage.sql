-- Run in the Supabase SQL Editor, after schema.sql
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'photos',
  'photos',
  false,
  26214400,
  array['image/jpeg', 'video/mp4', 'video/webm', 'video/quicktime']
)
on conflict (id) do update set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- You can upload only into your own folder
drop policy if exists photo_upload on storage.objects;
create policy photo_upload on storage.objects for insert to authenticated
  with check (
    bucket_id = 'photos'
    and (storage.foldername(name))[1] = auth.uid()::text
    and name not like '%..%'
    and name not like '%//%'
  );

-- You can view your own files, plus any gallery photo/thumbnail or unconsumed chat snap you can access
drop policy if exists photo_view on storage.objects;
create policy photo_view on storage.objects for select to authenticated
  using (bucket_id = 'photos' and name not like '%..%' and name not like '%//%' and (
    (storage.foldername(name))[1] = auth.uid()::text
    or exists (
      select 1 from public.photos p
      where (p.file_key = objects.name or p.thumb_key = objects.name)
        and public.can_view_photo(p.id)
    )
    or public.can_view_snap(objects.name)
  ));

drop policy if exists photo_remove on storage.objects;
create policy photo_remove on storage.objects for delete to authenticated
  using (
    bucket_id = 'photos'
    and (storage.foldername(name))[1] = auth.uid()::text
    and name not like '%..%'
    and name not like '%//%'
  );
