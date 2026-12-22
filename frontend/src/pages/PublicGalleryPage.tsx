import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { FloatingTabBar } from '../components/FloatingTabBar';
import { FullscreenViewer } from '../components/FullscreenViewer';
import { GlassButton } from '../components/GlassButton';
import { HeartBurst } from '../components/HeartBurst';
import { LockScreen } from '../components/LockScreen';
import { MosaicGrid } from '../components/MosaicGrid';
import { QualityPickerModal } from '../components/QualityPickerModal';
import { VisitorAuthModal } from '../components/VisitorAuthModal';
import { useTheme } from '../hooks/useTheme';
import { useToast } from '../hooks/useToast';
import { ApiError, api, clearStoredGallerySession } from '../lib/api';
import {
  applyGalleryPwaIdentity,
  clearGalleryOfflineCache,
  loadOfflineGallerySnapshot,
  saveOfflineGallerySnapshot,
} from '../lib/pwa';
import { supabase } from '../lib/supabase';
import type {
  PublicGalleryContent,
  PublicGalleryLanding,
  PublicPhoto,
  RequestedQuality,
} from '../types/gallery';

type ViewMode = 'lock' | 'mosaic' | 'favs';
type PendingDownload =
  | { type: 'single'; photo: PublicPhoto }
  | { type: 'bulk'; onlyFavorites: boolean }
  | null;

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export function PublicGalleryPage() {
  const { token = '' } = useParams();
  const { toggleTheme } = useTheme();
  const { showToast } = useToast();

  const [loading, setLoading] = useState(true);
  const [landing, setLanding] = useState<PublicGalleryLanding | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isOffline, setIsOffline] = useState(!navigator.onLine);

  const [view, setView] = useState<ViewMode>('lock');
  const [unlocking, setUnlocking] = useState(false);
  const [content, setContent] = useState<PublicGalleryContent | null>(null);
  const [favorites, setFavorites] = useState<Set<string>>(new Set());

  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const savedScrollY = useRef(0);
  const [heartBurstId, setHeartBurstId] = useState(0);
  const [pendingDownload, setPendingDownload] = useState<PendingDownload>(null);
  const [downloadingBulk, setDownloadingBulk] = useState(false);
  const likingInFlightRef = useRef<Set<string>>(new Set());
  const lastUrlRefreshRef = useRef<number>(0);

  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authModalReason, setAuthModalReason] = useState<string | undefined>(undefined);
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);

  useEffect(() => {
    const goOnline = () => setIsOffline(false);
    const goOffline = () => setIsOffline(true);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);

    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e as BeforeInstallPromptEvent);
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);

    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
    };
  }, []);

  const loadContent = useCallback(async () => {
    const data = await api.getPublicPhotos(token);
    setContent(data);
    setFavorites(new Set(data.favorite_photo_ids));
    applyGalleryPwaIdentity(token, data.title, data.cover_version);

    // Guarda snapshot offline SIN tokens de acceso ni firmas en query strings
    // El Service Worker cachea pasivamente las miniaturas ya cargadas sin competir con la CDN.
    const stripQuery = (u: string | null) => {
      if (!u) return null;
      try {
        const parsed = new URL(u, window.location.origin);
        return `${parsed.origin}${parsed.pathname}`;
      } catch {
        return null;
      }
    };
    const sanitizedSnapshot: PublicGalleryContent = {
      ...data,
      photos: data.photos.map((p) => ({
        ...p,
        thumb_url: stripQuery(p.thumb_url),
        preview_url: null,
      })),
    };
    saveOfflineGallerySnapshot(token, sanitizedSnapshot);
  }, [token]);

  const refreshSignedUrls = useCallback(() => {
    if (isOffline) return;
    const now = Date.now();
    // Evita tormentas de peticiones si varias imágenes fallan a la vez (mín. 15s entre renovaciones)
    if (now - lastUrlRefreshRef.current < 15_000) return;
    lastUrlRefreshRef.current = now;
    void api
      .getPublicPhotos(token)
      .then((data) => {
        setContent(data);
        setFavorites(new Set(data.favorite_photo_ids));
      })
      .catch(() => {});
  }, [isOffline, token]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setErrorMsg(null);

    api
      .getPublicLanding(token)
      .then(async (data) => {
        if (!active) return;
        setLanding(data);
        applyGalleryPwaIdentity(token, data.title, data.cover_version, data.has_cover);

        if (data.blocked_reason) {
          clearStoredGallerySession(token);
          clearGalleryOfflineCache(token);
          setView('lock');
          return;
        }
        // Si la sesión de contraseña ya estaba vigente, abre directamente sin volver a pedir clave
        if (data.unlocked) {
          try {
            await loadContent();
            if (active) setView('mosaic');
            return;
          } catch {
            // Si la sesión caducó o fue revocada, limpia el token local y permanece en pantalla de bienvenida
            clearStoredGallerySession(token);
          }
        }
        setView('lock');
      })
      .catch((err) => {
        if (!active) return;
        // Fallback controlado sin conexión si el visitante ya abrió previamente esta galería
        if (!navigator.onLine) {
          const cached = loadOfflineGallerySnapshot<PublicGalleryContent>(token);
          if (cached) {
            setContent(cached);
            setFavorites(new Set(cached.favorite_photo_ids));
            setView('mosaic');
            applyGalleryPwaIdentity(token, cached.title, cached.cover_version);
            return;
          }
        }
        if (err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 404)) {
          clearStoredGallerySession(token);
          clearGalleryOfflineCache(token);
        }
        setErrorMsg(err instanceof Error ? err.message : 'Esta galería no está disponible.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [token, loadContent]);

  const handleUnlock = useCallback(
    async (password?: string) => {
      setUnlocking(true);
      try {
        await api.unlockPublicGallery(token, password);
        await loadContent();
        setView('mosaic');
        window.scrollTo(0, 0);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'No se pudo acceder a la galería');
      } finally {
        setUnlocking(false);
      }
    },
    [token, loadContent, showToast]
  );

  const requireVisitorAuth = useCallback((reason: string): boolean => {
    if (content?.visitor_authenticated) return true;
    setAuthModalReason(reason);
    setAuthModalOpen(true);
    return false;
  }, [content?.visitor_authenticated]);

  const handleToggleFavorite = useCallback(
    async (index: number) => {
      if (!content || !content.allow_favorites) return;
      if (isOffline) {
        showToast('Conéctate a internet para guardar tus Me gusta');
        return;
      }
      if (!requireVisitorAuth('Inicia sesión o crea tu cuenta gratuita para dar Me gusta y sincronizar tus favoritas.')) {
        return;
      }

      const photo = content.photos[index];
      if (!photo) return;
      if (likingInFlightRef.current.has(photo.id)) return;
      likingInFlightRef.current.add(photo.id);

      const wasFav = favorites.has(photo.id);
      const next = new Set(favorites);
      if (wasFav) {
        next.delete(photo.id);
      } else {
        next.add(photo.id);
        setHeartBurstId((n) => n + 1);
      }
      setFavorites(next);

      try {
        if (wasFav) {
          await api.removeFavorite(token, photo.id);
        } else {
          await api.addFavorite(token, photo.id);
        }
      } catch (err) {
        setFavorites(favorites);
        if (err instanceof ApiError && err.status === 401) {
          setAuthModalReason('Tu sesión expiró. Inicia sesión nuevamente para guardar Me gusta.');
          setAuthModalOpen(true);
        } else {
          showToast(err instanceof Error ? err.message : 'No se pudo guardar Me gusta');
        }
      } finally {
        likingInFlightRef.current.delete(photo.id);
      }
    },
    [content, favorites, token, isOffline, requireVisitorAuth, showToast]
  );

  const triggerUrlDownload = (url: string, filename: string) => {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const executeSingleDownload = useCallback(
    async (photo: PublicPhoto, quality: RequestedQuality) => {
      if (isOffline) {
        showToast('Las descargas requieren conexión a internet');
        return;
      }
      try {
        const res = await api.requestSingleDownload(token, photo.id, quality);
        triggerUrlDownload(res.download_url, res.filename);
        showToast(`Descargando ${res.filename}`);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setAuthModalReason('Inicia sesión con tu cuenta de visitante para descargar esta fotografía.');
          setAuthModalOpen(true);
        } else {
          showToast(err instanceof Error ? err.message : 'Descarga no autorizada');
        }
      }
    },
    [token, isOffline, showToast]
  );

  const executeBulkDownload = useCallback(
    async (quality: RequestedQuality, onlyFavorites: boolean) => {
      if (isOffline) {
        showToast('Las descargas requieren conexión a internet');
        return;
      }
      if (downloadingBulk) return;
      setDownloadingBulk(true);
      showToast('Preparando descarga masiva...');
      try {
        const res = await api.downloadBulkZip(token, quality, onlyFavorites);
        if (res.mode === 'stream') {
          const blobUrl = URL.createObjectURL(res.blob);
          triggerUrlDownload(blobUrl, res.filename);
          window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
          showToast('Descarga ZIP iniciada');
          return;
        }

        showToast('Galería pesada: preparando ZIP en segundo plano...');
        const job = await api.createBulkDownloadJob(token, quality, onlyFavorites);
        for (let attempt = 0; attempt < 90; attempt++) {
          await new Promise((r) => window.setTimeout(r, 2000));
          const status = await api.getBulkDownloadJob(token, job.job_id);
          if (status.status === 'ready' && status.download_url) {
            triggerUrlDownload(status.download_url, `${content?.title || 'galeria'}_${quality}.zip`);
            showToast('ZIP listo. Iniciando descarga...');
            return;
          }
          if (status.status === 'failed') {
            throw new Error(status.error_message || 'No se pudo generar el archivo ZIP');
          }
        }
        showToast('El ZIP sigue procesándose. Inténtalo nuevamente en unos momentos.');
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setAuthModalReason('Inicia sesión con tu cuenta de visitante para descargar la galería.');
          setAuthModalOpen(true);
        } else {
          showToast(err instanceof Error ? err.message : 'Error en descarga');
        }
      } finally {
        setDownloadingBulk(false);
      }
    },
    [token, isOffline, downloadingBulk, showToast, content?.title]
  );

  const handleRequestSingleDownload = useCallback(
    (photo: PublicPhoto) => {
      if (!content) return;
      if (isOffline) {
        showToast('Las descargas requieren conexión a internet');
        return;
      }
      if (!requireVisitorAuth('Crea o inicia sesión en tu cuenta gratuita para descargar fotografías.')) {
        return;
      }
      if (!content.allow_single_download || !photo.can_download) {
        showToast('Descarga no autorizada');
        return;
      }
      if (content.download_quality === 'both') {
        setPendingDownload({ type: 'single', photo });
      } else {
        void executeSingleDownload(photo, content.download_quality);
      }
    },
    [content, isOffline, requireVisitorAuth, showToast, executeSingleDownload]
  );

  const handleRequestBulkDownload = useCallback(() => {
    if (!content) return;
    if (isOffline) {
      showToast('Las descargas requieren conexión a internet');
      return;
    }
    if (!requireVisitorAuth('Inicia sesión con tu cuenta gratuita para descargar la galería completa.')) {
      return;
    }
    if (!content.allow_bulk_download || content.download_mode === 'none') {
      showToast('Descarga desactivada');
      return;
    }
    const onlyFavs = view === 'favs';
    if (content.download_quality === 'both') {
      setPendingDownload({ type: 'bulk', onlyFavorites: onlyFavs });
    } else {
      void executeBulkDownload(content.download_quality, onlyFavs);
    }
  }, [content, view, isOffline, requireVisitorAuth, showToast, executeBulkDownload]);

  const handleExitAndClearSession = useCallback(async () => {
    setViewerIndex(null);
    clearStoredGallerySession(token);
    clearGalleryOfflineCache(token);
    try {
      await api.logoutPublicGallery(token);
    } catch {
      // ignore offline
    }
    setView('lock');
    window.scrollTo(0, 0);
  }, [token]);

  const handleSignOutVisitor = useCallback(async () => {
    await supabase?.auth.signOut();
    clearGalleryOfflineCache(token);
    showToast('Sesión cerrada');
    try {
      await loadContent();
    } catch {
      setView('lock');
    }
  }, [token, loadContent, showToast]);

  const handleInstallPwa = useCallback(async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    const res = await installPrompt.userChoice;
    if (res.outcome === 'accepted') {
      showToast('Instalando galería como aplicación...');
    }
    setInstallPrompt(null);
  }, [installPrompt, showToast]);

  const openViewer = useCallback((idx: number) => {
    savedScrollY.current = window.scrollY;
    setViewerIndex(idx);
  }, []);

  const closeViewer = useCallback(() => {
    setViewerIndex(null);
    window.requestAnimationFrame(() => window.scrollTo(0, savedScrollY.current));
  }, []);

  if (loading) {
    return (
      <>
        <div className="hero-empty" />
        <div className="sheet g">
          <h1>AGENTX Gallery</h1>
          <div className="muted">Cargando galería...</div>
        </div>
      </>
    );
  }

  if (errorMsg || (!landing && !content)) {
    return (
      <LockScreen
        title="AGENTX Gallery"
        welcomeMessage=""
        accessMode="free"
        blockedReason={errorMsg || 'Esta galería no está disponible.'}
        coverUrl={null}
        onToggleTheme={toggleTheme}
      />
    );
  }

  if (view === 'lock' || !content) {
    return (
      <LockScreen
        title={landing?.title || 'AGENTX Gallery'}
        welcomeMessage={landing?.welcome_message || 'Tus fotografías están listas.'}
        accessMode={landing?.access_mode || 'pass'}
        blockedReason={landing?.blocked_reason || null}
        coverUrl={landing?.cover_url || null}
        submitting={unlocking}
        showPhotographerLink={false}
        onToggleTheme={toggleTheme}
        onUnlock={handleUnlock}
      />
    );
  }

  const visibleIndices = content.photos
    .map((_, idx) => idx)
    .filter((idx) => view !== 'favs' || favorites.has(content.photos[idx].id));

  const downloadsEnabled =
    content.download_mode !== 'none' &&
    (content.allow_single_download || content.allow_bulk_download);
  const showBulkButton = content.download_mode !== 'none' && content.allow_bulk_download;

  return (
    <main id="app">
      <div className="bar tp">
        <GlassButton icon="back" label="Salir" onClick={() => void handleExitAndClearSession()} />
        <span style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {installPrompt && (
            <button
              type="button"
              className="g chip-btn"
              style={{ height: 44, padding: '0 14px' }}
              onClick={() => void handleInstallPwa()}
            >
              Instalar app
            </button>
          )}
          <button
            type="button"
            className="g chip-btn"
            style={{ height: 44, padding: '0 14px' }}
            onClick={() => {
              if (content.visitor_authenticated) {
                if (window.confirm(`Conectado como ${content.visitor_name || content.visitor_email}. ¿Cerrar sesión?`)) {
                  void handleSignOutVisitor();
                }
              } else {
                setAuthModalReason(undefined);
                setAuthModalOpen(true);
              }
            }}
          >
            {content.visitor_authenticated ? content.visitor_name || 'Mi cuenta' : 'Iniciar sesión'}
          </button>
          <GlassButton icon="theme" label="Cambiar modo" onClick={toggleTheme} />
          {showBulkButton && (
            <GlassButton
              icon="down"
              label="Descargar todas"
              disabled={downloadingBulk || isOffline}
              onClick={handleRequestBulkDownload}
            />
          )}
        </span>
      </div>

      {/* Aviso de modo sin conexión */}
      {isOffline && (
        <div className="notice-bar offline" role="status">
          <span>Sin conexión a internet. Estás viendo las fotografías en caché (descargas deshabilitadas).</span>
        </div>
      )}

      {/* Aviso discreto de periodo gratuito de 30 días / suscripción */}
      {!isOffline && content.commercial?.visitor_notice && (
        <div className="notice-bar" style={{ marginTop: isOffline ? 6 : 66 }}>
          <span className="muted" style={{ flex: 1 }}>
            {content.commercial.visitor_notice}
          </span>
          {content.commercial.is_expiring_soon && (
            <span className="badge warn">{content.commercial.days_remaining} días</span>
          )}
        </div>
      )}

      {/* Aviso discreto de descargas para visitantes sin cuenta (solo si descargas están activas) */}
      {!isOffline && downloadsEnabled && !content.visitor_authenticated && (
        <div className="notice-bar" style={{ marginTop: content.commercial?.visitor_notice ? 6 : 66 }}>
          <span className="muted">
            Las descargas y Me gusta están habilitados: inicia sesión con tu cuenta gratuita para guardar favoritos y descargar tus fotos.
          </span>
          <button
            type="button"
            className="chip-btn active"
            onClick={() => {
              setAuthModalReason('Inicia sesión o regístrate gratis para dar Me gusta y descargar fotografías.');
              setAuthModalOpen(true);
            }}
          >
            Acceder
          </button>
        </div>
      )}

      <div style={{ marginTop: !isOffline && !content.commercial?.visitor_notice && !(downloadsEnabled && !content.visitor_authenticated) ? 0 : 8 }}>
        <MosaicGrid
          photos={content.photos}
          visibleIndices={visibleIndices}
          favorites={favorites}
          emptyMessage={
            view === 'favs'
              ? content.visitor_authenticated
                ? 'Abre una fotografía y usa el botón Me gusta o toca dos veces dentro de la foto.'
                : 'Inicia sesión para ver y guardar tus fotografías favoritas.'
              : 'Esta galería aún no tiene fotografías.'
          }
          onOpenViewer={openViewer}
          onRetryUrls={refreshSignedUrls}
        />
      </div>

      <FloatingTabBar
        activeTab={view}
        allowFavorites={content.allow_favorites}
        hasPhotos={content.photos.length > 0}
        onSelectMosaic={() => {
          setView('mosaic');
          window.scrollTo(0, 0);
        }}
        onOpenViewer={() => openViewer(visibleIndices[0] ?? 0)}
        onSelectFavs={() => {
          setView('favs');
          window.scrollTo(0, 0);
        }}
      />

      {viewerIndex !== null && (
        <FullscreenViewer
          photos={content.photos}
          initialIndex={viewerIndex}
          favorites={favorites}
          allowFavorites={content.allow_favorites}
          allowSingleDownload={content.allow_single_download}
          visitorAuthenticated={content.visitor_authenticated}
          isOffline={isOffline}
          onClose={closeViewer}
          onToggleFavorite={handleToggleFavorite}
          onDownloadPhoto={handleRequestSingleDownload}
          onPhotoViewed={(photo) => {
            if (!isOffline && content.visitor_authenticated) {
              void api.recordPhotoView(token, photo.id).catch(() => {});
            }
          }}
          onRetryUrls={refreshSignedUrls}
        />
      )}

      <QualityPickerModal
        open={pendingDownload !== null}
        title={pendingDownload?.type === 'bulk' ? 'Descargar galería' : 'Descargar fotografía'}
        onClose={() => setPendingDownload(null)}
        onSelect={(q) => {
          const action = pendingDownload;
          setPendingDownload(null);
          if (!action) return;
          if (action.type === 'single') {
            void executeSingleDownload(action.photo, q);
          } else {
            void executeBulkDownload(q, action.onlyFavorites);
          }
        }}
      />

      <VisitorAuthModal
        open={authModalOpen}
        reason={authModalReason}
        onClose={() => setAuthModalOpen(false)}
        onAuthenticated={() => {
          void loadContent().catch(() => {});
        }}
      />

      <HeartBurst triggerId={heartBurstId} />
    </main>
  );
}
