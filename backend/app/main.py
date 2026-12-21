from contextlib import asynccontextmanager
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware

from app.config import get_settings
from app.db import get_db
from app.routers import (
    account,
    admin_galleries,
    admin_photos,
    billing,
    health,
    public_gallery,
    superadmin,
)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    yield
    await get_db().close()


def create_app() -> FastAPI:
    settings = get_settings()
    app = FastAPI(
        title="AGENTX Gallery API",
        version="2.0.0",
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origin_list,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.middleware("http")
    async def add_security_headers(request: Request, call_next):
        response = await call_next(request)
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
        response.headers.setdefault("X-Frame-Options", "DENY")
        return response

    app.include_router(health.router)
    app.include_router(account.router)
    app.include_router(admin_galleries.router)
    app.include_router(admin_photos.router)
    app.include_router(public_gallery.router)
    app.include_router(billing.router)
    app.include_router(superadmin.router)
    return app


app = create_app()
