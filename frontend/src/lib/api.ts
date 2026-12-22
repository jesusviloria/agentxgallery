import { getAccessToken } from './supabase';
import type {
  AccountMe,
  AdminFavoritesReport,
  AdminGalleryDetail,
  AdminGallerySummary,
  AdminGalleryVisitorsReport,
  AdminPhoto,
  BulkDownloadJob,
  GalleryBilling,
  PublicGalleryContent,
  PublicGalleryLanding,
  RequestedQuality,
  StudioDashboard,
  SubscribeGalleryResult,
  SuperadminOverview,
  SuperadminPhotographerItem,
  UserProfile,
} from '../types/gallery';

const API_BASE = ((import.meta.env.VITE_API_BASE_URL as string | undefined) || '').replace(/\/$/, '');
const GALLERY_SESSION_PREFIX = 'axg_gallery_session_';
const memoryGallerySessions = new Map<string, string>();

export function getStoredGallerySession(token: string): string | null {
  if (!token) return null;
  const mem = memoryGallerySessions.get(token);
  if (mem) return mem;
  try {
    return window.localStorage.getItem(`${GALLERY_SESSION_PREFIX}${token}`);
  } catch {
    return null;
  }
}

export function setStoredGallerySession(token: string, sessionToken: string | null | undefined): void {
  if (!token || !sessionToken) return;
  memoryGallerySessions.set(token, sessionToken);
  try {
    window.localStorage.setItem(`${GALLERY_SESSION_PREFIX}${token}`, sessionToken);
  } catch {
    // Modo privado Safari o cuota llena: conserva sesión en memoria de la pestaña
  }
}

export function clearStoredGallerySession(token: string): void {
  if (!token) return;
  memoryGallerySessions.delete(token);
  try {
    window.localStorage.removeItem(`${GALLERY_SESSION_PREFIX}${token}`);
  } catch {
    // ignore
  }
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(
  path: string,
  options: RequestInit & { auth?: boolean; optionalAuth?: boolean; galleryToken?: string } = {}
): Promise<T> {
  const { auth, optionalAuth, galleryToken, ...fetchOptions } = options;
  const headers = new Headers(fetchOptions.headers || {});
  if (fetchOptions.body && !(fetchOptions.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (galleryToken) {
    const gallerySession = getStoredGallerySession(galleryToken);
    if (gallerySession && !headers.has('X-Gallery-Session')) {
      headers.set('X-Gallery-Session', gallerySession);
    }
  }
  if (auth || optionalAuth) {
    const token = await getAccessToken();
    if (auth && !token) {
      throw new ApiError(401, 'Inicia sesión para continuar.');
    }
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
  }

  let resp: Response;
  try {
    resp = await fetch(`${API_BASE}${path}`, {
      ...fetchOptions,
      headers,
      credentials: 'include',
    });
  } catch {
    throw new Error('No se pudo conectar con el servidor de AGENTX Gallery. Verifica tu conexión e intenta nuevamente.');
  }

  if (!resp.ok) {
    let msg = `Error ${resp.status}`;
    try {
      const data = await resp.json();
      msg = data.detail || data.message || msg;
    } catch {
      const txt = await resp.text();
      if (txt) msg = txt;
    }
    throw new ApiError(resp.status, msg);
  }

  if (resp.status === 204) {
    return undefined as T;
  }
  return (await resp.json()) as T;
}

/** Subida directa a Backblaze B2 con progreso real y soporte de cancelación. */
export function uploadDirectToPresignedUrl(
  url: string,
  headers: Record<string, string>,
  file: File,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url, true);
    Object.entries(headers).forEach(([k, v]) => xhr.setRequestHeader(k, v));

    const onAbort = () => {
      xhr.abort();
      reject(new Error('Subida cancelada por el usuario.'));
    };
    if (signal) {
      if (signal.aborted) {
        reject(new Error('Subida cancelada por el usuario.'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && onProgress) {
        onProgress(ev.loaded, ev.total);
      }
    };
    xhr.onload = () => {
      signal?.removeEventListener('abort', onAbort);
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(file.size, file.size);
        resolve();
      } else {
        reject(new Error(`Error al subir a Backblaze B2 (${xhr.status})`));
      }
    };
    xhr.onerror = () => {
      signal?.removeEventListener('abort', onAbort);
      reject(new Error('Error de red o CORS al subir a Backblaze B2.'));
    };
    xhr.send(file);
  });
}

export const api = {
  // ---------------- Health ----------------
  health: () =>
    request<{
      status: string;
      version: string;
      supabase_configured: boolean;
      b2_configured: boolean;
      payment_provider: string;
      photographer_signup_enabled: boolean;
    }>('/api/health'),

  // ---------------- Account (Global Visitor / Photographer / Superadmin) ----------------
  getMe: () => request<AccountMe>('/api/account/me', { auth: true }),
  updateMe: (fullName: string) =>
    request<UserProfile>('/api/account/me', {
      method: 'PATCH',
      auth: true,
      body: JSON.stringify({ full_name: fullName }),
    }),

  // ---------------- AGENTX STUDIO (Admin) ----------------
  getStudioDashboard: () => request<StudioDashboard>('/api/admin/dashboard', { auth: true }),

  listGalleries: () => request<AdminGallerySummary[]>('/api/admin/galleries', { auth: true }),

  createGallery: (payload: { title: string; description?: string; welcome_message?: string }) =>
    request<AdminGalleryDetail>('/api/admin/galleries', {
      method: 'POST',
      auth: true,
      body: JSON.stringify(payload),
    }),

  getGallery: (galleryId: string) =>
    request<AdminGalleryDetail>(`/api/admin/galleries/${galleryId}`, { auth: true }),

  updateGallery: (galleryId: string, payload: Record<string, unknown>) =>
    request<AdminGalleryDetail>(`/api/admin/galleries/${galleryId}`, {
      method: 'PATCH',
      auth: true,
      body: JSON.stringify(payload),
    }),

  setCover: (galleryId: string, photoId: string | null) =>
    request<AdminGalleryDetail>(`/api/admin/galleries/${galleryId}/cover`, {
      method: 'PUT',
      auth: true,
      body: JSON.stringify({ photo_id: photoId }),
    }),

  rotateLink: (galleryId: string) =>
    request<AdminGalleryDetail>(`/api/admin/galleries/${galleryId}/rotate-link`, {
      method: 'POST',
      auth: true,
    }),

  deleteGallery: (galleryId: string) =>
    request<void>(`/api/admin/galleries/${galleryId}`, {
      method: 'DELETE',
      auth: true,
    }),

  getFavoritesReport: (galleryId: string) =>
    request<AdminFavoritesReport>(`/api/admin/galleries/${galleryId}/favorites`, { auth: true }),

  getVisitorsReport: (galleryId: string) =>
    request<AdminGalleryVisitorsReport>(`/api/admin/galleries/${galleryId}/visitors`, {
      auth: true,
    }),

  updateVisitorPermissions: (
    galleryId: string,
    visitorUserId: string,
    payload: { is_blocked?: boolean; download_revoked?: boolean }
  ) =>
    request<{ visitor_user_id: string; is_blocked: boolean; download_revoked: boolean }>(
      `/api/admin/galleries/${galleryId}/visitors/${visitorUserId}`,
      {
        method: 'PATCH',
        auth: true,
        body: JSON.stringify(payload),
      }
    ),

  // ---------------- Billing & Subscriptions ($10.000 COP/mes) ----------------
  getGalleryBilling: (galleryId: string) =>
    request<GalleryBilling>(`/api/billing/galleries/${galleryId}`, { auth: true }),

  subscribeGallery: (galleryId: string, provider?: 'wompi' | 'mercadopago' | 'sandbox') =>
    request<SubscribeGalleryResult>(`/api/billing/galleries/${galleryId}/subscribe`, {
      method: 'POST',
      auth: true,
      body: JSON.stringify({ provider: provider ?? null }),
    }),

  cancelGallerySubscription: (galleryId: string) =>
    request<{ status: string; detail: string }>(`/api/billing/galleries/${galleryId}/cancel`, {
      method: 'POST',
      auth: true,
    }),

  // ---------------- Superadmin ----------------
  getSuperadminOverview: () => request<SuperadminOverview>('/api/superadmin/overview', { auth: true }),
  listSuperadminPhotographers: () =>
    request<SuperadminPhotographerItem[]>('/api/superadmin/photographers', { auth: true }),
  updateSuperadminPhotographer: (
    userId: string,
    payload: { account_status?: 'active' | 'suspended'; storage_quota_bytes?: number }
  ) =>
    request<{ user_id: string; account_status: string }>(
      `/api/superadmin/photographers/${userId}`,
      {
        method: 'PATCH',
        auth: true,
        body: JSON.stringify(payload),
      }
    ),

  // ---------------- Admin Photos, RAW Manual Preview & Trash ----------------
  presignPhoto: (galleryId: string, file: File) =>
    request<{
      photo_id: string;
      upload_url: string;
      headers: Record<string, string>;
      is_raw: boolean;
      raw_format: string | null;
    }>(`/api/admin/galleries/${galleryId}/photos/presign`, {
      method: 'POST',
      auth: true,
      body: JSON.stringify({
        filename: file.name,
        mime_type: file.type || 'application/octet-stream',
        size_bytes: file.size,
      }),
    }),

  completePhoto: (galleryId: string, photoId: string) =>
    request<AdminPhoto>(`/api/admin/galleries/${galleryId}/photos/${photoId}/complete`, {
      method: 'POST',
      auth: true,
    }),

  abortPhotoUpload: (galleryId: string, photoId: string) =>
    request<void>(`/api/admin/galleries/${galleryId}/photos/${photoId}/abort-upload`, {
      method: 'DELETE',
      auth: true,
    }),

  presignManualPreview: (galleryId: string, photoId: string, file: File) =>
    request<{
      photo_id: string;
      upload_url: string;
      headers: Record<string, string>;
      source_key_token: string;
    }>(`/api/admin/galleries/${galleryId}/photos/${photoId}/preview/presign`, {
      method: 'POST',
      auth: true,
      body: JSON.stringify({
        filename: file.name,
        mime_type: file.type || 'image/jpeg',
        size_bytes: file.size,
      }),
    }),

  completeManualPreview: (galleryId: string, photoId: string, sourceKeyToken: string) =>
    request<AdminPhoto>(`/api/admin/galleries/${galleryId}/photos/${photoId}/preview/complete`, {
      method: 'POST',
      auth: true,
      body: JSON.stringify({ source_key_token: sourceKeyToken }),
    }),

  reorderPhotos: (galleryId: string, photoIds: string[]) =>
    request<void>(`/api/admin/galleries/${galleryId}/photos/reorder`, {
      method: 'PATCH',
      auth: true,
      body: JSON.stringify({ photo_ids: photoIds }),
    }),

  updatePhoto: (galleryId: string, photoId: string, payload: { download_allowed: boolean }) =>
    request<AdminPhoto>(`/api/admin/galleries/${galleryId}/photos/${photoId}`, {
      method: 'PATCH',
      auth: true,
      body: JSON.stringify(payload),
    }),

  trashPhoto: (galleryId: string, photoId: string) =>
    request<void>(`/api/admin/galleries/${galleryId}/photos/${photoId}`, {
      method: 'DELETE',
      auth: true,
    }),

  bulkTrashPhotos: (galleryId: string, photoIds: string[]) =>
    request<{
      affected_ids: string[];
      skipped_ids: string[];
      trashed_count: number;
      cover_cleared: boolean;
    }>(`/api/admin/galleries/${galleryId}/photos/bulk-trash`, {
      method: 'POST',
      auth: true,
      body: JSON.stringify({ photo_ids: photoIds }),
    }),

  listTrash: (galleryId: string) =>
    request<AdminPhoto[]>(`/api/admin/galleries/${galleryId}/trash`, { auth: true }),

  restorePhoto: (galleryId: string, photoId: string) =>
    request<AdminPhoto>(`/api/admin/galleries/${galleryId}/photos/${photoId}/restore`, {
      method: 'POST',
      auth: true,
    }),

  bulkRestorePhotos: (galleryId: string, photoIds: string[]) =>
    request<{
      affected_ids: string[];
      skipped_ids: string[];
      restored_count: number;
      photos: AdminPhoto[];
    }>(`/api/admin/galleries/${galleryId}/photos/bulk-restore`, {
      method: 'POST',
      auth: true,
      body: JSON.stringify({ photo_ids: photoIds }),
    }),

  permanentlyDeletePhoto: (galleryId: string, photoId: string) =>
    request<void>(`/api/admin/galleries/${galleryId}/photos/${photoId}/permanent`, {
      method: 'DELETE',
      auth: true,
    }),

  bulkPermanentlyDeletePhotos: (galleryId: string, photoIds: string[]) =>
    request<{
      deleted_ids: string[];
      skipped_ids: string[];
      failed_ids?: string[];
      deleted_count: number;
    }>(`/api/admin/galleries/${galleryId}/photos/bulk-permanent-delete`, {
      method: 'POST',
      auth: true,
      body: JSON.stringify({ photo_ids: photoIds, confirm: true }),
    }),

  emptyTrash: (galleryId: string) =>
    request<void>(`/api/admin/galleries/${galleryId}/trash/empty`, {
      method: 'DELETE',
      auth: true,
    }),

  // ---------------- Public Client Gallery ----------------
  getPublicLanding: (token: string) =>
    request<PublicGalleryLanding>(`/api/public/galleries/${encodeURIComponent(token)}`, {
      galleryToken: token,
    }),

  unlockPublicGallery: async (token: string, password?: string) => {
    const res = await request<{
      unlocked: boolean;
      visitor_session_id: string;
      session_token?: string | null;
    }>(`/api/public/galleries/${encodeURIComponent(token)}/unlock`, {
      method: 'POST',
      optionalAuth: true,
      galleryToken: token,
      body: JSON.stringify({ password: password ?? null }),
    });
    if (res.session_token) {
      setStoredGallerySession(token, res.session_token);
    }
    return res;
  },

  logoutPublicGallery: async (token: string) => {
    try {
      await request<void>(`/api/public/galleries/${encodeURIComponent(token)}/logout`, {
        method: 'POST',
        galleryToken: token,
      });
    } finally {
      clearStoredGallerySession(token);
    }
  },

  getPublicPhotos: (token: string) =>
    request<PublicGalleryContent>(`/api/public/galleries/${encodeURIComponent(token)}/photos`, {
      optionalAuth: true,
      galleryToken: token,
    }),

  recordPhotoView: (token: string, photoId: string) =>
    request<void>(`/api/public/galleries/${encodeURIComponent(token)}/photos/${photoId}/view`, {
      method: 'POST',
      optionalAuth: true,
      galleryToken: token,
    }),

  addFavorite: (token: string, photoId: string) =>
    request<void>(`/api/public/galleries/${encodeURIComponent(token)}/favorites/${photoId}`, {
      method: 'POST',
      auth: true,
      galleryToken: token,
    }),

  removeFavorite: (token: string, photoId: string) =>
    request<void>(`/api/public/galleries/${encodeURIComponent(token)}/favorites/${photoId}`, {
      method: 'DELETE',
      auth: true,
      galleryToken: token,
    }),

  requestSingleDownload: (token: string, photoId: string, quality: RequestedQuality) =>
    request<{ download_url: string; filename: string; quality: RequestedQuality }>(
      `/api/public/galleries/${encodeURIComponent(token)}/downloads/single`,
      {
        method: 'POST',
        auth: true,
        galleryToken: token,
        body: JSON.stringify({ photo_id: photoId, quality }),
      }
    ),

  downloadBulkZip: async (
    token: string,
    quality: RequestedQuality,
    onlyFavorites = false
  ): Promise<{ mode: 'stream'; blob: Blob; filename: string } | { mode: 'async_required' }> => {
    const authToken = await getAccessToken();
    if (!authToken) {
      throw new ApiError(401, 'Inicia sesión con tu cuenta para descargar la galería.');
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authToken}`,
    };
    const gallerySession = getStoredGallerySession(token);
    if (gallerySession) {
      headers['X-Gallery-Session'] = gallerySession;
    }
    const resp = await fetch(`${API_BASE}/api/public/galleries/${encodeURIComponent(token)}/downloads/bulk`, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify({ quality, only_favorites: onlyFavorites }),
    });
    if (resp.status === 413) {
      return { mode: 'async_required' };
    }
    if (!resp.ok) {
      let msg = `Error ${resp.status}`;
      try {
        const d = await resp.json();
        msg = d.detail || msg;
      } catch {
        // ignore
      }
      throw new ApiError(resp.status, msg);
    }
    const cd = resp.headers.get('Content-Disposition') || '';
    const match = cd.match(/filename="([^"]+)"/);
    const filename = match?.[1] || `galeria_${quality}.zip`;
    const blob = await resp.blob();
    return { mode: 'stream', blob, filename };
  },

  createBulkDownloadJob: (token: string, quality: RequestedQuality, onlyFavorites = false) =>
    request<BulkDownloadJob>(
      `/api/public/galleries/${encodeURIComponent(token)}/downloads/bulk/jobs`,
      {
        method: 'POST',
        auth: true,
        galleryToken: token,
        body: JSON.stringify({ quality, only_favorites: onlyFavorites }),
      }
    ),

  getBulkDownloadJob: (token: string, jobId: string) =>
    request<BulkDownloadJob>(
      `/api/public/galleries/${encodeURIComponent(token)}/downloads/bulk/jobs/${jobId}`,
      { auth: true, galleryToken: token }
    ),
};
