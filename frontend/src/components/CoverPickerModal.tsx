import type { AdminPhoto } from '../types/gallery';

interface CoverPickerModalProps {
  open: boolean;
  photos: AdminPhoto[];
  currentCoverId: string | null;
  saving: boolean;
  onSelectCover: (photoId: string | null) => void;
  onClose: () => void;
}

export function CoverPickerModal({
  open,
  photos,
  currentCoverId,
  saving,
  onSelectCover,
  onClose,
}: CoverPickerModalProps) {
  if (!open) return null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
          <h1 style={{ fontSize: 22 }}>Elegir portada</h1>
          <button type="button" className="chip-btn" onClick={onClose}>
            Cerrar
          </button>
        </div>
        <p className="muted" style={{ marginTop: 6 }}>
          Selecciona manualmente la fotografía de fondo para la pantalla de bienvenida. Esto no
          modifica el orden del mosaico.
        </p>

        {photos.length === 0 ? (
          <div className="muted" style={{ padding: '20px 0' }}>
            Primero sube fotografías a esta galería.
          </div>
        ) : (
          <div className="cover-grid">
            {photos.map((photo, index) => {
              const src = photo.thumb_url || photo.preview_url;
              const isSelected = photo.id === currentCoverId;
              const disabled = saving || !src;
              return (
                <button
                  key={photo.id}
                  type="button"
                  className={`cover-cell ${isSelected ? 'selected' : ''}`.trim()}
                  disabled={disabled}
                  onClick={() => onSelectCover(photo.id)}
                  title={photo.original_filename}
                >
                  {src ? (
                    <img src={src} alt={photo.original_filename} loading="lazy" />
                  ) : (
                    <div className="tile-placeholder" style={{ aspectRatio: '1/1' }}>
                      {photo.raw_format || 'Procesando'}
                    </div>
                  )}
                  <span className="num">#{index + 1}</span>
                </button>
              );
            })}
          </div>
        )}

        {currentCoverId && (
          <button
            type="button"
            className="main secondary"
            disabled={saving}
            onClick={() => onSelectCover(null)}
          >
            Quitar fotografía de portada
          </button>
        )}
      </div>
    </div>
  );
}
