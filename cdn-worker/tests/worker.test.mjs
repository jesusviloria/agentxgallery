import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { handleWorkerRequest } from "../src/index.ts";
import { buildLogicalCacheKey } from "../src/cache.ts";
import { createMetricsStore, estimateMonthlyCdnCosts, summarizeMetrics } from "../src/metrics.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

// In-memory Cloudflare Cache API (`caches.default`) faithful mock
class MockCloudflareCache {
  constructor() {
    this.store = new Map();
  }
  _key(req) {
    return typeof req === "string" ? req : req.url;
  }
  async match(req) {
    const entry = this.store.get(this._key(req));
    if (!entry) return undefined;
    return new Response(entry.body.slice(0), {
      status: entry.status,
      headers: new Headers(entry.headers),
    });
  }
  async put(req, resp) {
    const body = await resp.clone().arrayBuffer();
    this.store.set(this._key(req), {
      status: resp.status,
      headers: new Headers(resp.headers),
      body,
    });
  }
  async delete(req) {
    return this.store.delete(this._key(req));
  }
}

// In-memory Cloudflare KV mock
class MockKV {
  constructor() {
    this.map = new Map();
  }
  async get(k) {
    return this.map.has(k) ? this.map.get(k) : null;
  }
  async put(k, v) {
    this.map.set(k, v);
  }
  async delete(k) {
    this.map.delete(k);
  }
}

function b64url(bytes) {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

async function generateEd25519Pair() {
  const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const spki = await crypto.subtle.exportKey("spki", kp.publicKey);
  return {
    privateKey: kp.privateKey,
    publicKeyB64: Buffer.from(spki).toString("base64"),
  };
}

async function signJwtEd25519(privateKey, payload, header = { alg: "EdDSA", typ: "JWT", kid: "k1" }) {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const data = new TextEncoder().encode(`${h}.${p}`);
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, privateKey, data);
  return `${h}.${p}.${b64url(new Uint8Array(sig))}`;
}

function makeEnv(publicKeyB64, kv) {
  return {
    B2_ENDPOINT: "https://s3.us-east-005.backblazeb2.com",
    B2_REGION: "us-east-005",
    B2_BUCKET: "agentx-storage",
    B2_KEY_ID: "test-readonly-key-id",
    B2_APP_KEY: "test-readonly-app-key",
    CDN_VERIFY_PUBLIC_KEY: publicKeyB64,
    CDN_ADMIN_SECRET: "admin-secret-for-tests-only",
    ALLOWED_ORIGINS: "https://agentxgallery.pages.dev,http://localhost:5173",
    CACHE_TTL_SECONDS: "2592000",
    TOKEN_AUDIENCE: "agentx-media-cdn",
    TOKEN_ISSUER: "agentx-gallery-api",
    REQUIRE_REVOCATIONS_KV: "true",
    REVOCATIONS_KV: kv,
  };
}

function makeClaims(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: "agentx-gallery-api",
    aud: "agentx-media-cdn",
    sub: "user:visitor-1",
    tid: "tenant-a",
    gid: "gal-1",
    pid: "photo-1",
    var: "thumb",
    ver: "v1_abc123def456",
    tv: 1,
    iat: now - 10,
    exp: now + 1800,
    ...overrides,
  };
}

test("Escenarios 1, 2 y 3: MISS en primer acceso -> HIT en segundo acceso y HIT compartido entre visitantes distintos (0 nuevos GET a B2)", async () => {
  const { privateKey, publicKeyB64 } = await generateEd25519Pair();
  const cache = new MockCloudflareCache();
  const kv = new MockKV();
  const env = makeEnv(publicKeyB64, kv);
  const metrics = createMetricsStore();

  const webpBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x20, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
  const b2Calls = [];
  const mockFetcher = async (req) => {
    b2Calls.push({ url: req.url, auth: req.headers.get("authorization") });
    return new Response(webpBytes, {
      status: 200,
      headers: { "Content-Type": "image/webp", ETag: '"etag-1"' },
    });
  };

  // 1) Primer acceso (visitante 1) -> MISS + 1 lectura S3v4 a B2
  const tok1 = await signJwtEd25519(privateKey, makeClaims({ sub: "user:visitor-1" }));
  const r1 = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-1/photo-1/thumb?t=${encodeURIComponent(tok1)}`, {
      headers: { Origin: "https://agentxgallery.pages.dev" },
    }),
    env,
    undefined,
    { cache, fetcher: mockFetcher, metricsStore: metrics, emitLogs: false }
  );
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-axg-cache"), "MISS");
  assert.equal(r1.headers.get("content-type"), "image/webp");
  assert.equal(r1.headers.get("access-control-allow-origin"), "https://agentxgallery.pages.dev");
  assert.equal(b2Calls.length, 1);
  assert.ok(b2Calls[0].url.endsWith("/agentx-storage/tenants/tenant-a/galleries/gal-1/thumbs/photo-1.webp"));
  assert.ok(b2Calls[0].auth?.startsWith("AWS4-HMAC-SHA256 Credential=test-readonly-key-id/"));

  // Verificar que el objeto en caché interna tiene Cache-Control 30 días y sin token en clave
  const cachedKey = [...cache.store.keys()][0];
  assert.ok(!cachedKey.includes(tok1), "La clave de caché jamás debe contener el token JWT");
  assert.equal(
    buildLogicalCacheKey("tenant-a", "gal-1", "photo-1", "thumb", "v1_abc123def456"),
    "axg:v1:tenant-a:gal-1:photo-1:thumb:v1_abc123def456"
  );
  assert.equal(cache.store.get(cachedKey).headers.get("cache-control"), "public, max-age=2592000");

  // 2) Segundo acceso del mismo visitante -> HIT (0 nuevos GET a B2)
  const r2 = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-1/photo-1/thumb?t=${encodeURIComponent(tok1)}`),
    env,
    undefined,
    { cache, fetcher: mockFetcher, metricsStore: metrics, emitLogs: false }
  );
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-axg-cache"), "HIT");
  assert.equal(b2Calls.length, 1, "El segundo acceso HIT no debe generar otro GET a B2");

  // 3) Visitante distinto autorizado (distinto sub, distinto JWT) -> HIT compartido (0 nuevos GET a B2)
  const tok2 = await signJwtEd25519(privateKey, makeClaims({ sub: "user:visitor-2" }));
  assert.notEqual(tok1, tok2);
  const r3 = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-1/photo-1/thumb?t=${encodeURIComponent(tok2)}`),
    env,
    undefined,
    { cache, fetcher: mockFetcher, metricsStore: metrics, emitLogs: false }
  );
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("x-axg-cache"), "HIT");
  assert.equal(b2Calls.length, 1, "Un segundo visitante autorizado debe reutilizar el HIT sin consultar B2");

  const summary = summarizeMetrics(metrics);
  assert.equal(summary.cache_hits, 2);
  assert.equal(summary.cache_misses, 1);
  assert.equal(summary.b2_requests, 1);
});

test("Escenarios 4, 5, 6, 7, 8: Rechazo estricto ANTES de caché (sin token, vencido, alterado, otra galería, otra variante, otro tenant)", async () => {
  const { privateKey, publicKeyB64 } = await generateEd25519Pair();
  const cache = new MockCloudflareCache();
  const kv = new MockKV();
  const env = makeEnv(publicKeyB64, kv);

  let b2Count = 0;
  const mockFetcher = async () => {
    b2Count += 1;
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: { "Content-Type": "image/webp" },
    });
  };

  // Precargar caché con una solicitud legítima primero
  const validTok = await signJwtEd25519(privateKey, makeClaims());
  const warm = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-1/photo-1/thumb?t=${encodeURIComponent(validTok)}`),
    env,
    undefined,
    { cache, fetcher: mockFetcher, emitLogs: false }
  );
  assert.equal(warm.status, 200);
  assert.equal(b2Count, 1);

  // 4) Visitante sin token -> 401 sin entregar contenido cacheado
  const noTok = await handleWorkerRequest(
    new Request("https://media.example.com/media/gal-1/photo-1/thumb"),
    env,
    undefined,
    { cache, fetcher: mockFetcher, emitLogs: false }
  );
  assert.equal(noTok.status, 401);
  assert.equal(noTok.headers.get("x-axg-cache"), "BYPASS");

  // 5) Token vencido -> 401 sin entregar contenido cacheado
  const now = Math.floor(Date.now() / 1000);
  const expiredTok = await signJwtEd25519(privateKey, makeClaims({ iat: now - 3600, exp: now - 10 }));
  const expRes = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-1/photo-1/thumb?t=${encodeURIComponent(expiredTok)}`),
    env,
    undefined,
    { cache, fetcher: mockFetcher, emitLogs: false }
  );
  assert.equal(expRes.status, 401);

  // 6) Token alterado (payload manipulado o firma rota) -> 401
  const [h, p, s] = validTok.split(".");
  const tamperedPayload = b64url(JSON.stringify(makeClaims({ pid: "photo-999" })));
  const tamperedRes = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-1/photo-999/thumb?t=${encodeURIComponent(`${h}.${tamperedPayload}.${s}`)}`),
    env,
    undefined,
    { cache, fetcher: mockFetcher, emitLogs: false }
  );
  assert.equal(tamperedRes.status, 401);

  // 7) Token de otra galería -> 403
  const otherGalTok = await signJwtEd25519(privateKey, makeClaims({ gid: "gal-other" }));
  const otherGalRes = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-1/photo-1/thumb?t=${encodeURIComponent(otherGalTok)}`),
    env,
    undefined,
    { cache, fetcher: mockFetcher, emitLogs: false }
  );
  assert.equal(otherGalRes.status, 403);

  // Variante cambiada (token de thumb usado para preview) -> 403
  const wrongVarRes = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-1/photo-1/preview?t=${encodeURIComponent(validTok)}`),
    env,
    undefined,
    { cache, fetcher: mockFetcher, emitLogs: false }
  );
  assert.equal(wrongVarRes.status, 403);

  // 8) Token de otro tenant (aislamiento de clave de caché + validación KV de tenant)
  await kv.put("rev:gal:gal-1", JSON.stringify({ revoked: false, min_token_version: 1, tenant_id: "tenant-a" }));
  const otherTenantTok = await signJwtEd25519(privateKey, makeClaims({ tid: "tenant-evil" }));
  const otherTenantRes = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-1/photo-1/thumb?t=${encodeURIComponent(otherTenantTok)}`),
    env,
    undefined,
    { cache, fetcher: mockFetcher, emitLogs: false }
  );
  assert.equal(otherTenantRes.status, 403);
  assert.equal(b2Count, 1, "Ninguna solicitud rechazada debe tocar B2");
});

test("Escenarios 9, 10 y 14: Foto en papelera, preview reemplazada (nueva versión) y rechazo de HIT tras revocar acceso", async () => {
  const { privateKey, publicKeyB64 } = await generateEd25519Pair();
  const cache = new MockCloudflareCache();
  const kv = new MockKV();
  const env = makeEnv(publicKeyB64, kv);

  let versionBody = "v1-image-bytes";
  let b2Calls = 0;
  const mockFetcher = async () => {
    b2Calls += 1;
    return new Response(new TextEncoder().encode(versionBody), {
      status: 200,
      headers: { "Content-Type": "image/webp" },
    });
  };

  // Cargar v1 en caché
  const tokV1 = await signJwtEd25519(privateKey, makeClaims({ var: "preview", ver: "v1_old" }));
  const r1 = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-1/photo-1/preview?t=${encodeURIComponent(tokV1)}`),
    env,
    undefined,
    { cache, fetcher: mockFetcher, emitLogs: false }
  );
  assert.equal(r1.status, 200);
  assert.equal(await r1.text(), "v1-image-bytes");
  assert.equal(b2Calls, 1);

  // 10) Preview reemplazada -> ver cambia a v1_new -> nueva clave de caché -> MISS con bytes nuevos
  versionBody = "v2-lightroom-preview";
  const tokV2 = await signJwtEd25519(privateKey, makeClaims({ var: "preview", ver: "v1_new" }));
  const r2 = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-1/photo-1/preview?t=${encodeURIComponent(tokV2)}`),
    env,
    undefined,
    { cache, fetcher: mockFetcher, emitLogs: false }
  );
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-axg-cache"), "MISS");
  assert.equal(await r2.text(), "v2-lightroom-preview");
  assert.equal(b2Calls, 2);

  // Confirmar HIT de v1_new
  const r2Hit = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-1/photo-1/preview?t=${encodeURIComponent(tokV2)}`),
    env,
    undefined,
    { cache, fetcher: mockFetcher, emitLogs: false }
  );
  assert.equal(r2Hit.status, 200);
  assert.equal(r2Hit.headers.get("x-axg-cache"), "HIT");
  assert.equal(b2Calls, 2);

  // 9) Fotografía enviada a papelera -> /internal/revoke marca foto revocada -> rechaza 403 aunque esté en caché
  const revokePhoto = await handleWorkerRequest(
    new Request("https://media.example.com/internal/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AXG-Admin-Secret": env.CDN_ADMIN_SECRET },
      body: JSON.stringify({ gallery_id: "gal-1", tenant_id: "tenant-a", photo_id: "photo-1", revoked: true }),
    }),
    env,
    undefined,
    { cache, fetcher: mockFetcher, emitLogs: false }
  );
  assert.equal(revokePhoto.status, 200);

  const trashedHitAttempt = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-1/photo-1/preview?t=${encodeURIComponent(tokV2)}`),
    env,
    undefined,
    { cache, fetcher: mockFetcher, emitLogs: false }
  );
  assert.equal(trashedHitAttempt.status, 403, "Una foto en papelera jamás debe servirse desde caché");

  // Restaurar foto y luego revocar galería completa (Escenario 14: Cache HIT después de revocar acceso)
  await handleWorkerRequest(
    new Request("https://media.example.com/internal/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AXG-Admin-Secret": env.CDN_ADMIN_SECRET },
      body: JSON.stringify({ gallery_id: "gal-1", tenant_id: "tenant-a", photo_id: "photo-1", revoked: false }),
    }),
    env,
    undefined,
    { cache, fetcher: mockFetcher, emitLogs: false }
  );
  const revokeGal = await handleWorkerRequest(
    new Request("https://media.example.com/internal/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AXG-Admin-Secret": env.CDN_ADMIN_SECRET },
      body: JSON.stringify({ gallery_id: "gal-1", tenant_id: "tenant-a", revoked: true, min_token_version: 2 }),
    }),
    env,
    undefined,
    { cache, fetcher: mockFetcher, emitLogs: false }
  );
  assert.equal(revokeGal.status, 200);

  const revokedGalAttempt = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-1/photo-1/preview?t=${encodeURIComponent(tokV2)}`),
    env,
    undefined,
    { cache, fetcher: mockFetcher, emitLogs: false }
  );
  assert.equal(revokedGalAttempt.status, 403, "Tras revocar la galería, el HIT cacheado jamás debe entregarse");
  assert.equal(revokedGalAttempt.headers.get("cache-control"), "no-store");
});

test("Escenarios 11, 12, 13 y 15: B2 403/404/500 jamás se cachean, y rutas de originales/RAW son bloqueadas en el Worker", async () => {
  const { privateKey, publicKeyB64 } = await generateEd25519Pair();
  const cache = new MockCloudflareCache();
  const env = makeEnv(publicKeyB64, new MockKV());

  for (const [b2Status, expectedWorkerStatus] of [
    [403, 503],
    [404, 404],
    [500, 502],
  ]) {
    const tok = await signJwtEd25519(privateKey, makeClaims({ pid: `photo-${b2Status}` }));
    const errRes = await handleWorkerRequest(
      new Request(`https://media.example.com/media/gal-1/photo-${b2Status}/thumb?t=${encodeURIComponent(tok)}`),
      env,
      undefined,
      {
        cache,
        fetcher: async () =>
          new Response("<Error><Code>AccessDenied</Code></Error>", {
            status: b2Status,
            headers: { "Content-Type": "application/xml" },
          }),
        emitLogs: false,
      }
    );
    assert.equal(errRes.status, expectedWorkerStatus);
    assert.equal(errRes.headers.get("x-axg-cache"), "BYPASS");
    assert.equal(errRes.headers.get("cache-control"), "no-store");
  }
  assert.equal(cache.store.size, 0, "Ningún error 403/404/500 de B2 debe almacenarse en caché");

  // 15) Intento de solicitar variante original/RAW o ruta arbitraria B2 al Worker -> 404 rechazado
  const rawAttempt1 = await handleWorkerRequest(
    new Request("https://media.example.com/media/gal-1/photo-1/orig"),
    env,
    undefined,
    { cache, emitLogs: false }
  );
  const rawAttempt2 = await handleWorkerRequest(
    new Request("https://media.example.com/agentx-storage/tenants/a/galleries/g/originals/p.cr3"),
    env,
    undefined,
    { cache, emitLogs: false }
  );
  assert.equal(rawAttempt1.status, 404);
  assert.equal(rawAttempt2.status, 404);
});

test("Escenario 16: Galería con más de 100 fotografías (120 fotos) -> 120 MISS en 1ª visita, 120 HIT y 0 GET a B2 en 2ª visita", async () => {
  const { privateKey, publicKeyB64 } = await generateEd25519Pair();
  const cache = new MockCloudflareCache();
  const env = makeEnv(publicKeyB64, new MockKV());
  const metrics = createMetricsStore();

  let b2Gets = 0;
  const mockFetcher = async () => {
    b2Gets += 1;
    return new Response(new Uint8Array(4096), {
      status: 200,
      headers: { "Content-Type": "image/webp" },
    });
  };

  // Visita 1 (120 fotografías)
  for (let i = 1; i <= 120; i++) {
    const pid = `photo-${i}`;
    const tok = await signJwtEd25519(privateKey, makeClaims({ sub: "user:v1", pid, ver: "v1_batch" }));
    const res = await handleWorkerRequest(
      new Request(`https://media.example.com/media/gal-1/${pid}/thumb?t=${encodeURIComponent(tok)}`),
      env,
      undefined,
      { cache, fetcher: mockFetcher, metricsStore: metrics, emitLogs: false }
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-axg-cache"), "MISS");
  }
  assert.equal(b2Gets, 120);

  // Visita 2 por otro visitante (las mismas 120 fotografías) -> 100% HIT, 0 nuevos GET a B2
  for (let i = 1; i <= 120; i++) {
    const pid = `photo-${i}`;
    const tok = await signJwtEd25519(privateKey, makeClaims({ sub: "user:v2", pid, ver: "v1_batch" }));
    const res = await handleWorkerRequest(
      new Request(`https://media.example.com/media/gal-1/${pid}/thumb?t=${encodeURIComponent(tok)}`),
      env,
      undefined,
      { cache, fetcher: mockFetcher, metricsStore: metrics, emitLogs: false }
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-axg-cache"), "HIT");
  }
  assert.equal(b2Gets, 120, "La segunda visita a las 120 fotos no debe hacer ningún GET adicional a B2");

  const summary = summarizeMetrics(metrics);
  assert.equal(summary.cache_hits, 120);
  assert.equal(summary.cache_misses, 120);
  assert.equal(summary.hit_ratio_pct, 50);

  const cost = estimateMonthlyCdnCosts({
    activeGalleries: 50,
    photosPerGallery: 120,
    visitsPerGalleryPerMonth: 25,
    avgThumbsViewedPerVisit: 80,
    avgPreviewsViewedPerVisit: 20,
    expectedHitRatio: 0.92,
  });
  assert.ok(cost.b2_egress_gb_with_cdn < cost.b2_egress_gb_without_cdn * 0.1);
});

test("Interoperabilidad real Python (FastAPI Ed25519) -> Cloudflare Worker (WebCrypto Ed25519)", async () => {
  const pyBin = path.join(REPO_ROOT, "backend/.venv/bin/python");
  const out = execFileSync(
    pyBin,
    [
      "-c",
      `
import base64, json
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from app.config import Settings
from app.services.cdn_tokens import build_cdn_media_url, export_ed25519_public_key_pem

priv = Ed25519PrivateKey.generate()
priv_b64 = base64.b64encode(priv.private_bytes(
    serialization.Encoding.DER,
    serialization.PrivateFormat.PKCS8,
    serialization.NoEncryption(),
)).decode("ascii")
pub_pem = export_ed25519_public_key_pem(priv_b64)
settings = Settings(_env_file=None, cdn_enabled=True, cdn_base_url="https://media.example.com", cdn_signing_private_key=priv_b64)
url = build_cdn_media_url(
    settings=settings,
    actor_sub="user:py-client",
    tenant_id="tenant-py",
    gallery_id="gal-py",
    photo_id="photo-py",
    variant="preview",
    object_version="v1_pyinterop",
    token_version=1,
)
print(json.dumps({"pub_pem": pub_pem, "url": url}))
`,
    ],
    {
      cwd: path.join(REPO_ROOT, "backend"),
      env: { ...process.env, PYTHONPATH: "." },
      encoding: "utf-8",
    }
  );

  const { pub_pem, url } = JSON.parse(out.trim());
  const cache = new MockCloudflareCache();
  const env = makeEnv(pub_pem, new MockKV());
  let b2Hits = 0;
  const fetcher = async () => {
    b2Hits += 1;
    return new Response(new Uint8Array([9, 8, 7, 6]), {
      status: 200,
      headers: { "Content-Type": "image/webp" },
    });
  };

  const r1 = await handleWorkerRequest(new Request(url), env, undefined, { cache, fetcher, emitLogs: false });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-axg-cache"), "MISS");
  assert.equal(b2Hits, 1);

  const r2 = await handleWorkerRequest(new Request(url), env, undefined, { cache, fetcher, emitLogs: false });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-axg-cache"), "HIT");
  assert.equal(b2Hits, 1);
});

test("Auditoría 1: Caché del navegador obliga revalidación (private, no-cache, must-revalidate + 304) y bloquea reutilización tras revocar", async () => {
  const { privateKey, publicKeyB64 } = await generateEd25519Pair();
  const cache = new MockCloudflareCache();
  const kv = new MockKV();
  const env = makeEnv(publicKeyB64, kv);

  let b2Gets = 0;
  const fetcher = async () => {
    b2Gets += 1;
    return new Response(new Uint8Array([10, 20, 30, 40]), {
      status: 200,
      headers: { "Content-Type": "image/webp", ETag: '"b2-etag-1"' },
    });
  };

  const tok = await signJwtEd25519(privateKey, makeClaims());
  const url = `https://media.example.com/media/gal-1/photo-1/thumb?t=${encodeURIComponent(tok)}`;

  // 1) Primer acceso -> MISS con no-cache, must-revalidate y no-referrer
  const r1 = await handleWorkerRequest(new Request(url), env, undefined, { cache, fetcher, emitLogs: false });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("cache-control"), "private, no-cache, must-revalidate");
  assert.equal(r1.headers.get("referrer-policy"), "no-referrer");
  assert.equal(r1.headers.get("x-robots-tag"), "noindex, nofollow");
  const etag = r1.headers.get("etag");
  assert.equal(etag, '"b2-etag-1"');
  assert.equal(b2Gets, 1);

  // Confirmar que la caché interna de Cloudflare SÍ conserva 30 días (2592000s)
  const internalEntry = [...cache.store.values()][0];
  assert.equal(internalEntry.headers.get("cache-control"), "public, max-age=2592000");

  // 2) Revalidación del navegador con If-None-Match mientras está autorizado -> 304 Not Modified (0 bytes, 0 GET B2)
  const r304 = await handleWorkerRequest(
    new Request(url, { headers: { "If-None-Match": etag } }),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(r304.status, 304);
  assert.equal(r304.headers.get("x-axg-cache"), "HIT");
  assert.equal(r304.headers.get("cache-control"), "private, no-cache, must-revalidate");
  assert.equal(b2Gets, 1);

  // 3) Revocar galería -> la revalidación del navegador (incluso con If-None-Match válido) recibe 403 no-store
  await handleWorkerRequest(
    new Request("https://media.example.com/internal/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AXG-Admin-Secret": env.CDN_ADMIN_SECRET },
      body: JSON.stringify({ gallery_id: "gal-1", tenant_id: "tenant-a", revoked: true, min_token_version: 2 }),
    }),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  const rRevoked = await handleWorkerRequest(
    new Request(url, { headers: { "If-None-Match": etag } }),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(rRevoked.status, 403);
  assert.equal(rRevoked.headers.get("cache-control"), "no-store");
  assert.equal(rRevoked.headers.get("x-axg-cache"), "BYPASS");
});

test("Auditoría 2: Fail-closed cuando REVOCATIONS_KV falla o no está enlazado + ventana explícita de KV desactualizado", async () => {
  const { privateKey, publicKeyB64 } = await generateEd25519Pair();
  const cache = new MockCloudflareCache();
  const kv = new MockKV();
  const env = makeEnv(publicKeyB64, kv);

  const fetcher = async () =>
    new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: { "Content-Type": "image/webp" },
    });

  const tok = await signJwtEd25519(privateKey, makeClaims());
  const url = `https://media.example.com/media/gal-1/photo-1/thumb?t=${encodeURIComponent(tok)}`;

  // Calentar caché primero
  const warm = await handleWorkerRequest(new Request(url), env, undefined, { cache, fetcher, emitLogs: false });
  assert.equal(warm.status, 200);

  // A) KV lanza error / timeout -> FAIL-CLOSED 503 (jamás entrega el HIT cacheado)
  const failingKv = {
    async get() {
      throw new Error("KV network timeout");
    },
    async put() {},
    async delete() {},
  };
  const rKvErr = await handleWorkerRequest(
    new Request(url),
    { ...env, REVOCATIONS_KV: failingKv },
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(rKvErr.status, 503);
  assert.equal(rKvErr.headers.get("x-axg-cache"), "BYPASS");
  assert.equal(rKvErr.headers.get("cache-control"), "no-store");

  // B) KV no enlazado con REQUIRE_REVOCATIONS_KV="true" -> FAIL-CLOSED 503
  const rNoKv = await handleWorkerRequest(
    new Request(url),
    { ...env, REVOCATIONS_KV: undefined, REQUIRE_REVOCATIONS_KV: "true" },
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(rNoKv.status, 503);
  assert.equal(rNoKv.headers.get("x-axg-cache"), "BYPASS");

  // C) KV desactualizado (simula PoP remoto aún dentro de la ventana eventual <=60s de Workers KV):
  // Mientras el token no haya expirado y el PoP no tenga la escritura de KV, sirve HIT;
  // en cuanto el token expira (exp <= now) o KV propaga, queda bloqueado inmediatamente.
  const stalePopKv = new MockKV(); // aún no recibió la revocación
  const rStaleWhileValid = await handleWorkerRequest(
    new Request(url),
    { ...env, REVOCATIONS_KV: stalePopKv },
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(rStaleWhileValid.status, 200);
  // Al vencer el token (avanzando reloj más allá de exp), el PoP con KV desactualizado bloquea 401
  const futureNow = () => new Date(Date.now() + 3600 * 1000);
  const rStaleAfterExp = await handleWorkerRequest(
    new Request(url),
    { ...env, REVOCATIONS_KV: stalePopKv },
    undefined,
    { cache, fetcher, now: futureNow, emitLogs: false }
  );
  assert.equal(rStaleAfterExp.status, 401);
});

test("Auditoría 3: Reemplazo de preview bloquea reutilización del token de versión anterior aunque no haya expirado", async () => {
  const { privateKey, publicKeyB64 } = await generateEd25519Pair();
  const cache = new MockCloudflareCache();
  const kv = new MockKV();
  const env = makeEnv(publicKeyB64, kv);

  let payload = "old-preview-bytes";
  const fetcher = async () =>
    new Response(new TextEncoder().encode(payload), {
      status: 200,
      headers: { "Content-Type": "image/webp" },
    });

  // 1) Visitante obtiene y calienta v1_old
  const tokOld = await signJwtEd25519(privateKey, makeClaims({ var: "preview", ver: "v1_old" }));
  const urlOld = `https://media.example.com/media/gal-1/photo-1/preview?t=${encodeURIComponent(tokOld)}`;
  const rOld1 = await handleWorkerRequest(new Request(urlOld), env, undefined, { cache, fetcher, emitLogs: false });
  assert.equal(rOld1.status, 200);
  assert.equal(await rOld1.text(), "old-preview-bytes");

  // 2) Fotógrafo reemplaza la preview (Lightroom override) -> backend fija current_version=v1_new y purga v1_old
  payload = "new-preview-bytes";
  const updRes = await handleWorkerRequest(
    new Request("https://media.example.com/internal/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AXG-Admin-Secret": env.CDN_ADMIN_SECRET },
      body: JSON.stringify({
        gallery_id: "gal-1",
        tenant_id: "tenant-a",
        photo_id: "photo-1",
        revoked: false,
        current_version: "v1_new",
        previous_version: "v1_old",
        purge_cache: true,
      }),
    }),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(updRes.status, 200);

  // 3) Reintentar con tokOld (aún NO expirado!) -> rechazado 403 stale_object_version
  const rOldReplay = await handleWorkerRequest(new Request(urlOld), env, undefined, { cache, fetcher, emitLogs: false });
  assert.equal(rOldReplay.status, 403);
  assert.equal(rOldReplay.headers.get("cache-control"), "no-store");

  // 4) Token nuevo con ver=v1_new -> 200 MISS con los bytes nuevos y luego HIT
  const tokNew = await signJwtEd25519(privateKey, makeClaims({ var: "preview", ver: "v1_new" }));
  const urlNew = `https://media.example.com/media/gal-1/photo-1/preview?t=${encodeURIComponent(tokNew)}`;
  const rNew1 = await handleWorkerRequest(new Request(urlNew), env, undefined, { cache, fetcher, emitLogs: false });
  assert.equal(rNew1.status, 200);
  assert.equal(rNew1.headers.get("x-axg-cache"), "MISS");
  assert.equal(await rNew1.text(), "new-preview-bytes");
});

test("Auditoría 4: Aislamiento multi-tenant estricto, path traversal, cero fuga de secretos y recuperación desde papelera / reactivación", async () => {
  const { privateKey, publicKeyB64 } = await generateEd25519Pair();
  const cache = new MockCloudflareCache();
  const kv = new MockKV();
  const env = makeEnv(publicKeyB64, kv);

  const fetcher = async (req) => {
    const body = req.url.includes("tenant-a") ? "tenant-a-bytes" : "tenant-b-bytes";
    return new Response(new TextEncoder().encode(body), {
      status: 200,
      headers: { "Content-Type": "image/webp" },
    });
  };

  // A) Dos tenants distintos no comparten clave de caché ni se filtran datos
  const tokA = await signJwtEd25519(privateKey, makeClaims({ tid: "tenant-a", gid: "gal-a", pid: "p1" }));
  const tokB = await signJwtEd25519(privateKey, makeClaims({ tid: "tenant-b", gid: "gal-b", pid: "p1" }));
  const resA = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-a/p1/thumb?t=${encodeURIComponent(tokA)}`),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  const resB = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-b/p1/thumb?t=${encodeURIComponent(tokB)}`),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(await resA.text(), "tenant-a-bytes");
  assert.equal(await resB.text(), "tenant-b-bytes");

  // Token de Tenant A intentando abrir ruta de Tenant B -> 403
  const cross = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-b/p1/thumb?t=${encodeURIComponent(tokA)}`),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(cross.status, 403);
  const crossBody = await cross.text();
  for (const secret of [env.B2_KEY_ID, env.B2_APP_KEY, env.CDN_ADMIN_SECRET, tokA]) {
    assert.ok(!crossBody.includes(secret), "La respuesta jamás debe filtrar tokens ni secretos");
  }

  // B) Path traversal codificado rechazado 404
  const trav = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-a/..%2Fp1/thumb?t=${encodeURIComponent(tokA)}`),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(trav.status, 404);

  // C) Foto enviada a papelera -> 403; recuperada desde papelera -> token antiguo sigue 403, token NUEVO pasa 200
  await handleWorkerRequest(
    new Request("https://media.example.com/internal/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AXG-Admin-Secret": env.CDN_ADMIN_SECRET },
      body: JSON.stringify({ gallery_id: "gal-a", tenant_id: "tenant-a", photo_id: "p1", revoked: true }),
    }),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  const whileTrashed = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-a/p1/thumb?t=${encodeURIComponent(tokA)}`),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(whileTrashed.status, 403);

  const restoreTs = Math.floor(Date.now() / 1000);
  await handleWorkerRequest(
    new Request("https://media.example.com/internal/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AXG-Admin-Secret": env.CDN_ADMIN_SECRET },
      body: JSON.stringify({
        gallery_id: "gal-a",
        tenant_id: "tenant-a",
        photo_id: "p1",
        revoked: false,
        min_iat: restoreTs,
      }),
    }),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  // tokA fue emitido en (now - 10) < restoreTs -> DEBE permanecer bloqueado (403)
  const oldTokAfterRestore = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-a/p1/thumb?t=${encodeURIComponent(tokA)}`),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(oldTokAfterRestore.status, 403, "Restaurar una foto jamás debe reactivar tokens anteriores");

  // Token NUEVO emitido tras la restauración (iat >= restoreTs) -> 200 HIT
  const tokANew = await signJwtEd25519(
    privateKey,
    makeClaims({ tid: "tenant-a", gid: "gal-a", pid: "p1", iat: restoreTs, exp: restoreTs + 600 })
  );
  const afterRestore = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-a/p1/thumb?t=${encodeURIComponent(tokANew)}`),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(afterRestore.status, 200);
  assert.equal(afterRestore.headers.get("x-axg-cache"), "HIT");

  // D) Galería revocada y luego reactivada con token_version=2: token tv=1 sigue rechazado, tv=2 pasa
  await handleWorkerRequest(
    new Request("https://media.example.com/internal/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AXG-Admin-Secret": env.CDN_ADMIN_SECRET },
      body: JSON.stringify({ gallery_id: "gal-a", tenant_id: "tenant-a", revoked: false, min_token_version: 2 }),
    }),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  const oldTv = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-a/p1/thumb?t=${encodeURIComponent(tokANew)}`),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(oldTv.status, 403);

  const tokTv2 = await signJwtEd25519(
    privateKey,
    makeClaims({ tid: "tenant-a", gid: "gal-a", pid: "p1", tv: 2, iat: restoreTs, exp: restoreTs + 600 })
  );
  const newTv = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-a/p1/thumb?t=${encodeURIComponent(tokTv2)}`),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(newTv.status, 200);
});

test("Auditoría 5: Integridad de eventos monotónicos (fuera de orden, duplicados y reemplazos simultáneos)", async () => {
  const { privateKey, publicKeyB64 } = await generateEd25519Pair();
  const cache = new MockCloudflareCache();
  const kv = new MockKV();
  const env = makeEnv(publicKeyB64, kv);

  let bodyByVer = "v3-final-bytes";
  const fetcher = async () =>
    new Response(new TextEncoder().encode(bodyByVer), {
      status: 200,
      headers: { "Content-Type": "image/webp" },
    });

  // 1) Llega notificación más reciente (v3, version_ts=2000)
  const rV3 = await handleWorkerRequest(
    new Request("https://media.example.com/internal/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AXG-Admin-Secret": env.CDN_ADMIN_SECRET },
      body: JSON.stringify({
        gallery_id: "gal-1",
        tenant_id: "tenant-a",
        photo_id: "photo-1",
        revoked: false,
        current_version: "v3_newest",
        event_ts: 2000,
        version_ts: 2000,
      }),
    }),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(rV3.status, 200);
  assert.equal((await rV3.json()).ignored_stale, false);

  // 2) Llega notificación atrasada / fuera de orden (v2, version_ts=1000) -> DEBE ser ignorada
  const rV2Late = await handleWorkerRequest(
    new Request("https://media.example.com/internal/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AXG-Admin-Secret": env.CDN_ADMIN_SECRET },
      body: JSON.stringify({
        gallery_id: "gal-1",
        tenant_id: "tenant-a",
        photo_id: "photo-1",
        revoked: false,
        current_version: "v2_stale",
        event_ts: 1000,
        version_ts: 1000,
      }),
    }),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(rV2Late.status, 200);
  assert.equal((await rV2Late.json()).ignored_stale, true);

  // 3) Evento duplicado exacto de v3 -> idempotente, no corrompe estado
  const rV3Dup = await handleWorkerRequest(
    new Request("https://media.example.com/internal/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AXG-Admin-Secret": env.CDN_ADMIN_SECRET },
      body: JSON.stringify({
        gallery_id: "gal-1",
        tenant_id: "tenant-a",
        photo_id: "photo-1",
        revoked: false,
        current_version: "v3_newest",
        event_ts: 2000,
        version_ts: 2000,
      }),
    }),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(rV3Dup.status, 200);

  // 4) Token de v2_stale DEBE seguir rechazado (403); v3_newest pasa (200)
  const tokV2 = await signJwtEd25519(privateKey, makeClaims({ var: "preview", ver: "v2_stale" }));
  const tokV3 = await signJwtEd25519(privateKey, makeClaims({ var: "preview", ver: "v3_newest" }));

  const resV2 = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-1/photo-1/preview?t=${encodeURIComponent(tokV2)}`),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(resV2.status, 403, "Una notificación atrasada jamás debe rehabilitar una versión anterior");

  const resV3 = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-1/photo-1/preview?t=${encodeURIComponent(tokV3)}`),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(resV3.status, 200);
  assert.equal(await resV3.text(), "v3-final-bytes");

  // 5) Revocación de galería con min_token_version=3 seguida por evento atrasado con min_token_version=1 y revoked=false
  await handleWorkerRequest(
    new Request("https://media.example.com/internal/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AXG-Admin-Secret": env.CDN_ADMIN_SECRET },
      body: JSON.stringify({
        gallery_id: "gal-1",
        tenant_id: "tenant-a",
        revoked: true,
        min_token_version: 3,
        event_ts: 5000,
      }),
    }),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  const lateUnlock = await handleWorkerRequest(
    new Request("https://media.example.com/internal/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AXG-Admin-Secret": env.CDN_ADMIN_SECRET },
      body: JSON.stringify({
        gallery_id: "gal-1",
        tenant_id: "tenant-a",
        revoked: false,
        min_token_version: 1,
        event_ts: 3000,
      }),
    }),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal((await lateUnlock.json()).ignored_stale, true);

  const stillRevoked = await handleWorkerRequest(
    new Request(`https://media.example.com/media/gal-1/photo-1/preview?t=${encodeURIComponent(tokV3)}`),
    env,
    undefined,
    { cache, fetcher, emitLogs: false }
  );
  assert.equal(stillRevoked.status, 403, "Un evento antiguo de reactivación jamás debe deshacer una revocación más reciente");
});
