# Base de Datos y Migraciones — AGENTX GALLERY 2.0

## Migraciones existentes
1. `supabase/migrations/0001_initial_schema.sql` — Esquema base v1.0 (7 tablas, FK compuesta `galleries_cover_photo_fk`, trigger `trg_photos_clear_cover_on_trash`, RPCs `claim_next_processing_job` y `claim_next_download_job`, RLS).
2. `supabase/migrations/0002_gallery_2_0_evolution.sql` — Evolución aditiva 2.0 (4 tablas nuevas, columnas de vigencia de 30 días y suscripción, `visitor_user_id`, trigger `on_auth_user_created`, backfill no destructivo, RLS y `GRANT` exclusivos para `service_role`).
3. `supabase/migrations/0002_gallery_2_0_rollback.sql` — Script de reversión de `0002` sin eliminar tablas ni fotografías base. **No ejecutar salvo decisión explícita de rollback.**

## Inventario de las 11 tablas en `public`
- `galleries` — Galerías por `owner_id`, `cover_photo_id` manual, `public_token`, estado, acceso, descargas y vigencia 30d/suscripción.
- `photos` — Fotografías activas y en papelera (`deleted_at`), soporte RAW (`is_raw`, `raw_format`, `preview_source`), claves B2 y `drive_asset_id`.
- `visitor_sessions` — Sesiones de navegación vinculables a `visitor_user_id`.
- `favorites` — Favoritos persistentes sin duplicados por `(photo_id, visitor_user_id)`.
- `gallery_events` — Analítica diferenciada (`visit`, `photo_view`, `download_single`, `download_bulk`).
- `processing_jobs` — Cola de miniaturas y previews (`FOR UPDATE SKIP LOCKED`).
- `download_jobs` — Cola asíncrona de ZIPs masivos para galerías grandes/RAW.
- `user_profiles` — Perfiles globales (`role`: `visitor | photographer | superadmin`, `account_status`, `storage_quota_bytes`).
- `gallery_visitors` — Relación visitante global ↔ galería (`first_visited_at`, `last_activity_at`, `is_blocked`, `download_revoked`).
- `gallery_subscriptions` — Suscripciones mensuales por galería (`$10.000 COP`).
- `payment_transactions` — Transacciones verificadas por webhook con `provider_transaction_id UNIQUE` e `idempotency_key UNIQUE`.
