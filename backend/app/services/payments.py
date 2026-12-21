"""
Capa de vigencia comercial (30 días gratuitos + $10.000 COP/mes por galería)
y capa desacoplada de pagos para Colombia (Wompi, Mercado Pago y modo Sandbox).

Reglas críticas:
- El periodo de 30 días gratuitos inicia al generar el enlace (created_at / free_access_started_at),
  NUNCA en la primera visita.
- El vencimiento NUNCA elimina archivos originales ni metadatos.
- Nunca se aprueba una suscripción ni se habilita acceso pagado sin verificación criptográfica
  de webhook del proveedor.
"""
from abc import ABC, abstractmethod
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import math
from typing import Any

from app.config import Settings, get_settings

MONTHLY_PRICE_COP = 10_000
PLAN_CODE = "gallery_monthly_cop_10000"


@dataclass(frozen=True)
class CommercialState:
    access_status: str  # free_active | payment_pending | subscription_active | expired | suspended
    subscription_status: str  # none | pending | active | past_due | canceled | suspended
    free_access_started_at: datetime
    free_access_ends_at: datetime
    next_billing_date: datetime | None
    days_remaining: int
    is_expiring_soon: bool
    is_blocked: bool
    monthly_price_cop: int
    visitor_notice: str | None
    blocked_message: str | None


def _parse_dt(value: Any, fallback: datetime) -> datetime:
    if not value:
        return fallback
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except Exception:
        return fallback


def evaluate_commercial_state(
    gallery: dict[str, Any],
    *,
    now: datetime | None = None,
    settings: Settings | None = None,
) -> CommercialState:
    cfg = settings or get_settings()
    current = now or datetime.now(timezone.utc)
    created_at = _parse_dt(gallery.get("created_at"), current)
    free_start = _parse_dt(gallery.get("free_access_started_at"), created_at)
    free_end = _parse_dt(
        gallery.get("free_access_ends_at"),
        free_start + timedelta(days=cfg.gallery_free_days),
    )
    next_billing = (
        _parse_dt(gallery.get("next_billing_date"), current)
        if gallery.get("next_billing_date")
        else None
    )
    stored_access = str(gallery.get("access_status") or "free_active")
    sub_status = str(gallery.get("subscription_status") or "none")
    price = cfg.gallery_monthly_price_cop

    # 1. Suspensión administrativa explícita
    if stored_access == "suspended" or sub_status == "suspended":
        return CommercialState(
            access_status="suspended",
            subscription_status=sub_status,
            free_access_started_at=free_start,
            free_access_ends_at=free_end,
            next_billing_date=next_billing,
            days_remaining=0,
            is_expiring_soon=False,
            is_blocked=True,
            monthly_price_cop=price,
            visitor_notice=None,
            blocked_message="El acceso a esta galería se encuentra temporalmente suspendido.",
        )

    # 2. Suscripción mensual activa y vigente
    if sub_status == "active" and (next_billing is None or next_billing > current):
        days = max(0, math.ceil((next_billing - current).total_seconds() / 86400)) if next_billing else 30
        notice = (
            f"Tu suscripción mensual se renovará el {next_billing.strftime('%d/%m/%Y')}."
            if next_billing and days <= 5
            else None
        )
        return CommercialState(
            access_status="subscription_active",
            subscription_status="active",
            free_access_started_at=free_start,
            free_access_ends_at=free_end,
            next_billing_date=next_billing,
            days_remaining=days,
            is_expiring_soon=days <= 5,
            is_blocked=False,
            monthly_price_cop=price,
            visitor_notice=notice,
            blocked_message=None,
        )

    # 3. Periodo gratuito inicial de 30 días desde la creación del enlace
    if current < free_end:
        days = max(1, math.ceil((free_end - current).total_seconds() / 86400))
        end_label = free_end.strftime("%d/%m/%Y")
        if days <= 5:
            notice = (
                f"El acceso gratuito finaliza el {end_label} ({days} día(s) restante(s)). "
                f"Puedes mantener la galería activa mediante suscripción mensual de ${price:,} COP."
            )
        else:
            notice = (
                f"Esta galería estará disponible gratuitamente durante 30 días desde su creación "
                f"(hasta el {end_label}). Si deseas conservar el acceso después de ese periodo, "
                f"podrás mantenerla disponible mediante una suscripción mensual de ${price:,} COP."
            )
        return CommercialState(
            access_status="payment_pending" if sub_status == "pending" else "free_active",
            subscription_status=sub_status,
            free_access_started_at=free_start,
            free_access_ends_at=free_end,
            next_billing_date=next_billing,
            days_remaining=days,
            is_expiring_soon=days <= 5,
            is_blocked=False,
            monthly_price_cop=price,
            visitor_notice=notice,
            blocked_message=None,
        )

    # 4. Periodo gratuito terminado y sin suscripción activa -> acceso bloqueado (archivos conservados intactos)
    if sub_status in ("pending", "past_due"):
        return CommercialState(
            access_status="payment_pending",
            subscription_status=sub_status,
            free_access_started_at=free_start,
            free_access_ends_at=free_end,
            next_billing_date=next_billing,
            days_remaining=0,
            is_expiring_soon=True,
            is_blocked=True,
            monthly_price_cop=price,
            visitor_notice=None,
            blocked_message=(
                f"El pago de la suscripción mensual (${price:,} COP) está pendiente de confirmación. "
                "Tus fotografías originales siguen seguras."
            ),
        )

    return CommercialState(
        access_status="expired",
        subscription_status=sub_status,
        free_access_started_at=free_start,
        free_access_ends_at=free_end,
        next_billing_date=next_billing,
        days_remaining=0,
        is_expiring_soon=False,
        is_blocked=True,
        monthly_price_cop=price,
        visitor_notice=None,
        blocked_message=(
            f"El periodo gratuito de 30 días finalizó el {free_end.strftime('%d/%m/%Y')}. "
            f"Activa la suscripción mensual (${price:,} COP/mes) para recuperar el acceso. "
            "Tus fotografías originales se conservan intactas."
        ),
    )


@dataclass(frozen=True)
class CheckoutSessionResult:
    provider: str
    reference: str
    amount_cop: int
    currency: str
    checkout_url: str | None
    integrity_signature: str | None
    sandbox_mode: bool
    configured: bool
    instructions: str


@dataclass(frozen=True)
class VerifiedWebhookEvent:
    provider: str
    provider_transaction_id: str
    idempotency_key: str
    gallery_id: str
    subscription_id: str | None
    amount_cop: int
    currency: str
    status: str  # approved | declined | voided | pending | error
    raw_event_type: str
    failure_reason: str | None = None


class PaymentProvider(ABC):
    name: str

    @abstractmethod
    def create_checkout(
        self,
        *,
        gallery_id: str,
        subscription_id: str,
        amount_cop: int,
        return_url: str,
    ) -> CheckoutSessionResult:
        ...

    @abstractmethod
    def verify_and_parse_webhook(
        self,
        *,
        raw_body: bytes,
        payload: dict[str, Any],
        headers: dict[str, str],
    ) -> VerifiedWebhookEvent:
        ...


class WompiProvider(PaymentProvider):
    """
    Integración preparada para Wompi Colombia (Bancolombia / PSE / Nequi / tarjetas en COP).
    Verificación oficial de webhook: SHA256(valores de signature.properties + timestamp + events_secret).
    """

    name = "wompi"

    def __init__(self, settings: Settings) -> None:
        self.settings = settings

    @property
    def configured(self) -> bool:
        return bool(
            self.settings.wompi_public_key
            and self.settings.wompi_events_secret
            and self.settings.wompi_integrity_secret
        )

    def create_checkout(
        self,
        *,
        gallery_id: str,
        subscription_id: str,
        amount_cop: int,
        return_url: str,
    ) -> CheckoutSessionResult:
        reference = f"AXG-{gallery_id[:8]}-{subscription_id[:8]}"
        amount_in_cents = amount_cop * 100
        if not self.configured:
            return CheckoutSessionResult(
                provider=self.name,
                reference=reference,
                amount_cop=amount_cop,
                currency="COP",
                checkout_url=None,
                integrity_signature=None,
                sandbox_mode=self.settings.wompi_sandbox,
                configured=False,
                instructions=(
                    "Configura WOMPI_PUBLIC_KEY, WOMPI_PRIVATE_KEY, WOMPI_INTEGRITY_SECRET "
                    "y WOMPI_EVENTS_SECRET en backend/.env para generar enlaces de pago reales en Wompi."
                ),
            )

        integrity_raw = f"{reference}{amount_in_cents}COP{self.settings.wompi_integrity_secret}"
        integrity_sig = hashlib.sha256(integrity_raw.encode("utf-8")).hexdigest()
        base = "https://checkout.wompi.co/p/"
        url = (
            f"{base}?public-key={self.settings.wompi_public_key}"
            f"&currency=COP&amount-in-cents={amount_in_cents}"
            f"&reference={reference}&signature:integrity={integrity_sig}"
            f"&redirect-url={return_url}"
        )
        return CheckoutSessionResult(
            provider=self.name,
            reference=reference,
            amount_cop=amount_cop,
            currency="COP",
            checkout_url=url,
            integrity_signature=integrity_sig,
            sandbox_mode=self.settings.wompi_sandbox,
            configured=True,
            instructions="Redirige al checkout oficial de Wompi; la activación ocurre solo al confirmar webhook.",
        )

    def verify_and_parse_webhook(
        self,
        *,
        raw_body: bytes,
        payload: dict[str, Any],
        headers: dict[str, str],
    ) -> VerifiedWebhookEvent:
        if not self.settings.wompi_events_secret:
            raise PermissionError("WOMPI_EVENTS_SECRET no configurado.")

        sig_block = payload.get("signature") or {}
        properties: list[str] = sig_block.get("properties") or []
        checksum = str(sig_block.get("checksum") or headers.get("x-event-checksum") or "")
        timestamp = str(payload.get("timestamp") or "")
        data = payload.get("data") or {}

        if not properties or not checksum or not timestamp:
            raise PermissionError("Cabecera/firma de webhook Wompi incompleta.")

        concat_values: list[str] = []
        for prop_path in properties:
            cursor: Any = data
            for part in prop_path.split("."):
                cursor = cursor.get(part) if isinstance(cursor, dict) else None
            concat_values.append("" if cursor is None else str(cursor))
        concat_values.append(timestamp)
        concat_values.append(self.settings.wompi_events_secret)

        expected = hashlib.sha256("".join(concat_values).encode("utf-8")).hexdigest()
        if not hmac.compare_digest(expected.lower(), checksum.lower()):
            raise PermissionError("Firma criptográfica de webhook Wompi inválida.")

        tx = data.get("transaction") or {}
        status_map = {
            "APPROVED": "approved",
            "DECLINED": "declined",
            "VOIDED": "voided",
            "ERROR": "error",
            "PENDING": "pending",
        }
        tx_status = status_map.get(str(tx.get("status") or "").upper(), "error")
        amount_cents = int(tx.get("amount_in_cents") or 0)
        tx_id = str(tx.get("id") or "")
        gallery_id = str(payload.get("gallery_id") or tx.get("gallery_id") or "")
        subscription_id = tx.get("subscription_id") or payload.get("subscription_id")

        if not tx_id or not gallery_id:
            raise ValueError("Webhook Wompi sin transaction.id o gallery_id.")

        return VerifiedWebhookEvent(
            provider=self.name,
            provider_transaction_id=tx_id,
            idempotency_key=f"wompi:{tx_id}",
            gallery_id=gallery_id,
            subscription_id=str(subscription_id) if subscription_id else None,
            amount_cop=max(1, amount_cents // 100),
            currency=str(tx.get("currency") or "COP"),
            status=tx_status,
            raw_event_type=str(payload.get("event") or "transaction.updated"),
            failure_reason=tx.get("status_message"),
        )


class MercadoPagoProvider(PaymentProvider):
    """Integración preparada para Mercado Pago Colombia (COP + HMAC-SHA256 x-signature)."""

    name = "mercadopago"

    def __init__(self, settings: Settings) -> None:
        self.settings = settings

    @property
    def configured(self) -> bool:
        return bool(self.settings.mercadopago_access_token and self.settings.mercadopago_webhook_secret)

    def create_checkout(
        self,
        *,
        gallery_id: str,
        subscription_id: str,
        amount_cop: int,
        return_url: str,
    ) -> CheckoutSessionResult:
        reference = f"AXG-MP-{gallery_id[:8]}-{subscription_id[:8]}"
        return CheckoutSessionResult(
            provider=self.name,
            reference=reference,
            amount_cop=amount_cop,
            currency="COP",
            checkout_url=None,
            integrity_signature=None,
            sandbox_mode=True,
            configured=self.configured,
            instructions=(
                "Configura MERCADOPAGO_ACCESS_TOKEN y MERCADOPAGO_WEBHOOK_SECRET en backend/.env "
                "y habilita el endpoint de preferencias/preapproval en producción."
            ),
        )

    def verify_and_parse_webhook(
        self,
        *,
        raw_body: bytes,
        payload: dict[str, Any],
        headers: dict[str, str],
    ) -> VerifiedWebhookEvent:
        if not self.settings.mercadopago_webhook_secret:
            raise PermissionError("MERCADOPAGO_WEBHOOK_SECRET no configurado.")

        x_sig = headers.get("x-signature") or ""
        x_req_id = headers.get("x-request-id") or ""
        parts = dict(item.split("=", 1) for item in x_sig.split(",") if "=" in item)
        ts = parts.get("ts", "").strip()
        v1 = parts.get("v1", "").strip()
        data_id = str((payload.get("data") or {}).get("id") or "")
        if not ts or not v1 or not data_id:
            raise PermissionError("Firma x-signature de Mercado Pago incompleta.")

        manifest = f"id:{data_id};request-id:{x_req_id};ts:{ts};"
        expected = hmac.new(
            self.settings.mercadopago_webhook_secret.encode("utf-8"),
            manifest.encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        if not hmac.compare_digest(expected.lower(), v1.lower()):
            raise PermissionError("Firma HMAC de Mercado Pago inválida.")

        tx_status = str(payload.get("status") or "pending").lower()
        if tx_status not in ("approved", "declined", "voided", "pending", "error"):
            tx_status = "error"
        gallery_id = str(payload.get("gallery_id") or "")
        if not gallery_id:
            raise ValueError("Webhook Mercado Pago sin gallery_id.")

        return VerifiedWebhookEvent(
            provider=self.name,
            provider_transaction_id=data_id,
            idempotency_key=f"mercadopago:{data_id}",
            gallery_id=gallery_id,
            subscription_id=str(payload["subscription_id"]) if payload.get("subscription_id") else None,
            amount_cop=int(payload.get("amount_cop") or MONTHLY_PRICE_COP),
            currency="COP",
            status=tx_status,
            raw_event_type=str(payload.get("type") or "payment"),
            failure_reason=payload.get("failure_reason"),
        )


class SandboxProvider(PaymentProvider):
    """
    Proveedor sandbox para pruebas técnicas con verificación HMAC-SHA256 estricta.
    Rechaza cualquier webhook sin firma válida (nunca aprueba pagos no verificados).
    """

    name = "sandbox"

    def __init__(self, settings: Settings) -> None:
        self.settings = settings

    def _secret(self) -> str:
        secret = self.settings.session_secret
        if not secret or secret.startswith("replace-with-"):
            raise PermissionError("SESSION_SECRET requerido para firma HMAC sandbox.")
        return secret

    def create_checkout(
        self,
        *,
        gallery_id: str,
        subscription_id: str,
        amount_cop: int,
        return_url: str,
    ) -> CheckoutSessionResult:
        reference = f"AXG-SBX-{gallery_id[:8]}-{subscription_id[:8]}"
        return CheckoutSessionResult(
            provider=self.name,
            reference=reference,
            amount_cop=amount_cop,
            currency="COP",
            checkout_url=None,
            integrity_signature=None,
            sandbox_mode=True,
            configured=True,
            instructions=(
                "Modo sandbox activo: la suscripción permanece en 'pending' hasta recibir "
                "un webhook firmado con HMAC-SHA256 en /api/billing/webhooks/sandbox."
            ),
        )

    def sign_sandbox_body(self, raw_body: bytes) -> str:
        return hmac.new(self._secret().encode("utf-8"), raw_body, hashlib.sha256).hexdigest()

    def verify_and_parse_webhook(
        self,
        *,
        raw_body: bytes,
        payload: dict[str, Any],
        headers: dict[str, str],
    ) -> VerifiedWebhookEvent:
        provided = (headers.get("x-agentx-signature") or "").strip()
        if not provided:
            raise PermissionError("Falta cabecera X-AgentX-Signature.")
        expected = self.sign_sandbox_body(raw_body)
        if not hmac.compare_digest(expected.lower(), provided.lower()):
            raise PermissionError("Firma HMAC de webhook sandbox inválida.")

        tx_id = str(payload.get("transaction_id") or "")
        gallery_id = str(payload.get("gallery_id") or "")
        tx_status = str(payload.get("status") or "").lower()
        if not tx_id or not gallery_id or tx_status not in ("approved", "declined", "voided", "pending", "error"):
            raise ValueError("Payload de webhook sandbox incompleto o estado inválido.")

        return VerifiedWebhookEvent(
            provider=self.name,
            provider_transaction_id=tx_id,
            idempotency_key=f"sandbox:{tx_id}",
            gallery_id=gallery_id,
            subscription_id=str(payload["subscription_id"]) if payload.get("subscription_id") else None,
            amount_cop=int(payload.get("amount_cop") or MONTHLY_PRICE_COP),
            currency="COP",
            status=tx_status,
            raw_event_type=str(payload.get("event") or "sandbox.payment"),
            failure_reason=payload.get("failure_reason"),
        )


def get_payment_provider(provider_name: str | None = None, settings: Settings | None = None) -> PaymentProvider:
    cfg = settings or get_settings()
    name = (provider_name or cfg.payment_provider or "sandbox").lower().strip()
    if name == "wompi":
        return WompiProvider(cfg)
    if name == "mercadopago":
        return MercadoPagoProvider(cfg)
    return SandboxProvider(cfg)
