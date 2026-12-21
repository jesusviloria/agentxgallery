import { useState, type FormEvent } from 'react';
import type { AccessMode } from '../types/gallery';
import { GlassButton } from './GlassButton';

interface LockScreenProps {
  title: string;
  welcomeMessage: string;
  accessMode: AccessMode;
  blockedReason: string | null;
  coverUrl: string | null;
  submitting?: boolean;
  previewMode?: boolean;
  showPhotographerLink?: boolean;
  onToggleTheme: () => void;
  onUnlock?: (password?: string) => void;
  onGoPhotographer?: () => void;
  onClosePreview?: () => void;
}

/**
 * Pantalla de bienvenida / bloqueo idéntica a la vista `lock` de agentx-gallery.html.
 * Usa EXCLUSIVAMENTE la portada elegida manualmente por el fotógrafo (`coverUrl`).
 * Si `coverUrl` es null, muestra un fondo neutro controlado (`.hero-empty`), jamás una foto aleatoria.
 */
export function LockScreen({
  title,
  welcomeMessage,
  accessMode,
  blockedReason,
  coverUrl,
  submitting = false,
  previewMode = false,
  showPhotographerLink = false,
  onToggleTheme,
  onUnlock,
  onGoPhotographer,
  onClosePreview,
}: LockScreenProps) {
  const [password, setPassword] = useState('');

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (previewMode || blockedReason || submitting) return;
    onUnlock?.(accessMode === 'pass' ? password : undefined);
  };

  return (
    <>
      {coverUrl ? (
        <img className="hero" src={coverUrl} alt="" />
      ) : (
        <div className="hero-empty" aria-hidden="true" />
      )}

      <div className="bar tp" style={{ zIndex: previewMode ? 16 : 3 }}>
        {previewMode && onClosePreview ? (
          <GlassButton icon="back" label="Cerrar previsualización" onClick={onClosePreview} />
        ) : (
          <span />
        )}
        {previewMode && (
          <span className="g" style={{ padding: '8px 14px', fontSize: 12, fontWeight: 600 }}>
            Vista previa de portada
          </span>
        )}
        <GlassButton icon="theme" label="Cambiar modo claro u oscuro" onClick={onToggleTheme} />
      </div>

      <form className="sheet g" style={{ zIndex: previewMode ? 16 : 3 }} onSubmit={handleSubmit}>
        <h1>{title}</h1>
        <div>{blockedReason || welcomeMessage}</div>

        {!blockedReason && (
          <>
            {accessMode === 'pass' && (
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Contraseña"
                aria-label="Contraseña"
                autoComplete="current-password"
                disabled={previewMode || submitting}
              />
            )}
            <button
              type="submit"
              className="main"
              disabled={submitting}
              onClick={previewMode && onClosePreview ? (e) => { e.preventDefault(); onClosePreview(); } : undefined}
            >
              {previewMode
                ? 'Cerrar vista previa'
                : submitting
                  ? 'Verificando...'
                  : 'Ver mis fotos'}
            </button>
          </>
        )}

        {!previewMode && showPhotographerLink && onGoPhotographer && (
          <button
            type="button"
            style={{ display: 'block', margin: '12px auto 0' }}
            onClick={onGoPhotographer}
          >
            Soy el fotógrafo
          </button>
        )}
      </form>
    </>
  );
}
