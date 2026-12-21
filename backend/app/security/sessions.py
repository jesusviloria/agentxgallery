import hashlib
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any

import jwt
from fastapi import Request, Response

from app.config import get_settings

COOKIE_PREFIX = "axg_session_"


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


def set_gallery_session_cookie(
    response: Response,
    *,
    gallery_id: str,
    visitor_session_id: str,
    token_version: int,
    ttl_hours: int = 168,
) -> None:
    settings = get_settings()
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
    kwargs: dict[str, Any] = {
        "key": _cookie_name(gallery_id),
        "value": encoded,
        "httponly": True,
        "secure": settings.cookie_secure,
        "samesite": "lax",
        "max_age": safe_hours * 3600,
        "path": "/",
    }
    if settings.cookie_domain:
        kwargs["domain"] = settings.cookie_domain
    response.set_cookie(**kwargs)


def clear_gallery_session_cookie(response: Response, gallery_id: str) -> None:
    settings = get_settings()
    kwargs: dict[str, Any] = {"key": _cookie_name(gallery_id), "path": "/"}
    if settings.cookie_domain:
        kwargs["domain"] = settings.cookie_domain
    response.delete_cookie(**kwargs)


def read_gallery_session_cookie(request: Request, gallery_id: str) -> dict[str, Any] | None:
    raw = request.cookies.get(_cookie_name(gallery_id))
    if not raw:
        return None
    try:
        data = jwt.decode(raw, _get_signing_secret(), algorithms=["HS256"])
    except Exception:
        return None
    if data.get("gid") != gallery_id:
        return None
    return data
