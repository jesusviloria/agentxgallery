from datetime import date, datetime
from typing import Literal
from pydantic import BaseModel, Field

GalleryStatus = Literal["draft", "pub", "off"]
AccessMode = Literal["free", "pass"]
DownloadMode = Literal["none", "sel", "all"]
DownloadQuality = Literal["orig", "opt", "both"]
RequestedQuality = Literal["orig", "opt"]
ProcessingStatus = Literal["uploading", "pending", "processing", "ready", "needs_preview", "failed"]
PreviewSource = Literal["auto", "manual_override"]
AccessStatus = Literal["free_active", "payment_pending", "subscription_active", "expired", "suspended"]
SubscriptionStatus = Literal["none", "pending", "active", "past_due", "canceled", "suspended"]
UserRole = Literal["visitor", "photographer", "superadmin"]


class CommercialInfoOut(BaseModel):
    access_status: AccessStatus = "free_active"
    subscription_status: SubscriptionStatus = "none"
    free_access_started_at: datetime | None = None
    free_access_ends_at: datetime | None = None
    next_billing_date: datetime | None = None
    days_remaining: int = 30
    is_expiring_soon: bool = False
    monthly_price_cop: int = 10000
    visitor_notice: str | None = None


class GalleryStats(BaseModel):
    visits: int = 0
    unique_sessions: int = 0
    registered_visitors: int = 0
    photos: int = 0
    trashed_photos: int = 0
    storage_bytes: int = 0
    favorites_photos_count: int = 0
    favorites_marks_count: int = 0
    downloads_single: int = 0
    downloads_bulk: int = 0
    downloads_total_files: int = 0


class AdminPhotoOut(BaseModel):
    id: str
    gallery_id: str
    drive_asset_id: str | None = None
    original_filename: str
    mime_type: str
    size_bytes: int
    width: int | None = None
    height: int | None = None
    is_raw: bool = False
    raw_format: str | None = None
    preview_source: PreviewSource = "auto"
    processing_status: ProcessingStatus
    processing_error: str | None = None
    sort_order: int
    download_allowed: bool
    is_cover: bool = False
    favorite_count: int = 0
    thumb_url: str | None = None
    preview_url: str | None = None
    deleted_at: datetime | None = None
    created_at: datetime


class AdminGallerySummary(BaseModel):
    id: str
    public_token: str
    title: str
    description: str = ""
    welcome_message: str
    cover_photo_id: str | None = None
    cover_thumb_url: str | None = None
    cover_updated_at: datetime | None = None
    status: GalleryStatus
    access_mode: AccessMode
    has_password: bool
    expires_at: date | None = None
    is_revoked: bool
    download_mode: DownloadMode
    download_quality: DownloadQuality
    allow_single_download: bool
    allow_bulk_download: bool
    allow_favorites: bool
    session_ttl_hours: int = 168
    commercial: CommercialInfoOut = Field(default_factory=CommercialInfoOut)
    stats: GalleryStats
    created_at: datetime
    updated_at: datetime


class AdminGalleryDetail(AdminGallerySummary):
    cover_preview_url: str | None = None
    photos: list[AdminPhotoOut] = Field(default_factory=list)


class StudioDashboardActivity(BaseModel):
    event_type: str
    gallery_id: str
    gallery_title: str
    visitor_name: str | None = None
    quality: str | None = None
    photo_count: int = 1
    created_at: datetime


class StudioDashboardOut(BaseModel):
    total_galleries: int
    published_galleries: int
    total_photos: int
    total_storage_bytes: int
    storage_quota_bytes: int
    total_visitors: int
    total_downloads: int
    expiring_soon_galleries: list[AdminGallerySummary]
    recent_activity: list[StudioDashboardActivity]


class GalleryVisitorItem(BaseModel):
    visitor_user_id: str
    full_name: str
    email: str
    first_visited_at: datetime
    last_activity_at: datetime
    sessions_count: int
    photos_viewed_count: int
    favorites_count: int
    downloads_count: int
    is_blocked: bool
    download_revoked: bool


class DownloadHistoryItem(BaseModel):
    id: str
    event_type: str
    visitor_user_id: str | None = None
    visitor_name: str | None = None
    visitor_email: str | None = None
    photo_id: str | None = None
    quality: str | None = None
    photo_count: int = 1
    created_at: datetime


class AdminGalleryVisitorsReport(BaseModel):
    gallery_id: str
    total_registered_visitors: int
    visitors: list[GalleryVisitorItem]
    download_history: list[DownloadHistoryItem]


class VisitorPermissionUpdateIn(BaseModel):
    is_blocked: bool | None = None
    download_revoked: bool | None = None


class GalleryCreateIn(BaseModel):
    title: str = Field(min_length=1, max_length=160)
    description: str = Field(default="", max_length=500)
    welcome_message: str = Field(default="Tus fotografías están listas.", max_length=300)


class GalleryUpdateIn(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=160)
    description: str | None = Field(default=None, max_length=500)
    welcome_message: str | None = Field(default=None, max_length=300)
    status: GalleryStatus | None = None
    access_mode: AccessMode | None = None
    password: str | None = Field(default=None, min_length=4, max_length=128)
    clear_password: bool = False
    expires_at: date | None = None
    clear_expires_at: bool = False
    is_revoked: bool | None = None
    download_mode: DownloadMode | None = None
    download_quality: DownloadQuality | None = None
    allow_single_download: bool | None = None
    allow_bulk_download: bool | None = None
    allow_favorites: bool | None = None
    session_ttl_hours: int | None = Field(default=None, ge=1, le=720)


class CoverUpdateIn(BaseModel):
    photo_id: str | None = None


class PhotoPresignIn(BaseModel):
    filename: str = Field(min_length=1, max_length=255)
    mime_type: str = Field(default="application/octet-stream", max_length=120)
    size_bytes: int = Field(gt=0)
    drive_asset_id: str | None = None


class PhotoPresignOut(BaseModel):
    photo_id: str
    upload_url: str
    headers: dict[str, str]
    is_raw: bool
    raw_format: str | None = None


class ManualPreviewPresignIn(BaseModel):
    filename: str = Field(min_length=1, max_length=255)
    mime_type: str = Field(default="image/jpeg", max_length=120)
    size_bytes: int = Field(gt=0)


class ManualPreviewPresignOut(BaseModel):
    photo_id: str
    upload_url: str
    headers: dict[str, str]
    source_key_token: str


class ManualPreviewCompleteIn(BaseModel):
    source_key_token: str


class PhotosReorderIn(BaseModel):
    photo_ids: list[str] = Field(min_length=1)


class PhotosBulkActionIn(BaseModel):
    photo_ids: list[str] = Field(min_length=1, max_length=500)


class PhotosBulkPermanentDeleteIn(BaseModel):
    photo_ids: list[str] = Field(min_length=1, max_length=500)
    confirm: bool = False


class PhotosBulkTrashOut(BaseModel):
    affected_ids: list[str]
    skipped_ids: list[str]
    trashed_count: int
    cover_cleared: bool = False


class PhotosBulkRestoreOut(BaseModel):
    affected_ids: list[str]
    skipped_ids: list[str]
    restored_count: int
    photos: list[AdminPhotoOut] = Field(default_factory=list)


class PhotosBulkPermanentDeleteOut(BaseModel):
    deleted_ids: list[str]
    skipped_ids: list[str]
    failed_ids: list[str] = Field(default_factory=list)
    deleted_count: int


class PhotoUpdateIn(BaseModel):
    download_allowed: bool


class FavoriteSessionBreakdown(BaseModel):
    visitor_session_id: str
    label: str
    visitor_email: str | None = None
    created_at: datetime
    last_seen_at: datetime
    photo_ids: list[str]


class AdminFavoritePhotoItem(BaseModel):
    photo_id: str
    original_filename: str
    thumb_url: str | None = None
    favorite_count: int
    visitor_session_ids: list[str]


class AdminFavoritesReport(BaseModel):
    gallery_id: str
    total_favorited_photos: int
    total_marks: int
    photos: list[AdminFavoritePhotoItem]
    sessions: list[FavoriteSessionBreakdown]


# ---------------- Esquemas de Cuenta de Usuario ----------------


class UserProfileOut(BaseModel):
    user_id: str
    email: str | None = None
    full_name: str
    role: UserRole
    account_status: str


class UserProfileUpdateIn(BaseModel):
    full_name: str = Field(min_length=1, max_length=120)


class VisitedGalleryItem(BaseModel):
    gallery_id: str
    public_token: str
    title: str
    cover_thumb_url: str | None = None
    last_activity_at: datetime
    access_status: AccessStatus


class AccountMeOut(BaseModel):
    profile: UserProfileOut
    visited_galleries: list[VisitedGalleryItem] = Field(default_factory=list)


# ---------------- Esquemas Públicos (sin claves internas B2) ----------------


class PublicGalleryLanding(BaseModel):
    title: str
    description: str = ""
    welcome_message: str
    access_mode: AccessMode
    blocked_reason: str | None = None
    unlocked: bool = False
    cover_url: str | None = None
    has_cover: bool = False
    cover_version: str = "0"
    downloads_enabled: bool = False
    commercial: CommercialInfoOut = Field(default_factory=CommercialInfoOut)


class PublicUnlockIn(BaseModel):
    password: str | None = None


class PublicUnlockOut(BaseModel):
    unlocked: bool
    visitor_session_id: str
    session_token: str | None = None


class PublicPhotoOut(BaseModel):
    id: str
    original_filename: str
    width: int | None = None
    height: int | None = None
    is_raw: bool = False
    raw_format: str | None = None
    processing_status: ProcessingStatus
    thumb_url: str | None = None
    preview_url: str | None = None
    can_download: bool


class PublicGalleryContent(BaseModel):
    title: str
    description: str = ""
    welcome_message: str
    cover_version: str = "0"
    download_mode: DownloadMode
    download_quality: DownloadQuality
    allow_single_download: bool
    allow_bulk_download: bool
    allow_favorites: bool
    visitor_authenticated: bool = False
    visitor_name: str | None = None
    visitor_email: str | None = None
    visitor_download_revoked: bool = False
    commercial: CommercialInfoOut = Field(default_factory=CommercialInfoOut)
    photos: list[PublicPhotoOut]
    favorite_photo_ids: list[str]


class SingleDownloadIn(BaseModel):
    photo_id: str
    quality: RequestedQuality = "orig"


class SingleDownloadOut(BaseModel):
    download_url: str
    filename: str
    quality: RequestedQuality


class BulkDownloadIn(BaseModel):
    quality: RequestedQuality = "orig"
    only_favorites: bool = False


class BulkDownloadJobOut(BaseModel):
    job_id: str
    status: Literal["queued", "processing", "ready", "failed", "expired"]
    total_files: int
    total_bytes: int
    download_url: str | None = None
    error_message: str | None = None


# ---------------- Esquemas de Suscripciones y Pagos ----------------


class PaymentTransactionOut(BaseModel):
    id: str
    provider: str
    provider_transaction_id: str
    amount_cop: int
    currency: str
    status: str
    webhook_verified: bool
    failure_reason: str | None = None
    paid_at: datetime | None = None
    created_at: datetime


class GalleryBillingOut(BaseModel):
    gallery_id: str
    commercial: CommercialInfoOut
    active_provider: str
    transactions: list[PaymentTransactionOut] = Field(default_factory=list)


class SubscribeGalleryIn(BaseModel):
    provider: Literal["wompi", "mercadopago", "sandbox"] | None = None


class SubscribeGalleryOut(BaseModel):
    subscription_id: str
    provider: str
    reference: str
    amount_cop: int
    currency: str
    status: str
    checkout_url: str | None = None
    sandbox_mode: bool = True
    configured: bool = False
    instructions: str


# ---------------- Esquemas de Superadministrador ----------------


class SuperadminPhotographerItem(BaseModel):
    user_id: str
    full_name: str
    email: str
    account_status: str
    galleries_count: int
    photos_count: int
    storage_bytes: int
    storage_quota_bytes: int
    created_at: datetime


class SuperadminOverviewOut(BaseModel):
    total_photographers: int
    total_visitors: int
    total_galleries: int
    total_photos: int
    total_storage_bytes: int
    active_subscriptions: int
    approved_revenue_cop: int


class SuperadminPhotographerUpdateIn(BaseModel):
    account_status: Literal["active", "suspended"] | None = None
    storage_quota_bytes: int | None = Field(default=None, gt=0)


class SuperadminGalleryStatusIn(BaseModel):
    access_status: AccessStatus
