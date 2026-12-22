from collections import Counter
from datetime import date, datetime, timezone
import secrets
from typing import Any
from fastapi import HTTPException, status

from app.config import get_settings
from app.db import SupabaseDB
from app.schemas.gallery import AdminPhotoOut, CommercialInfoOut, GalleryStats
from app.services.cdn_tokens import build_cdn_media_url, compute_photo_object_version
from app.services.payments import evaluate_commercial_state
from app.services.storage import StorageService


def generate_public_token() -> str:
    return secrets.token_urlsafe(16)


def build_commercial_out(gallery: dict[str, Any]) -> CommercialInfoOut:
    state = evaluate_commercial_state(gallery)
    return CommercialInfoOut(
        access_status=state.access_status,  # type: ignore[arg-type]
        subscription_status=state.subscription_status,  # type: ignore[arg-type]
        free_access_started_at=state.free_access_started_at,
        free_access_ends_at=state.free_access_ends_at,
        next_billing_date=state.next_billing_date,
        days_remaining=state.days_remaining,
        is_expiring_soon=state.is_expiring_soon,
        monthly_price_cop=state.monthly_price_cop,
        visitor_notice=state.visitor_notice,
    )


def compute_blocked_reason(gallery: dict[str, Any]) -> str | None:
    if gallery.get("status") != "pub":
        return "Esta galería no está disponible."
    if gallery.get("is_revoked"):
        return "Este enlace fue revocado."
    expires_at = gallery.get("expires_at")
    if expires_at:
        exp_date = date.fromisoformat(str(expires_at)[:10])
        today = datetime.now(timezone.utc).date()
        if exp_date < today:
            return "Este enlace ya expiró."
    commercial = evaluate_commercial_state(gallery)
    if commercial.is_blocked:
        return commercial.blocked_message or "El acceso a esta galería no está activo."
    return None


def can_download_photo(gallery: dict[str, Any], photo: dict[str, Any]) -> bool:
    mode = gallery.get("download_mode")
    if mode == "none":
        return False
    if mode == "all":
        return True
    if mode == "sel":
        return bool(photo.get("download_allowed"))
    return False


def validate_requested_quality(gallery: dict[str, Any], requested: str) -> str:
    allowed = gallery.get("download_quality", "both")
    if allowed == "both":
        return requested
    if allowed != requested:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Esta galería solo permite descargas en calidad '{allowed}'.",
        )
    return requested


async def compute_gallery_stats(db: SupabaseDB, gallery_id: str) -> GalleryStats:
    photo_rows: list[dict[str, Any]] = await db.select(
        "photos",
        columns="id,size_bytes,deleted_at",
        filters={"gallery_id": f"eq.{gallery_id}"},
    )
    photos_active = 0
    photos_trashed = 0
    storage_bytes = 0
    for p in photo_rows:
        storage_bytes += int(p.get("size_bytes") or 0)
        if p.get("deleted_at") is None:
            photos_active += 1
        else:
            photos_trashed += 1

    unique_sessions = await db.count(
        "visitor_sessions",
        filters={"gallery_id": f"eq.{gallery_id}"},
    )

    registered_visitors = 0
    try:
        registered_visitors = await db.count(
            "gallery_visitors",
            filters={"gallery_id": f"eq.{gallery_id}"},
        )
    except Exception:
        registered_visitors = 0

    fav_rows: list[dict[str, Any]] = await db.select(
        "favorites",
        columns="photo_id",
        filters={"gallery_id": f"eq.{gallery_id}"},
    )
    event_rows: list[dict[str, Any]] = await db.select(
        "gallery_events",
        columns="event_type,photo_count",
        filters={"gallery_id": f"eq.{gallery_id}"},
    )

    visits = 0
    downloads_single = 0
    downloads_bulk = 0
    downloads_total_files = 0
    for ev in event_rows:
        et = ev.get("event_type")
        cnt = int(ev.get("photo_count") or 1)
        if et == "visit":
            visits += 1
        elif et == "download_single":
            downloads_single += 1
            downloads_total_files += cnt
        elif et == "download_bulk":
            downloads_bulk += 1
            downloads_total_files += cnt

    distinct_fav_photos = len({r["photo_id"] for r in fav_rows})
    return GalleryStats(
        visits=visits,
        unique_sessions=unique_sessions,
        registered_visitors=registered_visitors,
        photos=photos_active,
        trashed_photos=photos_trashed,
        storage_bytes=storage_bytes,
        favorites_photos_count=distinct_fav_photos,
        favorites_marks_count=len(fav_rows),
        downloads_single=downloads_single,
        downloads_bulk=downloads_bulk,
        downloads_total_files=downloads_total_files,
    )


def sign_photo_urls(
    storage: StorageService,
    photo: dict[str, Any],
    *,
    allow_original_fallback_for_display: bool = False,
    gallery: dict[str, Any] | None = None,
    actor_sub: str = "visitor:session",
) -> tuple[str | None, str | None]:
    settings = get_settings()
    if photo.get("deleted_at") is not None:
        return None, None
    if photo.get("processing_status") in ("uploading", "failed"):
        return None, None

    thumb_key = photo.get("b2_thumb_key")
    preview_key = photo.get("b2_preview_key")

    # AGENTX GALLERY 2.1: Private Preview CDN (Cloudflare Workers + Ed25519)
    # Solo se distribuyen thumbnails y previews WebP en estado 'ready' (nunca originales ni en reproceso 'pending').
    if (
        settings.cdn_configured
        and photo.get("processing_status") == "ready"
        and photo.get("owner_id")
        and photo.get("gallery_id")
        and photo.get("id")
        and (thumb_key or preview_key)
    ):
        obj_ver = compute_photo_object_version(photo)
        token_version = int((gallery or {}).get("token_version") or 1)
        tenant_id = str(photo["owner_id"])
        gallery_id = str(photo["gallery_id"])
        photo_id = str(photo["id"])

        thumb_url = (
            build_cdn_media_url(
                settings=settings,
                actor_sub=actor_sub,
                tenant_id=tenant_id,
                gallery_id=gallery_id,
                photo_id=photo_id,
                variant="thumb",
                object_version=obj_ver,
                token_version=token_version,
            )
            if thumb_key
            else None
        )
        preview_url = (
            build_cdn_media_url(
                settings=settings,
                actor_sub=actor_sub,
                tenant_id=tenant_id,
                gallery_id=gallery_id,
                photo_id=photo_id,
                variant="preview",
                object_version=obj_ver,
                token_version=token_version,
            )
            if preview_key
            else None
        )
        return thumb_url, preview_url

    if not settings.b2_configured:
        return None, None

    ttl = settings.presign_view_ttl_seconds
    thumb_url = storage.presign_get(thumb_key, ttl) if thumb_key else None
    preview_url = storage.presign_get(preview_key, ttl) if preview_key else None

    if allow_original_fallback_for_display and not photo.get("is_raw"):
        orig_key = photo.get("b2_original_key")
        if orig_key and not preview_url and photo.get("mime_type") in (
            "image/jpeg",
            "image/png",
            "image/webp",
        ):
            preview_url = storage.presign_get(orig_key, ttl)
            if not thumb_url:
                thumb_url = preview_url

    return thumb_url, preview_url


async def serialize_admin_photos(
    db: SupabaseDB,
    storage: StorageService,
    gallery: dict[str, Any],
    photos: list[dict[str, Any]],
) -> list[AdminPhotoOut]:
    fav_rows: list[dict[str, Any]] = await db.select(
        "favorites",
        columns="photo_id",
        filters={"gallery_id": f"eq.{gallery['id']}"},
    )
    fav_counts = Counter(r["photo_id"] for r in fav_rows)
    cover_id = gallery.get("cover_photo_id")
    owner_actor = f"owner:{gallery.get('owner_id', 'studio')}"

    result: list[AdminPhotoOut] = []
    for p in photos:
        thumb_url, preview_url = sign_photo_urls(
            storage,
            p,
            allow_original_fallback_for_display=True,
            gallery=gallery,
            actor_sub=owner_actor,
        )
        result.append(
            AdminPhotoOut(
                id=p["id"],
                gallery_id=p["gallery_id"],
                drive_asset_id=p.get("drive_asset_id"),
                original_filename=p["original_filename"],
                mime_type=p["mime_type"],
                size_bytes=int(p["size_bytes"]),
                width=p.get("width"),
                height=p.get("height"),
                is_raw=bool(p.get("is_raw")),
                raw_format=p.get("raw_format"),
                preview_source=p.get("preview_source") or "auto",
                processing_status=p["processing_status"],
                processing_error=p.get("processing_error"),
                sort_order=int(p.get("sort_order") or 0),
                download_allowed=bool(p.get("download_allowed")),
                is_cover=(cover_id == p["id"]),
                favorite_count=fav_counts.get(p["id"], 0),
                thumb_url=thumb_url,
                preview_url=preview_url,
                deleted_at=p.get("deleted_at"),
                created_at=p["created_at"],
            )
        )
    return result


async def require_owned_gallery(
    db: SupabaseDB,
    gallery_id: str,
    owner_id: str,
) -> dict[str, Any]:
    gallery = await db.select(
        "galleries",
        filters={"id": f"eq.{gallery_id}", "owner_id": f"eq.{owner_id}"},
        single=True,
    )
    if not gallery:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Galería no encontrada.",
        )
    return gallery
