import type { CacheLike, MediaTokenClaims, MediaVariant } from "./types.ts";

export const DEFAULT_CDN_TTL_SECONDS = 2592000; // 30 días en caché interna de Cloudflare
// El navegador SIEMPRE debe revalidar con el Worker (ETag / 304) antes de reutilizar su copia local,
// evitando que una imagen revocada siga mostrándose sin control desde la caché del navegador.
export const CLIENT_REVALIDATE_CACHE_CONTROL = "private, no-cache, must-revalidate";

/**
 * Clave lógica estable, completamente independiente del token temporal, sesión,
 * contraseña o visitante, permitiendo reutilizar el Cache HIT entre todos los
 * visitantes autorizados de una misma fotografía.
 */
export function buildLogicalCacheKey(
  tenantId: string,
  galleryId: string,
  photoId: string,
  variant: MediaVariant,
  objectVersion: string
): string {
  return `axg:v1:${tenantId}:${galleryId}:${photoId}:${variant}:${objectVersion}`;
}

/**
 * Mapeo determinista de la clave lógica hacia una URL sintética interna requerida
 * por Cloudflare Workers Cache API (`caches.default`), sin parámetros query ni secretos.
 */
export function buildCacheRequest(
  tenantId: string,
  galleryId: string,
  photoId: string,
  variant: MediaVariant,
  objectVersion: string
): Request {
  const cacheUrl = `https://cache.agentx.internal/axg/v1/${encodeURIComponent(tenantId)}/${encodeURIComponent(
    galleryId
  )}/${encodeURIComponent(photoId)}/${variant}/${encodeURIComponent(objectVersion)}`;
  return new Request(cacheUrl, { method: "GET" });
}

export function buildCacheRequestFromClaims(claims: MediaTokenClaims): Request {
  return buildCacheRequest(claims.tid, claims.gid, claims.pid, claims.var, claims.ver);
}

/**
 * Valida estrictamente que la respuesta de Backblaze B2 sea una imagen válida antes
 * de guardarla en caché. Jamás almacena errores 4xx/5xx ni XML de error de S3/B2.
 */
export function isCacheableImageResponse(resp: Response): boolean {
  if (resp.status !== 200) return false;
  const ct = (resp.headers.get("content-type") || "").toLowerCase();
  if (!ct.startsWith("image/")) return false;
  if (ct.includes("xml") || ct.includes("html") || ct.includes("json")) return false;
  return true;
}

/**
 * Construye el objeto interno para Cloudflare Cache con retención de 30 días.
 * Solo accesible después de que el Worker valide la autorización Ed25519.
 */
export function buildInternalCacheableResponse(
  body: ArrayBuffer,
  b2Response: Response,
  cdnTtlSeconds: number = DEFAULT_CDN_TTL_SECONDS,
  fallbackEtag?: string
): Response {
  const headers = new Headers();
  headers.set("Content-Type", b2Response.headers.get("content-type") || "image/webp");
  headers.set("Content-Length", String(body.byteLength));
  headers.set("Cache-Control", `public, max-age=${cdnTtlSeconds}`);
  const etag = b2Response.headers.get("etag") || (fallbackEtag ? `"${fallbackEtag}"` : null);
  if (etag) {
    headers.set("ETag", etag);
  }
  headers.set("X-AXG-Cache-Key-Version", "v1");
  return new Response(body, { status: 200, headers });
}

export async function purgePhotoVariantsFromCache(
  cache: CacheLike,
  tenantId: string,
  galleryId: string,
  photoId: string,
  objectVersion: string
): Promise<{ thumbDeleted: boolean; previewDeleted: boolean }> {
  const [thumbDeleted, previewDeleted] = await Promise.all([
    cache.delete(buildCacheRequest(tenantId, galleryId, photoId, "thumb", objectVersion)),
    cache.delete(buildCacheRequest(tenantId, galleryId, photoId, "preview", objectVersion)),
  ]);
  return { thumbDeleted, previewDeleted };
}
