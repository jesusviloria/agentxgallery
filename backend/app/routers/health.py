from fastapi import APIRouter
from app.config import get_settings

router = APIRouter(prefix="/api", tags=["health"])


@router.get("/health")
async def health_check() -> dict[str, object]:
    settings = get_settings()
    return {
        "status": "ok",
        "version": "2.0.0",
        "env": settings.app_env,
        "supabase_configured": settings.supabase_configured,
        "b2_configured": settings.b2_configured,
        "cdn_configured": settings.cdn_configured,
        "payment_provider": settings.payment_provider,
        "photographer_signup_enabled": settings.enable_photographer_signup,
    }
