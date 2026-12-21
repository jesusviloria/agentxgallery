# Changelog

## [2.0.0] — 2026-12-21
### Añadido
- Visor fotográfico responsive sin recortes (`object-fit: contain` estricto) para escritorio, tablet, móvil vertical y horizontal.
- Doble clic restringido únicamente dentro de la fotografía abierta + botón visible `Me gusta` sincronizado con cuenta global.
- Cuentas globales de visitantes (Supabase Auth + `user_profiles` + `gallery_visitors` + `/account`) y matriz estricta de permisos (anónimo ve fotos; Me gusta y descargas requieren cuenta registrada).
- PWA individual por galería (`/api/public/galleries/{token}/manifest.webmanifest`, iconos dinámicos `180/192/512` derivados de `cover_photo_id`, `apple-touch-icon` versionado y Service Worker offline aislado por galería).
- PWA independiente **AGENTX STUDIO** (`/studio-manifest.webmanifest`, dashboard de inicio, almacenamiento vs cuota, lotes con cancelación/reintentos, gestión de visitantes, revocación y bloqueos).
- Arquitectura SaaS multi-fotógrafo con rol `superadmin` (`/api/superadmin/*` y `/superadmin`).
- Modelo comercial de 30 días gratuitos desde creación del enlace + suscripción mensual de `$10.000 COP` por galería con capa desacoplada para Wompi y Mercado Pago (webhooks verificados e idempotentes, conservación garantizada de originales al vencer).
- Página pública comercial en `/` y artefactos de despliegue para Cloudflare Pages (`_redirects`, `_headers`, `backend/Dockerfile`, `docs/DEPLOYMENT_CLOUDFLARE.md`).
- Migración incremental `0002_gallery_2_0_evolution.sql` + rollback reversible `0002_gallery_2_0_rollback.sql`.
- CI de GitHub Actions (`.github/workflows/ci.yml`) con validación frontend, backend, escaneo de secretos y SQL.

### Seguridad y Hardening
- RBAC fail-closed en `backend/app/security/auth.py` (elimina fallback fail-open en consulta de `user_profiles`).
- Eliminado secreto fallback en tokens de preview manual en `admin_photos.py` y añadida expiración de 1 hora.
- Cumplimiento de cuota de almacenamiento por fotógrafo (`413`) en `presign_photo_upload`.
- Soporte de `CF-Connecting-IP` / `X-Forwarded-For` en rate limiting de `/unlock`.
- Validación de pertenencia de `photo_id` en `record_photo_view` y validación de monto/moneda COP en webhooks de pago.
- Aislamiento estricto por token de galería en el Service Worker offline (`sw.js`).

## [1.0.0] — 2026-12-21
- Prototipo migrado fielmente a React + TypeScript + Vite y FastAPI.
- Supabase PostgreSQL + RLS (`0001_initial_schema.sql`), Backblaze B2 privado (`StorageService`), Worker (JPEG/PNG/WebP/HEIC/Canon CR3 + Lightroom preview manual), portada manual obligatoria y papelera recuperable.
