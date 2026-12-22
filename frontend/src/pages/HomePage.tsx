import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { GlassButton } from '../components/GlassButton';
import { useTheme } from '../hooks/useTheme';
import { applyDefaultGalleryPwaIdentity } from '../lib/pwa';

export function HomePage() {
  const navigate = useNavigate();
  const { toggleTheme } = useTheme();

  useEffect(() => {
    applyDefaultGalleryPwaIdentity('AGENTX Gallery');
  }, []);

  return (
    <div style={{ minHeight: '100dvh', background: 'var(--bg)', color: 'var(--fg)' }}>
      <header className="landing-nav">
        <div className="landing-nav-inner">
          <strong style={{ letterSpacing: '-.02em', fontSize: 16 }}>AGENTX GALLERY</strong>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="chip-btn" onClick={() => navigate('/account')}>
              Acceso clientes
            </button>
            <button type="button" className="chip-btn active" onClick={() => navigate('/panel')}>
              AGENTX STUDIO
            </button>
            <GlassButton icon="theme" label="Cambiar modo claro u oscuro" onClick={toggleTheme} />
          </div>
        </div>
      </header>

      <main className="landing-container">
        <section className="landing-hero">
          <span className="badge">Entrega fotográfica profesional · PWA + SaaS</span>
          <h1 style={{ marginTop: 14 }}>
            Entrega tus sesiones fotográficas como una app privada en el teléfono de tu cliente.
          </h1>
          <p className="muted" style={{ fontSize: 16, marginTop: 14 }}>
            Galerías privadas con portada elegida por ti, visor inmersivo sin recortes, favoritos sincronizados,
            descargas controladas en calidad original y administración completa desde AGENTX STUDIO.
          </p>
          <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap', marginTop: 22 }}>
            <button
              type="button"
              className="main"
              style={{ width: 'auto', padding: '14px 26px', marginTop: 0 }}
              onClick={() => navigate('/panel/register')}
            >
              Crear cuenta de fotógrafo
            </button>
            <button
              type="button"
              className="main secondary"
              style={{ width: 'auto', padding: '14px 26px', marginTop: 0 }}
              onClick={() => navigate('/panel/login')}
            >
              Entrar a AGENTX STUDIO
            </button>
          </div>
        </section>

        <section style={{ marginTop: 28 }}>
          <h2 style={{ marginLeft: 4 }}>Cómo funciona</h2>
          <div className="landing-grid">
            <article className="landing-card">
              <h3>1. Sube tus originales</h3>
              <p className="muted">
                Carga directa en lotes (JPEG, PNG, HEIC y Canon CR3) a almacenamiento privado conservando intacta la calidad original.
              </p>
            </article>
            <article className="landing-card">
              <h3>2. Define portada y permisos</h3>
              <p className="muted">
                Elige manualmente la fotografía de portada, protege con contraseña y decide qué fotos se pueden descargar.
              </p>
            </article>
            <article className="landing-card">
              <h3>3. Comparte un enlace único</h3>
              <p className="muted">
                Tu cliente abre la sesión en cualquier dispositivo, puede instalarla como app PWA con tu portada y marcar sus favoritas.
              </p>
            </article>
          </div>
        </section>

        <section style={{ marginTop: 36 }}>
          <h2 style={{ marginLeft: 4 }}>Diseñada para fotógrafos exigentes</h2>
          <div className="landing-grid">
            <article className="landing-card">
              <h3>Visor sin recortes</h3>
              <p className="muted">
                Se adapta a escritorio, portátil, tablet y celular horizontal o vertical respetando siempre la proporción original.
              </p>
            </article>
            <article className="landing-card">
              <h3>PWA individual por galería</h3>
              <p className="muted">
                Cada sesión tiene su propio nombre, icono derivado de la portada elegida por ti y navegación offline controlada.
              </p>
            </article>
            <article className="landing-card">
              <h3>Seguridad y control real</h3>
              <p className="muted">
                Bucket privado sin URLs públicas permanentes, enlaces firmados temporales, revocación y bloqueo por visitante.
              </p>
            </article>
            <article className="landing-card">
              <h3>AGENTX STUDIO</h3>
              <p className="muted">
                Administra todas tus galerías, visitantes, estadísticas, favoritos, suscripciones y papelera recuperable desde móvil o Mac.
              </p>
            </article>
          </div>
        </section>

        <section style={{ marginTop: 36 }}>
          <h2 style={{ marginLeft: 4 }}>Modelo comercial transparente</h2>
          <div className="landing-grid">
            <article className="landing-card">
              <span className="badge ok">Primer mes incluido</span>
              <h3 style={{ marginTop: 10 }}>30 días gratuitos por galería</h3>
              <p className="muted">
                Cada enlace generado incluye 30 días continuos de disponibilidad 24/7 desde su creación para que tus clientes revisen y descarguen sus fotos.
              </p>
            </article>
            <article className="landing-card">
              <span className="badge">Continuidad flexible</span>
              <h3 style={{ marginTop: 10 }}>$10.000 COP / mes por galería</h3>
              <p className="muted">
                Mantén cualquier galería activa todo el tiempo que necesites mediante suscripción mensual. Tus archivos originales nunca se eliminan por vencimiento.
              </p>
            </article>
          </div>
        </section>

        <section style={{ marginTop: 36 }}>
          <h2 style={{ marginLeft: 4 }}>Preguntas frecuentes</h2>
          <div className="list">
            <div className="row" style={{ display: 'block' }}>
              <strong>¿Mis clientes necesitan cuenta para ver las fotos?</strong>
              <p className="muted" style={{ margin: '4px 0 0' }}>
                No para verlas. Solo crean una cuenta gratuita única cuando desean dar Me gusta o descargar fotografías autorizadas.
              </p>
            </div>
            <div className="row" style={{ display: 'block' }}>
              <strong>¿Se comprimen mis fotografías originales?</strong>
              <p className="muted" style={{ margin: '4px 0 0' }}>
                Jamás. Las miniaturas y previews se generan aparte para navegar rápido; la descarga original entrega exactamente el archivo subido.
              </p>
            </div>
            <div className="row" style={{ display: 'block' }}>
              <strong>¿Qué pasa si vence el mes gratuito de una galería?</strong>
              <p className="muted" style={{ margin: '4px 0 0' }}>
                El acceso público se pausa hasta activar la suscripción mensual ($10.000 COP), pero todos los originales y metadatos permanecen intactos.
              </p>
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
