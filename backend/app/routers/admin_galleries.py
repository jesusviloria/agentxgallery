from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from typing import Any
from fastapi import APIRouter, Depends, HTTPException, status

from app.config import get_settings
from app.db import SupabaseDB, get_db
from app.schemas.gallery import (
    AdminFavoritePhotoItem,
    AdminFavoritesReport,
    AdminGalleryDetail,
    AdminGallerySummary,
    AdminGalleryVisitorsReport,
    CoverUpdateIn,
    DownloadHistoryItem,
    FavoriteSessionBreakdown,
    GalleryCreateIn,
    GalleryUpdateIn,
    GalleryVisitorItem,
    StudioDashboardActivity,
    StudioDashboardOut,
    VisitorPermissionUpdateIn,
)
from app.security.auth import AuthenticatedUser, get_current_photographer
from app.security.passwords import hash_password
from app.services.cdn_tokens import notify_cdn_revocation
from app.services.galleries import (
    build_commercial_out,
    compute_gallery_stats,
    generate_public_token,
    require_owned_gallery,
    serialize_admin_photos,
    sign_photo_urls,
)
from app.services.storage import StorageService, get_storage

router = APIRouter(prefix="/api/admin", tags=["admin-galleries"])


async def _build_summary(
    db: SupabaseDB,
    storage: StorageService,
    g: dict[str, Any],
) -> AdminGallerySummary:
    stats = await compute_gallery_stats(db, g["id"])
    cover_thumb_url = None
    if g.get("cover_photo_id"):
        cover_photo = await db.select(
            "photos",
            filters={"id": f"eq.{g['cover_photo_id']}", "deleted_at": "is.null"},
            single=True,
        )
        if cover_photo:
            cover_thumb_url, _ = sign_photo_urls(
                storage,
                cover_photo,
                allow_original_fallback_for_display=True,
                gallery=g,
                actor_sub=f"owner:{g.get('owner_id', 'studio')}",
            )

    return AdminGallerySummary(
        id=g["id"],
        public_token=g["public_token"],
        title=g["title"],
        description=g.get("description") or "",
        welcome_message=g["welcome_message"],
        cover_photo_id=g.get("cover_photo_id"),
        cover_thumb_url=cover_thumb_url,
        cover_updated_at=g.get("cover_updated_at") or g.get("updated_at"),
        status=g["status"],
        access_mode=g["access_mode"],
        has_password=bool(g.get("password_hash")),
        expires_at=g.get("expires_at"),
        is_revoked=bool(g.get("is_revoked")),
        download_mode=g["download_mode"],
        download_quality=g["download_quality"],
        allow_single_download=bool(g.get("allow_single_download")),
        allow_bulk_download=bool(g.get("allow_bulk_download")),
        allow_favorites=bool(g.get("allow_favorites")),
        session_ttl_hours=int(g.get("session_ttl_hours") or 168),
        commercial=build_commercial_out(g),
        stats=stats,
        created_at=g["created_at"],
        updated_at=g["updated_at"],
    )


@router.get("/dashboard", response_model=StudioDashboardOut)
async def get_studio_dashboard(
    photographer: AuthenticatedUser = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> StudioDashboardOut:
    """Resumen global para el inicio de AGENTX STUDIO (estrictamente aislado al fotógrafo)."""
    rows: list[dict[str, Any]] = await db.select(
        "galleries",
        filters={"owner_id": f"eq.{photographer.user_id}"},
        order="created_at.desc",
    )
    summaries = [await _build_summary(db, storage, g) for g in rows]
    galleries_by_id = {g["id"]: g for g in rows}

    storage_quota = 53_687_091_200
    try:
        prof = await db.select(
            "user_profiles",
            columns="storage_quota_bytes",
            filters={"id": f"eq.{photographer.user_id}"},
            single=True,
        )
        if prof and prof.get("storage_quota_bytes"):
            storage_quota = int(prof["storage_quota_bytes"])
    except Exception:
        pass

    recent_activity: list[StudioDashboardActivity] = []
    if rows:
        gid_list = ",".join(g["id"] for g in rows[:50])
        try:
            events: list[dict[str, Any]] = await db.select(
                "gallery_events",
                filters={"gallery_id": f"in.({gid_list})"},
                order="created_at.desc",
                limit=15,
            )
            visitor_ids = list({e["visitor_user_id"] for e in events if e.get("visitor_user_id")})
            names_by_id: dict[str, str] = {}
            if visitor_ids:
                profs: list[dict[str, Any]] = await db.select(
                    "user_profiles",
                    columns="id,full_name,email",
                    filters={"id": f"in.({','.join(visitor_ids)})"},
                )
                for p in profs:
                    names_by_id[p["id"]] = p.get("full_name") or p.get("email") or "Visitante"

            for ev in events:
                g = galleries_by_id.get(ev["gallery_id"])
                if not g:
                    continue
                recent_activity.append(
                    StudioDashboardActivity(
                        event_type=ev["event_type"],
                        gallery_id=ev["gallery_id"],
                        gallery_title=g["title"],
                        visitor_name=names_by_id.get(ev.get("visitor_user_id") or ""),
                        quality=ev.get("quality"),
                        photo_count=int(ev.get("photo_count") or 1),
                        created_at=ev["created_at"],
                    )
                )
        except Exception:
            recent_activity = []

    expiring_soon = [
        s for s in summaries if s.commercial.is_expiring_soon or s.commercial.access_status == "expired"
    ]

    return StudioDashboardOut(
        total_galleries=len(summaries),
        published_galleries=sum(1 for s in summaries if s.status == "pub"),
        total_photos=sum(s.stats.photos for s in summaries),
        total_storage_bytes=sum(s.stats.storage_bytes for s in summaries),
        storage_quota_bytes=storage_quota,
        total_visitors=sum(
            max(s.stats.registered_visitors, s.stats.unique_sessions) for s in summaries
        ),
        total_downloads=sum(s.stats.downloads_total_files for s in summaries),
        expiring_soon_galleries=expiring_soon[:10],
        recent_activity=recent_activity,
    )


@router.get("/galleries", response_model=list[AdminGallerySummary])
async def list_galleries(
    photographer: AuthenticatedUser = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> list[AdminGallerySummary]:
    rows: list[dict[str, Any]] = await db.select(
        "galleries",
        filters={"owner_id": f"eq.{photographer.user_id}"},
        order="created_at.desc",
    )
    return [await _build_summary(db, storage, g) for g in rows]


@router.post("/galleries", response_model=AdminGalleryDetail, status_code=status.HTTP_201_CREATED)
async def create_gallery(
    payload: GalleryCreateIn,
    photographer: AuthenticatedUser = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> AdminGalleryDetail:
    settings = get_settings()
    now = datetime.now(timezone.utc)
    free_end = now + timedelta(days=settings.gallery_free_days)
    grace_end = free_end + timedelta(days=settings.gallery_grace_days)

    row_payload: dict[str, Any] = {
        "owner_id": photographer.user_id,
        "public_token": generate_public_token(),
        "title": payload.title.strip(),
        "description": payload.description.strip(),
        "welcome_message": payload.welcome_message.strip() or "Tus fotografías están listas.",
        "cover_photo_id": None,  # REGLA CRÍTICA: nunca automática
        "status": "draft",
        "access_mode": "pass",
        "free_access_started_at": now.isoformat(),
        "free_access_ends_at": free_end.isoformat(),
        "grace_period_ends_at": grace_end.isoformat(),
        "access_status": "free_active",
        "subscription_status": "none",
        "cover_updated_at": now.isoformat(),
        "session_ttl_hours": 168,
    }
    try:
        created = await db.insert("galleries", row_payload, single=True)
    except RuntimeError:
        # Compatibilidad si la migración 0002 todavía no fue ejecutada
        minimal = {
            "owner_id": photographer.user_id,
            "public_token": row_payload["public_token"],
            "title": row_payload["title"],
            "welcome_message": row_payload["welcome_message"],
            "cover_photo_id": None,
            "status": "draft",
            "access_mode": "pass",
        }
        created = await db.insert("galleries", minimal, single=True)

    summary = await _build_summary(db, storage, created)
    return AdminGalleryDetail(**summary.model_dump(), cover_preview_url=None, photos=[])


@router.get("/galleries/{gallery_id}", response_model=AdminGalleryDetail)
async def get_gallery_detail(
    gallery_id: str,
    photographer: AuthenticatedUser = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> AdminGalleryDetail:
    gallery = await require_owned_gallery(db, gallery_id, photographer.user_id)
    photos_raw: list[dict[str, Any]] = await db.select(
        "photos",
        filters={"gallery_id": f"eq.{gallery_id}", "deleted_at": "is.null"},
        order="sort_order.asc,created_at.asc",
    )
    photos = await serialize_admin_photos(db, storage, gallery, photos_raw)
    summary = await _build_summary(db, storage, gallery)

    cover_preview_url = None
    if gallery.get("cover_photo_id"):
        for p in photos:
            if p.id == gallery["cover_photo_id"]:
                cover_preview_url = p.preview_url or p.thumb_url
                break

    return AdminGalleryDetail(
        **summary.model_dump(),
        cover_preview_url=cover_preview_url,
        photos=photos,
    )


@router.patch("/galleries/{gallery_id}", response_model=AdminGalleryDetail)
async def update_gallery(
    gallery_id: str,
    payload: GalleryUpdateIn,
    photographer: AuthenticatedUser = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> AdminGalleryDetail:
    gallery = await require_owned_gallery(db, gallery_id, photographer.user_id)
    updates: dict[str, Any] = {}
    bump_token_version = False

    if payload.title is not None:
        updates["title"] = payload.title.strip()
    if payload.description is not None:
        updates["description"] = payload.description.strip()
    if payload.welcome_message is not None:
        updates["welcome_message"] = payload.welcome_message.strip()
    if payload.status is not None:
        updates["status"] = payload.status
        if payload.status == "off":
            bump_token_version = True
    if payload.access_mode is not None:
        updates["access_mode"] = payload.access_mode
    if payload.password is not None:
        updates["password_hash"] = hash_password(payload.password)
        bump_token_version = True
    elif payload.clear_password:
        updates["password_hash"] = None
        bump_token_version = True

    if payload.clear_expires_at:
        updates["expires_at"] = None
    elif payload.expires_at is not None:
        updates["expires_at"] = payload.expires_at.isoformat()

    if payload.is_revoked is not None:
        updates["is_revoked"] = payload.is_revoked
        if payload.is_revoked:
            bump_token_version = True

    if payload.download_mode is not None:
        updates["download_mode"] = payload.download_mode
    if payload.download_quality is not None:
        updates["download_quality"] = payload.download_quality
    if payload.allow_single_download is not None:
        updates["allow_single_download"] = payload.allow_single_download
    if payload.allow_bulk_download is not None:
        updates["allow_bulk_download"] = payload.allow_bulk_download
    if payload.allow_favorites is not None:
        updates["allow_favorites"] = payload.allow_favorites
    if payload.session_ttl_hours is not None:
        updates["session_ttl_hours"] = payload.session_ttl_hours

    effective_status = updates.get("status", gallery["status"])
    effective_access = updates.get("access_mode", gallery["access_mode"])
    effective_hash = updates.get("password_hash", gallery.get("password_hash"))
    if effective_status == "pub" and effective_access == "pass" and not effective_hash:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Configura una contraseña antes de publicar una galería protegida con contraseña.",
        )

    if bump_token_version:
        updates["token_version"] = int(gallery.get("token_version") or 1) + 1

    if updates:
        await db.update(
            "galleries",
            updates,
            filters={"id": f"eq.{gallery_id}", "owner_id": f"eq.{photographer.user_id}"},
        )
        should_sync_cdn = (
            bump_token_version
            or "is_revoked" in updates
            or updates.get("status") in ("off", "pub")
        )
        if should_sync_cdn:
            effective_revoked = bool(
                updates.get("is_revoked", gallery.get("is_revoked"))
                or updates.get("status", gallery.get("status")) == "off"
            )
            was_revoked = bool(gallery.get("is_revoked") or gallery.get("status") == "off")
            now_sec = int(datetime.now(timezone.utc).timestamp())
            await notify_cdn_revocation(
                gallery_id=gallery_id,
                tenant_id=photographer.user_id,
                min_token_version=int(updates.get("token_version") or gallery.get("token_version") or 1),
                min_iat=now_sec if (effective_revoked or was_revoked) else None,
                revoked=effective_revoked,
            )

    return await get_gallery_detail(gallery_id, photographer, db, storage)


@router.put("/galleries/{gallery_id}/cover", response_model=AdminGalleryDetail)
async def set_gallery_cover(
    gallery_id: str,
    payload: CoverUpdateIn,
    photographer: AuthenticatedUser = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> AdminGalleryDetail:
    """
    Establece manualmente la fotografía de portada y actualiza cover_updated_at
    para refrescar los iconos y manifest PWA sin alterar sort_order.
    """
    await require_owned_gallery(db, gallery_id, photographer.user_id)

    if payload.photo_id is not None:
        photo = await db.select(
            "photos",
            filters={
                "id": f"eq.{payload.photo_id}",
                "gallery_id": f"eq.{gallery_id}",
                "owner_id": f"eq.{photographer.user_id}",
                "deleted_at": "is.null",
            },
            single=True,
        )
        if not photo:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="La fotografía seleccionada no existe en esta galería o está en la papelera.",
            )

    now_iso = datetime.now(timezone.utc).isoformat()
    try:
        await db.update(
            "galleries",
            {"cover_photo_id": payload.photo_id, "cover_updated_at": now_iso},
            filters={"id": f"eq.{gallery_id}", "owner_id": f"eq.{photographer.user_id}"},
        )
    except RuntimeError:
        await db.update(
            "galleries",
            {"cover_photo_id": payload.photo_id},
            filters={"id": f"eq.{gallery_id}", "owner_id": f"eq.{photographer.user_id}"},
        )
    return await get_gallery_detail(gallery_id, photographer, db, storage)


@router.post("/galleries/{gallery_id}/rotate-link", response_model=AdminGalleryDetail)
async def rotate_gallery_link(
    gallery_id: str,
    photographer: AuthenticatedUser = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> AdminGalleryDetail:
    gallery = await require_owned_gallery(db, gallery_id, photographer.user_id)
    new_tv = int(gallery.get("token_version") or 1) + 1
    await db.update(
        "galleries",
        {
            "public_token": generate_public_token(),
            "is_revoked": False,
            "token_version": new_tv,
        },
        filters={"id": f"eq.{gallery_id}", "owner_id": f"eq.{photographer.user_id}"},
    )
    await notify_cdn_revocation(
        gallery_id=gallery_id,
        tenant_id=photographer.user_id,
        min_token_version=new_tv,
        revoked=False,
    )
    return await get_gallery_detail(gallery_id, photographer, db, storage)


@router.get("/galleries/{gallery_id}/visitors", response_model=AdminGalleryVisitorsReport)
async def get_gallery_visitors_report(
    gallery_id: str,
    photographer: AuthenticatedUser = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
) -> AdminGalleryVisitorsReport:
    """Lista los visitantes globales que ingresaron a esta galería + historial real de descargas."""
    await require_owned_gallery(db, gallery_id, photographer.user_id)

    gv_rows: list[dict[str, Any]] = []
    try:
        gv_rows = await db.select(
            "gallery_visitors",
            filters={"gallery_id": f"eq.{gallery_id}"},
            order="last_activity_at.desc",
        )
    except Exception:
        gv_rows = []

    fav_rows: list[dict[str, Any]] = await db.select(
        "favorites",
        columns="visitor_user_id,photo_id",
        filters={"gallery_id": f"eq.{gallery_id}"},
    )
    dl_events: list[dict[str, Any]] = await db.select(
        "gallery_events",
        filters={
            "gallery_id": f"eq.{gallery_id}",
            "event_type": "in.(download_single,download_bulk)",
        },
        order="created_at.desc",
        limit=100,
    )

    user_ids = {r["visitor_user_id"] for r in gv_rows if r.get("visitor_user_id")}
    user_ids.update(e["visitor_user_id"] for e in dl_events if e.get("visitor_user_id"))
    profiles_by_id: dict[str, dict[str, Any]] = {}
    if user_ids:
        try:
            profs: list[dict[str, Any]] = await db.select(
                "user_profiles",
                columns="id,full_name,email",
                filters={"id": f"in.({','.join(user_ids)})"},
            )
            profiles_by_id = {p["id"]: p for p in profs}
        except Exception:
            profiles_by_id = {}

    fav_by_user = Counter(r["visitor_user_id"] for r in fav_rows if r.get("visitor_user_id"))
    dl_by_user: dict[str, int] = defaultdict(int)
    for ev in dl_events:
        if ev.get("visitor_user_id"):
            dl_by_user[ev["visitor_user_id"]] += int(ev.get("photo_count") or 1)

    visitors: list[GalleryVisitorItem] = []
    for r in gv_rows:
        uid = r["visitor_user_id"]
        prof = profiles_by_id.get(uid, {})
        visitors.append(
            GalleryVisitorItem(
                visitor_user_id=uid,
                full_name=prof.get("full_name") or "Visitante",
                email=prof.get("email") or "",
                first_visited_at=r["first_visited_at"],
                last_activity_at=r["last_activity_at"],
                sessions_count=int(r.get("sessions_count") or 1),
                photos_viewed_count=int(r.get("photos_viewed_count") or 0),
                favorites_count=fav_by_user.get(uid, 0),
                downloads_count=dl_by_user.get(uid, 0),
                is_blocked=bool(r.get("is_blocked")),
                download_revoked=bool(r.get("download_revoked")),
            )
        )

    download_history: list[DownloadHistoryItem] = []
    for ev in dl_events:
        uid = ev.get("visitor_user_id")
        prof = profiles_by_id.get(uid, {}) if uid else {}
        download_history.append(
            DownloadHistoryItem(
                id=ev["id"],
                event_type=ev["event_type"],
                visitor_user_id=uid,
                visitor_name=prof.get("full_name"),
                visitor_email=prof.get("email"),
                photo_id=ev.get("photo_id"),
                quality=ev.get("quality"),
                photo_count=int(ev.get("photo_count") or 1),
                created_at=ev["created_at"],
            )
        )

    return AdminGalleryVisitorsReport(
        gallery_id=gallery_id,
        total_registered_visitors=len(visitors),
        visitors=visitors,
        download_history=download_history,
    )


@router.patch("/galleries/{gallery_id}/visitors/{visitor_user_id}")
async def update_gallery_visitor_permissions(
    gallery_id: str,
    visitor_user_id: str,
    payload: VisitorPermissionUpdateIn,
    photographer: AuthenticatedUser = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
) -> dict[str, Any]:
    """Permite al fotógrafo bloquear a un visitante o revocar sus permisos de descarga."""
    await require_owned_gallery(db, gallery_id, photographer.user_id)
    updates: dict[str, Any] = {}
    if payload.is_blocked is not None:
        updates["is_blocked"] = payload.is_blocked
    if payload.download_revoked is not None:
        updates["download_revoked"] = payload.download_revoked
    if not updates:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Sin cambios.")

    updated = await db.update(
        "gallery_visitors",
        updates,
        filters={"gallery_id": f"eq.{gallery_id}", "visitor_user_id": f"eq.{visitor_user_id}"},
        single=True,
    )
    if not updated:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Visitante no encontrado en esta galería.",
        )
    return {
        "visitor_user_id": visitor_user_id,
        "is_blocked": bool(updated.get("is_blocked")),
        "download_revoked": bool(updated.get("download_revoked")),
    }


@router.get("/galleries/{gallery_id}/favorites", response_model=AdminFavoritesReport)
async def get_gallery_favorites_report(
    gallery_id: str,
    photographer: AuthenticatedUser = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> AdminFavoritesReport:
    gallery = await require_owned_gallery(db, gallery_id, photographer.user_id)

    fav_rows: list[dict[str, Any]] = await db.select(
        "favorites",
        filters={"gallery_id": f"eq.{gallery_id}"},
        order="created_at.asc",
    )
    session_rows: list[dict[str, Any]] = await db.select(
        "visitor_sessions",
        filters={"gallery_id": f"eq.{gallery_id}"},
        order="created_at.asc",
    )
    photo_rows: list[dict[str, Any]] = await db.select(
        "photos",
        filters={"gallery_id": f"eq.{gallery_id}", "deleted_at": "is.null"},
    )
    photos_by_id = {p["id"]: p for p in photo_rows}

    user_ids = {f["visitor_user_id"] for f in fav_rows if f.get("visitor_user_id")}
    user_ids.update(s["visitor_user_id"] for s in session_rows if s.get("visitor_user_id"))
    profiles_by_id: dict[str, dict[str, Any]] = {}
    if user_ids:
        try:
            profs: list[dict[str, Any]] = await db.select(
                "user_profiles",
                columns="id,full_name,email",
                filters={"id": f"in.({','.join(user_ids)})"},
            )
            profiles_by_id = {p["id"]: p for p in profs}
        except Exception:
            profiles_by_id = {}

    by_photo: dict[str, list[str]] = defaultdict(list)
    by_actor: dict[str, list[str]] = defaultdict(list)

    for fav in fav_rows:
        pid = fav["photo_id"]
        actor_key = fav.get("visitor_user_id") or fav["visitor_session_id"]
        if pid in photos_by_id:
            if actor_key not in by_photo[pid]:
                by_photo[pid].append(actor_key)
            if pid not in by_actor[actor_key]:
                by_actor[actor_key].append(pid)

    photo_items: list[AdminFavoritePhotoItem] = []
    for pid, actor_ids in sorted(by_photo.items(), key=lambda kv: (-len(kv[1]), kv[0])):
        p = photos_by_id[pid]
        thumb_url, _ = sign_photo_urls(
            storage,
            p,
            allow_original_fallback_for_display=True,
            gallery=gallery,
            actor_sub=f"owner:{photographer.user_id}",
        )
        photo_items.append(
            AdminFavoritePhotoItem(
                photo_id=pid,
                original_filename=p["original_filename"],
                thumb_url=thumb_url,
                favorite_count=len(actor_ids),
                visitor_session_ids=actor_ids,
            )
        )

    session_items: list[FavoriteSessionBreakdown] = []
    seen_actors: set[str] = set()
    for uid, prof in profiles_by_id.items():
        pids = by_actor.get(uid, [])
        if not pids:
            continue
        seen_actors.add(uid)
        now_dt = datetime.now(timezone.utc)
        session_items.append(
            FavoriteSessionBreakdown(
                visitor_session_id=uid,
                label=prof.get("full_name") or prof.get("email") or "Visitante registrado",
                visitor_email=prof.get("email"),
                created_at=now_dt,
                last_seen_at=now_dt,
                photo_ids=pids,
            )
        )

    for idx, s in enumerate(session_rows, start=1):
        actor_key = s.get("visitor_user_id") or s["id"]
        if actor_key in seen_actors:
            continue
        pids = by_actor.get(actor_key, [])
        if not pids:
            continue
        seen_actors.add(actor_key)
        session_items.append(
            FavoriteSessionBreakdown(
                visitor_session_id=actor_key,
                label=s.get("label") or f"Sesión #{idx}",
                visitor_email=None,
                created_at=s["created_at"],
                last_seen_at=s["last_seen_at"],
                photo_ids=pids,
            )
        )

    return AdminFavoritesReport(
        gallery_id=gallery_id,
        total_favorited_photos=len(photo_items),
        total_marks=sum(item.favorite_count for item in photo_items),
        photos=photo_items,
        sessions=session_items,
    )


@router.delete("/galleries/{gallery_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_gallery(
    gallery_id: str,
    photographer: AuthenticatedUser = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> None:
    await require_owned_gallery(db, gallery_id, photographer.user_id)
    photos: list[dict[str, Any]] = await db.select(
        "photos",
        columns="b2_original_key,b2_preview_key,b2_thumb_key",
        filters={"gallery_id": f"eq.{gallery_id}"},
    )
    keys: list[str] = []
    for p in photos:
        for field in ("b2_original_key", "b2_preview_key", "b2_thumb_key"):
            if p.get(field):
                keys.append(p[field])
    if keys:
        storage.delete_keys(keys)

    await db.delete(
        "galleries",
        filters={"id": f"eq.{gallery_id}", "owner_id": f"eq.{photographer.user_id}"},
    )
    await notify_cdn_revocation(
        gallery_id=gallery_id,
        tenant_id=photographer.user_id,
        revoked=True,
    )
