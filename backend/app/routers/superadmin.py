from collections import defaultdict
from typing import Any
from fastapi import APIRouter, Depends, HTTPException, status

from app.db import SupabaseDB, get_db
from app.schemas.gallery import (
    SuperadminGalleryStatusIn,
    SuperadminOverviewOut,
    SuperadminPhotographerItem,
    SuperadminPhotographerUpdateIn,
)
from app.security.auth import AuthenticatedUser, get_current_superadmin
from app.services.payments import evaluate_commercial_state

router = APIRouter(prefix="/api/superadmin", tags=["superadmin"])


@router.get("/overview", response_model=SuperadminOverviewOut)
async def get_superadmin_overview(
    _admin: AuthenticatedUser = Depends(get_current_superadmin),
    db: SupabaseDB = Depends(get_db),
) -> SuperadminOverviewOut:
    profiles: list[dict[str, Any]] = await db.select("user_profiles", columns="id,role")
    galleries: list[dict[str, Any]] = await db.select("galleries", columns="id,subscription_status")
    photos: list[dict[str, Any]] = await db.select("photos", columns="id,size_bytes,deleted_at")
    txs: list[dict[str, Any]] = await db.select(
        "payment_transactions",
        columns="amount_cop,status,webhook_verified",
    )

    photographers = sum(1 for p in profiles if p.get("role") in ("photographer", "superadmin"))
    visitors = sum(1 for p in profiles if p.get("role") == "visitor")
    active_photos = sum(1 for p in photos if p.get("deleted_at") is None)
    storage_bytes = sum(int(p.get("size_bytes") or 0) for p in photos)
    active_subs = sum(1 for g in galleries if g.get("subscription_status") == "active")
    revenue = sum(
        int(t.get("amount_cop") or 0)
        for t in txs
        if t.get("status") == "approved" and t.get("webhook_verified")
    )

    return SuperadminOverviewOut(
        total_photographers=photographers,
        total_visitors=visitors,
        total_galleries=len(galleries),
        total_photos=active_photos,
        total_storage_bytes=storage_bytes,
        active_subscriptions=active_subs,
        approved_revenue_cop=revenue,
    )


@router.get("/photographers", response_model=list[SuperadminPhotographerItem])
async def list_photographers(
    _admin: AuthenticatedUser = Depends(get_current_superadmin),
    db: SupabaseDB = Depends(get_db),
) -> list[SuperadminPhotographerItem]:
    profiles: list[dict[str, Any]] = await db.select(
        "user_profiles",
        filters={"role": "in.(photographer,superadmin)"},
        order="created_at.desc",
    )
    galleries: list[dict[str, Any]] = await db.select("galleries", columns="id,owner_id")
    photos: list[dict[str, Any]] = await db.select("photos", columns="owner_id,size_bytes,deleted_at")

    gal_by_owner: dict[str, int] = defaultdict(int)
    for g in galleries:
        gal_by_owner[g["owner_id"]] += 1

    photos_by_owner: dict[str, int] = defaultdict(int)
    bytes_by_owner: dict[str, int] = defaultdict(int)
    for p in photos:
        oid = p["owner_id"]
        bytes_by_owner[oid] += int(p.get("size_bytes") or 0)
        if p.get("deleted_at") is None:
            photos_by_owner[oid] += 1

    return [
        SuperadminPhotographerItem(
            user_id=prof["id"],
            full_name=prof.get("full_name") or "",
            email=prof.get("email") or "",
            account_status=prof.get("account_status") or "active",
            galleries_count=gal_by_owner[prof["id"]],
            photos_count=photos_by_owner[prof["id"]],
            storage_bytes=bytes_by_owner[prof["id"]],
            storage_quota_bytes=int(prof.get("storage_quota_bytes") or 53687091200),
            created_at=prof["created_at"],
        )
        for prof in profiles
    ]


@router.patch("/photographers/{user_id}")
async def update_photographer_account(
    user_id: str,
    payload: SuperadminPhotographerUpdateIn,
    admin: AuthenticatedUser = Depends(get_current_superadmin),
    db: SupabaseDB = Depends(get_db),
) -> dict[str, Any]:
    if user_id == admin.user_id and payload.account_status == "suspended":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="No puedes suspender tu propia cuenta de superadministrador.",
        )
    updates: dict[str, Any] = {}
    if payload.account_status is not None:
        updates["account_status"] = payload.account_status
    if payload.storage_quota_bytes is not None:
        updates["storage_quota_bytes"] = payload.storage_quota_bytes
    if not updates:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Sin cambios.")

    updated = await db.update("user_profiles", updates, filters={"id": f"eq.{user_id}"}, single=True)
    if not updated:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Fotógrafo no encontrado.")
    return {"user_id": user_id, "account_status": updated["account_status"]}


@router.get("/galleries")
async def list_all_galleries_global(
    _admin: AuthenticatedUser = Depends(get_current_superadmin),
    db: SupabaseDB = Depends(get_db),
) -> list[dict[str, Any]]:
    galleries: list[dict[str, Any]] = await db.select(
        "galleries",
        columns="id,owner_id,title,status,access_status,subscription_status,free_access_ends_at,next_billing_date,created_at",
        order="created_at.desc",
        limit=200,
    )
    out: list[dict[str, Any]] = []
    for g in galleries:
        c = evaluate_commercial_state(g)
        out.append(
            {
                "id": g["id"],
                "owner_id": g["owner_id"],
                "title": g["title"],
                "status": g["status"],
                "access_status": c.access_status,
                "subscription_status": c.subscription_status,
                "days_remaining": c.days_remaining,
                "free_access_ends_at": c.free_access_ends_at.isoformat(),
                "created_at": g["created_at"],
            }
        )
    return out


@router.patch("/galleries/{gallery_id}/access-status")
async def update_gallery_access_status(
    gallery_id: str,
    payload: SuperadminGalleryStatusIn,
    _admin: AuthenticatedUser = Depends(get_current_superadmin),
    db: SupabaseDB = Depends(get_db),
) -> dict[str, str]:
    updated = await db.update(
        "galleries",
        {"access_status": payload.access_status},
        filters={"id": f"eq.{gallery_id}"},
        single=True,
    )
    if not updated:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Galería no encontrada.")
    return {"gallery_id": gallery_id, "access_status": updated["access_status"]}
