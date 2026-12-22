import hashlib
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any

import jwt
from fastapi import Request, Response

from app.config import get_settings

COOKIE_PREFIX = "axg_session_"
GALLERY_SESSION_HEADER = "X-Gallery-Session"


def _cookie_name(gallery_id: str) -> str:
    short = hashlib.sha256(gallery_id.encode("utf-8")).hexdigest()[:12]
    return f"{COOKIE_PREFIX}{short}"


def _get_signing_secret() -> str:
    settings = get_settings()
    if not settings.session_secret or settings.session_secret.startswith("replace-with-"):
        raise RuntimeError(
            "SESSION_SECRET no está configurado en backend/.env. Genera uno aleatorio con secrets.token_hex(32)."
        )
    return settings.session_secret


def generate_visitor_token() -> tuple[str, str]:
    raw = secrets.token_urlsafe(32)
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()
    return raw, digest


def hash_visitor_token(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def create_gallery_session_token(
    *,
    gallery_id: str,
    visitor_session_id: str,
    token_version: int,
    ttl_hours: int = 168,
) -> tuple[str, int]:
    safe_hours = max(1, min(int(ttl_hours or 168), 720))
    now = datetime.now(timezone.utc)
    payload = {
        "gid": gallery_id,
        "vsid": visitor_session_id,
        "tv": token_version,
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(hours=safe_hours)).timestamp()),
    }
    encoded = jwt.encode(payload, _get_signing_secret(), algorithm="HS256")
    return encoded, safe_hours


def set_gallery_session_cookie(
    response: Response,
    *,
    gallery_id: str,
    visitor_session_id: str,
    token_version: int,
    ttl_hours: int = 168,
) -> str:
    settings = get_settings()
    encoded, safe_hours = create_gallery_session_token(
        gallery_id=gallery_id,
        visitor_session_id=visitor_session_id,
        token_version=token_version,
        ttl_hours=ttl_hours,
    )
    kwargs: dict[str, Any] = {
        "key": _cookie_name(gallery_id),
        "value": encoded,
        "httponly": True,
        "secure": settings.cookie_secure,
        "samesite": settings.effective_cookie_samesite,
        "max_age": safe_hours * 3600,
        "path": "/",
    }
    if settings.cookie_domain:
        kwargs["domain"] = settings.cookie_domain
    response.set_cookie(**kwargs)
    return encoded


def clear_gallery_session_cookie(response: Response, gallery_id: str) -> None:
    settings = get_settings()
    kwargs: dict[str, Any] = {
        "key": _cookie_name(gallery_id),
        "path": "/",
        "secure": settings.cookie_secure,
        "samesite": settings.effective_cookie_samesite,
    }
    if settings.cookie_domain:
        kwargs["domain"] = settings.cookie_domain
    response.delete_cookie(**kwargs)


def _decode_gallery_session(raw: str | None, gallery_id: str) -> dict[str, Any] | None:
    if not raw:
        return None
    try:
        data = jwt.decode(raw, _get_signing_secret(), algorithms=["HS256"])
    except Exception:
        return None
    if data.get("gid") != gallery_id:
        return None
    return data


def read_gallery_session_cookie(request: Request, gallery_id: str) -> dict[str, Any] | None:
    """
    Lee y valida la sesión firmada de galería desde:
    1) Cookie HttpOnly `axg_session_*` (flujo first-party / mismo sitio), o
    2) Cabecera `X-Gallery-Session` (flujo cross-site Cloudflare Pages -> Railway / Safari ITP).
    En ambos casos exige firma HS256 válida con SESSION_SECRET y `gid == gallery_id`.
    """
    cookie_raw = request.cookies.get(_cookie_name(gallery_id))
    decoded = _decode_gallery_session(cookie_raw, gallery_id)
    if decoded is not None:
        return decoded
    header_raw = request.headers.get(GALLERY_SESSION_HEADER)
    return _decode_gallery_session(header_raw, gallery_id)
