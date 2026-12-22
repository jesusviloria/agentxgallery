# AGENTX GALLERY 2.1 — Private Preview CDN (Cloudflare Workers + CDN Cache + Backblaze B2)

> **Estado:** Diseñado, implementado y probado localmente (sin despliegue productivo ni cambios de DNS hasta autorización expresa).

---

## 1. Arquitectura final

**AGENTX GALLERY 2.1** introduce un Cloudflare Worker independiente (`cdn-worker/`) como capa de distribución privada y caché de **solo lectura** exclusivamente para **thumbnails y previews WebP**, preservando al 100% Backblaze B2 privado (`allPrivate`), Supabase PostgreSQL/Auth, Railway FastAPI, Railway Worker y Cloudflare Pages.

- **Backblaze B2 (`agentx-storage`, `allPrivate`):** sigue siendo la única fuente de verdad para originales (JPEG, PNG, HEIC, Canon CR3), thumbnails WebP y previews WebP.
- **Railway FastAPI (`backend/app/services/cdn_tokens.py`):** posee la clave privada asimétrica **Ed25519 (`CDN_SIGNING_PRIVATE_KEY`)** y emite tokens temporales `EdDSA` por cada `thumb` y `preview` autorizado. Los originales y descargas continúan usando URLs firmadas directas de B2 (`storage.presign_get`), jamás pasan por el CDN.
- **Cloudflare Worker (`cdn-worker/`):** posee únicamente la clave pública **Ed25519 SPKI (`CDN_VERIFY_PUBLIC_KEY`)** y una Application Key de Backblaze B2 **limitada exclusivamente a lectura (`readFiles`)** sobre `agentx-storage`. Valida criptográficamente el token y el estado de revocación **antes** de consultar `caches.default`.
- **Frontend (`frontend/`):** el mosaico consume exclusivamente `thumb` con `loading="lazy"`, el visor carga únicamente `preview` de la fotografía activa y `±2` vecinas con renovación automática y botón *Reintentar*, y el Service Worker (`sw.js` `axg-shell-v4`) cachea pasivamente solo thumbnails ya cargados sin almacenar tokens de acceso ni competir con la CDN.

---

## 2. Diagrama de flujo

```mermaid
sequenceDiagram
    autonumber
    participant Browser as Navegador (Cloudflare Pages)
    participant API as Backend FastAPI (Railway)
    participant Edge as Cloudflare Worker (Private Preview CDN)
    participant KV as Revocations KV (opcional)
    participant Cache as Cloudflare Cache (PoP, 30d)
    participant B2 as Backblaze B2 Privado (allPrivate)

    Browser->>API: GET /api/public/galleries/{token}/photos (X-Gallery-Session)
    API->>API: Valida sesión, vigencia, papelera y firma JWT Ed25519 (thumb/preview)
    API-->>Browser: URLs /media/{gallery_id}/{photo_id}/{thumb|preview}?t=<EdDSA_JWT>

    Browser->>Edge: GET /media/{gallery_id}/{photo_id}/thumb?t=<EdDSA_JWT>
    Edge->>Edge: 1. Valida ruta estricta y firma Ed25519 (clave pública) + aud/iss/exp/gid/pid/var
    alt Token ausente, vencido, alterado o recurso incorrecto
        Edge-->>Browser: 401/403 (Cache-Control: no-store, X-AXG-Cache: BYPASS)
    end
    Edge->>KV: 2. Verifica revocación de galería/foto (rev:gal:{gid}, rev:photo:{gid}:{pid})
    alt Galería revocada o foto en papelera/eliminada
        Edge-->>Browser: 403 Forbidden (no-store, nunca entrega HIT)
    end
    Edge->>Cache: 3. cache.match(axg:v1:{tid}:{gid}:{pid}:{var}:{ver})
    alt Cache HIT (compartido entre visitantes autorizados)
        Cache-->>Edge: WebP cacheado (0 llamadas a B2)
        Edge-->>Browser: 200 OK / 304 Not Modified (X-AXG-Cache: HIT, Cache-Control: private, no-cache, must-revalidate)
    else Cache MISS
        Edge->>B2: 4. GET firmado S3v4 (Application Key read-only)
        alt B2 responde 200 + image/*
            B2-->>Edge: Bytes WebP
            Edge->>Cache: 5. cache.put(..., public, max-age=2592000) [30 días]
            Edge-->>Browser: 200 OK (X-AXG-Cache: MISS, Cache-Control: private, no-cache, must-revalidate)
        else B2 responde 401/403/404/429/5xx o XML
            Edge-->>Browser: 404/502/503 (no-store, NUNCA cacheado)
        end
    end
```

---

## 3. Mecanismo de autorización segura (Ed25519 / EdDSA)

- **Firma asimétrica:** Railway firma con clave privada Ed25519 (`EdDSA`, cabecera `kid`); Cloudflare Worker solo dispone de la clave pública SPKI (`CDN_VERIFY_PUBLIC_KEY` + soporte de rotación sin corte vía `CDN_VERIFY_PUBLIC_KEY_PREV`).
- **Claims firmados obligatorios:**
  - `iss`: `agentx-gallery-api`
  - `aud`: `agentx-media-cdn`
  - `sub`: identificador del visitante o propietario (`user:<id>`, `vsid:<id>`, `owner:<id>`, `cover:public`)
  - `tid`: `owner_id` (aislamiento estricto por tenant)
  - `gid`: `gallery_id` (debe coincidir exactamente con la ruta)
  - `pid`: `photo_id` (debe coincidir exactamente con la ruta)
  - `var`: `thumb` | `preview` (jamás `orig`)
  - `ver`: versión determinista del objeto (`v1_<sha256_12>`)
  - `tv`: `token_version` de la galería (revocación por cambio de contraseña o rotación de enlace)
  - `iat`, `exp`: vida corta por defecto (`CDN_TOKEN_TTL_SECONDS = 600` = 10 min, tope máximo `7200s`).
- **Prevención de rutas arbitrarias:** el Worker nunca acepta rutas B2 del cliente; construye la clave S3 internamente desde los claims verificados (`tenants/{tid}/galleries/{gid}/{thumbs|previews}/{pid}.webp`).
- **Revocación mediante Cloudflare Workers KV (`REVOCATIONS_KV`) y ventana real de propagación:**
  - **Fuente de verdad vs proyección:** Supabase PostgreSQL (`public.galleries`, `public.photos`) es la **única fuente de verdad autoritativa** de `is_revoked`, `status`, `token_version`, `deleted_at`, `processing_status` y `object_version`. `REVOCATIONS_KV` es una **proyección derivada y eventualmente consistente** en el edge (TTL `7200s`) sincronizada desde Railway vía `POST /internal/revoke`.
  - **Eventos monotónicos e idempotentes:** cada notificación incluye `event_ts`, `version_ts`, `min_token_version` y `min_iat`. El Worker realiza lectura-modificación-escritura monotónica (`Math.max(min_token_version)`, `Math.max(min_iat)`, y rechazo de eventos atrasados `incomingVersionTs < prev.version_ts` o `incomingEventTs < prev.last_event_ts`), garantizando que notificaciones duplicadas o fuera de orden **jamás** degraden `current_version` ni deshagan una revocación reciente.
  - **Restauración segura:** al restaurar una foto desde papelera o reactivar una galería, **nunca** se borra la clave en KV; se avanza `current_version` / `token_version` y `min_iat`, por lo que tokens emitidos antes de la revocación o envío a papelera permanecen bloqueados (`403`) y se exige emitir un token nuevo.
  - **Reintentos ante fallos de red Railway → Cloudflare:** `notify_cdn_revocation()` ejecuta hasta **3 intentos con backoff exponencial** sobre errores `5xx` o de red (sin reintentar `4xx`). Si los 3 intentos fallan, no corrompe ni bloquea Supabase y registra un warning estructurado sin secretos; la exposición queda acotada al TTL del token (`CDN_TOKEN_TTL_SECONDS = 600s`) hasta su expiración natural o hasta una resincronización idempotente.
  - **Ventana de consistencia real (sin afirmar consistencia fuerte):**
    1. *Propagación Workers KV:* hasta **~60 segundos** en PoPs remotos (consistencia eventual documentada por Cloudflare; consistencia fuerte de 0 ms global requeriría Durable Objects, servicio de pago).
    2. *Caída total de notificación (3/3 fallos):* sin una tabla persistente de outbox en Supabase (que requeriría migración SQL `0003`), tokens ya emitidos siguen válidos como máximo hasta `exp` (`600s`). Todas las peticiones nuevas a Railway reciben de inmediato el estado actualizado de Supabase.
  - **Modo fail-closed (`REQUIRE_REVOCATIONS_KV = "true"`):** si KV no está enlazado o falla/timeout al consultar, el Worker devuelve **`HTTP 503`** (`Cache-Control: no-store`, `X-AXG-Cache: BYPASS`) y **jamás** entrega contenido cacheado.
  - **Fijación de versión (`current_version`) en reemplazo de preview:** tanto `complete_manual_preview` (al iniciar reproceso `pending`, cuando `sign_photo_urls` deja de emitir tokens CDN hasta volver a `ready`) como `processor.py` (al terminar el WebP nuevo) notifican `current_version` y purgan `previous_version`, bloqueando con `403` la reutilización de tokens vigentes de la versión anterior.

---

## 4. Política de caché y comportamiento real de Cloudflare

| Tipo de activo | Ruta | Caché interna Cloudflare (`cache.put`) | Cabecera al navegador | Reutilización entre visitantes |
|---|---|---|---|---|
| **Thumbnails WebP** | `/media/{gid}/{pid}/thumb` | `public, max-age=2592000` (30 días) | `private, no-cache, must-revalidate` + `ETag` (`304`) | Sí (clave independiente del token) |
| **Previews WebP** | `/media/{gid}/{pid}/preview` | `public, max-age=2592000` (30 días) | `private, no-cache, must-revalidate` + `ETag` (`304`) | Sí (clave independiente del token) |
| **Originales (JPEG/PNG/HEIC/CR3)** | Descarga directa B2 firmada | **Sin caché CDN** | `attachment` directa B2 | No |
| **Errores (401/403/404/429/5xx)** | Cualquiera | **Nunca se cachea** | `Cache-Control: no-store` | No |

- **Por qué `private, no-cache, must-revalidate` en lugar de `private, max-age=1800`:** con `max-age=1800`, el navegador reutilizaría su copia local durante 30 minutos sin contactar al Worker, evadiendo revocaciones. Con `private, no-cache, must-revalidate` + `ETag`, el navegador **siempre revalida** contra el Worker: si el acceso sigue vigente recibe **`304 Not Modified`** (0 bytes, 0 llamadas a B2); si fue revocado recibe **`403 no-store`** y no puede reutilizar la imagen. La caché interna de Cloudflare sigue reteniendo el objeto WebP **30 días (`2592000s`)**.
- **Cabeceras de privacidad:** todas las respuestas incluyen `Referrer-Policy: no-referrer` (evita filtrar `?t=<jwt>`), `X-Robots-Tag: noindex, nofollow` y `X-Content-Type-Options: nosniff`.
- **Clave lógica estable:** `axg:v1:{tenant_id}:{gallery_id}:{photo_id}:{variant}:{object_version}` (mapeada internamente a `https://cache.agentx.internal/axg/v1/{tid}/{gid}/{pid}/{var}/{ver}` sin query strings, tokens ni secretos).
- **Realidad técnica de `caches.default`, caché por PoP y Tiered Cache:**
  - `caches.default` (Cloudflare Workers Cache API) almacena objetos **exclusivamente por PoP (centro de datos)**, **no** replica globalmente y **no usa Tiered Cache**.
  - **Requisito obligatorio de dominio propio:** `caches.default` **solo persiste cuando el Worker se ejecuta bajo una ruta de dominio propio en tu zona de Cloudflare** (ej. `media.tudominio.com`). En `*.workers.dev`, `caches.default` es *no-op* (no guarda nada).
  - Los 30 días (`max-age=2592000`) son el máximo configurado; Cloudflare puede desalojar entradas menos usadas (LRU) antes de 30 días según la presión del PoP.
  - **Tiered Cache** en Cloudflare aplica a subrequests `fetch()` con políticas de caché estándar; usar una clave personalizada (`cf.cacheKey`) sobre `fetch()` con Tiered Cache exige plan **Enterprise**.

---

## 5. Variables de entorno y Secrets

### Backend FastAPI (Railway)
| Variable | Tipo | Valor / descripción |
|---|---|---|
| `CDN_ENABLED` | Env var | `false` por defecto (activar a `true` solo tras desplegar y probar `cdn-worker/`) |
| `CDN_BASE_URL` | Env var | Dominio propio del Worker, ej. `https://media.tudominio.com` |
| `CDN_SIGNING_PRIVATE_KEY` | **Secret** | Clave privada Ed25519 PKCS8 (generada con `python3 backend/scripts/generate_cdn_keys.py`) |
| `CDN_SIGNING_KEY_ID` | Env var | `k1` |
| `CDN_TOKEN_TTL_SECONDS` | Env var | `600` (10 minutos; menor ventana de exposición) |
| `CDN_ADMIN_SECRET` | **Secret** | Hex aleatorio de 64 caracteres compartido con el Worker para `/internal/revoke` y `/internal/metrics` |

### Cloudflare Worker (`cdn-worker/`)
| Variable / Secret | Tipo | Descripción |
|---|---|---|
| `B2_ENDPOINT` | `wrangler.toml [vars]` | `https://s3.us-east-005.backblazeb2.com` |
| `B2_REGION` | `wrangler.toml [vars]` | `us-east-005` |
| `B2_BUCKET` | `wrangler.toml [vars]` | `agentx-storage` |
| `ALLOWED_ORIGINS` | `wrangler.toml [vars]` | `https://agentxgallery.pages.dev` (+ dominio propio si aplica) |
| `CACHE_TTL_SECONDS` | `wrangler.toml [vars]` | `2592000` (30 días en caché interna del PoP) |
| `REQUIRE_REVOCATIONS_KV` | `wrangler.toml [vars]` | `"true"` en producción (fail-closed `503` si KV no está enlazado) |
| `CDN_VERIFY_PUBLIC_KEY` | **Worker Secret** | Clave pública SPKI Ed25519 (`wrangler secret put CDN_VERIFY_PUBLIC_KEY`) |
| `CDN_VERIFY_PUBLIC_KEY_PREV` | **Worker Secret (opc.)** | Clave pública anterior durante rotación |
| `B2_KEY_ID` | **Worker Secret** | Application Key ID de Backblaze B2 **solo lectura (`readFiles`)** para `agentx-storage` |
| `B2_APP_KEY` | **Worker Secret** | Application Key de solo lectura de Backblaze B2 |
| `CDN_ADMIN_SECRET` | **Worker Secret** | Mismo secreto aleatorio configurado en Railway |

---

## 6. Proyección hipotética de costos y límites (Cloudflare + Backblaze B2)

> **Aviso importante:** La siguiente tabla es una **proyección de modelado hipotético** asumiendo un supuesto de 92% de HIT en un mismo PoP regional (NO es una métrica medida en producción; el porcentaje real de HIT dependerá de la distribución geográfica de visitantes, la retención LRU del PoP y la configuración del dominio propio).

| Escenario modelado (supuesto 92% HIT) | Solicitudes Worker / mes | Egress B2 sin CDN | Egress B2 proyectado con CDN | Costo est. Workers | Costo est. egress B2 (sin free 3×) |
|---|---|---|---|---|---|
| **10 galerías** (20 visitas/galería) | `20,000` | `1.63 GB` | `0.13 GB` | `$0.00` (Free) | `$0.00` (dentro del free 3×) |
| **50 galerías** (25 visitas/galería) | `125,000` | `10.21 GB` | `0.82 GB` | `$0.00` (Free) | `$0.01` |
| **200 galerías** (30 visitas/galería) | `600,000` | `49.01 GB` | `3.92 GB` | `$0.00` (Free) | `$0.04` |
| **1,000 galerías** (40 visitas/galería) | `4,000,000` | `326.74 GB` | `26.14 GB` | `$5.00` (Paid 10M) | `$0.26` |

### Límites reales a tener presentes
- **Cloudflare Workers Free:** `100,000` requests/día, `10 ms` CPU time por request (Ed25519 + S3v4 + Cache API consumen <2 ms). Plan **Paid ($5/mes):** `10,000,000` requests/mes + `$0.30/M` adicionales.
- **Cloudflare KV Free (para `REVOCATIONS_KV`):** `100,000` lecturas/día, `1,000` escrituras/día.
- **Cloudflare Cache API:** objeto máximo cacheable en Workers ~512 MB (nuestros WebP pesan `40 KB–300 KB`), solo persiste bajo dominio propio (no `*.workers.dev`).
- **Backblaze B2 Free vs Pay-As-You-Go:**
  - Free tier: tope duro de `1 GB/día` de descarga y `2,500` transacciones Class B/día.
  - Pay-As-You-Go: almacenamiento `$0.006/GB/mes`, **egress gratuito hasta 3× almacenamiento mensual** (y `$0.01/GB` excedente), Class B `$0.004/10,000` (primeras `2,500/día` gratis). Con el CDN privado, las descargas repetidas desde B2 caen en ~90–95%.

---

## 7. Compatibilidad con galerías existentes (cero migraciones SQL)

- **No se modifica el esquema de Supabase.** `compute_photo_object_version` calcula `v1_<hash12>` determinísticamente usando las columnas existentes (`preview_source`, `b2_thumb_key`, `b2_preview_key`, `updated_at`/`created_at`).
- **Propuesta futura opcional (no aplicada):** si en el futuro deseas evitar que un cambio de `sort_order` o `download_allowed` altere `updated_at` e invalide el caché de preview, puede proponerse una migración `0003` añadiendo `preview_version integer not null default 1` en `public.photos`.
- Todas las galerías existentes, sesiones `X-Gallery-Session`, visitantes globales, favoritos, descargas originales, papelera, multi-tenancy, AGENTX STUDIO y el Worker de procesamiento siguen operando sin alteración.

---

## 8. Procedimiento de despliegue (cuando lo autorices)

1. **Crear Application Key de solo lectura en Backblaze B2:**
   - Backblaze B2 → **App Keys → Add a New Application Key**.
   - Bucket: `agentx-storage` | Permisos: **Read Only** (`readFiles`). Guardar Key ID y Application Key.
2. **Generar par de claves Ed25519 localmente:**
   ```bash
   cd backend && .venv/bin/python scripts/generate_cdn_keys.py
   ```
   - Generar también `CDN_ADMIN_SECRET`: `python3 -c "import secrets; print(secrets.token_hex(32))"`.
3. **Configurar y desplegar `cdn-worker/` en Cloudflare (con dominio propio en tu zona Cloudflare):**
   - Crear KV opcional: `wrangler kv namespace create REVOCATIONS_KV` y pegar el ID en `cdn-worker/wrangler.toml`.
   - Descomentar `routes = [{ pattern = "media.tudominio.com/*", custom_domain = true }]` en `cdn-worker/wrangler.toml`.
   - Cargar Secrets en Cloudflare:
     ```bash
     cd cdn-worker
     wrangler secret put CDN_VERIFY_PUBLIC_KEY
     wrangler secret put B2_KEY_ID
     wrangler secret put B2_APP_KEY
     wrangler secret put CDN_ADMIN_SECRET
     wrangler deploy
     ```
   - Verificar `GET https://media.tudominio.com/health` → `200 OK` (`verify_key_configured: true`, `b2_configured: true`).
4. **Activar en Railway API:**
   - Agregar `CDN_BASE_URL=https://media.tudominio.com`, `CDN_SIGNING_PRIVATE_KEY=...`, `CDN_ADMIN_SECRET=...`, `CDN_ENABLED=true`.
5. **Publicar cambios en `release/agentx-gallery-2.0` (con autorización previa)** para desplegar backend + frontend en Railway y Cloudflare Pages.
6. **Verificación real post-despliegue:** abrir una galería pública, inspeccionar en Network que las miniaturas y previews respondan desde `media.tudominio.com/media/...` con `X-AXG-Cache: MISS` en el 1er acceso y `X-AXG-Cache: HIT` en el 2do acceso, y que una solicitud sin `?t=` devuelva `401`.

---

## 9. Procedimiento de rollback (inmediato, < 30 segundos)

1. En **Railway → Servicio API → Variables**, cambiar **`CDN_ENABLED=false`**.
2. En cuanto Railway reinicia el contenedor (~15s), `sign_photo_urls()` vuelve instantáneamente a entregar URLs firmadas directas de Backblaze B2 sin perder ninguna foto, sesión ni registro, y sin necesidad de tocar Cloudflare ni Supabase.
