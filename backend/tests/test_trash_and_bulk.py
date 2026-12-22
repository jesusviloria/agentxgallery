"""
Pruebas automatizadas completas de eliminación, selección múltiple, papelera,
revocación CDN y aislamiento multi-tenant (100% aisladas con mocks en memoria).

Cubre:
1. Eliminación individual y limpieza de portada.
2. Eliminación múltiple (bulk-trash) y persistencia tras recargar.
3. Exclusión de fotos en papelera de consultas públicas y bloqueo de nuevos tokens CDN.
4. Conservación de originales en B2 durante el periodo de papelera.
5. Restauración individual y múltiple (bulk-restore) con avance de versión y min_iat.
6. Eliminación permanente individual, múltiple (con confirm=true obligatorio) y vaciado,
   verificando limpieza de original + preview + thumb + manual_preview source_key en B2.
7. Rechazo de eliminación permanente directa sobre fotos activas (no en papelera).
8. Aislamiento multi-tenant estricto en todas las rutas de papelera y lote.
"""
from __future__ import annotations

import base64
from datetime import datetime, timedelta, timezone
from typing import Any
from unittest.mock import AsyncMock, patch

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi.testclient import TestClient

from app.config import get_settings
from app.db import get_db
from app.main import app
from app.security.auth import (
    AuthenticatedUser,
    get_current_authenticated_user,
    get_current_photographer,
    get_optional_authenticated_user,
)
from app.services.cdn_tokens import compute_photo_object_version
from app.services.storage import StorageService, get_storage
from tests.test_2_0_suite import FakeDB, FakeStorage


class TrackingFakeStorage(FakeStorage):
    """FakeStorage que registra cada clave eliminada para verificar integridad B2."""

    def __init__(self) -> None:
        super().__init__()
        self.deleted_keys: list[str] = []
        self.objects: dict[str, bytes] = {}

    def delete_keys(self, object_keys: list[str]) -> None:
        self.deleted_keys.extend(object_keys)
        for k in object_keys:
            self.objects.pop(k, None)
        super().delete_keys(object_keys)


def _setup_fixture() -> tuple[FakeDB, TrackingFakeStorage, dict[str, Any], list[dict[str, Any]]]:
    db = FakeDB()
    storage = TrackingFakeStorage()
    now = datetime.now(timezone.utc)

    gal = {
        "id": "gal-trash-1",
        "owner_id": "owner-a",
        "public_token": "tok-trash-pub",
        "title": "Sesión Papelera",
        "description": "",
        "welcome_message": "Hola",
        "cover_photo_id": "photo-1",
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
    db.tables["galleries"].append(gal)

    photos: list[dict[str, Any]] = []
    for idx in range(1, 5):
        pid = f"photo-{idx}"
        is_raw = idx == 4
        ext = ".cr3" if is_raw else ".jpg"
        orig_key = StorageService.build_original_key("owner-a", gal["id"], pid, ext)
        thumb_key = StorageService.build_thumb_key("owner-a", gal["id"], pid)
        preview_key = StorageService.build_preview_key("owner-a", gal["id"], pid)
        storage.objects[orig_key] = b"ORIGINAL-BYTES"
        storage.objects[thumb_key] = b"THUMB-WEBP"
        storage.objects[preview_key] = b"PREVIEW-WEBP"

        row = {
            "id": pid,
            "gallery_id": gal["id"],
            "owner_id": "owner-a",
            "original_filename": f"IMG_000{idx}{ext.upper()}",
            "mime_type": "image/x-canon-cr3" if is_raw else "image/jpeg",
            "size_bytes": 25_000_000 if is_raw else 4_500_000,
            "is_raw": is_raw,
            "raw_format": "CR3" if is_raw else None,
            "preview_source": "manual_override" if is_raw else "auto",
            "b2_original_key": orig_key,
            "b2_thumb_key": thumb_key,
            "b2_preview_key": preview_key,
            "processing_status": "ready",
            "sort_order": idx - 1,
            "download_allowed": True,
            "deleted_at": None,
            "created_at": (now + timedelta(seconds=idx)).isoformat(),
            "updated_at": (now + timedelta(seconds=idx)).isoformat(),
        }
        photos.append(row)
        db.tables["photos"].append(row)

    # Asociar source_key manual en processing_jobs para photo-4 (RAW con Lightroom JPEG)
    manual_src_key = StorageService.build_manual_preview_source_key("owner-a", gal["id"], "photo-4", ".jpg")
    storage.objects[manual_src_key] = b"MANUAL-LR-JPG"
    db.tables["processing_jobs"].append(
        {
            "id": "job-4",
            "photo_id": "photo-4",
            "gallery_id": gal["id"],
            "source_key": manual_src_key,
            "status": "done",
            "attempts": 1,
            "max_attempts": 3,
        }
    )

    return db, storage, gal, photos


def _enable_cdn_for_test() -> tuple[Any, ...]:
    settings = get_settings()
    orig = (
        settings.cdn_enabled,
        settings.cdn_base_url,
        settings.cdn_signing_private_key,
        settings.cdn_admin_secret,
        settings.b2_endpoint_url,
        settings.b2_bucket_name,
        settings.b2_application_key_id,
        settings.b2_application_key,
    )
    priv = Ed25519PrivateKey.generate()
    priv_b64 = base64.b64encode(
        priv.private_bytes(
            serialization.Encoding.DER,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    ).decode("ascii")
    settings.cdn_enabled = True
    settings.cdn_base_url = "https://media.trash-test.local"
    settings.cdn_signing_private_key = priv_b64
    settings.cdn_admin_secret = "test-admin-secret-for-trash-suite"
    settings.b2_endpoint_url = "https://s3.us-east-005.backblazeb2.com"
    settings.b2_bucket_name = "agentx-storage"
    settings.b2_application_key_id = "kid-test"
    settings.b2_application_key = "key-test"
    return orig


def _restore_cdn_settings(orig: tuple[Any, ...]) -> None:
    settings = get_settings()
    (
        settings.cdn_enabled,
        settings.cdn_base_url,
        settings.cdn_signing_private_key,
        settings.cdn_admin_secret,
        settings.b2_endpoint_url,
        settings.b2_bucket_name,
        settings.b2_application_key_id,
        settings.b2_application_key,
    ) = orig


def test_single_and_bulk_trash_restore_permanent_and_cdn_hooks() -> None:
    orig_cfg = _enable_cdn_for_test()
    db, storage, gal, photos = _setup_fixture()
    owner_a = AuthenticatedUser("owner-a", "a@studio.test", "Foto A", "photographer", "active")
    visitor = AuthenticatedUser("vis-1", "v@mail.test", "Visitante", "visitor", "active")

    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_storage] = lambda: storage
    app.dependency_overrides[get_current_photographer] = lambda: owner_a
    app.dependency_overrides[get_current_authenticated_user] = lambda: visitor
    app.dependency_overrides[get_optional_authenticated_user] = lambda: visitor

    try:
        client = TestClient(app)
        cdn_mock = AsyncMock(return_value=True)
        with patch("app.routers.admin_photos.notify_cdn_revocation", cdn_mock):
            # Unlock visitante para verificar vista pública en cada etapa
            un = client.post("/api/public/galleries/tok-trash-pub/unlock", json={})
            assert un.status_code == 200
            vhdr = {"X-Gallery-Session": un.json()["session_token"]}

            pub_initial = client.get("/api/public/galleries/tok-trash-pub/photos", headers=vhdr)
            assert pub_initial.status_code == 200
            assert len(pub_initial.json()["photos"]) == 4

            # 1) Eliminación individual de photo-1 (que era la portada)
            r_single = client.delete(f"/api/admin/galleries/{gal['id']}/photos/photo-1")
            assert r_single.status_code == 204
            assert gal["cover_photo_id"] is None, "Mover la portada a papelera debe limpiar cover_photo_id"
            assert len(storage.deleted_keys) == 0, "Mover a papelera JAMÁS debe borrar archivos en B2"
            assert cdn_mock.await_count == 1
            assert cdn_mock.await_args_list[-1].kwargs["photo_id"] == "photo-1"
            assert cdn_mock.await_args_list[-1].kwargs["revoked"] is True

            # Persistencia tras recargar (GET gallery + GET public photos)
            g_reload = client.get(f"/api/admin/galleries/{gal['id']}").json()
            assert [p["id"] for p in g_reload["photos"]] == ["photo-2", "photo-3", "photo-4"]
            assert g_reload["stats"]["photos"] == 3
            assert g_reload["stats"]["trashed_photos"] == 1
            pub_after_single = client.get("/api/public/galleries/tok-trash-pub/photos", headers=vhdr).json()
            assert [p["id"] for p in pub_after_single["photos"]] == ["photo-2", "photo-3", "photo-4"]

            # 2) Eliminación múltiple (bulk-trash) de photo-2 y photo-3 (+ duplicado y fantasma)
            r_bulk_trash = client.post(
                f"/api/admin/galleries/{gal['id']}/photos/bulk-trash",
                json={"photo_ids": ["photo-2", "photo-3", "photo-2", "nonexistent"]},
            )
            assert r_bulk_trash.status_code == 200, r_bulk_trash.text
            bt = r_bulk_trash.json()
            assert bt["affected_ids"] == ["photo-2", "photo-3"]
            assert bt["skipped_ids"] == ["nonexistent"]
            assert bt["trashed_count"] == 2
            assert len(storage.deleted_keys) == 0, "bulk-trash debe conservar originales en B2"

            # Papelera lista las 3 fotos eliminadas y NO emite URLs CDN para ellas
            trash_list = client.get(f"/api/admin/galleries/{gal['id']}/trash").json()
            assert {p["id"] for p in trash_list} == {"photo-1", "photo-2", "photo-3"}
            for tp in trash_list:
                assert tp["thumb_url"] is None and tp["preview_url"] is None

            # Persistencia pública: solo queda photo-4 visible
            pub_after_bulk = client.get("/api/public/galleries/tok-trash-pub/photos", headers=vhdr).json()
            assert [p["id"] for p in pub_after_bulk["photos"]] == ["photo-4"]

            # 3) Restauración individual (photo-1) -> nueva versión + min_iat + reaparece con URL CDN nueva
            old_ver_p1 = compute_photo_object_version(photos[0])
            r_rest1 = client.post(f"/api/admin/galleries/{gal['id']}/photos/photo-1/restore")
            assert r_rest1.status_code == 200
            rest1 = r_rest1.json()
            assert rest1["deleted_at"] is None
            assert rest1["thumb_url"] and rest1["thumb_url"].startswith("https://media.trash-test.local/")
            last_kw = cdn_mock.await_args_list[-1].kwargs
            assert last_kw["photo_id"] == "photo-1" and last_kw["revoked"] is False
            assert last_kw["current_version"] != old_ver_p1
            assert isinstance(last_kw["min_iat"], int)

            # 4) Restauración múltiple (photo-2 y photo-3)
            r_bulk_rest = client.post(
                f"/api/admin/galleries/{gal['id']}/photos/bulk-restore",
                json={"photo_ids": ["photo-2", "photo-3"]},
            )
            assert r_bulk_rest.status_code == 200, r_bulk_rest.text
            br = r_bulk_rest.json()
            assert br["restored_count"] == 2
            assert {p["id"] for p in br["photos"]} == {"photo-2", "photo-3"}
            assert all(p["thumb_url"].startswith("https://media.trash-test.local/") for p in br["photos"])

            # Todas las 4 vuelven a ser visibles públicamente y en Studio
            assert len(client.get(f"/api/public/galleries/tok-trash-pub/photos", headers=vhdr).json()["photos"]) == 4

            # 5) Eliminación permanente exige confirm=true Y que la foto esté en papelera
            r_no_confirm = client.post(
                f"/api/admin/galleries/{gal['id']}/photos/bulk-permanent-delete",
                json={"photo_ids": ["photo-4"], "confirm": False},
            )
            assert r_no_confirm.status_code == 400

            # Foto activa NO puede eliminarse permanentemente aunque confirm=True
            r_active_guard = client.post(
                f"/api/admin/galleries/{gal['id']}/photos/bulk-permanent-delete",
                json={"photo_ids": ["photo-4"], "confirm": True},
            )
            assert r_active_guard.status_code == 200
            assert r_active_guard.json()["deleted_count"] == 0
            assert r_active_guard.json()["skipped_ids"] == ["photo-4"]
            assert len(storage.deleted_keys) == 0

            # Mover photo-3 y photo-4 (RAW con manual preview source_key) a papelera y borrar definitivamente
            assert client.post(
                f"/api/admin/galleries/{gal['id']}/photos/bulk-trash",
                json={"photo_ids": ["photo-3", "photo-4"]},
            ).status_code == 200

            r_perm_bulk = client.post(
                f"/api/admin/galleries/{gal['id']}/photos/bulk-permanent-delete",
                json={"photo_ids": ["photo-3", "photo-4"], "confirm": True},
            )
            assert r_perm_bulk.status_code == 200, r_perm_bulk.text
            pb = r_perm_bulk.json()
            assert pb["deleted_count"] == 2
            assert set(pb["deleted_ids"]) == {"photo-3", "photo-4"}

            # Verificar limpieza completa en B2: originales, previews, thumbs Y source_key manual de photo-4
            assert any("originals/photo-3.jpg" in k for k in storage.deleted_keys)
            assert any("originals/photo-4.cr3" in k for k in storage.deleted_keys)
            assert any("thumbs/photo-4.webp" in k for k in storage.deleted_keys)
            assert any("previews/photo-4.webp" in k for k in storage.deleted_keys)
            assert any("preview-sources/photo-4.jpg" in k for k in storage.deleted_keys)
            # Confirmar que los originales de photo-1 y photo-2 siguen intactos
            assert any("originals/photo-1.jpg" in k for k in storage.objects)
            assert any("originals/photo-2.jpg" in k for k in storage.objects)
            # Confirmar que los registros de photo-3 y photo-4 ya no existen en BD
            assert {p["id"] for p in db.tables["photos"]} == {"photo-1", "photo-2"}
    finally:
        app.dependency_overrides.clear()
        _restore_cdn_settings(orig_cfg)


def test_multitenant_isolation_on_all_trash_and_bulk_endpoints() -> None:
    db, storage, gal, _photos = _setup_fixture()
    owner_b = AuthenticatedUser("owner-b", "b@studio.test", "Foto B", "photographer", "active")

    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_storage] = lambda: storage
    app.dependency_overrides[get_current_photographer] = lambda: owner_b
    app.dependency_overrides[get_current_authenticated_user] = lambda: owner_b

    try:
        client = TestClient(app)
        # Fotógrafo B no puede operar sobre la galería de Fotógrafo A (ni individual ni masivamente)
        assert client.delete(f"/api/admin/galleries/{gal['id']}/photos/photo-1").status_code == 404
        assert (
            client.post(
                f"/api/admin/galleries/{gal['id']}/photos/bulk-trash",
                json={"photo_ids": ["photo-1", "photo-2"]},
            ).status_code
            == 404
        )
        assert client.get(f"/api/admin/galleries/{gal['id']}/trash").status_code == 404
        assert client.post(f"/api/admin/galleries/{gal['id']}/photos/photo-1/restore").status_code == 404
        assert (
            client.post(
                f"/api/admin/galleries/{gal['id']}/photos/bulk-restore",
                json={"photo_ids": ["photo-1"]},
            ).status_code
            == 404
        )
        assert client.delete(f"/api/admin/galleries/{gal['id']}/photos/photo-1/permanent").status_code == 404
        assert (
            client.post(
                f"/api/admin/galleries/{gal['id']}/photos/bulk-permanent-delete",
                json={"photo_ids": ["photo-1"], "confirm": True},
            ).status_code
            == 404
        )
        assert client.delete(f"/api/admin/galleries/{gal['id']}/trash/empty").status_code == 404

        # Ninguna foto ni archivo B2 de Fotógrafo A fue alterado
        assert all(p["deleted_at"] is None for p in db.tables["photos"])
        assert len(storage.deleted_keys) == 0
    finally:
        app.dependency_overrides.clear()


def test_b2_partial_failure_consistency_and_favorites_report() -> None:
    """
    Verifica consistencia ante fallos parciales en Backblaze B2 durante eliminación permanente:
    - `BackblazeB2Storage.delete_keys` ignora NoSuchKey (idempotente) pero lanza error ante
      fallos reales reportados en `resp['Errors']` (HTTP 200 de S3 DeleteObjects).
    - En borrado individual, lote o vaciado, cualquier foto cuyo borrado B2 falle NO se
      borra de Supabase (permanece en papelera para reintentar, evitando huérfanos en B2).
    - Regresión de `GET /api/admin/galleries/{id}/favorites` con CDN habilitado.
    """
    from app.services.storage import BackblazeB2Storage

    # 1) Prueba directa de BackblazeB2Storage.delete_keys sobre resp['Errors']
    b2 = BackblazeB2Storage()

    class _MockS3Client:
        def __init__(self, errors: list[dict[str, str]]) -> None:
            self._errors = errors

        def delete_objects(self, **_kwargs: Any) -> dict[str, Any]:
            return {"Errors": self._errors}

    b2._client = _MockS3Client([{"Key": "a/b.webp", "Code": "NoSuchKey"}])
    b2.delete_keys(["a/b.webp"])  # NoSuchKey es idempotente -> no lanza error

    b2._client = _MockS3Client([{"Key": "a/orig.cr3", "Code": "InternalError"}])
    try:
        b2.delete_keys(["a/orig.cr3"])
        raise AssertionError("delete_keys debió lanzar RuntimeError ante InternalError en B2")
    except RuntimeError as exc:
        assert "InternalError" in str(exc)

    # 2) Fallo parcial de B2 en single, bulk y empty_trash
    db, storage, gal, _photos = _setup_fixture()
    owner_a = AuthenticatedUser("owner-a", "a@studio.test", "Foto A", "photographer", "active")

    class PartialFailingStorage(TrackingFakeStorage):
        def __init__(self, fail_substring: str) -> None:
            super().__init__()
            self.fail_substring = fail_substring

        def delete_keys(self, object_keys: list[str]) -> None:
            if any(self.fail_substring in k for k in object_keys):
                raise RuntimeError("Fallo parcial simulado en Backblaze B2 (InternalError)")
            super().delete_keys(object_keys)

    failing_storage = PartialFailingStorage("photo-2")
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_storage] = lambda: failing_storage
    app.dependency_overrides[get_current_photographer] = lambda: owner_a
    app.dependency_overrides[get_current_authenticated_user] = lambda: owner_a

    try:
        client = TestClient(app)
        # Regresión del reporte de favoritas (asegura que db.select("favorites", ...) funcione)
        fav_res = client.get(f"/api/admin/galleries/{gal['id']}/favorites")
        assert fav_res.status_code == 200, fav_res.text

        # Mover photo-1 y photo-2 a papelera
        assert (
            client.post(
                f"/api/admin/galleries/{gal['id']}/photos/bulk-trash",
                json={"photo_ids": ["photo-1", "photo-2"]},
            ).status_code
            == 200
        )

        # Single permanent delete sobre photo-2 (falla en B2) -> 502 y photo-2 SIGUE en papelera
        r_single_fail = client.delete(f"/api/admin/galleries/{gal['id']}/photos/photo-2/permanent")
        assert r_single_fail.status_code == 502
        assert any(p["id"] == "photo-2" and p["deleted_at"] is not None for p in db.tables["photos"])

        # Bulk permanent delete sobre [photo-1, photo-2] -> photo-1 se borra, photo-2 queda en failed_ids y en BD
        r_bulk_partial = client.post(
            f"/api/admin/galleries/{gal['id']}/photos/bulk-permanent-delete",
            json={"photo_ids": ["photo-1", "photo-2"], "confirm": True},
        )
        assert r_bulk_partial.status_code == 200, r_bulk_partial.text
        bp = r_bulk_partial.json()
        assert bp["deleted_ids"] == ["photo-1"]
        assert bp["failed_ids"] == ["photo-2"]
        assert bp["deleted_count"] == 1
        assert not any(p["id"] == "photo-1" for p in db.tables["photos"])
        assert any(p["id"] == "photo-2" and p["deleted_at"] is not None for p in db.tables["photos"])

        # Empty trash cuando photo-2 sigue fallando -> 502 y photo-2 se conserva en papelera para reintentar
        r_empty_fail = client.delete(f"/api/admin/galleries/{gal['id']}/trash/empty")
        assert r_empty_fail.status_code == 502
        assert any(p["id"] == "photo-2" and p["deleted_at"] is not None for p in db.tables["photos"])

        # Al recuperarse B2, el reintento de vaciar papelera elimina photo-2 limpiamente
        failing_storage.fail_substring = "__none__"
        r_empty_ok = client.delete(f"/api/admin/galleries/{gal['id']}/trash/empty")
        assert r_empty_ok.status_code == 204
        assert not any(p["id"] == "photo-2" for p in db.tables["photos"])
    finally:
        app.dependency_overrides.clear()


if __name__ == "__main__":
    test_single_and_bulk_trash_restore_permanent_and_cdn_hooks()
    test_multitenant_isolation_on_all_trash_and_bulk_endpoints()
    test_b2_partial_failure_consistency_and_favorites_report()
    print("ALL_TRASH_AND_BULK_BACKEND_TESTS_PASSED")
