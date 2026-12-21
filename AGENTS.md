# AGENTS.md — Guía Operativa para Agentes y Desarrolladores

## 1. Descripción del proyecto
**AGENTX GALLERY 2.0** es una plataforma SaaS multi-fotógrafo para entrega de sesiones fotográficas privadas con **AGENTX STUDIO** (PWA de administración) y **AGENTX GALLERY** (PWA dinámica instalable por galería para clientes).

## 2. Arquitectura y estructura
- `frontend/` — React 19 + TypeScript + Vite (`src/pages/`, `src/components/`, `src/lib/`, `public/sw.js`, `public/studio-manifest.webmanifest`).
- `backend/app/` — FastAPI (`routers/`, `security/`, `services/`, `schemas/`, `worker/`).
- `backend/tests/` — Pruebas unitarias e integración sin credenciales externas (`test_core.py`, `test_2_0_suite.py`).
- `supabase/migrations/` — Migraciones SQL incrementales (`0001_initial_schema.sql`, `0002_gallery_2_0_evolution.sql`, `0002_gallery_2_0_rollback.sql`).
- `docs/` — Documentación técnica y guías de despliegue.

## 3. Comandos reales verificados
- **Backend FastAPI (puerto 8001):**
  `cd backend && .venv/bin/uvicorn app.main:app --host 0.0.0.0 --port 8001`
- **Worker:**
  `cd backend && .venv/bin/python -m app.worker`
- **Frontend Vite (puerto 5173):**
  `cd frontend && npm run dev -- --host 0.0.0.0 --port 5173`
- **Pruebas backend:**
  `cd backend && PYTHONPATH=. .venv/bin/python tests/test_core.py && PYTHONPATH=. .venv/bin/python tests/test_2_0_suite.py`
- **Typecheck y build frontend:**
  `cd frontend && npm run typecheck && npm run build`

> **Puerto reservado:** En entorno local existe otro proyecto independiente en el puerto `8000`. **Nunca** detener ni reasignar procesos del puerto `8000`.

## 4. Convenciones y reglas de diseño
- Preservar el sistema visual minimalista iOS definido en `frontend/src/styles/prototype.css`.
- El visor (`FullscreenViewer.tsx`) **nunca** recorta fotografías (`object-fit: contain`) y el doble clic solo dispara Me gusta dentro del `<img>` abierto.
- La portada de una galería (`cover_photo_id`) **siempre** se selecciona manualmente por el fotógrafo; jamás asignar la primera foto ni una aleatoria.
- Conservar la abstracción `StorageService` y la columna `drive_asset_id` para interoperabilidad futura con AGENTX Drive.

## 5. Reglas de seguridad (obligatorias)
- **Nunca** colocar `SUPABASE_SERVICE_ROLE_KEY`, claves `sb_secret_`, `B2_APPLICATION_KEY*`, `SESSION_SECRET` ni secretos de Wompi/Mercado Pago en `frontend/`.
- **Nunca** hacer público el bucket de Backblaze B2 (`allPrivate` obligatorio).
- RBAC **fail-closed**: si falla la verificación de `user_profiles`, devolver `503`, nunca escalar a `photographer` ni `superadmin`.
- Favoritos y descargas exigen cuenta autenticada de visitante (`401` para anónimos); el backend valida permisos, bloqueo (`is_blocked`), revocación (`download_revoked`) y vigencia en cada solicitud.
- Nunca activar suscripciones pagadas sin verificación criptográfica de webhook e idempotencia (`provider_transaction_id`).

## 6. Reglas de migraciones SQL
- Solo migraciones **incrementales, idempotentes y reversibles** (`0003_...sql`).
- Nunca re-ejecutar migraciones ya aplicadas ni ejecutar rollbacks destructivos sobre la base real sin autorización explícita.
- Toda tabla nueva debe activar `ENABLE ROW LEVEL SECURITY` y otorgar `GRANT` mínimos exclusivos a `service_role` (cero acceso directo para `anon`).

## 7. Restricciones de Git y despliegue
- Nunca commitear `.env`, fotos reales, `.cr3`, `.zip`, `prototype/`, logs ni dumps.
- Prohibido `git reset --hard`, `git clean -fd`, `git push --force` o reescribir historial sin autorización.
- Trabajar mediante ramas (`release/...`, `feat/...`, `fix/...`) y esperar aprobación antes de publicar en `main` o desplegar en Cloudflare Pages / DNS.
