from dataclasses import dataclass
import time
import httpx
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from app.config import get_settings
from app.db import get_db

_bearer = HTTPBearer(auto_error=False)
_USER_CACHE: dict[str, tuple[str, str | None, str, float]] = {}
_CACHE_TTL_SECONDS = 60.0


@dataclass(frozen=True)
class AuthenticatedUser:
    user_id: str
    email: str | None
    full_name: str
    role: str  # 'visitor' | 'photographer' | 'superadmin'
    account_status: str  # 'active' | 'suspended'


# Alias retrocompatible para código existente
AuthenticatedPhotographer = AuthenticatedUser


async def _verify_supabase_token(token: str) -> tuple[str, str | None, str, str]:
    settings = get_settings()
    if not settings.supabase_configured:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Supabase Auth no está configurado en backend/.env.",
        )

    now = time.monotonic()
    cached = _USER_CACHE.get(token)
    if cached and cached[3] > now:
        return cached[0], cached[1], cached[2], "visitor"

    url = f"{settings.supabase_url.rstrip('/')}/auth/v1/user"
    async with httpx.AsyncClient(timeout=10.0) as client:
        resp = await client.get(
            url,
            headers={
                "apikey": settings.supabase_service_role_key,
                "Authorization": f"Bearer {token}",
            },
        )

    if resp.status_code != 200:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Sesión inválida o expirada. Inicia sesión nuevamente.",
        )

    data = resp.json()
    user_id = data.get("id")
    if not user_id:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Token sin identificador de usuario.",
        )

    email = data.get("email")
    meta = data.get("user_metadata") or {}
    full_name = str(meta.get("full_name") or (email.split("@")[0] if email else "Usuario")).strip()
    meta_role = str(meta.get("role") or "visitor").strip().lower()
    if meta_role not in ("visitor", "photographer"):
        meta_role = "visitor"

    _USER_CACHE[token] = (user_id, email, full_name, now + _CACHE_TTL_SECONDS)
    if len(_USER_CACHE) > 512:
        expired = [k for k, v in _USER_CACHE.items() if v[3] <= now]
        for k in expired:
            _USER_CACHE.pop(k, None)

    return user_id, email, full_name, meta_role


async def _resolve_profile(
    user_id: str,
    email: str | None,
    fallback_name: str,
    fallback_role: str,
) -> AuthenticatedUser:
    settings = get_settings()
    db = get_db()
    role = fallback_role
    full_name = fallback_name
    account_status = "active"

    try:
        profile = await db.select(
            "user_profiles",
            filters={"id": f"eq.{user_id}"},
            single=True,
        )
        if profile:
            role = str(profile.get("role") or role)
            full_name = str(profile.get("full_name") or full_name)
            account_status = str(profile.get("account_status") or "active")
        else:
            # Si todavía no existe perfil, lo crea de forma segura (nunca como superadmin)
            safe_role = role if role in ("visitor", "photographer") else "visitor"
            created = await db.insert(
                "user_profiles",
                {
                    "id": user_id,
                    "role": safe_role,
                    "full_name": full_name,
                    "email": email or "",
                },
                upsert=True,
                on_conflict="id",
                single=True,
            )
            if created:
                role = str(created.get("role") or safe_role)
                full_name = str(created.get("full_name") or full_name)
                account_status = str(created.get("account_status") or "active")
    except HTTPException:
        raise
    except Exception:
        # Fail-closed estricto: jamás escalar privilegios si la consulta de perfil falla
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="No se pudo verificar el perfil de usuario. Intenta nuevamente.",
        )

    if email and email.lower() in settings.superadmin_email_set:
        role = "superadmin"

    if account_status == "suspended":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Tu cuenta se encuentra suspendida. Contacta al soporte de AGENTX.",
        )

    return AuthenticatedUser(
        user_id=user_id,
        email=email,
        full_name=full_name,
        role=role,
        account_status=account_status,
    )


async def get_optional_authenticated_user(
    creds: HTTPAuthorizationCredentials | None = Depends(_bearer),
) -> AuthenticatedUser | None:
    if creds is None or not creds.credentials:
        return None
    user_id, email, full_name, meta_role = await _verify_supabase_token(creds.credentials)
    return await _resolve_profile(user_id, email, full_name, meta_role)


async def get_current_authenticated_user(
    creds: HTTPAuthorizationCredentials | None = Depends(_bearer),
) -> AuthenticatedUser:
    if creds is None or not creds.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Inicia sesión con tu cuenta de AGENTX Gallery para realizar esta acción.",
        )
    user_id, email, full_name, meta_role = await _verify_supabase_token(creds.credentials)
    return await _resolve_profile(user_id, email, full_name, meta_role)


async def get_current_photographer(
    creds: HTTPAuthorizationCredentials | None = Depends(_bearer),
) -> AuthenticatedUser:
    if creds is None or not creds.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Autenticación requerida para AGENTX STUDIO.",
        )
    user_id, email, full_name, meta_role = await _verify_supabase_token(creds.credentials)
    user = await _resolve_profile(user_id, email, full_name, meta_role)
    if user.role not in ("photographer", "superadmin"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Esta sección es exclusiva para cuentas de fotógrafo en AGENTX STUDIO.",
        )
    return user


async def get_current_superadmin(
    creds: HTTPAuthorizationCredentials | None = Depends(_bearer),
) -> AuthenticatedUser:
    if creds is None or not creds.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Autenticación requerida.",
        )
    user_id, email, full_name, meta_role = await _verify_supabase_token(creds.credentials)
    user = await _resolve_profile(user_id, email, full_name, meta_role)
    if user.role != "superadmin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Acceso restringido exclusivamente al superadministrador de AGENTX.",
        )
    return user
