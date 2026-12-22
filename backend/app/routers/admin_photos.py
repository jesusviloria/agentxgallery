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
    PhotosReorderIn,
    PhotoUpdateIn,
)
from app.security.auth import AuthenticatedPhotographer, get_current_photographer
from app.security.sessions import _get_signing_secret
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

    updated = await db.update(
        "photos",
        {
            "preview_source": "manual_override",
            "processing_status": "pending",
            "processing_error": None,
        },
        filters={"id": f"eq.{photo_id}", "owner_id": f"eq.{photographer.user_id}"},
        single=True,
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


@router.delete("/photos/{photo_id}", status_code=status.HTTP_204_NO_CONTENT)
async def move_photo_to_trash(
    gallery_id: str,
    photo_id: str,
    photographer: AuthenticatedPhotographer = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
) -> None:
    """
    Eliminación recuperable (Papelera): conserva el archivo original en Backblaze B2.
    El trigger SQL limpia cover_photo_id si esta foto era la portada.
    """
    await require_owned_gallery(db, gallery_id, photographer.user_id)
    updated = await db.update(
        "photos",
        {
            "deleted_at": datetime.now(timezone.utc).isoformat(),
            "deleted_by": photographer.user_id,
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
        {"deleted_at": None, "deleted_by": None},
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

    keys = [
        k
        for k in (
            photo.get("b2_original_key"),
            photo.get("b2_preview_key"),
            photo.get("b2_thumb_key"),
        )
        if k
    ]
    if keys:
        storage.delete_keys(keys)

    await db.delete(
        "photos",
        filters={"id": f"eq.{photo_id}", "owner_id": f"eq.{photographer.user_id}"},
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
        columns="id,b2_original_key,b2_preview_key,b2_thumb_key",
        filters={
            "gallery_id": f"eq.{gallery_id}",
            "owner_id": f"eq.{photographer.user_id}",
            "deleted_at": "not.is.null",
        },
    )
    if not trashed:
        return
    keys: list[str] = []
    for p in trashed:
        for field in ("b2_original_key", "b2_preview_key", "b2_thumb_key"):
            if p.get(field):
                keys.append(p[field])
    if keys:
        storage.delete_keys(keys)

    await db.delete(
        "photos",
        filters={
            "gallery_id": f"eq.{gallery_id}",
            "owner_id": f"eq.{photographer.user_id}",
            "deleted_at": "not.is.null",
        },
    )
