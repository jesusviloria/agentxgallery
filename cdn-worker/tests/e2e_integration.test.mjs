import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { handleWorkerRequest } from "../src/index.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const PY_BIN = path.join(REPO_ROOT, "backend/.venv/bin/python");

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

class FaultInjectableKV {
  constructor() {
    this.map = new Map();
    this.failReads = false;
  }
  async get(k) {
    if (this.failReads) {
      throw new Error("Simulated Cloudflare KV outage");
    }
    return this.map.has(k) ? this.map.get(k) : null;
  }
  async put(k, v) {
    this.map.set(k, v);
  }
  async delete(k) {
    this.map.delete(k);
  }
}

/**
 * Levanta un puente HTTP local efímero que expone:
 *  - El Worker real (`cdn-worker/src/index.ts`) en todas las rutas `/media/*`, `/internal/*`, `/health`
 *  - Un store B2 en memoria compartida bajo `/_mock_b2/<key>` para que el Worker Python real
 *    (`processor.py`) escriba WebP reales generados por Pillow y el Cloudflare Worker los lea por S3v4.
 *  - Controles de inyección de fallos bajo `/_test_control` (fallo de KV, fallos 500 en /internal/revoke, stats).
 */
async function startIntegratedEdgeBridge(publicKeyPem, adminSecret) {
  const cache = new MockCloudflareCache();
  const kv = new FaultInjectableKV();
  const b2Objects = new Map(); // key -> { bytes: Buffer, contentType: string, etag: string }
  let b2GetCount = 0;
  let revokeFailuresRemaining = 0;
  let revokeAttempts = 0;
  let nowOffsetMs = 0;

  const env = {
    B2_ENDPOINT: "https://s3.us-east-005.backblazeb2.com",
    B2_REGION: "us-east-005",
    B2_BUCKET: "agentx-storage",
    B2_KEY_ID: "e2e-readonly-kid",
    B2_APP_KEY: "e2e-readonly-secret",
    CDN_VERIFY_PUBLIC_KEY: publicKeyPem,
    CDN_ADMIN_SECRET: adminSecret,
    ALLOWED_ORIGINS: "https://agentxgallery.pages.dev,http://localhost:5173",
    CACHE_TTL_SECONDS: "2592000",
    TOKEN_AUDIENCE: "agentx-media-cdn",
    TOKEN_ISSUER: "agentx-gallery-api",
    REQUIRE_REVOCATIONS_KV: "true",
    REVOCATIONS_KV: kv,
  };

  // Fetcher S3v4 que atiende las lecturas del Worker desde el almacén B2 compartido
  const mockB2Fetcher = async (b2Req) => {
    b2GetCount += 1;
    const u = new URL(b2Req.url);
    const prefix = `/${env.B2_BUCKET}/`;
    const key = u.pathname.startsWith(prefix) ? decodeURIComponent(u.pathname.slice(prefix.length)) : "";
    const obj = b2Objects.get(key);
    if (!obj) {
      return new Response("<Error><Code>NoSuchKey</Code></Error>", {
        status: 404,
        headers: { "Content-Type": "application/xml" },
      });
    }
    return new Response(new Uint8Array(obj.bytes), {
      status: 200,
      headers: {
        "Content-Type": obj.contentType,
        ETag: obj.etag,
      },
    });
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const rawBody = Buffer.concat(chunks);
    const fullUrl = `http://127.0.0.1:${server.address().port}${req.url}`;
    const parsed = new URL(fullUrl);

    // 1) Endpoints auxiliares de test (solo en memoria local)
    if (parsed.pathname.startsWith("/_mock_b2/")) {
      const key = decodeURIComponent(parsed.pathname.slice("/_mock_b2/".length));
      if (req.method === "PUT") {
        const ct = req.headers["content-type"] || "application/octet-stream";
        const etag = `"e2e-${Date.now()}-${rawBody.length}"`;
        b2Objects.set(key, { bytes: rawBody, contentType: ct, etag });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, key, size: rawBody.length }));
        return;
      }
      if (req.method === "GET") {
        const obj = b2Objects.get(key);
        if (!obj) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": obj.contentType });
        res.end(obj.bytes);
        return;
      }
      if (req.method === "HEAD") {
        const obj = b2Objects.get(key);
        res.writeHead(obj ? 200 : 404, obj ? { "Content-Length": String(obj.bytes.length) } : {});
        res.end();
        return;
      }
      if (req.method === "DELETE") {
        b2Objects.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }
    }

    if (parsed.pathname === "/_test_control" && req.method === "POST") {
      const ctrl = JSON.parse(rawBody.toString("utf-8") || "{}");
      if (typeof ctrl.kv_fail === "boolean") kv.failReads = ctrl.kv_fail;
      if (typeof ctrl.revoke_failures === "number") revokeFailuresRemaining = ctrl.revoke_failures;
      if (typeof ctrl.reset_revoke_attempts === "boolean" && ctrl.reset_revoke_attempts) revokeAttempts = 0;
      if (typeof ctrl.now_offset_ms === "number") nowOffsetMs = ctrl.now_offset_ms;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          b2_get_count: b2GetCount,
          revoke_attempts: revokeAttempts,
          cache_size: cache.store.size,
          kv_keys: [...kv.map.keys()],
        })
      );
      return;
    }

    if (parsed.pathname === "/_test_stats" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          b2_get_count: b2GetCount,
          revoke_attempts: revokeAttempts,
          cache_size: cache.store.size,
          kv_snapshot: Object.fromEntries(kv.map.entries()),
        })
      );
      return;
    }

    // 2) Inyección de fallos transitorios o totales sobre /internal/revoke
    if (parsed.pathname === "/internal/revoke" && req.method === "POST") {
      revokeAttempts += 1;
      if (revokeFailuresRemaining > 0) {
        revokeFailuresRemaining -= 1;
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Simulated Cloudflare edge 500" }));
        return;
      }
    }

    // 3) Despacho al Cloudflare Worker REAL (`handleWorkerRequest`)
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) headers.set(k, v.join(", "));
      else if (typeof v === "string") headers.set(k, v);
    }
    const fetchReq = new Request(fullUrl, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : rawBody,
    });
    const workerResp = await handleWorkerRequest(fetchReq, env, undefined, {
      cache,
      fetcher: mockB2Fetcher,
      now: () => new Date(Date.now() + nowOffsetMs),
      emitLogs: false,
    });
    const outHeaders = {};
    workerResp.headers.forEach((v, k) => {
      outHeaders[k] = v;
    });
    res.writeHead(workerResp.status, outHeaders);
    const respBuf = Buffer.from(await workerResp.arrayBuffer());
    res.end(respBuf);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function runPythonE2E(scriptCode, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(PY_BIN, ["-c", scriptCode], {
      cwd: path.join(REPO_ROOT, "backend"),
      env: {
        ...process.env,
        PYTHONPATH: ".",
        SESSION_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf-8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf-8");
    });
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`Python E2E exited with code ${code}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
    });
  });
}

test("E2E Integrado Real (FastAPI + process_image_job + notify_cdn_revocation + Cloudflare Worker HTTP)", async () => {
  // Generar par Ed25519 real en formato PKCS8 DER b64 (Railway) y SPKI PEM (Cloudflare Worker)
  const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", kp.privateKey)).toString("base64");
  const spkiB64 = Buffer.from(await crypto.subtle.exportKey("spki", kp.publicKey)).toString("base64");
  const publicKeyPem = `-----BEGIN PUBLIC KEY-----\n${spkiB64}\n-----END PUBLIC KEY-----`;
  const adminSecret = "e2e-integration-admin-secret-64chars-0123456789abcdef0123456789";

  const bridge = await startIntegratedEdgeBridge(publicKeyPem, adminSecret);
  try {
    const pythonScenario = `
import asyncio
import hashlib
import io
import json
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

import httpx
from fastapi.testclient import TestClient
from PIL import Image

from app.config import get_settings
from app.db import get_db
from app.main import app
from app.security.auth import (
    AuthenticatedUser,
    get_current_authenticated_user,
    get_current_photographer,
    get_optional_authenticated_user,
)
from app.services.cdn_tokens import compute_photo_object_version, notify_cdn_revocation
from app.services.storage import PresignedUpload, StorageService, get_storage
from app.worker.processor import process_image_job
from tests.test_2_0_suite import FakeDB

BASE_URL = ${JSON.stringify(bridge.baseUrl)}
PRIV_KEY_B64 = ${JSON.stringify(pkcs8)}
ADMIN_SECRET = ${JSON.stringify(adminSecret)}


class HttpBackedB2Storage(StorageService):
    """Almacenamiento conectado al puente B2 compartido con el Cloudflare Worker real."""
    def __init__(self, bridge_url: str) -> None:
        self.bridge_url = bridge_url.rstrip("/")

    def _u(self, key: str) -> str:
        return f"{self.bridge_url}/_mock_b2/{quote(key, safe='/')}"

    def presign_put(self, object_key: str, content_type: str, expires_in: int = 900) -> PresignedUpload:
        return PresignedUpload(key=object_key, url=self._u(object_key), headers={"Content-Type": content_type})

    def presign_get(self, object_key: str, expires_in: int = 3600, download_filename: str | None = None) -> str:
        return self._u(object_key)

    def object_exists(self, object_key: str) -> tuple[bool, int | None]:
        r = httpx.head(self._u(object_key), timeout=5.0)
        if r.status_code == 200:
            return True, int(r.headers.get("content-length") or 0)
        return False, None

    def download_bytes(self, object_key: str) -> bytes:
        r = httpx.get(self._u(object_key), timeout=5.0)
        r.raise_for_status()
        return r.content

    def upload_bytes(self, object_key: str, data: bytes, content_type: str) -> None:
        r = httpx.put(self._u(object_key), content=data, headers={"Content-Type": content_type}, timeout=5.0)
        r.raise_for_status()

    def upload_fileobj(self, object_key: str, fileobj, content_type: str) -> None:
        self.upload_bytes(object_key, fileobj.read(), content_type)

    def stream_object(self, object_key: str, chunk_size: int = 1024 * 1024):
        yield self.download_bytes(object_key)

    def delete_keys(self, object_keys: list[str]) -> None:
        for k in object_keys:
            httpx.delete(self._u(k), timeout=5.0)


def make_jpeg(color: tuple[int, int, int]) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (96, 64), color).save(buf, format="JPEG", quality=92)
    return buf.getvalue()


def make_webp(color: tuple[int, int, int]) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (96, 64), color).save(buf, format="WEBP", quality=85)
    return buf.getvalue()


def ctrl(**kwargs) -> dict:
    r = httpx.post(f"{BASE_URL}/_test_control", json=kwargs, timeout=5.0)
    r.raise_for_status()
    return r.json()


def stats() -> dict:
    r = httpx.get(f"{BASE_URL}/_test_stats", timeout=5.0)
    r.raise_for_status()
    return r.json()


# Configurar settings reales hacia el Worker local
settings = get_settings()
settings.cdn_enabled = True
settings.cdn_base_url = BASE_URL
settings.cdn_signing_private_key = PRIV_KEY_B64
settings.cdn_signing_key_id = "k1"
settings.cdn_token_ttl_seconds = 600
settings.cdn_admin_secret = ADMIN_SECRET
settings.b2_endpoint_url = "https://s3.us-east-005.backblazeb2.com"
settings.b2_bucket_name = "agentx-storage"
settings.b2_application_key_id = "e2e-kid"
settings.b2_application_key = "e2e-key"

db = FakeDB()
storage = HttpBackedB2Storage(BASE_URL)

photographer = AuthenticatedUser("tenant-e2e", "foto@studio.test", "Fotografo", "photographer", "active")
visitor = AuthenticatedUser("visitor-e2e", "cliente@mail.test", "Cliente", "visitor", "active")

now = datetime.now(timezone.utc)
gallery_id = "gal-e2e-1"
photo_id = "photo-e2e-1"

orig_key = storage.build_original_key(photographer.user_id, gallery_id, photo_id, ".cr3")
thumb_key = storage.build_thumb_key(photographer.user_id, gallery_id, photo_id)
preview_key = storage.build_preview_key(photographer.user_id, gallery_id, photo_id)

storage.upload_bytes(orig_key, b"FAKE-CANON-CR3-ORIGINAL", "image/x-canon-cr3")
storage.upload_bytes(thumb_key, make_webp((220, 40, 40)), "image/webp")
storage.upload_bytes(preview_key, make_webp((220, 40, 40)), "image/webp")

db.tables["galleries"].append({
    "id": gallery_id,
    "owner_id": photographer.user_id,
    "public_token": "tok-e2e-pub",
    "title": "Sesión E2E",
    "description": "",
    "welcome_message": "Bienvenido",
    "cover_photo_id": photo_id,
    "cover_updated_at": now.isoformat(),
    "status": "pub",
    "access_mode": "free",
    "password_hash": None,
    "expires_at": None,
    "is_revoked": False,
    "download_mode": "all",
    "download_quality": "both",
    "allow_single_download": True,
    "allow_bulk_download": True,
    "allow_favorites": True,
    "token_version": 1,
    "session_ttl_hours": 168,
    "free_access_started_at": now.isoformat(),
    "free_access_ends_at": (now + timedelta(days=30)).isoformat(),
    "access_status": "free_active",
    "subscription_status": "none",
    "created_at": now.isoformat(),
    "updated_at": now.isoformat(),
})

db.tables["photos"].append({
    "id": photo_id,
    "gallery_id": gallery_id,
    "owner_id": photographer.user_id,
    "original_filename": "IMG_0001.CR3",
    "mime_type": "image/x-canon-cr3",
    "size_bytes": 24000000,
    "is_raw": True,
    "raw_format": "CR3",
    "preview_source": "auto",
    "b2_original_key": orig_key,
    "b2_thumb_key": thumb_key,
    "b2_preview_key": preview_key,
    "processing_status": "ready",
    "sort_order": 0,
    "download_allowed": True,
    "deleted_at": None,
    "created_at": now.isoformat(),
    "updated_at": now.isoformat(),
})

app.dependency_overrides[get_db] = lambda: db
app.dependency_overrides[get_storage] = lambda: storage
app.dependency_overrides[get_current_photographer] = lambda: photographer
app.dependency_overrides[get_current_authenticated_user] = lambda: visitor
app.dependency_overrides[get_optional_authenticated_user] = lambda: visitor

client = TestClient(app)

# =====================================================================
# ESCENARIO E2E 1: Flujo completo preview -> caché -> reemplazo -> bloqueo viejo -> nueva preview
# =====================================================================
u1 = client.post("/api/public/galleries/tok-e2e-pub/unlock", json={})
assert u1.status_code == 200, u1.text
v_hdr = {"X-Gallery-Session": u1.json()["session_token"]}

p1 = client.get("/api/public/galleries/tok-e2e-pub/photos", headers=v_hdr)
assert p1.status_code == 200, p1.text
url_v1 = p1.json()["photos"][0]["preview_url"]
assert url_v1 and url_v1.startswith(f"{BASE_URL}/media/{gallery_id}/{photo_id}/preview?t=")

# 1.1 Visitante recibe v1 -> 200 MISS -> 200 HIT -> 304 Not Modified
r1_miss = httpx.get(url_v1, headers={"Origin": "https://agentxgallery.pages.dev"}, timeout=5.0)
assert r1_miss.status_code == 200
assert r1_miss.headers["x-axg-cache"] == "MISS"
assert r1_miss.headers["cache-control"] == "private, no-cache, must-revalidate"
assert r1_miss.headers["referrer-policy"] == "no-referrer"
v1_hash = hashlib.sha256(r1_miss.content).hexdigest()
etag_v1 = r1_miss.headers["etag"]

r1_hit = httpx.get(url_v1, timeout=5.0)
assert r1_hit.status_code == 200 and r1_hit.headers["x-axg-cache"] == "HIT"
assert stats()["b2_get_count"] == 1

r1_304 = httpx.get(url_v1, headers={"If-None-Match": etag_v1}, timeout=5.0)
assert r1_304.status_code == 304 and r1_304.headers["x-axg-cache"] == "HIT"
assert stats()["b2_get_count"] == 1

# 1.2 Fotógrafo reemplaza la preview (presign -> PUT JPEG azul -> complete -> process_image_job real)
pres = client.post(
    f"/api/admin/galleries/{gallery_id}/photos/{photo_id}/preview/presign",
    json={"filename": "lightroom_blue.jpg", "size_bytes": 50000},
)
assert pres.status_code == 200, pres.text
pres_data = pres.json()
blue_jpeg = make_jpeg((20, 90, 230))
put_r = httpx.put(pres_data["upload_url"], content=blue_jpeg, headers=pres_data["headers"], timeout=5.0)
assert put_r.status_code == 200

comp = client.post(
    f"/api/admin/galleries/{gallery_id}/photos/{photo_id}/preview/complete",
    json={"source_key_token": pres_data["source_key_token"]},
)
assert comp.status_code == 200, comp.text

# Mientras está 'pending', el token viejo v1 ya fue invalidado en el Worker
r1_while_pending = httpx.get(url_v1, timeout=5.0)
assert r1_while_pending.status_code == 403, f"Esperado 403 durante pending, recibido {r1_while_pending.status_code}"

# Ejecutar el worker real process_image_job sobre la cola
job = db.tables["processing_jobs"][-1]
asyncio.run(process_image_job(db, storage, job))
assert db.tables["photos"][0]["processing_status"] == "ready"
assert db.tables["processing_jobs"][-1]["status"] == "done"

# 1.3 Visitante intenta reutilizar el token anterior v1 -> BLOQUEADO 403
r1_replay = httpx.get(url_v1, timeout=5.0)
assert r1_replay.status_code == 403, f"Token viejo v1 debió ser 403, fue {r1_replay.status_code}"
assert r1_replay.headers["cache-control"] == "no-store"

# 1.4 Notificación atrasada / fuera de orden (version_ts antiguo) jamás rehabilita v1
late_resp = httpx.post(
    f"{BASE_URL}/internal/revoke",
    headers={"X-AXG-Admin-Secret": ADMIN_SECRET},
    json={
        "gallery_id": gallery_id,
        "tenant_id": photographer.user_id,
        "photo_id": photo_id,
        "revoked": False,
        "current_version": "v1_stale_old",
        "event_ts": 1000,
        "version_ts": 1000,
    },
    timeout=5.0,
)
assert late_resp.status_code == 200 and late_resp.json()["ignored_stale"] is True
assert httpx.get(url_v1, timeout=5.0).status_code == 403

# 1.5 Visitante obtiene token nuevo v2 -> 200 MISS con bytes WebP azules reales -> 200 HIT
p2 = client.get("/api/public/galleries/tok-e2e-pub/photos", headers=v_hdr)
assert p2.status_code == 200
url_v2 = p2.json()["photos"][0]["preview_url"]
assert url_v2 != url_v1

r2_miss = httpx.get(url_v2, timeout=5.0)
assert r2_miss.status_code == 200 and r2_miss.headers["x-axg-cache"] == "MISS"
v2_hash = hashlib.sha256(r2_miss.content).hexdigest()
assert v2_hash != v1_hash, "La nueva preview debe entregar bytes WebP diferentes a la versión anterior"

r2_hit = httpx.get(url_v2, timeout=5.0)
assert r2_hit.status_code == 200 and r2_hit.headers["x-axg-cache"] == "HIT"

# =====================================================================
# ESCENARIO E2E 2: Papelera y restauración de fotografía (token viejo sigue bloqueado)
# =====================================================================
del_r = client.delete(f"/api/admin/galleries/{gallery_id}/photos/{photo_id}")
assert del_r.status_code == 204
assert httpx.get(url_v2, timeout=5.0).status_code == 403, "Foto en papelera debe devolver 403"

rest_r = client.post(f"/api/admin/galleries/{gallery_id}/photos/{photo_id}/restore")
assert rest_r.status_code == 200

# Incluso tras restaurar, el token previo (url_v2) SIGUE bloqueado (403)
assert httpx.get(url_v2, timeout=5.0).status_code == 403, "Restaurar foto jamás debe reactivar tokens anteriores"

# Nuevo token tras restaurar -> 200
p3 = client.get("/api/public/galleries/tok-e2e-pub/photos", headers=v_hdr)
url_v3 = p3.json()["photos"][0]["preview_url"]
r3 = httpx.get(url_v3, timeout=5.0)
assert r3.status_code == 200

# =====================================================================
# ESCENARIO E2E 3: Revocación y reactivación de galería (tokens antiguos siguen 403)
# =====================================================================
rev_g = client.patch(f"/api/admin/galleries/{gallery_id}", json={"is_revoked": True})
assert rev_g.status_code == 200
assert httpx.get(url_v3, timeout=5.0).status_code == 403, "Galería revocada debe devolver 403"

unrev_g = client.patch(f"/api/admin/galleries/{gallery_id}", json={"is_revoked": False})
assert unrev_g.status_code == 200
# Token antiguo tv=1 SIGUE bloqueado 403 incluso tras reactivar la galería
assert httpx.get(url_v3, timeout=5.0).status_code == 403, "Reactivar galería jamás debe reactivar tokens anteriores"

# Nuevo unlock + nuevo token (tv=2) -> 200
u2 = client.post("/api/public/galleries/tok-e2e-pub/unlock", json={})
assert u2.status_code == 200
v_hdr2 = {"X-Gallery-Session": u2.json()["session_token"]}
p4 = client.get("/api/public/galleries/tok-e2e-pub/photos", headers=v_hdr2)
url_v4 = p4.json()["photos"][0]["preview_url"]
assert httpx.get(url_v4, timeout=5.0).status_code == 200

# =====================================================================
# ESCENARIO E2E 4: Fallos de notificación (reintento automático + fallo total + resync)
# =====================================================================
# 4A) 2 fallos HTTP 500 transitorios -> notify_cdn_revocation reintenta y triunfa en intento 3
ctrl(revoke_failures=2, reset_revoke_attempts=True)
ok_retry = asyncio.run(
    notify_cdn_revocation(
        gallery_id=gallery_id,
        tenant_id=photographer.user_id,
        photo_id=photo_id,
        revoked=False,
        current_version="v_after_retry",
        retry_base_seconds=0.01,
    )
)
assert ok_retry is True
assert stats()["revoke_attempts"] == 3, f"Esperados 3 intentos, hubo {stats()['revoke_attempts']}"
assert httpx.get(url_v4, timeout=5.0).status_code == 403

# 4B) Caída total de comunicación Railway -> Cloudflare (3/3 HTTP 500)
# Sincronizamos primero a la versión vigente de Supabase para emitir url_v5
cur_ver = compute_photo_object_version(db.tables["photos"][0])
asyncio.run(
    notify_cdn_revocation(
        gallery_id=gallery_id,
        tenant_id=photographer.user_id,
        photo_id=photo_id,
        revoked=False,
        current_version=cur_ver,
        retry_base_seconds=0.01,
    )
)
url_v5 = client.get("/api/public/galleries/tok-e2e-pub/photos", headers=v_hdr2).json()["photos"][0]["preview_url"]
assert httpx.get(url_v5, timeout=5.0).status_code == 200

ctrl(revoke_failures=5, reset_revoke_attempts=True)
ok_down = asyncio.run(
    notify_cdn_revocation(
        gallery_id=gallery_id,
        tenant_id=photographer.user_id,
        photo_id=photo_id,
        revoked=True,
        retry_base_seconds=0.01,
    )
)
assert ok_down is False
assert stats()["revoke_attempts"] == 3
# Mientras persista el fallo sin resync, url_v5 sigue pasando hasta exp (ventana honesta <= 600s)
assert httpx.get(url_v5, timeout=5.0).status_code == 200
# Al avanzar el reloj más allá de exp (601s), incluso sin notificación el Worker bloquea 401
ctrl(now_offset_ms=650_000)
assert httpx.get(url_v5, timeout=5.0).status_code == 401
ctrl(now_offset_ms=0, revoke_failures=0)
# Al recuperarse la red, la resincronización idempotente bloquea inmediatamente con 403
ok_resync = asyncio.run(
    notify_cdn_revocation(
        gallery_id=gallery_id,
        tenant_id=photographer.user_id,
        photo_id=photo_id,
        revoked=True,
        retry_base_seconds=0.01,
    )
)
assert ok_resync is True
assert httpx.get(url_v5, timeout=5.0).status_code == 403

# =====================================================================
# ESCENARIO E2E 5: Caída de Cloudflare KV -> FAIL-CLOSED 503 (jamás entrega caché caliente)
# =====================================================================
# Restaurar foto y calentar caché con nuevo token
client.delete(f"/api/admin/galleries/{gallery_id}/photos/{photo_id}")
client.post(f"/api/admin/galleries/{gallery_id}/photos/{photo_id}/restore")
url_v6 = client.get("/api/public/galleries/tok-e2e-pub/photos", headers=v_hdr2).json()["photos"][0]["preview_url"]
warm = httpx.get(url_v6, timeout=5.0)
assert warm.status_code == 200
warm_hit = httpx.get(url_v6, timeout=5.0)
assert warm_hit.status_code == 200 and warm_hit.headers["x-axg-cache"] == "HIT"

# Simular caída de KV -> 503 BYPASS no-store (jamás entrega la imagen cacheada)
ctrl(kv_fail=True)
kv_down = httpx.get(url_v6, timeout=5.0)
assert kv_down.status_code == 503, f"Caída de KV debe producir 503, produjo {kv_down.status_code}"
assert kv_down.headers["x-axg-cache"] == "BYPASS"
assert kv_down.headers["cache-control"] == "no-store"

# Recuperar KV -> vuelve a 200 HIT
ctrl(kv_fail=False)
kv_up = httpx.get(url_v6, timeout=5.0)
assert kv_up.status_code == 200 and kv_up.headers["x-axg-cache"] == "HIT"

# =====================================================================
# ESCENARIO E2E 6: Eliminación múltiple (bulk-trash) y restauración múltiple (bulk-restore) con CDN real
# =====================================================================
# Añadir una segunda foto en la misma galería para probar lote real
photo2_id = "photo-e2e-2"
orig2_key = storage.build_original_key(photographer.user_id, gallery_id, photo2_id, ".jpg")
thumb2_key = storage.build_thumb_key(photographer.user_id, gallery_id, photo2_id)
preview2_key = storage.build_preview_key(photographer.user_id, gallery_id, photo2_id)
storage.upload_bytes(orig2_key, make_jpeg((50, 180, 90)), "image/jpeg")
storage.upload_bytes(thumb2_key, make_webp((50, 180, 90)), "image/webp")
storage.upload_bytes(preview2_key, make_webp((50, 180, 90)), "image/webp")
db.tables["photos"].append({
    "id": photo2_id,
    "gallery_id": gallery_id,
    "owner_id": photographer.user_id,
    "original_filename": "IMG_0002.JPG",
    "mime_type": "image/jpeg",
    "size_bytes": 4_200_000,
    "is_raw": False,
    "raw_format": None,
    "preview_source": "auto",
    "b2_original_key": orig2_key,
    "b2_thumb_key": thumb2_key,
    "b2_preview_key": preview2_key,
    "processing_status": "ready",
    "sort_order": 1,
    "download_allowed": True,
    "deleted_at": None,
    "created_at": now.isoformat(),
    "updated_at": now.isoformat(),
})

# Calentar caché CDN para ambas fotos
pub_both = client.get("/api/public/galleries/tok-e2e-pub/photos", headers=v_hdr2).json()["photos"]
assert len(pub_both) == 2
old_urls = {p["id"]: p["preview_url"] for p in pub_both}
for u in old_urls.values():
    assert httpx.get(u, timeout=5.0).status_code == 200
    assert httpx.get(u, timeout=5.0).headers["x-axg-cache"] == "HIT"

# Mover ambas a papelera en lote -> ambas revocadas en CDN (403), excluidas de galería pública, originales intactos en B2
bt_resp = client.post(
    f"/api/admin/galleries/{gallery_id}/photos/bulk-trash",
    json={"photo_ids": [photo_id, photo2_id]},
)
assert bt_resp.status_code == 200 and bt_resp.json()["trashed_count"] == 2
assert len(client.get("/api/public/galleries/tok-e2e-pub/photos", headers=v_hdr2).json()["photos"]) == 0
for u in old_urls.values():
    r_blocked = httpx.get(u, timeout=5.0)
    assert r_blocked.status_code == 403 and r_blocked.headers["x-axg-cache"] == "BYPASS"
assert storage.object_exists(orig_key)[0] is True
assert storage.object_exists(orig2_key)[0] is True

# Restaurar ambas en lote -> tokens antiguos SIGUEN 403, nuevos tokens devuelven 200
br_resp = client.post(
    f"/api/admin/galleries/{gallery_id}/photos/bulk-restore",
    json={"photo_ids": [photo_id, photo2_id]},
)
assert br_resp.status_code == 200 and br_resp.json()["restored_count"] == 2
for u in old_urls.values():
    assert httpx.get(u, timeout=5.0).status_code == 403, "bulk-restore jamás debe reactivar tokens anteriores"

pub_restored = client.get("/api/public/galleries/tok-e2e-pub/photos", headers=v_hdr2).json()["photos"]
assert len(pub_restored) == 2
for p in pub_restored:
    assert p["preview_url"] != old_urls[p["id"]]
    assert httpx.get(p["preview_url"], timeout=5.0).status_code == 200

print("E2E_INTEGRATION_ALL_SCENARIOS_PASSED")
`;
    const { stdout } = await runPythonE2E(pythonScenario);
    assert.ok(stdout.includes("E2E_INTEGRATION_ALL_SCENARIOS_PASSED"), stdout);
  } finally {
    await bridge.close();
  }
});
