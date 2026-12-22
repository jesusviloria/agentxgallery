import { useEffect, useState } from 'react';
import type { PublicPhoto } from '../types/gallery';
import { Icon } from './Icons';

interface MosaicGridProps {
  photos: PublicPhoto[];
  visibleIndices: number[];
  favorites: Set<string>;
  emptyMessage: string;
  onOpenViewer: (photoIndex: number) => void;
  onRetryUrls?: () => void;
}

/**
 * Regla 2.0 (3.2): doble clic fuera de una fotografía abierta NO debe ejecutar ninguna acción.
 * Tocar una miniatura del mosaico abre directamente el visor responsive.
 */
export function MosaicGrid({
  photos,
  visibleIndices,
  favorites,
  emptyMessage,
  onOpenViewer,
  onRetryUrls,
}: MosaicGridProps) {
  const [failedUrls, setFailedUrls] = useState<Map<string, string>>(new Map());

  // Limpia fallos cuando cambian las URLs firmadas (por ejemplo tras renovar enlaces vencidos)
  useEffect(() => {
    setFailedUrls((prev) => {
      if (prev.size === 0) return prev;
      const next = new Map<string, string>();
      for (const p of photos) {
        const currentSrc = p.thumb_url || '';
        const prevFailedSrc = prev.get(p.id);
        if (prevFailedSrc && prevFailedSrc === currentSrc) {
          next.set(p.id, prevFailedSrc);
        }
      }
      return next.size === prev.size ? prev : next;
    });
  }, [photos]);

  if (visibleIndices.length === 0) {
    return <div className="wrap">{emptyMessage}</div>;
  }

  return (
    <div className="grid">
      {visibleIndices.map((idx) => {
        const photo = photos[idx];
        // Mosaico utiliza EXCLUSIVAMENTE thumbnails ligeros (nunca previews pesadas)
        const imgSrc = photo.thumb_url;
        const isFav = favorites.has(photo.id);
        const hasLoadError = Boolean(imgSrc && failedUrls.get(photo.id) === imgSrc);

        return (
          <div key={photo.id} className="tile">
            <button
              type="button"
              style={{ display: 'block', width: '100%' }}
              aria-label={`Abrir foto ${idx + 1}`}
              onClick={() => onOpenViewer(idx)}
              onDoubleClick={(e) => {
                // Doble clic fuera de una fotografía abierta no ejecuta ninguna acción
                e.preventDefault();
                e.stopPropagation();
              }}
            >
              {imgSrc && !hasLoadError ? (
                <img
                  src={imgSrc}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                  onError={() => {
                    setFailedUrls((prev) => {
                      const next = new Map(prev);
                      next.set(photo.id, imgSrc);
                      return next;
                    });
                    onRetryUrls?.();
                  }}
                />
              ) : (
                <div className="tile-placeholder" style={{ flexDirection: 'column', gap: 6 }}>
                  <span>
                    {hasLoadError
                      ? 'No se pudo cargar'
                      : photo.processing_status === 'needs_preview'
                        ? `${photo.raw_format || 'RAW'} sin preview`
                        : 'Procesando...'}
                  </span>
                </div>
              )}
              {isFav && <Icon name="heart" />}
            </button>
            {hasLoadError && onRetryUrls && (
              <button
                type="button"
                className="chip-btn"
                style={{
                  position: 'absolute',
                  left: '50%',
                  bottom: 10,
                  transform: 'translateX(-50%)',
                  fontSize: 11,
                  padding: '4px 10px',
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  setFailedUrls((prev) => {
                    const next = new Map(prev);
                    next.delete(photo.id);
                    return next;
                  });
                  onRetryUrls();
                }}
              >
                Reintentar
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
