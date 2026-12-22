from typing import Any
from fastapi import APIRouter, Depends

from app.db import SupabaseDB, get_db
from app.schemas.gallery import (
    AccountMeOut,
    UserProfileOut,
    UserProfileUpdateIn,
    VisitedGalleryItem,
)
from app.security.auth import AuthenticatedUser, get_current_authenticated_user
from app.services.galleries import sign_photo_urls
from app.services.payments import evaluate_commercial_state
from app.services.storage import StorageService, get_storage

router = APIRouter(prefix="/api/account", tags=["account"])


@router.get("/me", response_model=AccountMeOut)
async def get_my_account(
    user: AuthenticatedUser = Depends(get_current_authenticated_user),
    db: SupabaseDB = Depends(get_db),
    storage: StorageService = Depends(get_storage),
) -> AccountMeOut:
    """Devuelve el perfil global del usuario y las galerías que ha visitado con su cuenta."""
    visited: list[VisitedGalleryItem] = []
    try:
        links: list[dict[str, Any]] = await db.select(
            "gallery_visitors",
            filters={"visitor_user_id": f"eq.{user.user_id}", "is_blocked": "eq.false"},
            order="last_activity_at.desc",
        )
        for link in links:
            gallery = await db.select(
                "galleries",
                filters={"id": f"eq.{link['gallery_id']}", "status": "eq.pub", "is_revoked": "eq.false"},
                single=True,
            )
            if not gallery:
                continue
            cover_thumb_url = None
            if gallery.get("cover_photo_id"):
                cover = await db.select(
                    "photos",
                    filters={"id": f"eq.{gallery['cover_photo_id']}", "deleted_at": "is.null"},
                    single=True,
                )
                if cover:
                    cover_thumb_url, _ = sign_photo_urls(
                        storage,
                        cover,
                        allow_original_fallback_for_display=True,
                        gallery=gallery,
                        actor_sub=f"user:{user.user_id}",
                    )
            commercial = evaluate_commercial_state(gallery)
            visited.append(
                VisitedGalleryItem(
                    gallery_id=gallery["id"],
                    public_token=gallery["public_token"],
                    title=gallery["title"],
                    cover_thumb_url=cover_thumb_url,
                    last_activity_at=link["last_activity_at"],
                    access_status=commercial.access_status,  # type: ignore[arg-type]
                )
            )
    except Exception:
        visited = []

    return AccountMeOut(
        profile=UserProfileOut(
            user_id=user.user_id,
            email=user.email,
            full_name=user.full_name,
            role=user.role,  # type: ignore[arg-type]
            account_status=user.account_status,
        ),
        visited_galleries=visited,
    )


@router.patch("/me", response_model=UserProfileOut)
async def update_my_profile(
    payload: UserProfileUpdateIn,
    user: AuthenticatedUser = Depends(get_current_authenticated_user),
    db: SupabaseDB = Depends(get_db),
) -> UserProfileOut:
    """Actualiza solo el nombre visible; nunca permite modificar role ni account_status."""
    clean_name = payload.full_name.strip()
    try:
        await db.update(
            "user_profiles",
            {"full_name": clean_name},
            filters={"id": f"eq.{user.user_id}"},
        )
    except Exception:
        pass
    return UserProfileOut(
        user_id=user.user_id,
        email=user.email,
        full_name=clean_name,
        role=user.role,  # type: ignore[arg-type]
        account_status=user.account_status,
    )
