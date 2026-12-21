-- ============================================================================
-- AGENTX GALLERY — Migración inicial (PostgreSQL / Supabase)
-- Incluye:
--   - Galerías con portada seleccionada manualmente (nunca automática)
--   - Fotos con soporte RAW (Canon CR3) + preview independiente/Lightroom
--   - Papelera recuperable (soft delete via deleted_at)
--   - Sesiones anónimas de visitantes y favoritas persistentes
--   - Estadísticas diferenciadas (visitas, sesiones únicas, descargas indiv./masivas)
--   - Cola de procesamiento de imágenes y cola preparada para ZIPs masivos/RAW
--   - Campo drive_asset_id para integración futura con AGENTX Drive
--   - Políticas RLS estrictas (cero acceso directo para anon)
-- ============================================================================

create extension if not exists pgcrypto;

-- ----------------------------------------------------------------------------
-- Función genérica para updated_at
-- ----------------------------------------------------------------------------
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- ----------------------------------------------------------------------------
-- 1. Galerías
-- ----------------------------------------------------------------------------
create table if not exists public.galleries (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  public_token text not null unique,
  title text not null,
  welcome_message text not null default 'Tus fotografías están listas.',
  cover_photo_id uuid null,
  status text not null default 'draft' check (status in ('draft', 'pub', 'off')),
  access_mode text not null default 'pass' check (access_mode in ('free', 'pass')),
  password_hash text null,
  expires_at date null,
  is_revoked boolean not null default false,
  download_mode text not null default 'all' check (download_mode in ('none', 'sel', 'all')),
  download_quality text not null default 'both' check (download_quality in ('orig', 'opt', 'both')),
  allow_single_download boolean not null default true,
  allow_bulk_download boolean not null default true,
  allow_favorites boolean not null default true,
  token_version integer not null default 1 check (token_version >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger trg_galleries_updated_at
  before update on public.galleries
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 2. Fotografías (con soporte RAW/CR3, preview independiente y papelera)
-- ----------------------------------------------------------------------------
create table if not exists public.photos (
  id uuid primary key default gen_random_uuid(),
  gallery_id uuid not null references public.galleries(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  drive_asset_id uuid null, -- Preparado para reutilizar activos de AGENTX Drive
  original_filename text not null,
  mime_type text not null,
  size_bytes bigint not null check (size_bytes > 0),
  width integer null check (width is null or width > 0),
  height integer null check (height is null or height > 0),
  is_raw boolean not null default false,
  raw_format text null, -- ej. 'CR3'
  preview_source text not null default 'auto'
    check (preview_source in ('auto', 'manual_override')),
  b2_original_key text not null unique,
  b2_preview_key text null,
  b2_thumb_key text null,
  processing_status text not null default 'uploading'
    check (processing_status in ('uploading', 'pending', 'processing', 'ready', 'needs_preview', 'failed')),
  processing_error text null,
  sort_order integer not null default 0,
  download_allowed boolean not null default true,
  deleted_at timestamptz null, -- NULL = activa; con fecha = en papelera recuperable
  deleted_by uuid null references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, gallery_id)
);

create trigger trg_photos_updated_at
  before update on public.photos
  for each row execute function public.set_updated_at();

-- FK compuesta: asegura que la portada SIEMPRE pertenece a la misma galería
-- y si la foto se elimina definitivamente, cover_photo_id vuelve a NULL.
alter table public.galleries
  drop constraint if exists galleries_cover_photo_fk;

alter table public.galleries
  add constraint galleries_cover_photo_fk
  foreign key (cover_photo_id, id)
  references public.photos(id, gallery_id)
  on delete set null (cover_photo_id);

-- Si la foto de portada se envía a la papelera, limpiar cover_photo_id (nunca auto-elegir otra)
create or replace function public.clear_cover_when_photo_trashed()
returns trigger
language plpgsql
as $$
begin
  if old.deleted_at is null and new.deleted_at is not null then
    update public.galleries
    set cover_photo_id = null
    where id = new.gallery_id and cover_photo_id = new.id;
  end if;
  return new;
end;
$$;

create trigger trg_photos_clear_cover_on_trash
  after update of deleted_at on public.photos
  for each row execute function public.clear_cover_when_photo_trashed();

-- ----------------------------------------------------------------------------
-- 3. Sesiones anónimas de visitantes (sin registro)
-- ----------------------------------------------------------------------------
create table if not exists public.visitor_sessions (
  id uuid primary key default gen_random_uuid(),
  gallery_id uuid not null references public.galleries(id) on delete cascade,
  session_token_hash text not null unique,
  label text null, -- etiqueta opcional legible ej. "Visitante #1"
  user_agent text null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- 4. Favoritas persistentes
-- ----------------------------------------------------------------------------
create table if not exists public.favorites (
  id uuid primary key default gen_random_uuid(),
  gallery_id uuid not null references public.galleries(id) on delete cascade,
  photo_id uuid not null references public.photos(id) on delete cascade,
  visitor_session_id uuid not null references public.visitor_sessions(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (photo_id, visitor_session_id)
);

-- ----------------------------------------------------------------------------
-- 5. Eventos de analítica diferenciados
-- ----------------------------------------------------------------------------
create table if not exists public.gallery_events (
  id uuid primary key default gen_random_uuid(),
  gallery_id uuid not null references public.galleries(id) on delete cascade,
  photo_id uuid null references public.photos(id) on delete set null,
  visitor_session_id uuid null references public.visitor_sessions(id) on delete set null,
  event_type text not null check (event_type in ('visit', 'download_single', 'download_bulk')),
  quality text null check (quality in ('orig', 'opt')),
  photo_count integer not null default 1 check (photo_count > 0),
  created_at timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- 6. Cola de procesamiento de miniaturas y previews
-- ----------------------------------------------------------------------------
create table if not exists public.processing_jobs (
  id uuid primary key default gen_random_uuid(),
  photo_id uuid not null unique references public.photos(id) on delete cascade,
  gallery_id uuid not null references public.galleries(id) on delete cascade,
  source_key text null, -- si es NULL procesa b2_original_key; si tiene valor procesa un JPEG manual para RAW
  status text not null default 'queued' check (status in ('queued', 'processing', 'done', 'failed')),
  attempts integer not null default 0,
  max_attempts integer not null default 3,
  last_error text null,
  locked_at timestamptz null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger trg_processing_jobs_updated_at
  before update on public.processing_jobs
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 7. Cola de descargas masivas en segundo plano (galerías grandes / RAW)
-- ----------------------------------------------------------------------------
create table if not exists public.download_jobs (
  id uuid primary key default gen_random_uuid(),
  gallery_id uuid not null references public.galleries(id) on delete cascade,
  visitor_session_id uuid not null references public.visitor_sessions(id) on delete cascade,
  quality text not null check (quality in ('orig', 'opt')),
  only_favorites boolean not null default false,
  photo_ids uuid[] not null,
  total_files integer not null check (total_files > 0),
  total_bytes bigint not null default 0 check (total_bytes >= 0),
  status text not null default 'queued' check (status in ('queued', 'processing', 'ready', 'failed', 'expired')),
  b2_archive_key text null,
  expires_at timestamptz null,
  error_message text null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger trg_download_jobs_updated_at
  before update on public.download_jobs
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- Índices
-- ----------------------------------------------------------------------------
create index if not exists idx_galleries_owner on public.galleries(owner_id);
create index if not exists idx_photos_gallery_active_order
  on public.photos(gallery_id, sort_order, created_at)
  where deleted_at is null;
create index if not exists idx_photos_gallery_trash
  on public.photos(gallery_id, deleted_at desc)
  where deleted_at is not null;
create index if not exists idx_photos_drive_asset
  on public.photos(drive_asset_id)
  where drive_asset_id is not null;
create index if not exists idx_visitor_sessions_gallery on public.visitor_sessions(gallery_id);
create index if not exists idx_favorites_gallery_session on public.favorites(gallery_id, visitor_session_id);
create index if not exists idx_favorites_photo on public.favorites(photo_id);
create index if not exists idx_events_gallery_type on public.gallery_events(gallery_id, event_type);
create index if not exists idx_processing_jobs_status on public.processing_jobs(status, created_at);
create index if not exists idx_download_jobs_status on public.download_jobs(status, created_at);

-- ----------------------------------------------------------------------------
-- Funciones atómicas de cola para el worker (SKIP LOCKED)
-- Solo ejecutables por service_role
-- ----------------------------------------------------------------------------
create or replace function public.claim_next_processing_job()
returns setof public.processing_jobs
language plpgsql
security definer
as $$
declare
  claimed public.processing_jobs;
begin
  select *
  into claimed
  from public.processing_jobs
  where status = 'queued'
    and attempts < max_attempts
  order by created_at asc
  for update skip locked
  limit 1;

  if not found then
    return;
  end if;

  update public.processing_jobs
  set status = 'processing',
      attempts = attempts + 1,
      locked_at = now(),
      updated_at = now()
  where id = claimed.id
  returning * into claimed;

  return next claimed;
end;
$$;

create or replace function public.claim_next_download_job()
returns setof public.download_jobs
language plpgsql
security definer
as $$
declare
  claimed public.download_jobs;
begin
  select *
  into claimed
  from public.download_jobs
  where status = 'queued'
  order by created_at asc
  for update skip locked
  limit 1;

  if not found then
    return;
  end if;

  update public.download_jobs
  set status = 'processing',
      updated_at = now()
  where id = claimed.id
  returning * into claimed;

  return next claimed;
end;
$$;

revoke all on function public.claim_next_processing_job() from public, anon, authenticated;
grant execute on function public.claim_next_processing_job() to service_role;

revoke all on function public.claim_next_download_job() from public, anon, authenticated;
grant execute on function public.claim_next_download_job() to service_role;

-- ----------------------------------------------------------------------------
-- Row Level Security (RLS)
-- Principio: anon tiene CERO acceso directo. Todo acceso público pasa por FastAPI.
-- authenticated solo accede a sus propios recursos (owner_id = auth.uid()).
-- ----------------------------------------------------------------------------
alter table public.galleries enable row level security;
alter table public.photos enable row level security;
alter table public.visitor_sessions enable row level security;
alter table public.favorites enable row level security;
alter table public.gallery_events enable row level security;
alter table public.processing_jobs enable row level security;
alter table public.download_jobs enable row level security;

-- Galerías: control total solo para su dueño
drop policy if exists "galleries_owner_all" on public.galleries;
create policy "galleries_owner_all" on public.galleries
  for all to authenticated
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid());

-- Fotos: control total solo para su dueño
drop policy if exists "photos_owner_all" on public.photos;
create policy "photos_owner_all" on public.photos
  for all to authenticated
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid());

-- Visitantes, favoritas, eventos y colas: solo lectura para el dueño de la galería
drop policy if exists "visitor_sessions_owner_select" on public.visitor_sessions;
create policy "visitor_sessions_owner_select" on public.visitor_sessions
  for select to authenticated
  using (exists (
    select 1 from public.galleries g
    where g.id = visitor_sessions.gallery_id and g.owner_id = auth.uid()
  ));

drop policy if exists "favorites_owner_select" on public.favorites;
create policy "favorites_owner_select" on public.favorites
  for select to authenticated
  using (exists (
    select 1 from public.galleries g
    where g.id = favorites.gallery_id and g.owner_id = auth.uid()
  ));

drop policy if exists "gallery_events_owner_select" on public.gallery_events;
create policy "gallery_events_owner_select" on public.gallery_events
  for select to authenticated
  using (exists (
    select 1 from public.galleries g
    where g.id = gallery_events.gallery_id and g.owner_id = auth.uid()
  ));

drop policy if exists "processing_jobs_owner_select" on public.processing_jobs;
create policy "processing_jobs_owner_select" on public.processing_jobs
  for select to authenticated
  using (exists (
    select 1 from public.galleries g
    where g.id = processing_jobs.gallery_id and g.owner_id = auth.uid()
  ));

drop policy if exists "download_jobs_owner_select" on public.download_jobs;
create policy "download_jobs_owner_select" on public.download_jobs
  for select to authenticated
  using (exists (
    select 1 from public.galleries g
    where g.id = download_jobs.gallery_id and g.owner_id = auth.uid()
  ));
