from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.responses import JSONResponse, StreamingResponse
import zipstream

from app.config import get_settings
from app.db import SupabaseDB, get_db
from app.schemas.gallery import (
    BulkDownloadIn,
    BulkDownloadJobOut,
    PublicGalleryContent,
    PublicGalleryLanding,
    PublicPhotoOut,
    PublicUnlockIn,
    PublicUnlockOut,
    SingleDownloadIn,
    SingleDownloadOut,
)
from app.security.auth import (
    AuthenticatedUser,
    get_current_authenticated_user,
    get_optional_authenticated_user,
)
from app.security.passwords import verify_password
from app.security.ratelimit import unlock_rate_limiter
from app.security.sessions import (
    clear_gallery_session_cookie,
    generate_visitor_token,
    read_gallery_session_cookie,
    set_gallery_session_cookie,
)
from app.services.galleries import (
    build_commercial_out,
    can_download_photo,
    compute_blocked_reason,
    sign_photo_urls,
    validate_requested_quality,
)
from app.services.pwa_icons import ALLOWED_ICON_SIZES, get_or_generate_gallery_pwa_icon
from app.services.storage import StorageService, get_storage

router = APIRouter(prefix="/api/public/galleries", tags=["public-gallery"])


def _cover_version(gallery: dict[str, Any]) -> str:
    raw = str(gallery.get("cover_updated_at") or gallery.get("updated_at") or "0")
    return "".join(ch for ch in raw if ch.isalnum())[:16] or "0"


async def _get_gallery_by_token(db: SupabaseDB, token: str) -> dict[str, Any]:
    gallery = await db.select(
        "galleries",
        filters={"public_token": f"eq.{token}"},
        single=True,
    )
    if not gallery:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Esta galería no está disponible.",
        )
    return gallery


async def _get_gallery_visitor_record(
    db: SupabaseDB,
    gallery_id: str,
    visitor_user_id: str,
) -> dict[str, Any] | None:
    try:
        return await db.select(
            "gallery_visitors",
            filters={
                "gallery_id": f"eq.{gallery_id}",
                "visitor_user_id": f"eq.{visitor_user_id}",
            },
            single=True,
        )
    except Exception:
        return None


async def _record_registered_visitor_activity(
    db: SupabaseDB,
    gallery_id: str,
    visitor: AuthenticatedUser,
    *,
    increment_sessions: bool = False,
    increment_photos_viewed: bool = False,
) -> dict[str, Any] | None:
    now_iso = datetime.now(timezone.utc).isoformat()
    existing = await _get_gallery_visitor_record(db, gallery_id, visitor.user_id)
    if existing:
        if existing.get("is_blocked"):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Tu acceso a esta galería fue restringido por el fotógrafo.",
            )
        updates: dict[str, Any] = {"last_activity_at": now_iso}
        if increment_sessions:
            updates["sessions_count"] = int(existing.get("sessions_count") or 0) + 1
        if increment_photos_viewed:
            updates["photos_viewed_count"] = int(existing.get("photos_viewed_count") or 0) + 1
        try:
            return await db.update(
                "gallery_visitors",
                updates,
                filters={"id": f"eq.{existing['id']}"},
                single=True,
            )
        except Exception:
            return existing

    try:
        return await db.insert(
            "gallery_visitors",
            {
                "gallery_id": gallery_id,
                "visitor_user_id": visitor.user_id,
                "first_visited_at": now_iso,
                "last_activity_at": now_iso,
                "sessions_count": 1,
                "photos_viewed_count": 1 if increment_photos_viewed else 0,
            },
            single=True,
        )
    except Exception:
        return None


async def _require_unlocked_session(
    request: Request,
    db: SupabaseDB,
    gallery: dict[str, Any],
    visitor: AuthenticatedUser | None = None,
) -> tuple[str, dict[str, Any] | None]:
    blocked = compute_blocked_reason(gallery)
    if blocked:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=blocked)

    cookie = read_gallery_session_cookie(request, gallery["id"])
    if not cookie:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Debes acceder primero desde la pantalla de bienvenida.",
        )
    if int(cookie.get("tv", -1)) != int(gallery.get("token_version") or 1):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="La sesión caducó porque el acceso de la galería fue actualizado.",
        )

    vsid = str(cookie["vsid"])
    session_row = await db.select(
        "visitor_sessions",
        filters={"id": f"eq.{vsid}", "gallery_id": f"eq.{gallery['id']}"},
        single=True,
    )
    if not session_row:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Sesión de visitante inválida.",
        )

    visitor_record: dict[str, Any] | None = None
    if visitor is not None:
        visitor_record = await _record_registered_visitor_activity(db, gallery["id"], visitor)
        # Enlaza la sesión de navegación con la cuenta global del visitante
        if session_row.get("visitor_user_id") != visitor.user_id:
            try:
                await db.update(
                    "visitor_sessions",
                    {
                        "visitor_user_id": visitor.user_id,
                        "is_authenticated": True,
                        "last_seen_at": datetime.now(timezone.utc).isoformat(),
                    },
                    filters={"id": f"eq.{vsid}"},
                )
            except Exception:
                pass

    return vsid, visitor_record


# ---------------- PWA Dinámica por Galería (Manifest + Iconos desde Portada) ----------------


@router.get("/{token}/manifest.webmanifest")
async def get_gallery_pwa_manifest(
    token: str,
    request: Request,
    db: SupabaseDB = Depends(get_db),
) -> JSONResponse:
    """
    Manifest individual por galería para instalación PWA.
    start_url y scope apuntan exclusivamente a /g/{token}.
    En producción cross-origin (Cloudflare Pages + Railway), resuelve start_url/scope con PUBLIC_APP_URL
    y las URLs de iconos con el origen HTTPS real del backend.
    """
    gallery = await _get_gallery_by_token(db, token)
    blocked = compute_blocked_reason(gallery)
    title = gallery["title"] if not blocked else "AGENTX Gallery"
    short_name = title[:16].strip() or "Galería"
    v = _cover_version(gallery)
    settings = get_settings()

    use_abs = (
        settings.app_env == "production"
        and settings.public_app_url.startswith("https://")
    )
    if use_abs:
        public_base = settings.public_app_url.rstrip("/")
        proto = request.headers.get("x-forwarded-proto") or request.url.scheme
        host = request.headers.get("x-forwarded-host") or request.url.netloc
        api_base = f"{proto}://{host}".rstrip("/")
        start_url = f"{public_base}/g/{token}"
        scope = f"{public_base}/g/{token}"
        icon_prefix = f"{api_base}/api/public/galleries/{token}/pwa-icon"
    else:
        start_url = f"/g/{token}"
        scope = f"/g/{token}"
        icon_prefix = f"/api/public/galleries/{token}/pwa-icon"

    manifest = {
        "id": f"/g/{token}",
        "name": title,
        "short_name": short_name,
        "description": gallery.get("description") or gallery.get("welcome_message") or "Galería privada AGENTX Gallery",
        "start_url": start_url,
        "scope": scope,
        "display": "standalone",
        "orientation": "any",
        "background_color": "#000000",
        "theme_color": "#000000",
        "icons": [
            {
                "src": f"{icon_prefix}/192.png?v={v}",
                "sizes": "192x192",
                "type": "image/png",
                "purpose": "any maskable",
            },
            {
                "src": f"{icon_prefix}/512.png?v={v}",
                "sizes": "512x512",
                "type": "image/png",
                "purpose": "any maskable",
            },
        ],
    }
    return JSONResponse(
        content=manifest,
        media_type="application/manifest+json",
        headers={"Cache-Control": "no-cache"},
    )


@router.get("/{token}/pwa-icon/{size}.png")
async def get_gallery_pwa_icon(
    token: str,
    size: int,
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> Response:
    """
    Devuelve el icono PNG cuadrado derivado EXCLUSIVAMENTE de la portada seleccionada manualmente
    (cover_photo_id). Si no hay portada o la galería está bloqueada, devuelve el icono neutro oficial.
    """
    if size not in ALLOWED_ICON_SIZES:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Tamaño de icono no admitido.")

    gallery = await _get_gallery_by_token(db, token)
    blocked = compute_blocked_reason(gallery)

    cover_photo = None
    if not blocked and gallery.get("cover_photo_id"):
        cover_photo = await db.select(
            "photos",
            filters={
                "id": f"eq.{gallery['cover_photo_id']}",
                "gallery_id": f"eq.{gallery['id']}",
                "deleted_at": "is.null",
            },
            single=True,
        )

    png_bytes = get_or_generate_gallery_pwa_icon(
        storage,
        owner_id=gallery["owner_id"],
        gallery_id=gallery["id"],
        cover_photo=cover_photo,
        size=size,
    )
    return Response(
        content=png_bytes,
        media_type="image/png",
        headers={"Cache-Control": "public, max-age=86400"},
    )


# ---------------- Landing, Desbloqueo y Cierre de Sesión ----------------


@router.get("/{token}", response_model=PublicGalleryLanding)
async def get_public_landing(
    token: str,
    request: Request,
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> PublicGalleryLanding:
    gallery = await _get_gallery_by_token(db, token)
    blocked = compute_blocked_reason(gallery)

    cover_url: str | None = None
    has_cover = False
    if not blocked and gallery.get("cover_photo_id"):
        cover_photo = await db.select(
            "photos",
            filters={
                "id": f"eq.{gallery['cover_photo_id']}",
                "gallery_id": f"eq.{gallery['id']}",
                "deleted_at": "is.null",
            },
            single=True,
        )
        if cover_photo:
            has_cover = True
            thumb_url, preview_url = sign_photo_urls(
                storage,
                cover_photo,
                allow_original_fallback_for_display=True,
                gallery=gallery,
                actor_sub="cover:public",
            )
            cover_url = preview_url or thumb_url

    cookie = read_gallery_session_cookie(request, gallery["id"])
    unlocked = bool(
        not blocked
        and cookie
        and int(cookie.get("tv", -1)) == int(gallery.get("token_version") or 1)
    )

    downloads_enabled = bool(
        gallery.get("download_mode") != "none"
        and (gallery.get("allow_single_download") or gallery.get("allow_bulk_download"))
    )

    return PublicGalleryLanding(
        title=gallery["title"],
        description=gallery.get("description") or "",
        welcome_message=gallery["welcome_message"],
        access_mode=gallery["access_mode"],
        blocked_reason=blocked,
        unlocked=unlocked,
        cover_url=cover_url,
        has_cover=has_cover,
        cover_version=_cover_version(gallery),
        downloads_enabled=downloads_enabled,
        commercial=build_commercial_out(gallery),
    )


@router.post("/{token}/unlock", response_model=PublicUnlockOut)
async def unlock_public_gallery(
    token: str,
    payload: PublicUnlockIn,
    request: Request,
    response: Response,
    visitor: AuthenticatedUser | None = Depends(get_optional_authenticated_user),
    db: SupabaseDB = Depends(get_db),
) -> PublicUnlockOut:
    gallery = await _get_gallery_by_token(db, token)
    blocked = compute_blocked_reason(gallery)
    if blocked:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=blocked)

    if visitor is not None:
        existing_gv = await _get_gallery_visitor_record(db, gallery["id"], visitor.user_id)
        if existing_gv and existing_gv.get("is_blocked"):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Tu acceso a esta galería fue restringido por el fotógrafo.",
            )

    forwarded = request.headers.get("cf-connecting-ip") or request.headers.get("x-forwarded-for", "").split(",")[0].strip()
    client_ip = forwarded or (request.client.host if request.client else "unknown")
    rl_key = f"{client_ip}:{gallery['id']}"

    if gallery["access_mode"] == "pass":
        unlock_rate_limiter.check(rl_key)
        if not payload.password or not verify_password(payload.password, gallery.get("password_hash")):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Contraseña incorrecta",
            )
        unlock_rate_limiter.reset(rl_key)

    now_iso = datetime.now(timezone.utc).isoformat()
    existing_cookie = read_gallery_session_cookie(request, gallery["id"])
    visitor_session_id: str | None = None
    if existing_cookie and existing_cookie.get("vsid"):
        found = await db.select(
            "visitor_sessions",
            filters={
                "id": f"eq.{existing_cookie['vsid']}",
                "gallery_id": f"eq.{gallery['id']}",
            },
            single=True,
        )
        if found:
            visitor_session_id = found["id"]
            session_updates: dict[str, Any] = {"last_seen_at": now_iso}
            if visitor is not None:
                session_updates["visitor_user_id"] = visitor.user_id
                session_updates["is_authenticated"] = True
            try:
                await db.update("visitor_sessions", session_updates, filters={"id": f"eq.{visitor_session_id}"})
            except RuntimeError:
                await db.update("visitor_sessions", {"last_seen_at": now_iso}, filters={"id": f"eq.{visitor_session_id}"})

    if not visitor_session_id:
        _, token_hash = generate_visitor_token()
        ua = (request.headers.get("user-agent") or "")[:240]
        insert_data: dict[str, Any] = {
            "gallery_id": gallery["id"],
            "session_token_hash": token_hash,
            "user_agent": ua,
        }
        if visitor is not None:
            insert_data["visitor_user_id"] = visitor.user_id
            insert_data["is_authenticated"] = True
        try:
            created_session = await db.insert("visitor_sessions", insert_data, single=True)
        except RuntimeError:
            insert_data.pop("visitor_user_id", None)
            insert_data.pop("is_authenticated", None)
            created_session = await db.insert("visitor_sessions", insert_data, single=True)
        visitor_session_id = created_session["id"]

    if visitor is not None:
        await _record_registered_visitor_activity(db, gallery["id"], visitor, increment_sessions=True)

    event_payload: dict[str, Any] = {
        "gallery_id": gallery["id"],
        "visitor_session_id": visitor_session_id,
        "event_type": "visit",
        "photo_count": 1,
    }
    if visitor is not None:
        event_payload["visitor_user_id"] = visitor.user_id
    try:
        await db.insert("gallery_events", event_payload)
    except RuntimeError:
        event_payload.pop("visitor_user_id", None)
        await db.insert("gallery_events", event_payload)

    session_token = set_gallery_session_cookie(
        response,
        gallery_id=gallery["id"],
        visitor_session_id=visitor_session_id,
        token_version=int(gallery.get("token_version") or 1),
        ttl_hours=int(gallery.get("session_ttl_hours") or 168),
    )

    return PublicUnlockOut(
        unlocked=True,
        visitor_session_id=visitor_session_id,
        session_token=session_token,
    )


@router.post("/{token}/logout", status_code=status.HTTP_204_NO_CONTENT)
async def logout_public_gallery(
    token: str,
    response: Response,
    db: SupabaseDB = Depends(get_db),
) -> None:
    gallery = await _get_gallery_by_token(db, token)
    clear_gallery_session_cookie(response, gallery["id"])


# ---------------- Contenido, Vistas y Favoritos (Favoritos requieren cuenta) ----------------


@router.get("/{token}/photos", response_model=PublicGalleryContent)
async def get_public_gallery_photos(
    token: str,
    request: Request,
    visitor: AuthenticatedUser | None = Depends(get_optional_authenticated_user),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> PublicGalleryContent:
    gallery = await _get_gallery_by_token(db, token)
    _vsid, visitor_record = await _require_unlocked_session(request, db, gallery, visitor)

    raw_photos: list[dict[str, Any]] = await db.select(
        "photos",
        filters={"gallery_id": f"eq.{gallery['id']}", "deleted_at": "is.null"},
        order="sort_order.asc,created_at.asc",
    )

    fav_ids: list[str] = []
    if visitor is not None:
        try:
            fav_rows: list[dict[str, Any]] = await db.select(
                "favorites",
                columns="photo_id",
                filters={
                    "gallery_id": f"eq.{gallery['id']}",
                    "visitor_user_id": f"eq.{visitor.user_id}",
                },
            )
            fav_ids = [r["photo_id"] for r in fav_rows]
        except Exception:
            fav_ids = []

    download_revoked = bool(visitor_record and visitor_record.get("download_revoked"))

    actor_sub = f"user:{visitor.user_id}" if visitor is not None else f"vsid:{_vsid}"
    photos_out: list[PublicPhotoOut] = []
    for p in raw_photos:
        if p.get("processing_status") == "uploading":
            continue
        thumb_url, preview_url = sign_photo_urls(
            storage,
            p,
            allow_original_fallback_for_display=True,
            gallery=gallery,
            actor_sub=actor_sub,
        )
        photos_out.append(
            PublicPhotoOut(
                id=p["id"],
                original_filename=p["original_filename"],
                width=p.get("width"),
                height=p.get("height"),
                is_raw=bool(p.get("is_raw")),
                raw_format=p.get("raw_format"),
                processing_status=p["processing_status"],
                thumb_url=thumb_url,
                preview_url=preview_url,
                can_download=(not download_revoked) and can_download_photo(gallery, p),
            )
        )

    return PublicGalleryContent(
        title=gallery["title"],
        description=gallery.get("description") or "",
        welcome_message=gallery["welcome_message"],
        cover_version=_cover_version(gallery),
        download_mode=gallery["download_mode"],
        download_quality=gallery["download_quality"],
        allow_single_download=bool(gallery["allow_single_download"]) and not download_revoked,
        allow_bulk_download=bool(gallery["allow_bulk_download"]) and not download_revoked,
        allow_favorites=bool(gallery["allow_favorites"]),
        visitor_authenticated=visitor is not None,
        visitor_name=visitor.full_name if visitor else None,
        visitor_email=visitor.email if visitor else None,
        visitor_download_revoked=download_revoked,
        commercial=build_commercial_out(gallery),
        photos=photos_out,
        favorite_photo_ids=fav_ids,
    )


@router.post("/{token}/photos/{photo_id}/view", status_code=status.HTTP_204_NO_CONTENT)
async def record_photo_view(
    token: str,
    photo_id: str,
    request: Request,
    visitor: AuthenticatedUser | None = Depends(get_optional_authenticated_user),
    db: SupabaseDB = Depends(get_db),
) -> None:
    gallery = await _get_gallery_by_token(db, token)
    vsid, _ = await _require_unlocked_session(request, db, gallery, visitor)
    photo = await db.select(
        "photos",
        columns="id",
        filters={
            "id": f"eq.{photo_id}",
            "gallery_id": f"eq.{gallery['id']}",
            "deleted_at": "is.null",
        },
        single=True,
    )
    if not photo:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Foto no encontrada.")
    if visitor is not None:
        await _record_registered_visitor_activity(
            db, gallery["id"], visitor, increment_photos_viewed=True
        )
        try:
            await db.insert(
                "gallery_events",
                {
                    "gallery_id": gallery["id"],
                    "photo_id": photo_id,
                    "visitor_session_id": vsid,
                    "visitor_user_id": visitor.user_id,
                    "event_type": "photo_view",
                    "photo_count": 1,
                },
            )
        except Exception:
            pass


@router.post("/{token}/favorites/{photo_id}", status_code=status.HTTP_204_NO_CONTENT)
async def add_favorite(
    token: str,
    photo_id: str,
    request: Request,
    visitor: AuthenticatedUser = Depends(get_current_authenticated_user),
    db: SupabaseDB = Depends(get_db),
) -> None:
    """Registrar Me gusta exige cuenta de visitante autenticada (nunca anónima)."""
    gallery = await _get_gallery_by_token(db, token)
    vsid, _ = await _require_unlocked_session(request, db, gallery, visitor)
    if not gallery.get("allow_favorites"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Las favoritas están desactivadas en esta galería.",
        )

    photo = await db.select(
        "photos",
        columns="id",
        filters={
            "id": f"eq.{photo_id}",
            "gallery_id": f"eq.{gallery['id']}",
            "deleted_at": "is.null",
        },
        single=True,
    )
    if not photo:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Foto no encontrada.")

    # Evita duplicados por cuenta global (visitor_user_id)
    existing = await db.select(
        "favorites",
        columns="id",
        filters={
            "gallery_id": f"eq.{gallery['id']}",
            "photo_id": f"eq.{photo_id}",
            "visitor_user_id": f"eq.{visitor.user_id}",
        },
        single=True,
    )
    if existing:
        return

    await db.insert(
        "favorites",
        {
            "gallery_id": gallery["id"],
            "photo_id": photo_id,
            "visitor_session_id": vsid,
            "visitor_user_id": visitor.user_id,
        },
        upsert=True,
        on_conflict="photo_id,visitor_session_id",
    )


@router.delete("/{token}/favorites/{photo_id}", status_code=status.HTTP_204_NO_CONTENT)
async def remove_favorite(
    token: str,
    photo_id: str,
    request: Request,
    visitor: AuthenticatedUser = Depends(get_current_authenticated_user),
    db: SupabaseDB = Depends(get_db),
) -> None:
    """Quitar Me gusta exige cuenta de visitante autenticada."""
    gallery = await _get_gallery_by_token(db, token)
    await _require_unlocked_session(request, db, gallery, visitor)
    if not gallery.get("allow_favorites"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Las favoritas están desactivadas en esta galería.",
        )

    await db.delete(
        "favorites",
        filters={
            "gallery_id": f"eq.{gallery['id']}",
            "photo_id": f"eq.{photo_id}",
            "visitor_user_id": f"eq.{visitor.user_id}",
        },
    )


# ---------------- Descargas (EXIGEN cuenta de visitante + permisos de galería + no revocado) ----------------


@router.post("/{token}/downloads/single", response_model=SingleDownloadOut)
async def download_single_photo(
    token: str,
    payload: SingleDownloadIn,
    request: Request,
    visitor: AuthenticatedUser = Depends(get_current_authenticated_user),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> SingleDownloadOut:
    gallery = await _get_gallery_by_token(db, token)
    vsid, visitor_record = await _require_unlocked_session(request, db, gallery, visitor)

    if visitor_record and visitor_record.get("download_revoked"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="El fotógrafo revocó tus permisos de descarga en esta galería.",
        )

    if not gallery.get("allow_single_download"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Descarga individual desactivada.",
        )

    quality = validate_requested_quality(gallery, payload.quality)

    photo = await db.select(
        "photos",
        filters={
            "id": f"eq.{payload.photo_id}",
            "gallery_id": f"eq.{gallery['id']}",
            "deleted_at": "is.null",
        },
        single=True,
    )
    if not photo:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Foto no encontrada.")

    if not can_download_photo(gallery, photo):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Descarga no autorizada para esta fotografía.",
        )

    if quality == "opt":
        if not photo.get("b2_preview_key"):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="La versión optimizada todavía se está procesando.",
            )
        target_key = photo["b2_preview_key"]
        stem = Path(photo["original_filename"]).stem
        download_filename = f"{stem}_optimizada.webp"
    else:
        target_key = photo["b2_original_key"]
        download_filename = photo["original_filename"]

    settings = get_settings()
    url = storage.presign_get(
        target_key,
        settings.presign_download_ttl_seconds,
        download_filename=download_filename,
    )

    event_payload: dict[str, Any] = {
        "gallery_id": gallery["id"],
        "photo_id": photo["id"],
        "visitor_session_id": vsid,
        "visitor_user_id": visitor.user_id,
        "event_type": "download_single",
        "quality": quality,
        "photo_count": 1,
    }
    try:
        await db.insert("gallery_events", event_payload)
    except RuntimeError:
        event_payload.pop("visitor_user_id", None)
        await db.insert("gallery_events", event_payload)

    return SingleDownloadOut(
        download_url=url,
        filename=download_filename,
        quality=quality,  # type: ignore[arg-type]
    )


async def _resolve_bulk_photos(
    db: SupabaseDB,
    gallery: dict[str, Any],
    visitor_user_id: str,
    only_favorites: bool,
) -> list[dict[str, Any]]:
    raw_photos: list[dict[str, Any]] = await db.select(
        "photos",
        filters={"gallery_id": f"eq.{gallery['id']}", "deleted_at": "is.null"},
        order="sort_order.asc,created_at.asc",
    )
    allowed = [
        p
        for p in raw_photos
        if p.get("processing_status") != "uploading" and can_download_photo(gallery, p)
    ]
    if only_favorites:
        fav_rows: list[dict[str, Any]] = await db.select(
            "favorites",
            columns="photo_id",
            filters={
                "gallery_id": f"eq.{gallery['id']}",
                "visitor_user_id": f"eq.{visitor_user_id}",
            },
        )
        fav_set = {r["photo_id"] for r in fav_rows}
        allowed = [p for p in allowed if p["id"] in fav_set]
    return allowed


@router.post("/{token}/downloads/bulk")
async def download_bulk_stream(
    token: str,
    payload: BulkDownloadIn,
    request: Request,
    visitor: AuthenticatedUser = Depends(get_current_authenticated_user),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
):
    gallery = await _get_gallery_by_token(db, token)
    vsid, visitor_record = await _require_unlocked_session(request, db, gallery, visitor)

    if visitor_record and visitor_record.get("download_revoked"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="El fotógrafo revocó tus permisos de descarga en esta galería.",
        )

    if not gallery.get("allow_bulk_download"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Descarga masiva desactivada.",
        )

    quality = validate_requested_quality(gallery, payload.quality)
    photos = await _resolve_bulk_photos(db, gallery, visitor.user_id, payload.only_favorites)
    if not photos:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="No hay fotografías autorizadas para descargar.",
        )

    settings = get_settings()
    total_bytes = sum(int(p.get("size_bytes") or 0) for p in photos)
    if (
        len(photos) > settings.bulk_stream_max_files
        or (quality == "orig" and total_bytes > settings.bulk_stream_max_bytes)
    ):
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail="El volumen supera el límite de descarga inmediata. Usa descarga masiva en segundo plano.",
        )

    entries: list[tuple[str, str]] = []
    used_names: set[str] = set()
    for idx, p in enumerate(photos, start=1):
        if quality == "opt":
            key = p.get("b2_preview_key")
            if not key:
                continue
            base_name = f"{Path(p['original_filename']).stem}_opt.webp"
        else:
            key = p["b2_original_key"]
            base_name = p["original_filename"]

        arcname = base_name
        if arcname in used_names:
            stem = Path(base_name).stem
            suffix = Path(base_name).suffix
            arcname = f"{stem}_{idx}{suffix}"
        used_names.add(arcname)
        entries.append((arcname, key))

    if not entries:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Las versiones optimizadas aún están procesándose.",
        )

    event_payload: dict[str, Any] = {
        "gallery_id": gallery["id"],
        "visitor_session_id": vsid,
        "visitor_user_id": visitor.user_id,
        "event_type": "download_bulk",
        "quality": quality,
        "photo_count": len(entries),
    }
    try:
        await db.insert("gallery_events", event_payload)
    except RuntimeError:
        event_payload.pop("visitor_user_id", None)
        await db.insert("gallery_events", event_payload)

    zs = zipstream.ZipStream(compress_type=zipstream.ZIP_STORED)
    for arcname, key in entries:
        zs.add(storage.stream_object(key), arcname=arcname)

    safe_title = (
        "".join(c if c.isalnum() or c in (" ", "-", "_") else "" for c in gallery["title"]).strip()
        or "galeria"
    )
    zip_filename = f"{safe_title}_{quality}.zip"
    encoded = quote(zip_filename)

    return StreamingResponse(
        zs,
        media_type="application/zip",
        headers={
            "Content-Disposition": f"attachment; filename=\"{zip_filename}\"; filename*=UTF-8''{encoded}",
            "Cache-Control": "no-store",
        },
    )


@router.post("/{token}/downloads/bulk/jobs", response_model=BulkDownloadJobOut, status_code=status.HTTP_202_ACCEPTED)
async def create_bulk_download_job(
    token: str,
    payload: BulkDownloadIn,
    request: Request,
    visitor: AuthenticatedUser = Depends(get_current_authenticated_user),
    db: SupabaseDB = Depends(get_db),
) -> BulkDownloadJobOut:
    gallery = await _get_gallery_by_token(db, token)
    vsid, visitor_record = await _require_unlocked_session(request, db, gallery, visitor)

    if visitor_record and visitor_record.get("download_revoked"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="El fotógrafo revocó tus permisos de descarga en esta galería.",
        )

    if not gallery.get("allow_bulk_download"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Descarga masiva desactivada.",
        )

    quality = validate_requested_quality(gallery, payload.quality)
    photos = await _resolve_bulk_photos(db, gallery, visitor.user_id, payload.only_favorites)
    if not photos:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="No hay fotografías autorizadas para descargar.",
        )

    photo_ids = [p["id"] for p in photos]
    total_bytes = sum(int(p.get("size_bytes") or 0) for p in photos)

    job = await db.insert(
        "download_jobs",
        {
            "gallery_id": gallery["id"],
            "visitor_session_id": vsid,
            "quality": quality,
            "only_favorites": payload.only_favorites,
            "photo_ids": photo_ids,
            "total_files": len(photo_ids),
            "total_bytes": total_bytes,
            "status": "queued",
        },
        single=True,
    )

    return BulkDownloadJobOut(
        job_id=job["id"],
        status=job["status"],
        total_files=int(job["total_files"]),
        total_bytes=int(job["total_bytes"]),
    )


@router.get("/{token}/downloads/bulk/jobs/{job_id}", response_model=BulkDownloadJobOut)
async def get_bulk_download_job(
    token: str,
    job_id: str,
    request: Request,
    visitor: AuthenticatedUser = Depends(get_current_authenticated_user),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> BulkDownloadJobOut:
    gallery = await _get_gallery_by_token(db, token)
    vsid, visitor_record = await _require_unlocked_session(request, db, gallery, visitor)

    if visitor_record and visitor_record.get("download_revoked"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="El fotógrafo revocó tus permisos de descarga en esta galería.",
        )

    job = await db.select(
        "download_jobs",
        filters={
            "id": f"eq.{job_id}",
            "gallery_id": f"eq.{gallery['id']}",
            "visitor_session_id": f"eq.{vsid}",
        },
        single=True,
    )
    if not job:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Trabajo de descarga no encontrado.")

    download_url = None
    if job["status"] == "ready" and job.get("b2_archive_key"):
        settings = get_settings()
        safe_title = (
            "".join(c if c.isalnum() or c in (" ", "-", "_") else "" for c in gallery["title"]).strip()
            or "galeria"
        )
        download_url = storage.presign_get(
            job["b2_archive_key"],
            settings.presign_download_ttl_seconds,
            download_filename=f"{safe_title}_{job['quality']}.zip",
        )

    return BulkDownloadJobOut(
        job_id=job["id"],
        status=job["status"],
        total_files=int(job["total_files"]),
        total_bytes=int(job["total_bytes"]),
        download_url=download_url,
        error_message=job.get("error_message"),
    )
