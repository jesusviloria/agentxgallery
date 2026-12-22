"""
Suite integral de pruebas AGENTX GALLERY 2.0:
- Seguridad de cabeceras HTTP y bloqueo de anónimos en favoritos y descargas
- Control de roles (visitor vs photographer vs superadmin) y aislamiento multi-tenant (anti-IDOR)
- Permisos de descarga (anónimo, registrado autorizado, revocado, bloqueado, galería desactivada)
- PWA: manifest dinámico por galería e iconos cuadrados derivados de portada / icono neutro sin portada
- Modelo comercial: 30 días gratuitos desde creación del enlace, vencimiento sin borrar archivos,
  webhooks verificados (Wompi SHA256, Mercado Pago HMAC-SHA256, Sandbox HMAC-SHA256),
  rechazo de firmas inválidas, pagos rechazados e idempotencia anti-cobros duplicados.
"""
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import io
import json
from typing import Any

from fastapi.testclient import TestClient
from PIL import Image

from app.config import Settings
from app.db import get_db
from app.main import app
from app.security.auth import (
    AuthenticatedUser,
    get_current_authenticated_user,
    get_current_photographer,
    get_current_superadmin,
    get_optional_authenticated_user,
)
from app.security.sessions import set_gallery_session_cookie
from app.services.payments import (
    MercadoPagoProvider,
    SandboxProvider,
    WompiProvider,
    evaluate_commercial_state,
)
from app.services.pwa_icons import build_default_gallery_icon, render_square_icon_from_image
from app.services.storage import get_storage


class FakeDB:
    """Base de datos en memoria determinista para probar multi-tenant, permisos y webhooks sin tocar Supabase."""

    def __init__(self) -> None:
        self.tables: dict[str, list[dict[str, Any]]] = {
            "user_profiles": [],
            "galleries": [],
            "photos": [],
            "visitor_sessions": [],
            "gallery_visitors": [],
            "favorites": [],
            "gallery_events": [],
            "processing_jobs": [],
            "download_jobs": [],
            "gallery_subscriptions": [],
            "payment_transactions": [],
        }
        self._id_seq = 1

    def _match(self, row: dict[str, Any], filters: dict[str, str] | None) -> bool:
        if not filters:
            return True
        for col, expr in filters.items():
            val = row.get(col)
            if expr == "is.null":
                if val is not None:
                    return False
            elif expr == "not.is.null":
                if val is None:
                    return False
            elif expr.startswith("eq."):
                target = expr[3:]
                if isinstance(val, bool):
                    if str(val).lower() != target.lower():
                        return False
                elif str(val) != target:
                    return False
            elif expr.startswith("in.(") and expr.endswith(")"):
                allowed = {x.strip() for x in expr[4:-1].split(",") if x.strip()}
                if str(val) not in allowed:
                    return False
        return True

    async def select(self, table: str, *, columns: str = "*", filters=None, order=None, limit=None, single=False):
        rows = [dict(r) for r in self.tables.get(table, []) if self._match(r, filters)]
        if limit is not None:
            rows = rows[:limit]
        if single:
            return rows[0] if rows else None
        return rows

    async def count(self, table: str, *, filters=None) -> int:
        return sum(1 for r in self.tables.get(table, []) if self._match(r, filters))

    async def insert(self, table: str, payload, *, upsert=False, on_conflict=None, single=False):
        items = payload if isinstance(payload, list) else [payload]
        inserted = []
        for item in items:
            row = dict(item)
            row.setdefault("id", f"row-{self._id_seq}")
            row.setdefault("created_at", datetime.now(timezone.utc).isoformat())
            row.setdefault("updated_at", datetime.now(timezone.utc).isoformat())
            self._id_seq += 1
            self.tables.setdefault(table, []).append(row)
            inserted.append(row)
        return inserted[0] if single else inserted

    async def update(self, table: str, payload: dict[str, Any], *, filters: dict[str, str], single=False):
        updated = []
        for r in self.tables.get(table, []):
            if self._match(r, filters):
                r.update(payload)
                updated.append(dict(r))
        if single:
            return updated[0] if updated else None
        return updated

    async def delete(self, table: str, *, filters: dict[str, str], returning=False):
        kept = []
        removed = []
        for r in self.tables.get(table, []):
            if self._match(r, filters):
                removed.append(r)
            else:
                kept.append(r)
        self.tables[table] = kept
        return removed if returning else None


class FakeStorage:
    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}

    def presign_get(self, key: str, ttl_seconds: int, *, download_filename: str | None = None) -> str:
        return f"https://signed.example.test/{key}?ttl={ttl_seconds}&dl={download_filename or ''}"

    def object_exists(self, key: str) -> tuple[bool, int | None]:
        data = self.objects.get(key)
        return (True, len(data)) if data is not None else (False, None)

    def download_bytes(self, key: str) -> bytes:
        return self.objects[key]

    def upload_bytes(self, key: str, data: bytes, content_type: str) -> None:
        self.objects[key] = data

    def delete_keys(self, keys: list[str]) -> None:
        for k in keys:
            self.objects.pop(k, None)


def test_commercial_30_day_lifecycle_and_file_preservation() -> None:
    created = datetime(2026, 1, 1, 12, 0, tzinfo=timezone.utc)
    gallery = {
        "created_at": created.isoformat(),
        "free_access_started_at": created.isoformat(),
        "free_access_ends_at": (created + timedelta(days=30)).isoformat(),
        "access_status": "free_active",
        "subscription_status": "none",
    }

    # Día 1: activo con aviso de 30 días gratuitos
    day1 = evaluate_commercial_state(gallery, now=created + timedelta(days=1))
    assert day1.access_status == "free_active"
    assert day1.days_remaining == 29
    assert day1.is_blocked is False
    assert day1.visitor_notice and "30 días" in day1.visitor_notice

    # Día 27: aviso próximo a vencer
    day27 = evaluate_commercial_state(gallery, now=created + timedelta(days=27))
    assert day27.is_expiring_soon is True
    assert day27.days_remaining == 3
    assert day27.is_blocked is False

    # Día 31: vencido -> acceso bloqueado con mensaje claro, sin eliminar archivos
    day31 = evaluate_commercial_state(gallery, now=created + timedelta(days=31))
    assert day31.access_status == "expired"
    assert day31.is_blocked is True
    assert day31.blocked_message and "10,000 COP" in day31.blocked_message

    # Con suscripción activa vigente -> acceso habilitado
    gallery["subscription_status"] = "active"
    gallery["next_billing_date"] = (created + timedelta(days=60)).isoformat()
    active_sub = evaluate_commercial_state(gallery, now=created + timedelta(days=35))
    assert active_sub.access_status == "subscription_active"
    assert active_sub.is_blocked is False


def test_pwa_icon_generation_cover_and_fallback() -> None:
    # Sin portada manual -> icono neutro oficial
    neutral_192 = build_default_gallery_icon(192)
    img_neutral = Image.open(io.BytesIO(neutral_192))
    assert img_neutral.size == (192, 192)
    assert img_neutral.format == "PNG"

    # Con portada manual -> icono cuadrado 180x180 / 512x512 derivado de la portada
    src = Image.new("RGB", (1600, 900), color=(210, 80, 60))
    buf = io.BytesIO()
    src.save(buf, format="JPEG")
    for sz in (180, 192, 512):
        icon_bytes = render_square_icon_from_image(buf.getvalue(), sz)
        im = Image.open(io.BytesIO(icon_bytes))
        assert im.size == (sz, sz)
        assert im.format == "PNG"


def test_wompi_mercadopago_and_sandbox_webhook_signatures() -> None:
    cfg = Settings(
        _env_file=None,
        session_secret="a" * 64,
        wompi_events_secret="wompi_secret_test",
        mercadopago_webhook_secret="mp_secret_test",
    )

    # 1) Wompi SHA256
    wompi = WompiProvider(cfg)
    w_payload = {
        "event": "transaction.updated",
        "timestamp": 1700000000,
        "gallery_id": "gal-1",
        "data": {
            "transaction": {
                "id": "wtx-123",
                "status": "APPROVED",
                "amount_in_cents": 1000000,
                "currency": "COP",
            }
        },
        "signature": {
            "properties": ["transaction.id", "transaction.status", "transaction.amount_in_cents"],
            "checksum": hashlib.sha256(b"wtx-123APPROVED10000001700000000wompi_secret_test").hexdigest(),
        },
    }
    ev = wompi.verify_and_parse_webhook(raw_body=b"{}", payload=w_payload, headers={})
    assert ev.status == "approved" and ev.amount_cop == 10000 and ev.provider_transaction_id == "wtx-123"

    # Firma Wompi alterada -> rechazada
    w_payload["signature"]["checksum"] = "0" * 64
    try:
        wompi.verify_and_parse_webhook(raw_body=b"{}", payload=w_payload, headers={})
        raise AssertionError("Debió rechazar firma Wompi inválida")
    except PermissionError:
        pass

    # 2) Mercado Pago HMAC-SHA256
    mp = MercadoPagoProvider(cfg)
    manifest = "id:mp-999;request-id:req-1;ts:1700000000;"
    v1 = hmac.new(b"mp_secret_test", manifest.encode(), hashlib.sha256).hexdigest()
    mp_ev = mp.verify_and_parse_webhook(
        raw_body=b"{}",
        payload={"data": {"id": "mp-999"}, "gallery_id": "gal-1", "status": "approved", "amount_cop": 10000},
        headers={"x-signature": f"ts=1700000000,v1={v1}", "x-request-id": "req-1"},
    )
    assert mp_ev.status == "approved" and mp_ev.provider_transaction_id == "mp-999"

    # 3) Sandbox HMAC-SHA256
    sbx = SandboxProvider(cfg)
    raw = json.dumps({"transaction_id": "sbx-1", "gallery_id": "gal-1", "status": "approved", "amount_cop": 10000}).encode()
    sig = sbx.sign_sandbox_body(raw)
    sbx_ev = sbx.verify_and_parse_webhook(raw_body=raw, payload=json.loads(raw), headers={"x-agentx-signature": sig})
    assert sbx_ev.status == "approved"


def test_multitenant_permissions_downloads_pwa_and_webhooks_end_to_end() -> None:
    db = FakeDB()
    storage = FakeStorage()
    now = datetime.now(timezone.utc)

    # Sembrar 2 fotógrafos (A y B), 1 visitante y 1 superadmin
    photog_a = AuthenticatedUser("photog-a", "a@studio.test", "Foto A", "photographer", "active")
    photog_b = AuthenticatedUser("photog-b", "b@studio.test", "Foto B", "photographer", "active")
    visitor_u = AuthenticatedUser("visitor-1", "cliente@mail.test", "Cliente 1", "visitor", "active")
    super_u = AuthenticatedUser("super-1", "root@agentx.test", "Superadmin", "superadmin", "active")

    db.tables["user_profiles"].extend(
        [
            {"id": photog_a.user_id, "role": "photographer", "full_name": "Foto A", "email": "a@studio.test", "account_status": "active", "storage_quota_bytes": 10**9, "created_at": now.isoformat()},
            {"id": photog_b.user_id, "role": "photographer", "full_name": "Foto B", "email": "b@studio.test", "account_status": "active", "storage_quota_bytes": 10**9, "created_at": now.isoformat()},
            {"id": visitor_u.user_id, "role": "visitor", "full_name": "Cliente 1", "email": "cliente@mail.test", "account_status": "active", "storage_quota_bytes": 10**9, "created_at": now.isoformat()},
        ]
    )

    gal_a = {
        "id": "gal-a",
        "owner_id": "photog-a",
        "public_token": "tok-gal-a",
        "title": "Boda Ana",
        "description": "Sesión exterior",
        "welcome_message": "Bienvenidos",
        "cover_photo_id": "photo-a1",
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
    }
    db.tables["galleries"].append(gal_a)
    db.tables["photos"].append(
        {
            "id": "photo-a1",
            "gallery_id": "gal-a",
            "owner_id": "photog-a",
            "original_filename": "IMG_0001.CR3",
            "mime_type": "image/x-canon-cr3",
            "size_bytes": 25_000_000,
            "is_raw": True,
            "raw_format": "CR3",
            "preview_source": "auto",
            "b2_original_key": "tenants/photog-a/galleries/gal-a/originals/photo-a1.cr3",
            "b2_preview_key": "tenants/photog-a/galleries/gal-a/previews/photo-a1.webp",
            "b2_thumb_key": "tenants/photog-a/galleries/gal-a/thumbs/photo-a1.webp",
            "processing_status": "ready",
            "sort_order": 0,
            "download_allowed": True,
            "deleted_at": None,
            "created_at": now.isoformat(),
        }
    )
    # Cargar una imagen preview real en FakeStorage para probar el icono PWA derivado de portada
    img = Image.new("RGB", (800, 600), color=(40, 120, 200))
    buf = io.BytesIO()
    img.save(buf, format="WEBP")
    storage.objects["tenants/photog-a/galleries/gal-a/previews/photo-a1.webp"] = buf.getvalue()

    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_storage] = lambda: storage

    try:
        client = TestClient(app)

        # 1) Seguridad de cabeceras HTTP
        h = client.get("/api/health")
        assert h.status_code == 200
        assert h.headers.get("x-content-type-options") == "nosniff"
        assert h.headers.get("x-frame-options") == "DENY"

        # 2) PWA manifest dinámico e icono PNG derivado de la portada
        man = client.get("/api/public/galleries/tok-gal-a/manifest.webmanifest")
        assert man.status_code == 200
        mjson = man.json()
        assert mjson["name"] == "Boda Ana"
        assert mjson["start_url"] == "/g/tok-gal-a"
        assert mjson["scope"] == "/g/tok-gal-a"

        icon = client.get("/api/public/galleries/tok-gal-a/pwa-icon/180.png")
        assert icon.status_code == 200 and icon.headers["content-type"] == "image/png"
        assert Image.open(io.BytesIO(icon.content)).size == (180, 180)

        # 3) Aislamiento multi-tenant: Fotógrafo B NO puede leer ni editar ningún recurso de Fotógrafo A
        app.dependency_overrides[get_current_photographer] = lambda: photog_b
        assert client.get("/api/admin/galleries/gal-a").status_code == 404
        assert client.patch("/api/admin/galleries/gal-a", json={"title": "Hack"}).status_code == 404
        assert client.get("/api/admin/galleries/gal-a/visitors").status_code == 404
        assert client.get("/api/admin/galleries/gal-a/favorites").status_code == 404
        assert client.get("/api/admin/galleries/gal-a/trash").status_code == 404
        assert client.get("/api/billing/galleries/gal-a").status_code == 404
        assert client.post(
            "/api/admin/galleries/gal-a/photos/presign",
            json={"filename": "hack.jpg", "mime_type": "image/jpeg", "size_bytes": 1000},
        ).status_code == 404

        # Fotógrafo A sí puede acceder a su galería y se respeta su cuota de almacenamiento
        app.dependency_overrides[get_current_photographer] = lambda: photog_a
        assert client.get("/api/admin/galleries/gal-a").status_code == 200
        # Cuota excedida -> 413
        db.tables["user_profiles"][0]["storage_quota_bytes"] = 25_000_000
        quota_res = client.post(
            "/api/admin/galleries/gal-a/photos/presign",
            json={"filename": "overquota.jpg", "mime_type": "image/jpeg", "size_bytes": 1024},
        )
        assert quota_res.status_code == 413
        db.tables["user_profiles"][0]["storage_quota_bytes"] = 10**9

        # 4) Visitante anónimo puede desbloquear y VER fotos, pero NO puede dar Me gusta ni descargar
        app.dependency_overrides[get_optional_authenticated_user] = lambda: None
        unlock_anon = client.post("/api/public/galleries/tok-gal-a/unlock", json={})
        assert unlock_anon.status_code == 200
        photos_anon = client.get("/api/public/galleries/tok-gal-a/photos")
        assert photos_anon.status_code == 200
        assert photos_anon.json()["visitor_authenticated"] is False

        # Sin cuenta -> 401 en favoritos y descargas
        assert client.post("/api/public/galleries/tok-gal-a/favorites/photo-a1").status_code == 401
        assert client.post("/api/public/galleries/tok-gal-a/downloads/single", json={"photo_id": "photo-a1", "quality": "orig"}).status_code == 401
        assert client.post("/api/public/galleries/tok-gal-a/downloads/bulk", json={"quality": "orig"}).status_code == 401

        # 5) Visitante registrado puede dar Me gusta (sin duplicados) y descargar original firmado
        app.dependency_overrides[get_optional_authenticated_user] = lambda: visitor_u
        app.dependency_overrides[get_current_authenticated_user] = lambda: visitor_u

        assert client.post("/api/public/galleries/tok-gal-a/favorites/photo-a1").status_code == 204
        assert client.post("/api/public/galleries/tok-gal-a/favorites/photo-a1").status_code == 204
        assert len(db.tables["favorites"]) == 1  # sin duplicados

        dl_ok = client.post(
            "/api/public/galleries/tok-gal-a/downloads/single",
            json={"photo_id": "photo-a1", "quality": "orig"},
        )
        assert dl_ok.status_code == 200
        assert "IMG_0001.CR3" in dl_ok.json()["filename"]

        # 6) Fotógrafo revoca descargas al visitante -> 403 en descarga
        rev = client.patch(
            f"/api/admin/galleries/gal-a/visitors/{visitor_u.user_id}",
            json={"download_revoked": True},
        )
        assert rev.status_code == 200
        dl_revoked = client.post(
            "/api/public/galleries/tok-gal-a/downloads/single",
            json={"photo_id": "photo-a1", "quality": "orig"},
        )
        assert dl_revoked.status_code == 403

        # 7) Fotógrafo bloquea visitante -> 403 incluso al consultar fotos
        blk = client.patch(
            f"/api/admin/galleries/gal-a/visitors/{visitor_u.user_id}",
            json={"is_blocked": True},
        )
        assert blk.status_code == 200
        assert client.get("/api/public/galleries/tok-gal-a/photos").status_code == 403

        # 8) Superadmin puede ver overview global
        app.dependency_overrides[get_current_superadmin] = lambda: super_u
        ov = client.get("/api/superadmin/overview")
        assert ov.status_code == 200
        assert ov.json()["total_photographers"] == 2
        assert ov.json()["total_visitors"] == 1

        # 9) Webhook de pago sandbox: rechaza firma inválida, aprueba con firma válida e idempotente (sin cobros duplicados)
        sub_res = client.post("/api/billing/galleries/gal-a/subscribe", json={"provider": "sandbox"})
        assert sub_res.status_code == 200
        sub_id = sub_res.json()["subscription_id"]
        assert sub_res.json()["status"] == "pending"  # nunca auto-aprobado

        wh_body = json.dumps(
            {
                "transaction_id": "tx-unique-001",
                "gallery_id": "gal-a",
                "subscription_id": sub_id,
                "status": "approved",
                "amount_cop": 10000,
            }
        ).encode("utf-8")

        # Firma inválida -> 401
        bad_wh = client.post(
            "/api/billing/webhooks/sandbox",
            content=wh_body,
            headers={"Content-Type": "application/json", "X-AgentX-Signature": "bad"},
        )
        assert bad_wh.status_code == 401

        # Firma válida -> 200 y activa suscripción
        from app.config import get_settings
        sig = SandboxProvider(get_settings()).sign_sandbox_body(wh_body)
        good_wh = client.post(
            "/api/billing/webhooks/sandbox",
            content=wh_body,
            headers={"Content-Type": "application/json", "X-AgentX-Signature": sig},
        )
        assert good_wh.status_code == 200
        assert good_wh.json()["duplicate"] is False
        assert gal_a["access_status"] == "subscription_active"
        assert gal_a["subscription_status"] == "active"

        # Mismo webhook repetido -> idempotente (duplicate=True, sin cobro duplicado)
        dup_wh = client.post(
            "/api/billing/webhooks/sandbox",
            content=wh_body,
            headers={"Content-Type": "application/json", "X-AgentX-Signature": sig},
        )
        assert dup_wh.status_code == 200
        assert dup_wh.json()["duplicate"] is True
        assert len(db.tables["payment_transactions"]) == 1

        # Webhook con monto menor a $10.000 COP (manipulación de monto) -> marcado error, NO activa
        underpay_body = json.dumps(
            {
                "transaction_id": "tx-underpay-002",
                "gallery_id": "gal-a",
                "subscription_id": sub_id,
                "status": "approved",
                "amount_cop": 100,
            }
        ).encode("utf-8")
        underpay_sig = SandboxProvider(get_settings()).sign_sandbox_body(underpay_body)
        underpay_wh = client.post(
            "/api/billing/webhooks/sandbox",
            content=underpay_body,
            headers={"Content-Type": "application/json", "X-AgentX-Signature": underpay_sig},
        )
        assert underpay_wh.status_code == 200
        assert underpay_wh.json()["status"] == "error"
        assert gal_a["subscription_status"] == "past_due"

        # Cancelación conserva todas las fotografías originales intactas
        canc = client.post("/api/billing/galleries/gal-a/cancel")
        assert canc.status_code == 200
        assert len(db.tables["photos"]) == 1
        assert db.tables["photos"][0]["id"] == "photo-a1"

    finally:
        app.dependency_overrides.clear()


def test_cross_site_gallery_session_thumbnails_abort_and_icons() -> None:
    from app.security.passwords import hash_password
    from app.services.galleries import sign_photo_urls

    # 1) Validación de COOKIE_SAMESITE seguro
    assert Settings(_env_file=None, cookie_secure=True, cookie_samesite="none").effective_cookie_samesite == "none"
    assert Settings(_env_file=None, cookie_secure=False, cookie_samesite="none").effective_cookie_samesite == "lax"

    # 2) sign_photo_urls NO debe firmar b2_original_key cuando status es 'uploading' o 'failed'
    storage = FakeStorage()
    uploading_photo = {
        "id": "p-up",
        "mime_type": "image/jpeg",
        "is_raw": False,
        "processing_status": "uploading",
        "b2_original_key": "tenants/a/galleries/g/originals/p-up.jpg",
        "b2_preview_key": None,
        "b2_thumb_key": None,
    }
    tu, pu = sign_photo_urls(storage, uploading_photo, allow_original_fallback_for_display=True)
    assert tu is None and pu is None

    # 3) Flujo cross-site sin cookies (Safari iOS ITP / pages.dev -> up.railway.app) usando X-Gallery-Session
    db = FakeDB()
    now = datetime.now(timezone.utc)
    photog_a = AuthenticatedUser("photog-a", "a@studio.test", "Foto A", "photographer", "active")
    gal_1 = {
        "id": "gal-pass-1",
        "owner_id": "photog-a",
        "public_token": "tok-pass-1",
        "title": "Sesión Cliente 1",
        "description": "",
        "welcome_message": "Hola",
        "cover_photo_id": None,
        "cover_updated_at": now.isoformat(),
        "status": "pub",
        "access_mode": "pass",
        "password_hash": hash_password("clave1234"),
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
    }
    gal_2 = {
        **gal_1,
        "id": "gal-pass-2",
        "public_token": "tok-pass-2",
        "title": "Sesión Cliente 2",
    }
    db.tables["galleries"].extend([gal_1, gal_2])
    db.tables["photos"].extend(
        [
            {
                "id": "p-ready-1",
                "gallery_id": "gal-pass-1",
                "owner_id": "photog-a",
                "original_filename": "foto1.jpg",
                "mime_type": "image/jpeg",
                "size_bytes": 12000,
                "is_raw": False,
                "raw_format": None,
                "preview_source": "auto",
                "b2_original_key": "tenants/photog-a/galleries/gal-pass-1/originals/p-ready-1.jpg",
                "b2_preview_key": "tenants/photog-a/galleries/gal-pass-1/previews/p-ready-1.webp",
                "b2_thumb_key": "tenants/photog-a/galleries/gal-pass-1/thumbs/p-ready-1.webp",
                "processing_status": "ready",
                "sort_order": 0,
                "download_allowed": True,
                "deleted_at": None,
                "created_at": now.isoformat(),
            },
            {
                "id": "p-orphan-upload",
                "gallery_id": "gal-pass-1",
                "owner_id": "photog-a",
                "original_filename": "fallida.jpg",
                "mime_type": "image/jpeg",
                "size_bytes": 15000,
                "is_raw": False,
                "raw_format": None,
                "preview_source": "auto",
                "b2_original_key": "tenants/photog-a/galleries/gal-pass-1/originals/p-orphan-upload.jpg",
                "b2_preview_key": None,
                "b2_thumb_key": None,
                "processing_status": "uploading",
                "sort_order": 1,
                "download_allowed": True,
                "deleted_at": None,
                "created_at": now.isoformat(),
            },
        ]
    )
    storage.objects["tenants/photog-a/galleries/gal-pass-1/originals/p-ready-1.jpg"] = b"ok"

    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_storage] = lambda: storage
    app.dependency_overrides[get_optional_authenticated_user] = lambda: None
    app.dependency_overrides[get_current_photographer] = lambda: photog_a

    try:
        client = TestClient(app)

        # Contraseña incorrecta -> 401
        bad = client.post("/api/public/galleries/tok-pass-1/unlock", json={"password": "wrong"})
        assert bad.status_code == 401

        # Contraseña correcta -> 200 con session_token firmado
        ok = client.post("/api/public/galleries/tok-pass-1/unlock", json={"password": "clave1234"})
        assert ok.status_code == 200
        tok = ok.json().get("session_token")
        assert tok and len(tok) > 20

        # Simula Safari iOS bloqueando cookies de terceros (limpia jar de cookies)
        client.cookies.clear()

        # Sin cookie ni cabecera -> 401
        assert client.get("/api/public/galleries/tok-pass-1/photos").status_code == 401

        # Con cabecera X-Gallery-Session (sin cookie) -> 200 y landing.unlocked=True
        hdr = {"X-Gallery-Session": tok}
        land = client.get("/api/public/galleries/tok-pass-1", headers=hdr)
        assert land.status_code == 200 and land.json()["unlocked"] is True

        photos_res = client.get("/api/public/galleries/tok-pass-1/photos", headers=hdr)
        assert photos_res.status_code == 200
        assert len(photos_res.json()["photos"]) == 1  # excluye 'uploading'

        # Aislamiento estricto: el token de galería 1 NO abre galería 2
        cross = client.get("/api/public/galleries/tok-pass-2/photos", headers=hdr)
        assert cross.status_code == 401

        # Si el fotógrafo cambia contraseña / revoca enlace (token_version++), el token deja de servir
        gal_1["token_version"] = 2
        revoked_res = client.get("/api/public/galleries/tok-pass-1/photos", headers=hdr)
        assert revoked_res.status_code == 401

        # Icono favicon 64px de galería sin portada
        fav64 = client.get("/api/public/galleries/tok-pass-1/pwa-icon/64.png")
        assert fav64.status_code == 200 and fav64.headers["content-type"] == "image/png"
        assert Image.open(io.BytesIO(fav64.content)).size == (64, 64)

        # abort-upload limpia 'uploading' sin objeto en B2, pero JAMÁS borra una foto 'ready'
        ab1 = client.delete("/api/admin/galleries/gal-pass-1/photos/p-orphan-upload/abort-upload")
        assert ab1.status_code == 204
        assert not any(p["id"] == "p-orphan-upload" for p in db.tables["photos"])

        ab2 = client.delete("/api/admin/galleries/gal-pass-1/photos/p-ready-1/abort-upload")
        assert ab2.status_code == 204
        assert any(p["id"] == "p-ready-1" for p in db.tables["photos"])
    finally:
        app.dependency_overrides.clear()


if __name__ == "__main__":
    test_commercial_30_day_lifecycle_and_file_preservation()
    test_pwa_icon_generation_cover_and_fallback()
    test_wompi_mercadopago_and_sandbox_webhook_signatures()
    test_multitenant_permissions_downloads_pwa_and_webhooks_end_to_end()
    test_cross_site_gallery_session_thumbnails_abort_and_icons()
    print("ALL_2_0_SUITE_TESTS_PASSED")
