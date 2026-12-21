from datetime import date, timedelta
import io
from PIL import Image
from fastapi import HTTPException
from fastapi.testclient import TestClient

from app.config import Settings
from app.db import SupabaseDB
from app.main import app
from app.security.passwords import hash_password, verify_password
from app.services.galleries import can_download_photo, compute_blocked_reason
from app.services.media import inspect_upload_file
from app.services.storage import BackblazeB2Storage, StorageService
from app.worker.processor import _extract_embedded_jpeg_from_cr3


def test_health() -> None:
    client = TestClient(app)
    resp = client.get("/api/health")
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"


def test_argon2id_passwords() -> None:
    hashed = hash_password("MiSesionPrivada#2026")
    assert hashed.startswith("$argon2id$")
    assert verify_password("MiSesionPrivada#2026", hashed)
    assert not verify_password("navidad2026", hashed)
    assert not verify_password("", hashed)


def test_blocked_reasons() -> None:
    tomorrow = (date.today() + timedelta(days=1)).isoformat()
    yesterday = (date.today() - timedelta(days=1)).isoformat()

    assert compute_blocked_reason({"status": "draft", "is_revoked": False, "expires_at": tomorrow}) is not None
    assert compute_blocked_reason({"status": "off", "is_revoked": False, "expires_at": tomorrow}) is not None
    assert compute_blocked_reason({"status": "pub", "is_revoked": True, "expires_at": tomorrow}) == "Este enlace fue revocado."
    assert compute_blocked_reason({"status": "pub", "is_revoked": False, "expires_at": yesterday}) == "Este enlace ya expiró."
    assert compute_blocked_reason({"status": "pub", "is_revoked": False, "expires_at": tomorrow}) is None


def test_download_permissions() -> None:
    assert not can_download_photo({"download_mode": "none"}, {"download_allowed": True})
    assert can_download_photo({"download_mode": "all"}, {"download_allowed": False})
    assert can_download_photo({"download_mode": "sel"}, {"download_allowed": True})
    assert not can_download_photo({"download_mode": "sel"}, {"download_allowed": False})


def test_media_validation_including_cr3_and_heic() -> None:
    max_b = 150 * 1024 * 1024
    cr3 = inspect_upload_file("IMG_0012.CR3", "application/octet-stream", 45_000_000, max_b)
    assert cr3.is_raw is True
    assert cr3.raw_format == "CR3"
    assert cr3.extension == "cr3"

    heic = inspect_upload_file("IMG_9910.HEIC", "image/heic", 4_000_000, max_b)
    assert heic.is_raw is False
    assert heic.extension == "heic"

    jpg = inspect_upload_file("foto.jpg", "image/jpeg", 2_000_000, max_b)
    assert jpg.is_raw is False
    assert jpg.extension == "jpg"


def test_cr3_embedded_jpeg_preview_extraction() -> None:
    # Crea una imagen real suficientemente grande (>16 KB al guardarla en JPEG) envuelta en bytes CR3 simulados
    img = Image.effect_noise((640, 480), 40).convert("RGB")
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=92)
    embedded_jpg = buf.getvalue()
    assert len(embedded_jpg) >= 16_000

    fake_cr3 = b"\x00\x00\x00\x18ftypcrx \x00\x00\x00\x01crx isom" + b"\x00" * 512 + embedded_jpg + b"\x00" * 256
    extracted = _extract_embedded_jpeg_from_cr3(fake_cr3)
    assert extracted is not None
    assert extracted.size == (640, 480)


def test_storage_key_convention_for_agentx_drive() -> None:
    k = StorageService.build_original_key("user-1", "gal-2", "photo-3", "CR3")
    assert k == "tenants/user-1/galleries/gal-2/originals/photo-3.cr3"


def test_supabase_sb_secret_never_in_authorization_header() -> None:
    secret_key = "sb_secret_example_not_a_real_key_123456"
    settings = Settings(
        _env_file=None,
        supabase_url="https://demo-project.supabase.co",
        supabase_service_role_key=secret_key,
    )
    assert settings.supabase_configured is True
    db = SupabaseDB(settings=settings)
    headers = db._headers()

    assert headers["apikey"] == secret_key
    assert "Authorization" not in headers
    assert all("sb_secret_" not in v for k, v in headers.items() if k.lower() == "authorization")


def test_supabase_legacy_jwt_keeps_authorization_bearer() -> None:
    legacy_jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.signature"
    settings = Settings(
        _env_file=None,
        supabase_url="https://demo-project.supabase.co",
        supabase_service_role_key=legacy_jwt,
    )
    assert settings.supabase_configured is True
    db = SupabaseDB(settings=settings)
    headers = db._headers()

    assert headers["apikey"] == legacy_jwt
    assert headers["Authorization"] == f"Bearer {legacy_jwt}"


def test_b2_storage_init_without_real_credentials_and_s3v4_checksum_config() -> None:
    # 1) Sin credenciales reales: no se inicializa el cliente y responde 503 de forma segura
    empty_settings = Settings(_env_file=None)
    assert empty_settings.b2_configured is False
    unconfigured = BackblazeB2Storage(settings=empty_settings)
    try:
        unconfigured._get_client()
        raise AssertionError("Debió lanzar HTTPException 503 cuando B2 no está configurado")
    except HTTPException as exc:
        assert exc.status_code == 503

    # 2) Con credenciales sintéticas locales (sin red): inicializa boto3 con s3v4 y checksums when_required
    synthetic_settings = Settings(
        _env_file=None,
        b2_endpoint_url="https://s3.us-west-004.backblazeb2.com",
        b2_region="us-west-004",
        b2_bucket_name="agentx-private-test-bucket",
        b2_application_key_id="004syntheticKeyId00000001",
        b2_application_key="K004syntheticSecretKeyNotReal000000",
    )
    assert synthetic_settings.b2_configured is True
    storage = BackblazeB2Storage(settings=synthetic_settings)
    client = storage._get_client()

    assert client.meta.endpoint_url == "https://s3.us-west-004.backblazeb2.com"
    assert client.meta.config.signature_version == "s3v4"
    assert client.meta.config.request_checksum_calculation == "when_required"
    assert client.meta.config.response_checksum_validation == "when_required"
    assert client.meta.config.s3.get("addressing_style") == "path"

    # Genera presigned PUT sin inyectar headers de checksum flexibles rechazados por B2
    presigned = storage.presign_put(
        "tenants/u1/galleries/g1/originals/p1.cr3",
        "image/x-canon-cr3",
        900,
    )
    assert presigned.url.startswith("https://s3.us-west-004.backblazeb2.com/agentx-private-test-bucket/")
    assert "X-Amz-Algorithm=AWS4-HMAC-SHA256" in presigned.url
    assert "x-amz-sdk-checksum-algorithm" not in presigned.url.lower()
    assert "x-amz-checksum-crc32" not in presigned.url.lower()


if __name__ == "__main__":
    test_health()
    test_argon2id_passwords()
    test_blocked_reasons()
    test_download_permissions()
    test_media_validation_including_cr3_and_heic()
    test_cr3_embedded_jpeg_preview_extraction()
    test_storage_key_convention_for_agentx_drive()
    test_supabase_sb_secret_never_in_authorization_header()
    test_supabase_legacy_jwt_keeps_authorization_bearer()
    test_b2_storage_init_without_real_credentials_and_s3v4_checksum_config()
    print("ALL_BACKEND_CORE_TESTS_PASSED")
