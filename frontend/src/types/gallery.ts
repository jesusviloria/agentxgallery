export type GalleryStatus = 'draft' | 'pub' | 'off';
export type AccessMode = 'free' | 'pass';
export type DownloadMode = 'none' | 'sel' | 'all';
export type DownloadQuality = 'orig' | 'opt' | 'both';
export type RequestedQuality = 'orig' | 'opt';
export type ProcessingStatus = 'uploading' | 'pending' | 'processing' | 'ready' | 'needs_preview' | 'failed';
export type PreviewSource = 'auto' | 'manual_override';
export type AccessStatus = 'free_active' | 'payment_pending' | 'subscription_active' | 'expired' | 'suspended';
export type SubscriptionStatus = 'none' | 'pending' | 'active' | 'past_due' | 'canceled' | 'suspended';
export type UserRole = 'visitor' | 'photographer' | 'superadmin';

export interface CommercialInfo {
  access_status: AccessStatus;
  subscription_status: SubscriptionStatus;
  free_access_started_at: string | null;
  free_access_ends_at: string | null;
  next_billing_date: string | null;
  days_remaining: number;
  is_expiring_soon: boolean;
  monthly_price_cop: number;
  visitor_notice: string | null;
}

export interface GalleryStats {
  visits: number;
  unique_sessions: number;
  registered_visitors: number;
  photos: number;
  trashed_photos: number;
  storage_bytes: number;
  favorites_photos_count: number;
  favorites_marks_count: number;
  downloads_single: number;
  downloads_bulk: number;
  downloads_total_files: number;
}

export interface AdminPhoto {
  id: string;
  gallery_id: string;
  drive_asset_id: string | null;
  original_filename: string;
  mime_type: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  is_raw: boolean;
  raw_format: string | null;
  preview_source: PreviewSource;
  processing_status: ProcessingStatus;
  processing_error: string | null;
  sort_order: number;
  download_allowed: boolean;
  is_cover: boolean;
  favorite_count: number;
  thumb_url: string | null;
  preview_url: string | null;
  deleted_at: string | null;
  created_at: string;
}

export interface AdminGallerySummary {
  id: string;
  public_token: string;
  title: string;
  description: string;
  welcome_message: string;
  cover_photo_id: string | null;
  cover_thumb_url: string | null;
  cover_updated_at: string | null;
  status: GalleryStatus;
  access_mode: AccessMode;
  has_password: boolean;
  expires_at: string | null;
  is_revoked: boolean;
  download_mode: DownloadMode;
  download_quality: DownloadQuality;
  allow_single_download: boolean;
  allow_bulk_download: boolean;
  allow_favorites: boolean;
  session_ttl_hours: number;
  commercial: CommercialInfo;
  stats: GalleryStats;
  created_at: string;
  updated_at: string;
}

export interface AdminGalleryDetail extends AdminGallerySummary {
  cover_preview_url: string | null;
  photos: AdminPhoto[];
}

export interface StudioDashboardActivity {
  event_type: string;
  gallery_id: string;
  gallery_title: string;
  visitor_name: string | null;
  quality: string | null;
  photo_count: number;
  created_at: string;
}

export interface StudioDashboard {
  total_galleries: number;
  published_galleries: number;
  total_photos: number;
  total_storage_bytes: number;
  storage_quota_bytes: number;
  total_visitors: number;
  total_downloads: number;
  expiring_soon_galleries: AdminGallerySummary[];
  recent_activity: StudioDashboardActivity[];
}

export interface GalleryVisitorItem {
  visitor_user_id: string;
  full_name: string;
  email: string;
  first_visited_at: string;
  last_activity_at: string;
  sessions_count: number;
  photos_viewed_count: number;
  favorites_count: number;
  downloads_count: number;
  is_blocked: boolean;
  download_revoked: boolean;
}

export interface DownloadHistoryItem {
  id: string;
  event_type: string;
  visitor_user_id: string | null;
  visitor_name: string | null;
  visitor_email: string | null;
  photo_id: string | null;
  quality: string | null;
  photo_count: number;
  created_at: string;
}

export interface AdminGalleryVisitorsReport {
  gallery_id: string;
  total_registered_visitors: number;
  visitors: GalleryVisitorItem[];
  download_history: DownloadHistoryItem[];
}

export interface AdminFavoritePhotoItem {
  photo_id: string;
  original_filename: string;
  thumb_url: string | null;
  favorite_count: number;
  visitor_session_ids: string[];
}

export interface FavoriteSessionBreakdown {
  visitor_session_id: string;
  label: string;
  visitor_email: string | null;
  created_at: string;
  last_seen_at: string;
  photo_ids: string[];
}

export interface AdminFavoritesReport {
  gallery_id: string;
  total_favorited_photos: number;
  total_marks: number;
  photos: AdminFavoritePhotoItem[];
  sessions: FavoriteSessionBreakdown[];
}

export interface UserProfile {
  user_id: string;
  email: string | null;
  full_name: string;
  role: UserRole;
  account_status: string;
}

export interface VisitedGalleryItem {
  gallery_id: string;
  public_token: string;
  title: string;
  cover_thumb_url: string | null;
  last_activity_at: string;
  access_status: AccessStatus;
}

export interface AccountMe {
  profile: UserProfile;
  visited_galleries: VisitedGalleryItem[];
}

export interface PublicGalleryLanding {
  title: string;
  description: string;
  welcome_message: string;
  access_mode: AccessMode;
  blocked_reason: string | null;
  unlocked: boolean;
  cover_url: string | null;
  has_cover: boolean;
  cover_version: string;
  downloads_enabled: boolean;
  commercial: CommercialInfo;
}

export interface PublicPhoto {
  id: string;
  original_filename: string;
  width: number | null;
  height: number | null;
  is_raw: boolean;
  raw_format: string | null;
  processing_status: ProcessingStatus;
  thumb_url: string | null;
  preview_url: string | null;
  can_download: boolean;
}

export interface PublicGalleryContent {
  title: string;
  description: string;
  welcome_message: string;
  cover_version: string;
  download_mode: DownloadMode;
  download_quality: DownloadQuality;
  allow_single_download: boolean;
  allow_bulk_download: boolean;
  allow_favorites: boolean;
  visitor_authenticated: boolean;
  visitor_name: string | null;
  visitor_email: string | null;
  visitor_download_revoked: boolean;
  commercial: CommercialInfo;
  photos: PublicPhoto[];
  favorite_photo_ids: string[];
}

export interface BulkDownloadJob {
  job_id: string;
  status: 'queued' | 'processing' | 'ready' | 'failed' | 'expired';
  total_files: number;
  total_bytes: number;
  download_url: string | null;
  error_message: string | null;
}

export interface PaymentTransaction {
  id: string;
  provider: string;
  provider_transaction_id: string;
  amount_cop: number;
  currency: string;
  status: string;
  webhook_verified: boolean;
  failure_reason: string | null;
  paid_at: string | null;
  created_at: string;
}

export interface GalleryBilling {
  gallery_id: string;
  commercial: CommercialInfo;
  active_provider: string;
  transactions: PaymentTransaction[];
}

export interface SubscribeGalleryResult {
  subscription_id: string;
  provider: string;
  reference: string;
  amount_cop: number;
  currency: string;
  status: string;
  checkout_url: string | null;
  sandbox_mode: boolean;
  configured: boolean;
  instructions: string;
}

export interface SuperadminOverview {
  total_photographers: number;
  total_visitors: number;
  total_galleries: number;
  total_photos: number;
  total_storage_bytes: number;
  active_subscriptions: number;
  approved_revenue_cop: number;
}

export interface SuperadminPhotographerItem {
  user_id: string;
  full_name: string;
  email: string;
  account_status: string;
  galleries_count: number;
  photos_count: number;
  storage_bytes: number;
  storage_quota_bytes: number;
  created_at: string;
}
