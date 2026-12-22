from functools import lru_cache
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_env: str = "development"
    app_port: int = 8001
    cors_origins: str = "http://localhost:5173,http://127.0.0.1:5173"
    cors_origin_regex: str = ""
    public_app_url: str = "http://localhost:5173"

    session_secret: str = ""
    cookie_secure: bool = False
    cookie_domain: str = ""
    cookie_samesite: str = "lax"

    # SaaS & roles
    enable_photographer_signup: bool = True
    superadmin_emails: str = ""

    # Supabase (SOLO BACKEND)
    supabase_url: str = ""
    supabase_service_role_key: str = ""
    supabase_jwt_secret: str = ""

    # Backblaze B2 S3-compatible (SOLO BACKEND)
    b2_endpoint_url: str = ""
    b2_region: str = ""
    b2_bucket_name: str = ""
    b2_application_key_id: str = ""
    b2_application_key: str = ""

    # TTLs y límites
    presign_upload_ttl_seconds: int = 900
    presign_view_ttl_seconds: int = 1800
    presign_download_ttl_seconds: int = 90
    max_upload_file_bytes: int = 157_286_400  # 150 MB (cubre CR3 pesados)
    bulk_stream_max_bytes: int = 524_288_000  # 500 MB
    bulk_stream_max_files: int = 100

    # Modelo comercial (30 días gratis + $10.000 COP/mes por galería)
    gallery_free_days: int = 30
    gallery_monthly_price_cop: int = 10000
    gallery_grace_days: int = 30

    # Pagos Colombia (desacoplado: sandbox | wompi | mercadopago)
    payment_provider: str = "sandbox"
    wompi_public_key: str = ""
    wompi_private_key: str = ""
    wompi_events_secret: str = ""
    wompi_integrity_secret: str = ""
    wompi_sandbox: bool = True
    mercadopago_access_token: str = ""
    mercadopago_webhook_secret: str = ""

    # Private Preview CDN (Cloudflare Workers + Ed25519, solo thumbnails y previews WebP)
    cdn_enabled: bool = False
    cdn_base_url: str = ""
    cdn_signing_private_key: str = ""
    cdn_signing_key_id: str = "k1"
    cdn_token_ttl_seconds: int = 600
    cdn_admin_secret: str = ""

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]

    @property
    def effective_cookie_samesite(self) -> str:
        val = (self.cookie_samesite or "lax").strip().lower()
        if val == "none" and self.cookie_secure:
            return "none"
        if val in ("strict", "lax"):
            return val
        return "lax"

    @property
    def superadmin_email_set(self) -> set[str]:
        return {e.strip().lower() for e in self.superadmin_emails.split(",") if e.strip()}

    @property
    def supabase_configured(self) -> bool:
        return bool(
            self.supabase_url
            and self.supabase_service_role_key
            and not self.supabase_service_role_key.startswith("replace-with-")
            and "YOUR-PROJECT-REF" not in self.supabase_url
        )

    @property
    def b2_configured(self) -> bool:
        return bool(
            self.b2_endpoint_url
            and self.b2_bucket_name
            and self.b2_application_key_id
            and self.b2_application_key
            and not self.b2_application_key.startswith("replace-with-")
        )

    @property
    def cdn_configured(self) -> bool:
        return bool(
            self.cdn_enabled
            and self.cdn_base_url.strip()
            and self.cdn_signing_private_key.strip()
            and not self.cdn_signing_private_key.startswith("replace-with-")
        )


@lru_cache
def get_settings() -> Settings:
    return Settings()
