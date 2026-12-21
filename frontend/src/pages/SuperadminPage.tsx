import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { GlassButton } from '../components/GlassButton';
import { useTheme } from '../hooks/useTheme';
import { useToast } from '../hooks/useToast';
import { ApiError, api } from '../lib/api';
import type { SuperadminOverview, SuperadminPhotographerItem } from '../types/gallery';

function formatGB(bytes: number): string {
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function SuperadminPage() {
  const navigate = useNavigate();
  const { toggleTheme } = useTheme();
  const { showToast } = useToast();

  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [overview, setOverview] = useState<SuperadminOverview | null>(null);
  const [photographers, setPhotographers] = useState<SuperadminPhotographerItem[]>([]);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [ov, ph] = await Promise.all([
        api.getSuperadminOverview(),
        api.listSuperadminPhotographers(),
      ]);
      setOverview(ov);
      setPhotographers(ph);
      setForbidden(false);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setForbidden(true);
      } else {
        showToast(err instanceof Error ? err.message : 'Error cargando panel global');
      }
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const toggleAccountStatus = async (p: SuperadminPhotographerItem) => {
    const next = p.account_status === 'active' ? 'suspended' : 'active';
    if (!window.confirm(`¿Cambiar cuenta de ${p.email} a "${next}"?`)) return;
    try {
      await api.updateSuperadminPhotographer(p.user_id, { account_status: next });
      showToast(`Cuenta actualizada a ${next}`);
      await loadData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Error actualizando cuenta');
    }
  };

  return (
    <main id="app">
      <div className="bar tp">
        <GlassButton icon="back" label="Volver" onClick={() => navigate('/panel')} />
        <GlassButton icon="theme" label="Cambiar modo" onClick={toggleTheme} />
      </div>

      <div className="wrap wide">
        <h1>AGENTX Superadmin</h1>
        <p className="muted">Administración global SaaS — exclusivo para superadministradores.</p>

        {loading ? (
          <div className="list" style={{ padding: 16 }}>
            <span className="muted">Cargando métricas globales...</span>
          </div>
        ) : forbidden ? (
          <div className="list" style={{ padding: 18 }}>
            <b>Acceso restringido (403)</b>
            <p className="muted">Esta vista está reservada exclusivamente para superadministradores de AGENTX.</p>
            <button type="button" className="main" onClick={() => navigate('/panel')}>
              Volver a AGENTX STUDIO
            </button>
          </div>
        ) : overview ? (
          <>
            <h2>Métricas globales</h2>
            <div className="list">
              <div className="stats">
                <div>
                  <b>{overview.total_photographers}</b>Fotógrafos
                </div>
                <div>
                  <b>{overview.total_visitors}</b>Visitantes
                </div>
                <div>
                  <b>{overview.total_galleries}</b>Galerías
                </div>
                <div>
                  <b>{overview.active_subscriptions}</b>Suscripciones
                </div>
              </div>
              <div className="row">
                <span className="muted">Fotografías activas totales</span>
                <b>{overview.total_photos}</b>
              </div>
              <div className="row">
                <span className="muted">Almacenamiento consumido B2</span>
                <b>{formatGB(overview.total_storage_bytes)}</b>
              </div>
              <div className="row">
                <span className="muted">Ingresos confirmados por webhook</span>
                <b>${overview.approved_revenue_cop.toLocaleString('es-CO')} COP</b>
              </div>
            </div>

            <h2>Fotógrafos registrados</h2>
            <div className="list">
              {photographers.map((p) => (
                <div key={p.user_id} className="row">
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600 }}>
                      {p.full_name || p.email}{' '}
                      <span className={`badge ${p.account_status === 'active' ? 'ok' : 'warn'}`}>
                        {p.account_status}
                      </span>
                    </div>
                    <div className="muted">
                      {p.email} · {p.galleries_count} galerías · {p.photos_count} fotos · {formatGB(p.storage_bytes)}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`chip-btn ${p.account_status === 'active' ? 'danger-text' : 'active'}`}
                    onClick={() => void toggleAccountStatus(p)}
                  >
                    {p.account_status === 'active' ? 'Suspender' : 'Activar'}
                  </button>
                </div>
              ))}
            </div>
          </>
        ) : null}
      </div>
    </main>
  );
}
