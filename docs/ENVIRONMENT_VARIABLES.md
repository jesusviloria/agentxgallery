# Variables de Entorno — AGENTX GALLERY 2.0

Nunca subas archivos `.env` reales a Git ni compartas claves privadas. Usa `backend/.env.example` y `frontend/.env.example` como referencia.

## Backend (`backend/.env` — SOLO SERVIDOR)

| Variable | Obligatoria | Descripción |
|---|---|---|
| `APP_ENV` | Sí | `development`, `staging` o `production`. |
| `APP_PORT` | Sí | Puerto local del backend (`8001`; no usar `8000` en local). |
| `PUBLIC_APP_URL` | Sí | URL pública del frontend (`http://localhost:5173` en local; `https://gallery.tudominio.com` en prod). |
| `CORS_ORIGINS` | Sí | Orígenes permitidos separados por coma. |
| `SESSION_SECRET` | Sí | Secreto hexadecimal aleatorio de 64+ caracteres (`secrets.token_hex(32)`). |
| `COOKIE_SECURE` | Sí | `false` solo en desarrollo HTTP local; **`true` obligatorio en producción HTTPS**. |
| `COOKIE_DOMAIN` | Opcional | Vacío en local; ej. `.tudominio.com` si usas subdominios en producción. |
| `ENABLE_PHOTOGRAPHER_SIGNUP` | No | `true` o `false`. |
| `SUPERADMIN_EMAILS` | Opcional | Correos adicionales con acceso superadmin (además de `user_profiles.role='superadmin'`). |
| `SUPABASE_URL` | Sí | URL del proyecto Supabase (`https://<ref>.supabase.co`). |
| `SUPABASE_SERVICE_ROLE_KEY` | Sí | Clave privada `sb_secret_...` o JWT legado `service_role`. |
| `SUPABASE_JWT_SECRET` | No | Puede quedar vacío (validación vía Supabase Auth `/auth/v1/user`). |
| `B2_ENDPOINT_URL` | Sí | Endpoint S3 de Backblaze B2 (`https://s3.<region>.backblazeb2.com`). |
| `B2_REGION` | Sí | Región exacta del endpoint (ej. `us-east-005`). |
| `B2_BUCKET_NAME` | Sí | Nombre del bucket privado (`allPrivate`). |
| `B2_APPLICATION_KEY_ID` | Sí | `keyID` restringida al bucket. |
| `B2_APPLICATION_KEY` | Sí | `applicationKey` secreta. |
| `GALLERY_FREE_DAYS` | No | Duración gratuita inicial desde creación del enlace (`30`). |
| `GALLERY_MONTHLY_PRICE_COP` | No | Tarifa mensual en COP (`10000`). |
| `PAYMENT_PROVIDER` | No | `sandbox`, `wompi` o `mercadopago`. |
| `WOMPI_*` / `MERCADOPAGO_*` | Solo prod pagos | Claves privadas y secretos de webhook de la pasarela elegida. |

## Frontend (`frontend/.env` — SOLO CLAVES PÚBLICAS)

| Variable | Obligatoria | Descripción |
|---|---|---|
| `VITE_API_BASE_URL` | No (local) / Sí (prod) | Vacío en local (proxy Vite `/api -> :8001`); `https://api.tudominio.com` en producción. |
| `VITE_SUPABASE_URL` | Sí | Misma URL de proyecto que `SUPABASE_URL`. |
| `VITE_SUPABASE_ANON_KEY` | Sí | Clave pública (`sb_publishable_...` o `anon`). Nunca colocar `service_role` ni `sb_secret_`. |
