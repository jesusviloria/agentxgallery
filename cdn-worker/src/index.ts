import {
  checkRevocationStatus,
  extractBearerOrQueryToken,
  parseMediaPath,
  verifyAdminSecret,
  verifyMediaToken,
} from "./auth.ts";
import {
  CLIENT_REVALIDATE_CACHE_CONTROL,
  DEFAULT_CDN_TTL_SECONDS,
  buildCacheRequestFromClaims,
  buildInternalCacheableResponse,
  isCacheableImageResponse,
  purgePhotoVariantsFromCache,
} from "./cache.ts";
import { createMetricsStore, recordMetric, summarizeMetrics } from "./metrics.ts";
import { buildDeterministicB2ObjectKey, signB2GetRequest } from "./s3v4.ts";
import type { CacheLike, ExecutionContextLike, WorkerEnv } from "./types.ts";

export interface HandlerDependencies {
  cache?: CacheLike;
  fetcher?: typeof fetch;
  now?: () => Date;
  metricsStore?: ReturnType<typeof createMetricsStore>;
  emitLogs?: boolean;
}

const defaultMetricsStore = createMetricsStore();

function resolveCorsOrigin(request: Request, env: WorkerEnv): string | null {
  const origin = request.headers.get("origin");
  if (!origin) return null;
  const allowed = (env.ALLOWED_ORIGINS || "https://agentxgallery.pages.dev")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  if (allowed.includes(origin)) {
    return origin;
  }
  return null;
}

function buildSecurityHeaders(corsOrigin: string | null): Headers {
  const h = new Headers();
  h.set("X-Content-Type-Options", "nosniff");
  // no-referrer evita filtrar el parámetro temporal ?t=<jwt> en cabeceras Referer
  h.set("Referrer-Policy", "no-referrer");
  h.set("X-Robots-Tag", "noindex, nofollow");
  h.set("Vary", "Origin");
  if (corsOrigin) {
    h.set("Access-Control-Allow-Origin", corsOrigin);
    h.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    h.set("Access-Control-Allow-Headers", "Authorization, If-None-Match");
    h.set("Access-Control-Expose-Headers", "X-AXG-Cache, X-AXG-Variant, ETag");
  }
  return h;
}

function jsonNoStore(body: unknown, status: number, corsOrigin: string | null, extra?: Record<string, string>): Response {
  const headers = buildSecurityHeaders(corsOrigin);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export async function handleWorkerRequest(
  request: Request,
  env: WorkerEnv,
  ctx?: ExecutionContextLike,
  deps: HandlerDependencies = {}
): Promise<Response> {
  const startedMs = Date.now();
  const url = new URL(request.url);
  const corsOrigin = resolveCorsOrigin(request, env);
  const metricsStore = deps.metricsStore ?? defaultMetricsStore;
  const emitLogs = deps.emitLogs ?? true;
  const fetcher = deps.fetcher ?? fetch;
  const nowFn = deps.now ?? (() => new Date());

  const getCache = (): CacheLike => {
    if (deps.cache) return deps.cache;
    // Cloudflare Workers runtime expone `caches.default`
    const cfCaches = (globalThis as unknown as { caches?: { default?: CacheLike } }).caches;
    if (!cfCaches?.default) {
      throw new Error("Cloudflare Cache API unavailable in this runtime");
    }
    return cfCaches.default;
  };

  if (request.method === "OPTIONS") {
    const headers = buildSecurityHeaders(corsOrigin);
    headers.set("Access-Control-Max-Age", "3600");
    return new Response(null, { status: 204, headers });
  }

  if (url.pathname === "/health" && request.method === "GET") {
    return jsonNoStore(
      {
        status: "ok",
        service: "agentx-gallery-media-cdn",
        version: "2.1.0",
        verify_key_configured: Boolean(env.CDN_VERIFY_PUBLIC_KEY),
        b2_configured: Boolean(env.B2_ENDPOINT && env.B2_BUCKET && env.B2_KEY_ID && env.B2_APP_KEY),
        revocation_kv_bound: Boolean(env.REVOCATIONS_KV),
      },
      200,
      corsOrigin
    );
  }

  // Endpoints internos autenticados (solo Railway -> Worker vía CDN_ADMIN_SECRET)
  if (url.pathname === "/internal/metrics" && request.method === "GET") {
    const ok = await verifyAdminSecret(request.headers.get("x-axg-admin-secret"), env.CDN_ADMIN_SECRET);
    if (!ok) {
      return jsonNoStore({ detail: "Unauthorized" }, 401, null);
    }
    return jsonNoStore(summarizeMetrics(metricsStore), 200, null);
  }

  if (url.pathname === "/internal/revoke" && request.method === "POST") {
    const ok = await verifyAdminSecret(request.headers.get("x-axg-admin-secret"), env.CDN_ADMIN_SECRET);
    if (!ok) {
      return jsonNoStore({ detail: "Unauthorized" }, 401, null);
    }
    let body: {
      gallery_id?: string;
      tenant_id?: string;
      photo_id?: string;
      min_token_version?: number;
      min_iat?: number;
      event_ts?: number;
      version_ts?: number;
      revoked?: boolean;
      object_version?: string;
      current_version?: string;
      previous_version?: string;
      purge_cache?: boolean;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonNoStore({ detail: "Invalid JSON payload" }, 400, null);
    }
    if (!body.gallery_id) {
      return jsonNoStore({ detail: "gallery_id is required" }, 400, null);
    }

    const nowMs = nowFn().getTime();
    const nowSecEvt = Math.floor(nowMs / 1000);
    const incomingEventTs = typeof body.event_ts === "number" && Number.isFinite(body.event_ts) ? body.event_ts : nowMs;
    const incomingVersionTs =
      typeof body.version_ts === "number" && Number.isFinite(body.version_ts) ? body.version_ts : incomingEventTs;
    let ignoredStaleEvent = false;

    // Guarda estado monotónico en KV (TTL de 7200s = vida máxima de un token CDN).
    // Protege contra eventos duplicados, fuera de orden y reactivación de tokens antiguos tras restauración.
    if (env.REVOCATIONS_KV) {
      if (body.photo_id) {
        const photoKey = `rev:photo:${body.gallery_id}:${body.photo_id}`;
        let prev: {
          revoked?: boolean;
          current_version?: string;
          min_iat?: number;
          tenant_id?: string;
          version_ts?: number;
          last_event_ts?: number;
        } = {};
        const prevRaw = await env.REVOCATIONS_KV.get(photoKey);
        if (prevRaw) {
          try {
            prev = JSON.parse(prevRaw);
          } catch {
            prev = {};
          }
        }

        const isStaleEvent = typeof prev.last_event_ts === "number" && incomingEventTs < prev.last_event_ts;
        const isStaleVersion = typeof prev.version_ts === "number" && incomingVersionTs < prev.version_ts;

        // Nunca degradar current_version por una notificación atrasada
        let nextCurrentVersion = prev.current_version;
        let nextVersionTs = prev.version_ts;
        if (body.current_version && !isStaleVersion) {
          nextCurrentVersion = body.current_version;
          nextVersionTs = incomingVersionTs;
        } else if (body.current_version && isStaleVersion) {
          ignoredStaleEvent = true;
        }

        // Nunca reducir min_iat; al restaurar desde papelera (prev.revoked -> false), exigir tokens emitidos en >= min_iat
        const requestedMinIat =
          typeof body.min_iat === "number" && Number.isFinite(body.min_iat)
            ? body.min_iat
            : body.revoked === false && prev.revoked
              ? nowSecEvt
              : prev.min_iat;
        const nextMinIat = Math.max(prev.min_iat ?? 0, requestedMinIat ?? 0) || undefined;

        const nextRevoked = isStaleEvent ? Boolean(prev.revoked) : Boolean(body.revoked);
        if (isStaleEvent) ignoredStaleEvent = true;

        await env.REVOCATIONS_KV.put(
          photoKey,
          JSON.stringify({
            revoked: nextRevoked,
            current_version: nextCurrentVersion || undefined,
            min_iat: nextMinIat,
            tenant_id: body.tenant_id || prev.tenant_id || undefined,
            version_ts: nextVersionTs,
            last_event_ts: Math.max(prev.last_event_ts ?? 0, incomingEventTs),
          }),
          { expirationTtl: 7200 }
        );
      } else {
        const galKey = `rev:gal:${body.gallery_id}`;
        let prev: {
          revoked?: boolean;
          min_token_version?: number;
          min_iat?: number;
          tenant_id?: string;
          last_event_ts?: number;
        } = {};
        const prevRaw = await env.REVOCATIONS_KV.get(galKey);
        if (prevRaw) {
          try {
            prev = JSON.parse(prevRaw);
          } catch {
            prev = {};
          }
        }

        const isStaleEvent = typeof prev.last_event_ts === "number" && incomingEventTs < prev.last_event_ts;
        const nextMinTv = Math.max(prev.min_token_version ?? 1, body.min_token_version ?? 1);
        const requestedMinIat =
          typeof body.min_iat === "number" && Number.isFinite(body.min_iat)
            ? body.min_iat
            : body.revoked === false && prev.revoked
              ? nowSecEvt
              : prev.min_iat;
        const nextMinIat = Math.max(prev.min_iat ?? 0, requestedMinIat ?? 0) || undefined;
        const nextRevoked = isStaleEvent ? Boolean(prev.revoked) : Boolean(body.revoked);
        if (isStaleEvent) ignoredStaleEvent = true;

        await env.REVOCATIONS_KV.put(
          galKey,
          JSON.stringify({
            revoked: nextRevoked,
            min_token_version: nextMinTv,
            min_iat: nextMinIat,
            tenant_id: body.tenant_id || prev.tenant_id || undefined,
            last_event_ts: Math.max(prev.last_event_ts ?? 0, incomingEventTs),
          }),
          { expirationTtl: 7200 }
        );
      }
    }

    let purgeResult = { thumbDeleted: false, previewDeleted: false };
    const versionToPurge = body.previous_version || body.object_version;
    if (body.purge_cache && body.tenant_id && body.photo_id && versionToPurge) {
      try {
        purgeResult = await purgePhotoVariantsFromCache(
          getCache(),
          body.tenant_id,
          body.gallery_id,
          body.photo_id,
          versionToPurge
        );
      } catch {
        // Best-effort purge; KV revocation/version check ya bloquea el acceso
      }
    }

    return jsonNoStore({ ok: true, ignored_stale: ignoredStaleEvent, purged: purgeResult }, 200, null);
  }

  // Ruta pública de entrega de previews: solo GET y HEAD sobre /media/{gallery_id}/{photo_id}/{thumb|preview}
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonNoStore({ detail: "Method not allowed" }, 405, corsOrigin, { "X-AXG-Cache": "BYPASS" });
  }

  const route = parseMediaPath(url.pathname);
  if (!route) {
    recordMetric(
      metricsStore,
      {
        event: "cdn_media_request",
        cache_status: "BYPASS",
        variant: "invalid",
        status: 404,
        bytes_served: 0,
        bytes_from_b2: 0,
        b2_requests: 0,
        b2_status: null,
        auth_error: "invalid_route",
        duration_ms: Date.now() - startedMs,
      },
      emitLogs
    );
    return jsonNoStore({ detail: "Ruta de medio no válida" }, 404, corsOrigin, { "X-AXG-Cache": "BYPASS" });
  }

  // PASO 1 (OBLIGATORIO ANTES DE CACHÉ): extraer y validar token Ed25519
  const token = extractBearerOrQueryToken(request, url);
  if (!token) {
    recordMetric(
      metricsStore,
      {
        event: "cdn_media_request",
        cache_status: "BYPASS",
        variant: route.variant,
        status: 401,
        bytes_served: 0,
        bytes_from_b2: 0,
        b2_requests: 0,
        b2_status: null,
        auth_error: "missing_token",
        duration_ms: Date.now() - startedMs,
      },
      emitLogs
    );
    return jsonNoStore({ detail: "Autorización requerida" }, 401, corsOrigin, { "X-AXG-Cache": "BYPASS" });
  }

  const nowDate = nowFn();
  const nowSec = Math.floor(nowDate.getTime() / 1000);
  const verified = await verifyMediaToken(token, route, env, nowSec);
  if (!verified.ok || !verified.claims) {
    const status = verified.status || 401;
    recordMetric(
      metricsStore,
      {
        event: "cdn_media_request",
        cache_status: "BYPASS",
        variant: route.variant,
        status,
        bytes_served: 0,
        bytes_from_b2: 0,
        b2_requests: 0,
        b2_status: null,
        auth_error: verified.error || "unauthorized",
        duration_ms: Date.now() - startedMs,
      },
      emitLogs
    );
    return jsonNoStore({ detail: "Token inválido o no autorizado" }, status, corsOrigin, {
      "X-AXG-Cache": "BYPASS",
    });
  }

  const claims = verified.claims;

  // PASO 2 (OBLIGATORIO ANTES DE CACHÉ): verificar revocación, versión vigente y disponibilidad KV (fail-closed)
  const rev = await checkRevocationStatus(env, claims);
  if (rev.revoked) {
    const revStatus = rev.status || 403;
    recordMetric(
      metricsStore,
      {
        event: "cdn_media_request",
        cache_status: "BYPASS",
        variant: route.variant,
        status: revStatus,
        bytes_served: 0,
        bytes_from_b2: 0,
        b2_requests: 0,
        b2_status: null,
        auth_error: rev.reason || "revoked",
        duration_ms: Date.now() - startedMs,
      },
      emitLogs
    );
    return jsonNoStore(
      { detail: revStatus === 503 ? "Servicio de verificación temporalmente no disponible" : "Acceso revocado" },
      revStatus,
      corsOrigin,
      { "X-AXG-Cache": "BYPASS" }
    );
  }

  // PASO 3: consultar Cloudflare Cache con clave estable independiente del token temporal
  const cache = getCache();
  const cacheKeyReq = buildCacheRequestFromClaims(claims);
  const cdnTtl = Math.max(60, Number(env.CACHE_TTL_SECONDS || DEFAULT_CDN_TTL_SECONDS));
  const deterministicEtag = `"${claims.ver}-${claims.var}"`;

  const cached = await cache.match(cacheKeyReq);
  if (cached && isCacheableImageResponse(cached)) {
    const outHeaders = buildSecurityHeaders(corsOrigin);
    const etag = cached.headers.get("etag") || deterministicEtag;
    outHeaders.set("ETag", etag);
    outHeaders.set("Cache-Control", CLIENT_REVALIDATE_CACHE_CONTROL);
    outHeaders.set("X-AXG-Cache", "HIT");
    outHeaders.set("X-AXG-Variant", claims.var);

    // Revalidación condicional del navegador (304 Not Modified sin reenviar bytes ni tocar B2)
    const inm = request.headers.get("if-none-match");
    if (inm && inm.trim() === etag) {
      recordMetric(
        metricsStore,
        {
          event: "cdn_media_request",
          cache_status: "HIT",
          variant: claims.var,
          status: 304,
          bytes_served: 0,
          bytes_from_b2: 0,
          b2_requests: 0,
          b2_status: null,
          auth_error: null,
          duration_ms: Date.now() - startedMs,
        },
        emitLogs
      );
      return new Response(null, { status: 304, headers: outHeaders });
    }

    outHeaders.set("Content-Type", cached.headers.get("content-type") || "image/webp");
    const cl = cached.headers.get("content-length");
    if (cl) outHeaders.set("Content-Length", cl);

    const bytesServed = Number(cl || 0);
    recordMetric(
      metricsStore,
      {
        event: "cdn_media_request",
        cache_status: "HIT",
        variant: claims.var,
        status: 200,
        bytes_served: bytesServed,
        bytes_from_b2: 0,
        b2_requests: 0,
        b2_status: null,
        auth_error: null,
        duration_ms: Date.now() - startedMs,
      },
      emitLogs
    );
    return new Response(request.method === "HEAD" ? null : cached.body, {
      status: 200,
      headers: outHeaders,
    });
  }

  // PASO 4 (MISS): obtener preview/thumb desde Backblaze B2 privado mediante firma S3v4
  if (!env.B2_ENDPOINT || !env.B2_BUCKET || !env.B2_KEY_ID || !env.B2_APP_KEY) {
    return jsonNoStore({ detail: "Almacenamiento B2 no configurado en CDN" }, 503, corsOrigin, {
      "X-AXG-Cache": "BYPASS",
    });
  }

  const objectKey = buildDeterministicB2ObjectKey(claims);
  const b2Req = await signB2GetRequest(env, objectKey, nowDate);
  let b2Resp: Response;
  try {
    b2Resp = await fetcher(b2Req);
  } catch {
    recordMetric(
      metricsStore,
      {
        event: "cdn_media_request",
        cache_status: "BYPASS",
        variant: claims.var,
        status: 502,
        bytes_served: 0,
        bytes_from_b2: 0,
        b2_requests: 1,
        b2_status: 502,
        auth_error: null,
        duration_ms: Date.now() - startedMs,
      },
      emitLogs
    );
    return jsonNoStore({ detail: "Error conectando con el almacenamiento de origen" }, 502, corsOrigin, {
      "X-AXG-Cache": "BYPASS",
    });
  }

  // NUNCA cachear errores 401/403/404/429/5xx ni respuestas XML de error de B2
  if (!isCacheableImageResponse(b2Resp)) {
    const mappedStatus =
      b2Resp.status === 404
        ? 404
        : b2Resp.status === 429 || b2Resp.status === 403
          ? 503
          : b2Resp.status >= 500
            ? 502
            : 502;
    recordMetric(
      metricsStore,
      {
        event: "cdn_media_request",
        cache_status: "BYPASS",
        variant: claims.var,
        status: mappedStatus,
        bytes_served: 0,
        bytes_from_b2: 0,
        b2_requests: 1,
        b2_status: b2Resp.status,
        auth_error: null,
        duration_ms: Date.now() - startedMs,
      },
      emitLogs
    );
    return jsonNoStore(
      {
        detail:
          mappedStatus === 404
            ? "Preview no encontrada"
            : "No se pudo obtener la imagen desde el almacenamiento",
      },
      mappedStatus,
      corsOrigin,
      { "X-AXG-Cache": "BYPASS" }
    );
  }

  const bodyBuf = await b2Resp.arrayBuffer();
  const cacheEntry = buildInternalCacheableResponse(bodyBuf, b2Resp, cdnTtl, `${claims.ver}-${claims.var}`);

  // Guarda en Cloudflare Cache (30 días) de forma asíncrona si hay ExecutionContext
  const putPromise = cache.put(cacheKeyReq, cacheEntry);
  if (ctx?.waitUntil) {
    ctx.waitUntil(putPromise);
  } else {
    await putPromise;
  }

  const outHeaders = buildSecurityHeaders(corsOrigin);
  outHeaders.set("Content-Type", b2Resp.headers.get("content-type") || "image/webp");
  outHeaders.set("Content-Length", String(bodyBuf.byteLength));
  outHeaders.set("ETag", cacheEntry.headers.get("etag") || deterministicEtag);
  outHeaders.set("Cache-Control", CLIENT_REVALIDATE_CACHE_CONTROL);
  outHeaders.set("X-AXG-Cache", "MISS");
  outHeaders.set("X-AXG-Variant", claims.var);

  recordMetric(
    metricsStore,
    {
      event: "cdn_media_request",
      cache_status: "MISS",
      variant: claims.var,
      status: 200,
      bytes_served: bodyBuf.byteLength,
      bytes_from_b2: bodyBuf.byteLength,
      b2_requests: 1,
      b2_status: 200,
      auth_error: null,
      duration_ms: Date.now() - startedMs,
    },
    emitLogs
  );

  return new Response(request.method === "HEAD" ? null : bodyBuf, {
    status: 200,
    headers: outHeaders,
  });
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContextLike): Promise<Response> {
    return handleWorkerRequest(request, env, ctx);
  },
};
