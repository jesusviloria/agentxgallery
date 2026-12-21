-- ============================================================================
-- AGENTX GALLERY 2.0 — Rollback reversible de la migración 0002
-- NO elimina tablas base de v1.0 ni fotografías ni galerías existentes.
-- Ejecutar únicamente si se desea revertir los objetos creados por 0002.
-- ============================================================================

drop trigger if exists on_auth_user_created on auth.users;
drop function if exists public.handle_new_auth_user();

drop table if exists public.payment_transactions;
drop table if exists public.gallery_subscriptions;
drop table if exists public.gallery_visitors;

alter table public.gallery_events drop column if exists visitor_user_id;
alter table public.favorites drop column if exists visitor_user_id;
alter table public.visitor_sessions
  drop column if exists visitor_user_id,
  drop column if exists is_authenticated;

alter table public.galleries
  drop column if exists description,
  drop column if exists free_access_started_at,
  drop column if exists free_access_ends_at,
  drop column if exists access_status,
  drop column if exists subscription_status,
  drop column if exists next_billing_date,
  drop column if exists grace_period_ends_at,
  drop column if exists cover_updated_at,
  drop column if exists session_ttl_hours;

drop table if exists public.user_profiles;
