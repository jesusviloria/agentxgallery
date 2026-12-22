import { useCallback, useEffect, useRef, useState, type MouseEvent, type TouchEvent } from 'react';
import type { PublicPhoto } from '../types/gallery';
import { GlassButton } from './GlassButton';
import { Icon } from './Icons';

interface FullscreenViewerProps {
  photos: PublicPhoto[];
  initialIndex: number;
  favorites: Set<string>;
  allowFavorites: boolean;
  allowSingleDownload: boolean;
  visitorAuthenticated: boolean;
  isOffline: boolean;
  onClose: () => void;
  onToggleFavorite: (index: number) => void;
  onDownloadPhoto: (photo: PublicPhoto) => void;
  onPhotoViewed?: (photo: PublicPhoto) => void;
  onRetryUrls?: () => void;
}

/**
 * Visor fotográfico responsive 2.0:
 * - Aprovecha 100% del espacio disponible en escritorio, tablet, móvil vertical y horizontal.
 * - NUNCA recorta la fotografía (`object-fit: contain` estricto).
 * - Doble clic / doble toque EXCLUSIVAMENTE dentro de la etiqueta `<img>` abierta -> Me gusta
 *   (nunca zoom, nunca propaga al fondo, doble clic fuera de la foto no ejecuta ninguna acción).
 * - Botón visible de Me gusta sincronizado con la cuenta del visitante.
 */
export function FullscreenViewer({
  photos,
  initialIndex,
  favorites,
  allowFavorites,
  allowSingleDownload,
  visitorAuthenticated,
  isOffline,
  onClose,
  onToggleFavorite,
  onDownloadPhoto,
  onPhotoViewed,
  onRetryUrls,
}: FullscreenViewerProps) {
  const [currentIndex, setCurrentIndex] = useState(initialIndex);
  const [failedSlideUrls, setFailedSlideUrls] = useState<Map<string, string>>(new Map());
  const [failedDockIds, setFailedDockIds] = useState<Set<string>>(new Set());
  const trackRef = useRef<HTMLDivElement | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const lastTouchTapRef = useRef<{ time: number; index: number } | null>(null);
  const viewedSetRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    setFailedSlideUrls((prev) => {
      if (prev.size === 0) return prev;
      const next = new Map<string, string>();
      for (const p of photos) {
        const currentSrc = p.preview_url || p.thumb_url || '';
        const prevSrc = prev.get(p.id);
        if (prevSrc && prevSrc === currentSrc) {
          next.set(p.id, prevSrc);
        }
      }
      return next.size === prev.size ? prev : next;
    });
    setFailedDockIds(new Set());
  }, [photos]);

  const jumpTo = useCallback((idx: number, smooth = true) => {
    const track = trackRef.current;
    if (!track) return;
    track.scrollTo({
      left: idx * track.clientWidth,
      behavior: smooth ? 'smooth' : 'auto',
    });
  }, []);

  const move = useCallback(
    (delta: number) => {
      if (photos.length === 0) return;
      const next = (currentIndex + delta + photos.length) % photos.length;
      jumpTo(next, true);
    },
    [currentIndex, photos.length, jumpTo]
  );

  useEffect(() => {
    document.body.style.overflow = 'hidden';
    jumpTo(initialIndex, false);
    const onResize = () => jumpTo(currentIndex, false);
    window.addEventListener('resize', onResize);
    return () => {
      document.body.style.overflow = '';
      window.removeEventListener('resize', onResize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialIndex]);

  useEffect(() => {
    const photo = photos[currentIndex];
    if (photo && onPhotoViewed && !viewedSetRef.current.has(photo.id)) {
      viewedSetRef.current.add(photo.id);
      onPhotoViewed(photo);
    }
  }, [currentIndex, photos, onPhotoViewed]);

  useEffect(() => {
    const dock = dockRef.current;
    if (!dock) return;
    const btn = dock.children[currentIndex] as HTMLElement | undefined;
    if (!btn) return;
    dock.scrollTo({
      left: btn.offsetLeft - dock.offsetLeft - dock.clientWidth / 2 + 23,
      behavior: 'smooth',
    });
  }, [currentIndex]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight') move(1);
      else if (e.key === 'ArrowLeft') move(-1);
      else if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [move, onClose]);

  const handleImageDoubleClick = (e: MouseEvent<HTMLImageElement>, index: number) => {
    e.preventDefault();
    e.stopPropagation();
    if (!allowFavorites) return;
    onToggleFavorite(index);
  };

  const handleImageTouchEnd = (e: TouchEvent<HTMLImageElement>, index: number) => {
    // Soporta doble toque rápido dentro de la fotografía en iOS/Android sin hacer zoom
    const now = Date.now();
    const prev = lastTouchTapRef.current;
    if (prev && prev.index === index && now - prev.time < 300) {
      e.preventDefault();
      e.stopPropagation();
      lastTouchTapRef.current = null;
      if (allowFavorites) {
        onToggleFavorite(index);
      }
      return;
    }
    lastTouchTapRef.current = { time: now, index };
  };

  const currentPhoto = photos[currentIndex];
  const isLiked = Boolean(currentPhoto && favorites.has(currentPhoto.id));
  const showDownloadBtn = Boolean(currentPhoto && allowSingleDownload && currentPhoto.can_download);

  return (
    <div
      id="v"
      className="viewer-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Visor fotográfico"
      onDoubleClick={(e) => {
        // Doble clic fuera de la fotografía nunca ejecuta ninguna acción
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <header className="viewer-header">
        <GlassButton icon="back" label="Cerrar visor" onClick={onClose} />
        <b className="g" id="n" style={{ padding: '9px 16px' }}>
          {currentIndex + 1} de {photos.length}
        </b>
        <span style={{ width: 44 }} aria-hidden="true" />
      </header>

      <div className="viewer-stage">
        <div
          ref={trackRef}
          className="track"
          onScroll={(e) => {
            const el = e.currentTarget;
            if (!el.clientWidth) return;
            const n = Math.round(el.scrollLeft / el.clientWidth);
            if (n !== currentIndex && n >= 0 && n < photos.length) {
              setCurrentIndex(n);
            }
          }}
        >
          {photos.map((p, n) => {
            const src = p.preview_url || p.thumb_url;
            // Carga bajo demanda solo la foto activa y +/- 2 vecinas para no saturar ancho de banda B2
            const shouldLoadSlide = Math.abs(n - currentIndex) <= 2;
            const hasSlideError = Boolean(src && failedSlideUrls.get(p.id) === src);
            return (
              <div
                key={p.id}
                className="slide"
                onDoubleClick={(e) => {
                  // Clic en el área vacía del slide (fuera del <img>) no ejecuta nada
                  e.preventDefault();
                  e.stopPropagation();
                }}
              >
                {src && shouldLoadSlide && !hasSlideError ? (
                  <img
                    className="slide-img"
                    src={src}
                    alt={`Foto ${n + 1}`}
                    decoding="async"
                    referrerPolicy="no-referrer"
                    onDoubleClick={(e) => handleImageDoubleClick(e, n)}
                    onTouchEnd={(e) => handleImageTouchEnd(e, n)}
                    onError={() => {
                      setFailedSlideUrls((prev) => {
                        const next = new Map(prev);
                        next.set(p.id, src);
                        return next;
                      });
                      onRetryUrls?.();
                    }}
                  />
                ) : hasSlideError ? (
                  <div style={{ textAlign: 'center', display: 'grid', gap: 10, placeItems: 'center' }}>
                    <div className="muted">No se pudo cargar esta fotografía.</div>
                    {onRetryUrls && (
                      <button
                        type="button"
                        className="chip-btn active"
                        onClick={() => {
                          setFailedSlideUrls((prev) => {
                            const next = new Map(prev);
                            next.delete(p.id);
                            return next;
                          });
                          onRetryUrls();
                        }}
                      >
                        Reintentar
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="muted">
                    {!src
                      ? p.processing_status === 'needs_preview'
                        ? `${p.raw_format || 'RAW'} sin preview disponible`
                        : 'Procesando imagen...'
                      : 'Cargando...'}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <footer className="viewer-footer">
        <div className="viewer-controls">
          <GlassButton icon="back" label="Anterior" onClick={() => move(-1)} />

          {allowFavorites && currentPhoto && (
            <button
              type="button"
              className={`g like-pill ${isLiked ? 'liked' : ''}`.trim()}
              aria-label={isLiked ? 'Quitar Me gusta' : 'Dar Me gusta'}
              aria-pressed={isLiked}
              onClick={() => onToggleFavorite(currentIndex)}
            >
              <Icon name="heart" />
              <span>{isLiked ? 'Te gusta' : 'Me gusta'}</span>
            </button>
          )}

          {showDownloadBtn && currentPhoto && (
            <button
              type="button"
              className="g like-pill"
              aria-label="Descargar fotografía"
              disabled={isOffline}
              title={
                isOffline
                  ? 'Las descargas requieren conexión a internet'
                  : visitorAuthenticated
                    ? 'Descargar fotografía'
                    : 'Inicia sesión para descargar'
              }
              onClick={() => onDownloadPhoto(currentPhoto)}
            >
              <Icon name="down" />
              <span>{isOffline ? 'Sin conexión' : 'Descargar'}</span>
            </button>
          )}

          <GlassButton
            icon="back"
            label="Siguiente"
            style={{ rotate: '180deg' }}
            onClick={() => move(1)}
          />
        </div>

        <div ref={dockRef} className="dock g">
          {photos.map((p, n) => (
            <button
              key={p.id}
              type="button"
              className={n === currentIndex ? 'on' : ''}
              aria-label={`Ir a foto ${n + 1}`}
              onClick={() => jumpTo(n, true)}
            >
              {p.thumb_url && !failedDockIds.has(p.id) ? (
                <img
                  src={p.thumb_url}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                  onError={() =>
                    setFailedDockIds((prev) => {
                      if (prev.has(p.id)) return prev;
                      const next = new Set(prev);
                      next.add(p.id);
                      return next;
                    })
                  }
                />
              ) : (
                <div
                  style={{
                    width: 46,
                    height: 56,
                    borderRadius: 10,
                    background: 'var(--card)',
                    display: 'grid',
                    placeItems: 'center',
                    fontSize: 10,
                  }}
                >
                  {p.raw_format || '...'}
                </div>
              )}
            </button>
          ))}
        </div>
      </footer>
    </div>
  );
}
