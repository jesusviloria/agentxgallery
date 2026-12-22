import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { GlassButton } from '../components/GlassButton';
import { VisitorAuthModal } from '../components/VisitorAuthModal';
import { useTheme } from '../hooks/useTheme';
import { useToast } from '../hooks/useToast';
import { api } from '../lib/api';
import { applyDefaultGalleryPwaIdentity } from '../lib/pwa';
import { supabase } from '../lib/supabase';
import type { AccountMe } from '../types/gallery';

export function VisitorAccountPage() {
  const navigate = useNavigate();
  const { toggleTheme } = useTheme();
  const { showToast } = useToast();

  const [loading, setLoading] = useState(true);
  const [account, setAccount] = useState<AccountMe | null>(null);
  const [nameDraft, setNameDraft] = useState('');
  const [authModalOpen, setAuthModalOpen] = useState(false);

  const loadAccount = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api.getMe();
      setAccount(data);
      setNameDraft(data.profile.full_name);
    } catch {
      setAccount(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    applyDefaultGalleryPwaIdentity('Mi cuenta — AGENTX Gallery');
    void loadAccount();
  }, [loadAccount]);

  const handleSaveName = async () => {
    const clean = nameDraft.trim();
    if (!clean) return;
    try {
      const updated = await api.updateMe(clean);
      setAccount((prev) => (prev ? { ...prev, profile: updated } : prev));
      showToast('Nombre actualizado');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'No se pudo actualizar');
    }
  };

  const handleSignOut = async () => {
    await supabase?.auth.signOut();
    setAccount(null);
    showToast('Sesión cerrada');
  };

  return (
    <main id="app">
      <div className="bar tp">
        <GlassButton icon="back" label="Volver" onClick={() => navigate('/')} />
        <GlassButton icon="theme" label="Cambiar modo" onClick={toggleTheme} />
      </div>

      <div className="wrap">
        <h1>Mi cuenta</h1>
        <p className="muted">
          Una sola cuenta para acceder a tus favoritas y descargas en todas las galerías de AGENTX Gallery.
        </p>

        {loading ? (
          <div className="list" style={{ padding: 16 }}>
            <span className="muted">Cargando sesión...</span>
          </div>
        ) : !account ? (
          <div className="list" style={{ padding: 18 }}>
            <div style={{ fontWeight: 600 }}>Aún no has iniciado sesión</div>
            <p className="muted" style={{ marginTop: 6 }}>
              Inicia sesión o regístrate con tu correo para guardar Me gusta y descargar tus fotografías.
            </p>
            <button type="button" className="main" onClick={() => setAuthModalOpen(true)}>
              Iniciar sesión o registrarme
            </button>
          </div>
        ) : (
          <>
            <h2>Perfil</h2>
            <div className="list">
              <label className="row">
                <span>Nombre</span>
                <input
                  type="text"
                  className="inline"
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  onBlur={() => void handleSaveName()}
                />
              </label>
              <div className="row">
                <span>Correo</span>
                <span className="muted">{account.profile.email}</span>
              </div>
              <div className="row">
                <span>Tipo de cuenta</span>
                <span className="badge">{account.profile.role}</span>
              </div>
            </div>

            {account.profile.role !== 'visitor' && (
              <button type="button" className="main" onClick={() => navigate('/panel')}>
                Abrir AGENTX STUDIO
              </button>
            )}

            <h2>Galerías visitadas</h2>
            <div className="list">
              {account.visited_galleries.length === 0 ? (
                <div className="row muted">
                  Todavía no has visitado galerías con esta cuenta. Abre el enlace que compartió tu fotógrafo.
                </div>
              ) : (
                account.visited_galleries.map((g) => (
                  <button
                    key={g.gallery_id}
                    type="button"
                    className="row"
                    style={{ width: '100%', textAlign: 'left' }}
                    onClick={() => navigate(`/g/${g.public_token}`)}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
                      {g.cover_thumb_url ? (
                        <img src={g.cover_thumb_url} alt="" className="photo-thumb-sm" />
                      ) : (
                        <div className="photo-thumb-sm" />
                      )}
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 600 }}>{g.title}</div>
                        <div className="muted">
                          Última actividad: {new Date(g.last_activity_at).toLocaleDateString()}
                        </div>
                      </div>
                    </div>
                    <span className="muted">›</span>
                  </button>
                ))
              )}
            </div>

            <button type="button" className="main secondary" onClick={() => void handleSignOut()}>
              Cerrar sesión
            </button>
          </>
        )}
      </div>

      <VisitorAuthModal
        open={authModalOpen}
        onClose={() => setAuthModalOpen(false)}
        onAuthenticated={() => void loadAccount()}
      />
    </main>
  );
}
