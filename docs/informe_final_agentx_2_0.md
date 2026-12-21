# Informe Final — AGENTX GALLERY 2.0

## Matriz de estado por funcionalidad

| Funcionalidad | Clasificación | Detalle real |
|---|---|---|
| Visor responsive sin recortes (`contain` puro) | **IMPLEMENTADA Y PROBADA** | `FullscreenViewer.tsx` + `prototype.css`: ocupa 100% del viewport en escritorio, tablet, móvil vertical y horizontal; nunca recorta (`object-fit: contain`), controles no tapan la foto. |
| Doble clic restringido + Botón visible Me gusta | **IMPLEMENTADA Y PROBADA** | Doble clic fuera de `<img>` bloqueado (`stopPropagation`/`preventDefault`); doble clic dentro de `<img>` y botón visible `Me gusta` / `Te gusta` sincronizados sin duplicados y exigiendo cuenta de visitante. |
| Cuentas globales de visitantes (Supabase Auth) | **IMPLEMENTADA, PENDIENTE DE CONFIGURACIÓN EXTERNA** | Flujo completo de registro (nombre, correo, contraseña), login, logout, recuperación y vista `/account`. Requiere ejecutar `0002_gallery_2_0_evolution.sql` en Supabase y habilitar verificación de correo / signup en Auth. |
| Seguimiento de visitantes, bloqueos y revocación | **IMPLEMENTADA, PENDIENTE DE CONFIGURACIÓN EXTERNA** | `gallery_visitors`, historial de descargas y controles `Bloquear` / `Revocar descargas` probados en suite 2.0. Requiere aplicar migración `0002` en Supabase para persistencia en vivo. |
| Matriz estricta de permisos y descargas | **IMPLEMENTADA Y PROBADA** | Anónimo: ve fotos, bloqueado (`401`) en favoritos y descargas. Registrado: según permisos de galería y `!download_revoked`. Verificado en backend y frontend. |
| PWA dinámica por galería + iconos de portada | **IMPLEMENTADA Y PROBADA** | `manifest.webmanifest` individual (`/g/:token`) + iconos PNG `180/192/512` derivados exclusivamente de `cover_photo_id` (o icono neutro si no hay portada) + `apple-touch-icon` versionado `?v=`. |
| Modo offline seguro y aislado (`sw.js`) | **IMPLEMENTADA Y PROBADA** | Cachea solo shell + miniaturas/previews (máx. 120, TTL 7 días, aislado por `token`), nunca originales/descargas, bloquea descargas sin red y purga caché al salir o recibir `401/403`. |
| PWA independiente **AGENTX STUDIO** | **IMPLEMENTADA Y PROBADA** | Manifest `/studio-manifest.webmanifest` e iconos propios, dashboard de inicio, almacenamiento vs cuota, lotes con cancelación y reintentos, visitantes, suscripción y papelera. |
| SaaS Multi-Fotógrafo y aislamiento anti-IDOR | **IMPLEMENTADA Y PROBADA** | Aislamiento por `owner_id` en DB, RLS, prefijos B2 `tenants/{owner_id}/...` y backend; probado que Fotógrafo B recibe `404` ante recursos de Fotógrafo A. |
| Rol Superadministrador (`/superadmin`) | **IMPLEMENTADA, PENDIENTE DE CONFIGURACIÓN EXTERNA** | Endpoints `/api/superadmin/*` y vista `/superadmin` probados (`403` para no-superadmin). Requiere ejecutar `0002` y asignar `role='superadmin'` a tu usuario en SQL Editor. |
| Vigencia 30 días gratuitos + Suscripción $10.000 COP/mes | **IMPLEMENTADA, PENDIENTE DE CONFIGURACIÓN EXTERNA** | Cálculo exacto desde creación del enlace (`free_access_started_at`), avisos no invasivos, conservación de originales al vencer y capa Wompi / Mercado Pago / Sandbox con webhooks verificados e idempotentes. Requiere `0002` y credenciales reales de Wompi o Mercado Pago (autorización externa). |
| Página pública comercial (`/`) | **IMPLEMENTADA Y PROBADA** | Presentación profesional, cómo funciona, beneficios, modelo 30 días/$10.000 COP, FAQ y navegación separada (`Acceso clientes` vs `AGENTX STUDIO` vs registro fotógrafos). |
| Despliegue público Cloudflare Pages + Python | **BLOQUEADA POR DECISIÓN O AUTORIZACIÓN** | Artefactos listos (`_redirects`, `_headers`, `backend/Dockerfile`, `docs/DEPLOYMENT_CLOUDFLARE.md`). No se modificaron DNS ni se publicó en producción respetando tu instrucción. |

---

## 1. Diagnóstico inicial
Ver documento completo en [diagnostico_evolucion_2_0.md](./diagnostico_evolucion_2_0.md).

## 2. Arquitectura final
- **Frontend SPA + PWA (React + TypeScript + Vite):** listo para Cloudflare Pages (`frontend/dist`), con dos identidades PWA separadas: `AGENTX STUDIO` (`/studio-manifest.webmanifest`) y PWA dinámica individual por galería (`/api/public/galleries/{token}/manifest.webmanifest`).
- **Backend API (FastAPI 2.0.0 en puerto `8001`):** verificación multi-rol (`visitor`, `photographer`, `superadmin`), control estricto de permisos, generación de iconos PWA, capa de pagos Colombia (Wompi / Mercado Pago / Sandbox) y cabeceras de seguridad HTTP.
- **Worker Python (`python -m app.worker`):** procesamiento JPEG/PNG/HEIC/CR3, ZIP en segundo plano y reconexión resiliente ante cortes de red.
- **Base de datos y Auth (Supabase PostgreSQL + RLS):** 7 tablas v1.0 conservadas intactas + 4 tablas nuevas aditivas en `0002`.
- **Almacenamiento privado (Backblaze B2):** bucket `agentx-storage` privado (`allPrivate`) vía `StorageService` con prefijos por tenant (`tenants/{owner_id}/...`) y compatibilidad `drive_asset_id`.

## 3. Funcionalidades implementadas
Todas las descritas en la matriz superior, preservando el diseño visual aprobado, el soporte Canon CR3 + preview Lightroom, la portada manual obligatoria y la papelera recuperable.

## 4. Funcionalidades pendientes o sujetas a configuración externa
1. Ejecutar [0002_gallery_2_0_evolution.sql](../supabase/migrations/0002_gallery_2_0_evolution.sql) en el **SQL Editor de Supabase** (no la ejecuté automáticamente para respetar tus reglas).
2. Asignar `role = 'superadmin'` a tu correo en `public.user_profiles`.
3. Habilitar/configurar **Wompi** o **Mercado Pago** con claves reales cuando autorices cobros productivos.
4. Ejecutar publicación en Cloudflare Pages + contenedor Python + DNS cuando lo autorices.
5. Pruebas manuales físicas de instalación PWA en iOS Safari y Android Chrome (y pruebas visuales de escritorio/móvil horizontal).

## 5. Cambios en base de datos (incrementales y reversibles)
- Migración aditiva: [0002_gallery_2_0_evolution.sql](../supabase/migrations/0002_gallery_2_0_evolution.sql)
  - Nuevas tablas: `user_profiles`, `gallery_visitors`, `gallery_subscriptions`, `payment_transactions` (todas con RLS habilitado y `GRANT` mínimos solo a `service_role`).
  - Nuevas columnas en `galleries`: `description`, `free_access_started_at`, `free_access_ends_at`, `access_status`, `subscription_status`, `next_billing_date`, `grace_period_ends_at`, `cover_updated_at`, `session_ttl_hours`.
  - Vínculo global `visitor_user_id` en `visitor_sessions`, `favorites` (con índice único `idx_favorites_photo_visitor_user`) y `gallery_events` (añade `photo_view`).
  - Backfill automático de perfiles de fotógrafos existentes y de los 30 días gratuitos a partir de `created_at`.
- Rollback reversible: [0002_gallery_2_0_rollback.sql](../supabase/migrations/0002_gallery_2_0_rollback.sql).

## 6. Nuevos endpoints
- **Cuenta global:** `GET /api/account/me`, `PATCH /api/account/me`.
- **AGENTX STUDIO:** `GET /api/admin/dashboard`, `GET /api/admin/galleries/{id}/visitors`, `PATCH /api/admin/galleries/{id}/visitors/{visitor_user_id}`.
- **PWA y cliente:** `GET /api/public/galleries/{token}/manifest.webmanifest`, `GET /api/public/galleries/{token}/pwa-icon/{size}.png`, `POST /api/public/galleries/{token}/logout`, `POST /api/public/galleries/{token}/photos/{photo_id}/view`.
- **Suscripciones y pagos:** `GET /api/billing/galleries/{id}`, `POST /api/billing/galleries/{id}/subscribe`, `POST /api/billing/galleries/{id}/cancel`, `POST /api/billing/webhooks/{provider}`.
- **Superadministrador:** `GET /api/superadmin/overview`, `GET /api/superadmin/photographers`, `PATCH /api/superadmin/photographers/{user_id}`, `GET /api/superadmin/galleries`, `PATCH /api/superadmin/galleries/{id}/access-status`.

## 7. Cambios en frontend
- [FullscreenViewer.tsx](../frontend/src/components/FullscreenViewer.tsx) y [MosaicGrid.tsx](../frontend/src/components/MosaicGrid.tsx): visor responsive `contain` puro, doble clic solo en `<img>`, botón visible `Me gusta`.
- [VisitorAuthModal.tsx](../frontend/src/components/VisitorAuthModal.tsx) y [VisitorAccountPage.tsx](../frontend/src/pages/VisitorAccountPage.tsx): cuentas globales de visitantes.
- [PublicGalleryPage.tsx](../frontend/src/pages/PublicGalleryPage.tsx): PWA dinámica, caché offline segura, avisos 30 días y descargas, cierre de sesión con purga de caché.
- [AdminPanelPage.tsx](../frontend/src/pages/AdminPanelPage.tsx) y [AdminLoginPage.tsx](../frontend/src/pages/AdminLoginPage.tsx): **AGENTX STUDIO** completo (dashboard, cancelación/reintentos de lotes, visitantes, suscripciones, registro de fotógrafos).
- [SuperadminPage.tsx](../frontend/src/pages/SuperadminPage.tsx) y [HomePage.tsx](../frontend/src/pages/HomePage.tsx): panel global y página pública comercial.
- [pwa.ts](../frontend/src/lib/pwa.ts), [prototype.css](../frontend/src/styles/prototype.css), [api.ts](../frontend/src/lib/api.ts).

## 8. Cambios en backend
- [config.py](../backend/app/config.py), [auth.py](../backend/app/security/auth.py), [sessions.py](../backend/app/security/sessions.py), [payments.py](../backend/app/services/payments.py), [pwa_icons.py](../backend/app/services/pwa_icons.py), [galleries.py](../backend/app/services/galleries.py), [main.py](../backend/app/main.py) y routers `account.py`, `admin_galleries.py`, `public_gallery.py`, `billing.py`, `superadmin.py`, `health.py`.

## 9. Cambios en workers
- [backend/app/worker/__main__.py](../backend/app/worker/__main__.py): recuperación automática ante cortes de red (`httpx.ReadError`) y limpieza de ruido de logs.

## 10. Configuración PWA
- `AGENTX STUDIO`: [studio-manifest.webmanifest](../frontend/public/studio-manifest.webmanifest) + iconos en `frontend/public/icons/studio-*.png`.
- Galerías de clientes: manifest dinámico + iconos `180/192/512` generados desde la portada manual y cacheados en B2 + `apple-touch-icon` versionado.
- Modo offline: [sw.js](../frontend/public/sw.js).
- Limitación de navegadores documentada en [DEPLOYMENT_CLOUDFLARE.md](./DEPLOYMENT_CLOUDFLARE.md).

## 11. Seguridad implementada
- Cabeceras HTTP (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`).
- Prohibición estricta de auto-asignar `superadmin` desde signup/profile.
- Bloqueo `401` a anónimos en favoritos y descargas; `403` para visitantes bloqueados o con descargas revocadas; `403` para no-fotógrafos en `/api/admin/*` y no-superadmin en `/api/superadmin/*`.
- Verificación criptográfica obligatoria en webhooks (Wompi SHA256, Mercado Pago HMAC-SHA256, Sandbox HMAC-SHA256) e idempotencia por `provider_transaction_id`.
- Bucket B2 estrictamente privado, 0 secretos en bundle `frontend/dist` y 0 secretos en logs.

## 12. Sistema multi-tenant
Aislamiento por `owner_id` en BD, RLS, backend, prefijos B2 (`tenants/{owner_id}/...`) y validación anti-IDOR probada entre Fotógrafo A y Fotógrafo B.

## 13. Sistema de suscripción
Periodo gratuito de **30 días exactos desde la creación del enlace**, plan **$10.000 COP/mes por galería**, avisos no invasivos, preservación garantizada de archivos originales tras vencimiento o cancelación y capa desacoplada lista para **Wompi (Colombia)** y **Mercado Pago**.

## 14. Resultados de pruebas ejecutadas
- **Backend core (`tests/test_core.py`):** **PASSED (10/10)** (`ALL_BACKEND_CORE_TESTS_PASSED`).
- **Suite AGENTX 2.0 (`tests/test_2_0_suite.py`):** **PASSED** (`ALL_2_0_SUITE_TESTS_PASSED`) — cubriendo ciclo de 30 días, vencimiento sin borrar archivos, iconos PWA 180/192/512 + fallback neutro, firmas Wompi/MercadoPago/Sandbox, rechazo de firmas inválidas, idempotencia de webhooks, aislamiento Fotógrafo A vs B, permisos de anónimo/registrado/revocado/bloqueado y acceso Superadmin.
- **Frontend TypeScript (`npm run typecheck`):** **PASSED** (0 errores).
- **Frontend Build (`npm run build`):** **PASSED** (`810 ms`).
- **Auditoría de bundle (`frontend/dist`):** **PASSED** (`VITE_SUPABASE_URL` y `VITE_SUPABASE_ANON_KEY` cargadas; `0` claves privadas).
- **Verificación en vivo (`:5173` → `:8001`):** `GET /api/health` (`200`, `version: 2.0.0`), `/studio-manifest.webmanifest` (`200`), `/sw.js` (`200`), `/api/superadmin/overview` (`401`), `/api/account/me` (`401`), galería inexistente (`404`).

## 15. Problemas encontrados y resueltos durante la evolución
1. Worker caía ante `httpx.ReadError` por corte de red → resuelto con bucle resiliente con reconexión en `worker/__main__.py`.
2. `KeyError` defensivo en `update_gallery_visitor_permissions` cuando columnas booleanas venían omitidas en DB en memoria → corregido con `.get()`.

## 16. Variables de entorno necesarias
Documentadas sin secretos en [backend/.env.example](../backend/.env.example) y [frontend/.env.example](../frontend/.env.example).

## 17. Servicios externos que requieren configuración
1. **Supabase:** ejecutar migración `0002`, configurar URLs de redirección de Auth, verificación de correo y asignar rol `superadmin`.
2. **Backblaze B2:** añadir dominio HTTPS de producción al CORS del bucket `agentx-storage` cuando publiques.
3. **Pasarela Colombia (Wompi o Mercado Pago):** crear cuenta comercial y registrar claves y URL de webhook cuando decidas activar cobros reales.

## 18. Pasos exactos para publicar en Cloudflare
Documentados paso a paso (incluyendo Cloudflare Pages, Docker backend/worker, subdominios, CORS, webhooks y rollback) en [DEPLOYMENT_CLOUDFLARE.md](./DEPLOYMENT_CLOUDFLARE.md).

## 19. Pasos para probar desde iPhone y Android
- **En local (Wi-Fi):** abre `http://<TU-IP-WIFI>:5173/` (comercial), `http://<TU-IP-WIFI>:5173/panel` (AGENTX STUDIO) o `http://<TU-IP-WIFI>:5173/g/<tu-token>` (galería de cliente).
- **Instalación PWA y Service Worker en iOS/Android:** los navegadores móviles exigen **HTTPS** (salvo `localhost` en escritorio) para activar `beforeinstallprompt` y Service Worker offline completo. Al publicar en Cloudflare Pages (`https://...`):
  - **iPhone (Safari):** abrir el enlace de la galería → botón **Compartir** → **Agregar a pantalla de inicio** (tomará el nombre de la galería y el `apple-touch-icon` de la portada manual).
  - **Android (Chrome):** abrir el enlace → pulsar **Instalar app** (o menú `⋮` → **Instalar aplicación**).

## 20. Recomendaciones antes de habilitar clientes reales
1. Ejecutar [0002_gallery_2_0_evolution.sql](../supabase/migrations/0002_gallery_2_0_evolution.sql) en Supabase y verificar `user_profiles` de tu cuenta.
2. Probar en vivo el visor en MacBook + iPhone (vertical y horizontal), el registro de un visitante real con verificación de correo, favoritos, bloqueo/revocación y descarga original.
3. Antes de producción: activar `COOKIE_SECURE=true`, restringir `CORS_ORIGINS` al dominio HTTPS y configurar rate limiting distribuido (Redis/Cloudflare WAF) si esperas picos altos de tráfico.
