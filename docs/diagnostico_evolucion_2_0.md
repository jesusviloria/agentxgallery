# Diagnóstico Inicial — Evolución a AGENTX GALLERY 2.0

## 1. Estado actual verificado
- **Infraestructura operativa:** React + TypeScript + Vite (`:5173`), FastAPI (`:8001`), Worker resiliente (`python -m app.worker`), Supabase PostgreSQL + Auth (7 tablas con RLS y `GRANT` de mínimo privilegio), Backblaze B2 privado (`agentx-storage`, S3 v4, CORS validado en 3 orígenes).
- **Datos existentes:** ya existe una galería real en Supabase/B2 (ID redactado) que debe preservarse intacta. Puerto `8000` ocupado por proyecto externo (no tocar).

## 2. Funcionalidades existentes (v1.0)
- Autenticación de fotógrafos con Supabase Auth.
- CRUD de galerías, subida directa presigned `PUT` (JPEG, PNG, WebP, HEIC, Canon CR3) y preview manual Lightroom.
- Portada seleccionada manualmente (`cover_photo_id` con FK compuesta y trigger de limpieza en papelera).
- Papelera recuperable (`deleted_at`), reordenamiento, reporte de favoritos, estadísticas diferenciadas, descarga individual firmada y ZIP en streaming + cola `download_jobs`.
- Vista pública fiel al prototipo (`LockScreen`, `MosaicGrid`, `FullscreenViewer`, modo claro/oscuro).

## 3. Problemas y brechas encontradas para 2.0
1. **Visor fotográfico:** `.phone` limita el ancho a `520px` en escritorio (haciendo diminutas las fotos horizontales), usa `object-fit: cover` por defecto (recortando imágenes), y permite doble clic/toque en el mosaico y fuera de la imagen del visor.
2. **Visitantes anónimos:** `visitor_sessions` no se vincula a una cuenta global de visitante; favoritos y descargas permiten acceso sin registro, y no existe bloqueo ni revocación por visitante.
3. **Sin PWA instalable ni offline:** no existen manifests dinámicos por galería, iconos derivados de la portada manual, `apple-touch-icon` dinámico, Service Worker con caché limitada/aislada ni manifest independiente para **AGENTX STUDIO**.
4. **Falta administración SaaS multi-fotógrafo y Superadmin:** no existe tabla `user_profiles` con roles (`visitor`, `photographer`, `superadmin`), control de cuentas suspendidas, cuota/consumo de almacenamiento por fotógrafo ni endpoints exclusivos `/api/superadmin/*`.
5. **Sin vigencia de 30 días ni capa de pagos ($10.000 COP/mes):** las galerías no registran `free_access_started_at`, `free_access_ends_at`, `access_status`, `subscription_status`, `next_billing_date`, ni cuentan con tablas de suscripciones/transacciones ni webhooks verificados (Wompi / Mercado Pago).
6. **Sin página pública comercial ni artefactos de despliegue Cloudflare:** `HomePage.tsx` es solo una tarjeta de acceso mínimo y faltan `_redirects`, `_headers`, `Dockerfile` y guía de despliegue/rollback.

## 4. Riesgos de compatibilidad y mitigaciones
- **Datos reales ya cargados en Supabase:** la migración `0002_gallery_2_0_evolution.sql` será 100% aditiva, idempotente y reversible (`0002_gallery_2_0_rollback.sql`), rellenando automáticamente `free_access_started_at = created_at`, `free_access_ends_at = created_at + 30 days` y creando `user_profiles` (`role = 'photographer'`) para los usuarios ya existentes en `auth.users`.
- **Cambio en permisos de favoritos y descargas:** el backend exigirá cuenta de visitante autenticada (`401` para anónimos) manteniendo desbloqueo por contraseña para ver fotos sin cuenta.
- **Limitación de navegadores en iconos PWA:** iOS Safari y Android WebAPK pueden no actualizar el icono ya fijado en pantalla de inicio al cambiar la portada; se implementará versionado `?v=cover_updated_at` en manifest y `apple-touch-icon` y se documentará la limitación.

## 5. Plan de ejecución por etapas
- **Etapa 1:** Diagnóstico + migración SQL incremental `0002` + script de rollback.
- **Etapa 2:** Visor responsive (`contain` puro, cero recortes, doble clic solo dentro de `<img>`, botón Me gusta claro).
- **Etapas 3 y 4:** Cuentas globales de visitantes (Supabase Auth), perfil/roles, seguimiento de actividad, bloqueo/revocación y matriz estricta de descargas.
- **Etapas 5 y 6:** PWA dinámica por galería (manifest + iconos PNG desde portada manual + Service Worker offline seguro) + PWA independiente **AGENTX STUDIO** con dashboard de inicio, gestión de lotes/cancelación/reintentos y gestión de visitantes.
- **Etapas 7 y 8:** Multi-tenant SaaS + Superadmin (`/api/superadmin/*`) + vigencia de 30 días + capa de pagos Colombia (Wompi/Mercado Pago sandbox + webhooks HMAC verificados, $10.000 COP/mes).
- **Etapa 9:** Página pública comercial minimalista en `/` con navegación diferenciada.
- **Etapas 10 y 11:** Auditoría de seguridad, suite completa de pruebas automatizadas y preparación de despliegue en Cloudflare Pages + backend/worker Python.
