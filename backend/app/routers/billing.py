from datetime import datetime, timedelta, timezone
from typing import Any
from fastapi import APIRouter, Depends, HTTPException, Request, status

from app.config import get_settings
from app.db import SupabaseDB, get_db
from app.schemas.gallery import (
    GalleryBillingOut,
    PaymentTransactionOut,
    SubscribeGalleryIn,
    SubscribeGalleryOut,
)
from app.security.auth import AuthenticatedUser, get_current_photographer
from app.services.galleries import build_commercial_out, require_owned_gallery
from app.services.payments import PLAN_CODE, get_payment_provider

router = APIRouter(prefix="/api/billing", tags=["billing"])


@router.get("/galleries/{gallery_id}", response_model=GalleryBillingOut)
async def get_gallery_billing(
    gallery_id: str,
    photographer: AuthenticatedUser = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
) -> GalleryBillingOut:
    gallery = await require_owned_gallery(db, gallery_id, photographer.user_id)
    settings = get_settings()
    tx_rows: list[dict[str, Any]] = []
    try:
        tx_rows = await db.select(
            "payment_transactions",
            filters={"gallery_id": f"eq.{gallery_id}"},
            order="created_at.desc",
        )
    except Exception:
        tx_rows = []

    return GalleryBillingOut(
        gallery_id=gallery_id,
        commercial=build_commercial_out(gallery),
        active_provider=settings.payment_provider,
        transactions=[
            PaymentTransactionOut(
                id=t["id"],
                provider=t["provider"],
                provider_transaction_id=t["provider_transaction_id"],
                amount_cop=int(t["amount_cop"]),
                currency=t["currency"],
                status=t["status"],
                webhook_verified=bool(t.get("webhook_verified")),
                failure_reason=t.get("failure_reason"),
                paid_at=t.get("paid_at"),
                created_at=t["created_at"],
            )
            for t in tx_rows
        ],
    )


@router.post("/galleries/{gallery_id}/subscribe", response_model=SubscribeGalleryOut)
async def subscribe_gallery(
    gallery_id: str,
    payload: SubscribeGalleryIn,
    photographer: AuthenticatedUser = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
) -> SubscribeGalleryOut:
    """
    Crea una intención de suscripción mensual ($10.000 COP/mes) en estado 'pending'.
    NUNCA activa acceso pagado hasta recibir confirmación criptográfica de webhook.
    """
    gallery = await require_owned_gallery(db, gallery_id, photographer.user_id)
    settings = get_settings()
    provider = get_payment_provider(payload.provider, settings)
    amount_cop = settings.gallery_monthly_price_cop

    sub = await db.insert(
        "gallery_subscriptions",
        {
            "gallery_id": gallery_id,
            "owner_id": photographer.user_id,
            "payer_user_id": photographer.user_id,
            "provider": provider.name,
            "plan_code": PLAN_CODE,
            "amount_cop": amount_cop,
            "currency": "COP",
            "status": "pending",
        },
        single=True,
    )

    await db.update(
        "galleries",
        {"subscription_status": "pending"},
        filters={"id": f"eq.{gallery_id}", "owner_id": f"eq.{photographer.user_id}"},
    )

    return_url = f"{settings.public_app_url.rstrip('/')}/panel/{gallery_id}"
    checkout = provider.create_checkout(
        gallery_id=gallery_id,
        subscription_id=sub["id"],
        amount_cop=amount_cop,
        return_url=return_url,
    )

    return SubscribeGalleryOut(
        subscription_id=sub["id"],
        provider=checkout.provider,
        reference=checkout.reference,
        amount_cop=checkout.amount_cop,
        currency=checkout.currency,
        status="pending",
        checkout_url=checkout.checkout_url,
        sandbox_mode=checkout.sandbox_mode,
        configured=checkout.configured,
        instructions=checkout.instructions,
    )


@router.post("/galleries/{gallery_id}/cancel")
async def cancel_gallery_subscription(
    gallery_id: str,
    photographer: AuthenticatedUser = Depends(get_current_photographer),
    db: SupabaseDB = Depends(get_db),
) -> dict[str, str]:
    """
    Cancela la suscripción mensual de la galería.
    REGLA CRÍTICA: nunca elimina fotografías originales ni metadatos.
    """
    await require_owned_gallery(db, gallery_id, photographer.user_id)
    now_iso = datetime.now(timezone.utc).isoformat()
    await db.update(
        "gallery_subscriptions",
        {"status": "canceled", "canceled_at": now_iso},
        filters={"gallery_id": f"eq.{gallery_id}", "owner_id": f"eq.{photographer.user_id}"},
    )
    await db.update(
        "galleries",
        {"subscription_status": "canceled"},
        filters={"id": f"eq.{gallery_id}", "owner_id": f"eq.{photographer.user_id}"},
    )
    return {"status": "canceled", "detail": "Suscripción cancelada. Tus archivos originales se conservan intactos."}


@router.post("/webhooks/{provider_name}")
async def handle_payment_webhook(
    provider_name: str,
    request: Request,
    db: SupabaseDB = Depends(get_db),
) -> dict[str, Any]:
    """
    Recibe notificaciones de Wompi, Mercado Pago o Sandbox.
    Verifica firma criptográfica obligatoria, garantiza idempotencia (sin cobros duplicados)
    y actualiza la vigencia de la galería solo ante confirmación real verificada.
    """
    if provider_name not in ("wompi", "mercadopago", "sandbox"):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Proveedor no soportado.")

    raw_body = await request.body()
    try:
        payload = await request.json()
    except Exception:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="JSON inválido.")

    settings = get_settings()
    provider = get_payment_provider(provider_name, settings)
    lower_headers = {k.lower(): v for k, v in request.headers.items()}

    try:
        event = provider.verify_and_parse_webhook(
            raw_body=raw_body,
            payload=payload,
            headers=lower_headers,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))

    # Idempotencia: si esta transacción ya fue registrada, responder 200 sin duplicar
    existing = await db.select(
        "payment_transactions",
        filters={"provider_transaction_id": f"eq.{event.provider_transaction_id}"},
        single=True,
    )
    if existing:
        return {"received": True, "duplicate": True, "transaction_id": existing["id"]}

    gallery = await db.select(
        "galleries",
        filters={"id": f"eq.{event.gallery_id}"},
        single=True,
    )
    if not gallery:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Galería no encontrada.")

    effective_status = event.status
    failure_reason = event.failure_reason
    if effective_status == "approved" and (
        event.currency.upper() != "COP" or event.amount_cop < settings.gallery_monthly_price_cop
    ):
        effective_status = "error"
        failure_reason = "Monto o moneda no coinciden con la tarifa mensual ($10.000 COP)."

    now = datetime.now(timezone.utc)
    tx_record = await db.insert(
        "payment_transactions",
        {
            "subscription_id": event.subscription_id,
            "gallery_id": event.gallery_id,
            "provider": event.provider,
            "provider_transaction_id": event.provider_transaction_id,
            "idempotency_key": event.idempotency_key,
            "amount_cop": event.amount_cop,
            "currency": event.currency,
            "status": effective_status,
            "webhook_verified": True,
            "raw_event_type": event.raw_event_type,
            "failure_reason": failure_reason,
            "paid_at": now.isoformat() if effective_status == "approved" else None,
        },
        single=True,
    )

    if effective_status == "approved":
        next_billing = now + timedelta(days=30)
        await db.update(
            "galleries",
            {
                "access_status": "subscription_active",
                "subscription_status": "active",
                "next_billing_date": next_billing.isoformat(),
            },
            filters={"id": f"eq.{event.gallery_id}"},
        )
        if event.subscription_id:
            await db.update(
                "gallery_subscriptions",
                {
                    "status": "active",
                    "current_period_start": now.isoformat(),
                    "current_period_end": next_billing.isoformat(),
                    "next_billing_date": next_billing.isoformat(),
                },
                filters={"id": f"eq.{event.subscription_id}"},
            )
    elif effective_status in ("declined", "error"):
        await db.update(
            "galleries",
            {"subscription_status": "past_due"},
            filters={"id": f"eq.{event.gallery_id}"},
        )
        if event.subscription_id:
            await db.update(
                "gallery_subscriptions",
                {"status": "past_due"},
                filters={"id": f"eq.{event.subscription_id}"},
            )
    elif effective_status == "voided":
        await db.update(
            "galleries",
            {"subscription_status": "canceled"},
            filters={"id": f"eq.{event.gallery_id}"},
        )

    return {
        "received": True,
        "duplicate": False,
        "transaction_id": tx_record["id"],
        "status": effective_status,
    }
