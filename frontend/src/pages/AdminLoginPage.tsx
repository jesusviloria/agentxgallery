import { useEffect, useState, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { GlassButton } from '../components/GlassButton';
import { useTheme } from '../hooks/useTheme';
import { useToast } from '../hooks/useToast';
import { applyStudioPwaIdentity } from '../lib/pwa';
import { isSupabaseConfigured, supabase } from '../lib/supabase';

export function AdminLoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const { toggleTheme } = useTheme();
  const { showToast } = useToast();

  const initialRegister = location.pathname.endsWith('/register');
  const [mode, setMode] = useState<'login' | 'register' | 'reset'>(initialRegister ? 'register' : 'login');
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  useEffect(() => {
    applyStudioPwaIdentity();
    if (!supabase) return;
    supabase.auth.getSession().then(({ data }) => {
      if (data.session) {
        navigate('/panel', { replace: true });
      }
    });
  }, [navigate]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!supabase) {
      showToast('Configura VITE_SUPABASE_URL y VITE_SUPABASE_ANON_KEY en frontend/.env');
      return;
    }

    const cleanEmail = email.trim();
    setSubmitting(true);
    setInfoMsg(null);
    try {
      if (mode === 'login') {
        const { error } = await supabase.auth.signInWithPassword({
          email: cleanEmail,
          password,
        });
        if (error) {
          showToast(error.message);
          return;
        }
        navigate('/panel', { replace: true });
      } else if (mode === 'register') {
        const cleanName = fullName.trim();
        if (!cleanName) {
          showToast('Escribe tu nombre o nombre del estudio');
          return;
        }
        const { data, error } = await supabase.auth.signUp({
          email: cleanEmail,
          password,
          options: {
            data: { full_name: cleanName, role: 'photographer' },
            emailRedirectTo: `${window.location.origin}/panel`,
          },
        });
        if (error) {
          showToast(error.message);
          return;
        }
        if (data.session) {
          showToast('Cuenta de fotógrafo creada');
          navigate('/panel', { replace: true });
        } else {
          setInfoMsg('Te enviamos un correo de verificación. Confirma tu email y luego inicia sesión.');
          setMode('login');
        }
      } else {
        const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
          redirectTo: `${window.location.origin}/panel/login`,
        });
        if (error) {
          showToast(error.message);
          return;
        }
        setInfoMsg('Enviamos un enlace de recuperación a tu correo.');
        setMode('login');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <div className="hero-empty" aria-hidden="true" />
      <div className="bar tp">
        <GlassButton icon="back" label="Volver" onClick={() => navigate('/')} />
        <GlassButton icon="theme" label="Cambiar modo" onClick={toggleTheme} />
      </div>

      <form className="sheet g" onSubmit={handleSubmit}>
        <h1>AGENTX STUDIO</h1>
        <div className="muted" style={{ marginTop: 4 }}>
          {isSupabaseConfigured
            ? mode === 'login'
              ? 'Acceso exclusivo para fotógrafos.'
              : mode === 'register'
                ? 'Crea tu cuenta de fotógrafo y entrega tus galerías en minutos.'
                : 'Recupera tu acceso a AGENTX STUDIO.'
            : 'Pendiente configurar frontend/.env con Supabase Auth.'}
        </div>

        <div className="seg" style={{ marginTop: 12 }}>
          <button type="button" className={mode === 'login' ? 'on' : ''} onClick={() => setMode('login')}>
            Iniciar sesión
          </button>
          <button
            type="button"
            className={mode === 'register' ? 'on' : ''}
            onClick={() => setMode('register')}
          >
            Soy fotógrafo nuevo
          </button>
        </div>

        {infoMsg && (
          <div className="list" style={{ padding: 12, marginTop: 10, fontSize: 13 }}>
            {infoMsg}
          </div>
        )}

        {mode === 'register' && (
          <input
            type="text"
            className="pill"
            placeholder="Nombre o estudio fotográfico"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            required
          />
        )}

        <input
          type="email"
          placeholder="Correo electrónico"
          aria-label="Correo electrónico"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          autoComplete="email"
        />

        {mode !== 'reset' && (
          <input
            type="password"
            placeholder="Contraseña"
            aria-label="Contraseña"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            minLength={6}
            autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
          />
        )}

        <button type="submit" className="main" disabled={submitting || !isSupabaseConfigured}>
          {submitting
            ? 'Procesando...'
            : mode === 'login'
              ? 'Entrar a AGENTX STUDIO'
              : mode === 'register'
                ? 'Crear cuenta de fotógrafo'
                : 'Enviar enlace de recuperación'}
        </button>

        {mode === 'login' && (
          <button
            type="button"
            style={{ display: 'block', margin: '12px auto 0', fontSize: 13, color: 'var(--mut)' }}
            onClick={() => setMode('reset')}
          >
            ¿Olvidaste tu contraseña?
          </button>
        )}
      </form>
    </>
  );
}
