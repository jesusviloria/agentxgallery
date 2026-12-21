# AGENTX GALLERY 2.0 — Guía de Despliegue Público (Cloudflare + Python + Supabase + B2)

> [!IMPORTANT]
> **Arquitectura recomendada:** Cloudflare Pages sirve únicamente el frontend estático (React + Vite + PWA). **FastAPI** y el **Worker** corren como procesos Python independientes (en Railway, Fly.io, Render o VPS Docker). **No modifiques DNS ni publiques en producción hasta validar todos los pasos.**

---

## 1. Arquitectura de dominios y subdominios

| Subdominio sugerido | Servicio | Notas |
|---|---|---|
| `gallery.tudominio.com` | **Cloudflare Pages** (`frontend/dist`) | Página comercial `/`, galerías `/g/:token`, cuenta de visitantes `/account` |
| `studio.tudominio.com` *(o `/panel` en el mismo dominio)* | **Cloudflare Pages** (mismo build SPA) | **Alternativa más sencilla recomendada:** usar el mismo dominio `gallery.tudominio.com/panel` evita complejidad de cookies cross-subdomain y simplifica el manifest de `AGENTX STUDIO` |
| `api.tudominio.com` | **Backend FastAPI** (`backend/Dockerfile`) | HTTPS obligatorio, CORS restringido al dominio del frontend |
| *(sin exposición HTTP)* | **Worker** (`python -m app.worker`) | Misma imagen Docker con comando `python -m app.worker` |

---

## 2. Separación de entornos

- **Local:** `APP_ENV=development`, `COOKIE_SECURE=false`, `COOKIE_DOMAIN=`, `VITE_API_BASE_URL=` (proxy Vite `/api` → `:8001`), `PAYMENT_PROVIDER=sandbox`.
- **Pruebas (Staging):** `APP_ENV=staging`, `COOKIE_SECURE=true`, `WOMPI_SANDBOX=true`, bucket B2 separado o prefijo aislado.
- **Producción:** `APP_ENV=production`, `COOKIE_SECURE=true`, `COOKIE_DOMAIN=.tudominio.com` (si usas subdominios), `CORS_ORIGINS=https://gallery.tudominio.com,https://studio.tudominio.com`, `PUBLIC_APP_URL=https://gallery.tudominio.com`.

---

## 3. Pasos exactos para publicar en Cloudflare Pages (Frontend)

1. Sube el repositorio a GitHub/GitLab asegurándote con `git status` de que **ningún archivo `.env`** está incluido.
2. En **Cloudflare Dashboard → Workers & Pages → Create → Pages → Connect to Git**:
   - **Root directory:** `frontend`
   - **Build command:** `npm run build`
   - **Build output directory:** `dist`
3. En **Settings → Environment variables (Production)** añade únicamente variables públicas:
   - `VITE_API_BASE_URL` = `https://api.tudominio.com`
   - `VITE_SUPABASE_URL` = `https://<project-ref>.supabase.co`
   - `VITE_SUPABASE_ANON_KEY` = tu clave pública (`sb_publishable_...` o `anon`)
4. Los archivos ya incluidos en `frontend/public/` se copian automáticamente a `dist/`:
   - `_redirects` (`/* /index.html 200` para rutas SPA `/g/:token`, `/panel`, `/account`)
   - `_headers` (cabeceras de seguridad + `no-cache` para `/sw.js` y manifest)
   - `sw.js` y `studio-manifest.webmanifest`
5. Asigna tu dominio personalizado en **Custom domains** (Cloudflare emite TLS/HTTPS automáticamente).

---

## 4. Despliegue de Backend FastAPI y Worker Python

1. Despliega `backend/Dockerfile` en tu proveedor de contenedores Python (Railway, Fly.io, Render o VPS):
   - **Servicio 1 (API):** comando por defecto `uvicorn app.main:app --host 0.0.0.0 --port 8001`, health check en `GET /api/health`.
   - **Servicio 2 (Worker):** misma imagen, comando `python -m app.worker` (sin puerto público).
2. Configura las variables secretas del archivo `backend/.env.example` en el gestor de secretos del proveedor (nunca en Git ni en Cloudflare Pages).
3. Apunta el registro DNS `CNAME` / `A` de `api.tudominio.com` al servicio API con HTTPS activo.

---

## 5. Configuración externa obligatoria antes de abrir a clientes reales

1. **Supabase:**
   - Ejecutar `supabase/migrations/0002_gallery_2_0_evolution.sql` en el SQL Editor.
   - En **Authentication → URL Configuration**: configurar `Site URL` = `https://gallery.tudominio.com` y añadir en `Redirect URLs`: `https://gallery.tudominio.com/**`.
   - Activar verificación de correo en **Authentication → Providers → Email**.
   - Asignar tu usuario como superadministrador manualmente vía SQL Editor:
     `update public.user_profiles set role = 'superadmin' where email = 'tu-correo@ejemplo.com';`
2. **Backblaze B2:**
   - Actualizar CORS del bucket privado `agentx-storage` para incluir `https://gallery.tudominio.com` (y `https://studio.tudominio.com` si usas subdominio) con `s3_put`, `s3_get`, `s3_head`, header `content-type`, expose `etag`.
   - Mantener el bucket en `allPrivate`.
3. **Pagos Colombia (Wompi recomendado / Mercado Pago alternativa):**
   - **Wompi (Colombia):** soporta COP nativo, PSE, Nequi, Bancolombia y tarjetas. Registrar webhook `https://api.tudominio.com/api/billing/webhooks/wompi` y configurar `PAYMENT_PROVIDER=wompi`, `WOMPI_PUBLIC_KEY`, `WOMPI_PRIVATE_KEY`, `WOMPI_INTEGRITY_SECRET`, `WOMPI_EVENTS_SECRET`.
   - **Mercado Pago (Colombia):** registrar webhook `https://api.tudominio.com/api/billing/webhooks/mercadopago` y configurar `PAYMENT_PROVIDER=mercadopago`, `MERCADOPAGO_ACCESS_TOKEN`, `MERCADOPAGO_WEBHOOK_SECRET`.

---

## 6. Limitaciones conocidas de navegadores en iconos PWA dinámicos

- **iOS Safari:** utiliza `<link rel="apple-touch-icon" href="/api/public/galleries/{token}/pwa-icon/180.png?v={cover_version}">` al momento de pulsar **Compartir → Agregar a pantalla de inicio**. Si el fotógrafo cambia la portada *después* de que el cliente ya instaló la app en su iPhone, iOS no refresca automáticamente el icono en el Home Screen hasta que el cliente la vuelva a agregar.
- **Android Chrome:** lee el manifest dinámico `/api/public/galleries/{token}/manifest.webmanifest?v={cover_version}`. Al cambiar la portada, Chrome puede tardar hasta 24 horas en refrescar el icono del WebAPK instalado.

---

## 7. Procedimiento de Rollback

- **Frontend (Cloudflare Pages):** en **Deployments**, seleccionar el despliegue anterior estable y pulsar **Rollback to this deployment** (instantáneo).
- **Backend / Worker:** revertir al contenedor/commit anterior en el proveedor Python.
- **Base de datos (si se requiere revertir `0002`):** ejecutar `supabase/migrations/0002_gallery_2_0_rollback.sql` (conserva 100% de tablas v1.0, galerías y fotografías originales).
