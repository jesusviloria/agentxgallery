# AGENTX GALLERY 2.0

Plataforma SaaS multi-fotógrafo para entrega privada de galerías fotográficas profesionales, compuesta por:
- **AGENTX GALLERY (clientes):** página comercial, galerías privadas instalables como PWA individual (con icono dinámico derivado de la portada manual), visor responsive sin recortes (`object-fit: contain`), cuentas globales de visitantes, favoritos y descargas controladas en calidad original.
- **AGENTX STUDIO (fotógrafos):** PWA de administración completa con gestión de galerías, carga directa en lotes (JPEG, PNG, WebP, HEIC, Canon CR3 + preview Lightroom), portada manual, visitantes, permisos/bloqueos, vigencia gratuita de 30 días + suscripción mensual ($10.000 COP/galería) y papelera recuperable.

## Stack
- **Frontend:** React 19 + TypeScript + Vite (`frontend/`) — listo para Cloudflare Pages.
- **Backend API:** Python + FastAPI (`backend/app/`) — puerto local `8001`.
- **Worker:** Python + Pillow + pillow-heif + extractor embebido Canon CR3 (`backend/app/worker/`).
- **Base de datos y Auth:** Supabase PostgreSQL con RLS + Supabase Auth (`supabase/migrations/`).
- **Almacenamiento privado:** Backblaze B2 S3-compatible desacoplado vía `StorageService` (preparado para AGENTX Drive con `drive_asset_id`).

## Arranque local (verificado)

### 1. Configurar variables de entorno (nunca commitear `.env`)
```bash
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
```
Consulta [docs/ENVIRONMENT_VARIABLES.md](docs/ENVIRONMENT_VARIABLES.md) para el detalle de cada variable.

### 2. Ejecutar los tres servicios en desarrollo
```bash
# Terminal 1 — Backend FastAPI (puerto 8001; el puerto 8000 se reserva libre)
cd backend && .venv/bin/uvicorn app.main:app --host 0.0.0.0 --port 8001

# Terminal 2 — Worker de procesamiento de imágenes y ZIPs masivos
cd backend && .venv/bin/python -m app.worker

# Terminal 3 — Frontend Vite (puerto 5173 en MacBook y Wi-Fi iPhone/Android)
cd frontend && npm run dev -- --host 0.0.0.0 --port 5173
```

## Pruebas automatizadas
```bash
# Backend (sin tocar servicios externos reales)
cd backend && PYTHONPATH=. .venv/bin/python tests/test_core.py
cd backend && PYTHONPATH=. .venv/bin/python tests/test_2_0_suite.py

# Frontend
cd frontend && npm run typecheck && npm run build
```

## Documentación
- [AGENTS.md](AGENTS.md) — Reglas y guía operativa para agentes y desarrolladores.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Arquitectura del sistema, PWA, Worker y StorageService.
- [docs/SECURITY.md](docs/SECURITY.md) — Modelo de seguridad, RBAC, RLS, B2 privado y webhooks.
- [docs/DATABASE.md](docs/DATABASE.md) — Esquema SQL, migraciones incrementales y políticas RLS.
- [docs/ENVIRONMENT_VARIABLES.md](docs/ENVIRONMENT_VARIABLES.md) — Variables por entorno sin secretos.
- [docs/TESTING.md](docs/TESTING.md) — Estrategia y resultados de pruebas.
- [docs/DEPLOYMENT_CLOUDFLARE.md](docs/DEPLOYMENT_CLOUDFLARE.md) — Publicación en Cloudflare Pages + Python y rollback.
- [docs/informe_final_agentx_2_0.md](docs/informe_final_agentx_2_0.md) — Informe integral de evolución 2.0.
- [CHANGELOG.md](CHANGELOG.md) — Historial de versiones.
