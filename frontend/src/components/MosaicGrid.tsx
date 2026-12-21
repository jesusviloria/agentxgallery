import type { PublicPhoto } from '../types/gallery';
import { Icon } from './Icons';

interface MosaicGridProps {
  photos: PublicPhoto[];
  visibleIndices: number[];
  favorites: Set<string>;
  emptyMessage: string;
  onOpenViewer: (photoIndex: number) => void;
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
}: MosaicGridProps) {
  if (visibleIndices.length === 0) {
    return <div className="wrap">{emptyMessage}</div>;
  }

  return (
    <div className="grid">
      {visibleIndices.map((idx) => {
        const photo = photos[idx];
        const imgSrc = photo.thumb_url || photo.preview_url;
        const isFav = favorites.has(photo.id);
        return (
          <button
            key={photo.id}
            type="button"
            className="tile"
            aria-label={`Abrir foto ${idx + 1}`}
            onClick={() => onOpenViewer(idx)}
            onDoubleClick={(e) => {
              // Doble clic fuera de una fotografía abierta no ejecuta ninguna acción
              e.preventDefault();
              e.stopPropagation();
            }}
          >
            {imgSrc ? (
              <img src={imgSrc} alt="" loading="lazy" />
            ) : (
              <div className="tile-placeholder">
                {photo.processing_status === 'needs_preview'
                  ? `${photo.raw_format || 'RAW'} sin preview`
                  : 'Procesando...'}
              </div>
            )}
            {isFav && <Icon name="heart" />}
          </button>
        );
      })}
    </div>
  );
}
