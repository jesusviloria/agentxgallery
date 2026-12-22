from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import uuid4
import jwt
from fastapi import APIRouter, Depends, HTTPException, status

from app.config import get_settings
from app.db import SupabaseDB, get_db
from app.schemas.gallery import (
    AdminPhotoOut,
    ManualPreviewCompleteIn,
    ManualPreviewPresignIn,
    ManualPreviewPresignOut,
    PhotoPresignIn,
    PhotoPresignOut,
    PhotosBulkActionIn,
    PhotosBulkPermanentDeleteIn,
    PhotosBulkPermanentDeleteOut,
    PhotosBulkRestoreOut,
    PhotosBulkTrashOut,
    PhotosReorderIn,
    PhotoUpdateIn,
)
from app.security.auth import AuthenticatedPhotographer, get_current_photographer
from app.security.sessions import _get_signing_secret
from app.services.cdn_tokens import compute_photo_object_version, notify_cdn_revocation
from app.services.galleries import require_owned_gallery, serialize_admin_photos
from app.services.media import (
    inspect_manual_preview_file,
    inspect_upload_file,
    sanitize_filename,
)
from app.services.storage import StorageService, get_storage

router = APIRouter(prefix="/api/admin/galleries/{gallery_id}", tags=["admin-photos"])


def _sign_source_key_token(photo_id: str, source_key: str) -> str:
    secret = _get_signing_secret()
    exp = int((datetime.now(timezone.utc) + timedelta(hours=1)).timestamp())
    return jwt.encode({"pid": photo_id, "sk": source_key, "exp": exp}, secret, algorithm="HS256")


def _verify_source_key_token(photo_id: str, token: str) -> str:
    secret = _get_signing_secret()
    try:
        data = jwt.decode(token, secret, algorithms=["HS256"])
    except Exception:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Token de preview inválido o expirado.",
        )
    if data.get("pid") != photo_id or not data.get("sk"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Token de preview no corresponde a esta fotografía.",
        )
    return str(data["sk"])


@router.post("/photos/presign", response_model=PhotoPresignOut)
async def presign_photo_upload(
    gallery_id: str,
    payload: PhotoPresignIn,
    photographer: AuthenticatedPhotographer = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> PhotoPresignOut:
    """Genera URL firmada PUT para subir el archivo original directamente a Backblaze B2."""
    await require_owned_gallery(db, gallery_id, photographer.user_id)
    settings = get_settings()

    clean_name = sanitize_filename(payload.filename)
    media = inspect_upload_file(
        clean_name, payload.mime_type, payload.size_bytes, settings.max_upload_file_bytes
    )

    # Protección contra abuso de almacenamiento: valida cuota del fotógrafo propietario
    prof = await db.select(
        "user_profiles",
        columns="storage_quota_bytes",
        filters={"id": f"eq.{photographer.user_id}"},
        single=True,
    )
    if prof and prof.get("storage_quota_bytes"):
        quota = int(prof["storage_quota_bytes"])
        owned_photos: list[dict[str, Any]] = await db.select(
            "photos",
            columns="size_bytes",
            filters={"owner_id": f"eq.{photographer.user_id}"},
        )
        used = sum(int(p.get("size_bytes") or 0) for p in owned_photos)
        if used + payload.size_bytes > quota:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail="Has alcanzado tu cuota de almacenamiento asignada.",
            )

    # Calcula el siguiente sort_order al final de la galería
    existing: list[dict[str, Any]] = await db.select(
        "photos",
        columns="sort_order",
        filters={"gallery_id": f"eq.{gallery_id}", "deleted_at": "is.null"},
        order="sort_order.desc",
        limit=1,
    )
    next_order = (int(existing[0]["sort_order"]) + 1) if existing else 0

    photo_id = str(uuid4())
    b2_key = storage.build_original_key(
        photographer.user_id, gallery_id, photo_id, media.extension
    )

    await db.insert(
        "photos",
        {
            "id": photo_id,
            "gallery_id": gallery_id,
            "owner_id": photographer.user_id,
            "drive_asset_id": payload.drive_asset_id,
            "original_filename": clean_name,
            "mime_type": media.canonical_mime,
            "size_bytes": payload.size_bytes,
            "is_raw": media.is_raw,
            "raw_format": media.raw_format,
            "preview_source": "auto",
            "b2_original_key": b2_key,
            "processing_status": "uploading",
            "sort_order": next_order,
            "download_allowed": True,
        },
        single=True,
    )

    presigned = storage.presign_put(
        b2_key,
        media.canonical_mime,
        settings.presign_upload_ttl_seconds,
    )
    return PhotoPresignOut(
        photo_id=photo_id,
        upload_url=presigned.url,
        headers=presigned.headers,
        is_raw=media.is_raw,
        raw_format=media.raw_format,
    )


@router.post("/photos/{photo_id}/complete", response_model=AdminPhotoOut)
async def complete_photo_upload(
    gallery_id: str,
    photo_id: str,
    photographer: AuthenticatedPhotographer = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> AdminPhotoOut:
    """Verifica existencia real del objeto en B2 y encola la generación de thumb/preview."""
    gallery = await require_owned_gallery(db, gallery_id, photographer.user_id)
    photo = await db.select(
        "photos",
        filters={
            "id": f"eq.{photo_id}",
            "gallery_id": f"eq.{gallery_id}",
            "owner_id": f"eq.{photographer.user_id}",
        },
        single=True,
    )
    if not photo:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Foto no encontrada.")

    exists, real_size = storage.object_exists(photo["b2_original_key"])
    if not exists:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="El archivo todavía no se ha recibido en Backblaze B2.",
        )

    updates: dict[str, Any] = {"processing_status": "pending", "processing_error": None}
    if real_size and real_size > 0:
        updates["size_bytes"] = real_size

    updated = await db.update(
        "photos",
        updates,
        filters={"id": f"eq.{photo_id}", "owner_id": f"eq.{photographer.user_id}"},
        single=True,
    )

    # Encola el trabajo en processing_jobs (upsert por photo_id)
    await db.insert(
        "processing_jobs",
        {
            "photo_id": photo_id,
            "gallery_id": gallery_id,
            "source_key": None,
            "status": "queued",
            "attempts": 0,
            "last_error": None,
        },
        upsert=True,
        on_conflict="photo_id",
    )

    serialized = await serialize_admin_photos(db, storage, gallery, [updated])
    return serialized[0]


@router.delete("/photos/{photo_id}/abort-upload", status_code=status.HTTP_204_NO_CONTENT)
async def abort_photo_upload(
    gallery_id: str,
    photo_id: str,
    photographer: AuthenticatedPhotographer = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> None:
    """
    Limpia un registro en estado 'uploading' únicamente si el archivo nunca llegó a B2.
    Jamás elimina fotografías reales ya subidas ni registros en otro estado.
    """
    await require_owned_gallery(db, gallery_id, photographer.user_id)
    photo = await db.select(
        "photos",
        filters={
            "id": f"eq.{photo_id}",
            "gallery_id": f"eq.{gallery_id}",
            "owner_id": f"eq.{photographer.user_id}",
            "processing_status": "eq.uploading",
        },
        single=True,
    )
    if not photo:
        return
    exists, _ = storage.object_exists(photo["b2_original_key"])
    if exists:
        return
    await db.delete(
        "photos",
        filters={
            "id": f"eq.{photo_id}",
            "gallery_id": f"eq.{gallery_id}",
            "owner_id": f"eq.{photographer.user_id}",
            "processing_status": "eq.uploading",
        },
    )


@router.post("/photos/{photo_id}/preview/presign", response_model=ManualPreviewPresignOut)
async def presign_manual_preview(
    gallery_id: str,
    photo_id: str,
    payload: ManualPreviewPresignIn,
    photographer: AuthenticatedPhotographer = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> ManualPreviewPresignOut:
    """
    Permite asociar un JPEG exportado desde Lightroom como preview para un archivo RAW (ej. Canon CR3)
    sin tocar ni reemplazar el archivo original almacenado en Backblaze B2.
    """
    await require_owned_gallery(db, gallery_id, photographer.user_id)
    photo = await db.select(
        "photos",
        filters={
            "id": f"eq.{photo_id}",
            "gallery_id": f"eq.{gallery_id}",
            "owner_id": f"eq.{photographer.user_id}",
            "deleted_at": "is.null",
        },
        single=True,
    )
    if not photo:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Foto no encontrada.")

    media = inspect_manual_preview_file(payload.filename, payload.size_bytes)
    settings = get_settings()
    source_key = storage.build_manual_preview_source_key(
        photographer.user_id, gallery_id, photo_id, media.extension
    )
    presigned = storage.presign_put(
        source_key,
        media.canonical_mime,
        settings.presign_upload_ttl_seconds,
    )
    return ManualPreviewPresignOut(
        photo_id=photo_id,
        upload_url=presigned.url,
        headers=presigned.headers,
        source_key_token=_sign_source_key_token(photo_id, source_key),
    )


@router.post("/photos/{photo_id}/preview/complete", response_model=AdminPhotoOut)
async def complete_manual_preview(
    gallery_id: str,
    photo_id: str,
    payload: ManualPreviewCompleteIn,
    photographer: AuthenticatedPhotographer = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> AdminPhotoOut:
    gallery = await require_owned_gallery(db, gallery_id, photographer.user_id)
    photo = await db.select(
        "photos",
        filters={
            "id": f"eq.{photo_id}",
            "gallery_id": f"eq.{gallery_id}",
            "owner_id": f"eq.{photographer.user_id}",
            "deleted_at": "is.null",
        },
        single=True,
    )
    if not photo:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Foto no encontrada.")

    source_key = _verify_source_key_token(photo_id, payload.source_key_token)
    exists, _ = storage.object_exists(source_key)
    if not exists:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="El JPEG de preview todavía no se ha recibido en Backblaze B2.",
        )

    prev_version = compute_photo_object_version(photo)
    updated = await db.update(
        "photos",
        {
            "preview_source": "manual_override",
            "processing_status": "pending",
            "processing_error": None,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        },
        filters={"id": f"eq.{photo_id}", "owner_id": f"eq.{photographer.user_id}"},
        single=True,
    )
    if updated and photo.get("b2_preview_key"):
        pending_version = compute_photo_object_version(updated)
        await notify_cdn_revocation(
            gallery_id=gallery_id,
            tenant_id=photographer.user_id,
            photo_id=photo_id,
            revoked=False,
            current_version=pending_version,
            previous_version=prev_version,
            purge_cache=True,
        )
    await db.insert(
        "processing_jobs",
        {
            "photo_id": photo_id,
            "gallery_id": gallery_id,
            "source_key": source_key,
            "status": "queued",
            "attempts": 0,
            "last_error": None,
        },
        upsert=True,
        on_conflict="photo_id",
    )

    serialized = await serialize_admin_photos(db, storage, gallery, [updated])
    return serialized[0]


@router.patch("/photos/reorder", status_code=status.HTTP_204_NO_CONTENT)
async def reorder_photos(
    gallery_id: str,
    payload: PhotosReorderIn,
    photographer: AuthenticatedPhotographer = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
) -> None:
    """Actualiza sort_order de las fotos activas sin modificar jamás cover_photo_id."""
    await require_owned_gallery(db, gallery_id, photographer.user_id)
    for idx, pid in enumerate(payload.photo_ids):
        await db.update(
            "photos",
            {"sort_order": idx},
            filters={
                "id": f"eq.{pid}",
                "gallery_id": f"eq.{gallery_id}",
                "owner_id": f"eq.{photographer.user_id}",
                "deleted_at": "is.null",
            },
        )


@router.patch("/photos/{photo_id}", response_model=AdminPhotoOut)
async def update_photo(
    gallery_id: str,
    photo_id: str,
    payload: PhotoUpdateIn,
    photographer: AuthenticatedPhotographer = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> AdminPhotoOut:
    gallery = await require_owned_gallery(db, gallery_id, photographer.user_id)
    updated = await db.update(
        "photos",
        {"download_allowed": payload.download_allowed},
        filters={
            "id": f"eq.{photo_id}",
            "gallery_id": f"eq.{gallery_id}",
            "owner_id": f"eq.{photographer.user_id}",
            "deleted_at": "is.null",
        },
        single=True,
    )
    if not updated:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Foto no encontrada.")
    serialized = await serialize_admin_photos(db, storage, gallery, [updated])
    return serialized[0]


# ---------------- Papelera recuperable (Soft Delete) ----------------


def _dedupe_ids(ids: list[str]) -> list[str]:
    seen: set[str] = set()
    ordered: list[str] = []
    for raw in ids:
        clean = str(raw or "").strip()
        if clean and clean not in seen:
            seen.add(clean)
            ordered.append(clean)
    return ordered


async def _collect_photo_b2_keys(db: SupabaseDB, photo_rows: list[dict[str, Any]]) -> list[str]:
    """Recopila originales, previews, thumbnails y posibles JPEG manuales en processing_jobs."""
    keys: list[str] = []
    seen: set[str] = set()
    for p in photo_rows:
        for field in ("b2_original_key", "b2_preview_key", "b2_thumb_key"):
            val = p.get(field)
            if val and val not in seen:
                seen.add(val)
                keys.append(val)
        pid = p.get("id")
        if pid:
            try:
                job = await db.select(
                    "processing_jobs",
                    columns="source_key",
                    filters={"photo_id": f"eq.{pid}"},
                    single=True,
                )
                sk = job.get("source_key") if job else None
                if sk and sk not in seen:
                    seen.add(sk)
                    keys.append(sk)
            except Exception:
                pass
    return keys


@router.post("/photos/bulk-trash", response_model=PhotosBulkTrashOut)
async def bulk_move_photos_to_trash(
    gallery_id: str,
    payload: PhotosBulkActionIn,
    photographer: AuthenticatedPhotographer = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
) -> PhotosBulkTrashOut:
    """
    Mueve múltiples fotografías activas a la papelera de forma segura y aislada por tenant.
    Conserva los originales en Backblaze B2 y revoca el acceso CDN de cada foto movida.
    """
    gallery = await require_owned_gallery(db, gallery_id, photographer.user_id)
    target_ids = _dedupe_ids(payload.photo_ids)
    now_iso = datetime.now(timezone.utc).isoformat()

    affected_ids: list[str] = []
    skipped_ids: list[str] = []
    cover_id = gallery.get("cover_photo_id")
    cover_cleared = False

    for pid in target_ids:
        updated = await db.update(
            "photos",
            {
                "deleted_at": now_iso,
                "deleted_by": photographer.user_id,
                "updated_at": now_iso,
            },
            filters={
                "id": f"eq.{pid}",
                "gallery_id": f"eq.{gallery_id}",
                "owner_id": f"eq.{photographer.user_id}",
                "deleted_at": "is.null",
            },
            single=True,
        )
        if not updated:
            skipped_ids.append(pid)
            continue
        affected_ids.append(pid)
        if cover_id and pid == cover_id:
            cover_cleared = True

    if cover_cleared:
        await db.update(
            "galleries",
            {"cover_photo_id": None},
            filters={"id": f"eq.{gallery_id}", "owner_id": f"eq.{photographer.user_id}"},
        )

    for pid in affected_ids:
        await notify_cdn_revocation(
            gallery_id=gallery_id,
            tenant_id=photographer.user_id,
            photo_id=pid,
            revoked=True,
        )

    return PhotosBulkTrashOut(
        affected_ids=affected_ids,
        skipped_ids=skipped_ids,
        trashed_count=len(affected_ids),
        cover_cleared=cover_cleared,
    )


@router.post("/photos/bulk-restore", response_model=PhotosBulkRestoreOut)
async def bulk_restore_photos_from_trash(
    gallery_id: str,
    payload: PhotosBulkActionIn,
    photographer: AuthenticatedPhotographer = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> PhotosBulkRestoreOut:
    """
    Restaura múltiples fotografías desde la papelera.
    Cada foto avanza su versión/min_iat en CDN para impedir reactivar tokens anteriores.
    """
    gallery = await require_owned_gallery(db, gallery_id, photographer.user_id)
    target_ids = _dedupe_ids(payload.photo_ids)
    now_dt = datetime.now(timezone.utc)
    now_iso = now_dt.isoformat()
    now_sec = int(now_dt.timestamp())

    restored_rows: list[dict[str, Any]] = []
    affected_ids: list[str] = []
    skipped_ids: list[str] = []

    for pid in target_ids:
        restored = await db.update(
            "photos",
            {
                "deleted_at": None,
                "deleted_by": None,
                "updated_at": now_iso,
            },
            filters={
                "id": f"eq.{pid}",
                "gallery_id": f"eq.{gallery_id}",
                "owner_id": f"eq.{photographer.user_id}",
                "deleted_at": "not.is.null",
            },
            single=True,
        )
        if not restored:
            skipped_ids.append(pid)
            continue
        restored_rows.append(restored)
        affected_ids.append(pid)
        await notify_cdn_revocation(
            gallery_id=gallery_id,
            tenant_id=photographer.user_id,
            photo_id=pid,
            revoked=False,
            current_version=compute_photo_object_version(restored),
            min_iat=now_sec,
        )

    serialized = (
        await serialize_admin_photos(db, storage, gallery, restored_rows)
        if restored_rows
        else []
    )
    return PhotosBulkRestoreOut(
        affected_ids=affected_ids,
        skipped_ids=skipped_ids,
        restored_count=len(affected_ids),
        photos=serialized,
    )


@router.post("/photos/bulk-permanent-delete", response_model=PhotosBulkPermanentDeleteOut)
async def bulk_permanently_delete_photos(
    gallery_id: str,
    payload: PhotosBulkPermanentDeleteIn,
    photographer: AuthenticatedPhotographer = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> PhotosBulkPermanentDeleteOut:
    """
    Elimina definitivamente múltiples fotografías que YA estén en la papelera.
    Exige confirmación explícita (`confirm=True`), borra originales/previews/thumbs en B2
    y purga el estado CDN de cada foto eliminada.
    """
    if not payload.confirm:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="La eliminación definitiva requiere confirmación explícita (confirm=true).",
        )

    await require_owned_gallery(db, gallery_id, photographer.user_id)
    target_ids = _dedupe_ids(payload.photo_ids)

    trashed_to_delete: list[dict[str, Any]] = []
    skipped_ids: list[str] = []
    for pid in target_ids:
        photo = await db.select(
            "photos",
            filters={
                "id": f"eq.{pid}",
                "gallery_id": f"eq.{gallery_id}",
                "owner_id": f"eq.{photographer.user_id}",
                "deleted_at": "not.is.null",
            },
            single=True,
        )
        if not photo:
            skipped_ids.append(pid)
            continue
        trashed_to_delete.append(photo)

    if not trashed_to_delete:
        return PhotosBulkPermanentDeleteOut(
            deleted_ids=[],
            skipped_ids=skipped_ids,
            failed_ids=[],
            deleted_count=0,
        )

    # Eliminación consistente por foto: si falla el borrado en B2 de una foto,
    # NO se borra su registro en Supabase (se conserva en papelera para reintento,
    # evitando archivos huérfanos facturables en Backblaze B2).
    deleted_ids: list[str] = []
    failed_ids: list[str] = []
    for p in trashed_to_delete:
        pid = p["id"]
        keys = await _collect_photo_b2_keys(db, [p])
        if keys:
            try:
                storage.delete_keys(keys)
            except Exception:
                failed_ids.append(pid)
                continue

        await db.delete(
            "photos",
            filters={
                "id": f"eq.{pid}",
                "gallery_id": f"eq.{gallery_id}",
                "owner_id": f"eq.{photographer.user_id}",
            },
        )
        deleted_ids.append(pid)
        await notify_cdn_revocation(
            gallery_id=gallery_id,
            tenant_id=photographer.user_id,
            photo_id=pid,
            revoked=True,
            object_version=compute_photo_object_version(p),
            purge_cache=True,
        )

    return PhotosBulkPermanentDeleteOut(
        deleted_ids=deleted_ids,
        skipped_ids=skipped_ids,
        failed_ids=failed_ids,
        deleted_count=len(deleted_ids),
    )


@router.delete("/photos/{photo_id}", status_code=status.HTTP_204_NO_CONTENT)
async def move_photo_to_trash(
    gallery_id: str,
    photo_id: str,
    photographer: AuthenticatedPhotographer = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
) -> None:
    """
    Eliminación recuperable (Papelera): conserva el archivo original en Backblaze B2.
    El trigger SQL (y limpieza defensiva) limpia cover_photo_id si esta foto era la portada.
    """
    gallery = await require_owned_gallery(db, gallery_id, photographer.user_id)
    now_iso = datetime.now(timezone.utc).isoformat()
    updated = await db.update(
        "photos",
        {
            "deleted_at": now_iso,
            "deleted_by": photographer.user_id,
            "updated_at": now_iso,
        },
        filters={
            "id": f"eq.{photo_id}",
            "gallery_id": f"eq.{gallery_id}",
            "owner_id": f"eq.{photographer.user_id}",
            "deleted_at": "is.null",
        },
        single=True,
    )
    if not updated:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Foto no encontrada.")
    if gallery.get("cover_photo_id") == photo_id:
        await db.update(
            "galleries",
            {"cover_photo_id": None},
            filters={"id": f"eq.{gallery_id}", "owner_id": f"eq.{photographer.user_id}"},
        )
    await notify_cdn_revocation(
        gallery_id=gallery_id,
        tenant_id=photographer.user_id,
        photo_id=photo_id,
        revoked=True,
    )


@router.get("/trash", response_model=list[AdminPhotoOut])
async def list_trashed_photos(
    gallery_id: str,
    photographer: AuthenticatedPhotographer = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> list[AdminPhotoOut]:
    gallery = await require_owned_gallery(db, gallery_id, photographer.user_id)
    trashed: list[dict[str, Any]] = await db.select(
        "photos",
        filters={"gallery_id": f"eq.{gallery_id}", "deleted_at": "not.is.null"},
        order="deleted_at.desc",
    )
    return await serialize_admin_photos(db, storage, gallery, trashed)


@router.post("/photos/{photo_id}/restore", response_model=AdminPhotoOut)
async def restore_photo_from_trash(
    gallery_id: str,
    photo_id: str,
    photographer: AuthenticatedPhotographer = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> AdminPhotoOut:
    gallery = await require_owned_gallery(db, gallery_id, photographer.user_id)
    restored = await db.update(
        "photos",
        {
            "deleted_at": None,
            "deleted_by": None,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        },
        filters={
            "id": f"eq.{photo_id}",
            "gallery_id": f"eq.{gallery_id}",
            "owner_id": f"eq.{photographer.user_id}",
            "deleted_at": "not.is.null",
        },
        single=True,
    )
    if not restored:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="La fotografía no se encuentra en la papelera.",
        )
    await notify_cdn_revocation(
        gallery_id=gallery_id,
        tenant_id=photographer.user_id,
        photo_id=photo_id,
        revoked=False,
        current_version=compute_photo_object_version(restored),
        min_iat=int(datetime.now(timezone.utc).timestamp()),
    )
    serialized = await serialize_admin_photos(db, storage, gallery, [restored])
    return serialized[0]


@router.delete("/photos/{photo_id}/permanent", status_code=status.HTTP_204_NO_CONTENT)
async def permanently_delete_photo(
    gallery_id: str,
    photo_id: str,
    photographer: AuthenticatedPhotographer = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> None:
    """Eliminación definitiva desde la papelera: borra archivos en Backblaze B2 y registro en BD."""
    await require_owned_gallery(db, gallery_id, photographer.user_id)
    photo = await db.select(
        "photos",
        filters={
            "id": f"eq.{photo_id}",
            "gallery_id": f"eq.{gallery_id}",
            "owner_id": f"eq.{photographer.user_id}",
            "deleted_at": "not.is.null",
        },
        single=True,
    )
    if not photo:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Solo se pueden eliminar definitivamente fotografías que estén en la papelera.",
        )

    keys = await _collect_photo_b2_keys(db, [photo])
    if keys:
        try:
            storage.delete_keys(keys)
        except Exception:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="No se pudieron eliminar todos los archivos en Backblaze B2. La fotografía se conservó en la papelera para reintentar.",
            )

    await db.delete(
        "photos",
        filters={"id": f"eq.{photo_id}", "owner_id": f"eq.{photographer.user_id}"},
    )
    await notify_cdn_revocation(
        gallery_id=gallery_id,
        tenant_id=photographer.user_id,
        photo_id=photo_id,
        revoked=True,
        object_version=compute_photo_object_version(photo),
        purge_cache=True,
    )


@router.delete("/trash/empty", status_code=status.HTTP_204_NO_CONTENT)
async def empty_trash(
    gallery_id: str,
    photographer: AuthenticatedPhotographer = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> None:
    await require_owned_gallery(db, gallery_id, photographer.user_id)
    trashed: list[dict[str, Any]] = await db.select(
        "photos",
        columns="id,preview_source,b2_original_key,b2_preview_key,b2_thumb_key,updated_at,created_at",
        filters={
            "gallery_id": f"eq.{gallery_id}",
            "owner_id": f"eq.{photographer.user_id}",
            "deleted_at": "not.is.null",
        },
    )
    if not trashed:
        return

    failed_count = 0
    for p in trashed:
        pid = p["id"]
        keys = await _collect_photo_b2_keys(db, [p])
        if keys:
            try:
                storage.delete_keys(keys)
            except Exception:
                failed_count += 1
                continue

        await db.delete(
            "photos",
            filters={
                "id": f"eq.{pid}",
                "gallery_id": f"eq.{gallery_id}",
                "owner_id": f"eq.{photographer.user_id}",
                "deleted_at": "not.is.null",
            },
        )
        await notify_cdn_revocation(
            gallery_id=gallery_id,
            tenant_id=photographer.user_id,
            photo_id=pid,
            revoked=True,
            object_version=compute_photo_object_version(p),
            purge_cache=True,
        )

    if failed_count > 0:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"No se pudieron eliminar {failed_count} fotografía(s) en Backblaze B2; permanecen en la papelera para reintentar.",
        )
