import type { RequestedQuality } from '../types/gallery';

interface QualityPickerModalProps {
  open: boolean;
  title: string;
  onSelect: (quality: RequestedQuality) => void;
  onClose: () => void;
}

export function QualityPickerModal({
  open,
  title,
  onSelect,
  onClose,
}: QualityPickerModalProps) {
  if (!open) return null;
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
        <h1 style={{ fontSize: 22 }}>{title}</h1>
        <p className="muted" style={{ marginTop: 6 }}>
          Elige la calidad de descarga disponible para esta galería.
        </p>
        <button type="button" className="main" onClick={() => onSelect('orig')}>
          Calidad original (máxima resolución)
        </button>
        <button type="button" className="main secondary" onClick={() => onSelect('opt')}>
          Optimizada (rápida para compartir)
        </button>
        <button
          type="button"
          style={{ display: 'block', margin: '14px auto 0', color: 'var(--mut)' }}
          onClick={onClose}
        >
          Cancelar
        </button>
      </div>
    </div>
  );
}
