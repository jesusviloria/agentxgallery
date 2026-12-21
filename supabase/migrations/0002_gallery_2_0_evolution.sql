-- ============================================================================
-- AGENTX GALLERY 2.0 — Migración incremental y no destructiva (0002)
-- Conserva 100% de tablas, galerías, fotografías, RLS y datos existentes.
--
-- Incluye:
--   1. user_profiles (roles: visitor | photographer | superadmin, estado cuenta, cuota)
--   2. Columnas de vigencia gratuita (30 días desde creación del enlace) y suscripción en galleries
--   3. gallery_visitors (identificación global de visitantes por galería + bloqueos/revocación)
--   4. Vínculo opcional visitor_user_id en visitor_sessions, favorites y gallery_events
--   5. gallery_subscriptions y payment_transactions (modelo $10.000 COP/mes + idempotencia webhooks)
--   6. Políticas RLS estrictas y GRANT mínimos exclusivos para service_role
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Perfiles globales de usuarios (Visitantes, Fotógrafos, Superadmin)
-- ----------------------------------------------------------------------------
create table if not exists public.user_profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  role text not null default 'visitor' check (role in ('visitor', 'photographer', 'superadmin')),
  full_name text not null default '',
  email text not null,
  account_status text not null default 'active' check (account_status in ('active', 'suspended')),
  storage_quota_bytes bigint not null default 53687091200 check (storage_quota_bytes > 0), -- 50 GB default
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists trg_user_profiles_updated_at on public.user_profiles;
create trigger trg_user_profiles_updated_at
  before update on public.user_profiles
  for each row execute function public.set_updated_at();

-- Backfill seguro: los usuarios existentes previos a 2.0 son fotógrafos ya registrados
insert into public.user_profiles (id, role, full_name, email)
select
  u.id,
  coalesce(nullif(u.raw_user_meta_data->>'role', ''), 'photographer'),
  coalesce(nullif(u.raw_user_meta_data->>'full_name', ''), split_part(coalesce(u.email, ''), '@', 1)),
  coalesce(u.email, '')
from auth.users u
on conflict (id) do nothing;

-- Trigger automático al registrar nuevos usuarios en Supabase Auth
create or replace function public.handle_new_auth_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  requested_role text;
begin
  -- Por seguridad, nunca permitir auto-asignación de 'superadmin' desde el cliente
  requested_role := coalesce(new.raw_user_meta_data->>'role', 'visitor');
  if requested_role not in ('visitor', 'photographer') then
    requested_role := 'visitor';
  end if;

  insert into public.user_profiles (id, role, full_name, email)
  values (
    new.id,
    requested_role,
    coalesce(nullif(new.raw_user_meta_data->>'full_name', ''), split_part(coalesce(new.email, ''), '@', 1)),
    coalesce(new.email, '')
  )
  on conflict (id) do update
  set email = excluded.email,
      full_name = case when user_profiles.full_name = '' then excluded.full_name else user_profiles.full_name end,
      updated_at = now();

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_auth_user();

-- ----------------------------------------------------------------------------
-- 2. Evolución no destructiva de public.galleries
--    Vigencia gratuita 30 días desde generación del enlace + suscripción + PWA
-- ----------------------------------------------------------------------------
alter table public.galleries
  add column if not exists description text not null default '',
  add column if not exists free_access_started_at timestamptz not null default now(),
  add column if not exists free_access_ends_at timestamptz not null default (now() + interval '30 days'),
  add column if not exists access_status text not null default 'free_active',
  add column if not exists subscription_status text not null default 'none',
  add column if not exists next_billing_date timestamptz null,
  add column if not exists grace_period_ends_at timestamptz null,
  add column if not exists cover_updated_at timestamptz not null default now(),
  add column if not exists session_ttl_hours integer not null default 168;

-- Backfill coherente para galerías ya creadas (30 días exactos desde su created_at)
update public.galleries
set
  free_access_started_at = created_at,
  free_access_ends_at = created_at + interval '30 days',
  grace_period_ends_at = coalesce(grace_period_ends_at, created_at + interval '60 days')
where free_access_started_at > created_at + interval '1 minute';

alter table public.galleries
  drop constraint if exists galleries_access_status_check;
alter table public.galleries
  add constraint galleries_access_status_check
  check (access_status in ('free_active', 'payment_pending', 'subscription_active', 'expired', 'suspended'));

alter table public.galleries
  drop constraint if exists galleries_subscription_status_check;
alter table public.galleries
  add constraint galleries_subscription_status_check
  check (subscription_status in ('none', 'pending', 'active', 'past_due', 'canceled', 'suspended'));

alter table public.galleries
  drop constraint if exists galleries_session_ttl_check;
alter table public.galleries
  add constraint galleries_session_ttl_check
  check (session_ttl_hours >= 1 and session_ttl_hours <= 720);

-- ----------------------------------------------------------------------------
-- 3. Identificación global de visitantes por galería + control de permisos
-- ----------------------------------------------------------------------------
create table if not exists public.gallery_visitors (
  id uuid primary key default gen_random_uuid(),
  gallery_id uuid not null references public.galleries(id) on delete cascade,
  visitor_user_id uuid not null references public.user_profiles(id) on delete cascade,
  first_visited_at timestamptz not null default now(),
  last_activity_at timestamptz not null default now(),
  sessions_count integer not null default 1 check (sessions_count >= 0),
  photos_viewed_count integer not null default 0 check (photos_viewed_count >= 0),
  is_blocked boolean not null default false,
  download_revoked boolean not null default false,
  notes text null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (gallery_id, visitor_user_id)
);

drop trigger if exists trg_gallery_visitors_updated_at on public.gallery_visitors;
create trigger trg_gallery_visitors_updated_at
  before update on public.gallery_visitors
  for each row execute function public.set_updated_at();

-- Vincular sesiones, favoritos y eventos con la cuenta global del visitante
alter table public.visitor_sessions
  add column if not exists visitor_user_id uuid null references public.user_profiles(id) on delete set null,
  add column if not exists is_authenticated boolean not null default false;

alter table public.favorites
  add column if not exists visitor_user_id uuid null references public.user_profiles(id) on delete cascade;

create unique index if not exists idx_favorites_photo_visitor_user
  on public.favorites(photo_id, visitor_user_id)
  where visitor_user_id is not null;

alter table public.gallery_events
  add column if not exists visitor_user_id uuid null references public.user_profiles(id) on delete set null;

-- Permitir registrar también vista de foto ('photo_view') en gallery_events
alter table public.gallery_events
  drop constraint if exists gallery_events_event_type_check;
alter table public.gallery_events
  add constraint gallery_events_event_type_check
  check (event_type in ('visit', 'photo_view', 'download_single', 'download_bulk'));

-- ----------------------------------------------------------------------------
-- 4. Suscripciones mensuales por galería ($10.000 COP/mes) y transacciones
-- ----------------------------------------------------------------------------
create table if not exists public.gallery_subscriptions (
  id uuid primary key default gen_random_uuid(),
  gallery_id uuid not null references public.galleries(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  payer_user_id uuid null references public.user_profiles(id) on delete set null,
  provider text not null check (provider in ('wompi', 'mercadopago', 'sandbox')),
  provider_subscription_id text null,
  plan_code text not null default 'gallery_monthly_cop_10000',
  amount_cop integer not null default 10000 check (amount_cop > 0),
  currency text not null default 'COP',
  status text not null default 'pending'
    check (status in ('pending', 'active', 'past_due', 'canceled', 'suspended')),
  current_period_start timestamptz null,
  current_period_end timestamptz null,
  next_billing_date timestamptz null,
  canceled_at timestamptz null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists trg_gallery_subscriptions_updated_at on public.gallery_subscriptions;
create trigger trg_gallery_subscriptions_updated_at
  before update on public.gallery_subscriptions
  for each row execute function public.set_updated_at();

create table if not exists public.payment_transactions (
  id uuid primary key default gen_random_uuid(),
  subscription_id uuid null references public.gallery_subscriptions(id) on delete set null,
  gallery_id uuid not null references public.galleries(id) on delete cascade,
  payer_user_id uuid null references public.user_profiles(id) on delete set null,
  provider text not null check (provider in ('wompi', 'mercadopago', 'sandbox')),
  provider_transaction_id text not null unique,
  idempotency_key text not null unique,
  amount_cop integer not null check (amount_cop > 0),
  currency text not null default 'COP',
  status text not null check (status in ('pending', 'approved', 'declined', 'voided', 'error')),
  webhook_verified boolean not null default false,
  raw_event_type text null,
  failure_reason text null,
  paid_at timestamptz null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists trg_payment_transactions_updated_at on public.payment_transactions;
create trigger trg_payment_transactions_updated_at
  before update on public.payment_transactions
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 5. Índices de rendimiento multi-tenant y billing
-- ----------------------------------------------------------------------------
create index if not exists idx_user_profiles_role on public.user_profiles(role);
create index if not exists idx_galleries_access_status on public.galleries(access_status, free_access_ends_at);
create index if not exists idx_gallery_visitors_gallery on public.gallery_visitors(gallery_id, last_activity_at desc);
create index if not exists idx_gallery_visitors_user on public.gallery_visitors(visitor_user_id);
create index if not exists idx_visitor_sessions_user on public.visitor_sessions(visitor_user_id) where visitor_user_id is not null;
create index if not exists idx_favorites_user on public.favorites(visitor_user_id) where visitor_user_id is not null;
create index if not exists idx_events_visitor_user on public.gallery_events(gallery_id, visitor_user_id) where visitor_user_id is not null;
create index if not exists idx_subscriptions_gallery on public.gallery_subscriptions(gallery_id, status);
create index if not exists idx_transactions_gallery on public.payment_transactions(gallery_id, created_at desc);

-- ----------------------------------------------------------------------------
-- 6. RLS estricto y GRANT mínimos (solo service_role accede vía FastAPI)
-- ----------------------------------------------------------------------------
alter table public.user_profiles enable row level security;
alter table public.gallery_visitors enable row level security;
alter table public.gallery_subscriptions enable row level security;
alter table public.payment_transactions enable row level security;

-- Políticas de defensa en profundidad para authenticated (sin otorgar GRANT innecesarios)
drop policy if exists "user_profiles_self_select" on public.user_profiles;
create policy "user_profiles_self_select" on public.user_profiles
  for select to authenticated
  using (id = auth.uid());

drop policy if exists "gallery_visitors_owner_select" on public.gallery_visitors;
create policy "gallery_visitors_owner_select" on public.gallery_visitors
  for select to authenticated
  using (exists (
    select 1 from public.galleries g
    where g.id = gallery_visitors.gallery_id and g.owner_id = auth.uid()
  ));

drop policy if exists "gallery_subscriptions_owner_select" on public.gallery_subscriptions;
create policy "gallery_subscriptions_owner_select" on public.gallery_subscriptions
  for select to authenticated
  using (owner_id = auth.uid());

drop policy if exists "payment_transactions_owner_select" on public.payment_transactions;
create policy "payment_transactions_owner_select" on public.payment_transactions
  for select to authenticated
  using (exists (
    select 1 from public.galleries g
    where g.id = payment_transactions.gallery_id and g.owner_id = auth.uid()
  ));

-- GRANT mínimos exclusivamente para service_role (anon y authenticated permanecen sin acceso directo)
grant usage on schema public to service_role;

grant select, insert, update on table
  public.user_profiles,
  public.gallery_visitors,
  public.gallery_subscriptions,
  public.payment_transactions
to service_role;
