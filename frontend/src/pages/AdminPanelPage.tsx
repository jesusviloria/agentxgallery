import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { CoverPickerModal } from '../components/CoverPickerModal';
import { GlassButton } from '../components/GlassButton';
import { LockScreen } from '../components/LockScreen';
import { useTheme } from '../hooks/useTheme';
import { useToast } from '../hooks/useToast';
import { ApiError, api, uploadDirectToPresignedUrl } from '../lib/api';
import { applyStudioPwaIdentity } from '../lib/pwa';
import {
  areAllVisibleSelected,
  clearSelection,
  createPermanentDeleteConfirmation,
  deselectVisible,
  executePermanentDeletePhotos,
  executeRestorePhotos,
  executeTrashPhotos,
  filterAndSortPhotos,
  pruneSelection,
  selectAllVisible,
  toggleSelection,
  type PermanentDeleteConfirmation,
  type PhotoFilterMode,
  type PhotoSortMode,
  type StudioPhotosStateSnapshot,
} from '../lib/studioPhotoActions';
import { isSupabaseConfigured, supabase } from '../lib/supabase';
import type {
  AccessMode,
  AdminFavoritesReport,
  AdminGalleryDetail,
  AdminGallerySummary,
  AdminGalleryVisitorsReport,
  AdminPhoto,
  DownloadMode,
  DownloadQuality,
  GalleryBilling,
  GalleryStatus,
  StudioDashboard,
  SubscribeGalleryResult,
  UserRole,
} from '../types/gallery';

type PanelTab = 'settings' | 'visitors' | 'favorites' | 'billing' | 'trash';

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function AdminPanelPage() {
  const { galleryId } = useParams();
  const navigate = useNavigate();
  const { toggleTheme } = useTheme();
  const { showToast } = useToast();

  const [authReady, setAuthReady] = useState(false);
  const [userEmail, setUserEmail] = useState<string | null>(null);
  const [userRole, setUserRole] = useState<UserRole>('photographer');

  const [dashboard, setDashboard] = useState<StudioDashboard | null>(null);
  const [galleries, setGalleries] = useState<AdminGallerySummary[]>([]);
  const [detail, setDetail] = useState<AdminGalleryDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [homeError, setHomeError] = useState<string | null>(null);
  const [brokenThumbIds, setBrokenThumbIds] = useState<Set<string>>(new Set());

  const [newTitle, setNewTitle] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [creating, setCreating] = useState(false);

  const [tab, setTab] = useState<PanelTab>('settings');
  const [favoritesReport, setFavoritesReport] = useState<AdminFavoritesReport | null>(null);
  const [selectedFavSession, setSelectedFavSession] = useState<string>('all');
  const [visitorsReport, setVisitorsReport] = useState<AdminGalleryVisitorsReport | null>(null);
  const [billingInfo, setBillingInfo] = useState<GalleryBilling | null>(null);
  const [checkoutInfo, setCheckoutInfo] = useState<SubscribeGalleryResult | null>(null);
  const [trashedPhotos, setTrashedPhotos] = useState<AdminPhoto[]>([]);

  // Filtros, ordenamiento y selección múltiple (activas + papelera)
  const [photoFilter, setPhotoFilter] = useState<PhotoFilterMode>('all');
  const [photoSort, setPhotoSort] = useState<PhotoSortMode>('order');
  const [photoSearch, setPhotoSearch] = useState('');
  const [selectedPhotoIds, setSelectedPhotoIds] = useState<Set<string>>(() => new Set());
  const [selectedTrashIds, setSelectedTrashIds] = useState<Set<string>>(() => new Set());
  const [busyPhotoAction, setBusyPhotoAction] = useState(false);
  const [permanentDeleteModal, setPermanentDeleteModal] =
    useState<PermanentDeleteConfirmation | null>(null);

  const [coverModalOpen, setCoverModalOpen] = useState(false);
  const [coverPreviewOpen, setCoverPreviewOpen] = useState(false);
  const [savingCover, setSavingCover] = useState(false);

  const [passwordDraft, setPasswordDraft] = useState('');
  const [titleDraft, setTitleDraft] = useState('');
  const [descriptionDraft, setDescriptionDraft] = useState('');
  const [welcomeDraft, setWelcomeDraft] = useState('');

  // Carga en lotes con progreso, cancelación y reintento de fallidos
  const uploadAbortRef = useRef<AbortController | null>(null);
  const [failedFiles, setFailedFiles] = useState<File[]>([]);
  const [uploadState, setUploadState] = useState<{
    active: boolean;
    done: number;
    total: number;
    currentName: string;
    percent: number;
  }>({ active: false, done: 0, total: 0, currentName: '', percent: 0 });

  const manualPreviewInputRef = useRef<HTMLInputElement | null>(null);
  const [manualPreviewTargetId, setManualPreviewTargetId] = useState<string | null>(null);

  const handleAuthError = useCallback(
    async (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) {
        await supabase?.auth.signOut();
        navigate('/panel/login', { replace: true });
        return true;
      }
      if (err instanceof ApiError && err.status === 403) {
        showToast(err.message);
        navigate('/account', { replace: true });
        return true;
      }
      return false;
    },
    [navigate, showToast]
  );

  useEffect(() => {
    applyStudioPwaIdentity();
    if (!isSupabaseConfigured || !supabase) {
      navigate('/panel/login', { replace: true });
      return;
    }

    supabase.auth.getSession().then(({ data }) => {
      if (!data.session) {
        navigate('/panel/login', { replace: true });
        return;
      }
      setUserEmail(data.session.user.email ?? null);
      setAuthReady(true);
      api
        .getMe()
        .then((me) => setUserRole(me.profile.role))
        .catch(() => {});
    });

    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!session) {
        navigate('/panel/login', { replace: true });
      }
    });
    return () => sub.subscription.unsubscribe();
  }, [navigate]);

  const loadHome = useCallback(async () => {
    setLoading(true);
    setHomeError(null);
    try {
      const [list, dash] = await Promise.all([
        api.listGalleries(),
        api.getStudioDashboard().catch(() => null),
      ]);
      setGalleries(list);
      setDashboard(dash);
    } catch (err) {
      if (!(await handleAuthError(err))) {
        const msg = err instanceof Error ? err.message : 'Error cargando galerías';
        setHomeError(msg);
        showToast(msg);
      }
    } finally {
      setLoading(false);
    }
  }, [handleAuthError, showToast]);

  const loadGalleryDetail = useCallback(
    async (id: string, options?: { silent?: boolean }) => {
      const silent = Boolean(options?.silent);
      const scrollY = silent ? window.scrollY : 0;
      if (!silent) {
        setLoading(true);
      }
      try {
        const d = await api.getGallery(id);
        setDetail(d);
        setSelectedPhotoIds((prev) => pruneSelection(prev, d.photos.map((p) => p.id)));
        if (!silent) {
          setBrokenThumbIds(new Set());
          setTitleDraft(d.title);
          setDescriptionDraft(d.description || '');
          setWelcomeDraft(d.welcome_message);
        } else {
          window.requestAnimationFrame(() => window.scrollTo(0, scrollY));
        }
      } catch (err) {
        if (!(await handleAuthError(err))) {
          showToast(err instanceof Error ? err.message : 'Error cargando galería');
        }
      } finally {
        if (!silent) {
          setLoading(false);
        }
      }
    },
    [handleAuthError, showToast]
  );

  useEffect(() => {
    if (!authReady) return;
    if (galleryId) {
      setTab('settings');
      setCheckoutInfo(null);
      setPhotoFilter('all');
      setPhotoSort('order');
      setPhotoSearch('');
      setSelectedPhotoIds(clearSelection());
      setSelectedTrashIds(clearSelection());
      setPermanentDeleteModal(null);
      setTrashedPhotos([]);
      void loadGalleryDetail(galleryId);
    } else {
      setDetail(null);
      void loadHome();
    }
  }, [authReady, galleryId, loadHome, loadGalleryDetail]);

  const currentGalleryId = detail?.id ?? null;

  useEffect(() => {
    if (!detail) return;
    const hasPending = detail.photos.some(
      (p) => p.processing_status === 'pending' || p.processing_status === 'processing'
    );
    if (!hasPending) return;
    const timer = window.setInterval(() => {
      api
        .getGallery(detail.id)
        .then((d) => {
          setDetail(d);
          setSelectedPhotoIds((prev) => pruneSelection(prev, d.photos.map((p) => p.id)));
        })
        .catch(() => {});
    }, 3000);
    return () => window.clearInterval(timer);
  }, [detail]);

  useEffect(() => {
    if (!currentGalleryId) return;
    if (tab === 'favorites') {
      api
        .getFavoritesReport(currentGalleryId)
        .then(setFavoritesReport)
        .catch((err) => showToast(err instanceof Error ? err.message : 'Error cargando favoritas'));
    } else if (tab === 'visitors') {
      api
        .getVisitorsReport(currentGalleryId)
        .then(setVisitorsReport)
        .catch((err) => showToast(err instanceof Error ? err.message : 'Error cargando visitantes'));
    } else if (tab === 'billing') {
      api
        .getGalleryBilling(currentGalleryId)
        .then(setBillingInfo)
        .catch((err) => showToast(err instanceof Error ? err.message : 'Error cargando suscripción'));
    } else if (tab === 'trash') {
      api
        .listTrash(currentGalleryId)
        .then((rows) => {
          setTrashedPhotos(rows);
          setSelectedTrashIds((prev) => pruneSelection(prev, rows.map((r) => r.id)));
        })
        .catch((err) => showToast(err instanceof Error ? err.message : 'Error cargando papelera'));
    }
  }, [currentGalleryId, tab, showToast]);

  const handleCreateGallery = async () => {
    const clean = newTitle.trim();
    if (!clean) return showToast('Escribe un nombre para la galería');
    setCreating(true);
    try {
      const created = await api.createGallery({
        title: clean,
        description: newDescription.trim(),
      });
      setNewTitle('');
      setNewDescription('');
      navigate(`/panel/${created.id}`);
      showToast('Galería creada (30 días gratuitos activos)');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'No se pudo crear la galería');
    } finally {
      setCreating(false);
    }
  };

  const patchGallery = async (updates: Record<string, unknown>, okMessage?: string) => {
    if (!detail) return;
    const y = window.scrollY;
    try {
      const updated = await api.updateGallery(detail.id, updates);
      setDetail(updated);
      if (okMessage) showToast(okMessage);
      window.requestAnimationFrame(() => window.scrollTo(0, y));
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'No se pudo actualizar');
    }
  };

  const runBatchUpload = async (files: File[]) => {
    if (!detail || files.length === 0) return;
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    setFailedFiles([]);
    setUploadState({
      active: true,
      done: 0,
      total: files.length,
      currentName: files[0].name,
      percent: 0,
    });

    let uploaded = 0;
    const failed: File[] = [];
    for (let i = 0; i < files.length; i++) {
      if (controller.signal.aborted) break;
      const file = files[i];
      setUploadState({
        active: true,
        done: i,
        total: files.length,
        currentName: file.name,
        percent: Math.round((i / files.length) * 100),
      });
      let presignedPhotoId: string | null = null;
      try {
        const presign = await api.presignPhoto(detail.id, file);
        presignedPhotoId = presign.photo_id;
        await uploadDirectToPresignedUrl(
          presign.upload_url,
          presign.headers,
          file,
          (loaded, total) => {
            const fileFraction = total > 0 ? loaded / total : 0;
            const overall = Math.round(((i + fileFraction) / files.length) * 100);
            setUploadState((prev) => ({ ...prev, percent: overall }));
          },
          controller.signal
        );
        await api.completePhoto(detail.id, presign.photo_id);
        uploaded++;
      } catch (err) {
        if (presignedPhotoId) {
          void api.abortPhotoUpload(detail.id, presignedPhotoId).catch(() => {});
        }
        if (controller.signal.aborted) break;
        failed.push(file);
        showToast(`${file.name}: ${err instanceof Error ? err.message : 'Error al subir'}`);
      }
    }

    uploadAbortRef.current = null;
    setFailedFiles(failed);
    setUploadState({
      active: false,
      done: uploaded,
      total: files.length,
      currentName: '',
      percent: 100,
    });
    if (uploaded > 0) {
      showToast(`${uploaded} fotografía(s) subidas a Backblaze B2`);
      await loadGalleryDetail(detail.id, { silent: true });
    }
  };

  const handleUploadFiles = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    void runBatchUpload(Array.from(fileList));
  };

  const handleCancelUpload = () => {
    uploadAbortRef.current?.abort();
    showToast('Subida cancelada');
  };

  const handleAttachManualPreview = async (file: File) => {
    if (!detail || !manualPreviewTargetId) return;
    try {
      showToast('Subiendo preview desde Lightroom...');
      const presign = await api.presignManualPreview(detail.id, manualPreviewTargetId, file);
      await uploadDirectToPresignedUrl(presign.upload_url, presign.headers, file);
      await api.completeManualPreview(detail.id, manualPreviewTargetId, presign.source_key_token);
      showToast('Preview asociada. Procesando miniaturas...');
      await loadGalleryDetail(detail.id, { silent: true });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'No se pudo asociar la preview');
    } finally {
      setManualPreviewTargetId(null);
    }
  };

  const handleSelectCover = async (photoId: string | null) => {
    if (!detail) return;
    setSavingCover(true);
    try {
      const updated = await api.setCover(detail.id, photoId);
      setDetail(updated);
      setCoverModalOpen(false);
      showToast(photoId ? 'Portada y icono PWA actualizados' : 'Portada eliminada');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'No se pudo guardar la portada');
    } finally {
      setSavingCover(false);
    }
  };

  const handleMovePhoto = async (index: number, delta: -1 | 1) => {
    if (!detail) return;
    const target = index + delta;
    if (target < 0 || target >= detail.photos.length) return;
    const previousPhotos = detail.photos;
    const next = [...detail.photos];
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item);
    setDetail({ ...detail, photos: next });
    try {
      await api.reorderPhotos(
        detail.id,
        next.map((p) => p.id)
      );
    } catch (err) {
      setDetail((prev) => (prev ? { ...prev, photos: previousPhotos } : prev));
      showToast(err instanceof Error ? err.message : 'No se pudo reordenar');
    }
  };

  const applyStudioSnapshot = useCallback((next: StudioPhotosStateSnapshot) => {
    setDetail(next.detail);
    setTrashedPhotos(next.trashedPhotos);
    setSelectedPhotoIds(next.selectedPhotoIds);
    setSelectedTrashIds(next.selectedTrashIds);
  }, []);

  const handleTrashPhotos = async (photoIds: string[]) => {
    if (!detail || busyPhotoAction || photoIds.length === 0) return;
    const scrollY = window.scrollY;
    setBusyPhotoAction(true);
    try {
      const snapshot: StudioPhotosStateSnapshot = {
        detail,
        trashedPhotos,
        selectedPhotoIds,
        selectedTrashIds,
      };
      const result = await executeTrashPhotos(snapshot, photoIds, api, applyStudioSnapshot);
      applyStudioSnapshot(result.state);
      showToast(result.toast);
      window.requestAnimationFrame(() => window.scrollTo(0, scrollY));
    } finally {
      setBusyPhotoAction(false);
    }
  };

  const handleRestorePhotos = async (photoIds: string[]) => {
    if (!detail || busyPhotoAction || photoIds.length === 0) return;
    const scrollY = window.scrollY;
    setBusyPhotoAction(true);
    try {
      const snapshot: StudioPhotosStateSnapshot = {
        detail,
        trashedPhotos,
        selectedPhotoIds,
        selectedTrashIds,
      };
      const result = await executeRestorePhotos(snapshot, photoIds, api, applyStudioSnapshot);
      applyStudioSnapshot(result.state);
      showToast(result.toast);
      window.requestAnimationFrame(() => window.scrollTo(0, scrollY));
    } finally {
      setBusyPhotoAction(false);
    }
  };

  const openPermanentDeleteConfirmation = (
    targetIds: string[],
    kind: 'single' | 'bulk' | 'empty'
  ) => {
    const dialog = createPermanentDeleteConfirmation(trashedPhotos, targetIds, kind);
    if (dialog) {
      setPermanentDeleteModal(dialog);
    }
  };

  const handleConfirmPermanentDelete = async () => {
    if (!detail || !permanentDeleteModal || busyPhotoAction) return;
    const confirmation = permanentDeleteModal;
    const scrollY = window.scrollY;
    setPermanentDeleteModal(null);
    setBusyPhotoAction(true);
    try {
      const snapshot: StudioPhotosStateSnapshot = {
        detail,
        trashedPhotos,
        selectedPhotoIds,
        selectedTrashIds,
      };
      const result = await executePermanentDeletePhotos(
        snapshot,
        confirmation,
        api,
        applyStudioSnapshot
      );
      applyStudioSnapshot(result.state);
      showToast(result.toast);
      window.requestAnimationFrame(() => window.scrollTo(0, scrollY));
    } finally {
      setBusyPhotoAction(false);
    }
  };

  const visiblePhotos = useMemo(() => {
    if (!detail) return [];
    return filterAndSortPhotos(detail.photos, photoFilter, photoSort, photoSearch);
  }, [detail, photoFilter, photoSort, photoSearch]);

  const handleCopyLink = async () => {
    if (!detail) return;
    const url = `${window.location.origin}/g/${detail.public_token}`;
    try {
      if (navigator.share && /iPhone|iPad|Android/i.test(navigator.userAgent)) {
        await navigator.share({ title: detail.title, url });
        return;
      }
      await navigator.clipboard.writeText(url);
      showToast('Enlace copiado al portapapeles');
    } catch {
      window.prompt('Copia este enlace:', url);
    }
  };

  const handleSignOut = async () => {
    await supabase?.auth.signOut();
    navigate('/panel/login', { replace: true });
  };

  if (!authReady) {
    return null;
  }

  // ---------------- INICIO DE AGENTX STUDIO (/panel) ----------------
  if (!galleryId) {
    const quotaPct = dashboard
      ? Math.min(100, Math.round((dashboard.total_storage_bytes / dashboard.storage_quota_bytes) * 100))
      : 0;

    return (
      <main id="app">
        <div className="bar tp">
          <GlassButton icon="back" label="Ir a inicio público" onClick={() => navigate('/')} />
          <span style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {userRole === 'superadmin' && (
              <button
                type="button"
                className="g chip-btn active"
                style={{ height: 44, padding: '0 14px' }}
                onClick={() => navigate('/superadmin')}
              >
                Superadmin
              </button>
            )}
            <GlassButton icon="theme" label="Cambiar modo" onClick={toggleTheme} />
          </span>
        </div>

        <div className="wrap wide">
          <h1>AGENTX STUDIO</h1>
          {userEmail && <div className="muted" style={{ marginTop: 4 }}>{userEmail}</div>}

          {dashboard && (
            <>
              <h2>Resumen general</h2>
              <div className="list">
                <div className="stats">
                  <div>
                    <b>{dashboard.total_galleries}</b>Galerías
                  </div>
                  <div>
                    <b>{dashboard.total_photos}</b>Fotos
                  </div>
                  <div>
                    <b>{dashboard.total_visitors}</b>Visitantes
                  </div>
                  <div>
                    <b>{dashboard.total_downloads}</b>Descargas
                  </div>
                </div>
                <div className="row" style={{ display: 'block' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 }}>
                    <span className="muted">Almacenamiento utilizado (B2 privado)</span>
                    <b>
                      {formatBytes(dashboard.total_storage_bytes)} / {formatBytes(dashboard.storage_quota_bytes)}
                    </b>
                  </div>
                  <div className="prog">
                    <div className="prog-fill" style={{ width: `${quotaPct}%` }} />
                  </div>
                </div>
              </div>
            </>
          )}

          {dashboard && dashboard.expiring_soon_galleries.length > 0 && (
            <>
              <h2>Próximas a vencer o vencidas</h2>
              <div className="list">
                {dashboard.expiring_soon_galleries.map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    className="row"
                    style={{ width: '100%', textAlign: 'left' }}
                    onClick={() => navigate(`/panel/${g.id}`)}
                  >
                    <div>
                      <div style={{ fontWeight: 600 }}>{g.title}</div>
                      <div className="muted">
                        {g.commercial.access_status === 'expired'
                          ? 'Periodo gratuito vencido'
                          : `Quedan ${g.commercial.days_remaining} día(s)`}
                      </div>
                    </div>
                    <span className="badge warn">Revisar</span>
                  </button>
                ))}
              </div>
            </>
          )}

          <h2>Nueva galería</h2>
          <div className="list" style={{ paddingBottom: 14 }}>
            <input
              type="text"
              className="pill"
              placeholder="Nombre de la sesión (ej. Boda Camila & Mateo)"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void handleCreateGallery()}
            />
            <input
              type="text"
              className="pill"
              placeholder="Descripción breve (opcional)"
              value={newDescription}
              onChange={(e) => setNewDescription(e.target.value)}
            />
            <button
              type="button"
              className="main"
              disabled={creating}
              onClick={() => void handleCreateGallery()}
            >
              {creating ? 'Creando...' : 'Crear galería (30 días gratuitos)'}
            </button>
          </div>

          <h2>Tus galerías</h2>
          <div className="list">
            {loading ? (
              <div className="row muted">Cargando...</div>
            ) : homeError ? (
              <div className="row">
                <span className="muted">{homeError}</span>
                <button type="button" className="chip-btn active" onClick={() => void loadHome()}>
                  Reintentar
                </button>
              </div>
            ) : galleries.length === 0 ? (
              <div className="row muted">Aún no has creado ninguna galería.</div>
            ) : (
              galleries.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  className="row"
                  style={{ width: '100%', textAlign: 'left' }}
                  onClick={() => navigate(`/panel/${g.id}`)}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
                    {g.cover_thumb_url ? (
                      <img src={g.cover_thumb_url} alt="" className="photo-thumb-sm" />
                    ) : (
                      <div
                        className="photo-thumb-sm"
                        style={{ display: 'grid', placeItems: 'center', fontSize: 10, color: 'var(--mut)' }}
                      >
                        Sin portada
                      </div>
                    )}
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {g.title}
                      </div>
                      <div className="muted">
                        {g.stats.photos} fotos · {formatBytes(g.stats.storage_bytes)} · {g.stats.visits} visitas ·{' '}
                        {g.status === 'pub' ? 'Publicada' : g.status === 'draft' ? 'Borrador' : 'Desactivada'} ·{' '}
                        {g.commercial.access_status === 'subscription_active'
                          ? 'Suscripción activa'
                          : g.commercial.access_status === 'expired'
                            ? 'Vencida'
                            : `${g.commercial.days_remaining}d gratis`}
                      </div>
                    </div>
                  </div>
                  <span className="muted">›</span>
                </button>
              ))
            )}
          </div>

          {dashboard && dashboard.recent_activity.length > 0 && (
            <>
              <h2>Actividad reciente</h2>
              <div className="list">
                {dashboard.recent_activity.slice(0, 8).map((ev, idx) => (
                  <div key={`${ev.gallery_id}-${idx}`} className="row">
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>
                        {ev.event_type === 'visit'
                          ? 'Visita'
                          : ev.event_type === 'download_single'
                            ? 'Descarga individual'
                            : ev.event_type === 'download_bulk'
                              ? `Descarga ZIP (${ev.photo_count})`
                              : 'Foto vista'}{' '}
                        · {ev.gallery_title}
                      </div>
                      <div className="muted">
                        {ev.visitor_name || 'Visitante'} · {new Date(ev.created_at).toLocaleString()}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}

          <button type="button" className="main secondary" onClick={() => void handleSignOut()}>
            Cerrar sesión
          </button>
        </div>
      </main>
    );
  }

  // ---------------- DETALLE DE GALERÍA (/panel/:galleryId) ----------------
  if (loading || !detail) {
    return (
      <div className="wrap">
        <div className="muted">Cargando galería...</div>
      </div>
    );
  }

  const coverIndex = detail.cover_photo_id
    ? detail.photos.findIndex((p) => p.id === detail.cover_photo_id)
    : -1;
  const coverPhoto = coverIndex >= 0 ? detail.photos[coverIndex] : null;
  const publicUrl = `${window.location.origin}/g/${detail.public_token}`;

  const filteredFavoritePhotos = (() => {
    if (!favoritesReport) return [];
    if (selectedFavSession === 'all') return favoritesReport.photos;
    return favoritesReport.photos.filter((p) =>
      p.visitor_session_ids.includes(selectedFavSession)
    );
  })();

  return (
    <main id="app">
      <div className="bar tp">
        <GlassButton icon="back" label="Volver a AGENTX STUDIO" onClick={() => navigate('/panel')} />
        <GlassButton icon="theme" label="Cambiar modo" onClick={toggleTheme} />
      </div>

      <div className="wrap wide">
        <h1>{detail.title}</h1>
        <div className="muted" style={{ marginTop: 4 }}>
          {formatBytes(detail.stats.storage_bytes)} almacenados ·{' '}
          {detail.commercial.access_status === 'subscription_active'
            ? 'Suscripción mensual activa'
            : detail.commercial.access_status === 'expired'
              ? 'Periodo gratuito vencido'
              : `Acceso gratuito (${detail.commercial.days_remaining} días restantes)`}
        </div>

        <h2>Resumen</h2>
        <div className="list">
          <div className="stats">
            <div>
              <b>{detail.stats.visits}</b>Visitas
            </div>
            <div>
              <b>{detail.stats.downloads_total_files}</b>Descargas
            </div>
            <div>
              <b>{detail.stats.photos}</b>Fotos
            </div>
            <div>
              <b>{detail.stats.favorites_photos_count}</b>Favoritas
            </div>
          </div>
          <div className="row">
            <span className="muted">Visitantes registrados / Sesiones</span>
            <b>
              {detail.stats.registered_visitors} / {detail.stats.unique_sessions}
            </b>
          </div>
          <div className="row">
            <span className="muted">Descargas individuales / Masivas (ZIP)</span>
            <b>
              {detail.stats.downloads_single} / {detail.stats.downloads_bulk}
            </b>
          </div>
        </div>

        <div className="seg" role="tablist">
          <button type="button" className={tab === 'settings' ? 'on' : ''} onClick={() => setTab('settings')}>
            Galería
          </button>
          <button type="button" className={tab === 'visitors' ? 'on' : ''} onClick={() => setTab('visitors')}>
            Visitantes ({detail.stats.registered_visitors})
          </button>
          <button type="button" className={tab === 'favorites' ? 'on' : ''} onClick={() => setTab('favorites')}>
            Favoritas ({detail.stats.favorites_photos_count})
          </button>
          <button type="button" className={tab === 'billing' ? 'on' : ''} onClick={() => setTab('billing')}>
            Suscripción
          </button>
          <button type="button" className={tab === 'trash' ? 'on' : ''} onClick={() => setTab('trash')}>
            Papelera ({detail.stats.trashed_photos})
          </button>
        </div>

        {tab === 'settings' && (
          <>
            <h2>Fotografía de portada (y icono PWA)</h2>
            <div className="list">
              <div className="row">
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
                  {coverPhoto && (coverPhoto.thumb_url || coverPhoto.preview_url) ? (
                    <img
                      src={coverPhoto.thumb_url || coverPhoto.preview_url || ''}
                      alt={coverPhoto.original_filename}
                      className="cover-preview-thumb"
                    />
                  ) : (
                    <div
                      className="cover-preview-thumb"
                      style={{ display: 'grid', placeItems: 'center', fontSize: 10, color: 'var(--mut)', textAlign: 'center' }}
                    >
                      Sin portada
                    </div>
                  )}
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600 }}>
                      {coverPhoto ? `Foto #${coverIndex + 1}` : 'Sin portada seleccionada'}
                    </div>
                    <div className="muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {coverPhoto
                        ? coverPhoto.original_filename
                        : 'Elige manualmente la portada de bienvenida y el icono de la app.'}
                    </div>
                  </div>
                </div>
                <button type="button" className="chip-btn active" onClick={() => setCoverModalOpen(true)}>
                  {coverPhoto ? 'Cambiar' : 'Elegir'}
                </button>
              </div>
              <div className="row">
                <span>Pantalla de bienvenida</span>
                <button type="button" className="chip-btn" onClick={() => setCoverPreviewOpen(true)}>
                  Previsualizar
                </button>
              </div>
            </div>

            <h2>Presentación</h2>
            <div className="list">
              <label className="row">
                <span>Nombre</span>
                <input
                  type="text"
                  className="inline"
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onBlur={() => {
                    if (titleDraft.trim() && titleDraft.trim() !== detail.title) {
                      void patchGallery({ title: titleDraft.trim() }, 'Nombre actualizado');
                    }
                  }}
                />
              </label>
              <label className="row">
                <span>Descripción</span>
                <input
                  type="text"
                  className="inline"
                  value={descriptionDraft}
                  placeholder="Opcional"
                  onChange={(e) => setDescriptionDraft(e.target.value)}
                  onBlur={() => {
                    if (descriptionDraft.trim() !== (detail.description || '')) {
                      void patchGallery({ description: descriptionDraft.trim() }, 'Descripción actualizada');
                    }
                  }}
                />
              </label>
              <label className="row">
                <span>Mensaje</span>
                <input
                  type="text"
                  className="inline"
                  value={welcomeDraft}
                  onChange={(e) => setWelcomeDraft(e.target.value)}
                  onBlur={() => {
                    if (welcomeDraft.trim() !== detail.welcome_message) {
                      void patchGallery({ welcome_message: welcomeDraft.trim() }, 'Mensaje actualizado');
                    }
                  }}
                />
              </label>
            </div>

            <h2>Fotografías</h2>
            <div
              className="list"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                handleUploadFiles(e.dataTransfer.files);
              }}
            >
              <label className="row">
                <span>Subir fotos (JPG, PNG, HEIC, CR3)</span>
                <input
                  type="file"
                  accept="image/*,.cr3,.CR3,.heic,.HEIC,.heif,.HEIF"
                  multiple
                  disabled={uploadState.active}
                  onChange={(e) => {
                    handleUploadFiles(e.target.files);
                    e.target.value = '';
                  }}
                  style={{ maxWidth: '52%' }}
                />
              </label>

              {uploadState.active && (
                <div className="row" style={{ display: 'block' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12 }}>
                    <span>
                      Subiendo {uploadState.done + 1} de {uploadState.total}: {uploadState.currentName}
                    </span>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <b>{uploadState.percent}%</b>
                      <button type="button" className="chip-btn danger-text" onClick={handleCancelUpload}>
                        Cancelar
                      </button>
                    </div>
                  </div>
                  <div className="prog">
                    <div className="prog-fill" style={{ width: `${uploadState.percent}%` }} />
                  </div>
                </div>
              )}

              {!uploadState.active && failedFiles.length > 0 && (
                <div className="row">
                  <span className="muted">{failedFiles.length} archivo(s) fallaron al subir.</span>
                  <button
                    type="button"
                    className="chip-btn active"
                    onClick={() => void runBatchUpload(failedFiles)}
                  >
                    Reintentar fallidos
                  </button>
                </div>
              )}

              {detail.photos.length > 0 && (
                <div className="photo-toolbar">
                  <input
                    type="search"
                    placeholder="Buscar fotografía..."
                    aria-label="Buscar fotografía"
                    value={photoSearch}
                    onChange={(e) => setPhotoSearch(e.target.value)}
                  />
                  <select
                    aria-label="Filtrar fotografías"
                    value={photoFilter}
                    onChange={(e) => setPhotoFilter(e.target.value as PhotoFilterMode)}
                  >
                    <option value="all">Todas ({detail.photos.length})</option>
                    <option value="ready">Listas</option>
                    <option value="raw">Solo RAW</option>
                    <option value="pending">Pendientes / Error</option>
                    <option value="cover">Portada</option>
                  </select>
                  <select
                    aria-label="Ordenar fotografías"
                    value={photoSort}
                    onChange={(e) => setPhotoSort(e.target.value as PhotoSortMode)}
                  >
                    <option value="order">Orden galería</option>
                    <option value="name">Nombre A–Z</option>
                    <option value="size">Mayor tamaño</option>
                  </select>
                  {visiblePhotos.length > 0 && (() => {
                    const visibleIds = visiblePhotos.map((p) => p.id);
                    const allVisible = areAllVisibleSelected(selectedPhotoIds, visibleIds);
                    return (
                      <button
                        type="button"
                        className={`chip-btn ${allVisible ? 'active' : ''}`}
                        disabled={busyPhotoAction}
                        onClick={() =>
                          setSelectedPhotoIds((prev) =>
                            allVisible ? deselectVisible(prev, visibleIds) : selectAllVisible(prev, visibleIds)
                          )
                        }
                      >
                        {allVisible
                          ? 'Desmarcar visibles'
                          : `Seleccionar todas (${visiblePhotos.length})`}
                      </button>
                    );
                  })()}
                </div>
              )}

              {selectedPhotoIds.size > 0 && (
                <div className="selection-bar" role="region" aria-label="Acciones de selección múltiple">
                  <span className="selection-count">
                    {selectedPhotoIds.size}{' '}
                    {selectedPhotoIds.size === 1 ? 'fotografía seleccionada' : 'fotografías seleccionadas'}
                  </span>
                  <div className="action-group">
                    {visiblePhotos.length > 0 &&
                      !areAllVisibleSelected(
                        selectedPhotoIds,
                        visiblePhotos.map((p) => p.id)
                      ) && (
                        <button
                          type="button"
                          className="chip-btn"
                          disabled={busyPhotoAction}
                          onClick={() =>
                            setSelectedPhotoIds((prev) =>
                              selectAllVisible(
                                prev,
                                visiblePhotos.map((p) => p.id)
                              )
                            )
                          }
                        >
                          Seleccionar todas ({visiblePhotos.length})
                        </button>
                      )}
                    <button
                      type="button"
                      className="chip-btn danger-text"
                      disabled={busyPhotoAction}
                      onClick={() => void handleTrashPhotos(Array.from(selectedPhotoIds))}
                    >
                      {busyPhotoAction
                        ? 'Moviendo...'
                        : `Mover a papelera (${selectedPhotoIds.size})`}
                    </button>
                    <button
                      type="button"
                      className="chip-btn"
                      disabled={busyPhotoAction}
                      onClick={() => setSelectedPhotoIds(clearSelection())}
                    >
                      Cancelar
                    </button>
                  </div>
                </div>
              )}

              {detail.photos.length === 0 ? (
                <div className="row muted">Aún no hay fotografías activas en esta galería.</div>
              ) : visiblePhotos.length === 0 ? (
                <div className="row">
                  <span className="muted">Ninguna fotografía coincide con el filtro actual.</span>
                  <button
                    type="button"
                    className="chip-btn"
                    onClick={() => {
                      setPhotoFilter('all');
                      setPhotoSearch('');
                    }}
                  >
                    Limpiar filtros
                  </button>
                </div>
              ) : (
                visiblePhotos.map((photo, visibleIdx) => {
                  const realIndex = detail.photos.findIndex((p) => p.id === photo.id);
                  const isSelected = selectedPhotoIds.has(photo.id);
                  const canReorder =
                    photoSort === 'order' && photoFilter === 'all' && photoSearch.trim() === '';
                  const thumbSrc =
                    photo.processing_status !== 'uploading' &&
                    photo.processing_status !== 'failed' &&
                    !brokenThumbIds.has(photo.id)
                      ? photo.thumb_url || photo.preview_url || null
                      : null;
                  const placeholderLabel =
                    photo.processing_status === 'uploading'
                      ? 'Sin subir'
                      : photo.processing_status === 'pending' || photo.processing_status === 'processing'
                        ? 'Proc.'
                        : photo.processing_status === 'failed'
                          ? 'Error'
                          : photo.raw_format || 'IMG';

                  return (
                    <div
                      key={photo.id}
                      className={`row ${isSelected ? 'row-selected' : ''}`}
                      style={{ alignItems: 'center' }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: 1 }}>
                        <input
                          type="checkbox"
                          aria-label={`Seleccionar ${photo.original_filename}`}
                          checked={isSelected}
                          disabled={busyPhotoAction}
                          onChange={() =>
                            setSelectedPhotoIds((prev) => toggleSelection(prev, photo.id))
                          }
                        />
                        {thumbSrc ? (
                          <img
                            src={thumbSrc}
                            alt=""
                            className="photo-thumb-sm"
                            loading="lazy"
                            onError={() =>
                              setBrokenThumbIds((prev) => {
                                if (prev.has(photo.id)) return prev;
                                const next = new Set(prev);
                                next.add(photo.id);
                                return next;
                              })
                            }
                          />
                        ) : (
                          <div
                            className="photo-thumb-sm"
                            style={{
                              display: 'grid',
                              placeItems: 'center',
                              fontSize: 10,
                              fontWeight: 600,
                              color: 'var(--mut)',
                              textAlign: 'center',
                              padding: 2,
                            }}
                          >
                            {placeholderLabel}
                          </div>
                        )}
                        <div style={{ minWidth: 0 }}>
                          <div
                            style={{
                              fontSize: 13,
                              fontWeight: 600,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            #{(realIndex >= 0 ? realIndex : visibleIdx) + 1} {photo.original_filename}
                          </div>
                          <div className="muted" style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 2 }}>
                            <span>{formatBytes(photo.size_bytes)}</span>
                            {photo.is_raw && <span className="badge">{photo.raw_format || 'RAW'}</span>}
                            {photo.is_cover && <span className="badge accent">Portada</span>}
                            {photo.processing_status === 'uploading' && (
                              <span className="badge warn">Subida incompleta</span>
                            )}
                            {photo.processing_status === 'pending' || photo.processing_status === 'processing' ? (
                              <span className="badge">Procesando</span>
                            ) : null}
                            {photo.processing_status === 'needs_preview' && (
                              <span className="badge warn">Falta preview JPG</span>
                            )}
                            {photo.processing_status === 'failed' && (
                              <span className="badge warn">Error de proceso</span>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="action-group">
                        {detail.download_mode === 'sel' && (
                          <button
                            type="button"
                            className={`chip-btn ${photo.download_allowed ? 'active' : ''}`}
                            title="Permitir descarga de esta foto"
                            onClick={() => {
                              const nextVal = !photo.download_allowed;
                              setDetail((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      photos: prev.photos.map((p) =>
                                        p.id === photo.id ? { ...p, download_allowed: nextVal } : p
                                      ),
                                    }
                                  : prev
                              );
                              void api
                                .updatePhoto(detail.id, photo.id, { download_allowed: nextVal })
                                .catch((err) => {
                                  setDetail((prev) =>
                                    prev
                                      ? {
                                          ...prev,
                                          photos: prev.photos.map((p) =>
                                            p.id === photo.id
                                              ? { ...p, download_allowed: !nextVal }
                                              : p
                                          ),
                                        }
                                      : prev
                                  );
                                  showToast(err instanceof Error ? err.message : 'Error al actualizar');
                                });
                            }}
                          >
                            {photo.download_allowed ? 'Descarga: Sí' : 'Descarga: No'}
                          </button>
                        )}
                        {photo.is_raw && (
                          <button
                            type="button"
                            className="chip-btn"
                            title="Asociar JPEG exportado desde Lightroom como preview"
                            onClick={() => {
                              setManualPreviewTargetId(photo.id);
                              manualPreviewInputRef.current?.click();
                            }}
                          >
                            Preview JPG
                          </button>
                        )}
                        {canReorder && (
                          <>
                            <button
                              type="button"
                              className="chip-btn"
                              disabled={realIndex <= 0}
                              aria-label="Subir posición"
                              onClick={() => void handleMovePhoto(realIndex, -1)}
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              className="chip-btn"
                              disabled={realIndex < 0 || realIndex >= detail.photos.length - 1}
                              aria-label="Bajar posición"
                              onClick={() => void handleMovePhoto(realIndex, 1)}
                            >
                              ↓
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          className="chip-btn danger-text"
                          disabled={busyPhotoAction}
                          onClick={() => void handleTrashPhotos([photo.id])}
                        >
                          Mover a papelera
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <input
              ref={manualPreviewInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void handleAttachManualPreview(file);
              }}
            />

            <h2>Acceso y enlace</h2>
            <div className="list">
              <label className="row">
                Estado
                <select
                  value={detail.status}
                  onChange={(e) =>
                    void patchGallery({ status: e.target.value as GalleryStatus }, 'Estado actualizado')
                  }
                >
                  <option value="draft">Borrador</option>
                  <option value="pub">Publicada</option>
                  <option value="off">Desactivada</option>
                </select>
              </label>
              <label className="row">
                Entrada
                <select
                  value={detail.access_mode}
                  onChange={(e) =>
                    void patchGallery({ access_mode: e.target.value as AccessMode }, 'Acceso actualizado')
                  }
                >
                  <option value="free">Enlace libre</option>
                  <option value="pass">Con contraseña</option>
                </select>
              </label>
              {detail.access_mode === 'pass' && (
                <div className="row" style={{ display: 'block' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span>Contraseña de la galería</span>
                    <span className="muted">
                      {detail.has_password ? 'Configurada' : 'Sin configurar'}
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <input
                      type="password"
                      placeholder={
                        detail.has_password
                          ? 'Nueva contraseña (mín. 4 caracteres)'
                          : 'Define contraseña (mín. 4 caracteres)'
                      }
                      value={passwordDraft}
                      onChange={(e) => setPasswordDraft(e.target.value)}
                    />
                    <button
                      type="button"
                      className="chip-btn active"
                      style={{ marginTop: 12, padding: '12px 14px' }}
                      disabled={passwordDraft.length < 4}
                      onClick={() => {
                        const pw = passwordDraft;
                        setPasswordDraft('');
                        void patchGallery({ password: pw }, 'Contraseña guardada (Argon2id)');
                      }}
                    >
                      Guardar
                    </button>
                  </div>
                </div>
              )}
              <label className="row">
                Duración de sesión de contraseña
                <select
                  value={detail.session_ttl_hours}
                  onChange={(e) =>
                    void patchGallery(
                      { session_ttl_hours: Number(e.target.value) },
                      'Duración de sesión actualizada'
                    )
                  }
                >
                  <option value={24}>24 horas</option>
                  <option value={72}>3 días</option>
                  <option value={168}>7 días</option>
                  <option value={336}>14 días</option>
                </select>
              </label>
              <label className="row">
                Expira enlace
                <input
                  type="date"
                  value={detail.expires_at ?? ''}
                  onChange={(e) =>
                    void patchGallery(
                      e.target.value
                        ? { expires_at: e.target.value }
                        : { clear_expires_at: true },
                      'Expiración actualizada'
                    )
                  }
                />
              </label>
              <label className="row">
                Revocar enlace
                <input
                  type="checkbox"
                  checked={detail.is_revoked}
                  onChange={(e) =>
                    void patchGallery(
                      { is_revoked: e.target.checked },
                      e.target.checked ? 'Enlace revocado' : 'Enlace reactivado'
                    )
                  }
                />
              </label>
              <div className="row">
                <span className="muted">Creada: {new Date(detail.created_at).toLocaleDateString()}</span>
                <button
                  type="button"
                  className="chip-btn"
                  onClick={() => {
                    if (!window.confirm('¿Generar un enlace nuevo? El enlace anterior dejará de funcionar.')) {
                      return;
                    }
                    void api
                      .rotateLink(detail.id)
                      .then((updated) => {
                        setDetail(updated);
                        showToast('Enlace renovado');
                      })
                      .catch((err) =>
                        showToast(err instanceof Error ? err.message : 'Error al regenerar enlace')
                      );
                  }}
                >
                  Renovar enlace
                </button>
              </div>
            </div>

            <h2>Descargas (solo usuarios con cuenta)</h2>
            <div className="list">
              <label className="row">
                Permitir
                <select
                  value={detail.download_mode}
                  onChange={(e) =>
                    void patchGallery({ download_mode: e.target.value as DownloadMode })
                  }
                >
                  <option value="none">Ninguna</option>
                  <option value="sel">Seleccionadas</option>
                  <option value="all">Todas</option>
                </select>
              </label>
              <label className="row">
                Calidad
                <select
                  value={detail.download_quality}
                  onChange={(e) =>
                    void patchGallery({ download_quality: e.target.value as DownloadQuality })
                  }
                >
                  <option value="orig">Original</option>
                  <option value="opt">Optimizada</option>
                  <option value="both">Ambas</option>
                </select>
              </label>
              <label className="row">
                Individual
                <input
                  type="checkbox"
                  checked={detail.allow_single_download}
                  onChange={(e) => void patchGallery({ allow_single_download: e.target.checked })}
                />
              </label>
              <label className="row">
                Masiva (ZIP)
                <input
                  type="checkbox"
                  checked={detail.allow_bulk_download}
                  onChange={(e) => void patchGallery({ allow_bulk_download: e.target.checked })}
                />
              </label>
              <label className="row">
                Me gusta / Favoritas
                <input
                  type="checkbox"
                  checked={detail.allow_favorites}
                  onChange={(e) => void patchGallery({ allow_favorites: e.target.checked })}
                />
              </label>
            </div>

            <button type="button" className="main" onClick={() => void handleCopyLink()}>
              Copiar / Compartir enlace
            </button>
            <button
              type="button"
              className="main secondary"
              onClick={() => window.open(publicUrl, '_blank', 'noopener,noreferrer')}
            >
              Abrir enlace público
            </button>
          </>
        )}

        {/* VISITANTES Y PERMISOS */}
        {tab === 'visitors' && (
          <>
            <h2>Visitantes registrados en esta galería</h2>
            <div className="list">
              {!visitorsReport || visitorsReport.visitors.length === 0 ? (
                <div className="row muted">
                  Todavía no hay visitantes con cuenta registrados en esta galería.
                </div>
              ) : (
                visitorsReport.visitors.map((v) => (
                  <div key={v.visitor_user_id} className="row" style={{ alignItems: 'flex-start' }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontWeight: 600 }}>
                        {v.full_name}{' '}
                        {v.is_blocked && <span className="badge warn">Bloqueado</span>}
                        {v.download_revoked && <span className="badge">Sin descargas</span>}
                      </div>
                      <div className="muted">{v.email}</div>
                      <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                        Entradas: {v.sessions_count} · Fotos vistas: {v.photos_viewed_count} · ♥ {v.favorites_count} · Descargas: {v.downloads_count}
                      </div>
                      <div className="muted" style={{ fontSize: 11 }}>
                        Última actividad: {new Date(v.last_activity_at).toLocaleString()}
                      </div>
                    </div>
                    <div className="action-group">
                      <button
                        type="button"
                        className="chip-btn"
                        onClick={() => {
                          void api
                            .updateVisitorPermissions(detail.id, v.visitor_user_id, {
                              download_revoked: !v.download_revoked,
                            })
                            .then(() => api.getVisitorsReport(detail.id).then(setVisitorsReport))
                            .then(() =>
                              showToast(
                                v.download_revoked ? 'Descargas habilitadas' : 'Descargas revocadas'
                              )
                            )
                            .catch((err) =>
                              showToast(err instanceof Error ? err.message : 'Error actualizando permiso')
                            );
                        }}
                      >
                        {v.download_revoked ? 'Permitir descargas' : 'Revocar descargas'}
                      </button>
                      <button
                        type="button"
                        className={`chip-btn ${v.is_blocked ? 'active' : 'danger-text'}`}
                        onClick={() => {
                          void api
                            .updateVisitorPermissions(detail.id, v.visitor_user_id, {
                              is_blocked: !v.is_blocked,
                            })
                            .then(() => api.getVisitorsReport(detail.id).then(setVisitorsReport))
                            .then(() =>
                              showToast(v.is_blocked ? 'Visitante desbloqueado' : 'Visitante bloqueado')
                            )
                            .catch((err) =>
                              showToast(err instanceof Error ? err.message : 'Error actualizando bloqueo')
                            );
                        }}
                      >
                        {v.is_blocked ? 'Desbloquear' : 'Bloquear'}
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            <h2>Historial de descargas</h2>
            <div className="list">
              {!visitorsReport || visitorsReport.download_history.length === 0 ? (
                <div className="row muted">No hay descargas registradas todavía.</div>
              ) : (
                visitorsReport.download_history.map((dl) => (
                  <div key={dl.id} className="row">
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>
                        {dl.event_type === 'download_bulk'
                          ? `ZIP masivo (${dl.photo_count} fotos)`
                          : 'Descarga individual'}{' '}
                        · {dl.quality === 'opt' ? 'Optimizada' : 'Original'}
                      </div>
                      <div className="muted">
                        {dl.visitor_name || dl.visitor_email || 'Visitante'} ·{' '}
                        {new Date(dl.created_at).toLocaleString()}
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          </>
        )}

        {/* FAVORITAS */}
        {tab === 'favorites' && (
          <>
            <h2>Selecciones de visitantes</h2>
            <div className="list">
              <label className="row">
                Filtrar por visitante
                <select
                  value={selectedFavSession}
                  onChange={(e) => setSelectedFavSession(e.target.value)}
                >
                  <option value="all">
                    Todos ({favoritesReport?.total_favorited_photos ?? 0} fotos)
                  </option>
                  {(favoritesReport?.sessions ?? []).map((s) => (
                    <option key={s.visitor_session_id} value={s.visitor_session_id}>
                      {s.label} ({s.photo_ids.length} fotos)
                    </option>
                  ))}
                </select>
              </label>
              {filteredFavoritePhotos.length === 0 ? (
                <div className="row muted">Aún no hay fotografías marcadas como favoritas.</div>
              ) : (
                filteredFavoritePhotos.map((item) => (
                  <div key={item.photo_id} className="row">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                      {item.thumb_url ? (
                        <img src={item.thumb_url} alt="" className="photo-thumb-sm" />
                      ) : (
                        <div className="photo-thumb-sm" />
                      )}
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {item.original_filename}
                      </span>
                    </div>
                    <span className="badge accent">♥ {item.favorite_count}</span>
                  </div>
                ))
              )}
            </div>
          </>
        )}

        {/* VIGENCIA 30 DÍAS Y SUSCRIPCIÓN $10.000 COP/MES */}
        {tab === 'billing' && (
          <>
            <h2>Vigencia gratuita y suscripción mensual</h2>
            <div className="list">
              <div className="row">
                <span>Estado de acceso</span>
                <span className={`badge ${detail.commercial.access_status === 'expired' ? 'warn' : 'ok'}`}>
                  {detail.commercial.access_status}
                </span>
              </div>
              <div className="row">
                <span>Inicio periodo gratuito (creación del enlace)</span>
                <span className="muted">
                  {detail.commercial.free_access_started_at
                    ? new Date(detail.commercial.free_access_started_at).toLocaleDateString()
                    : '-'}
                </span>
              </div>
              <div className="row">
                <span>Fin de 30 días gratuitos</span>
                <b>
                  {detail.commercial.free_access_ends_at
                    ? new Date(detail.commercial.free_access_ends_at).toLocaleDateString()
                    : '-'}
                </b>
              </div>
              <div className="row">
                <span>Plan de continuidad</span>
                <b>${detail.commercial.monthly_price_cop.toLocaleString('es-CO')} COP / mes</b>
              </div>
              {detail.commercial.next_billing_date && (
                <div className="row">
                  <span>Próximo cobro</span>
                  <b>{new Date(detail.commercial.next_billing_date).toLocaleDateString()}</b>
                </div>
              )}
              <div className="row">
                <span className="muted">Proveedor configurado</span>
                <span className="badge">{billingInfo?.active_provider || 'sandbox'}</span>
              </div>
            </div>

            {detail.commercial.subscription_status !== 'active' ? (
              <button
                type="button"
                className="main"
                onClick={() => {
                  void api
                    .subscribeGallery(detail.id)
                    .then((res) => {
                      setCheckoutInfo(res);
                      showToast('Orden de suscripción creada (pendiente de confirmación de pago)');
                      return api.getGalleryBilling(detail.id).then(setBillingInfo);
                    })
                    .catch((err) =>
                      showToast(err instanceof Error ? err.message : 'Error iniciando suscripción')
                    );
                }}
              >
                Mantener activa (${detail.commercial.monthly_price_cop.toLocaleString('es-CO')} COP/mes)
              </button>
            ) : (
              <button
                type="button"
                className="main secondary"
                onClick={() => {
                  if (
                    !window.confirm(
                      '¿Cancelar la suscripción mensual? Tus fotografías originales nunca se eliminarán.'
                    )
                  ) {
                    return;
                  }
                  void api
                    .cancelGallerySubscription(detail.id)
                    .then((res) => {
                      showToast(res.detail);
                      return Promise.all([
                        loadGalleryDetail(detail.id),
                        api.getGalleryBilling(detail.id).then(setBillingInfo),
                      ]);
                    })
                    .catch((err) =>
                      showToast(err instanceof Error ? err.message : 'Error cancelando suscripción')
                    );
                }}
              >
                Cancelar suscripción mensual
              </button>
            )}

            {checkoutInfo && (
              <div className="list" style={{ marginTop: 12, padding: 14 }}>
                <div style={{ fontWeight: 600 }}>Referencia: {checkoutInfo.reference}</div>
                <p className="muted" style={{ margin: '6px 0' }}>
                  {checkoutInfo.instructions}
                </p>
                {checkoutInfo.checkout_url && (
                  <a
                    href={checkoutInfo.checkout_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="main"
                  >
                    Ir al pago oficial ({checkoutInfo.provider})
                  </a>
                )}
              </div>
            )}

            <h2>Historial de pagos verificados</h2>
            <div className="list">
              {!billingInfo || billingInfo.transactions.length === 0 ? (
                <div className="row muted">No hay transacciones registradas todavía.</div>
              ) : (
                billingInfo.transactions.map((tx) => (
                  <div key={tx.id} className="row">
                    <div>
                      <div style={{ fontWeight: 600 }}>
                        ${tx.amount_cop.toLocaleString('es-CO')} {tx.currency} · {tx.provider}
                      </div>
                      <div className="muted">
                        {tx.provider_transaction_id} · {new Date(tx.created_at).toLocaleString()}
                      </div>
                    </div>
                    <span className={`badge ${tx.status === 'approved' ? 'ok' : 'warn'}`}>
                      {tx.status}
                    </span>
                  </div>
                ))
              )}
            </div>
          </>
        )}

        {/* PAPELERA RECUPERABLE */}
        {tab === 'trash' && (
          <>
            <h2>Papelera recuperable</h2>
            <div className="list">
              {trashedPhotos.length > 0 && (() => {
                const trashIds = trashedPhotos.map((p) => p.id);
                const allTrashSelected = areAllVisibleSelected(selectedTrashIds, trashIds);
                return (
                  <div className="row" style={{ paddingTop: 10, paddingBottom: 10 }}>
                    <span className="muted">
                      Los archivos originales permanecen protegidos en Backblaze B2 hasta que los elimines definitivamente.
                    </span>
                    <button
                      type="button"
                      className={`chip-btn ${allTrashSelected ? 'active' : ''}`}
                      disabled={busyPhotoAction}
                      onClick={() =>
                        setSelectedTrashIds((prev) =>
                          allTrashSelected ? clearSelection() : selectAllVisible(prev, trashIds)
                        )
                      }
                    >
                      {allTrashSelected
                        ? 'Desmarcar todas'
                        : `Seleccionar todas (${trashedPhotos.length})`}
                    </button>
                  </div>
                );
              })()}

              {selectedTrashIds.size > 0 && (
                <div className="selection-bar" role="region" aria-label="Acciones de papelera">
                  <span className="selection-count">
                    {selectedTrashIds.size}{' '}
                    {selectedTrashIds.size === 1 ? 'foto seleccionada' : 'fotos seleccionadas'} en papelera
                  </span>
                  <div className="action-group">
                    <button
                      type="button"
                      className="chip-btn active"
                      disabled={busyPhotoAction}
                      onClick={() => void handleRestorePhotos(Array.from(selectedTrashIds))}
                    >
                      {busyPhotoAction
                        ? 'Restaurando...'
                        : `Restaurar (${selectedTrashIds.size})`}
                    </button>
                    <button
                      type="button"
                      className="chip-btn danger-solid"
                      disabled={busyPhotoAction}
                      onClick={() =>
                        openPermanentDeleteConfirmation(Array.from(selectedTrashIds), 'bulk')
                      }
                    >
                      Eliminar definitivamente ({selectedTrashIds.size})
                    </button>
                    <button
                      type="button"
                      className="chip-btn"
                      disabled={busyPhotoAction}
                      onClick={() => setSelectedTrashIds(clearSelection())}
                    >
                      Cancelar
                    </button>
                  </div>
                </div>
              )}

              {trashedPhotos.length === 0 ? (
                <div className="row muted">La papelera está vacía.</div>
              ) : (
                trashedPhotos.map((photo) => {
                  const isTrashSelected = selectedTrashIds.has(photo.id);
                  return (
                    <div
                      key={photo.id}
                      className={`row ${isTrashSelected ? 'row-selected' : ''}`}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: 1 }}>
                        <input
                          type="checkbox"
                          aria-label={`Seleccionar en papelera ${photo.original_filename}`}
                          checked={isTrashSelected}
                          disabled={busyPhotoAction}
                          onChange={() =>
                            setSelectedTrashIds((prev) => toggleSelection(prev, photo.id))
                          }
                        />
                        {photo.thumb_url || photo.preview_url ? (
                          <img
                            src={photo.thumb_url || photo.preview_url || ''}
                            alt=""
                            className="photo-thumb-sm"
                          />
                        ) : (
                          <div
                            className="photo-thumb-sm"
                            style={{
                              display: 'grid',
                              placeItems: 'center',
                              fontSize: 10,
                              fontWeight: 600,
                              color: 'var(--mut)',
                            }}
                          >
                            {photo.is_raw ? photo.raw_format || 'RAW' : 'IMG'}
                          </div>
                        )}
                        <div style={{ minWidth: 0 }}>
                          <div
                            style={{
                              fontSize: 13,
                              fontWeight: 600,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {photo.original_filename}
                          </div>
                          <div className="muted">
                            {formatBytes(photo.size_bytes)}
                            {photo.deleted_at
                              ? ` · Eliminada ${new Date(photo.deleted_at).toLocaleDateString()}`
                              : ''}
                          </div>
                        </div>
                      </div>
                      <div className="action-group">
                        <button
                          type="button"
                          className="chip-btn active"
                          disabled={busyPhotoAction}
                          onClick={() => void handleRestorePhotos([photo.id])}
                        >
                          Restaurar
                        </button>
                        <button
                          type="button"
                          className="chip-btn danger-text"
                          disabled={busyPhotoAction}
                          onClick={() => openPermanentDeleteConfirmation([photo.id], 'single')}
                        >
                          Eliminar definitivamente
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {trashedPhotos.length > 0 && (
              <button
                type="button"
                className="main danger"
                disabled={busyPhotoAction}
                onClick={() =>
                  openPermanentDeleteConfirmation(
                    trashedPhotos.map((p) => p.id),
                    'empty'
                  )
                }
              >
                Vaciar papelera definitivamente ({trashedPhotos.length})
              </button>
            )}
          </>
        )}
      </div>

      {permanentDeleteModal && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="perm-del-title"
          onClick={() => setPermanentDeleteModal(null)}
        >
          <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
            <span className="badge warn">Acción irreversible</span>
            <h1 id="perm-del-title" style={{ fontSize: 21, marginTop: 10 }}>
              {permanentDeleteModal.title}
            </h1>
            <p className="muted" style={{ marginTop: 8, lineHeight: 1.45 }}>
              {permanentDeleteModal.description}
            </p>
            {permanentDeleteModal.sampleNames.length > 0 && (
              <div className="confirm-file-list">
                {permanentDeleteModal.sampleNames.map((name, i) => (
                  <div key={`${name}-${i}`} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    • {name}
                  </div>
                ))}
                {permanentDeleteModal.count > permanentDeleteModal.sampleNames.length && (
                  <div>
                    … y {permanentDeleteModal.count - permanentDeleteModal.sampleNames.length} más
                  </div>
                )}
              </div>
            )}
            <button
              type="button"
              className="main danger"
              style={{ marginTop: 16 }}
              onClick={() => void handleConfirmPermanentDelete()}
            >
              Sí, eliminar definitivamente
            </button>
            <button
              type="button"
              className="main secondary"
              onClick={() => setPermanentDeleteModal(null)}
            >
              Cancelar
            </button>
          </div>
        </div>
      )}

      <CoverPickerModal
        open={coverModalOpen}
        photos={detail.photos}
        currentCoverId={detail.cover_photo_id}
        saving={savingCover}
        onSelectCover={(pid) => void handleSelectCover(pid)}
        onClose={() => setCoverModalOpen(false)}
      />

      {coverPreviewOpen && (
        <div style={{ position: 'fixed', inset: 0, zIndex: 15, background: 'var(--bg)' }}>
          <LockScreen
            title={detail.title}
            welcomeMessage={detail.welcome_message}
            accessMode={detail.access_mode}
            blockedReason={null}
            coverUrl={detail.cover_preview_url}
            previewMode
            onToggleTheme={toggleTheme}
            onClosePreview={() => setCoverPreviewOpen(false)}
          />
        </div>
      )}
    </main>
  );
}
