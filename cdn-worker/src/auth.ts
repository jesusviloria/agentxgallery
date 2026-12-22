import type { KVStoreLike, MediaTokenClaims, MediaVariant, ParsedMediaRoute, WorkerEnv } from "./types.ts";

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_VER_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const MAX_TOKEN_LIFETIME_SECONDS = 7200;
const CLOCK_SKEW_SECONDS = 60;

const publicKeyCache = new Map<string, Promise<CryptoKey>>();

function base64UrlToBytes(input: string): Uint8Array {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function spkiToBytes(rawKey: string): Uint8Array {
  const normalized = rawKey
    .trim()
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN PUBLIC KEY-----/g, "")
    .replace(/-----END PUBLIC KEY-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(normalized);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function importEd25519PublicKey(rawKey: string): Promise<CryptoKey> {
  const cached = publicKeyCache.get(rawKey);
  if (cached) return cached;
  const promise = crypto.subtle.importKey(
    "spki",
    spkiToBytes(rawKey),
    { name: "Ed25519" },
    false,
    ["verify"]
  );
  publicKeyCache.set(rawKey, promise);
  return promise;
}

export function parseMediaPath(pathname: string): ParsedMediaRoute | null {
  // Ruta estricta: /media/{gallery_id}/{photo_id}/{thumb|preview}
  // Prohíbe traversal, rutas arbitrarias a B2 y variantes originales/RAW.
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length !== 4 || parts[0] !== "media") {
    return null;
  }
  const [, galleryId, photoId, variantRaw] = parts;
  if (!SAFE_ID_RE.test(galleryId) || !SAFE_ID_RE.test(photoId)) {
    return null;
  }
  if (variantRaw !== "thumb" && variantRaw !== "preview") {
    return null;
  }
  return { galleryId, photoId, variant: variantRaw as MediaVariant };
}

export function extractBearerOrQueryToken(request: Request, url: URL): string | null {
  const q = url.searchParams.get("t");
  if (q && q.length <= 4096) {
    return q;
  }
  const auth = request.headers.get("authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    const tok = auth.slice(7).trim();
    if (tok && tok.length <= 4096) return tok;
  }
  return null;
}

export interface TokenVerifyResult {
  ok: boolean;
  status?: number;
  error?: string;
  claims?: MediaTokenClaims;
}

export async function verifyMediaToken(
  token: string,
  route: ParsedMediaRoute,
  env: WorkerEnv,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): Promise<TokenVerifyResult> {
  const segments = token.split(".");
  if (segments.length !== 3) {
    return { ok: false, status: 401, error: "malformed_token" };
  }

  const [headerB64, payloadB64, sigB64] = segments;
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  let signatureBytes: Uint8Array;

  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(headerB64)));
    payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payloadB64)));
    signatureBytes = base64UrlToBytes(sigB64);
  } catch {
    return { ok: false, status: 401, error: "invalid_encoding" };
  }

  // Solo se admite firma asimétrica EdDSA (Ed25519); rechaza alg=none o HS256
  if (header.alg !== "EdDSA") {
    return { ok: false, status: 401, error: "unsupported_algorithm" };
  }

  const keysToTry = [env.CDN_VERIFY_PUBLIC_KEY, env.CDN_VERIFY_PUBLIC_KEY_PREV].filter(
    (k): k is string => Boolean(k && k.trim())
  );
  if (keysToTry.length === 0) {
    return { ok: false, status: 503, error: "verify_key_missing" };
  }

  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  let sigValid = false;
  for (const rawKey of keysToTry) {
    try {
      const pubKey = await importEd25519PublicKey(rawKey);
      const valid = await crypto.subtle.verify({ name: "Ed25519" }, pubKey, signatureBytes, signingInput);
      if (valid) {
        sigValid = true;
        break;
      }
    } catch {
      // Prueba siguiente clave de rotación si existe
    }
  }
  if (!sigValid) {
    return { ok: false, status: 401, error: "invalid_signature" };
  }

  const expectedAud = env.TOKEN_AUDIENCE || "agentx-media-cdn";
  const expectedIss = env.TOKEN_ISSUER || "agentx-gallery-api";
  if (payload.aud !== expectedAud || payload.iss !== expectedIss) {
    return { ok: false, status: 403, error: "invalid_audience_or_issuer" };
  }

  const exp = Number(payload.exp);
  const iat = Number(payload.iat);
  if (!Number.isFinite(exp) || !Number.isFinite(iat)) {
    return { ok: false, status: 401, error: "invalid_timestamps" };
  }
  if (nowSeconds >= exp) {
    return { ok: false, status: 401, error: "token_expired" };
  }
  if (iat > nowSeconds + CLOCK_SKEW_SECONDS || exp - iat > MAX_TOKEN_LIFETIME_SECONDS) {
    return { ok: false, status: 401, error: "invalid_token_lifetime" };
  }

  const sub = String(payload.sub || "");
  const tid = String(payload.tid || "");
  const gid = String(payload.gid || "");
  const pid = String(payload.pid || "");
  const variant = String(payload.var || "");
  const ver = String(payload.ver || "");
  const tv = Number(payload.tv || 0);

  if (!sub || !SAFE_ID_RE.test(tid) || !SAFE_ID_RE.test(gid) || !SAFE_ID_RE.test(pid) || !SAFE_VER_RE.test(ver)) {
    return { ok: false, status: 403, error: "invalid_claims_format" };
  }
  if (!Number.isInteger(tv) || tv < 1) {
    return { ok: false, status: 403, error: "invalid_token_version" };
  }

  // Binding estricto entre claims firmados y la ruta solicitada
  if (gid !== route.galleryId) {
    return { ok: false, status: 403, error: "gallery_mismatch" };
  }
  if (pid !== route.photoId) {
    return { ok: false, status: 403, error: "photo_mismatch" };
  }
  if (variant !== route.variant) {
    return { ok: false, status: 403, error: "variant_mismatch" };
  }

  return {
    ok: true,
    claims: {
      iss: expectedIss,
      aud: expectedAud,
      sub,
      tid,
      gid,
      pid,
      var: route.variant,
      ver,
      tv,
      iat,
      exp,
    },
  };
}

export interface RevocationCheckResult {
  revoked: boolean;
  status?: number;
  reason?: string;
}

export async function checkRevocationStatus(
  env: WorkerEnv,
  claims: MediaTokenClaims
): Promise<RevocationCheckResult> {
  const requireKv = (env.REQUIRE_REVOCATIONS_KV || "false").toLowerCase() === "true";
  const kv: KVStoreLike | undefined = env.REVOCATIONS_KV;

  if (!kv) {
    if (requireKv) {
      return { revoked: true, status: 503, reason: "revocation_kv_not_bound" };
    }
    return { revoked: false };
  }

  let galRaw: string | null;
  let photoRaw: string | null;
  try {
    [galRaw, photoRaw] = await Promise.all([
      kv.get(`rev:gal:${claims.gid}`),
      kv.get(`rev:photo:${claims.gid}:${claims.pid}`),
    ]);
  } catch {
    // Fail-closed estricto: si KV está indisponible o falla, jamás entregar contenido cacheado
    return { revoked: true, status: 503, reason: "revocation_store_unavailable" };
  }

  // 1) Revocación, aislamiento de tenant, min_iat o rotación de token_version a nivel de galería
  if (galRaw) {
    try {
      const galState = JSON.parse(galRaw) as {
        revoked?: boolean;
        min_token_version?: number;
        min_iat?: number;
        tenant_id?: string;
      };
      if (galState.tenant_id && galState.tenant_id !== claims.tid) {
        return { revoked: true, status: 403, reason: "tenant_mismatch" };
      }
      if (galState.revoked) {
        return { revoked: true, status: 403, reason: "gallery_revoked" };
      }
      if (typeof galState.min_token_version === "number" && claims.tv < galState.min_token_version) {
        return { revoked: true, status: 403, reason: "gallery_token_version_revoked" };
      }
      if (typeof galState.min_iat === "number" && claims.iat < galState.min_iat) {
        return { revoked: true, status: 403, reason: "gallery_token_superseded" };
      }
    } catch {
      return { revoked: true, status: 403, reason: "gallery_revocation_corrupt" };
    }
  }

  // 2) Revocación individual, min_iat tras restauración o reemplazo de versión de preview
  if (photoRaw) {
    try {
      const photoState = JSON.parse(photoRaw) as {
        revoked?: boolean;
        current_version?: string;
        min_iat?: number;
        tenant_id?: string;
      };
      if (photoState.tenant_id && photoState.tenant_id !== claims.tid) {
        return { revoked: true, status: 403, reason: "photo_tenant_mismatch" };
      }
      if (photoState.revoked) {
        return { revoked: true, status: 403, reason: "photo_revoked" };
      }
      if (typeof photoState.min_iat === "number" && claims.iat < photoState.min_iat) {
        return { revoked: true, status: 403, reason: "photo_token_superseded" };
      }
      if (photoState.current_version && photoState.current_version !== claims.ver) {
        return { revoked: true, status: 403, reason: "stale_object_version" };
      }
    } catch {
      return { revoked: true, status: 403, reason: "photo_revocation_corrupt" };
    }
  }

  return { revoked: false };
}

export async function verifyAdminSecret(provided: string | null, expected: string | undefined): Promise<boolean> {
  if (!provided || !expected || expected.startsWith("replace-with-")) {
    return false;
  }
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const av = new Uint8Array(a);
  const bv = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < av.length; i++) {
    diff |= av[i] ^ bv[i];
  }
  return diff === 0;
}
