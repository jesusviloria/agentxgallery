"""
Firma asimétrica Ed25519 (EdDSA) de tokens temporales para el Private Preview CDN
de AGENTX GALLERY 2.1 (Cloudflare Workers + CDN Cache + Backblaze B2).

Reglas de seguridad:
- La clave privada Ed25519 permanece EXCLUSIVAMENTE en el backend (Railway).
- Cloudflare Worker recibe ÚNICAMENTE la clave pública SPKI para verificación.
- Solo se firman variantes WebP ('thumb' y 'preview'). Jamás se firman originales/RAW.
- El token incluye: sub, tid, gid, pid, var, ver, tv, aud, iss, iat, exp.
"""
from __future__ import annotations

import asyncio
import base64
from datetime import datetime, timedelta, timezone
import hashlib
import logging
import time
from typing import Any, Literal
from urllib.parse import quote

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
import httpx
import jwt

from app.config import Settings, get_settings

logger = logging.getLogger("agentx.cdn")

CDN_TOKEN_AUDIENCE = "agentx-media-cdn"
CDN_TOKEN_ISSUER = "agentx-gallery-api"
ALLOWED_CDN_VARIANTS = ("thumb", "preview")
CdnVariant = Literal["thumb", "preview"]


def _load_ed25519_private_key(raw_key: str) -> Ed25519PrivateKey:
    """
    Carga una clave privada Ed25519 desde PEM (con saltos literales o '\\n' escapados)
    o desde PKCS8 DER codificado en base64.
    """
    cleaned = raw_key.strip().replace("\\n", "\n")
    if "BEGIN PRIVATE KEY" in cleaned:
        key = serialization.load_pem_private_key(cleaned.encode("utf-8"), password=None)
    else:
        der = base64.b64decode(cleaned)
        key = serialization.load_der_private_key(der, password=None)
    if not isinstance(key, Ed25519PrivateKey):
        raise ValueError("CDN_SIGNING_PRIVATE_KEY debe ser una clave privada Ed25519 (PKCS8).")
    return key


def export_ed25519_public_key_pem(private_key_raw: str) -> str:
    """Deriva la clave pública SPKI PEM correspondiente (útil para verificación/tests)."""
    priv = _load_ed25519_private_key(private_key_raw)
    pub_bytes = priv.public_key().public_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    return pub_bytes.decode("utf-8")


def compute_photo_object_version(photo: dict[str, Any]) -> str:
    """
    Calcula una versión estable y determinista del objeto preview/thumb sin requerir
    cambios de esquema en Supabase.
    - Si existe una columna explícita `object_version`, la utiliza directamente.
    - En caso contrario deriva un identificador estable de `preview_source`, rutas WebP
      y marca temporal de actualización/creación, cambiando inmediatamente al sustituir
      una preview (por ejemplo al cargar un JPEG manual desde Lightroom o reprocesar).
    """
    explicit = photo.get("object_version")
    if explicit is not None and str(explicit).strip():
        safe = "".join(ch for ch in str(explicit).strip() if ch.isalnum() or ch in ("-", "_"))[:24]
        if safe:
            return f"v{safe}" if not safe.startswith("v") else safe

    parts = [
        str(photo.get("preview_source") or "auto"),
        str(photo.get("b2_thumb_key") or ""),
        str(photo.get("b2_preview_key") or ""),
        str(photo.get("updated_at") or photo.get("created_at") or "0"),
    ]
    digest = hashlib.sha256("|".join(parts).encode("utf-8")).hexdigest()[:12]
    return f"v1_{digest}"


def mint_cdn_media_token(
    *,
    settings: Settings,
    actor_sub: str,
    tenant_id: str,
    gallery_id: str,
    photo_id: str,
    variant: CdnVariant,
    object_version: str,
    token_version: int = 1,
    ttl_seconds: int | None = None,
) -> str:
    """Genera un JWT firmado con Ed25519 (EdDSA) para una variante WebP específica."""
    if variant not in ALLOWED_CDN_VARIANTS:
        raise ValueError(f"Variante CDN no permitida: {variant!r}")

    priv = _load_ed25519_private_key(settings.cdn_signing_private_key)
    ttl = max(60, min(int(ttl_seconds or settings.cdn_token_ttl_seconds or 1800), 7200))
    now = datetime.now(timezone.utc)
    payload = {
        "iss": CDN_TOKEN_ISSUER,
        "aud": CDN_TOKEN_AUDIENCE,
        "sub": actor_sub[:128],
        "tid": tenant_id,
        "gid": gallery_id,
        "pid": photo_id,
        "var": variant,
        "ver": object_version,
        "tv": max(1, int(token_version or 1)),
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(seconds=ttl)).timestamp()),
    }
    headers = {"kid": settings.cdn_signing_key_id or "k1"}
    return jwt.encode(payload, priv, algorithm="EdDSA", headers=headers)


def build_cdn_media_url(
    *,
    settings: Settings,
    actor_sub: str,
    tenant_id: str,
    gallery_id: str,
    photo_id: str,
    variant: CdnVariant,
    object_version: str,
    token_version: int = 1,
    ttl_seconds: int | None = None,
) -> str:
    """Construye la URL firmada del Cloudflare Worker: /media/{gallery_id}/{photo_id}/{variant}?t=..."""
    token = mint_cdn_media_token(
        settings=settings,
        actor_sub=actor_sub,
        tenant_id=tenant_id,
        gallery_id=gallery_id,
        photo_id=photo_id,
        variant=variant,
        object_version=object_version,
        token_version=token_version,
        ttl_seconds=ttl_seconds,
    )
    base = settings.cdn_base_url.rstrip("/")
    return f"{base}/media/{quote(gallery_id, safe='')}/{quote(photo_id, safe='')}/{variant}?t={quote(token, safe='')}"


async def notify_cdn_revocation(
    *,
    gallery_id: str,
    tenant_id: str | None = None,
    photo_id: str | None = None,
    min_token_version: int | None = None,
    min_iat: int | None = None,
    event_ts: int | None = None,
    version_ts: int | None = None,
    revoked: bool = False,
    object_version: str | None = None,
    current_version: str | None = None,
    previous_version: str | None = None,
    purge_cache: bool = False,
    settings: Settings | None = None,
    max_attempts: int = 3,
    retry_base_seconds: float = 0.25,
) -> bool:
    """
    Notificación idempotente con reintentos y backoff exponencial hacia `/internal/revoke`
    del Cloudflare Worker.
    - Incluye marcas temporales monotónicas (`event_ts`, `version_ts`, `min_iat`) para que
      eventos duplicados o fuera de orden jamás degraden una versión o reactiven tokens antiguos.
    - Si todos los reintentos fallan, registra un warning estructurado (sin secretos) y devuelve
      False sin bloquear Supabase; la exposición queda acotada al TTL del token (`CDN_TOKEN_TTL_SECONDS`)
      y puede recuperarse invocando de nuevo esta función (resincronización idempotente desde Supabase).
    """
    cfg = settings or get_settings()
    if not cfg.cdn_configured or not cfg.cdn_admin_secret:
        return False

    now_ms = int(time.time() * 1000)
    evt_ts = int(event_ts) if event_ts is not None else now_ms
    ver_ts = int(version_ts) if version_ts is not None else evt_ts

    payload: dict[str, Any] = {
        "gallery_id": gallery_id,
        "revoked": revoked,
        "purge_cache": purge_cache,
        "event_ts": evt_ts,
        "version_ts": ver_ts,
    }
    if tenant_id:
        payload["tenant_id"] = tenant_id
    if photo_id:
        payload["photo_id"] = photo_id
    if min_token_version is not None:
        payload["min_token_version"] = int(min_token_version)
    if min_iat is not None:
        payload["min_iat"] = int(min_iat)
    if object_version:
        payload["object_version"] = object_version
    if current_version:
        payload["current_version"] = current_version
    if previous_version:
        payload["previous_version"] = previous_version

    attempts = max(1, min(int(max_attempts), 5))
    url = f"{cfg.cdn_base_url.rstrip('/')}/internal/revoke"
    headers = {"X-AXG-Admin-Secret": cfg.cdn_admin_secret}

    async with httpx.AsyncClient(timeout=4.0) as client:
        for attempt in range(1, attempts + 1):
            try:
                resp = await client.post(url, json=payload, headers=headers)
                if resp.status_code < 400:
                    return True
                # Errores 4xx de configuración/auth no se reintentan
                if 400 <= resp.status_code < 500:
                    logger.warning(
                        "CDN revoke rejected HTTP %d (non-retryable) gallery=%s photo=%s",
                        resp.status_code,
                        gallery_id,
                        photo_id or "-",
                    )
                    return False
                logger.warning(
                    "CDN revoke attempt %d/%d returned HTTP %d gallery=%s photo=%s",
                    attempt,
                    attempts,
                    resp.status_code,
                    gallery_id,
                    photo_id or "-",
                )
            except Exception as exc:
                logger.warning(
                    "CDN revoke attempt %d/%d failed (%s) gallery=%s photo=%s",
                    attempt,
                    attempts,
                    type(exc).__name__,
                    gallery_id,
                    photo_id or "-",
                )
            if attempt < attempts and retry_base_seconds > 0:
                await asyncio.sleep(retry_base_seconds * (2 ** (attempt - 1)))

    return False
