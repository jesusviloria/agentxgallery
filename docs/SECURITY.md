# Seguridad — AGENTX GALLERY 2.0

## Modelo de confianza y controles aplicados
1. **Aislamiento de secretos:** `SUPABASE_SERVICE_ROLE_KEY` (compatible con `sb_secret_` y JWT legado), `B2_APPLICATION_KEY_ID`, `B2_APPLICATION_KEY`, `SESSION_SECRET` y secretos de Wompi/Mercado Pago viven exclusivamente en `backend/.env`. El frontend únicamente usa `VITE_SUPABASE_URL` y `VITE_SUPABASE_ANON_KEY`.
2. **Autenticación y RBAC fail-closed (`backend/app/security/auth.py`):**
   - Verificación en vivo de tokens de Supabase Auth (`/auth/v1/user`).
   - Roles autoritativos leídos desde `user_profiles` (`visitor`, `photographer`, `superadmin`).
   - El trigger `handle_new_auth_user()` prohíbe auto-asignar `superadmin` durante el registro.
   - Si falla la consulta de perfil, el backend falla cerrado (`503`), nunca eleva privilegios.
3. **Aislamiento Multi-Tenant (Anti-IDOR):**
   - Toda consulta administrativa filtra estrictamente por `owner_id = authenticated_user.user_id` (jamás confía en un `photographer_id` del frontend).
   - Los archivos en Backblaze B2 se segregan por `tenants/{owner_id}/galleries/{gallery_id}/...`.
4. **Base de datos y RLS:**
   - Las 11 tablas tienen RLS habilitado y `anon` tiene `401 / 42501 permission denied` en todas las tablas y funciones RPC.
   - Solo `service_role` cuenta con `GRANT` mínimos para operar exclusivamente a través de FastAPI.
5. **Almacenamiento privado (Backblaze B2):**
   - Bucket `allPrivate`; peticiones directas sin firma reciben `401`.
   - URLs firmadas temporales (`900s` subida, `1800s` visualización thumb/preview, `90s` descarga).
   - Validación de extensiones/MIME permitidos, tamaño máximo (`150 MB`) y cuota de almacenamiento por fotógrafo (`413`).
6. **Permisos de visitantes y descargas:**
   - Sin cuenta: solo lectura de fotos (si la galería no está bloqueada/vencida/revocada). Favoritos y descargas devuelven `401`.
   - Con cuenta: el backend verifica `!is_blocked`, `!download_revoked`, configuración de galería y vigencia comercial en cada solicitud.
7. **Contraseñas, sesiones y rate limiting:**
   - Contraseñas de galería hasheadas con **Argon2id** (`argon2-cffi`).
   - Cookies `HttpOnly`, `SameSite=Lax`, firmadas con HMAC-SHA256, `Secure=true` en producción y duración configurable (`session_ttl_hours`).
   - Rate limiting en `/unlock` por IP real (`CF-Connecting-IP` / `X-Forwarded-For`) + galería.
   - Cabeceras HTTP: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`.
8. **Webhooks de pagos:**
   - Verificación criptográfica obligatoria (Wompi SHA256, Mercado Pago HMAC-SHA256, Sandbox HMAC-SHA256).
   - Idempotencia por `provider_transaction_id` y `idempotency_key` + validación de moneda `COP` y monto mínimo `$10.000 COP`.
9. **Caché offline PWA (`sw.js`):**
   - Aislamiento estricto por `/g/{token}` (una galería nunca lee caché de otra).
   - Nunca cachea originales, descargas (`/downloads/`), auth ni billing; purga inmediata al salir o recibir `401/403`.
