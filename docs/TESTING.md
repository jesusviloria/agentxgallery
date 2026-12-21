# Estrategia y Ejecución de Pruebas — AGENTX GALLERY 2.0

## 1. Pruebas automatizadas reproducibles (sin credenciales externas)
```bash
# Backend core (Argon2id, media/CR3, extractor embebido CR3, sb_secret_, boto3 s3v4/when_required)
cd backend && PYTHONPATH=. .venv/bin/python tests/test_core.py

# Backend 2.0 (ciclo 30 días, iconos PWA, webhooks Wompi/MP/Sandbox, anti-tampering de monto,
# multi-tenant Fotógrafo A vs B, cuota de almacenamiento, permisos anónimo/registrado/revocado/bloqueado, superadmin)
cd backend && PYTHONPATH=. .venv/bin/python tests/test_2_0_suite.py

# Frontend TypeScript + build de producción
cd frontend && npm run typecheck && npm run build
```

## 2. Verificaciones reales ejecutadas contra servicios locales y cloud
- **Supabase post-0002 (solo lectura):** verificadas en vivo las 11 tablas con `service_role`, bloqueo `401 / 42501` para `anon`, nuevas columnas `0002`, preservación de galería real y 5 fotos, y ambas RPCs.
- **Backblaze B2 real:** verificados CORS preflight en los 3 orígenes, `PUT` presigned con `Origin`, `GET` presigned con integridad byte a byte, privacidad `401` sin firma y limpieza del objeto temporal.
- **FastAPI + Vite proxy locales (`:5173 -> :8001`):** `/api/health` (`2.0.0`), `/studio-manifest.webmanifest`, `/sw.js`, protección `401` en `/api/admin/*`, `/api/account/me` y `/api/superadmin/*`, y `404` real en galería inexistente.

## 3. Pruebas manuales pendientes en dispositivos físicos
- Instalación PWA en **iPhone (Safari)** y **Android (Chrome)** tras desplegar con **HTTPS** (Cloudflare Pages).
- Verificación visual táctil del visor en móvil vertical, móvil horizontal, tablet y escritorio, más prueba de modo avión (offline) y cambio de portada.
- Prueba de flujo real de registro de visitante con correo electrónico de verificación en Supabase Auth.
- Prueba en sandbox oficial de **Wompi** / **Mercado Pago** al configurar credenciales de pasarela.
