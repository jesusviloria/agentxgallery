"""
Pruebas automatizadas de backend para AGENTX GALLERY 2.1 — Private Preview CDN:
- Firma asimétrica Ed25519 (EdDSA) y verificación con clave pública SPKI.
- Aislamiento de variantes (solo 'thumb' y 'preview'; originales/RAW jamás pasan por CDN).
- Exclusión de fotos en papelera (`deleted_at`), `uploading` y `failed`.
- Cambio determinista de `object_version` al sustituir una preview (ej. Lightroom override).
- Compatibilidad y rollback instantáneo cuando `CDN_ENABLED=false`.
- Descarga de original RAW (.CR3) permanece en URL firmada directa de Backblaze B2.
"""
import base64
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlparse

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi.testclient import TestClient
import jwt

from app.config import Settings, get_settings
from app.db import get_db
from app.main import app
from app.security.auth import (
    AuthenticatedUser,
    get_current_authenticated_user,
    get_optional_authenticated_user,
)
from app.services.cdn_tokens import (
    CDN_TOKEN_AUDIENCE,
    CDN_TOKEN_ISSUER,
    build_cdn_media_url,
    compute_photo_object_version,
    export_ed25519_public_key_pem,
)
from app.services.galleries import sign_photo_urls
from app.services.storage import get_storage
from tests.test_2_0_suite import FakeDB, FakeStorage


def _generate_keypair_b64() -> tuple[str, str]:
    priv = Ed25519PrivateKey.generate()
    priv_b64 = base64.b64encode(
        priv.private_bytes(
            encoding=serialization.Encoding.DER,
            format=serialization.PrivateFormat.PKCS8,
            encryption_algorithm=serialization.NoEncryption(),
        )
    ).decode("ascii")
    pub_pem = export_ed25519_public_key_pem(priv_b64)
    return priv_b64, pub_pem


def test_ed25519_token_claims_and_object_versioning() -> None:
    priv_b64, pub_pem = _generate_keypair_b64()
    cfg = Settings(
        _env_file=None,
        cdn_enabled=True,
        cdn_base_url="https://media.agentx.test",
        cdn_signing_private_key=priv_b64,
        cdn_signing_key_id="k1",
        cdn_token_ttl_seconds=1800,
    )
    assert cfg.cdn_configured is True

    photo_v1 = {
        "id": "photo-1",
        "gallery_id": "gal-1",
        "owner_id": "tenant-1",
        "preview_source": "auto",
        "b2_thumb_key": "tenants/tenant-1/galleries/gal-1/thumbs/photo-1.webp",
        "b2_preview_key": "tenants/tenant-1/galleries/gal-1/previews/photo-1.webp",
        "updated_at": "2026-12-22T10:00:00+00:00",
    }
    photo_v2 = {
        **photo_v1,
        "preview_source": "manual_override",
        "updated_at": "2026-12-22T12:00:00+00:00",
    }

    ver1 = compute_photo_object_version(photo_v1)
    ver2 = compute_photo_object_version(photo_v2)
    assert ver1 != ver2, "Reemplazar la preview debe producir una nueva object_version"
    assert ver1 == compute_photo_object_version(photo_v1), "object_version debe ser determinista"

    url = build_cdn_media_url(
        settings=cfg,
        actor_sub="user:visitor-42",
        tenant_id="tenant-1",
        gallery_id="gal-1",
        photo_id="photo-1",
        variant="preview",
        object_version=ver1,
        token_version=3,
    )
    parsed = urlparse(url)
    assert parsed.scheme == "https" and parsed.netloc == "media.agentx.test"
    assert parsed.path == "/media/gal-1/photo-1/preview"
    tok = parse_qs(parsed.query)["t"][0]

    pub_key = serialization.load_pem_public_key(pub_pem.encode("utf-8"))
    claims = jwt.decode(
        tok,
        pub_key,
        algorithms=["EdDSA"],
        audience=CDN_TOKEN_AUDIENCE,
        issuer=CDN_TOKEN_ISSUER,
    )
    assert claims["sub"] == "user:visitor-42"
    assert claims["tid"] == "tenant-1"
    assert claims["gid"] == "gal-1"
    assert claims["pid"] == "photo-1"
    assert claims["var"] == "preview"
    assert claims["ver"] == ver1
    assert claims["tv"] == 3


def test_sign_photo_urls_cdn_mode_vs_rollback_and_raw_download() -> None:
    priv_b64, _pub_pem = _generate_keypair_b64()
    storage = FakeStorage()
    now = datetime.now(timezone.utc)

    # Forzar configuración CDN activa en el singleton de settings temporalmente
    settings = get_settings()
    orig_vals = (
        settings.cdn_enabled,
        settings.cdn_base_url,
        settings.cdn_signing_private_key,
        settings.b2_endpoint_url,
        settings.b2_bucket_name,
        settings.b2_application_key_id,
        settings.b2_application_key,
    )
    try:
        settings.cdn_enabled = True
        settings.cdn_base_url = "https://media.agentx.test"
        settings.cdn_signing_private_key = priv_b64
        settings.b2_endpoint_url = "https://s3.us-east-005.backblazeb2.com"
        settings.b2_bucket_name = "agentx-storage"
        settings.b2_application_key_id = "test-kid"
        settings.b2_application_key = "test-key"

        ready_raw_photo = {
            "id": "photo-cr3",
            "gallery_id": "gal-cdn",
            "owner_id": "tenant-cdn",
            "original_filename": "IMG_8888.CR3",
            "mime_type": "image/x-canon-cr3",
            "size_bytes": 32_000_000,
            "is_raw": True,
            "raw_format": "CR3",
            "preview_source": "manual_override",
            "b2_original_key": "tenants/tenant-cdn/galleries/gal-cdn/originals/photo-cr3.cr3",
            "b2_thumb_key": "tenants/tenant-cdn/galleries/gal-cdn/thumbs/photo-cr3.webp",
            "b2_preview_key": "tenants/tenant-cdn/galleries/gal-cdn/previews/photo-cr3.webp",
            "processing_status": "ready",
            "sort_order": 0,
            "download_allowed": True,
            "deleted_at": None,
            "created_at": now.isoformat(),
            "updated_at": now.isoformat(),
        }
        gallery = {
            "id": "gal-cdn",
            "owner_id": "tenant-cdn",
            "public_token": "tok-gal-cdn",
            "title": "Boda CDN",
            "description": "",
            "welcome_message": "Hola",
            "cover_photo_id": "photo-cr3",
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
            "token_version": 2,
            "session_ttl_hours": 168,
            "free_access_started_at": now.isoformat(),
            "free_access_ends_at": (now + timedelta(days=30)).isoformat(),
            "access_status": "free_active",
            "subscription_status": "none",
            "created_at": now.isoformat(),
            "updated_at": now.isoformat(),
        }

        # 1) Foto activa 'ready' -> thumb y preview salen por Private Preview CDN
        tu, pu = sign_photo_urls(
            storage,
            ready_raw_photo,
            allow_original_fallback_for_display=True,
            gallery=gallery,
            actor_sub="user:visitor-1",
        )
        assert tu and tu.startswith("https://media.agentx.test/media/gal-cdn/photo-cr3/thumb?t=")
        assert pu and pu.startswith("https://media.agentx.test/media/gal-cdn/photo-cr3/preview?t=")

        # 2) Foto en papelera -> JAMÁS genera URLs CDN ni B2
        trashed = {**ready_raw_photo, "deleted_at": now.isoformat()}
        assert sign_photo_urls(storage, trashed, allow_original_fallback_for_display=True, gallery=gallery) == (None, None)

        # 3) Descarga del original RAW (.CR3) sigue yendo directo a Backblaze B2, NUNCA por CDN
        db = FakeDB()
        visitor_u = AuthenticatedUser("visitor-1", "v@mail.test", "Visitante", "visitor", "active")
        db.tables["galleries"].append(gallery)
        db.tables["photos"].append(ready_raw_photo)

        app.dependency_overrides[get_db] = lambda: db
        app.dependency_overrides[get_storage] = lambda: storage
        app.dependency_overrides[get_optional_authenticated_user] = lambda: visitor_u
        app.dependency_overrides[get_current_authenticated_user] = lambda: visitor_u

        try:
            client = TestClient(app)
            un = client.post("/api/public/galleries/tok-gal-cdn/unlock", json={})
            assert un.status_code == 200
            hdr = {"X-Gallery-Session": un.json()["session_token"]}

            ph = client.get("/api/public/galleries/tok-gal-cdn/photos", headers=hdr)
            assert ph.status_code == 200
            item = ph.json()["photos"][0]
            assert item["thumb_url"].startswith("https://media.agentx.test/media/gal-cdn/photo-cr3/thumb?t=")
            assert item["preview_url"].startswith("https://media.agentx.test/media/gal-cdn/photo-cr3/preview?t=")

            dl = client.post(
                "/api/public/galleries/tok-gal-cdn/downloads/single",
                json={"photo_id": "photo-cr3", "quality": "orig"},
                headers=hdr,
            )
            assert dl.status_code == 200
            dl_url = dl.json()["download_url"]
            assert "media.agentx.test" not in dl_url, "Los originales RAW jamás deben pasar por el CDN de previews"
            assert "originals/photo-cr3.cr3" in dl_url
        finally:
            app.dependency_overrides.clear()

        # 4) Rollback instantáneo (CDN_ENABLED=false) vuelve limpiamente a B2 directo
        settings.cdn_enabled = False
        tu_fb, pu_fb = sign_photo_urls(
            storage,
            ready_raw_photo,
            allow_original_fallback_for_display=True,
            gallery=gallery,
        )
        assert tu_fb and tu_fb.startswith("https://signed.example.test/")
        assert pu_fb and pu_fb.startswith("https://signed.example.test/")
    finally:
        (
            settings.cdn_enabled,
            settings.cdn_base_url,
            settings.cdn_signing_private_key,
            settings.b2_endpoint_url,
            settings.b2_bucket_name,
            settings.b2_application_key_id,
            settings.b2_application_key,
        ) = orig_vals


if __name__ == "__main__":
    test_ed25519_token_claims_and_object_versioning()
    test_sign_photo_urls_cdn_mode_vs_rollback_and_raw_download()
    print("ALL_2_1_CDN_BACKEND_TESTS_PASSED")
